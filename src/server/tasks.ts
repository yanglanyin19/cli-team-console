import type { ChildProcess } from "node:child_process"
import type {
  ApprovalDecision,
  TaskMode,
  TaskModelSnapshot,
  TeamTask,
} from "../shared/types.js"
import { normalizeAttempt } from "../shared/task-dag.js"
import { CHECKPOINT_PROMPT_PREFIX } from "../shared/team-context.js"
import { buildAcpBaselineKey } from "./acp-baseline.js"
import type { HealthService } from "./health.js"
import { killProcessTree } from "./process.js"
import type { SelectedSkill } from "./skills.js"
import { publicTask, type Store } from "./store.js"
import { approveBatch, approveTask, hostReviewApproval } from "./task-approvals.js"
import { TaskRecovery, type TaskRecoveryResult } from "./task-recovery.js"

import { assertProviderModelKnown, closeWarmAcp, resolveModelSnapshot, resolveSelectedSkills, skillRootsForRequest } from "./task-deps.js"
import {
  activeProviderCounts,
  buildDetailPage,
  assertSkillIds,
  computeCriticalPathScores,
  dependenciesSatisfied,
  filterStrings,
  globalMaxParallel,
  isTerminal,
  MAX_PROMPT_BYTES,
  perProviderMaxParallel,
  prepareDelegateBatch,
  resolveBlockedTasks,
  serialSlotFree,
  taskSummary,
  type ApproveOptions,
  type DelegateRequest,
  type DelegateResult,
  type DetailPageOptions,
  type DetailPageResult,
  type LocalTask,
  type RequestContext,
  type TaskRuntime,
} from "./task-scheduler.js"
import { TaskExecutor, sweepProviderOrphanPids } from "./task-execution.js"
import { validateCwd, WorkspaceEditQueue } from "./runtime/workspace-guard.js"
import { AcpHotPool, acpHotPool } from "./runtime/acp-pool.js"
import { CircuitBreaker, circuitBreaker } from "./runtime/circuit-breaker.js"
import { OrphanReaper } from "./runtime/orphan-reaper.js"
import { ChildLedger, childLedgerEnabled } from "./runtime/child-ledger.js"
import { ev, assertPlainText, formatError, nowIso, pathKey, randomId, truncateBytes } from "./util.js"

const E = ev
const sev = (text: string, data?: Record<string, unknown>): { type: "status"; role: "system"; text: string; data?: Record<string, unknown> } =>
  data === undefined ? E("status", "system", text) : E("status", "system", text, data)

export { buildAcpBaselineKey, taskSummary, validateCwd }
export type { ApproveOptions, DelegateRequest, DelegateResult, RequestContext }

export class TaskManager {
  private store: Store
  private health: HealthService
  private r = new Map<string, TaskRuntime>()
  private active = new Set<string>()
  private starting = new Set<string>()
  private eQ = new WorkspaceEditQueue()
  private s = false
  private recovery: TaskRecovery
  private e: TaskExecutor
  private readonly acpPool: AcpHotPool
  private readonly breaker: CircuitBreaker
  private readonly orphanReaper: OrphanReaper
  private readonly childLedger: ChildLedger
  private bootLedgerSweep: Promise<void> | null = null

  constructor(
    store: Store,
    health: HealthService,
    options: { acpPool?: AcpHotPool; circuitBreaker?: CircuitBreaker; startOrphanReaper?: boolean; childLedger?: ChildLedger } = {},
  ) {
    this.store = store
    this.health = health
    this.acpPool = options.acpPool ?? acpHotPool
    this.breaker = options.circuitBreaker ?? circuitBreaker
    this.childLedger = options.childLedger ?? new ChildLedger({ dataDir: store.paths.data })
    this.orphanReaper = new OrphanReaper({
      acpPool: this.acpPool,
      getActiveChildren: () => [...this.r.values()].map((rt) => rt.child).filter((c): c is ChildProcess => !!c),
      getActivePids: () => [...this.r.values()].flatMap((rt) => [rt.acp?.runner.pid(), rt.warmAcp?.runner.pid()]),
      sweep: async (whitelist, lostRoots) => {
        // whitelist is exclude-only (never rootPids); roots are known lost/exited roots.
        const excludePids = [...whitelist]
        await this.childLedger.sweepDeadOwnerChildren({ excludePids }).catch(() => undefined)
        if (this.store.isReadOnly() || !lostRoots.length) return
        const providers = Object.values(this.store.config.providers).filter((provider) => provider.enabled)
        await Promise.all(providers.flatMap((provider) => lostRoots.map((root) =>
          sweepProviderOrphanPids(provider, [root.pid], root.since, 1200, excludePids).catch(() => undefined))))
      },
    })
    if (options.startOrphanReaper !== false) this.orphanReaper.start()
    this.recovery = new TaskRecovery(store, () => this.pump(), (taskId) => this.rR(taskId))
    this.e = new TaskExecutor({
      store,
      health,
      runtimes: this.r,
      active: this.active,
      editQueue: this.eQ,
      isShuttingDown: () => this.s,
      runtimeFor: (taskId) => this.rF(taskId),
      consumeContext: (taskId) => this.recovery.consumeContext(taskId),
      childLedger: this.childLedger,
    })
  }

