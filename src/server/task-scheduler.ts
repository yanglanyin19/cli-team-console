import type { ChildProcess } from "node:child_process"
import type {
  DelegateTaskInput,
  ProviderConfig,
  TaskApproval,
  TaskExecutionMode,
  TaskMode,
  TaskStatus,
  TeamMember,
  TeamRun,
  TeamTask,
} from "../shared/types.js"
import { assertAcyclic, normalizeDependsOn, normalizeExecutionMode } from "../shared/task-dag.js"
import { buildMemberBrief, freezeMemberSnapshot } from "../shared/team-members.js"
import { buildTeamContext } from "../shared/team-context.js"
import type { AcpPermissionOption, AcpSessionInfo, AcpSessionRunner } from "./acp-runner.js"
import type { ProcessWatchdog } from "./watchdog.js"
import type { ApprovalClassification } from "./approval-policy.js"
import { detectScopeOverlaps } from "./concurrency-guard.js"
import { isWslCommand } from "./process.js"
import { processStartTime } from "./process-identity.js"
import type { SelectedSkill } from "./skills.js"
import {
  assertProviderModelKnown,
  discoverProviderModels,
  resolveModelSnapshot,
  resolveSelectedSkills,
  skillRootsForRequest,
} from "./task-deps.js"
import { isTerminalStatus, type Store } from "./store.js"
import { assertPlainText, isValidId, nowIso, pathKey, randomId, truncateBytes } from "./util.js"

export interface RequestContext {
  cwd?: string
  additionalDirectories: string[]
  /** Extra workspace roots that `validateCwd` may accept as a whitelist. */
  workspaceRoots?: string[]
  sessionId?: string
  /** 运行期由控制台 UI 注入并回传的防混淆代理 Nonce。 */
  sessionNonce?: string
  /** 统一传输模式事实源：由 core.ts toolContext 显式注入，不再各自探测 process.argv。 */
  standalone?: boolean
  /** MCP notifications/cancelled 传入的中断信号。 */
  signal?: AbortSignal
}

export type LocalDelegateInput = DelegateTaskInput & {
  reasoningEffort?: string
  contextWindow?: string
  origin?: "delegate" | "chat"
}

export type LocalTask = TeamTask & {
  origin?: "delegate" | "chat"
  acpWarmActive?: boolean
}

export interface DelegateRequest {
  title?: string
  /** Batch-level default execution mode; `standalone` when omitted. */
  executionMode?: TaskExecutionMode
  tasks: DelegateTaskInput[]
}

export interface DelegateResult {
  run: import("../shared/types.js").TeamRun
  tasks: TeamTask[]
}

export interface PendingApprovalEntry extends TaskApproval {
  channel: "acp" | "stdin"
  allowInput?: string
  denyInput?: string
  acpRequestId?: string | number
  acpOptions?: AcpPermissionOption[]
  /** Generation of the turn that raised this request, for staleness checks. */
  acpGeneration?: number
  classification: ApprovalClassification
  tool?: string
  target?: string
}

export interface ApproveOptions {
  actor?: import("../shared/types.js").ApprovalActor
  approvalId?: string
  note?: string
  command?: string
  hostAssessment?: string
  batchDigest?: string
}

export interface TaskRuntime {
  followUpPrompt?: string
  cancelRequested: boolean
  cancelReason?: string
  interruptReason?: string
  child?: ChildProcess
  acp?: {
    runner: AcpSessionRunner
    sessionId?: string
  }
  /** Idle single-session hot-reuse slot shared by follow-up turns. */
  warmAcp?: {
    runner: AcpSessionRunner
    sessionId: string
    sessionInfo: AcpSessionInfo
    baselineKey: string
    generation: number
    approvedCache: Set<string>
    lastUsedAt: number
    /** 创建该热会话的任务与模型基线；默认禁止跨任务/跨模型复用。 */
    taskId?: string
    modelKey?: string
  }
  /** Detaches the idle/exit listeners bound to the current warm handle. */
  warmAcpCleanup?: () => void
  /** 当前任务运行的看门狗控制句柄（只提示不自动杀；供用户继续/延长/终止）。 */
  watchdog?: ProcessWatchdog
  skills?: SelectedSkill[]
  allowedRoots: string[]
  worktreeRequested: boolean
  effectiveCwd?: string
  pendingApprovals: PendingApprovalEntry[]
}

