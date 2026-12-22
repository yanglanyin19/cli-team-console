/**
 * Task execution pipeline extracted from tasks.ts (0.22.0) to keep the
 * TaskManager facade under its 800-line budget. Public API stays on
 * TaskManager; this module owns the run pipeline, terminal finalizers and
 * per-task cleanup (worktree/orphan/resource).
 */
import { unlink } from "node:fs/promises"
import path from "node:path"
import type { ParamDegradation } from "../shared/capabilities.js"
import type { ProviderConfig, TeamTask } from "../shared/types.js"
import { UsageAccumulator } from "../shared/usage.js"
import { featureEnabled } from "./features.js"
import type { HealthService } from "./health.js"
import { recordDispatchStages } from "./metrics.js"
import { killProcessTree, resolveSpawnSpec, sweepOrphans } from "./process.js"
import type { Store } from "./store.js"
import {
  buildContextBlock,
  buildMemberBlocks,
  CwdLockQueue,
  environmentBlock,
  hasConcurrentSameProvider,
  isTerminal,
  MAX_PROMPT_BYTES,
  TaskCancelledError,
  type TaskRuntime,
} from "./task-scheduler.js"
import {
  adapterFor,
  buildAntigravitySession,
  buildOpenCodeContextEnv,
  prepareSkillPlan,
  resolveSelectedSkills,
  runHeadlessProcess,
  tryRunAntigravityAcp,
  tryRunDoubaoAcp,
} from "./task-deps.js"
import { prepareExecutionWorktree } from "./task-worktree.js"
import { formatError, nowIso, truncateBytes } from "./util.js"
import { isGitRepository } from "./worktree.js"
import { OpenCodeDaemonPool } from "./opencode-daemon.js"
import { WorktreeWarmPool } from "./worktree-pool.js"

/**
 * Module-level pooled `opencode serve` daemon manager (Phase 2B). Only consulted
 * when the `opencodeDaemonPool` switch is on and the provider is a non-standalone
 * OpenCode; acquisition failure deterministically falls back to normal headless.
 * The pool registers its own process-exit safety kill; shutting it down here is
 * an extra graceful-cleanup guard.
 */
const openCodeDaemonPool = new OpenCodeDaemonPool()
process.once("exit", () => {
  void openCodeDaemonPool.shutdown().catch(() => undefined)
})

/**
 * Module-level warm worktree pool. Claimed slots live under the store's
 * `worktrees/.warm` so they stay inside the store's validated worktree root.
 * Warming is opt-in (`pool.warm()`); until a repo is warmed `claim()` returns
 * null and execution falls back to the normal on-demand worktree path.
 */
let sharedWorktreeWarmPool: WorktreeWarmPool | null = null
function worktreeWarmPoolFor(store: Store): WorktreeWarmPool {
  if (!sharedWorktreeWarmPool) {
    sharedWorktreeWarmPool = new WorktreeWarmPool({ baseDir: path.join(store.paths.worktrees, ".warm") })
    process.once("exit", () => {
      void sharedWorktreeWarmPool?.shutdown().catch(() => undefined)
    })
  }
  return sharedWorktreeWarmPool
}


export interface TaskExecutionHost {
  store: Store
  health: HealthService
  runtimes: Map<string, TaskRuntime>
  active: Set<string>
  cwdLockQueue: CwdLockQueue
  isShuttingDown: () => boolean
  runtimeFor: (taskId: string) => TaskRuntime
  consumeContext: (taskId: string) => string
}

/** V10: sweep late orphans for a provider that opted into orphanSweep. */
export async function sweepProviderOrphanPids(
  provider: ProviderConfig | undefined,
  parentPids: number[],
  since: number,
  windowMs = 1200,
): Promise<void> {
  if (!provider) return
  if (provider.orphanSweep !== true && provider.custom?.orphanSweep !== true) return
  const pids = parentPids.filter((pid) => Number.isInteger(pid) && pid > 0)
  if (!pids.length) return
  const images = provider.orphanImages ?? provider.custom?.orphanImages
  await sweepOrphans({
    parentPids: pids,
    imageNames: images,
    since,
    windowMs,
    intervalMs: 300,
    onLog: (message) => process.stderr.write(`cli-team-console: ${message}\n`),
  }).catch(() => undefined)
}