  /** Post-store.init() ledger sweep (writer lock settled; skipped in read-only mode). */
  runBootLedgerSweep(): Promise<void> {
    if (this.store.isReadOnly() || !childLedgerEnabled()) return Promise.resolve()
    if (!this.bootLedgerSweep) {
      const excludePids = [...this.orphanReaper.whitelistPids()]
      this.bootLedgerSweep = this.childLedger.sweepDeadOwnerChildren({ excludePids }).then(() => undefined).catch(() => undefined)
    }
    return this.bootLedgerSweep
  }

  /** V14: retry/takeover must clear stale cancel/interrupt flags before requeue. */
  private rR(taskId: string): void {
    const runtime = this.r.get(taskId)
    if (!runtime) return
    runtime.cancelRequested = false
    runtime.cancelReason = undefined
    runtime.interruptReason = undefined
    runtime.pendingApprovals = []
    runtime.watchdog = undefined
  }

  async retry(taskId: string, reason?: string): Promise<TeamTask> {
    return this.recovery.retry(taskId, reason)
  }

  async takeover(taskId: string, providerId: TeamTask["providerId"], reason?: string): Promise<TaskRecoveryResult> {
    this.store.assertWritable()
    this.breaker.assertAllowed(providerId)
    const runtime = this.rF(taskId)
    await closeWarmAcp(runtime)
    await this.acpPool.evictForTask(taskId)
    runtime.pendingApprovals = []
    return this.recovery.takeover(taskId, providerId, reason)
  }

  private rS(): { mode: boolean; reason?: string } {
    const mode = this.store.isReadOnly() === true
    const reason = this.store.readOnlyReasonText()
    return { mode, reason: reason?.trim() || undefined }
  }

  pump(): void {
    if (this.s || this.rS().mode) return
    resolveBlockedTasks(this.store)
    const max = globalMaxParallel(this.store)
    const perProvider = perProviderMaxParallel(this.store)
    const activeByProvider = activeProviderCounts(this.store, this.active)
    const allTasks = this.store.listTasks()
    const scores = computeCriticalPathScores(allTasks)
    const queues = new Map<string, TeamTask[]>()
    for (const task of allTasks) {
      if (task.status !== "queued" || this.active.has(task.id) || this.starting.has(task.id)) continue
      if (!dependenciesSatisfied(this.store, task) || !serialSlotFree(this.store, this.active, task)) continue
      const decision = this.breaker.peek(task.providerId)
      if (!decision.allowed) {
        void this.failTask(task, this.cMsg(task.providerId, decision)).catch(() => {})
        continue
      }
      const list = queues.get(task.providerId) ?? []
      list.push(task)
      queues.set(task.providerId, list)
    }
    const rank = (task: TeamTask): { descendants: number; depth: number } =>
      scores.get(task.id) ?? { descendants: 0, depth: 0 }
    const better = (a: TeamTask, b: TeamTask): boolean => {
      const sa = rank(a)
      const sb = rank(b)
      if (sa.descendants !== sb.descendants) return sa.descendants > sb.descendants
      if (sa.depth !== sb.depth) return sa.depth > sb.depth
      return (a.order ?? 0) !== (b.order ?? 0) ? (a.order ?? 0) < (b.order ?? 0) : a.createdAt < b.createdAt
    }
    for (const list of queues.values()) list.sort((a, b) => (better(a, b) ? -1 : better(b, a) ? 1 : 0))

    // Drain independent per-provider ready queues: a saturated/slow provider never blocks fast ones.
    const picked = new Set<string>()
    while (this.active.size < max) {
      let next: TeamTask | undefined
      for (const [providerId, list] of queues) {
        if ((activeByProvider.get(providerId) ?? 0) >= perProvider) continue
        const candidate = list.find((task) => !picked.has(task.id) && serialSlotFree(this.store, this.active, task))
        if (candidate && (!next || better(candidate, next))) next = candidate
      }
      if (!next) break
      const chosen = next
      const reserved = this.breaker.check(chosen.providerId)
      if (!reserved.allowed) {
        queues.set(chosen.providerId, (queues.get(chosen.providerId) ?? []).filter((t) => t.id !== chosen.id))
        void this.failTask(chosen, this.cMsg(chosen.providerId, reserved)).catch(() => {})
        continue
      }
      picked.add(chosen.id)
      activeByProvider.set(chosen.providerId, (activeByProvider.get(chosen.providerId) ?? 0) + 1)
      this.starting.add(chosen.id)
      this.active.add(chosen.id)
      void this.execute(chosen.id)
        .then(() => this.recordCircuitOutcome(chosen.id, chosen.providerId))
        .catch((error) => {
          this.breaker.releaseProbe(chosen.providerId)
          process.stderr.write(`cli-team-console: task ${chosen.id} crashed: ${formatError(error)}\n`)
        })
        .finally(() => {
          this.starting.delete(chosen.id)
          this.active.delete(chosen.id)
          this.pump()
        })
    }
  }