export class TaskCancelledError extends Error {
  constructor(message = "任务已取消") {
    super(message)
  }
}

export const MAX_PROMPT_BYTES = 200 * 1024
export const MAX_TASKS_PER_DELEGATE = 12
export const MAX_CONTEXT_CHARS = 16_000

export function clamp(textValue: string, limit: number): string {
  return textValue.length > limit ? `${textValue.slice(0, limit)}…` : textValue
}

export function isTerminal(status: TaskStatus): boolean {
  return isTerminalStatus(status)
}

export function parseScopePaths(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const result: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== "string") continue
    const value = item.trim().replace(/\\/g, "/")
    const key = value.replace(/^\.\/+/, "").replace(/\/+$/, "").toLowerCase()
    if (!key || seen.has(key)) continue
    seen.add(key)
    result.push(value)
    if (result.length >= 32) break
  }
  return result.length ? result : undefined
}

export function taskSummary(task: TeamTask): Record<string, unknown> {
  return {
    id: task.id,
    runId: task.runId,
    sessionId: task.sessionId,
    providerId: task.providerId,
    providerName: task.providerName,
    title: task.title,
    mode: task.mode,
    model: task.model,
    reasoningEffort: task.reasoningEffort,
    contextWindow: task.contextWindow,
    status: task.status,
    createdAt: task.createdAt,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
    cwd: task.cwd,
    worktreePath: task.worktreePath,
    branch: task.branch,
    providerSessionId: task.providerSessionId,
    resumeMode: task.resumeMode,
    skillIds: task.skillIds,
    injectedSkills: task.injectedSkills,
    approval: task.approval,
    progress: task.progress,
    result: task.result ? truncateBytes(task.result, 6000) : undefined,
    error: task.error ? truncateBytes(task.error, 4000) : undefined,
    exitCode: task.exitCode,
    dependsOn: task.dependsOn,
    order: task.order,
    executionMode: task.executionMode,
    attempt: task.attempt,
    blockedByUpstream: task.blockedByUpstream,
    permissionDenials: task.permissionDenials,
    memberSnapshot: task.memberSnapshot,
    origin: task.origin,
    acpWarmActive: task.acpWarmActive,
    eventCount: task.events.length,
    lastSeq: task.events.at(-1)?.seq ?? 0,
  }
}

export function chooseAutoProvider(providers: Record<string, ProviderConfig>, tasks: TeamTask[], wantWsl = false): ProviderConfig | null {
  const order = ["claude", "codex", "opencode", "qwen", "codebuddy"]
  const enabled = Object.values(providers).filter((p) => p.enabled && isWslCommand(p.custom?.executable?.trim() || p.executable) === wantWsl)
  if (!enabled.length) return null
  enabled.sort((a, b) => {
    const indexA = order.indexOf(a.id)
    const indexB = order.indexOf(b.id)
    const rankA = indexA === -1 ? 99 : indexA
    const rankB = indexB === -1 ? 99 : indexB
    if (rankA !== rankB) return rankA - rankB
    return a.id.localeCompare(b.id)
  })
  const load = new Map<string, number>()
  for (const task of tasks) {
    if (!isTerminal(task.status)) load.set(task.providerId, (load.get(task.providerId) ?? 0) + 1)
  }
  const least = [...enabled].sort((a, b) => (load.get(a.id) ?? 0) - (load.get(b.id) ?? 0))
  return least[0] ?? enabled[0]
}

