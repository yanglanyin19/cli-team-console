import { spawn, type ChildProcess } from "node:child_process"
import { readFile, realpath, stat, unlink } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import type {
  ApprovalActor,
  ApprovalAuditRecord,
  ApprovalDecision,
  AntigravityPermissionProfile,
  DelegateTaskInput,
  ParamDegradation,
  PermissionDenial,
  ProviderConfig,
  TaskApproval,
  TaskExecutionMode,
  TeamMember,
  TeamRun,
  TeamTask,
  TaskMode,
  TaskStatus,
} from "../shared/types.js"
import { isQoderSdkWorkerRemoved, isRetryableStartupArgError } from "../shared/capabilities.js"
import {
  AcpAuthError,
  AcpSessionRunner,
  diagnoseGlobalAcpRules,
  mapAcpSessionUpdate,
  suggestAllowRuleForCommand,
  type AcpPermissionOption,
  type AcpPermissionRequest,
  type AcpSessionInfo,
} from "./acp-runner.js"
import { adapterFor, createParseState, type ParseState, type ProviderAdapter } from "./adapters.js"
import { createTaskEventSink } from "./event-coalescer.js"
import { buildSessionSettings, resolveUnrestricted } from "./antigravity-policy.js"
import {
  assertApprovalAuthority,
  classifyApprovalRequest,
  computeApprovalBatchDigest,
  type ApprovalClassification,
} from "./approval-policy.js"
import { providerSpawnEnv } from "./cli-env.js"
import {
  assertAcyclic,
  normalizeAttempt,
  normalizeDependsOn,
  normalizeExecutionMode,
} from "../shared/task-dag.js"
import { buildMemberBrief, freezeMemberSnapshot } from "../shared/team-members.js"
import { buildTeamContext } from "../shared/team-context.js"
import { featureEnabled } from "./features.js"
import type { HealthService } from "./health.js"
import { killProcessTree, LineSplitter, resolveSpawnSpec, wslWorktreeBlocked, type SpawnSpec } from "./process.js"
import { assertProviderModelKnown, discoverProviderModels } from "./models.js"
import { TaskRecovery, type TaskRecoveryResult } from "./task-recovery.js"
import { createProcessWatchdog, formatProcessFailure, waitForProcess, watchdogIdleTimeoutMs } from "./watchdog.js"
import { detectCrossModifiedFiles, detectScopeOverlaps } from "./concurrency-guard.js"
import { processStartTime } from "./process-identity.js"
import { createTaskWorktree, isGitRepository, listWorktreeChangedFiles } from "./worktree.js"
import {
  prepareSkillPlan,
  resolveSelectedSkills,
  skillRootsForRequest,
  type SelectedSkill,
  type SkillInjectionRecord,
} from "./skills.js"
import { isTerminalStatus, publicTask, type Store } from "./store.js"
import {
  assertPlainText,
  atomicWriteText,
  formatError,
  isPathInside,
  isRecord,
  isValidId,
  nowIso,
  pathKey,
  randomId,
  truncateBytes,
} from "./util.js"

export interface RequestContext {
  cwd?: string
  additionalDirectories: string[]
  /** Extra workspace roots that `validateCwd` may accept as a whitelist. */
  workspaceRoots?: string[]
  sessionId?: string
  /** MCP notifications/cancelled 传入的中断信号。 */
  signal?: AbortSignal
}

/** Forward-compatible delegate fields awaiting the shared types update. */
type LocalDelegateInput = DelegateTaskInput & {
  reasoningEffort?: string
  contextWindow?: string
  origin?: "delegate" | "chat"
}

/** Forward-compatible task fields awaiting the shared types update. */
type LocalTask = TeamTask & {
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
  run: TeamRun
  tasks: TeamTask[]
}

interface PendingApprovalEntry extends TaskApproval {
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
  actor?: ApprovalActor
  approvalId?: string
  note?: string
  command?: string
  hostAssessment?: string
  batchDigest?: string
}

interface TaskRuntime {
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
  }
  /** Detaches the idle/exit listeners bound to the current warm handle. */
  warmAcpCleanup?: () => void
  skills?: SelectedSkill[]
  allowedRoots: string[]
  worktreeRequested: boolean
  effectiveCwd?: string
  pendingApprovals: PendingApprovalEntry[]
}

class TaskCancelledError extends Error {
  constructor(message = "任务已取消") {
    super(message)
  }
}

const MAX_PROMPT_BYTES = 200 * 1024
const MAX_TASKS_PER_DELEGATE = 12
const MAX_CONTEXT_CHARS = 16_000

