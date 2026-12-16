import type { ChildProcess } from "node:child_process"
import { unlink } from "node:fs/promises"
import type {
  ApprovalDecision,
  ProviderConfig,
  TaskMode,
  TaskModelSnapshot,
  TeamMember,
  TeamRun,
  TeamTask,
} from "../shared/types.js"
import { normalizeAttempt, normalizeExecutionMode } from "../shared/task-dag.js"
import { freezeMemberSnapshot } from "../shared/team-members.js"
import { buildAcpBaselineKey } from "./acp-baseline.js"
import { featureEnabled } from "./features.js"
import type { HealthService } from "./health.js"
import { killProcessTree, resolveSpawnSpec } from "./process.js"
import { processStartTime } from "./process-identity.js"
import type { SelectedSkill } from "./skills.js"
import { publicTask, type Store } from "./store.js"
import { approveBatch, approveTask, hostReviewApproval } from "./task-approvals.js"
import { TaskRecovery, type TaskRecoveryResult } from "./task-recovery.js"

import {
  adapterFor, assertProviderModelKnown, buildAntigravitySession, buildOpenCodeContextEnv, closeWarmAcp, discoverProviderModels,
  prepareSkillPlan, resolveModelSnapshot, resolveSelectedSkills, runHeadlessProcess, skillRootsForRequest,
  tryRunAntigravityAcp, tryRunDoubaoAcp,
} from "./task-deps.js"
import {
  activeProviderCounts,
  buildContextBlock,
  buildMemberBlocks,
  chooseAutoProvider,
  clamp,
  CwdLockQueue,
  dependenciesSatisfied,
  environmentBlock,
  globalMaxParallel,
  hasConcurrentSameProvider,
  isTerminal,
  MAX_PROMPT_BYTES,
  MAX_TASKS_PER_DELEGATE,
  parseScopePaths,
  perProviderMaxParallel,
  planDependencies,
  resolveBlockedTasks,
  serialSlotFree,
  TaskCancelledError,
  taskSummary,
  warnScopeOverlaps,
  type ApproveOptions,
  type DelegateRequest,
  type DelegateResult,
  type LocalDelegateInput,
  type LocalTask,
  type RequestContext,
  type TaskRuntime,
} from "./task-scheduler.js"
import { prepareExecutionWorktree, validateCwd } from "./task-worktree.js"
import { assertPlainText, formatError, isValidId, nowIso, pathKey, randomId, truncateBytes } from "./util.js"
import { isGitRepository } from "./worktree.js"

export { buildAcpBaselineKey, taskSummary, validateCwd }
export type { ApproveOptions, DelegateRequest, DelegateResult, RequestContext }

export class TaskManager {
  private store: Store
  private health: HealthService
  private runtimes = new Map<string, TaskRuntime>()
  private active = new Set<string>()
  private starting = new Set<string>()
  private cwdLockQueue = new CwdLockQueue()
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

  private readOnlyState(): { mode: boolean; reason?: string } {
    const mode = this.store.isReadOnly?.() === true
    const reason = this.store.readOnlyReasonText?.()
    return { mode, reason: reason?.trim() || undefined }
  }