export function environmentBlock(task: Pick<TeamTask, "mode" | "cwd">, effectiveCwd: string, worktreePath?: string, branch?: string): string {
  const lines = [
    "<task-environment>",
    `工作目录: ${effectiveCwd}`,
    worktreePath ? `独立 Git worktree: ${worktreePath}` : "Git worktree: 未使用",
    branch ? `分支: ${branch}` : "",
    task.mode === "read"
      ? "任务模式: 只读。不要修改、创建或删除仓库文件。"
      : "任务模式: 可写。仅修改验收范围所需文件；不要执行 git commit、git push、git merge、git reset --hard，也不要删除 worktree。保留改动供用户检查。",
    "不要尝试读取或输出 API Key、OAuth Token、登录缓存等凭证。",
    "</task-environment>",
  ]
  return lines.filter(Boolean).join("\n")
}

/** 全局并发上限：不再被 8 截断，最大 32。 */
export function globalMaxParallel(store: Store): number {
  return Math.max(1, Math.min(32, store.config.maxParallel))
}

export function perProviderMaxParallel(store: Store): number {
  const raw = Number(store.config.maxParallelPerProvider)
  return Math.max(1, Math.min(16, Number.isFinite(raw) && raw > 0 ? raw : 2))
}

/** 各 provider 当前活跃任务数（running / waiting_approval / 本管理器正在启动）。 */
export function activeProviderCounts(store: Store, active: ReadonlySet<string>): Map<string, number> {
  const counts = new Map<string, number>()
  const counted = new Set<string>()
  for (const task of store.listTasks()) {
    if (task.status !== "running" && task.status !== "waiting_approval") continue
    counts.set(task.providerId, (counts.get(task.providerId) ?? 0) + 1)
    counted.add(task.id)
  }
  for (const id of active) {
    if (counted.has(id)) continue
    const task = store.getTask(id)
    if (!task) continue
    counts.set(task.providerId, (counts.get(task.providerId) ?? 0) + 1)
  }
  return counts
}

/** Upstream ids that already ended without success (or vanished) and block this task. */
export function blockingUpstream(store: Store, task: TeamTask): string[] {
  const blocked: string[] = []
  for (const id of normalizeDependsOn(task.dependsOn)) {
    const upstream = store.getTask(id)
    if (!upstream) {
      blocked.push(id)
      continue
    }
    if (isTerminal(upstream.status) && upstream.status !== "succeeded") blocked.push(id)
  }
  return blocked
}

export function dependenciesSatisfied(store: Store, task: TeamTask): boolean {
  for (const id of normalizeDependsOn(task.dependsOn)) {
    if (store.getTask(id)?.status !== "succeeded") return false
  }
  return true
}

/** Serial tasks of one run never execute at the same time. */
export function serialSlotFree(store: Store, active: ReadonlySet<string>, task: TeamTask): boolean {
  if (normalizeExecutionMode(task.executionMode) !== "serial") return true
  for (const id of active) {
    const other = store.getTask(id)
    if (!other || other.runId !== task.runId) continue
    if (normalizeExecutionMode(other.executionMode) === "serial") return false
  }
  return true
}

function blockTask(store: Store, task: TeamTask, upstreamIds: string[]): void {
  const reason = `上游任务未成功，已跳过：${upstreamIds.join(", ")}`
  store.appendEvent(task.id, {
    type: "status",
    role: "system",
    text: reason,
    data: { blockedByUpstream: upstreamIds },
  })
  void store
    .updateTask(
      task.id,
      (current) => {
        if (current.status !== "queued") return
        current.status = "blocked_by_upstream"
        current.blockedByUpstream = upstreamIds
        current.finishedAt = nowIso()
        current.error = truncateBytes(reason, 8000)
        current.progress = { phase: "done", label: "上游阻塞" }
      },
      true,
    )
    .catch(() => undefined)
  store.recomputeRunStatus(task.runId)
}