  private cMsg(providerId: string, d: { message?: string; retryAt?: string }): string {
    return `${d.message ?? `Provider ${providerId} 熔断中`}（retryAt=${d.retryAt ?? new Date().toISOString()}）`
  }

  private recordCircuitOutcome(taskId: string, providerId: string): void {
    const settled = this.store.getTask(taskId)
    if (settled?.status === "succeeded") this.breaker.recordSuccess(providerId)
    else if (settled?.status === "failed") {
      const cliError = [...settled.events].reverse().find((item) => item.cliError)?.cliError
      this.breaker.recordFailure(providerId, { category: cliError?.category, retryable: cliError?.retryable })
    } else {
      this.breaker.releaseProbe(providerId)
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
        .filter((task) => task.mode === "edit")
        .map((task) => pathKey(task.cwd)),
    )
    const waiterCount = this.eQ.totalWaiters()
    const activeByProvider: Record<string, number> = {}
    for (const [providerId, count] of activeProviderCounts(this.store, this.active)) activeByProvider[providerId] = count
    const readOnly = this.rS()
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

  runtimeFor(taskId: string): TaskRuntime { return this.rF(taskId) }
  private rF(taskId: string): TaskRuntime {
    let runtime = this.r.get(taskId)
    if (!runtime) {
      runtime = {
        cancelRequested: false,
        skills: [],
        allowedRoots: [],
        pendingApprovals: [],
      }
      this.r.set(taskId, runtime)
    }
    return runtime
  }

  async delegate(request: DelegateRequest, context: RequestContext): Promise<DelegateResult> {
    this.store.assertWritable()
    const { run, prepared } = await prepareDelegateBatch({
      store: this.store,
      request,
      context,
      validateCwd,
    })
    this.store.addRun(run)
    for (const item of prepared) {
      this.store.addTask(item.task)
      const runtime = this.rF(item.task.id)
      runtime.skills = item.skills
      runtime.allowedRoots = item.allowedRoots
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
      providerId?: string
      model?: string
      reasoningEffort?: string
      contextWindow?: string
      skillIds?: string[]
      mode?: TaskMode
    } = {},
  ): Promise<TeamTask> {
    this.store.assertWritable()
    const task = await this.store.ensureTaskLogLoaded(taskId)
    if (!task) throw new Error(`任务不存在: ${taskId}`)
    if (task.status === "running" || task.status === "queued" || task.status === "waiting_approval") {
      throw new Error("任务仍在运行，请等待完成或先取消")
    }
    const body = assertPlainText(prompt, "prompt", MAX_PROMPT_BYTES).trim()
    if (!body) throw new Error("prompt 不能为空")
    const fromProviderId = task.providerId
    const fromProviderName = task.providerName
    const targetProviderId = overrides.providerId === undefined
      ? undefined
      : assertPlainText(overrides.providerId, "providerId", 80).trim()
    if (overrides.providerId !== undefined && !targetProviderId) throw new Error("providerId 不能为空")
    const resolvedProviderId = targetProviderId || task.providerId
    const provider = this.store.config.providers[resolvedProviderId]
    if (!provider) throw new Error(`provider 不存在: ${resolvedProviderId}`)
    if (!provider.enabled) throw new Error(`provider 已禁用: ${resolvedProviderId}`)
    this.breaker.assertAllowed(resolvedProviderId)
    const switching = provider.id !== fromProviderId
    const threadId = task.threadId ?? task.id
    const runtime = this.rF(taskId)
    const roots = [...(await skillRootsForRequest(this.store.config, context.cwd, context.additionalDirectories)), task.cwd]
    runtime.allowedRoots = roots.length ? roots : [task.cwd]

    const nextModel = overrides.model === undefined
      ? undefined
      : assertPlainText(overrides.model, "model", 200).trim()
    // 允许显式传空串表示“回到 CLI 默认模型”（清除任务级 model），而不是维持旧模型。
    if (nextModel && !provider.custom) {
      await assertProviderModelKnown(provider, nextModel, { cacheFile: this.store.paths.modelsCache, cwd: task.cwd })
    }
    let nextSkills: SelectedSkill[] | undefined
    if (overrides.skillIds !== undefined) {
      const skillIds = filterStrings(overrides.skillIds)
      assertSkillIds(skillIds)
      nextSkills = await resolveSelectedSkills({ skillIds }, this.store.config, runtime.allowedRoots)
    }

    if (switching) runtime.skills = undefined
    if (!runtime.skills) {
      try {
        runtime.skills = task.skillIds.length
          ? await resolveSelectedSkills({ skillIds: task.skillIds }, this.store.config, runtime.allowedRoots)
          : []
      } catch (error) {
        runtime.skills = []
        this.store.appendEvent(taskId, ev("raw", "system", `无法恢复任务技能，本次跟进不注入技能：${formatError(error)}`))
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

    // 原地切换 CLI：显式关闭 warm ACP（清空 warmAcp 与 approvedCache）并关闭任何残留句柄，
    // 随后重入运行路径（task-execution 会对新 provider 重新走握手与 evaluateAcpFallback 围栏）。
    let warmClosed = false
    if (switching) {
      warmClosed = await closeWarmAcp(runtime)
      await this.acpPool.evictForTask(taskId)
      await this.closeRuntimeAcp(runtime)
    }

    // 本轮模型/上下文变化后重算 modelSnapshot；传空串回退默认模型时同步对齐 provider.model。
    // 切换 provider 时未显式指定 model 绝不静默换模型（沿用 takeover 契约）。
    const nextContextWindow = overrides.contextWindow !== undefined ? overrides.contextWindow.trim() : task.contextWindow
    const effectiveNextModel = (nextModel !== undefined ? nextModel : task.model) || provider.model || ""
    const refreshedSnapshot: TaskModelSnapshot | undefined = effectiveNextModel
      ? await resolveModelSnapshot(provider, effectiveNextModel, { contextWindow: nextContextWindow?.trim() })
      : undefined
    let carriedTurns = 0
    if (switching) {
      const priorTurns = await this.store.readThreadTurns(threadId)
      carriedTurns = priorTurns.slice(-16).length
    }
    const nextSkillIds = nextSkills?.map((skill) => skill.id)
    const applyOverrides = (current: TeamTask): void => {
      current.threadId = current.threadId ?? threadId
      if (nextModel !== undefined) current.model = nextModel
      if (overrides.reasoningEffort !== undefined) current.reasoningEffort = overrides.reasoningEffort.trim() || undefined
      if (overrides.contextWindow !== undefined) current.contextWindow = overrides.contextWindow.trim() || undefined
      if (nextMode) current.mode = nextMode
      if (nextSkillIds) current.skillIds = nextSkillIds
      current.modelSnapshot = refreshedSnapshot
      if (body.startsWith(CHECKPOINT_PROMPT_PREFIX)) current.checkpointDue = undefined
    }

    if (switching) {
      // 复用 task-recovery takeover 管线：内部负责切换 providerId、resumeMode="context"、清 pendingApprovals、
      // attempt += 1 并写 relay 快照；deferPump 保证 closeWarmAcp / thread 落盘完成后统一调度一次。
      await this.recovery.takeover(taskId, provider.id, `team_send 原地切换 CLI：${fromProviderName} → ${provider.name}`, {
        allowSend: true,
        deferPump: true,
      })
      await this.store.updateTask(taskId, (current) => {
        applyOverrides(current)
        if (warmClosed) (current as LocalTask).acpWarmActive = false
      }, true)
    } else {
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
          applyOverrides(current)
        },
        true,
      )
    }
    const overridden: string[] = []
    if (nextModel !== undefined) overridden.push(`model=${nextModel || "(清除→CLI 默认)"}`)
    for (const k of ["reasoningEffort", "contextWindow"] as const) {
      if (overrides[k] !== undefined) overridden.push(`${k}=${overrides[k].trim() || "(清除)"}`)
    }
    if (nextMode) overridden.push(`mode=${nextMode}`)
    if (nextSkillIds) overridden.push(`skillIds=${nextSkillIds.join(",") || "(空)"}`)
    if (overridden.length) {
      this.store.appendEvent(taskId, sev(`本轮覆写参数：${overridden.join(", ")}`, { kind: "chat_param_override", model: nextModel, reasoningEffort: overrides.reasoningEffort, contextWindow: overrides.contextWindow, mode: nextMode, skillIds: nextSkillIds }))
    }
    if (switching) {
      const summary = `原地切换 CLI：${fromProviderName} → ${provider.name}（携带近 ${carriedTurns} 轮只读上下文，模型未静默变更）`
      this.store.appendEvent(taskId, ev("status", "system", summary, {
        kind: "provider_switch",
        fromProviderId,
        toProviderId: provider.id,
        carriedTurns,
      }))
      await this.store.appendThreadTurn({
        turnId: randomId("turn"), threadId, taskId, role: "system", providerId: provider.id,
        content: summary, kind: "provider_switch",
      })
    }
    this.store.appendEvent(taskId, ev("message", "user", truncateBytes(body, 8000)))
    await this.store.appendThreadTurn({
      turnId: randomId("turn"), threadId, taskId, role: "user", providerId: provider.id,
      model: this.store.getTask(taskId)?.model || undefined, content: body, kind: "message",
    })
    this.store.recomputeRunStatus(task.runId)
    setImmediate(() => this.pump())
    return this.store.getTask(taskId) as TeamTask
  }

  private async closeRuntimeAcp(runtime: TaskRuntime): Promise<boolean> {
    const acp = runtime.acp
    runtime.acp = undefined
    if (!acp) return false
    if (acp.sessionId) await acp.runner.cancel(acp.sessionId).catch(() => {})
    await acp.runner.close().catch(() => {})
    return true
  }

  private async closeWarmMarked(taskId: string, runtime: TaskRuntime): Promise<void> {
    if (await closeWarmAcp(runtime)) {
      await this.store.updateTask(taskId, (current) => {
        ;(current as LocalTask).acpWarmActive = false
      })
    }
  }

  async cancel(taskId: string, reason = "用户取消"): Promise<TeamTask> {
    const task = this.store.getTask(taskId)
    if (!task) throw new Error(`任务不存在: ${taskId}`)
    if (isTerminal(task.status)) return task
    const runtime = this.rF(taskId)
    runtime.cancelRequested = true
    runtime.cancelReason = reason
    const killChild = async (): Promise<void> => {
      if (runtime.child) {
        const killed = await killProcessTree(runtime.child, 6000)
        if (!killed.ok) this.rK(taskId, killed.error)
      }
    }
    if (task.status === "queued") {
      this.store.appendEvent(taskId, sev(`任务已取消：${reason}`))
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
      await killChild()
      await this.closeRuntimeAcp(runtime)
      await this.closeWarmMarked(taskId, runtime)
      return this.store.getTask(taskId) as TeamTask
    }
    this.store.appendEvent(taskId, sev(`正在取消任务：${reason}`))
    this.store.updateTask(taskId, (current) => {
      current.progress = { phase: "finishing", label: "取消中" }
    })
    await this.closeRuntimeAcp(runtime)
    await this.closeWarmMarked(taskId, runtime)
    await killChild()
    return (this.store.getTask(taskId) ?? task) as TeamTask
  }

  private rK(taskId: string, error?: string): void {
    this.store.appendEvent(taskId, ev("status", "system", `终止进程树未确认成功：${error ?? "未知原因"}`, { kind: "kill_unverified", error }))
  }

  async decideWatchdog(taskId: string, action: "continue" | "extend" | "terminate", extendMs = 300_000): Promise<TeamTask> {
    const { decideTaskWatchdog } = await import("./task-watchdog-control.js")
    return await decideTaskWatchdog(this.store, taskId, this.rF(taskId), action, extendMs)
  }

  async closeChatSession(taskId: string): Promise<{ closed: boolean; task?: TeamTask }> {
    const task = this.store.getTask(taskId)
    if (!task) return { closed: false }
    const runtime = this.rF(taskId)
    let closed = await this.closeRuntimeAcp(runtime)
    if (await closeWarmAcp(runtime)) closed = true
    if ((await this.acpPool.evictForTask(taskId)) > 0) closed = true
    if (closed) {
      await this.store.updateTask(taskId, (current) => {
        ;(current as LocalTask).acpWarmActive = false
      })
      this.store.appendEvent(taskId, ev("status", "system", "ACP 会话已关闭", { kind: "acp_session_closed" }))
    }
    return { closed, task: this.store.getTask(taskId) }
  }

  async archiveSession(taskId: string): Promise<Awaited<ReturnType<Store["archiveSession"]>>> {
    this.store.assertWritable()
    await this.store.flushTask(taskId)
    const runtime = this.r.get(taskId)
    if (runtime) {
      await closeWarmAcp(runtime)
      await this.closeRuntimeAcp(runtime)
    }
    await this.acpPool.evictForTask(taskId)
    return this.store.archiveSession(taskId)
  }

  async unarchiveSession(taskId: string): Promise<TeamTask> {
    this.store.assertWritable()
    return this.store.unarchiveSession(taskId)
  }

  async approve(
    taskId: string,
    decision: ApprovalDecision,
    optionsOrNote?: string | ApproveOptions,
    legacyCommand?: string,
  ): Promise<TeamTask> {
    return await approveTask(this.store, (id) => this.rF(id), taskId, decision, optionsOrNote, legacyCommand)
  }

  async hostReviewApproval(input: {
    taskId: string; approvalId?: string; action: "allow" | "deny" | "escalate"; hostAssessment: string; note?: string
  }): Promise<TeamTask> {
    return await hostReviewApproval(this.store, (id) => this.rF(id), input)
  }

  async approveBatch(input: {
    items: Array<{ taskId: string; approvalId: string; command?: string }>; decision: ApprovalDecision; batchDigest: string; note?: string
  }): Promise<TeamTask[]> {
    return await approveBatch(this.store, (id) => this.rF(id), input)
  }

  private async execute(taskId: string): Promise<void> { return this.e.execute(taskId) }
  finalizeCancelled(task: TeamTask, runtime: TaskRuntime, reason: string | undefined, exitCode?: number | null): Promise<void> { return this.e.finalizeCancelled(task, runtime, reason, exitCode) }
  finalizeInterrupted(task: TeamTask, runtime: TaskRuntime): Promise<void> { return this.e.finalizeInterrupted(task, runtime) }
  failTask(task: TeamTask, message: string): Promise<void> { return this.e.failTask(task, message) }

  async detail(taskId: string, eventLimit = 400): Promise<TeamTask | undefined> {
    const task = await this.store.ensureTaskLogLoaded(taskId)
    if (!task) return undefined
    return publicTask(task, Math.max(1, Math.min(eventLimit, 2000)))
  }

  async detailPage(taskId: string, options: DetailPageOptions = {}): Promise<DetailPageResult | undefined> {
    const raw = await this.store.ensureTaskLogLoaded(taskId)
    if (!raw) return undefined
    return buildDetailPage(raw, options)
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
    let r0 = this.store.revision
    let wake: ((reason: "event" | "timer" | "abort") => void) | null = null
    // Subscribe BEFORE recording r0 and reading memory so no revision bump can be lost.
    const unsubscribe = typeof this.store.onRevision === "function"
      ? this.store.onRevision((revision) => {
          if (revision > r0) wake?.("event")
        })
      : () => {}
    try {
      let timerFallback = false
      while (true) {
        const diskDirty = typeof this.store.hasPendingEvent === "function" && this.store.hasPendingEvent()
        if (timerFallback || diskDirty) {
          try { await this.store.refreshFromDisk(false) } catch { /* best-effort disk reconcile */ }
        }
        timerFallback = false
        r0 = this.store.revision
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
        const remaining = limit - (Date.now() - started)
        if (remaining <= 0) {
          return { timedOut: true, waitedMs: Date.now() - started, tasks }
        }
        const reason = await new Promise<"event" | "timer" | "abort">((resolve) => {
          let settled = false
          const finish = (value: "event" | "timer" | "abort"): void => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            if (wake === finish) wake = null
            signal?.removeEventListener("abort", onAbort)
            resolve(value)
          }
          const onAbort = (): void => finish("abort")
          const timer = setTimeout(() => finish("timer"), Math.min(200, Math.max(1, remaining)))
          signal?.addEventListener("abort", onAbort, { once: true })
          wake = finish
          if (this.store.revision > r0) finish("event")
          else if (signal?.aborted) finish("abort")
        })
        if (reason === "timer") timerFallback = true
      }
    } finally {
      unsubscribe()
      wake = null
    }
  }