function parseScopePaths(raw: unknown): string[] | undefined {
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

const AGY_SESSION_TMP_PREFIX = "agy-settings"

/** One resolved Antigravity `--settings` session, or a refusal when the gate fails. */
interface AntigravitySessionBuild {
  sandboxAvailable: boolean | "probe"
  sessionSettingsPath?: string
  sessionMode?: "plan" | "auto" | "accept-edits"
  disableSlashCommands?: boolean
  unrestricted?: boolean
}

/** Human-readable text for each unrestricted-gate refusal code. */
const UNRESTRICTED_FAILURE_TEXT: Record<string, string> = {
  unrestricted_not_confirmed: "高权限免审未确认或已过期（24h），请在设置页重新确认",
  unrestricted_requires_worktree: "高权限免审仅允许在隔离 Git worktree 内使用",
  unrestricted_read_forbidden: "只读任务不允许高权限免审",
  unrestricted_switch_off: "未启用 Antigravity 受控 headless，高权限免审不可用",
}

/** Antigravity headless auto-denies any tool that needed an interactive prompt. */
const AGY_SOFT_DENY = /headless mode cannot prompt for, so it was auto-denied/i
const AGY_DENY_TOOL = /a tool required the "([a-z_]+)" permission/i
const AGY_DENY_HINT = /\(e\.g\.\s*([a-z_]+\(<target>\))\)/i
const AGY_MODE_DOWN = /warning:\s*--mode\s+([a-z-]+)\s+is not available:.*continuing in the default mode\./i

function clamp(textValue: string, limit: number): string {
  return textValue.length > limit ? `${textValue.slice(0, limit)}…` : textValue
}

function detectApprovalPrompt(line: string): { question: string; command?: string; allowInput: string; denyInput: string } | null {
  const plain = line.replace(/\x1b\[[0-9;]*m/g, " ").replace(/\s+/g, " ").trim()
  if (plain.length < 12 || plain.length > 1200) return null
  if (!/(?:permission|approval|approve|authorize|authorization|allow|permit|confirm)/i.test(plain)) return null
  const yesNo = /(?:\(y\/n\)|\[y\/n\]|\byes\/no\b|\by\/n\b)/i.test(plain)
  const question = /\?/.test(plain) || /press enter|continue\?/i.test(plain)
  if (!yesNo && !question) return null
  if (!yesNo && !/(?:tool|command|file|write|edit|bash|execute|access|modify|proceed|continue)/i.test(plain)) return null
  const command =
  /\bBash\s*\(([^)]+)\)/i.exec(plain)?.[1]?.trim() ||
  /\b(?:command|cmd)\s*[:=]\s*([^\n?]+)/i.exec(plain)?.[1]?.trim()
  return {
    question: clamp(plain, 800),
    command: command ? clamp(command, 2000) : undefined,
    allowInput: yesNo ? "y\n" : "\n",
    denyInput: "n\n",
  }
}

function taskSummary(task: TeamTask): Record<string, unknown> {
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

export { taskSummary }

function isTerminal(status: TaskStatus): boolean {
  return isTerminalStatus(status)
}

async function realpathOrResolve(candidate: string): Promise<string> {
  try {
    return await realpath(candidate)
  } catch {
    return path.resolve(candidate)
  }
}

/**
 * Validate a requested working directory.
 *
 * Rejects empty/NUL/overlong/nonexistent/non-directory paths, `..` traversal
 * that resolves outside every whitelisted root, and symlink escapes (the
 * realpath of the candidate must still sit inside a realpath'd root).
 */
export async function validateCwd(cwd: string, context: RequestContext): Promise<string> {
  if (!cwd.trim()) throw new Error("cwd 不能为空")
  if (cwd.includes("\u0000")) throw new Error("cwd 含非法字符")
  if (cwd.length > 1024) throw new Error("cwd 过长")
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(cwd)) {
    // Relative traversal is always suspicious; an absolute path that escapes
    // its root is caught below by the realpath containment check.
    if (!path.isAbsolute(cwd)) throw new Error("cwd 不允许包含 .. 路径穿越")
  }
  const absolute = path.resolve(cwd)
  let info
  try {
    info = await stat(absolute)
  } catch {
    throw new Error(`cwd 不存在: ${cwd}`)
  }
  if (!info.isDirectory()) throw new Error(`cwd 不是目录: ${cwd}`)
  const roots = [context.cwd, ...(context.additionalDirectories ?? []), ...(context.workspaceRoots ?? [])]
    .filter((item): item is string => !!item?.trim())
  if (roots.length) {
    const real = await realpathOrResolve(absolute)
    let allowed = false
    for (const root of roots) {
      const realRoot = await realpathOrResolve(root)
      if (isPathInside(realRoot, real)) {
        allowed = true
        break
      }
    }
    if (!allowed) throw new Error("cwd 超出当前请求 cwd / additionalDirectories / workspaceRoots 范围")
  }
  return absolute
}

/**
 * Stable identity of an ACP session's launch baseline.
 *
 * Any change to cwd, permission profile, unrestricted gate, mode, model,
 * reasoning effort, skills or extra directories must spawn a fresh process
 * instead of reusing the warm one.
 */
export function buildAcpBaselineKey(input: {
  cwd: string
  profile: string
  unrestricted: boolean
  mode: TaskMode
  model: string
  reasoningEffort: string
  skillIds: readonly string[]
  addDirs: readonly string[]
}): string {
  const normalizeList = (values: readonly string[], keyOf: (value: string) => string): string[] =>
    [...new Set(values.map((value) => value.trim()).filter(Boolean).map(keyOf))].sort()
  return JSON.stringify({
    cwd: pathKey(input.cwd),
    profile: input.profile,
    unrestricted: input.unrestricted,
    mode: input.mode,
    model: input.model.trim(),
    reasoningEffort: input.reasoningEffort.trim(),
    skillIds: normalizeList(input.skillIds, (value) => value),
    addDirs: normalizeList(input.addDirs, (value) => pathKey(value)),
  })
}

function chooseAutoProvider(providers: Record<string, ProviderConfig>, tasks: TeamTask[], wantWsl = false): ProviderConfig | null {
  const order = ["claude", "codex", "opencode", "qwen", "codebuddy"]
  const enabled = Object.values(providers).filter((p) => p.enabled && (p.custom?.executable?.trim() || p.executable).startsWith("/") === wantWsl)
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

function environmentBlock(task: Pick<TeamTask, "mode" | "cwd">, effectiveCwd: string, worktreePath?: string, branch?: string): string {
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

export class TaskManager {
  private store: Store
  private health: HealthService
  private runtimes = new Map<string, TaskRuntime>()
  private active = new Set<string>()
  private starting = new Set<string>()
  private cwdLocks = new Map<string, Promise<void>>()
  private cwdWaiters = new Map<string, number>()
  private shuttingDown = false
  private recovery: TaskRecovery

  constructor(store: Store, health: HealthService) {
    this.store = store
    this.health = health
    this.recovery = new TaskRecovery(store, () => this.pump())
  }

  async retry(taskId: string, reason?: string): Promise<TeamTask> {
    return this.recovery.retry(taskId, reason)
  }

  async takeover(taskId: string, providerId: TeamTask["providerId"], reason?: string): Promise<TaskRecoveryResult> {
    return this.recovery.takeover(taskId, providerId, reason)
  }

  /** 全局并发上限：不再被 8 截断，最大 32。 */
  private globalMaxParallel(): number {
    return Math.max(1, Math.min(32, this.store.config.maxParallel))
  }

  private perProviderMaxParallel(): number {
    const raw = Number(this.store.config.maxParallelPerProvider)
    return Math.max(1, Math.min(16, Number.isFinite(raw) && raw > 0 ? raw : 2))
  }

  /** 各 provider 当前活跃任务数（running / waiting_approval / 本管理器正在启动）。 */
  private activeProviderCounts(): Map<string, number> {
    const counts = new Map<string, number>()
    const counted = new Set<string>()
    for (const task of this.store.listTasks()) {
      if (task.status !== "running" && task.status !== "waiting_approval") continue
      counts.set(task.providerId, (counts.get(task.providerId) ?? 0) + 1)
      counted.add(task.id)
    }
    for (const id of this.active) {
      if (counted.has(id)) continue
      const task = this.store.getTask(id)
      if (!task) continue
      counts.set(task.providerId, (counts.get(task.providerId) ?? 0) + 1)
    }
    return counts
  }

  private readOnlyState(): { mode: boolean; reason?: string } {
    const mode = this.store.isReadOnly?.() === true
    const reason = this.store.readOnlyReasonText?.()
    return { mode, reason: reason?.trim() || undefined }
  }

  pump(): void {
    if (this.shuttingDown) return
    this.resolveBlockedTasks()
    const max = this.globalMaxParallel()
    const perProvider = this.perProviderMaxParallel()
    const activeByProvider = this.activeProviderCounts()
    while (this.active.size < max) {
      const next = this.store
        .listTasks()
        .find(
          (task) =>
            task.status === "queued" &&
            !this.active.has(task.id) &&
            !this.starting.has(task.id) &&
            this.dependenciesSatisfied(task) &&
            this.serialSlotFree(task) &&
            (activeByProvider.get(task.providerId) ?? 0) < perProvider,
        )
      if (!next) break
      // 同批同步累加，保证同一 Provider 不会超过单 CLI 并发上限。
      activeByProvider.set(next.providerId, (activeByProvider.get(next.providerId) ?? 0) + 1)
      this.starting.add(next.id)
      this.active.add(next.id)
      void this.execute(next.id)
        .catch((error) => {
          process.stderr.write(`cli-team-console: task ${next.id} crashed: ${formatError(error)}\n`)
        })
        .finally(() => {
          this.starting.delete(next.id)
          this.active.delete(next.id)
          this.pump()
        })
    }
  }

  /** Upstream ids that already ended without success (or vanished) and block this task. */
  private blockingUpstream(task: TeamTask): string[] {
    const blocked: string[] = []
    for (const id of normalizeDependsOn(task.dependsOn)) {
      const upstream = this.store.getTask(id)
      if (!upstream) {
        blocked.push(id)
        continue
      }
      if (isTerminal(upstream.status) && upstream.status !== "succeeded") blocked.push(id)
    }
    return blocked
  }

  private dependenciesSatisfied(task: TeamTask): boolean {
    for (const id of normalizeDependsOn(task.dependsOn)) {
      if (this.store.getTask(id)?.status !== "succeeded") return false
    }
    return true
  }

  /** Serial tasks of one run never execute at the same time. */
  private serialSlotFree(task: TeamTask): boolean {
    if (normalizeExecutionMode(task.executionMode) !== "serial") return true
    for (const id of this.active) {
      const other = this.store.getTask(id)
      if (!other || other.runId !== task.runId) continue
      if (normalizeExecutionMode(other.executionMode) === "serial") return false
    }
    return true
  }

  /** Cascade upstream failures into blocked_by_upstream until the graph is stable. */
  private resolveBlockedTasks(): void {
    let changed = true
    while (changed) {
      changed = false
      for (const task of this.store.listTasks()) {
        if (task.status !== "queued") continue
        const blocked = this.blockingUpstream(task)
        if (!blocked.length) continue
        this.blockTask(task, blocked)
        changed = true
      }
    }
  }

  private blockTask(task: TeamTask, upstreamIds: string[]): void {
    const reason = `上游任务未成功，已跳过：${upstreamIds.join(", ")}`
    this.store.appendEvent(task.id, {
      type: "status",
      role: "system",
      text: reason,
      data: { blockedByUpstream: upstreamIds },
    })
    void this.store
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
    this.store.recomputeRunStatus(task.runId)
  }

  /** Real scheduler state for the flow view (concurrency + same-cwd mutex). */
  schedulerInfo(): {
    maxParallel: number
    maxParallelPerProvider: number
    runningCount: number
    queuedCount: number
    activeCwds: string[]
    cwdBlockedQueued: number
    activeByProvider: Record<string, number>
    readOnlyMode: boolean
    readOnlyReason?: string
  } {
    const tasks = this.store.listTasks()
    const running = tasks.filter((task) => task.status === "running" || task.status === "waiting_approval")
    const queued = tasks.filter((task) => task.status === "queued")
    // Only edit tasks running in place (no worktree) hold the per-cwd lock.
    const lockedCwds = new Set(
      running
        .filter((task) => task.mode === "edit" && !task.worktreePath)
        .map((task) => pathKey(task.cwd)),
    )
    const waiterCount = [...this.cwdWaiters.values()].reduce((sum, value) => sum + value, 0)
    const activeByProvider: Record<string, number> = {}
    for (const [providerId, count] of this.activeProviderCounts()) activeByProvider[providerId] = count
    const readOnly = this.readOnlyState()
    return {
      maxParallel: this.globalMaxParallel(),
      maxParallelPerProvider: this.perProviderMaxParallel(),
      runningCount: running.length,
      queuedCount: queued.length,
      activeCwds: [...new Set(running.map((task) => task.cwd))],
      cwdBlockedQueued: Math.max(waiterCount, queued.filter((task) => lockedCwds.has(pathKey(task.cwd))).length),
      activeByProvider,
      readOnlyMode: readOnly.mode,
      readOnlyReason: readOnly.reason,
    }
  }

  private runtimeFor(taskId: string): TaskRuntime {
    let runtime = this.runtimes.get(taskId)
    if (!runtime) {
      runtime = {
        cancelRequested: false,
        skills: [],
        allowedRoots: [],
        worktreeRequested: true,
        pendingApprovals: [],
      }
      this.runtimes.set(taskId, runtime)
    }
    return runtime
  }

  /**
   * Resolves the real dependency list of every task of the batch and rejects a
   * cyclic graph before anything is persisted.
   * - explicit `dependsOnIndexes` / `dependsOnTaskIds` always win;
   * - `serial` without explicit dependencies chains onto the previous task;
   * - `parallel` and `standalone` start without dependencies.
   */
  private planDependencies(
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

  private async acquireCwdLock(key: string): Promise<() => void> {
    const tail = this.cwdLocks.get(key) ?? Promise.resolve()
    let releaseCurrent: () => void = () => undefined
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve
    })
    const chained = tail.then(() => current)
    this.cwdLocks.set(key, chained)
    this.cwdWaiters.set(key, (this.cwdWaiters.get(key) ?? 0) + 1)
    try {
      await tail
    } finally {
      const remaining = (this.cwdWaiters.get(key) ?? 1) - 1
      if (remaining > 0) this.cwdWaiters.set(key, remaining)
      else this.cwdWaiters.delete(key)
    }
    let released = false
    return () => {
      if (released) return
      released = true
      releaseCurrent()
      if (this.cwdLocks.get(key) === chained) this.cwdLocks.delete(key)
    }
  }

  async delegate(request: DelegateRequest, context: RequestContext): Promise<DelegateResult> {
    this.store.assertWritable?.()
    if (!Array.isArray(request.tasks) || request.tasks.length === 0) throw new Error("tasks 不能为空")
    if (request.tasks.length > MAX_TASKS_PER_DELEGATE) throw new Error(`单次最多 ${MAX_TASKS_PER_DELEGATE} 个任务`)
    const config = this.store.config
    const allTasks = this.store.listTasks()
    const runId = randomId("run")
    const taskIds = request.tasks.map(() => randomId("task"))
    const batchMode = normalizeExecutionMode(request.executionMode)
    // 同一 run 内每个 provider 独立递增的实例编号，绝不复用画布 placement index。
    const instanceCounters = new Map<string, number>()
    for (const existing of allTasks) {
      if (existing.runId !== runId || typeof existing.instanceNumber !== "number") continue
      instanceCounters.set(existing.providerId, Math.max(instanceCounters.get(existing.providerId) ?? 0, existing.instanceNumber))
    }
    // Dependencies are resolved and validated before anything is persisted, so a
    // cyclic request never leaves half-created tasks behind.
    const plan = this.planDependencies(request.tasks, taskIds, batchMode, allTasks)

    interface Prepared {
      task: TeamTask
      skills: SelectedSkill[]
      allowedRoots: string[]
      worktreeRequested: boolean
    }
    const prepared: Prepared[] = []
    const modelCache = new Map<string, Awaited<ReturnType<typeof discoverProviderModels>>>()

    for (const [index, rawInput] of request.tasks.entries()) {
      const input = rawInput as LocalDelegateInput
      if (!input || typeof input !== "object") throw new Error(`tasks[${index}] 必须是对象`)
      const rawPrompt = assertPlainText(input.prompt, `tasks[${index}].prompt`, MAX_PROMPT_BYTES).trim()
      if (!rawPrompt) throw new Error(`tasks[${index}].prompt 不能为空`)
      const mode: TaskMode = input.mode === "edit" ? "edit" : "read"
      let provider: ProviderConfig | undefined
      const requestedId = typeof input.providerId === "string" ? input.providerId.trim() : ""
      // An explicit memberId resolves to its provider and is frozen on the task.
      // Role, capabilities and default skills stay recommendations only: they
      // never change mode, skills, worktree, tool approval or sandbox scope.
      const memberId = typeof input.memberId === "string" ? input.memberId.trim() : ""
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
        const wantWsl = process.platform === "win32" && (input.cwd || context.cwd || process.cwd()).trim().startsWith("/")
        provider = chooseAutoProvider(config.providers, allTasks, wantWsl) ?? undefined
        if (!provider) throw new Error(wantWsl ? "没有已启用的 WSL CLI" : "没有已启用的 Windows/本机 CLI")
      } else {
        provider = config.providers[resolvedId]
        if (!provider) throw new Error(`未知 providerId: ${resolvedId}`)
        if (!provider.enabled) throw new Error(`provider 已禁用: ${resolvedId}`)
      }

      const cwd = (provider.custom?.executable?.trim() || provider.executable)?.startsWith("/") ? await (await import("./wsl.js")).validateWslCwd(input.cwd || context.cwd || process.cwd(), [context.cwd, ...(context.additionalDirectories ?? []), ...(context.workspaceRoots ?? [])]) : await validateCwd(input.cwd || context.cwd || process.cwd(), context)
      const requestedModel = typeof input.model === "string"
        ? assertPlainText(input.model, `tasks[${index}].model`, 200).trim()
        : ""
      const model = requestedModel || provider.model
      if (model && !provider.custom) {
        await assertProviderModelKnown(provider, model, {
          cacheFile: this.store.paths.modelsCache,
          cache: modelCache,
        })
      }
      const titleSource = (input.title ?? "").trim() || rawPrompt.split(/\r?\n/).find((line) => line.trim()) || `${provider.name} 任务`
      const title = assertPlainText(titleSource, `tasks[${index}].title`, 1000).trim().slice(0, 200)
      const skillIds = Array.isArray(input.skillIds)
        ? input.skillIds.filter((id): id is string => typeof id === "string").slice(0, 16)
        : []
      for (const id of skillIds) {
        if (!isValidId(id)) throw new Error(`skillId 无效: ${id}`)
      }
      const skillPaths = Array.isArray(input.skillPaths)
        ? input.skillPaths.filter((item): item is string => typeof item === "string").slice(0, 16)
        : []
      const roots = [...skillRootsForRequest(config, context.cwd, context.additionalDirectories), cwd]
      const skills = await resolveSelectedSkills({ skillIds, skillPaths }, config, roots)
      const worktreeRequested = input.worktree !== false
      const taskId = taskIds[index]
      const scopePaths = parseScopePaths(input.scopePaths)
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
        reasoningEffort: input.reasoningEffort?.trim() || provider.reasoningEffort,
        contextWindow: input.contextWindow?.trim() || provider.contextWindow,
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
        ...(scopePaths ? { scopePaths } : {}),
        origin: input.origin === "chat" ? "chat" : "delegate",
      }
      // Frozen at dispatch: later member edits or removal never rewrite history.
      // With `team.memberView` off no member facts are frozen at all: the task
      // keeps the plain provider contract and no brief/context is assembled.
      if (member && featureEnabled("memberView")) task.memberSnapshot = freezeMemberSnapshot(member, nowIso())
      prepared.push({ task, skills, allowedRoots: roots, worktreeRequested })
    }

    this.warnScopeOverlaps(prepared.map((item) => item.task), allTasks)
    const runTitle = (request.title ?? "").trim() || (prepared.length === 1 ? prepared[0].task.title : `${prepared[0].task.title} 等 ${prepared.length} 个任务`)
    const run: TeamRun = {
      id: runId,
      title: clamp(runTitle.slice(0, 200), 200),
      createdAt: nowIso(),
      taskIds: prepared.map((item) => item.task.id),
      status: "running",
      executionMode: batchMode,
    }
    this.store.addRun(run)
    for (const item of prepared) {
      this.store.addTask(item.task)
      const runtime = this.runtimeFor(item.task.id)
      runtime.skills = item.skills
      runtime.allowedRoots = item.allowedRoots
      runtime.worktreeRequested = item.worktreeRequested
      runtime.cancelRequested = false
    }
    setImmediate(() => this.pump())
    return { run, tasks: prepared.map((item) => item.task) }
  }

  /** 范围重叠只预警不阻断：Git worktree 仍隔离工作区。 */
  private warnScopeOverlaps(batch: TeamTask[], existing: TeamTask[]): void {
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
          this.store.appendEvent(id, { type: "status", role: "system", text, data })
        }
      }
    }
  }

  async send(
    taskId: string,
    prompt: string,
    context: RequestContext,
    overrides: {
      model?: string
      reasoningEffort?: string
      contextWindow?: string
      skillIds?: string[]
      mode?: TaskMode
    } = {},
  ): Promise<TeamTask> {
    const task = await this.store.ensureTaskLogLoaded(taskId)
    if (!task) throw new Error(`任务不存在: ${taskId}`)
    if (task.status === "running" || task.status === "queued" || task.status === "waiting_approval") {
      throw new Error("任务仍在运行，请等待完成或先取消")
    }
    const body = assertPlainText(prompt, "prompt", MAX_PROMPT_BYTES).trim()
    if (!body) throw new Error("prompt 不能为空")
    const provider = this.store.config.providers[task.providerId]
    if (!provider) throw new Error(`provider 不存在: ${task.providerId}`)
    if (!provider.enabled) throw new Error(`provider 已禁用: ${task.providerId}`)
    const runtime = this.runtimeFor(taskId)
    const roots = [...skillRootsForRequest(this.store.config, context.cwd, context.additionalDirectories), task.cwd]
    runtime.allowedRoots = roots.length ? roots : [task.cwd]

    // Model overrides go through the same strict discovery as dispatch; an
    // unknown id is a hard error and never silently falls back.
    const nextModel = overrides.model === undefined
      ? undefined
      : assertPlainText(overrides.model, "model", 200).trim()
    if (overrides.model !== undefined && !nextModel) throw new Error("model 不能为空")
    if (nextModel && !provider.custom) {
      await assertProviderModelKnown(provider, nextModel, { cacheFile: this.store.paths.modelsCache })
    }
    let nextSkills: SelectedSkill[] | undefined
    if (overrides.skillIds !== undefined) {
      const skillIds = overrides.skillIds
        .filter((id): id is string => typeof id === "string")
        .slice(0, 16)
      for (const id of skillIds) {
        if (!isValidId(id)) throw new Error(`skillId 无效: ${id}`)
      }
      nextSkills = await resolveSelectedSkills({ skillIds }, this.store.config, runtime.allowedRoots)
    }

    if (!runtime.skills) {
      try {
        runtime.skills = task.skillIds.length
          ? await resolveSelectedSkills({ skillIds: task.skillIds }, this.store.config, runtime.allowedRoots)
          : []
      } catch (error) {
        runtime.skills = []
        this.store.appendEvent(taskId, {
          type: "raw",
          role: "system",
          text: `无法恢复任务技能，本次跟进不注入技能：${formatError(error)}`,
        })
      }
    }
    if (nextSkills) runtime.skills = nextSkills
    const nextMode: TaskMode | undefined =
      overrides.mode === "edit" ? "edit" : overrides.mode === "read" ? "read" : undefined
    runtime.followUpPrompt = body
    runtime.cancelRequested = false
    runtime.cancelReason = undefined
    runtime.interruptReason = undefined
    runtime.pendingApprovals = []
    if (task.worktreePath) runtime.worktreeRequested = true
    await this.store.updateTask(
      taskId,
      (current) => {
        current.status = "queued"
        current.error = undefined
        current.exitCode = undefined
        current.finishedAt = undefined
        current.startedAt = undefined
        current.blockedByUpstream = undefined
        current.pendingApprovals = undefined
        current.attempt = normalizeAttempt(current.attempt) + 1
        current.progress = { phase: "queued", label: "追加指令排队中" }
        if (nextModel) current.model = nextModel
        if (overrides.reasoningEffort !== undefined) {
          current.reasoningEffort = overrides.reasoningEffort.trim() || undefined
        }
        if (overrides.contextWindow !== undefined) {
          current.contextWindow = overrides.contextWindow.trim() || undefined
        }
        if (nextMode) current.mode = nextMode
        if (nextSkills) current.skillIds = nextSkills.map((skill) => skill.id)
      },
      true,
    )
    const overridden: string[] = []
    if (nextModel) overridden.push(`model=${nextModel}`)
    if (overrides.reasoningEffort !== undefined) overridden.push(`reasoningEffort=${overrides.reasoningEffort.trim() || "(清除)"}`)
    if (overrides.contextWindow !== undefined) overridden.push(`contextWindow=${overrides.contextWindow.trim() || "(清除)"}`)
    if (nextMode) overridden.push(`mode=${nextMode}`)
    if (nextSkills) overridden.push(`skillIds=${nextSkills.map((skill) => skill.id).join(",") || "(空)"}`)
    if (overridden.length) {
      this.store.appendEvent(taskId, {
        type: "status",
        role: "system",
        text: `本轮覆写参数：${overridden.join(", ")}`,
        data: {
          kind: "chat_param_override",
          model: nextModel,
          reasoningEffort: overrides.reasoningEffort,
          contextWindow: overrides.contextWindow,
          mode: nextMode,
          skillIds: nextSkills?.map((skill) => skill.id),
        },
      })
    }
    this.store.appendEvent(taskId, { type: "message", role: "user", text: truncateBytes(body, 8000) })
    this.store.recomputeRunStatus(task.runId)
    setImmediate(() => this.pump())
    return this.store.getTask(taskId) as TeamTask
  }

  async cancel(taskId: string, reason = "用户取消"): Promise<TeamTask> {
    const task = this.store.getTask(taskId)
    if (!task) throw new Error(`任务不存在: ${taskId}`)
    if (isTerminal(task.status)) return task
    const runtime = this.runtimeFor(taskId)
    runtime.cancelRequested = true
    runtime.cancelReason = reason
    if (task.status === "queued") {
      this.store.appendEvent(taskId, { type: "status", role: "system", text: `任务已取消：${reason}` })
      await this.store.updateTask(
        taskId,
        (current) => {
          current.status = "cancelled"
          current.finishedAt = nowIso()
          current.error = reason
          current.progress = { phase: "done", label: "已取消" }
        },
        true,
      )
      this.store.recomputeRunStatus(task.runId)
      if (runtime.child) await killProcessTree(runtime.child, 6000)
      const queuedAcp = runtime.acp
      runtime.acp = undefined
      if (queuedAcp) {
        if (queuedAcp.sessionId) await queuedAcp.runner.cancel(queuedAcp.sessionId).catch(() => undefined)
        await queuedAcp.runner.close().catch(() => undefined)
      }
      if (await this.closeWarmAcp(runtime)) {
        await this.store.updateTask(taskId, (current) => {
          ;(current as LocalTask).acpWarmActive = false
        })
      }
      return this.store.getTask(taskId) as TeamTask
    }
    this.store.appendEvent(taskId, { type: "status", role: "system", text: `正在取消任务：${reason}` })
    this.store.updateTask(taskId, (current) => {
      current.progress = { phase: "finishing", label: "取消中" }
    })
    const runningAcp = runtime.acp
    runtime.acp = undefined
    if (runningAcp) {
      if (runningAcp.sessionId) await runningAcp.runner.cancel(runningAcp.sessionId).catch(() => undefined)
      await runningAcp.runner.close().catch(() => undefined)
    }
    if (await this.closeWarmAcp(runtime)) {
      await this.store.updateTask(taskId, (current) => {
        ;(current as LocalTask).acpWarmActive = false
      })
    }
    if (runtime.child) await killProcessTree(runtime.child, 6000)
    return (this.store.getTask(taskId) ?? task) as TeamTask
  }

  /**
   * Close the chat session (warm ACP handle or an active ACP turn) on demand.
   * Never fails when there is nothing to close.
   */
  async closeChatSession(taskId: string): Promise<{ closed: boolean; task?: TeamTask }> {
    const task = this.store.getTask(taskId)
    if (!task) return { closed: false }
    const runtime = this.runtimeFor(taskId)
    let closed = false
    const activeAcp = runtime.acp
    runtime.acp = undefined
    if (activeAcp) {
      if (activeAcp.sessionId) await activeAcp.runner.cancel(activeAcp.sessionId).catch(() => undefined)
      await activeAcp.runner.close().catch(() => undefined)
      closed = true
    }
    if (await this.closeWarmAcp(runtime)) closed = true
    if (closed) {
      await this.store.updateTask(taskId, (current) => {
        ;(current as LocalTask).acpWarmActive = false
      })
      this.store.appendEvent(taskId, {
        type: "status",
        role: "system",
        text: "ACP 会话已关闭",
        data: { kind: "acp_session_closed" },
      })
    }
    return { closed, task: this.store.getTask(taskId) }
  }

  private toPublicApproval(entry: PendingApprovalEntry): TaskApproval {
    return {
      id: entry.id,
      question: entry.question,
      command: entry.command,
      status: entry.status,
      requestedAt: entry.requestedAt,
      resolvedAt: entry.resolvedAt,
      decision: entry.decision,
      riskLevel: entry.riskLevel,
      riskReasons: entry.riskReasons,
      ...(entry.hostAssessment ? { hostAssessment: entry.hostAssessment } : {}),
      ...(entry.actor ? { actor: entry.actor } : {}),
      ...(entry.escalatedToUser ? { escalatedToUser: true } : {}),
      ...(entry.batchDigest ? { batchDigest: entry.batchDigest } : {}),
    }
  }

  /** 将多槽队列同步到持久化任务记录；队列非空保持 waiting_approval，清空后恢复 running。 */
  private async syncTaskApprovals(
    taskId: string,
    runtime: TaskRuntime,
    lastResolved?: TaskApproval,
    workingLabel?: string,
  ): Promise<void> {
    const queue = runtime.pendingApprovals.map((entry) => this.toPublicApproval(entry))
    await this.store.updateTask(
      taskId,
      (current) => {
        if (queue.length > 0) {
          current.pendingApprovals = queue
          current.approval = queue[0]
          if (!isTerminalStatus(current.status)) {
            current.status = "waiting_approval"
            const suffix = queue.length > 1 ? `（队列 ${queue.length} 项）` : ""
            current.progress = {
              phase: "reviewing",
              label: `${queue[0].escalatedToUser ? "等待用户审批" : "等待授权"}${suffix}`,
            }
          }
          return
        }
        current.pendingApprovals = undefined
        if (lastResolved) current.approval = lastResolved
        if (current.status === "waiting_approval") {
          current.status = "running"
          current.progress = { phase: "working", label: workingLabel ?? "执行中" }
        }
      },
      true,
    )
  }

  private buildAuditRecord(input: {
    taskId: string
    entry: PendingApprovalEntry
    classification: ApprovalClassification
    actor: ApprovalActor
    action: ApprovalDecision | "escalate"
    note?: string
    hostAssessment?: string
    batchDigest?: string
    blockedByGuard?: boolean
  }): ApprovalAuditRecord {
    return {
      id: randomId("audit"),
      at: nowIso(),
      taskId: input.taskId,
      approvalId: input.entry.id,
      actor: input.actor,
      action: input.action,
      riskLevel: input.classification.riskLevel,
      reasons: [...input.classification.reasons],
      ...(input.entry.command ? { command: input.entry.command } : {}),
      question: input.entry.question,
      ...(input.hostAssessment ? { hostAssessment: clamp(input.hostAssessment, 1000) } : {}),
      ...(input.note ? { note: clamp(input.note, 500) } : {}),
      ...(input.batchDigest ? { batchDigest: input.batchDigest } : {}),
      ...(input.blockedByGuard ? { blockedByGuard: true } : {}),
    }
  }

  /**
   * 审批放行/拒绝统一入口：严格“先独立落盘审计 → 硬拦截鉴权 → 再写回 stdin/ACP”。
   * `actor === "host"` 且操作为高危或越界时，强制落盘拦截记录并拒绝执行。
   */
  async approve(
    taskId: string,
    decision: ApprovalDecision,
    optionsOrNote?: string | ApproveOptions,
    legacyCommand?: string,
  ): Promise<TeamTask> {
    if (decision !== "allow" && decision !== "deny") throw new Error("decision 只能是 allow 或 deny")
    const opts: ApproveOptions =
      typeof optionsOrNote === "string"
        ? { actor: "user", note: optionsOrNote, command: legacyCommand }
        : isRecord(optionsOrNote)
          ? (optionsOrNote as ApproveOptions)
          : { actor: "user", command: legacyCommand }
    const actor: ApprovalActor = opts.actor === "host" ? "host" : "user"
    const command = opts.command
    const note = opts.note
    const task = this.store.getTask(taskId)
    if (!task) throw new Error(`任务不存在: ${taskId}`)
    const runtime = this.runtimeFor(taskId)
    const targetIndex = opts.approvalId
      ? runtime.pendingApprovals.findIndex((item) => item.id === opts.approvalId)
      : 0
    if (task.status !== "waiting_approval" || targetIndex < 0 || !runtime.pendingApprovals[targetIndex]) {
      throw new Error(opts.approvalId ? `未找到等待中的授权请求: ${opts.approvalId}` : "该任务当前没有等待中的授权请求")
    }
    const entry = runtime.pendingApprovals[targetIndex]
    const effectiveCommand = decision === "allow" && command?.trim() ? command.trim() : entry.command
    const classification = classifyApprovalRequest({
      question: entry.question,
      command: effectiveCommand,
      tool: entry.tool,
      target: entry.target,
      taskCwd: task.cwd,
      worktreePath: task.worktreePath,
      channel: entry.channel,
    })

    // 不可绕过高危栅栏：宿主越权 allow 必须先记拦截审计再抛错，绝不写 stdin/ACP。
    try {
      assertApprovalAuthority({ actor, decision, classification })
    } catch (guardError) {
      const blockedRecord = this.buildAuditRecord({
        taskId,
        entry: { ...entry, command: effectiveCommand },
        classification,
        actor,
        action: decision,
        note,
        hostAssessment: opts.hostAssessment ?? classification.summaryZh,
        batchDigest: opts.batchDigest,
        blockedByGuard: true,
      })
      await this.store.appendApprovalAudit(blockedRecord as unknown as Record<string, unknown>).catch(() => undefined)
      this.store.appendEvent(taskId, {
        type: "status",
        role: "system",
        text: `高危栅栏已拦截宿主放行：${formatError(guardError)}`,
        data: {
          kind: "approval_blocked_by_guard",
          approvalId: entry.id,
          actor,
          riskLevel: classification.riskLevel,
          reasons: classification.reasons,
        },
      })
      throw guardError
    }

    const hostAssessment = opts.hostAssessment?.trim() || entry.hostAssessment || classification.summaryZh
    // 先检查通道可用性，再落审计、再写入真实外部进程通道，避免失效通道写虚假放行。
    if (entry.channel === "acp") {
      if (!runtime.acp || entry.acpRequestId === undefined) {
        throw new Error("ACP 会话未保持等待中的权限请求")
      }
    } else {
      const stdin = runtime.child?.stdin
      if (!stdin || stdin.destroyed || !stdin.writable) {
        throw new Error("CLI 没有保持可写的标准输入，无法从插件回传授权；请在 CLI 原终端完成确认。")
      }
    }

    const auditRecord = this.buildAuditRecord({
      taskId,
      entry: { ...entry, command: effectiveCommand },
      classification,
      actor,
      action: decision,
      note,
      hostAssessment,
      batchDigest: opts.batchDigest,
    })
    // 硬不变量：审计落盘失败时必须抛错中止，绝不向外部 CLI 写入放行/拒绝。
    await this.store.appendApprovalAudit(auditRecord as unknown as Record<string, unknown>)

    if (entry.channel === "acp" && runtime.acp && entry.acpRequestId !== undefined) {
      runtime.acp.runner.respondPermission(entry.acpRequestId, decision, entry.acpOptions ?? [], entry.acpGeneration)
      if (decision === "allow" && effectiveCommand) {
        runtime.warmAcp?.approvedCache.add(effectiveCommand)
      }
    } else if (runtime.child?.stdin) {
      const edited = command?.trim()
      runtime.child.stdin.write(
        decision === "allow" && edited ? `${edited}\n` : decision === "allow" ? (entry.allowInput ?? "y\n") : (entry.denyInput ?? "n\n"),
        "utf8",
      )
    }

    runtime.pendingApprovals.splice(targetIndex, 1)
    const at = nowIso()
    const resolved: TaskApproval = {
      ...this.toPublicApproval(entry),
      command: effectiveCommand,
      status: decision === "allow" ? "approved" : "denied",
      decision,
      resolvedAt: at,
      actor,
      hostAssessment,
      riskLevel: classification.riskLevel,
      riskReasons: classification.reasons,
      ...(opts.batchDigest ? { batchDigest: opts.batchDigest } : {}),
    }
    await this.syncTaskApprovals(
      taskId,
      runtime,
      resolved,
      decision === "allow" ? "授权通过，继续执行" : "已拒绝授权",
    )
    const actorLabel = actor === "host" ? "宿主代理" : "用户"
    this.store.appendEvent(taskId, {
      type: "status",
      role: "system",
      text:
        decision === "allow"
          ? `${actorLabel}允许了一次 CLI 授权请求（${classification.riskLevel}）`
          : `${actorLabel}拒绝了 CLI 授权请求（${classification.riskLevel}）`,
      data: {
        kind: "approval_resolved",
        approvalId: entry.id,
        approvalDecision: decision,
        decision,
        actor,
        riskLevel: classification.riskLevel,
        hostAssessment,
        note: note ? clamp(note, 500) : undefined,
        ...(opts.batchDigest ? { batchDigest: opts.batchDigest } : {}),
      },
    })
    return this.store.getTask(taskId) as TeamTask
  }

  /**
   * 宿主将待审请求升级给用户人工确认：附写中文风险研判并先落审计。
   */
  async hostReviewApproval(input: {
    taskId: string
    approvalId?: string
    action: "allow" | "deny" | "escalate"
    hostAssessment: string
    note?: string
  }): Promise<TeamTask> {
    if (input.action === "allow" || input.action === "deny") {
      return await this.approve(input.taskId, input.action, {
        actor: "host",
        approvalId: input.approvalId,
        hostAssessment: input.hostAssessment,
        note: input.note,
      })
    }
    if (input.action !== "escalate") throw new Error("action 只能是 allow、deny 或 escalate")
    const task = this.store.getTask(input.taskId)
    if (!task) throw new Error(`任务不存在: ${input.taskId}`)
    const runtime = this.runtimeFor(input.taskId)
    const targetIndex = input.approvalId
      ? runtime.pendingApprovals.findIndex((item) => item.id === input.approvalId)
      : 0
    if (task.status !== "waiting_approval" || targetIndex < 0 || !runtime.pendingApprovals[targetIndex]) {
      throw new Error("该任务当前没有等待中的授权请求")
    }
    const entry = runtime.pendingApprovals[targetIndex]
    const assessment = clamp(input.hostAssessment.trim() || entry.classification.summaryZh, 1000)
    const auditRecord = this.buildAuditRecord({
      taskId: input.taskId,
      entry,
      classification: entry.classification,
      actor: "host",
      action: "escalate",
      hostAssessment: assessment,
      note: input.note,
    })
    await this.store.appendApprovalAudit(auditRecord as unknown as Record<string, unknown>)
    entry.hostAssessment = assessment
    entry.escalatedToUser = true
    entry.actor = "host"
    await this.syncTaskApprovals(input.taskId, runtime)
    this.store.appendEvent(input.taskId, {
      type: "status",
      role: "system",
      text: `宿主已升级至用户审批：${assessment}`,
      data: {
        kind: "approval_escalated",
        approvalId: entry.id,
        actor: "host",
        riskLevel: entry.classification.riskLevel,
        hostAssessment: assessment,
      },
    })
    return this.store.getTask(input.taskId) as TeamTask
  }

  /**
   * 仅限 UI 用户通道触发的一键批量审批：校验实时计算的 batchDigest 必须完全匹配。
   */
  async approveBatch(input: {
    items: Array<{ taskId: string; approvalId: string; command?: string }>
    decision: ApprovalDecision
    batchDigest: string
    note?: string
  }): Promise<TeamTask[]> {
    if (input.decision !== "allow" && input.decision !== "deny") throw new Error("decision 只能是 allow 或 deny")
    if (!input.items.length) throw new Error("批量审批 items 不能为空")
    const resolvedEntries: Array<{ taskId: string; approvalId: string; command?: string; question: string }> = []
    for (const item of input.items) {
      const task = this.store.getTask(item.taskId)
      if (!task || task.status !== "waiting_approval") {
        throw new Error(`任务当前不在等待审批状态：${item.taskId}`)
      }
      const runtime = this.runtimeFor(item.taskId)
      const entry = runtime.pendingApprovals.find((candidate) => candidate.id === item.approvalId)
      if (!entry) throw new Error(`待审请求不存在或已失效：${item.taskId}/${item.approvalId}`)
      resolvedEntries.push({
        taskId: item.taskId,
        approvalId: item.approvalId,
        command: entry.command,
        question: entry.question,
      })
    }
    const actualDigest = computeApprovalBatchDigest(resolvedEntries)
    if (actualDigest !== input.batchDigest) {
      throw new Error(`审批批次摘要不匹配（预期 ${actualDigest}，收到 ${input.batchDigest}），可能已有新增或变更，请刷新后确认`)
    }
    const updated: TeamTask[] = []
    for (const item of input.items) {
      updated.push(
        await this.approve(item.taskId, input.decision, {
          actor: "user",
          approvalId: item.approvalId,
          command: item.command,
          note: input.note,
          batchDigest: input.batchDigest,
        }),
      )
    }
    return updated
  }

  private enqueueApproval(
    taskId: string,
    runtime: TaskRuntime,
    spec: {
      channel: "acp" | "stdin"
      question: string
      command?: string
      tool?: string
      target?: string
      allowInput?: string
      denyInput?: string
      acpRequestId?: string | number
      acpOptions?: AcpPermissionOption[]
      acpGeneration?: number
      suggestedAllowRule?: string
      acpEventData?: Record<string, unknown>
    },
  ): PendingApprovalEntry | null {
    const task = this.store.getTask(taskId)
    if (!task || isTerminal(task.status)) return null
    if (
      spec.channel === "acp" &&
      spec.acpRequestId !== undefined &&
      runtime.pendingApprovals.some((item) => item.acpRequestId === spec.acpRequestId)
    ) {
      return null
    }
    if (
      spec.channel === "stdin" &&
      runtime.pendingApprovals.some((item) => item.channel === "stdin" && item.question === spec.question)
    ) {
      return null
    }
    const classification = classifyApprovalRequest({
      question: spec.question,
      command: spec.command,
      tool: spec.tool,
      target: spec.target,
      taskCwd: task.cwd,
      worktreePath: task.worktreePath,
      channel: spec.channel,
    })
    const entry: PendingApprovalEntry = {
      id: randomId("approval"),
      question: spec.question,
      command: spec.command,
      status: "pending",
      requestedAt: nowIso(),
      channel: spec.channel,
      allowInput: spec.allowInput,
      denyInput: spec.denyInput,
      acpRequestId: spec.acpRequestId,
      acpOptions: spec.acpOptions,
      acpGeneration: spec.acpGeneration,
      classification,
      riskLevel: classification.riskLevel,
      riskReasons: [...classification.reasons],
      tool: spec.tool,
      target: spec.target,
    }
    runtime.pendingApprovals.push(entry)
    void this.syncTaskApprovals(taskId, runtime)
    const publicApproval = this.toPublicApproval(entry)
    this.store.appendEvent(taskId, {
      type: "status",
      role: "system",
      text:
        spec.suggestedAllowRule
          ? `CLI 请求授权（${classification.riskLevel}）：${spec.question}（可在全局 allow 中加入 ${spec.suggestedAllowRule} 以减少弹窗）`
          : `CLI 请求授权（${classification.riskLevel}）：${spec.question}`,
      data: {
        ...spec.acpEventData,
        approval: publicApproval,
        riskLevel: classification.riskLevel,
        riskReasons: classification.reasons,
      },
    })
    return entry
  }

  private requestApproval(
    taskId: string,
    runtime: TaskRuntime,
    detected: { question: string; command?: string; allowInput: string; denyInput: string },
  ): void {
    this.enqueueApproval(taskId, runtime, {
      channel: "stdin",
      question: detected.question,
      command: detected.command,
      allowInput: detected.allowInput,
      denyInput: detected.denyInput,
    })
  }

  /** Read-only check of Antigravity global permissions JSON for ACP rule diagnosis. */
  private async readGlobalAntigravityRaw(): Promise<unknown> {
    const file = path.join(homedir(), ".gemini", "antigravity-cli", "settings.json")
    try {
      return JSON.parse(await readFile(file, "utf8")) as unknown
    } catch {
      return undefined
    }
  }

  /** Read only permissions.deny and permissions.ask from the Antigravity global settings. */
  private async readGlobalAntigravityRules(): Promise<{ deny: string[]; ask: string[] }> {
    const parsed = await this.readGlobalAntigravityRaw()
    if (!isRecord(parsed)) return { deny: [], ask: [] }
    const permissions = isRecord(parsed.permissions) ? parsed.permissions : undefined
    const stringsOf = (value: unknown): string[] =>
      Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []
    return {
      deny: stringsOf(permissions?.deny),
      ask: stringsOf(permissions?.ask),
    }
  }

  /**
   * Run an Antigravity task over ACP stdio (`agy acp --stdio`).
   * Returns `"handled"` when the ACP session ran to a terminal state (or the
   * unrestricted gate rejected the task), or `"fallback"` when handshake / auth /
   * session initialization failed so `execute()` falls back cleanly to Phase 1.
   */
  private async tryRunAntigravityAcp(input: {
    task: TeamTask
    runtime: TaskRuntime
    provider: ProviderConfig
    prompt: string
    effectiveCwd: string
    addDirs: string[]
    resumeSessionId?: string
    worktreePath?: string
  }): Promise<"handled" | "fallback"> {
    const { task, runtime, provider, prompt, effectiveCwd, addDirs, resumeSessionId, worktreePath } = input
    const rawProfile = provider.permissionPolicy?.profile
    const profile: AntigravityPermissionProfile =
      rawProfile === "strict" || rawProfile === "scoped" || rawProfile === "unrestricted" ? rawProfile : "scoped"
    const policy = provider.permissionPolicy ?? { profile: "scoped" }
    const sandboxAvailable = this.store.health["antigravity"]?.capabilities?.sandbox?.available ?? "probe"
    const decision = resolveUnrestricted({
      profile,
      confirmedAt: policy.unrestrictedConfirmedAt,
      now: Date.now(),
      mode: task.mode,
      worktreePath: task.worktreePath,
      cwd: effectiveCwd,
      scopedHeadlessEnabled: featureEnabled("antigravityScopedHeadless"),
    })
    if (profile === "unrestricted" && !decision.allowed) {
      const code = decision.reasonCode ?? "unrestricted_not_confirmed"
      await this.failTask(task, `${code}：${UNRESTRICTED_FAILURE_TEXT[code] ?? "高权限免审不可用"}`)
      return "handled"
    }
    const unrestricted = profile === "unrestricted" && decision.allowed
    const nextBaselineKey = buildAcpBaselineKey({
      cwd: effectiveCwd,
      profile,
      unrestricted,
      mode: task.mode,
      model: task.model || provider.model || "",
      reasoningEffort: task.reasoningEffort || provider.reasoningEffort || "",
      skillIds: task.skillIds,
      addDirs,
    })
    const idleRaw = Number(process.env.CLI_TEAM_ACP_IDLE_TIMEOUT_MS)
    const idleTimeoutMs = Number.isFinite(idleRaw) && idleRaw > 0 ? Math.floor(idleRaw) : undefined
    const eventSink = createTaskEventSink((event) => {
      this.store.appendEvent(
        task.id,
        unrestricted ? { ...event, data: { ...event.data, unrestricted: true } } : event,
      )
    }, featureEnabled("eventFrameCoalesce"))
    const appendTaskEvent = (event: Parameters<Store["appendEvent"]>[1]): void => eventSink.push(event)

    let runner: AcpSessionRunner | null = null
    let sessionId = ""
    let handshake: Awaited<ReturnType<AcpSessionRunner["start"]>> | undefined
    let sessionInfo: AcpSessionInfo | undefined
    let hotReused = false

    const existing = runtime.warmAcp
    if (existing && existing.runner.isAlive() && existing.baselineKey === nextBaselineKey) {
      // Same cwd / profile / mode / model / skills: reuse the live process.
      runner = existing.runner
      sessionId = existing.sessionId
      sessionInfo = existing.sessionInfo
      hotReused = true
      runtime.acp = { runner, sessionId }
      this.store.appendEvent(task.id, {
        type: "status",
        role: "system",
        text: `复用 ACP 热会话（generation ${existing.generation}）`,
        data: { kind: "acp_hot_reused", sessionId, generation: existing.generation },
      })
    } else if (existing) {
      // Any baseline drift or a dead child forces a fresh process.
      const reason = existing.runner.isAlive() ? "baseline_changed" : "runner_dead"
      runtime.warmAcpCleanup?.()
      runtime.warmAcpCleanup = undefined
      existing.approvedCache.clear()
      runtime.warmAcp = undefined
      if (runtime.acp?.runner === existing.runner) runtime.acp = undefined
      await existing.runner.close().catch(() => undefined)
      this.store.appendEvent(task.id, {
        type: "status",
        role: "system",
        text: `ACP 热会话不可复用（${reason}），已重建进程`,
        data: { kind: "acp_rebuilt", reason, baselineKey: nextBaselineKey },
      })
    }

    if (!runner) {
      const created = AcpSessionRunner.create({
        executable: provider.executable,
        cwd: effectiveCwd,
        addDirs,
        sandboxAvailable,
        mode: task.mode,
        unrestricted,
        ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
        env: {
          CLI_TEAM_TASK_ID: task.id,
          CLI_TEAM_TASK_MODE: task.mode,
          ...(task.worktreePath ? { CLI_TEAM_WORKTREE: task.worktreePath } : {}),
        },
      })
      runner = created
      runtime.acp = { runner: created }
      try {
        handshake = await created.start()
        const sessionResult = resumeSessionId
          ? await created.loadSession(resumeSessionId).catch(() => created.newSession({ cwd: effectiveCwd, additionalDirectories: addDirs }))
          : await created.newSession({ cwd: effectiveCwd, additionalDirectories: addDirs })
        sessionId = sessionResult.sessionId
        sessionInfo = sessionResult
        runtime.acp.sessionId = sessionId

        const prefResult = await created.applySessionPreferences(sessionResult, {
          mode: task.mode,
          model: task.model || provider.model,
          reasoningEffort: task.reasoningEffort || provider.reasoningEffort,
        })
        if (prefResult.applied.length > 0 || prefResult.warnings.length > 0) {
          const parts: string[] = []
          if (prefResult.applied.length > 0) parts.push(`已应用 ACP 会话参数：${prefResult.applied.join(", ")}`)
          if (prefResult.warnings.length > 0) parts.push(prefResult.warnings.join("；"))
          appendTaskEvent({
            type: "status",
            role: "system",
            text: parts.join(" | "),
            data: { kind: "acp_session_preferences", applied: prefResult.applied, warnings: prefResult.warnings },
          })
        }
      } catch (error) {
        const reason = formatError(error)
        const authError = error instanceof AcpAuthError
        await created.close().catch(() => undefined)
        runtime.acp = undefined
        if (runtime.cancelRequested || runtime.interruptReason || this.shuttingDown) {
          throw error
        }
        this.store.appendEvent(task.id, {
          type: "status",
          role: "system",
          text: `ACP 通道不可用，已回退到 headless：${reason}`,
          data: { kind: "acp_fallback", reason, authError },
        })
        return "fallback"
      }
    }
    if (!sessionInfo) throw new Error("ACP 会话未返回有效会话信息")

    const promptedToolCalls = new Set<string>()
    let assistantText = ""
    let ruleDeniedReason: string | undefined
    let latestUsage: Record<string, unknown> | undefined
    const seenToolCalls = new Set<string>()

    const turnGen = runner.beginTurn()
    const approvedCache = hotReused && existing ? existing.approvedCache : new Set<string>()
    const isCurrentTurn = (gen?: number): boolean =>
      gen === turnGen && !runtime.cancelRequested && !runtime.interruptReason
    const setWarmActive = async (active: boolean): Promise<void> => {
      await this.store.updateTask(task.id, (current) => {
        ;(current as LocalTask).acpWarmActive = active
      })
    }

    const onStderr = (chunk: string): void => {
      if (!isCurrentTurn(turnGen)) return
      const text = String(chunk ?? "").trim()
      if (!text) return
      appendTaskEvent({
        type: "raw",
        role: "system",
        text: truncateBytes(text, 16 * 1024),
        data: { stream: "stderr", transport: "acp" },
      })
    }

    const onPermission = (req: AcpPermissionRequest): void => {
      if (!isCurrentTurn(req.generation)) return
      if (req.toolCallId) promptedToolCalls.add(req.toolCallId)
      if (!runtime.acp) return
      const suggestedAllowRule = suggestAllowRuleForCommand(req.command, process.platform)
      this.enqueueApproval(task.id, runtime, {
        channel: "acp",
        question: req.question,
        command: req.command,
        tool: req.title,
        target: req.command,
        acpRequestId: req.requestId,
        acpOptions: req.options,
        acpGeneration: req.generation,
        suggestedAllowRule,
        acpEventData: {
          kind: "acp_permission",
          options: req.options,
          ...(suggestedAllowRule ? { suggestedAllowRule } : {}),
        },
      })
    }

    const onUpdate = (params: unknown, gen?: number): void => {
      if (!isCurrentTurn(gen)) return
      const mapped = mapAcpSessionUpdate(params)
      if (mapped.assistantDelta) {
        assistantText = truncateBytes(assistantText + mapped.assistantDelta, 64 * 1024)
      }
      if (mapped.usage) latestUsage = mapped.usage
      for (const event of mapped.events) {
        const callId = typeof event.data?.toolCallId === "string" ? event.data.toolCallId : undefined
        if (callId && event.type === "tool") seenToolCalls.add(callId)
        appendTaskEvent(event)
      }
      if (mapped.deniedWithoutPrompt) {
        const { toolCallId, tool, target } = mapped.deniedWithoutPrompt
        if (!toolCallId || !promptedToolCalls.has(toolCallId)) {
          ruleDeniedReason = `命令被全局权限规则直接拒绝：${target ?? tool}`
          appendTaskEvent({
            type: "status",
            role: "system",
            text: "命令被全局权限规则直接拒绝，未弹出审批，请检查全局 deny 或复制规则片段",
            data: { kind: "acp_rule_denied", tool, target },
          })
        }
      }
    }

    runner.on("stderr", onStderr)
    runner.on("permission", onPermission)
    runner.on("update", onUpdate)

    let keepWarm = false
    try {
      await this.store.updateTask(task.id, (current) => {
        current.providerSessionId = sessionId
        current.resumeMode = "native"
        current.progress = { phase: "working", label: "执行中（ACP）" }
      })
      const agentVersion = handshake?.agentInfo?.version ?? "v1"
      appendTaskEvent({
        type: "status",
        role: "system",
        text: `已启动 ${provider.name}（ACP ${agentVersion}）`,
        data: {
          kind: "acp_session_init",
          transport: "acp",
          sessionId,
          ...(handshake?.agentInfo?.name ? { agentName: handshake.agentInfo.name } : {}),
          ...(handshake?.agentInfo?.version ? { agentVersion: handshake.agentInfo.version } : {}),
        },
      })
      if (unrestricted) {
        appendTaskEvent({
          type: "status",
          role: "system",
          text: "Antigravity 高权限免审已启用（ACP）",
          data: {
            kind: "unrestricted_enabled",
            worktreePath,
            branch: task.branch,
            confirmedAt: provider.permissionPolicy?.unrestrictedConfirmedAt,
            platform: process.platform,
            sandboxAvailable,
          },
        })
      }
      const globalDiagnosis = diagnoseGlobalAcpRules(await this.readGlobalAntigravityRaw())
      if (globalDiagnosis.broadDeny) {
        appendTaskEvent({
          type: "status",
          role: "system",
          text: "全局 deny 过于宽泛，ACP 审批不会触发",
          data: { kind: "acp_broad_deny", rules: globalDiagnosis.matchedDenyRules },
        })
      }

      const promptResult = await runner.prompt(sessionId, prompt)
      if (promptResult.usage) latestUsage = promptResult.usage
      if (runtime.interruptReason || this.shuttingDown) {
        await this.finalizeInterrupted(task, runtime)
        return "handled"
      }
      if (runtime.cancelRequested || promptResult.stopReason === "cancelled") {
        await this.finalizeCancelled(task, runtime, runtime.cancelReason ?? "任务已取消")
        return "handled"
      }

      const finalText = assistantText.trim()
      const failedByRule = !!ruleDeniedReason && !finalText
      const resultText = finalText || (failedByRule ? "" : "任务完成（ACP 回合结束，无文本输出）。")
      if (failedByRule) {
        appendTaskEvent({ type: "error", role: "system", text: ruleDeniedReason! })
      } else {
        appendTaskEvent({
          type: "result",
          role: "assistant",
          text: truncateBytes(resultText, 64 * 1024),
          data: {
            transport: "acp",
            stopReason: promptResult.stopReason,
            ...(latestUsage ? { usage: latestUsage } : {}),
            toolCount: seenToolCalls.size,
          },
        })
      }
      await this.store.updateTask(
        task.id,
        (current) => {
          current.status = failedByRule ? "failed" : "succeeded"
          current.finishedAt = nowIso()
          current.exitCode = failedByRule ? 1 : 0
          current.providerSessionId = sessionId
          current.result = resultText ? truncateBytes(resultText, 64 * 1024) : undefined
          current.error = failedByRule ? ruleDeniedReason : undefined
          current.progress = { phase: "done", label: failedByRule ? "失败" : "已完成" }
        },
        true,
      )
      this.store.recomputeRunStatus(task.runId)
      await this.store.flushTask(task.id)
      keepWarm =
        !failedByRule &&
        !runtime.cancelRequested &&
        !runtime.interruptReason &&
        !this.shuttingDown &&
        !unrestricted &&
        runner.isAlive()
      return "handled"
    } finally {
      runner.endTurn(turnGen)
      eventSink.close()
      runner.off("stderr", onStderr)
      runner.off("permission", onPermission)
      runner.off("update", onUpdate)
      if (unrestricted) {
        this.store.appendEvent(task.id, {
          type: "status",
          role: "system",
          text: "Antigravity 高权限免审会话结束",
          data: { kind: "unrestricted_finished", unrestricted: true },
        })
      }
      runtime.acp = undefined
      if (keepWarm && sessionInfo) {
        const handle = {
          runner,
          sessionId,
          sessionInfo,
          baselineKey: nextBaselineKey,
          generation: runner.getGeneration(),
          approvedCache,
          lastUsedAt: Date.now(),
        }
        runtime.warmAcpCleanup?.()
        runtime.warmAcp = handle
        const releaseWarm = (reason: "idle" | "exit"): void => {
          if (runtime.warmAcp !== handle) return
          runtime.warmAcpCleanup?.()
          runtime.warmAcpCleanup = undefined
          runtime.warmAcp = undefined
          approvedCache.clear()
          this.store.appendEvent(task.id, {
            type: "status",
            role: "system",
            text: reason === "idle" ? "ACP 热会话空闲超时，已自动关闭" : "ACP 热会话进程已退出",
            data: { kind: "acp_warm_closed", reason, sessionId },
          })
          void setWarmActive(false).catch(() => undefined)
        }
        const onIdle = (): void => releaseWarm("idle")
        const onExit = (): void => releaseWarm("exit")
        runner.once("idleTimeout", onIdle)
        runner.once("exit", onExit)
        runtime.warmAcpCleanup = () => {
          runner.off("idleTimeout", onIdle)
          runner.off("exit", onExit)
        }
        await setWarmActive(true)
      } else {
        runtime.warmAcpCleanup?.()
        runtime.warmAcpCleanup = undefined
        runtime.warmAcp = undefined
        approvedCache.clear()
        await runner.close().catch(() => undefined)
        await setWarmActive(false).catch(() => undefined)
      }
    }
  }

  /** Detach and close a warm ACP handle, clearing its approved-command cache. */
  private async closeWarmAcp(runtime: TaskRuntime): Promise<boolean> {
    runtime.warmAcpCleanup?.()
    runtime.warmAcpCleanup = undefined
    const warm = runtime.warmAcp
    runtime.warmAcp = undefined
    if (!warm) return false
    warm.approvedCache.clear()
    await warm.runner.close().catch(() => undefined)
    return true
  }

  /**
   * Assemble the Antigravity session-level `--settings` for one task, or fail
   * the task and return `undefined` when the unrestricted gate rejects it.
   */
  private async buildAntigravitySession(
    task: TeamTask,
    provider: ProviderConfig,
    effectiveCwd: string,
  ): Promise<AntigravitySessionBuild | undefined> {
    const rawProfile = provider.permissionPolicy?.profile
    const profile: AntigravityPermissionProfile =
      rawProfile === "strict" || rawProfile === "scoped" || rawProfile === "unrestricted" ? rawProfile : "scoped"
    const policy = provider.permissionPolicy ?? { profile: "scoped" }
    const sandboxAvailable = this.store.health["antigravity"]?.capabilities?.sandbox?.available ?? "probe"
    const scopedHeadless = featureEnabled("antigravityScopedHeadless")
    const globalRules = await this.readGlobalAntigravityRules()
    const decision = resolveUnrestricted({
      profile,
      confirmedAt: policy.unrestrictedConfirmedAt,
      now: Date.now(),
      mode: task.mode,
      worktreePath: task.worktreePath,
      cwd: effectiveCwd,
      scopedHeadlessEnabled: scopedHeadless,
    })
    if (profile === "unrestricted" && !decision.allowed) {
      const code = decision.reasonCode ?? "unrestricted_not_confirmed"
      await this.failTask(task, `${code}：${UNRESTRICTED_FAILURE_TEXT[code] ?? "高权限免审不可用"}`)
      return undefined
    }
    if (!scopedHeadless) {
      return { sandboxAvailable, unrestricted: false }
    }
    const settings = buildSessionSettings({
      platform: process.platform,
      profile,
      mode: task.mode,
      sandboxAvailable,
      taskCwd: effectiveCwd,
      homeDir: homedir(),
      extraAllowCommands: policy.extraAllowCommands,
      extraAllowReadUrls: policy.extraAllowReadUrls,
      extraAllowMcp: policy.extraAllowMcp,
      globalDeny: globalRules.deny,
      globalAsk: globalRules.ask,
    })
    const file = path.join(this.store.paths.tmp, `${AGY_SESSION_TMP_PREFIX}-${task.id}-${randomId()}.json`)
    try {
      await atomicWriteText(file, `${JSON.stringify(settings.settings, null, 2)}\n`)
    } catch (error) {
      await this.failTask(task, `无法写入 Antigravity 会话设置：${formatError(error)}`)
      return undefined
    }
    return {
      sandboxAvailable,
      sessionSettingsPath: file,
      sessionMode: settings.mode,
      disableSlashCommands: task.mode === "read",
      unrestricted: decision.allowed && profile === "unrestricted",
    }
  }

  /** 是否存在其他同 providerId 的并发活跃任务（同管理器或在跑的同 cwd 任务）。 */
  private hasConcurrentSameProvider(task: TeamTask): boolean {
    const cwdKey = pathKey(task.cwd)
    for (const id of this.active) {
      if (id === task.id) continue
      const other = this.store.getTask(id)
      if (other && other.providerId === task.providerId) return true
    }
    for (const other of this.store.listTasks()) {
      if (other.id === task.id || other.providerId !== task.providerId) continue
      if (other.status !== "running" && other.status !== "waiting_approval") continue
      if (pathKey(other.cwd) === cwdKey) return true
    }
    return false
  }

  private async execute(taskId: string): Promise<void> {
    const task = this.store.getTask(taskId)
    if (!task) return
    if (task.status !== "queued") return
    const runtime = this.runtimeFor(taskId)
    let releaseLock: (() => void) | undefined
    let agySettingsPath: string | undefined
    let agyUnrestricted = false
    runtime.pendingApprovals = []
    try {
      if (runtime.cancelRequested) throw new TaskCancelledError(runtime.cancelReason ?? "任务已取消")
      this.throwIfStopping(runtime)
      await this.store.updateTask(
        taskId,
        (current) => {
          current.status = "running"
          current.startedAt = nowIso()
          current.progress = { phase: "starting", label: "准备中" }
        },
        true,
      )
      this.throwIfCancelled(runtime)
      this.throwIfStopping(runtime)
      this.store.appendEvent(taskId, { type: "status", role: "system", text: "任务开始执行" })
      this.store.recomputeRunStatus(task.runId)

      const provider = this.store.config.providers[task.providerId]
      if (!provider) throw new Error(`provider 不存在: ${task.providerId}`)
      if (!provider.enabled) throw new Error(`provider 已禁用: ${task.providerId}`)
      const adapter = adapterFor(provider)

      let effectiveCwd = task.cwd
      let worktreePath = task.worktreePath
      const needsWorktree = task.mode === "edit" && !worktreePath && !!runtime.worktreeRequested
      // Side-effect-free prep that does not depend on the worktree: probe the
      // repo and resolve skills concurrently while the worktree is created.
      const gitRepoPromise = needsWorktree ? isGitRepository(task.cwd) : Promise.resolve(false)
      const skillsPromise: Promise<SelectedSkill[]> = runtime.skills
        ? Promise.resolve(runtime.skills)
        : task.skillIds.length
          ? resolveSelectedSkills(
              { skillIds: task.skillIds },
              this.store.config,
              runtime.allowedRoots.length ? runtime.allowedRoots : [task.cwd],
            )
          : Promise.resolve([])
      // Mark rejections as handled so a failure before the await below never
      // surfaces as an unhandled rejection.
      skillsPromise.catch(() => undefined)
      if (task.mode === "edit" && worktreePath) {
        try {
          const info = await stat(worktreePath)
          if (!info.isDirectory()) throw new Error("not a directory")
        } catch {
          throw new Error(`任务 worktree 已不存在: ${worktreePath}`)
        }
        effectiveCwd = runtime.effectiveCwd ?? worktreePath
      } else if (needsWorktree) {
        const git = await gitRepoPromise
        this.throwIfCancelled(runtime)
        this.throwIfStopping(runtime)
        if (git) {
          // WSL CLI + worktree is fail-closed in the first phase: a host worktree
          // must never be handed to a distro-local binary.
          if (wslWorktreeBlocked(provider?.custom?.executable?.trim() || provider?.executable)) {
            throw new Error("WSL CLI 不支持 worktree 隔离（首期 fail-closed 拒绝）")
          }
          const created = await createTaskWorktree(task.cwd, this.store.paths.data, task.id)
          this.throwIfCancelled(runtime)
          this.throwIfStopping(runtime)
          worktreePath = created.worktreePath
          effectiveCwd = created.cwd
          runtime.effectiveCwd = created.cwd
          // Non-immediate: one debounced snapshot is flushed before spawn
          // instead of writing this intermediate state to disk immediately.
          await this.store.updateTask(taskId, (current) => {
            current.worktreePath = created.worktreePath
            current.branch = created.branch
          })
          this.store.appendEvent(taskId, {
            type: "status",
            role: "system",
            text: `已创建独立 worktree：${created.worktreePath}（分支 ${created.branch}，不会自动提交或合并）`,
            data: { worktreePath: created.worktreePath, branch: created.branch, repoRoot: created.repoRoot },
          })
        }
      }
      runtime.effectiveCwd = effectiveCwd

      if (task.mode === "edit" && !worktreePath) {
        releaseLock = await this.acquireCwdLock(
          process.platform === "win32" ? effectiveCwd.toLowerCase() : effectiveCwd,
        )
        this.throwIfCancelled(runtime)
        this.throwIfStopping(runtime)
      }

      let skills = runtime.skills
      if (!skills) {
        skills = await skillsPromise
        runtime.skills = skills
      }
      this.throwIfCancelled(runtime)
      this.throwIfStopping(runtime)
      const plan = await prepareSkillPlan({
        taskId: task.id,
        providerId: task.providerId,
        skills,
        projectRoot: task.mode === "edit" ? worktreePath : undefined,
        dataDir: this.store.paths.data,
      })
      this.throwIfCancelled(runtime)
      this.throwIfStopping(runtime)
      await this.store.updateTask(taskId, (current) => {
        current.injectedSkills = plan.injectedIds
      })
      this.throwIfCancelled(runtime)
      this.throwIfStopping(runtime)
      if (plan.records.length) {
        this.store.appendEvent(taskId, {
          type: "status",
          role: "system",
          text: `技能注入：${plan.records.map((record) => `${record.id}(${record.mode})`).join(", ")}`,
          data: { records: plan.records },
        })
      }

      const followUp = !!runtime.followUpPrompt
      let resumeSessionId: string | undefined
      let preferContinue = false
      let resumeMode: TeamTask["resumeMode"] = task.resumeMode
      let contextBlock = ""
      if (followUp) {
        // 同 CLI 并发时绝不触发 `-c` / `--continue` / `--resume`，避免串会话。
        const concurrent = this.hasConcurrentSameProvider(task)
        if (!concurrent && adapter.supportsResume && task.providerSessionId) {
          resumeSessionId = task.providerSessionId
          resumeMode = "native"
        } else if (!concurrent && adapter.supportsContinue && task.providerSessionId !== undefined) {
          preferContinue = true
          resumeMode = "native"
        } else if (!concurrent && adapter.supportsContinue && task.events.length > 1) {
          preferContinue = true
          resumeMode = "native"
        } else {
          resumeMode = "context"
          contextBlock = this.buildContextBlock(task)
          if (concurrent) {
            this.store.appendEvent(taskId, {
              type: "status",
              role: "system",
              text: adapter.supportsResume || adapter.supportsContinue ? "同 CLI 存在并发活跃任务，已禁用原生续接（--resume/-c/--continue），改为上下文续接" : "同 CLI 存在并发活跃任务，改为上下文续接（该 CLI 无原生续接）",
              data: { kind: "continue_disabled_concurrent", providerId: task.providerId },
            })
          }
        }
      }

      const userPrompt = runtime.followUpPrompt ?? task.prompt
      const env = environmentBlock(task, effectiveCwd, worktreePath, task.branch)
      const memberBlocks = this.buildMemberBlocks(task)
      const prompt = truncateBytes(
        [contextBlock, this.recovery.consumeContext(task.id), ...memberBlocks, userPrompt, env, plan.promptAppendix].filter(Boolean).join("\n\n"),
        MAX_PROMPT_BYTES + 64 * 1024,
      )

      const effectiveModel = task.model || provider.model
      if (!task.model && effectiveModel) {
        await this.store.updateTask(taskId, (current) => {
          current.model = effectiveModel
        })
        this.throwIfCancelled(runtime)
        this.throwIfStopping(runtime)
      }
      if (task.providerId === "antigravity" && featureEnabled("antigravityAcpTransport")) {
        const acpOutcome = await this.tryRunAntigravityAcp({
          task,
          runtime,
          provider,
          prompt,
          effectiveCwd,
          addDirs: [...plan.pluginDirs, ...plan.addDirs],
          resumeSessionId,
          worktreePath,
        })
        if (acpOutcome === "handled") return
      }

      const agy = task.providerId === "antigravity"
        ? await this.buildAntigravitySession(task, provider, effectiveCwd)
        : undefined
      agySettingsPath = agy?.sessionSettingsPath
      agyUnrestricted = agy?.unrestricted === true
      this.throwIfCancelled(runtime)
      this.throwIfStopping(runtime)
      // A rejected unrestricted gate already failed the task; stop before spawning.
      if (task.providerId === "antigravity" && !agy) return
      const appendStartupEvent = (event: { type: "status" | "message" | "tool" | "result" | "error" | "raw"; role?: "assistant" | "user" | "system" | "tool"; text: string; data?: Record<string, unknown> }): void => {
        this.store.appendEvent(
          taskId,
          agyUnrestricted ? { ...event, data: { ...event.data, unrestricted: true } } : event,
        )
      }
      const invocation = adapter.build({
        provider,
        prompt,
        mode: task.mode,
        model: effectiveModel,
        reasoningEffort: task.reasoningEffort || provider.reasoningEffort,
        contextWindow: task.contextWindow || provider.contextWindow,
        providerVersion: this.store.health[provider.id]?.version,
        resumeSessionId,
        preferContinue,
        addDirs: plan.addDirs,
        pluginDirs: plan.pluginDirs,
        antigravity: agy,
      })
      if (resumeMode !== "native" && followUp && !contextBlock) {
        resumeMode = invocation.resumeMode
      }
      await this.store.updateTask(taskId, (current) => {
        current.resumeMode = resumeMode
        if (invocation.degradedParams?.length) {
          current.degradedParams = invocation.degradedParams
        }
      })
      this.throwIfCancelled(runtime)
      this.throwIfStopping(runtime)
      if (invocation.degradedParams?.length) {
        appendStartupEvent({
          type: "status",
          role: "system",
          text: invocation.degradedParams.map((item) => item.reason).join("；"),
          data: { kind: "param_degraded", degraded: invocation.degradedParams },
        })
      }

      // Both steps are independent: resolving the spawn spec touches only the
      // filesystem, the progress write only memory, so run them together.
      const [spec] = await Promise.all([
        resolveSpawnSpec(invocation.command, invocation.args, effectiveCwd),
        this.store.updateTask(taskId, (current) => {
          current.progress = { phase: "working", label: "执行中" }
        }),
      ])
      this.throwIfCancelled(runtime)
      this.throwIfStopping(runtime)
      appendStartupEvent({
        type: "status",
        role: "system",
        text: `已启动 ${provider.name}`,
        data: {
          resumeMode,
          shim: !!spec.shim,
          model: effectiveModel || "(CLI 默认)",
          reasoningEffort: task.reasoningEffort || provider.reasoningEffort || undefined,
          contextWindow: task.contextWindow || provider.contextWindow || undefined,
        },
      })
      if (agy?.unrestricted) {
        appendStartupEvent({
          type: "status",
          role: "system",
          text: "Antigravity 高权限免审已启用",
          data: {
            kind: "unrestricted_enabled",
            worktreePath,
            branch: task.branch,
            confirmedAt: provider.permissionPolicy?.unrestrictedConfirmedAt,
            platform: process.platform,
            sandboxAvailable: agy.sandboxAvailable,
          },
        })
      }
      const hadOptionalParams = Boolean(
        (task.reasoningEffort || provider.reasoningEffort)?.trim() ||
          (task.contextWindow || provider.contextWindow)?.trim(),
      )
      const firstOutcome = await this.runProcess(
        task,
        runtime,
        adapter,
        spec,
        effectiveCwd,
        invocation.stdin,
        provider.custom ? provider.custom.keepStdinOpen === true : false,
        agyUnrestricted,
        hadOptionalParams,
      )
      // 两级回退第 2 级：仅当无任何工具/文本输出副作用、非取消/中断、非 429/auth 且命中启动参数校验白名单时重试一次，绝不换模型。
      if (firstOutcome.deferredRetry) {
        appendStartupEvent({
          type: "status",
          role: "system",
          text: "检测到无副作用启动参数被 CLI 拒绝，已剥离思考强度与上下文参数单次重试（未更换模型）",
          data: {
            kind: "startup_arg_retry",
            reason: firstOutcome.failureText,
          },
        })
        const retryInvocation = adapter.build({
          provider,
          prompt,
          mode: task.mode,
          model: effectiveModel,
          reasoningEffort: task.reasoningEffort || provider.reasoningEffort,
          contextWindow: task.contextWindow || provider.contextWindow,
          providerVersion: this.store.health[provider.id]?.version,
          stripOptionalParams: true,
          resumeSessionId,
          preferContinue,
          addDirs: plan.addDirs,
          pluginDirs: plan.pluginDirs,
          antigravity: agy,
        })
        const retrySpec = await resolveSpawnSpec(retryInvocation.command, retryInvocation.args, effectiveCwd)
        this.throwIfCancelled(runtime)
        this.throwIfStopping(runtime)
        await this.runProcess(
          task,
          runtime,
          adapter,
          retrySpec,
          effectiveCwd,
          retryInvocation.stdin,
          provider.custom ? provider.custom.keepStdinOpen === true : false,
          agyUnrestricted,
          false,
        )
      }
    } catch (error) {
      if (runtime.interruptReason || this.shuttingDown) {
        await this.finalizeInterrupted(task, runtime)
      } else if (error instanceof TaskCancelledError || runtime.cancelRequested) {
        await this.finalizeCancelled(task, runtime, error instanceof TaskCancelledError ? error.message : runtime.cancelReason)
      } else {
        await this.failTask(task, formatError(error))
      }
    } finally {
      runtime.child = undefined
      if (releaseLock) releaseLock()
      if (agyUnrestricted) {
        this.store.appendEvent(taskId, {
          type: "status",
          role: "system",
          text: "Antigravity 高权限免审会话结束",
          data: { kind: "unrestricted_finished", unrestricted: true },
        })
      }
      if (agySettingsPath) await unlink(agySettingsPath).catch(() => undefined)
    }
  }

  private throwIfCancelled(runtime: TaskRuntime): void {
    if (runtime.cancelRequested) throw new TaskCancelledError(runtime.cancelReason ?? "任务已取消")
  }

  private throwIfStopping(runtime: TaskRuntime): void {
    if (this.shuttingDown || runtime.interruptReason) {
      throw new TaskCancelledError(runtime.interruptReason ?? "MCP Server 正在停止")
    }
  }

  /**
   * Read-only member blocks: a recommendation brief plus the whitelisted,
   * redacted, budgeted collaboration context. Neither block can change the
   * task mode, the injected skills, tool approval or the sandbox scope.
   */
  private buildMemberBlocks(task: TeamTask): string[] {
    // Switch off: the member view is gone, so no brief and no collaboration
    // context is ever assembled into the prompt.
    if (!featureEnabled("memberView")) return []
    const snapshot = task.memberSnapshot
    if (!snapshot) return []
    const blocks = [buildMemberBrief(snapshot)]
    const context = buildTeamContext({
      scope: snapshot.contextScope,
      tasks: this.store.listTasks(),
      currentTaskId: task.id,
      sessionId: task.sessionId,
      upstreamTaskIds: task.dependsOn,
    })
    if (context.text) blocks.push(context.text)
    return blocks
  }

  private buildContextBlock(task: TeamTask): string {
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

  private async runProcess(
    task: TeamTask,
    runtime: TaskRuntime,
    adapter: ProviderAdapter,
    spec: SpawnSpec,
    cwd: string,
    stdin: string | undefined,
    keepStdinOpen: boolean,
    unrestricted: boolean,
    allowArgRetry = false,
  ): Promise<{ deferredRetry: boolean; failureText: string }> {
    const state = createParseState()
    const stdoutSplitter = new LineSplitter()
    const stderrSplitter = new LineSplitter(512 * 1024)
    const runStartSeq = task.events.at(-1)?.seq ?? 0
    let stderrTail = ""
    let sessionRecorded = false
    let firstOutput = true
    let hadSideEffects = false
    const permissionDenials: PermissionDenial[] = []
    const denialByKey = new Map<string, PermissionDenial>()
    const eventSink = createTaskEventSink((event) => {
      this.store.appendEvent(
        task.id,
        unrestricted ? { ...event, data: { ...event.data, unrestricted: true } } : event,
      )
    }, featureEnabled("eventFrameCoalesce"))
    const appendTaskEvent = (event: Parameters<Store["appendEvent"]>[1]): void => eventSink.push(event)
    const recordDenial = (denial: PermissionDenial): void => {
      const key = denial.tool ?? denial.action
      const existing = denialByKey.get(key)
      if (existing) {
        if (!existing.displayName && denial.displayName) existing.displayName = denial.displayName
        if (!existing.suggestedRule && denial.suggestedRule) existing.suggestedRule = denial.suggestedRule
        if (!existing.target && denial.target) existing.target = denial.target
        if (!existing.tool && denial.tool) existing.tool = denial.tool
        task.permissionDenials = [...permissionDenials]
        return
      }
      denialByKey.set(key, denial)
      permissionDenials.push(denial)
      task.permissionDenials = [...permissionDenials]
    }
    // Antigravity auto-denies tools in headless mode; surface those refusals as
    // read-only diagnostics instead of letting the run look successful.
    const handleAntigravityStderr = (line: string): void => {
      if (AGY_SOFT_DENY.test(line)) {
        const tool = AGY_DENY_TOOL.exec(line)?.[1]
        const suggestedRule = AGY_DENY_HINT.exec(line)?.[1]
        appendTaskEvent({
          type: "status",
          role: "system",
          text: tool ? `headless 权限被拒：${tool}` : "headless 权限被拒（stderr）",
          data: { kind: "permission_denied", source: "stderr", tool, suggestedRule },
        })
        recordDenial({
          kind: "permission_denied",
          action: tool ?? "command",
          tool,
          suggestedRule,
          source: "stderr",
          at: nowIso(),
        })
      }
      const modeMatch = AGY_MODE_DOWN.exec(line)
      if (modeMatch) {
        const reason = truncateBytes(line.trim(), 300)
        this.health.markAntigravitySandboxUnavailable(reason)
        appendTaskEvent({
          type: "status",
          role: "system",
          text: `--mode ${modeMatch[1]} 不可用，已回退默认模式`,
          data: {
            kind: "mode_downgraded",
            requested: modeMatch[1],
            effective: "default",
            reason,
          },
        })
      }
    }

    let child: ChildProcess
    try {
      child = spawn(spec.file, spec.args, {
        cwd: spec.wsl ? undefined : cwd,
        env: {
          ...providerSpawnEnv(task.providerId),
          NO_COLOR: "1",
          CLI_TEAM_TASK_ID: task.id,
          CLI_TEAM_TASK_MODE: task.mode,
          ...(task.worktreePath ? { CLI_TEAM_WORKTREE: task.worktreePath } : {}),
        },
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      })
    } catch (error) {
      throw new Error(`无法启动 ${task.providerName}: ${formatError(error)}`)
    }
    runtime.child = child
    const watchdog = featureEnabled("taskWatchdog")
      ? createProcessWatchdog(child, { idleTimeoutMs: watchdogIdleTimeoutMs(), isPaused: () => runtime.pendingApprovals.length > 0 })
      : undefined
    child.stdin?.on("error", () => undefined)

    const handleEvent = (events: ReturnType<ProviderAdapter["parseLine"]>): void => {
      for (const event of events) {
        if (event.type === "tool" || (event.type === "message" && event.role === "assistant")) {
          hadSideEffects = true
        }
        appendTaskEvent(event)
        if (task.providerId === "antigravity" && event.data?.kind === "permission_denied") {
          const action = typeof event.data.action === "string" && event.data.action
            ? event.data.action
            : typeof event.data.tool === "string" && event.data.tool
              ? event.data.tool
              : "command"
          const displayName = typeof event.data.displayName === "string" && event.data.displayName
            ? event.data.displayName
            : undefined
          const tool = typeof event.data.tool === "string" && event.data.tool ? event.data.tool : undefined
          recordDenial({
            kind: "permission_denied",
            action,
            displayName,
            tool,
            source: "result",
            at: nowIso(),
          })
        }
      }
      if (firstOutput && events.length) {
        firstOutput = false
        void this.store.updateTask(task.id, (current) => {
          if (current.status === "running") current.progress = { phase: "working", label: "执行中" }
        })
      }
    }

    const handleStdout = (line: string): void => {
      if (!line.trim()) return
      const detectedApproval = detectApprovalPrompt(line)
      let events
      try {
        events = adapter.parseLine(line, state)
      } catch (error) {
        events = [{ type: "raw" as const, role: "system" as const, text: truncateBytes(line, 32 * 1024), data: { parseError: formatError(error) } }]
      }
      if (state.sessionId && !sessionRecorded) {
        sessionRecorded = true
        void this.store.updateTask(task.id, (current) => {
          current.providerSessionId = state.sessionId
        })
      }
      handleEvent(events)
      if (detectedApproval) this.requestApproval(task.id, runtime, detectedApproval)
      if (state.sawResult) {
        void this.store.updateTask(task.id, (current) => {
          if (current.status === "running") current.progress = { phase: "finishing", label: "收尾中" }
        })
      }
    }

    child.stdout?.setEncoding("utf8")
    child.stderr?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => {
      watchdog?.touch()
      for (const line of stdoutSplitter.push(chunk)) handleStdout(line)
    })
    child.stderr?.on("data", (chunk: string) => {
      watchdog?.touch()
      stderrTail = truncateBytes(stderrTail + chunk, 64 * 1024)
      for (const line of stderrSplitter.push(chunk)) {
        if (!line.trim()) continue
        appendTaskEvent({
          type: "raw",
          role: "system",
          text: truncateBytes(line, 32 * 1024),
          data: { stream: "stderr" },
        })
        if (task.providerId === "antigravity") handleAntigravityStderr(line)
        const detectedApproval = detectApprovalPrompt(line)
        if (detectedApproval) this.requestApproval(task.id, runtime, detectedApproval)
      }
    })

    if (stdin !== undefined) {
      child.stdin?.end(stdin, "utf8")
    } else if (!keepStdinOpen) {
      child.stdin?.end()
    }

    const outcome = await waitForProcess(child, watchdog)
    runtime.pendingApprovals = []
    for (const line of stdoutSplitter.flush()) handleStdout(line)
    for (const line of stderrSplitter.flush()) {
      if (!line.trim()) continue
      appendTaskEvent({ type: "raw", role: "system", text: truncateBytes(line, 32 * 1024), data: { stream: "stderr" } })
      if (task.providerId === "antigravity") handleAntigravityStderr(line)
    }
    // Flush buffered frames before any terminal write or early return below.
    eventSink.close()

    if (outcome.timedOut) {
      appendTaskEvent({
        type: "status",
        role: "system",
        text: "看门狗：CLI 长时无输出，已终止进程组；已保留半截输出。",
        data: { kind: "watchdog_timeout", idleTimeoutMs: watchdogIdleTimeoutMs(), cleanupError: outcome.cleanupError },
      })
    }

    if (runtime.interruptReason) {
      await this.finalizeInterrupted(task, runtime)
      return { deferredRetry: false, failureText: "" }
    }
    if (runtime.cancelRequested) {
      await this.finalizeCancelled(task, runtime, runtime.cancelReason ?? "任务已取消", outcome.code)
      return { deferredRetry: false, failureText: "" }
    }
    if (task.status === "interrupted" || task.status === "cancelled") {
      return { deferredRetry: false, failureText: "" }
    }

    const resultText =
      (state.resultText || state.lastAssistantText || state.outputText.join("\n")).trim() ||
      [...task.events]
        .reverse()
        .find((event) => event.seq > runStartSeq && (event.type === "message" || event.type === "result"))?.text ||
      ""
    let failure = formatProcessFailure(task.providerId, outcome, state.errorText)
    const denialCount = permissionDenials.length
    if (task.providerId === "antigravity") {
      if (!failure && !resultText && denialCount > 0) {
        const tools = permissionDenials.map((item) => item.tool ?? item.action).join(", ")
        failure = `headless 权限被拒且无产出（${denialCount} 项：${tools}）`
      }
      if (unrestricted && denialCount > 0) {
        failure = "高权限免审下仍被拒，疑似全局 deny 或环境限制"
      }
      if (outcome.code === 3) {
        failure = failure || "CLI 退出码 3（print timeout 截断）"
      }
    }
    if (isQoderSdkWorkerRemoved(task.providerId, outcome.code, `${failure}\n${stderrTail}`)) {
      failure = "qodercli 已移除 SDK worker（exit 42）：请升级或重新登录 qodercli，并改用当前 headless CLI；插件不会自动换模型或重试。"
    }
    const succeeded = !failure
    const categoryAllowsArgRetry = outcome.code !== 3221225786 && !/0xC000013A|3221225786/.test(`${failure}\n${stderrTail}`) && (!state.cliError?.category || state.cliError.category === "unknown" || state.cliError.category === "process_error")
    if (
      !succeeded &&
      allowArgRetry &&
      !hadSideEffects &&
      categoryAllowsArgRetry &&
      isRetryableStartupArgError(`${failure}\n${stderrTail}`)
    ) {
      return { deferredRetry: true, failureText: failure }
    }
    const result = resultText || (succeeded ? "任务完成（CLI 未返回文本输出）。" : "")
    const error = failure
      ? `${failure}${stderrTail.trim() ? `\n${truncateBytes(stderrTail.trim(), 4000)}` : ""}`
      : undefined

    // Terminal invariant: tail events must exist before the status flips.
    if (succeeded && task.mode === "edit" && task.worktreePath) {
      await this.recordCrossModifiedFiles(task).catch(() => undefined)
    }
    if (succeeded) {
      const last = task.events.at(-1)
      if (!last || last.type !== "result" || last.text !== result) {
        appendTaskEvent({
          type: "result",
          role: "assistant",
          text: truncateBytes(result, 64 * 1024),
          data: { exitCode: outcome.code, resumeMode: task.resumeMode },
        })
      }
    } else if (error) {
      appendTaskEvent({
        type: "error",
        role: "system",
        text: truncateBytes(error, 8000),
        data: { exitCode: outcome.code, signal: outcome.signal },
        cliError: state.cliError,
      })
    }
    await this.store.updateTask(
      task.id,
      (current) => {
        current.status = succeeded ? "succeeded" : "failed"
        current.finishedAt = nowIso()
        current.exitCode = outcome.code ?? undefined
        current.result = result ? truncateBytes(result, 64 * 1024) : undefined
        current.error = error ? truncateBytes(error, 8000) : undefined
        current.progress = { phase: "done", label: succeeded ? "已完成" : "失败" }
        current.pendingApprovals = undefined
        if (denialCount > 0) current.permissionDenials = [...permissionDenials]
        if (state.sessionId) current.providerSessionId = state.sessionId
        if (state.usage) {
          const lastStatus = [...current.events].reverse().find((event) => event.type === "status")
          if (lastStatus) lastStatus.data = { ...lastStatus.data, usage: state.usage }
        }
      },
      true,
    )
    this.store.recomputeRunStatus(task.runId)
    await this.store.flushTask(task.id)

    if (succeeded) {
      void this.health.probeProvider(task.providerId, { force: false }).catch(() => undefined)
    }
    return { deferredRetry: false, failureText: failure }
  }

  /** 终态交叉修改文件预警：探测 worktree 变更并比对兄弟 edit 任务，只预警不阻断。 */
  private async recordCrossModifiedFiles(task: TeamTask): Promise<void> {
    if (!task.worktreePath) return
    const files = await listWorktreeChangedFiles(task.worktreePath)
    if (!files.length) return
    const peers = this.store
      .listTasks()
      .filter((other) => other.mode === "edit" && (other.runId === task.runId || pathKey(other.cwd) === pathKey(task.cwd)))
    const hits = detectCrossModifiedFiles(task.id, files, peers)
    const overlap = [...new Set(hits.flatMap((hit) => hit.files))]
    await this.store.updateTask(task.id, (current) => {
      current.modifiedFiles = files
      if (overlap.length) current.crossModifiedFiles = [...new Set([...(current.crossModifiedFiles ?? []), ...overlap])]
    })
    if (hits.length) {
      this.store.appendEvent(task.id, {
        type: "status",
        role: "system",
        text: `交叉修改文件预警：${overlap.slice(0, 10).join(", ")}`,
        data: { kind: "cross_modified_files", files: overlap.slice(0, 100), peerTaskIds: hits.map((hit) => hit.peerTaskId) },
      })
    }
  }

  private async finalizeCancelled(
    task: TeamTask,
    runtime: TaskRuntime,
    reason: string | undefined,
    exitCode?: number | null,
  ): Promise<void> {
    if (isTerminal(task.status) && task.status !== "running") return
    this.store.appendEvent(task.id, { type: "status", role: "system", text: `任务已取消：${reason ?? runtime.cancelReason ?? ""}` })
    await this.store.updateTask(
      task.id,
      (current) => {
        current.status = "cancelled"
        current.finishedAt = nowIso()
        current.error = reason ?? runtime.cancelReason ?? "任务已取消"
        current.exitCode = exitCode ?? current.exitCode
        current.progress = { phase: "done", label: "已取消" }
      },
      true,
    )
    this.store.recomputeRunStatus(task.runId)
    await this.store.flushTask(task.id)
  }

  private async finalizeInterrupted(task: TeamTask, runtime: TaskRuntime): Promise<void> {
    if (isTerminal(task.status)) return
    const reason = runtime.interruptReason ?? "MCP Server 已停止，任务中断（不会自动恢复）"
    this.store.appendEvent(task.id, { type: "error", role: "system", text: reason, data: { serverStopped: true } })
    await this.store.updateTask(
      task.id,
      (current) => {
        current.status = "interrupted"
        current.finishedAt = nowIso()
        current.error = reason
        current.progress = { phase: "done", label: "已中断" }
      },
      true,
    )
    this.store.recomputeRunStatus(task.runId)
    await this.store.flushTask(task.id)
  }

  private async failTask(task: TeamTask, message: string): Promise<void> {
    if (isTerminal(task.status)) return
    this.store.appendEvent(task.id, { type: "error", role: "system", text: truncateBytes(message, 8000) })
    await this.store.updateTask(
      task.id,
      (current) => {
        current.status = "failed"
        current.finishedAt = nowIso()
        current.error = truncateBytes(message, 8000)
        current.progress = { phase: "done", label: "失败" }
      },
      true,
    )
    this.store.recomputeRunStatus(task.runId)
    await this.store.flushTask(task.id)
  }

  async detail(taskId: string, eventLimit = 400): Promise<TeamTask | undefined> {
    const task = await this.store.ensureTaskLogLoaded(taskId)
    if (!task) return undefined
    return publicTask(task, Math.max(1, Math.min(eventLimit, 2000)))
  }

  async wait(
    taskIds: string[] | undefined,
    runId: string | undefined,
    timeoutMs: number,
    waitFor: "all" | "any",
    signal?: AbortSignal,
  ): Promise<{
    timedOut: boolean
    cancelled?: boolean
    waitedMs: number
    tasks: TeamTask[]
  }> {
    const ids = taskIds?.length
      ? taskIds
      : runId
        ? this.store.tasksForRun(runId).map((task) => task.id)
        : this.store.listTasks().slice(-1).map((task) => task.id)
    if (!ids.length) throw new Error("没有可等待的任务")
    const started = Date.now()
    const limit = Math.max(1000, Math.min(120_000, timeoutMs))
    let iteration = 0
    while (true) {
      if (iteration % 3 === 0) await this.store.refreshFromDisk()
      iteration += 1
      const tasks = ids.map((id) => this.store.getTask(id)).filter((task): task is TeamTask => !!task)
      const terminal = tasks.filter((task) => isTerminal(task.status))
      if (waitFor === "any" ? terminal.length > 0 : tasks.length === ids.length && terminal.length === ids.length) {
        return { timedOut: false, waitedMs: Date.now() - started, tasks }
      }
      if (signal?.aborted) {
        return { timedOut: false, cancelled: true, waitedMs: Date.now() - started, tasks }
      }
      if (Date.now() - started >= limit) {
        return { timedOut: true, waitedMs: Date.now() - started, tasks }
      }
      await new Promise<void>((resolve) => {
        if (!signal) {
          setTimeout(resolve, 350)
          return
        }
        const onAbort = (): void => {
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", onAbort)
          resolve()
        }, 350)
        signal.addEventListener("abort", onAbort, { once: true })
      })
    }
  }

  async shutdown(): Promise<void> {
    if (this.shuttingDown) return
    this.shuttingDown = true
    const reason = "MCP Server 已停止，任务中断（不会自动恢复）"
    const pending: ChildProcess[] = []
    const acpCloses: Promise<void>[] = []
    for (const task of this.store.listTasks()) {
      if (isTerminal(task.status)) continue
      const runtime = this.runtimeFor(task.id)
      runtime.interruptReason = reason
      runtime.cancelRequested = true
      if (runtime.child) pending.push(runtime.child)
      if (runtime.acp) {
        if (runtime.acp.sessionId) {
          acpCloses.push(runtime.acp.runner.cancel(runtime.acp.sessionId).catch(() => undefined))
        }
        acpCloses.push(runtime.acp.runner.close().catch(() => undefined))
      }
    }
    // Idle warm handles belong to terminal tasks too, so sweep every runtime.
    for (const runtime of this.runtimes.values()) {
      runtime.warmAcpCleanup?.()
      runtime.warmAcpCleanup = undefined
      const warm = runtime.warmAcp
      runtime.warmAcp = undefined
      if (!warm) continue
      warm.approvedCache.clear()
      acpCloses.push(warm.runner.close().catch(() => undefined))
    }
    for (const runtime of this.runtimes.values()) {
      const acp = runtime.acp
      runtime.acp = undefined
      if (!acp) continue
      acpCloses.push(acp.runner.close().catch(() => undefined))
    }
    await Promise.all([
      ...pending.map((child) => killProcessTree(child, 6000).catch(() => undefined)),
      ...acpCloses,
    ])
    for (const task of this.store.listTasks()) {
      if (isTerminal(task.status)) continue
      await this.finalizeInterrupted(task, this.runtimeFor(task.id))
    }
    await this.store.flushAll()
  }
}