/** Cascade upstream failures into blocked_by_upstream until the graph is stable. */
export function resolveBlockedTasks(store: Store): void {
  let changed = true
  while (changed) {
    changed = false
    for (const task of store.listTasks()) {
      if (task.status !== "queued") continue
      const blocked = blockingUpstream(store, task)
      if (!blocked.length) continue
      blockTask(store, task, blocked)
      changed = true
    }
  }
}

/**
 * Resolves the real dependency list of every task of the batch and rejects a
 * cyclic graph before anything is persisted.
 */
export function planDependencies(
  inputs: DelegateTaskInput[],
  taskIds: string[],
  batchMode: TaskExecutionMode,
  existing: TeamTask[],
): { modes: TaskExecutionMode[]; dependencies: string[][] } {
  const known = new Set(existing.map((task) => task.id))
  const modes: TaskExecutionMode[] = []
  const dependencies: string[][] = []
  for (const [index, input] of inputs.entries()) {
    if (!input || typeof input !== "object") throw new Error(`tasks[${index}] 必须是对象`)
    const mode = input.executionMode === undefined ? batchMode : normalizeExecutionMode(input.executionMode)
    const explicit = new Set<string>()
    for (const dependencyIndex of input.dependsOnIndexes ?? []) {
      if (!Number.isInteger(dependencyIndex) || dependencyIndex < 0 || dependencyIndex >= inputs.length) {
        throw new Error(`tasks[${index}].dependsOnIndexes 含越界索引: ${dependencyIndex}`)
      }
      if (dependencyIndex === index) throw new Error(`tasks[${index}] 不能依赖自身`)
      explicit.add(taskIds[dependencyIndex])
    }
    for (const raw of input.dependsOnTaskIds ?? []) {
      const id = typeof raw === "string" ? raw.trim() : ""
      if (!id) continue
      if (id === taskIds[index]) throw new Error(`tasks[${index}] 不能依赖自身`)
      if (!known.has(id) && !taskIds.includes(id)) {
        throw new Error(`tasks[${index}].dependsOnTaskIds 引用了不存在的任务: ${id}`)
      }
      explicit.add(id)
    }
    const deps = explicit.size
      ? [...explicit]
      : mode === "serial" && index > 0
        ? [taskIds[index - 1]]
        : []
    modes.push(mode)
    dependencies.push(deps)
  }

  const graph = new Map<string, readonly string[]>()
  for (const task of existing) graph.set(task.id, normalizeDependsOn(task.dependsOn))
  taskIds.forEach((id, index) => graph.set(id, dependencies[index]))
  assertAcyclic(graph)
  return { modes, dependencies }
}

/** delegate 单批任务的准备结果：只含纯数据，落盘动作仍由 TaskManager 负责。 */
export interface PreparedDelegateTask {
  task: LocalTask
  skills: SelectedSkill[]
  allowedRoots: string[]
  worktreeRequested: boolean
}

export interface PreparedDelegateBatch {
  run: TeamRun
  prepared: PreparedDelegateTask[]
}

/**
 * delegate 的参数校验与任务构建（不写盘、不调度）。
 * `validateCwd` 由调用方注入，避免 task-scheduler 静态依赖 task-worktree（会造成循环导入）。
 */