  async shutdown(): Promise<void> {
    if (this.s) return
    this.s = true
    this.orphanReaper.stop()
    // One unified 1700ms sub-budget across pre-kill persist, tree cleanup and final flush.
    const shutdownDeadline = Date.now() + 1700
    const mainReason = "MCP Server 已停止，任务中断（不会自动恢复）"
    const unfinished: TeamTask[] = []
    const pending: ChildProcess[] = []
    const activeAcps: Array<NonNullable<TaskRuntime["acp"]>> = []
    const warmRunners: Array<NonNullable<TaskRuntime["warmAcp"]>["runner"]> = []

    for (const task of this.store.listTasks()) {
      if (isTerminal(task.status)) continue
      unfinished.push(task)
      const runtime = this.rF(task.id)
      runtime.interruptReason = mainReason
      runtime.cancelRequested = true
      if (runtime.child) pending.push(runtime.child)
    }
    for (const runtime of this.r.values()) {
      const activeAcp = runtime.acp
      runtime.acp = undefined
      if (activeAcp) activeAcps.push(activeAcp)
      runtime.warmAcpCleanup?.()
      runtime.warmAcpCleanup = undefined
      const warm = runtime.warmAcp
      runtime.warmAcp = undefined
      if (warm) {
        warm.approvedCache.clear()
        this.acpPool.forget(warm.runner)
        warmRunners.push(warm.runner)
      }
    }

    const raceDeadline = (work: Promise<unknown>, ms: number): Promise<boolean> =>
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), ms)
        const done = (): void => {
          clearTimeout(timer)
          resolve(true)
        }
        work.then(done, done)
      })

    // Mark interrupted and persist state BEFORE killing trees so terminal status is never lost.
    await raceDeadline(
      Promise.all(unfinished.map((task) => this.e.finalizeInterrupted(task, this.rF(task.id)).catch(() => {})))
        .then(() => this.store.flushAll())
        .catch(() => {}),
      Math.max(0, shutdownDeadline - Date.now()),
    )

    const acpCloses: Array<Promise<unknown>> = []
    for (const acp of activeAcps) {
      if (acp.sessionId) acpCloses.push(acp.runner.cancel(acp.sessionId).catch(() => {}))
      acpCloses.push(acp.runner.close().catch(() => {}))
    }
    for (const runner of warmRunners) {
      acpCloses.push(
        Promise.resolve()
          .then(() => runner.killTree?.(800) ?? runner.close())
          .catch(() => {}),
      )
    }

    // Tree kill uses TTL-cached single-flight listWindowsProcesses internally (no 8x CIM sweeps).
    const remaining = shutdownDeadline - Date.now()
    const treeGraceMs = remaining > 0 ? Math.min(800, remaining) : 0
    const cleaned = await raceDeadline(
      Promise.all([
        ...pending.map((child) => killProcessTree(child, treeGraceMs).catch(() => {})),
        ...acpCloses,
        this.acpPool.closeAll(800).catch(() => {}),
      ]),
      Math.max(0, shutdownDeadline - Date.now()),
    )
    if (!cleaned) {
      for (const task of unfinished) {
        this.store.appendEvent(task.id, ev("status", "system", "关闭超时，进程树清理未完全核实", { kind: "shutdown_unverified" }))
      }
    }
    await raceDeadline(this.store.flushAll().catch(() => {}), Math.max(0, shutdownDeadline - Date.now()))
    await raceDeadline(this.childLedger.flush().catch(() => {}), Math.max(0, shutdownDeadline - Date.now()))
  }
}