export class TaskExecutor {
  constructor(private readonly host: TaskExecutionHost) {}

  throwIfCancelled(runtime: TaskRuntime): void {
    if (runtime.cancelRequested) throw new TaskCancelledError(runtime.cancelReason ?? "任务已取消")
  }

  throwIfStopping(runtime: TaskRuntime): void {
    if (this.host.isShuttingDown() || runtime.interruptReason) {
      throw new TaskCancelledError(runtime.interruptReason ?? "MCP Server 正在停止")
    }
  }

  async finalizeCancelled(
    task: TeamTask,
    runtime: TaskRuntime,
    reason: string | undefined,
    exitCode?: number | null,
  ): Promise<void> {
    if (isTerminal(task.status) && task.status !== "running") return
    this.host.store.appendEvent(task.id, { type: "status", role: "system", text: `任务已取消：${reason ?? runtime.cancelReason ?? ""}` })
    await this.host.store.updateTask(
      task.id,
      (current) => {
        current.status = "cancelled"
        current.finishedAt = nowIso()
        current.error = reason ?? runtime.cancelReason ?? "任务已取消"
        current.exitCode = exitCode ?? current.exitCode
        current.progress = { phase: "done", label: "已取消" }
        current.watchdogPrompt = undefined; current.pendingApprovals = undefined
        if (task.usage) current.usage = task.usage
      },
      true,
    )
    this.host.store.recomputeRunStatus(task.runId)
    await this.host.store.flushTask(task.id)
  }

  async finalizeInterrupted(task: TeamTask, runtime: TaskRuntime): Promise<void> {
    if (isTerminal(task.status)) return
    const reason = runtime.interruptReason ?? "MCP Server 已停止，任务中断（不会自动恢复）"
    this.host.store.appendEvent(task.id, { type: "error", role: "system", text: reason, data: { serverStopped: true } })
    await this.host.store.updateTask(
      task.id,
      (current) => {
        current.status = "interrupted"
        current.finishedAt = nowIso()
        current.error = reason
        current.progress = { phase: "done", label: "已中断" }
        current.watchdogPrompt = undefined; current.pendingApprovals = undefined
        if (task.usage) current.usage = task.usage
      },
      true,
    )
    this.host.store.recomputeRunStatus(task.runId)
    await this.host.store.flushTask(task.id)
  }

  async failTask(task: TeamTask, message: string): Promise<void> {
    if (isTerminal(task.status)) return
    this.host.store.appendEvent(task.id, { type: "error", role: "system", text: truncateBytes(message, 8000) })
    await this.host.store.updateTask(
      task.id,
      (current) => {
        current.status = "failed"
        current.finishedAt = nowIso()
        current.error = truncateBytes(message, 8000)
        current.progress = { phase: "done", label: "失败" }
        current.watchdogPrompt = undefined; current.pendingApprovals = undefined
        if (task.usage) current.usage = task.usage
      },
      true,
    )
    this.host.store.recomputeRunStatus(task.runId)
    await this.host.store.flushTask(task.id)
  }