export async function prepareDelegateBatch(input: {
  store: Store
  request: DelegateRequest
  context: RequestContext
  validateCwd: (cwd: string, context: RequestContext) => Promise<string>
}): Promise<PreparedDelegateBatch> {
  const { store, request, context, validateCwd } = input
  if (!Array.isArray(request.tasks) || request.tasks.length === 0) throw new Error("tasks 不能为空")
  if (request.tasks.length > MAX_TASKS_PER_DELEGATE) throw new Error(`单次最多 ${MAX_TASKS_PER_DELEGATE} 个任务`)
  const config = store.config
  const allTasks = store.listTasks()
  const runId = randomId("run")
  const taskIds = request.tasks.map(() => randomId("task"))
  const batchMode = normalizeExecutionMode(request.executionMode)
  const instanceCounters = new Map<string, number>()
  for (const existing of allTasks) {
    if (existing.runId !== runId || typeof existing.instanceNumber !== "number") continue
    instanceCounters.set(existing.providerId, Math.max(instanceCounters.get(existing.providerId) ?? 0, existing.instanceNumber))
  }
  const plan = planDependencies(request.tasks, taskIds, batchMode, allTasks)
  const prepared: PreparedDelegateTask[] = []
  const modelCache = new Map<string, Awaited<ReturnType<typeof discoverProviderModels>>>()

  for (const [index, rawInput] of request.tasks.entries()) {
    const item = rawInput as LocalDelegateInput
    if (!item || typeof item !== "object") throw new Error(`tasks[${index}] 必须是对象`)
    const rawPrompt = assertPlainText(item.prompt, `tasks[${index}].prompt`, MAX_PROMPT_BYTES).trim()
    if (!rawPrompt) throw new Error(`tasks[${index}].prompt 不能为空`)
    const mode: TaskMode = item.mode === "edit" ? "edit" : "read"
    let provider: ProviderConfig | undefined
    const requestedId = typeof item.providerId === "string" ? item.providerId.trim() : ""
    const memberId = typeof item.memberId === "string" ? item.memberId.trim() : ""
    let member: TeamMember | undefined
    if (memberId) {
      member = config.members?.[memberId]
      if (!member) throw new Error(`未知成员: ${memberId}`)
      if (requestedId && requestedId !== "auto" && requestedId !== member.providerId) {
        throw new Error(`成员 ${memberId} 映射的 provider 与 providerId 不一致: ${requestedId}`)
      }
    }
    const resolvedId = member ? member.providerId : requestedId
    if (!resolvedId || resolvedId === "auto") {
      if (config.selectionMode === "manual") throw new Error("selectionMode=manual 时必须显式指定 providerId")
      const wantWsl = process.platform === "win32" && (item.cwd || context.cwd || process.cwd()).trim().startsWith("/")
      provider = chooseAutoProvider(config.providers, allTasks, wantWsl) ?? undefined
      if (!provider) throw new Error(wantWsl ? "没有已启用的 WSL CLI" : "没有已启用的 Windows/本机 CLI")
    } else {
      provider = config.providers[resolvedId]
      if (!provider) throw new Error(`未知 providerId: ${resolvedId}`)
      if (!provider.enabled) throw new Error(`provider 已禁用: ${resolvedId}`)
    }

    const cwd = isWslCommand(provider.custom?.executable?.trim() || provider.executable)
      ? await (await import("./wsl.js")).validateWslCwd(item.cwd || context.cwd || process.cwd(), [context.cwd, ...(context.additionalDirectories ?? []), ...(context.workspaceRoots ?? [])])
      : await validateCwd(item.cwd || context.cwd || process.cwd(), context)
    const requestedModel = typeof item.model === "string"
      ? assertPlainText(item.model, `tasks[${index}].model`, 200).trim()
      : ""
    const model = requestedModel || provider.model
    if (model && !provider.custom) {
      await assertProviderModelKnown(provider, model, {
        cacheFile: store.paths.modelsCache,
        cache: modelCache,
      })
    }
    const titleSource = (item.title ?? "").trim() || rawPrompt.split(/\r?\n/).find((line) => line.trim()) || `${provider.name} 任务`
    const title = assertPlainText(titleSource, `tasks[${index}].title`, 1000).trim().slice(0, 200)
    const skillIds = Array.isArray(item.skillIds)
      ? item.skillIds.filter((id): id is string => typeof id === "string").slice(0, 16)
      : []
    for (const id of skillIds) {
      if (!isValidId(id)) throw new Error(`skillId 无效: ${id}`)
    }
    const skillPaths = Array.isArray(item.skillPaths)
      ? item.skillPaths.filter((entry): entry is string => typeof entry === "string").slice(0, 16)
      : []
    const roots = [...(await skillRootsForRequest(config, context.cwd, context.additionalDirectories)), cwd]
    const skills = await resolveSelectedSkills({ skillIds, skillPaths }, config, roots)
    const worktreeRequested = item.worktree !== false
    const taskId = taskIds[index]
    const scopePaths = parseScopePaths(item.scopePaths)
    const modelSnapshot = model
      ? await resolveModelSnapshot(provider, model, { contextWindow: item.contextWindow?.trim() })
      : undefined
    const instanceNumber = (instanceCounters.get(provider.id) ?? 0) + 1
    instanceCounters.set(provider.id, instanceNumber)
    const task: LocalTask = {
      id: taskId,
      runId,
      sessionId: context.sessionId,
      providerId: provider.id,
      providerName: provider.name,
      title,
      prompt: rawPrompt,
      mode,
      model: model ?? "",
      reasoningEffort: item.reasoningEffort?.trim() || provider.reasoningEffort,
      contextWindow: item.contextWindow?.trim() || provider.contextWindow,
      status: "queued",
      createdAt: nowIso(),
      cwd,
      resumeMode: "none",
      skillIds: skills.map((skill) => skill.id),
      injectedSkills: [],
      events: [
        {
          seq: 1,
          at: nowIso(),
          type: "status",
          role: "system",
          text: `任务已排队，provider=${provider.name}`,
          data: {
            mode,
            cwd,
            selectionMode: config.selectionMode,
            settingsModel: provider.model || undefined,
            requestedModel: requestedModel || undefined,
            modelSnapshot: modelSnapshot ?? undefined,
          },
        },
      ],
      progress: { phase: "queued", label: "排队中" },
      dependsOn: plan.dependencies[index],
      order: index,
      executionMode: plan.modes[index],
      attempt: 1,
      instanceNumber,
      ownerPid: process.pid,
      ownerStartTime: processStartTime(),
      ...(modelSnapshot ? { modelSnapshot } : {}),
      ...(scopePaths ? { scopePaths } : {}),
      origin: item.origin === "chat" ? "chat" : "delegate",
    }
    if (member) task.memberSnapshot = freezeMemberSnapshot(member, nowIso())
    prepared.push({ task, skills, allowedRoots: roots, worktreeRequested })
  }

  warnScopeOverlaps(store, prepared.map((item) => item.task), allTasks)
  const runTitle = (request.title ?? "").trim() || (prepared.length === 1 ? prepared[0].task.title : `${prepared[0].task.title} 等 ${prepared.length} 个任务`)
  const run: TeamRun = {
    id: runId,
    title: clamp(runTitle.slice(0, 200), 200),
    createdAt: nowIso(),
    taskIds: prepared.map((item) => item.task.id),
    status: "running",
    executionMode: batchMode,
  }
  return { run, prepared }
}