  pump(): void {
    if (this.shuttingDown) return
    resolveBlockedTasks(this.store)
    const max = globalMaxParallel(this.store)
    const perProvider = perProviderMaxParallel(this.store)
    const activeByProvider = activeProviderCounts(this.store, this.active)
    while (this.active.size < max) {
      const next = this.store
        .listTasks()
        .find(
          (task) =>
            task.status === "queued" &&
            !this.active.has(task.id) &&
            !this.starting.has(task.id) &&
            dependenciesSatisfied(this.store, task) &&
            serialSlotFree(this.store, this.active, task) &&
            (activeByProvider.get(task.providerId) ?? 0) < perProvider,
        )
      if (!next) break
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
    const lockedCwds = new Set(
      running
        .filter((task) => task.mode === "edit" && !task.worktreePath)
        .map((task) => pathKey(task.cwd)),
    )
    const waiterCount = this.cwdLockQueue.totalWaiters()
    const activeByProvider: Record<string, number> = {}
    for (const [providerId, count] of activeProviderCounts(this.store, this.active)) activeByProvider[providerId] = count
    const readOnly = this.readOnlyState()
    return {
      maxParallel: globalMaxParallel(this.store),
      maxParallelPerProvider: perProviderMaxParallel(this.store),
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

  async delegate(request: DelegateRequest, context: RequestContext): Promise<DelegateResult> {
    this.store.assertWritable?.()
    if (!Array.isArray(request.tasks) || request.tasks.length === 0) throw new Error("tasks 不能为空")
    if (request.tasks.length > MAX_TASKS_PER_DELEGATE) throw new Error(`单次最多 ${MAX_TASKS_PER_DELEGATE} 个任务`)
    const config = this.store.config
    const allTasks = this.store.listTasks()
    const runId = randomId("run")
    const taskIds = request.tasks.map(() => randomId("task"))
    const batchMode = normalizeExecutionMode(request.executionMode)
    const instanceCounters = new Map<string, number>()
    for (const existing of allTasks) {
      if (existing.runId !== runId || typeof existing.instanceNumber !== "number") continue
      instanceCounters.set(existing.providerId, Math.max(instanceCounters.get(existing.providerId) ?? 0, existing.instanceNumber))
    }
    const plan = planDependencies(request.tasks, taskIds, batchMode, allTasks)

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

      const cwd = (provider.custom?.executable?.trim() || provider.executable)?.startsWith("/")
        ? await (await import("./wsl.js")).validateWslCwd(input.cwd || context.cwd || process.cwd(), [context.cwd, ...(context.additionalDirectories ?? []), ...(context.workspaceRoots ?? [])])
        : await validateCwd(input.cwd || context.cwd || process.cwd(), context)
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
      const roots = [...(await skillRootsForRequest(config, context.cwd, context.additionalDirectories)), cwd]
      const skills = await resolveSelectedSkills({ skillIds, skillPaths }, config, roots)
      const worktreeRequested = input.worktree !== false
      const taskId = taskIds[index]
      const scopePaths = parseScopePaths(input.scopePaths)
      const modelSnapshot = model
        ? await resolveModelSnapshot(provider, model, { contextWindow: input.contextWindow?.trim() || provider.contextWindow })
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
        origin: input.origin === "chat" ? "chat" : "delegate",
      }
      if (member && featureEnabled("memberView")) task.memberSnapshot = freezeMemberSnapshot(member, nowIso())
      prepared.push({ task, skills, allowedRoots: roots, worktreeRequested })
    }

    warnScopeOverlaps(this.store, prepared.map((item) => item.task), allTasks)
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
    const roots = [...(await skillRootsForRequest(this.store.config, context.cwd, context.additionalDirectories)), task.cwd]
    runtime.allowedRoots = roots.length ? roots : [task.cwd]

    const nextModel = overrides.model === undefined
      ? undefined
      : assertPlainText(overrides.model, "model", 200).trim()
    // 允许显式传空串表示“回到 CLI 默认模型”（清除任务级 model），而不是维持旧模型。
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
    // 本轮模型/上下文变化后必须重算 modelSnapshot，否则快照仍冻结首次派发时的
    // 上下文来源与上限，UI 会显示“用户覆盖”但实际按旧上下文跑。
    const nextContextWindow = overrides.contextWindow !== undefined ? overrides.contextWindow.trim() : task.contextWindow
    const effectiveNextModel = nextModel !== undefined ? nextModel : (task.model || provider.model || "")
    const refreshedSnapshot: TaskModelSnapshot | undefined = effectiveNextModel
      ? await resolveModelSnapshot(provider, effectiveNextModel, { contextWindow: nextContextWindow?.trim() || provider.contextWindow })
      : undefined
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
        if (nextModel !== undefined) current.model = nextModel
        if (overrides.reasoningEffort !== undefined) current.reasoningEffort = overrides.reasoningEffort.trim() || undefined
        if (overrides.contextWindow !== undefined) current.contextWindow = overrides.contextWindow.trim() || undefined
        if (nextMode) current.mode = nextMode
        if (nextSkills) current.skillIds = nextSkills.map((skill) => skill.id)
        current.modelSnapshot = refreshedSnapshot
      },
      true,
    )
    const overridden: string[] = []
    if (nextModel !== undefined) overridden.push(`model=${nextModel || "(清除→CLI 默认)"}`)
    if (overrides.reasoningEffort !== undefined) overridden.push(`reasoningEffort=${overrides.reasoningEffort.trim() || "(清除)"}`)
    if (overrides.contextWindow !== undefined) overridden.push(`contextWindow=${overrides.contextWindow.trim() || "(清除)"}`)
    if (nextMode) overridden.push(`mode=${nextMode}`)
    if (nextSkills) overridden.push(`skillIds=${nextSkills.map((skill) => skill.id).join(",") || "(空)"}`)
    if (overridden.length) {
      this.store.appendEvent(taskId, {
        type: "status", role: "system",
        text: `本轮覆写参数：${overridden.join(", ")}`,
        data: { kind: "chat_param_override", model: nextModel, reasoningEffort: overrides.reasoningEffort, contextWindow: overrides.contextWindow, mode: nextMode, skillIds: nextSkills?.map((skill) => skill.id) },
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
      if (await closeWarmAcp(runtime)) {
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
    if (await closeWarmAcp(runtime)) {
      await this.store.updateTask(taskId, (current) => {
        ;(current as LocalTask).acpWarmActive = false
      })
    }
    if (runtime.child) await killProcessTree(runtime.child, 6000)
    return (this.store.getTask(taskId) ?? task) as TeamTask
  }

  async decideWatchdog(taskId: string, action: "continue" | "extend" | "terminate", extendMs = 300_000): Promise<TeamTask> {
    const { decideTaskWatchdog } = await import("./task-watchdog-control.js")
    return await decideTaskWatchdog(this.store, taskId, this.runtimeFor(taskId), action, extendMs)
  }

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
    if (await closeWarmAcp(runtime)) closed = true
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

  async approve(
    taskId: string,
    decision: ApprovalDecision,
    optionsOrNote?: string | ApproveOptions,
    legacyCommand?: string,
  ): Promise<TeamTask> {
    return await approveTask(this.store, (id) => this.runtimeFor(id), taskId, decision, optionsOrNote, legacyCommand)
  }

  async hostReviewApproval(input: {
    taskId: string
    approvalId?: string
    action: "allow" | "deny" | "escalate"
    hostAssessment: string
    note?: string
  }): Promise<TeamTask> {
    return await hostReviewApproval(this.store, (id) => this.runtimeFor(id), input)
  }

  async approveBatch(input: {
    items: Array<{ taskId: string; approvalId: string; command?: string }>
    decision: ApprovalDecision
    batchDigest: string
    note?: string
  }): Promise<TeamTask[]> {
    return await approveBatch(this.store, (id) => this.runtimeFor(id), input)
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
      const adapter = await adapterFor(provider)

      const needsWorktree = task.mode === "edit" && !task.worktreePath && !!runtime.worktreeRequested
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
      skillsPromise.catch(() => undefined)

      const wt = await prepareExecutionWorktree({
        store: this.store,
        task,
        runtime,
        provider,
        gitRepoPromise,
        throwIfCancelled: () => this.throwIfCancelled(runtime),
        throwIfStopping: () => this.throwIfStopping(runtime),
      })
      const effectiveCwd = wt.effectiveCwd
      const worktreePath = wt.worktreePath
      runtime.effectiveCwd = effectiveCwd

      if (task.mode === "edit" && !worktreePath) {
        releaseLock = await this.cwdLockQueue.acquire(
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
        const concurrent = hasConcurrentSameProvider(this.store, this.active, task)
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
          contextBlock = buildContextBlock(task)
          if (concurrent) {
            this.store.appendEvent(taskId, {
              type: "status",
              role: "system",
              text: adapter.supportsResume || adapter.supportsContinue
                ? "同 CLI 存在并发活跃任务，已禁用原生续接（--resume/-c/--continue），改为上下文续接"
                : "同 CLI 存在并发活跃任务，改为上下文续接（该 CLI 无原生续接）",
              data: { kind: "continue_disabled_concurrent", providerId: task.providerId },
            })
          }
        }
      }

      const userPrompt = runtime.followUpPrompt ?? task.prompt
      const env = environmentBlock(task, effectiveCwd, worktreePath, task.branch)
      const memberBlocks = buildMemberBlocks(this.store, task)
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
        const acpOutcome = await tryRunAntigravityAcp({
          store: this.store,
          shuttingDown: () => this.shuttingDown,
          failTask: (t, msg) => this.failTask(t, msg),
          finalizeInterrupted: (t, r) => this.finalizeInterrupted(t, r),
          finalizeCancelled: (t, r, reason, code) => this.finalizeCancelled(t, r, reason, code),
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
      } else if (task.providerId === "doubao" && featureEnabled("doubaoAcpTransport")) {
        const acpOutcome = await tryRunDoubaoAcp({
          store: this.store,
          shuttingDown: () => this.shuttingDown,
          failTask: (t, msg) => this.failTask(t, msg),
          finalizeInterrupted: (t, r) => this.finalizeInterrupted(t, r),
          finalizeCancelled: (t, r, reason, code) => this.finalizeCancelled(t, r, reason, code),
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
        ? await buildAntigravitySession({
            store: this.store,
            task,
            provider,
            effectiveCwd,
            failTask: (t, msg) => this.failTask(t, msg),
          })
        : undefined
      agySettingsPath = agy?.sessionSettingsPath
      agyUnrestricted = agy?.unrestricted === true
      this.throwIfCancelled(runtime)
      this.throwIfStopping(runtime)
      if (task.providerId === "antigravity" && !agy) return
      const appendStartupEvent = (event: {
        type: "status" | "message" | "tool" | "result" | "error" | "raw"
        role?: "assistant" | "user" | "system" | "tool"
        text: string
        data?: Record<string, unknown>
      }): void => {
        this.store.appendEvent(
          taskId,
          agyUnrestricted ? { ...event, data: { ...event.data, unrestricted: true } } : event,
        )
      }
      // 只有注入真正能落地（standalone + 开关开 + 上下文来源为 user + 能安全合并用户 env）
      // 才不记降级；否则保留 degradedParams，避免“选了上下文但没注入”却显示成已覆盖。
      const opencodeInjectedEnv = await buildOpenCodeContextEnv({
        providerId: provider.id,
        standalone: provider.opencodeStandalone === true,
        enabled: featureEnabled("opencodeContextInjection"),
        modelSnapshot: task.modelSnapshot,
        existing: process.env.OPENCODE_CONFIG_CONTENT,
      })
      const invocation = adapter.build({
        provider,
        prompt,
        mode: task.mode,
        model: effectiveModel,
        reasoningEffort: task.reasoningEffort || provider.reasoningEffort,
        contextWindow: task.contextWindow || provider.contextWindow,
        opencodeContextInjected: Object.keys(opencodeInjectedEnv).length > 0,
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

      const [spec] = await Promise.all([
        resolveSpawnSpec(invocation.command, invocation.args, effectiveCwd, opencodeInjectedEnv),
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
      const keepStdinOpen = provider.custom ? provider.custom.keepStdinOpen === true : false
      const firstOutcome = await runHeadlessProcess({
        store: this.store,
        health: this.health,
        task,
        runtime,
        adapter,
        spec,
        cwd: effectiveCwd,
        stdin: invocation.stdin,
        keepStdinOpen,
        unrestricted: agyUnrestricted,
        allowArgRetry: hadOptionalParams,
        finalizeInterrupted: (t, r) => this.finalizeInterrupted(t, r),
        finalizeCancelled: (t, r, reason, code) => this.finalizeCancelled(t, r, reason, code),
      })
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
        const retrySpec = await resolveSpawnSpec(retryInvocation.command, retryInvocation.args, effectiveCwd, opencodeInjectedEnv)
        this.throwIfCancelled(runtime)
        this.throwIfStopping(runtime)
        await runHeadlessProcess({
          store: this.store,
          health: this.health,
          task,
          runtime,
          adapter,
          spec: retrySpec,
          cwd: effectiveCwd,
          stdin: retryInvocation.stdin,
          keepStdinOpen,
          unrestricted: agyUnrestricted,
          allowArgRetry: false,
          finalizeInterrupted: (t, r) => this.finalizeInterrupted(t, r),
          finalizeCancelled: (t, r, reason, code) => this.finalizeCancelled(t, r, reason, code),
        })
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
        current.watchdogPrompt = undefined; current.pendingApprovals = undefined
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
        current.watchdogPrompt = undefined; current.pendingApprovals = undefined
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
        current.watchdogPrompt = undefined; current.pendingApprovals = undefined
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

  async detailPage(
    taskId: string,
    options: {
      eventLimit?: number
      eventOffset?: number
      resultOffset?: number
      resultLimit?: number
      fullResult?: boolean
    } = {},
  ): Promise<{
    task: TeamTask
    truncation: {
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
  } | undefined> {
    const raw = await this.store.ensureTaskLogLoaded(taskId)
    if (!raw) return undefined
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

  async wait(
    taskIds: string[] | undefined,
    runId: string | undefined,
    timeoutMs: number,
    waitFor: "all" | "any",
    signal?: AbortSignal,
  ): Promise<{
    timedOut: boolean
    cancelled?: boolean
    waitingApproval?: boolean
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
      // 一旦有任务进入 waiting_approval 且存在尚未升级给用户的待审项，立即唤醒宿主做一审，避免空等 60~120s 超时。
      const needsHostReview = tasks.some((task) => {
        if (task.status !== "waiting_approval") return false
        const queue = task.pendingApprovals?.length ? task.pendingApprovals : task.approval ? [task.approval] : []
        return queue.some((item) => item.status === "pending" && !item.escalatedToUser)
      })
      if (needsHostReview) {
        return { timedOut: false, waitingApproval: true, waitedMs: Date.now() - started, tasks }
      }
      if (signal?.aborted) {
        return { timedOut: false, cancelled: true, waitedMs: Date.now() - started, tasks }
      }
      if (Date.now() - started >= limit) {
        return { timedOut: true, waitedMs: Date.now() - started, tasks }
      }
      await new Promise<void>((resolve) => {
        if (!signal) {
          setTimeout(resolve, 200)
          return
        }
        const onAbort = (): void => {
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", onAbort)
          resolve()
        }, 200)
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