  async execute(taskId: string): Promise<void> {
    const dispatchStartedAt = performance.now()
    const { store, health } = this.host
    const task = store.getTask(taskId)
    if (!task) return
    if (task.status !== "queued") return
    const runtime = this.host.runtimeFor(taskId)
    const usageAccumulator = new UsageAccumulator({ providerId: task.providerId })
    let releaseLock: (() => void) | undefined
    let agySettingsPath: string | undefined
    let agyUnrestricted = false
    let providerForSweep: ProviderConfig | undefined
    /** OpenCode daemon pool lease (Phase 2B); released in the finally block. */
    let opencodeServerUrl: string | undefined
    let daemonLeaseCwd: string | undefined
    let childStartedAt = Date.now()
    let validateStartedAt = performance.now()
    let validateMs = 0
    let modelCheckMs = 0
    let skillsMs = 0
    let worktreeMs = 0
    let spawnMs = 0
    let spawnStageStartedAt = 0
    let spawnObservedAtPerf = 0
    let spawnObservedEpochMs = 0
    let invocationEventSeq = task.events.at(-1)?.seq ?? 0
    runtime.pendingApprovals = []
    const recordStages = (): void => {
      const firstParsed = task.events.find((event) => event.seq > invocationEventSeq && event.type !== "status")
      const firstParsedAt = firstParsed ? Date.parse(firstParsed.at) : NaN
      const firstParsedEventMs = spawnObservedEpochMs && Number.isFinite(firstParsedAt)
        ? Math.max(0, firstParsedAt - spawnObservedEpochMs)
        : 0
      const createdAtMs = Date.parse(task.createdAt)
      const createdAtToSpawnMs = spawnObservedEpochMs && Number.isFinite(createdAtMs)
        ? Math.max(0, spawnObservedEpochMs - createdAtMs)
        : 0
      recordDispatchStages(store.paths, {
        taskId,
        providerId: task.providerId,
        validateMs,
        modelCheckMs,
        skillsMs,
        worktreeMs,
        spawnMs: spawnObservedAtPerf && spawnStageStartedAt ? spawnObservedAtPerf - spawnStageStartedAt : 0,
        firstParsedEventMs,
        createdAtToSpawnMs,
        totalMs: performance.now() - dispatchStartedAt,
      })
    }
    try {
      if (runtime.cancelRequested) throw new TaskCancelledError(runtime.cancelReason ?? "任务已取消")
      this.throwIfStopping(runtime)
      validateStartedAt = performance.now()
      await store.updateTask(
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
      store.appendEvent(taskId, { type: "status", role: "system", text: "任务开始执行" })
      store.recomputeRunStatus(task.runId)

      const provider = store.config.providers[task.providerId]
      if (!provider) throw new Error(`provider 不存在: ${task.providerId}`)
      if (!provider.enabled) throw new Error(`provider 已禁用: ${task.providerId}`)
      providerForSweep = provider
      const effectiveModel = task.model || provider.model
      // 无数据依赖的 spawn 前准备并行启动：适配器解析、Git 仓库探测、技能解析、
      // OpenCode 上下文 env 计算互不依赖，统一进入并发，减少串行等待。
      const adapterPromise = adapterFor(provider)
      const needsWorktree = task.mode === "edit" && !task.worktreePath && !!runtime.worktreeRequested
      const gitRepoPromise = needsWorktree ? isGitRepository(task.cwd) : Promise.resolve(false)
      const skillsStartedAt = performance.now()
      let skillsResolveMs = 0
      const skillsPromise: Promise<import("./skills.js").SelectedSkill[]> = (
        runtime.skills
          ? Promise.resolve(runtime.skills)
          : task.skillIds.length
            ? resolveSelectedSkills(
                { skillIds: task.skillIds },
                store.config,
                runtime.allowedRoots.length ? runtime.allowedRoots : [task.cwd],
              )
            : Promise.resolve([])
      ).then((selected) => {
        skillsResolveMs = performance.now() - skillsStartedAt
        return selected
      })
      skillsPromise.catch(() => undefined)
      const opencodeInjectedEnvPromise = buildOpenCodeContextEnv({
        providerId: provider.id,
        standalone: provider.opencodeStandalone === true,
        enabled: featureEnabled("opencodeContextInjection"),
        modelSnapshot: task.modelSnapshot,
        existing: process.env.OPENCODE_CONFIG_CONTENT,
      })
      opencodeInjectedEnvPromise.catch(() => undefined)

      const adapter = await adapterPromise
      validateMs = performance.now() - validateStartedAt

      const worktreeStartedAt = performance.now()
      let wt: { effectiveCwd: string; worktreePath?: string }
      const gitIsRepo = needsWorktree ? await gitRepoPromise : false
      const warmClaim = needsWorktree && gitIsRepo
        ? await worktreeWarmPoolFor(store).claim(task.cwd, `cli-team/${task.id}`).catch(() => null)
        : null
      if (warmClaim) {
        // 预热槽命中：直接复用，跳过 `git worktree add` 冷启动。
        runtime.effectiveCwd = warmClaim.worktreePath
        await store.updateTask(
          taskId,
          (current) => {
            current.worktreePath = warmClaim.worktreePath
            current.branch = warmClaim.branch
          },
          true,
        )
        store.appendEvent(taskId, {
          type: "status",
          role: "system",
          text: `已复用预热 worktree：${warmClaim.worktreePath}（分支 ${warmClaim.branch}，不会自动提交或合并）`,
          data: { worktreePath: warmClaim.worktreePath, branch: warmClaim.branch, warmPool: true },
        })
        wt = { effectiveCwd: warmClaim.worktreePath, worktreePath: warmClaim.worktreePath }
      } else {
        wt = await prepareExecutionWorktree({
          store,
          task,
          runtime,
          provider,
          gitRepoPromise: Promise.resolve(gitIsRepo),
          throwIfCancelled: () => this.throwIfCancelled(runtime),
          throwIfStopping: () => this.throwIfStopping(runtime),
        })
      }
      const effectiveCwd = wt.effectiveCwd
      const worktreePath = wt.worktreePath
      runtime.effectiveCwd = effectiveCwd
      worktreeMs = performance.now() - worktreeStartedAt

      if (task.mode === "edit" && !worktreePath) {
        releaseLock = await this.host.cwdLockQueue.acquire(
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
      const planStartedAt = performance.now()
      const plan = await prepareSkillPlan({
        taskId: task.id,
        providerId: task.providerId,
        skills,
        projectRoot: task.mode === "edit" ? worktreePath : undefined,
        dataDir: store.paths.data,
      })
      skillsMs = skillsResolveMs + (performance.now() - planStartedAt)
      this.throwIfCancelled(runtime)
      this.throwIfStopping(runtime)
      // 合并落盘：技能注入与模型快照一次 updateTask 写入（原两次串行）。
      await store.updateTask(taskId, (current) => {
        current.injectedSkills = plan.injectedIds
        if (!task.model && effectiveModel) current.model = effectiveModel
      })
      this.throwIfCancelled(runtime)
      this.throwIfStopping(runtime)
      if (plan.records.length) {
        store.appendEvent(taskId, {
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
        const concurrent = hasConcurrentSameProvider(store, this.host.active, task)
        const sessionId = typeof task.providerSessionId === "string" ? task.providerSessionId.trim() : ""
        // V20: bare -c/--continue fallback without a valid provider session id
        // could resume an unrelated session in the same cwd; use context instead.
        if (!concurrent && adapter.supportsResume && sessionId) {
          resumeSessionId = sessionId
          resumeMode = "native"
        } else {
          resumeMode = "context"
          contextBlock = buildContextBlock(task)
          if (concurrent) {
            store.appendEvent(taskId, {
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
      const memberBlocks = buildMemberBlocks(store, task)
      const prompt = truncateBytes(
        [contextBlock, this.host.consumeContext(task.id), ...memberBlocks, userPrompt, env, plan.promptAppendix].filter(Boolean).join("\n\n"),
        MAX_PROMPT_BYTES + 64 * 1024,
      )

      // effectiveModel 已在进入准备阶段时计算；model 已随 injectedSkills 合并落盘，
      // 此处不再产生额外串行写盘。
      modelCheckMs = 0
      if (task.providerId === "antigravity" && featureEnabled("antigravityAcpTransport")) {
        const acpOutcome = await tryRunAntigravityAcp({
          store,
          shuttingDown: () => this.host.isShuttingDown(),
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
          store,
          shuttingDown: () => this.host.isShuttingDown(),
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
            store,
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
        store.appendEvent(
          taskId,
          agyUnrestricted ? { ...event, data: { ...event.data, unrestricted: true } } : event,
        )
      }
      // 只有注入真正能落地（standalone + 开关开 + 上下文来源为 user + 能安全合并用户 env）
      // 才不记降级；否则保留 degradedParams，避免“选了上下文但没注入”却显示成已覆盖。
      // env 已在准备阶段并行计算，此处直接取用。
      const opencodeInjectedEnv = await opencodeInjectedEnvPromise
      const opencodeContextInjected = Object.keys(opencodeInjectedEnv).length > 0
      // OpenCode 守护进程池：命中则用 `--server <url>`，失败确定性回退普通 headless。
      if (provider.id === "opencode" && featureEnabled("opencodeDaemonPool") && provider.opencodeStandalone !== true) {
        try {
          const lease = await openCodeDaemonPool.acquire(effectiveCwd)
          if (lease && lease.url) {
            opencodeServerUrl = lease.url
            daemonLeaseCwd = effectiveCwd
          } else if (lease?.fallbackReason) {
            store.appendEvent(taskId, {
              type: "status",
              role: "system",
              text: `OpenCode 守护进程不可用，回退普通 headless：${lease.fallbackReason}`,
              data: { kind: "opencode_daemon_fallback", reason: lease.fallbackReason },
            })
          }
        } catch (error) {
          store.appendEvent(taskId, {
            type: "status",
            role: "system",
            text: `OpenCode 守护进程获取失败，回退普通 headless：${formatError(error)}`,
            data: { kind: "opencode_daemon_fallback" },
          })
        }
      }
      const invocation = adapter.build({
        provider,
        prompt,
        mode: task.mode,
        model: effectiveModel,
        reasoningEffort: task.reasoningEffort || provider.reasoningEffort,
        contextWindow: task.contextWindow || provider.contextWindow,
        opencodeContextInjected,
        ...(opencodeServerUrl ? { opencodeServerUrl } : {}),
        providerVersion: store.health[provider.id]?.version,
        resumeSessionId,
        preferContinue,
        addDirs: plan.addDirs,
        pluginDirs: plan.pluginDirs,
        antigravity: agy,
      })
      if (resumeMode !== "native" && followUp && !contextBlock) {
        resumeMode = invocation.resumeMode
      }
      // 合并落盘：resumeMode + degradedParams + progress 一次 updateTask 写入。
      await store.updateTask(taskId, (current) => {
        current.resumeMode = resumeMode
        if (invocation.degradedParams?.length) {
          current.degradedParams = invocation.degradedParams
        }
        current.progress = { phase: "working", label: "执行中" }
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

      spawnStageStartedAt = performance.now()
      const spec = await resolveSpawnSpec(invocation.command, invocation.args, effectiveCwd, opencodeInjectedEnv)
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
      childStartedAt = Date.now()
      invocationEventSeq = task.events.at(-1)?.seq ?? 0
      let invocationDone = false
      const observeSpawn = (): void => {
        if (runtime.child) {
          if (!spawnObservedAtPerf) spawnObservedAtPerf = performance.now()
          if (!spawnObservedEpochMs) spawnObservedEpochMs = Date.now()
          return
        }
        if (invocationDone) return
        const immediate = setImmediate(observeSpawn)
        immediate.unref()
      }
      const outcomePromise = runHeadlessProcess({
        store,
        health,
        task,
        runtime,
        adapter,
        spec,
        cwd: effectiveCwd,
        stdin: invocation.stdin,
        keepStdinOpen,
        unrestricted: agyUnrestricted,
        allowArgRetry: hadOptionalParams,
        opencodeContextEnv: opencodeInjectedEnv,
        usageAccumulator,
        finalizeInterrupted: (t, r) => this.finalizeInterrupted(t, r),
        finalizeCancelled: (t, r, reason, code) => this.finalizeCancelled(t, r, reason, code),
      })
      observeSpawn()
      const firstOutcome = await outcomePromise.finally(() => {
        invocationDone = true
      })
      if (firstOutcome.deferredRetry) {
        const strippedDegradations: ParamDegradation[] = []
        const requestedEffort = (task.reasoningEffort || provider.reasoningEffort)?.trim()
        const requestedContext = (task.contextWindow || provider.contextWindow)?.trim()
        if (requestedEffort) {
          strippedDegradations.push({
            field: "reasoningEffort",
            from: requestedEffort,
            to: "",
            reason: `CLI 启动拒绝参数，单次降级重试时已剥离思考强度 ${requestedEffort}`,
          })
        }
        if (requestedContext) {
          strippedDegradations.push({
            field: "contextWindow",
            from: requestedContext,
            to: "",
            reason: `CLI 启动拒绝参数，单次降级重试时已剥离上下文窗口 ${requestedContext}`,
          })
        }
        if (strippedDegradations.length) {
          await store.updateTask(taskId, (current) => {
            const existing = current.degradedParams ?? []
            const merged = existing.filter((item) => !strippedDegradations.some((next) => next.field === item.field))
            current.degradedParams = [...merged, ...strippedDegradations]
          })
        }
        // 首轮被拒原因单独留痕（不带终态结论），保证用户仍能追到 CLI 原始报错。
        appendStartupEvent({
          type: "status",
          role: "system",
          text: `CLI 启动拒绝可选参数，准备单次降级重试：${firstOutcome.rejectionText ?? firstOutcome.failureText}`,
          data: { kind: "startup_arg_rejected", reason: firstOutcome.rejectionText ?? firstOutcome.failureText },
        })
        appendStartupEvent({
          type: "status",
          role: "system",
          text: "检测到无副作用启动参数被 CLI 拒绝，已剥离思考强度与上下文参数单次重试（未更换模型）",
          data: {
            kind: "startup_arg_retry",
            reason: firstOutcome.rejectionText ?? firstOutcome.failureText,
            ...(strippedDegradations.length ? { degraded: strippedDegradations } : {}),
          },
        })
        const retryInvocation = adapter.build({
          provider,
          prompt,
          mode: task.mode,
          model: effectiveModel,
          reasoningEffort: task.reasoningEffort || provider.reasoningEffort,
          contextWindow: task.contextWindow || provider.contextWindow,
          opencodeContextInjected,
          ...(opencodeServerUrl ? { opencodeServerUrl } : {}),
          providerVersion: store.health[provider.id]?.version,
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
          store,
          health,
          task,
          runtime,
          adapter,
          spec: retrySpec,
          cwd: effectiveCwd,
          stdin: retryInvocation.stdin,
          keepStdinOpen,
          unrestricted: agyUnrestricted,
          allowArgRetry: false,
          opencodeContextEnv: opencodeInjectedEnv,
          usageAccumulator,
          finalizeInterrupted: (t, r) => this.finalizeInterrupted(t, r),
          finalizeCancelled: (t, r, reason, code) => this.finalizeCancelled(t, r, reason, code),
        })
      }
    } catch (error) {
      if (runtime.interruptReason || this.host.isShuttingDown()) {
        if (task.usage) task.usage = usageAccumulator.finalize("interrupted")
        await this.finalizeInterrupted(task, runtime)
      } else if (error instanceof TaskCancelledError || runtime.cancelRequested) {
        if (task.usage) task.usage = usageAccumulator.finalize("cancelled")
        await this.finalizeCancelled(task, runtime, error instanceof TaskCancelledError ? error.message : runtime.cancelReason)
      } else {
        if (task.usage) task.usage = usageAccumulator.finalize("failed")
        await this.failTask(task, formatError(error))
      }
    } finally {
      const finishedChild = runtime.child
      runtime.child = undefined
      if (releaseLock) releaseLock()
      // 释放 OpenCode 守护进程租约（无租约时为空操作）。
      if (daemonLeaseCwd) openCodeDaemonPool.release(daemonLeaseCwd)
      if (agyUnrestricted) {
        store.appendEvent(taskId, {
          type: "status",
          role: "system",
          text: "Antigravity 高权限免审会话结束",
          data: { kind: "unrestricted_finished", unrestricted: true },
        })
      }
      if (agySettingsPath) await unlink(agySettingsPath).catch(() => undefined)
      // V14: a cancel raced with normal completion must not leave a sticky flag
      // that instantly cancels the next follow-up/retry attempt.
      const settled = store.getTask(taskId)
      if (settled && (settled.status === "succeeded" || settled.status === "failed")) {
        runtime.cancelRequested = false
        runtime.cancelReason = undefined
      }
      if (finishedChild?.pid) {
        await sweepProviderOrphanPids(providerForSweep, [finishedChild.pid], childStartedAt)
      }
      recordStages()
    }
  }
}