export class CwdLockQueue {
  private locks = new Map<string, Promise<void>>()
  private waiters = new Map<string, number>()

  totalWaiters(): number {
    return [...this.waiters.values()].reduce((sum, value) => sum + value, 0)
  }

  async acquire(key: string): Promise<() => void> {
    const tail = this.locks.get(key) ?? Promise.resolve()
    let releaseCurrent: () => void = () => undefined
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve
    })
    const chained = tail.then(() => current)
    this.locks.set(key, chained)
    this.waiters.set(key, (this.waiters.get(key) ?? 0) + 1)
    try {
      await tail
    } finally {
      const remaining = (this.waiters.get(key) ?? 1) - 1
      if (remaining > 0) this.waiters.set(key, remaining)
      else this.waiters.delete(key)
    }
    let released = false
    return () => {
      if (released) return
      released = true
      releaseCurrent()
      if (this.locks.get(key) === chained) this.locks.delete(key)
    }
  }
}

/** 范围重叠只预警不阻断：Git worktree 仍隔离工作区。 */
export function warnScopeOverlaps(store: Store, batch: TeamTask[], existing: TeamTask[]): void {
  const batchIds = new Set(batch.map((task) => task.id))
  const runningEdits = existing.filter(
    (task) => !batchIds.has(task.id) && task.mode === "edit" && (task.status === "running" || task.status === "waiting_approval"),
  )
  const overlaps = detectScopeOverlaps([...batch, ...runningEdits])
  if (!overlaps.length) return
  const byId = new Map<string, TeamTask>([...batch, ...runningEdits].map((task) => [task.id, task]))
  for (const hit of overlaps) {
    if (!batchIds.has(hit.taskAId) && !batchIds.has(hit.taskBId)) continue
    for (const [id, peerId, peerTitle] of [
      [hit.taskAId, hit.taskBId, hit.taskBTitle],
      [hit.taskBId, hit.taskAId, hit.taskATitle],
    ] as const) {
      const text = `范围重叠预警：与 ${peerTitle || peerId} 的范围重叠 (${hit.overlappingPaths.join(", ")})`
      const data = { kind: "scope_overlap", peers: [peerId], paths: hit.overlappingPaths }
      if (batchIds.has(id)) {
        const target = byId.get(id)
        if (target) {
          target.events.push({ seq: (target.events.at(-1)?.seq ?? 0) + 1, at: nowIso(), type: "status", role: "system", text, data })
        }
      } else {
        store.appendEvent(id, { type: "status", role: "system", text, data })
      }
    }
  }
}

/** 是否存在其他同 providerId 的并发活跃任务（同管理器或在跑的同 cwd 任务）。 */
export function hasConcurrentSameProvider(store: Store, active: ReadonlySet<string>, task: TeamTask): boolean {
  const cwdKey = pathKey(task.cwd)
  for (const id of active) {
    if (id === task.id) continue
    const other = store.getTask(id)
    if (other && other.providerId === task.providerId) return true
  }
  for (const other of store.listTasks()) {
    if (other.id === task.id || other.providerId !== task.providerId) continue
    if (other.status !== "running" && other.status !== "waiting_approval") continue
    if (pathKey(other.cwd) === cwdKey) return true
  }
  return false
}

/**
 * Read-only upstream summary block decoupled from `memberView`: whenever a task
 * declares `dependsOn` (e.g. `team_conductor_meeting` roundtable/synthesis or
 * plain DAG chains without member snapshots), downstream CLIs receive redacted,
 * angle-escaped, budgeted non-instructional summaries of their upstream tasks.
 */
export function buildUpstreamContextBlocks(store: Store, task: TeamTask): string[] {
  if (!task.dependsOn?.length) return []
  const context = buildTeamContext({
    scope: "upstream_summary",
    tasks: store.listTasks(),
    currentTaskId: task.id,
    sessionId: task.sessionId,
    upstreamTaskIds: task.dependsOn,
  })
  return context.text ? [context.text] : []
}

/**
 * Read-only member blocks: a recommendation brief plus the whitelisted,
 * redacted, budgeted collaboration context.
 */
export function buildMemberBlocks(store: Store, task: TeamTask): string[] {
  const snapshot = task.memberSnapshot
  if (!snapshot) return []
  const blocks = [buildMemberBrief(snapshot)]
  const context = buildTeamContext({
    scope: snapshot.contextScope,
    tasks: store.listTasks(),
    currentTaskId: task.id,
    sessionId: task.sessionId,
    upstreamTaskIds: task.dependsOn,
  })
  if (context.text) blocks.push(context.text)
  return blocks
}

export function buildContextBlock(task: TeamTask): string {
  const pieces: string[] = [
    "<cli-team-context>",
    "原生会话恢复不可用，本回合使用上下文续接。以下内容来自同一逻辑会话的历史记录。",
    `原始任务：${clamp(task.prompt, 4000)}`,
  ]
  if (task.result) pieces.push(`上次结果：${clamp(task.result, 6000)}`)
  const sourceEvents = task.events.filter((event) => event.type === "message" || event.type === "result")
  if (sourceEvents.at(-1)?.role === "user") sourceEvents.pop()
  const recent = sourceEvents
    .slice(-6)
    .map((event) => `${event.role ?? "assistant"}: ${clamp(event.text, 2000)}`)
  if (recent.length) pieces.push(`最近消息：\n${recent.join("\n")}`)
  pieces.push("</cli-team-context>")
  return truncateBytes(pieces.join("\n"), MAX_CONTEXT_CHARS)
}

/** `detailPage` 分页参数（与 tools 侧入参保持一致）。 */
export interface DetailPageOptions {
  eventLimit?: number
  eventOffset?: number
  resultOffset?: number
  resultLimit?: number
  fullResult?: boolean
}

export interface DetailPageTruncation {
  resultTruncated: boolean
  resultTotalBytes: number
  resultReturnedBytes: number
  resultOffset: number
  hasMoreResult: boolean
  eventsTotal: number
  eventsReturned: number
  eventOffset: number
  hasMoreEvents: boolean
}

export interface DetailPageResult {
  task: TeamTask
  truncation: DetailPageTruncation
}

/**
 * detailPage 的纯分页构建：按 UTF-8 边界安全切分结果，并回填截断元数据。
 * 只读任务对象，不访问 Store，便于单测与复用。
 */
export function buildDetailPage(raw: TeamTask, options: DetailPageOptions = {}): DetailPageResult {
  const eventLimit = Math.max(1, Math.min(options.eventLimit ?? 200, 2000))
  const eventsTotal = raw.events.length
  const eventOffset = options.eventOffset !== undefined
    ? Math.max(0, Math.min(options.eventOffset, eventsTotal))
    : Math.max(0, eventsTotal - eventLimit)
  const events = raw.events.slice(eventOffset, eventOffset + eventLimit)
  const hasMoreEvents = options.eventOffset !== undefined
    ? eventOffset + events.length < eventsTotal
    : eventOffset > 0

  const fullStr = raw.result ?? ""
  const resultTotalBytes = Buffer.byteLength(fullStr, "utf8")
  const fullMode = options.fullResult === true
  let resultOffset = fullMode ? 0 : Math.max(0, Math.min(options.resultOffset ?? 0, resultTotalBytes))
  const resultLimit = fullMode
    ? Math.max(resultTotalBytes, 512 * 1024)
    : Math.max(1024, Math.min(options.resultLimit ?? 65536, 512 * 1024))
  let slicedResult = fullStr
  if (fullStr) {
    const buf = Buffer.from(fullStr, "utf8")
    while (resultOffset < buf.length && (buf[resultOffset] & 0xc0) === 0x80) resultOffset += 1
    let resultEnd = Math.min(buf.length, resultOffset + resultLimit)
    while (resultEnd > resultOffset && resultEnd < buf.length && (buf[resultEnd] & 0xc0) === 0x80) resultEnd -= 1
    slicedResult = buf.subarray(resultOffset, resultEnd).toString("utf8")
  }
  const resultReturnedBytes = Buffer.byteLength(slicedResult, "utf8")
  const hasMoreResult = resultOffset + resultReturnedBytes < resultTotalBytes
  const resultTruncated = Boolean(raw.resultTruncated) || resultOffset > 0 || hasMoreResult
  const projected: TeamTask = {
    ...raw,
    result: raw.result === undefined ? undefined : slicedResult,
    ...(resultTruncated ? { resultTruncated: true } : { resultTruncated: undefined }),
    events,
  }
  return {
    task: projected,
    truncation: {
      resultTruncated,
      resultTotalBytes,
      resultReturnedBytes,
      resultOffset,
      hasMoreResult,
      eventsTotal,
      eventsReturned: events.length,
      eventOffset,
      hasMoreEvents,
    },
  }
}
