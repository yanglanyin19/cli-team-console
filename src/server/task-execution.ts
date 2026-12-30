/**
 * Task execution pipeline extracted from tasks.ts (0.22.0) to keep the
 * TaskManager facade under its 800-line budget. Public API stays on
 * TaskManager; this module owns the run pipeline, terminal finalizers and
 * per-task cleanup (orphan/resource).
 */
import { unlink } from "node:fs/promises"
import type { ParamDegradation } from "../shared/capabilities.js"
import type { ProviderConfig, TeamTask, ThreadTurnRecord } from "../shared/types.js"
import {
  buildThreadContextBlock,
  CHECKPOINT_PROMPT_PREFIX,
  resolveContextBudgetTier,
} from "../shared/team-context.js"
import { UsageAccumulator } from "../shared/usage.js"
import { featureEnabled } from "./features.js"
import type { HealthService } from "./health.js"
import { recordDispatchStages } from "./metrics.js"
import { killProcessTree, resolveSpawnSpec, sweepOrphans } from "./process.js"
import type { Store } from "./store.js"
import {
  buildContextBlock,
  buildMemberBlocks,
  buildUpstreamContextBlocks,
  environmentBlock,
  hasConcurrentSameSession,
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
  tryRunOpenCodeAcp,
} from "./task-deps.js"
import type { WorkspaceEditQueue } from "./runtime/workspace-guard.js"
import { childLedgerEnabled, sharedChildLedger, type ChildLedger } from "./runtime/child-ledger.js"
import { processStartTime } from "./process-identity.js"
import {
  failTask as failTaskTerminal,
  finalizeCancelled as finalizeCancelledTask,
  finalizeInterrupted as finalizeInterruptedTask,
} from "./runtime/task-finalizer.js"
import { ev, formatError, nowIso, truncateBytes } from "./util.js"

const sev = (text: string, data?: Record<string, unknown>): { type: "status"; role: "system"; text: string; data?: Record<string, unknown> } =>
  data === undefined ? ev("status", "system", text) : ev("status", "system", text, data)

export interface TaskExecutionHost {
  store: Store
  health: HealthService
  runtimes: Map<string, TaskRuntime>
  active: Set<string>
  editQueue: WorkspaceEditQueue
  isShuttingDown: () => boolean
  runtimeFor: (taskId: string) => TaskRuntime
  consumeContext: (taskId: string) => string
  childLedger?: ChildLedger
}

/** Concise non-intrusive MCP guard for Antigravity headless read mode (M4). */
export const AGY_HEADLESS_MCP_GUARD =
  "\n\n[安全约束] 当前为只读任务：除非已在 extraAllowMcp 中显式放行，否则请勿调用任何未批准的外部/全局 MCP 工具（mcp_* / global MCP）。"

/** V10: sweep late orphans for a provider that opted into orphanSweep (root descendants only; global byName stays off). */
export async function sweepProviderOrphanPids(
  provider: ProviderConfig | undefined,
  rootPids: number[],
  since: number,
  windowMs = 1200,
  excludePids: number[] = [],
): Promise<void> {
  if (!provider) return
  if (provider.orphanSweep !== true && provider.custom?.orphanSweep !== true) return
  const roots = rootPids.filter((pid) => Number.isInteger(pid) && pid > 0)
  if (!roots.length) return
  const images = provider.orphanImages ?? provider.custom?.orphanImages
  await sweepOrphans({
    rootPids: roots,
    excludePids: excludePids.filter((pid) => Number.isInteger(pid) && pid > 0),
    imageNames: images,
    since,
    windowMs,
    intervalMs: 300,
    onLog: (message) => process.stderr.write(`cli-team-console: ${message}\n`),
  }).catch(() => {})
}

export class TaskExecutor {
  constructor(private readonly host: TaskExecutionHost) {}

  tIC(runtime: TaskRuntime): void {
    if (runtime.cancelRequested) throw new TaskCancelledError(runtime.cancelReason ?? "任务已取消")
  }

  tIS(runtime: TaskRuntime): void {
    if (this.host.isShuttingDown() || runtime.interruptReason) {
      throw new TaskCancelledError(runtime.interruptReason ?? "MCP Server 正在停止")
    }
  }

  ck(runtime: TaskRuntime): void {
    this.tIC(runtime)
    this.tIS(runtime)
  }

  async finalizeCancelled(
    task: TeamTask,
    runtime: TaskRuntime,
    reason: string | undefined,
    exitCode?: number | null,
  ): Promise<void> {
    return finalizeCancelledTask(this.host.store, task, runtime, reason, exitCode)
  }

  async finalizeInterrupted(task: TeamTask, runtime: TaskRuntime): Promise<void> {
    return finalizeInterruptedTask(this.host.store, task, runtime)
  }

  async failTask(task: TeamTask, message: string): Promise<void> {
    return failTaskTerminal(this.host.store, task, message)
  }

  async execute(taskId: string): Promise<void> {
    const dispatchStartedAt = performance.now()
    const { store, health } = this.host
    const task = store.getTask(taskId)
    if (!task) return
    if (task.status !== "queued") return
    const runtime = this.host.runtimeFor(taskId)
    const threadId = task.threadId ?? task.id
    const usageAccumulator = new UsageAccumulator({ providerId: task.providerId })
    let releaseLock: (() => void) | undefined
    let agySettingsPath: string | undefined
    let agyUnrestricted = false
    let providerForSweep: ProviderConfig | undefined
    let childStartedAt = Date.now()
    let validateStartedAt = performance.now()
    let validateMs = 0
    let modelCheckMs = 0
    let skillsMs = 0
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
        spawnMs: spawnObservedAtPerf && spawnStageStartedAt ? spawnObservedAtPerf - spawnStageStartedAt : 0,
        firstParsedEventMs,
        createdAtToSpawnMs,
        totalMs: performance.now() - dispatchStartedAt,
      })
    }
    try {
      if (runtime.cancelRequested) throw new TaskCancelledError(runtime.cancelReason ?? "任务已取消")
      this.tIS(runtime)
      validateStartedAt = performance.now()
      await store.updateTask(
        taskId,
        (current) => {
          current.status = "running"
          current.startedAt = nowIso()
          current.threadId = current.threadId ?? threadId
          current.progress = { phase: "starting", label: "准备中" }
        },
        true,
      )
      this.ck(runtime)
      store.appendEvent(taskId, sev("任务开始执行"))
      store.recomputeRunStatus(task.runId)

      const provider = store.config.providers[task.providerId]
      if (!provider) throw new Error(`provider 不存在: ${task.providerId}`)
      if (!provider.enabled) throw new Error(`provider 已禁用: ${task.providerId}`)
      providerForSweep = provider
      const effectiveModel = task.model || provider.model
      // 无数据依赖的 spawn 前准备并行启动：适配器解析、技能解析、OpenCode 上下文 env
      // 计算互不依赖，统一进入并发，减少串行等待。
      const adapterPromise = adapterFor(provider)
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
      skillsPromise.catch(() => {})
      const opencodeInjectedEnvPromise = buildOpenCodeContextEnv({
        providerId: provider.id,
        standalone: provider.opencodeStandalone === true,
        enabled: true,
        modelSnapshot: task.modelSnapshot,
        existing: process.env.OPENCODE_CONFIG_CONTENT,
        providerVersion: store.health[provider.id]?.version,
      })
      opencodeInjectedEnvPromise.catch(() => {})

      const adapter = await adapterPromise
      validateMs = performance.now() - validateStartedAt
      const finI = (t: TeamTask, r: TaskRuntime): Promise<void> => this.finalizeInterrupted(t, r)
      const finC = (t: TeamTask, r: TaskRuntime, reason: string | undefined, code?: number | null): Promise<void> => this.finalizeCancelled(t, r, reason, code)
      const failT = (t: TeamTask, msg: string): Promise<void> => this.failTask(t, msg)

      const effectiveCwd = task.cwd
      // 所有 edit 任务统一经分层写锁队列保护：同目录与父子目录强制串行，
      // 互不相交目录允许真并行；read 任务不进队列。
      if (task.mode === "edit") {
        releaseLock = await this.host.editQueue.acquire(effectiveCwd)
        this.ck(runtime)
      }

      let skills = runtime.skills
      if (!skills) {
        skills = await skillsPromise
        runtime.skills = skills
      }
      this.ck(runtime)
      const planStartedAt = performance.now()
      const plan = await prepareSkillPlan({
        taskId: task.id,
        providerId: task.providerId,
        skills,
        dataDir: store.paths.data,
      })
      skillsMs = skillsResolveMs + (performance.now() - planStartedAt)
      this.ck(runtime)
      // 合并落盘：技能注入与模型快照一次 updateTask 写入（原两次串行）。
      await store.updateTask(taskId, (current) => {
        current.injectedSkills = plan.injectedIds
        if (!task.model && effectiveModel) current.model = effectiveModel
      })
      this.ck(runtime)
      if (plan.records.length) {
        store.appendEvent(taskId, sev(`技能注入：${plan.records.map((record) => `${record.id}(${record.mode})`).join(", ")}`, { records: plan.records }))
      }

      const followUpPrompt = runtime.followUpPrompt
      const followUp = !!followUpPrompt
      const isCheckpointTurn = followUpPrompt?.trimStart().startsWith(CHECKPOINT_PROMPT_PREFIX) ?? false
      const userPrompt = followUpPrompt ?? task.prompt
      let resumeSessionId: string | undefined
      let preferContinue = false
      let resumeMode: TeamTask["resumeMode"] = task.resumeMode
      let contextBlock = ""
      if (followUp) {
        const sessionId = typeof task.providerSessionId === "string" ? task.providerSessionId.trim() : ""
        // F1: 精确 sessionId 彼此隔离，仅在“双方非空且共享同一 providerSessionId”时降级为上下文续接。
        const concurrentSameSid = hasConcurrentSameSession(store, this.host.active, task, sessionId)
        // V20: bare -c/--continue fallback without a valid provider session id
        // could resume an unrelated session in the same cwd; use context instead.
        if (!concurrentSameSid && adapter.supportsResume && sessionId) {
          resumeSessionId = sessionId
          resumeMode = "native"
        } else {
          resumeMode = "context"
          contextBlock = buildContextBlock(task)
          if (concurrentSameSid) {
            store.appendEvent(taskId, sev("存在另一活跃任务共享同一原生会话 ID，已改为上下文续接以防会话竞争", { kind: "continue_disabled_concurrent", providerId: task.providerId, sessionId }))
          }
        }
      }

      // Thread/Turn 轻量桥梁：把近 16 轮历史脱敏、转义并封装为 <team-readonly-context> 注入。
      // resumeMode === "context" 与 provider_switch（takeover 重置 providerSessionId）天然落入此上下文续接路径。
      let threadHistory: ThreadTurnRecord[] = []
      try {
        threadHistory = await store.readThreadTurns(threadId)
        if (!followUp && threadHistory.length === 0) {
          await store.appendThreadTurn({
            threadId, taskId, role: "user", providerId: task.providerId,
            model: effectiveModel || undefined, content: task.prompt, kind: "message",
          })
          threadHistory = await store.readThreadTurns(threadId)
        }
      } catch (threadError) {
        store.appendEvent(taskId, sev(`读取 thread 历史失败，本轮仅注入任务上下文：${formatError(threadError)}`, { kind: "thread_read_failed" }))
      }
      const lastTurn = threadHistory.at(-1)
      const priorThreadTurns = lastTurn && lastTurn.role === "user" && lastTurn.taskId === taskId && lastTurn.content === userPrompt
        ? threadHistory.slice(0, -1)
        : threadHistory
      const tier = resolveContextBudgetTier(task.contextWindow || provider.contextWindow, false)
      const threadContextBlock = priorThreadTurns.length
        ? buildThreadContextBlock(priorThreadTurns, { maxChars: tier.maxChars, maxTokens: tier.maxTokens, maxTurns: 16 })
        : ""
      store.checkContextCheckpoint(taskId, { threadText: priorThreadTurns.map((turn) => turn.content).join("\n") })

      const env = environmentBlock(task, effectiveCwd)
      const memberBlocks = buildMemberBlocks(store, task)
      const hasReadonlyContext = memberBlocks.some((block) => block.includes("<team-readonly-context"))
      const upstreamBlocks = hasReadonlyContext ? [] : buildUpstreamContextBlocks(store, task)
      const basePrompt = truncateBytes(
        [contextBlock, threadContextBlock, this.host.consumeContext(task.id), ...memberBlocks, ...upstreamBlocks, userPrompt, env, plan.promptAppendix].filter(Boolean).join("\n\n"),
        MAX_PROMPT_BYTES + 64 * 1024,
      )
      let headlessPrompt = basePrompt
      if (task.providerId === "antigravity" && task.mode === "read") {
        const guardBytes = Buffer.byteLength(AGY_HEADLESS_MCP_GUARD, "utf8")
        const maxBodyBytes = MAX_PROMPT_BYTES - guardBytes
        const body = Buffer.byteLength(basePrompt, "utf8") > maxBodyBytes
          ? truncateBytes(basePrompt, maxBodyBytes)
          : basePrompt
        if (body !== basePrompt) {
          store.appendEvent(taskId, sev(`Antigravity 只读提示词超出全局预算（${MAX_PROMPT_BYTES} 字节），已截断正文并保留 MCP 安全约束`, { kind: "prompt_truncated", maxBytes: MAX_PROMPT_BYTES }))
        }
        headlessPrompt = `${body}${AGY_HEADLESS_MCP_GUARD}`
      }

      // effectiveModel 已在进入准备阶段时计算；model 已随 injectedSkills 合并落盘，
      // 此处不再产生额外串行写盘。
      modelCheckMs = 0
      const requestedModel = (task.model || provider.model || "").trim() || undefined
      let acpFallbackReason: string | undefined
      const runAcp = task.providerId === "antigravity" && featureEnabled("antigravityAcpTransport")
        ? tryRunAntigravityAcp
        : task.providerId === "doubao" && featureEnabled("doubaoAcpTransport")
          ? tryRunDoubaoAcp
          : task.providerId === "opencode" && featureEnabled("opencodeAcpTransport")
            ? tryRunOpenCodeAcp
            : undefined
      if (runAcp) {
        const acpOutcome = await runAcp({
          store,
          shuttingDown: () => this.host.isShuttingDown(),
          failTask: failT,
          finalizeInterrupted: finI,
          finalizeCancelled: finC,
          task,
          runtime,
          provider,
          prompt: basePrompt,
          effectiveCwd,
          addDirs: [...plan.pluginDirs, ...plan.addDirs],
          resumeSessionId,
          ...(this.host.childLedger ? { childLedger: this.host.childLedger } : {}),
        })
        if (acpOutcome === "handled") return
        acpFallbackReason = "ACP 通道不可用，已显式回退 headless"
      }

      const agy = task.providerId === "antigravity"
        ? await buildAntigravitySession({
            store,
            task,
            provider,
            effectiveCwd,
            failTask: failT,
          })
        : undefined
      agySettingsPath = agy?.sessionSettingsPath
      agyUnrestricted = agy?.unrestricted === true
      this.ck(runtime)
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
      let cliModelArg = effectiveModel
      if (provider.id === "codebuddy" && effectiveModel && !effectiveModel.startsWith("custom-local:")) {
        try {
          const { discoverProviderModels, resolveCliModelArg } = await import("./models.js")
          const discovered = await discoverProviderModels(provider, { cacheFile: store.paths.modelsCache, cwd: effectiveCwd, cachedOnly: true })
          cliModelArg = resolveCliModelArg(provider, effectiveModel, discovered)
        } catch { /* keep effectiveModel */ }
      }
      const invocation = adapter.build({
        provider,
        prompt: headlessPrompt,
        mode: task.mode,
        model: cliModelArg,
        reasoningEffort: task.reasoningEffort || provider.reasoningEffort,
        contextWindow: task.contextWindow || provider.contextWindow,
        opencodeContextInjected,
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
      // 合并落盘：resumeMode + degradedParams + executionReceipt + progress 一次 updateTask 写入。
      await store.updateTask(taskId, (current) => {
        current.resumeMode = resumeMode
        if (invocation.degradedParams?.length) {
          current.degradedParams = invocation.degradedParams
        }
        current.executionReceipt = {
          requestedModel,
          effectiveModel: effectiveModel || undefined,
          transport: "headless",
          resumeMode,
          ...(resumeSessionId ? { expectedSessionId: resumeSessionId } : {}),
          ...(acpFallbackReason ? { fallbackReason: acpFallbackReason } : {}),
          ...(invocation.degradedParams?.length ? { degradedReasons: invocation.degradedParams.map((item) => item.reason) } : {}),
          updatedAt: nowIso(),
        }
        current.progress = { phase: "working", label: "执行中" }
      })
      this.ck(runtime)
      if (invocation.degradedParams?.length) {
        appendStartupEvent(sev(invocation.degradedParams.map((item) => item.reason).join("；"), { kind: "param_degraded", degraded: invocation.degradedParams }))
      }

      spawnStageStartedAt = performance.now()
      const spec = await resolveSpawnSpec(invocation.command, invocation.args)
      this.ck(runtime)
      appendStartupEvent(sev(`已启动 ${provider.name}`, {
          resumeMode,
          shim: !!spec.shim,
          model: effectiveModel || "(CLI 默认)",
          reasoningEffort: task.reasoningEffort || provider.reasoningEffort || undefined,
          contextWindow: task.contextWindow || provider.contextWindow || undefined,
        }))
      if (agy?.unrestricted) {
        appendStartupEvent(sev("Antigravity 高权限免审已启用", {
            kind: "unrestricted_enabled",
            confirmedAt: provider.permissionPolicy?.unrestrictedConfirmedAt,
            platform: process.platform,
            sandboxAvailable: agy.sandboxAvailable,
          }))
      }
      const hadOptionalParams = Boolean(
        (task.reasoningEffort || provider.reasoningEffort)?.trim() ||
          (task.contextWindow || provider.contextWindow)?.trim(),
      )
      const keepStdinOpen = provider.custom ? provider.custom.keepStdinOpen === true : false
      childStartedAt = Date.now()
      invocationEventSeq = task.events.at(-1)?.seq ?? 0
      let invocationDone = false
      const ledger = this.host.childLedger ?? sharedChildLedger
      const ledgerRegistered = new Set<number>()
      const registerChild = (proc: NonNullable<TaskRuntime["child"]>): void => {
        if (!proc.pid || ledgerRegistered.has(proc.pid) || !childLedgerEnabled()) return
        ledgerRegistered.add(proc.pid)
        ledger.register({
          pid: proc.pid,
          exePath: spec.file,
          startedAtIso: new Date(childStartedAt).toISOString(),
          ownerPid: process.pid,
          ownerStartToken: processStartTime(),
          providerId: task.providerId,
          taskId: task.id,
        })
        proc.once("exit", () => {
          ledger.unregister(proc.pid!)
          ledgerRegistered.delete(proc.pid!)
        })
      }
      const observeSpawn = (): void => {
        if (runtime.child) {
          registerChild(runtime.child)
          if (!spawnObservedAtPerf) spawnObservedAtPerf = performance.now()
          if (!spawnObservedEpochMs) spawnObservedEpochMs = Date.now()
          return
        }
        if (invocationDone) return
        const immediate = setImmediate(observeSpawn)
        immediate.unref()
      }
      const headlessBase = {
        store,
        health,
        task,
        runtime,
        adapter,
        cwd: effectiveCwd,
        keepStdinOpen,
        unrestricted: agyUnrestricted,
        usageAccumulator,
        ...(this.host.childLedger ? { childLedger: this.host.childLedger } : {}),
        finalizeInterrupted: finI,
        finalizeCancelled: finC,
      }
      const outcomePromise = runHeadlessProcess({
        ...headlessBase,
        spec,
        stdin: invocation.stdin,
        allowArgRetry: hadOptionalParams,
        allowAgyEmptyRetry: task.providerId === "antigravity" && !(agy as (typeof agy & { noServer?: boolean }) | undefined)?.noServer,
        expectedSessionId: resumeMode === "native" ? resumeSessionId : undefined,
        opencodeContextEnv: opencodeInjectedEnv,
      })
      observeSpawn()
      const firstOutcome = await outcomePromise.finally(() => {
        invocationDone = true
      })
      if (firstOutcome.deferredRetry) {
        if (firstOutcome.retryKind === "agy_empty_exit1") {
          // OD-11：仅附带 --no-server 单次重试，不剥离思考强度/上下文参数
          appendStartupEvent(sev("Antigravity 零副作用空 stderr exit 1，已附带 --no-server 单次重试", {
            kind: "startup_arg_retry",
            reason: firstOutcome.rejectionText ?? firstOutcome.failureText,
            retryKind: "agy_empty_exit1",
          }))
          const retryInvocation = adapter.build({
            provider,
            prompt: headlessPrompt,
            mode: task.mode,
            model: effectiveModel,
            reasoningEffort: task.reasoningEffort || provider.reasoningEffort,
            contextWindow: task.contextWindow || provider.contextWindow,
            opencodeContextInjected,
            providerVersion: store.health[provider.id]?.version,
            resumeSessionId,
            preferContinue,
            addDirs: plan.addDirs,
            pluginDirs: plan.pluginDirs,
            antigravity: { ...agy, noServer: true } as Parameters<typeof adapter.build>[0]["antigravity"],
          })
          const retrySpec = await resolveSpawnSpec(retryInvocation.command, retryInvocation.args)
          this.ck(runtime)
          await runHeadlessProcess({
            ...headlessBase,
            spec: retrySpec,
            stdin: retryInvocation.stdin,
            allowArgRetry: false,
            allowAgyEmptyRetry: false,
            expectedSessionId: resumeMode === "native" ? resumeSessionId : undefined,
            opencodeContextEnv: opencodeInjectedEnv,
          })
        } else if (firstOutcome.retryKind === "agy_transient_eof") {
          // AGY-FIX-2：上游 loadCodeAssist 瞬态 EOF 单次 1200ms 退避重试
          appendStartupEvent(sev("Antigravity 资格校验出现瞬态 EOF，已退避 1.2s 执行单次重试", {
            kind: "startup_arg_retry",
            reason: firstOutcome.rejectionText ?? firstOutcome.failureText,
            retryKind: "agy_transient_eof",
          }))
          await new Promise((resolve) => setTimeout(resolve, 1200))
          this.ck(runtime)
          await runHeadlessProcess({
            ...headlessBase,
            spec,
            stdin: invocation.stdin,
            allowArgRetry: false,
            allowAgyEmptyRetry: false,
            expectedSessionId: resumeMode === "native" ? resumeSessionId : undefined,
            opencodeContextEnv: opencodeInjectedEnv,
          })
        } else {
        const strippedDegradations: ParamDegradation[] = []
        const requestedEffort = (task.reasoningEffort || provider.reasoningEffort)?.trim()
        const requestedContext = (task.contextWindow || provider.contextWindow)?.trim()
        for (const [val, field, label] of [[requestedEffort, "reasoningEffort", "思考强度"], [requestedContext, "contextWindow", "上下文窗口"]] as const) {
          if (val) strippedDegradations.push({ field, from: val, to: "", reason: `CLI 启动拒绝参数，降级重试已剥离${label} ${val}` })
        }
        if (strippedDegradations.length) {
          await store.updateTask(taskId, (current) => {
            const existing = current.degradedParams ?? []
            const merged = existing.filter((item) => !strippedDegradations.some((next) => next.field === item.field))
            current.degradedParams = [...merged, ...strippedDegradations]
          })
        }
        // 首轮被拒原因单独留痕（不带终态结论），保证用户仍能追到 CLI 原始报错。
        appendStartupEvent(sev(`CLI 启动拒绝可选参数，准备单次降级重试：${firstOutcome.rejectionText ?? firstOutcome.failureText}`, { kind: "startup_arg_rejected", reason: firstOutcome.rejectionText ?? firstOutcome.failureText }))
        appendStartupEvent(sev("检测到无副作用启动参数被 CLI 拒绝，已剥离思考强度与上下文参数单次重试（未更换模型）", {
            kind: "startup_arg_retry",
            reason: firstOutcome.rejectionText ?? firstOutcome.failureText,
            ...(strippedDegradations.length ? { degraded: strippedDegradations } : {}),
          }))
        const retryInvocation = adapter.build({
          provider,
          prompt: headlessPrompt,
          mode: task.mode,
          model: effectiveModel,
          reasoningEffort: task.reasoningEffort || provider.reasoningEffort,
          contextWindow: task.contextWindow || provider.contextWindow,
          opencodeContextInjected,
          providerVersion: store.health[provider.id]?.version,
          stripOptionalParams: true,
          resumeSessionId,
          preferContinue,
          addDirs: plan.addDirs,
          pluginDirs: plan.pluginDirs,
          antigravity: agy,
        })
        const retrySpec = await resolveSpawnSpec(retryInvocation.command, retryInvocation.args)
        this.ck(runtime)
        await runHeadlessProcess({
          ...headlessBase,
          spec: retrySpec,
          stdin: retryInvocation.stdin,
          allowArgRetry: false,
          allowAgyEmptyRetry: false,
          expectedSessionId: resumeMode === "native" ? resumeSessionId : undefined,
          opencodeContextEnv: opencodeInjectedEnv,
        })
        }
      }
      const settled = store.getTask(taskId)
      if (settled?.status === "succeeded" && settled.result) {
        try {
          await store.appendThreadTurn({
            threadId,
            taskId,
            role: "assistant",
            providerId: task.providerId,
            model: effectiveModel || undefined,
            content: settled.result,
            kind: isCheckpointTurn ? "checkpoint" : "message",
          })
        } catch (threadError) {
          store.appendEvent(taskId, sev(`写入 thread 记录失败：${formatError(threadError)}`, { kind: "thread_write_failed" }))
        }
      }
      if (!isCheckpointTurn) store.checkContextCheckpoint(taskId)
    } catch (error) {
      if (runtime.interruptReason || this.host.isShuttingDown()) {
        if (task.usage) task.usage = usageAccumulator.finalize("interrupted")
        await this.finalizeInterrupted(task, runtime)
      } else if (error instanceof TaskCancelledError || runtime.cancelRequested) {
        if (task.usage) task.usage = usageAccumulator.finalize("cancelled")
        await this.finalizeCancelled(task, runtime, error instanceof TaskCancelledError ? error.message : runtime.cancelReason)
      } else {
        if (task.usage) task.usage = usageAccumulator.finalize("failed")
        const msg = formatError(error)
        const attribution = /permission|denied|权限被拒/i.test(msg)
          ? "permission_denied"
          : /timeout|timed out|超时/i.test(msg)
            ? "timeout"
            : "runtime_exit_1"
        await store.updateTask(taskId, (current) => {
          const base = current.executionReceipt ?? { transport: "headless" as const, resumeMode: current.resumeMode ?? "none", updatedAt: nowIso() }
          current.executionReceipt = { ...base, failureAttribution: attribution, updatedAt: nowIso() }
        })
        await this.failTask(task, msg)
      }
    } finally {
      const finishedChild = runtime.child
      runtime.child = undefined
      const ledger = this.host.childLedger ?? sharedChildLedger
      if (childLedgerEnabled()) {
        if (finishedChild?.pid) ledger.unregister(finishedChild.pid)
      }
      if (releaseLock) releaseLock()
      if (agyUnrestricted) {
        store.appendEvent(taskId, sev("Antigravity 高权限免审会话结束", { kind: "unrestricted_finished", unrestricted: true }))
      }
      if (agySettingsPath) await unlink(agySettingsPath).catch(() => {})
      // V14: a cancel raced with normal completion must not leave a sticky flag
      // that instantly cancels the next follow-up/retry attempt.
      const settled = store.getTask(taskId)
      if (settled && (settled.status === "succeeded" || settled.status === "failed")) {
        runtime.cancelRequested = false
        runtime.cancelReason = undefined
      }
      if (finishedChild?.pid && !this.host.isShuttingDown()) {
        const excludePids = new Set<number>()
        for (const rt of this.host.runtimes.values()) {
          const childPid = rt.child?.pid
          if (typeof childPid === "number" && childPid > 0 && childPid !== finishedChild.pid) excludePids.add(childPid)
          const acpPid = rt.acp?.runner.pid()
          if (typeof acpPid === "number" && acpPid > 0 && acpPid !== finishedChild.pid) excludePids.add(acpPid)
          const warmPid = rt.warmAcp?.runner.pid()
          if (typeof warmPid === "number" && warmPid > 0 && warmPid !== finishedChild.pid) excludePids.add(warmPid)
        }
        await sweepProviderOrphanPids(providerForSweep, [finishedChild.pid], childStartedAt, 1200, [...excludePids])
      }
      recordStages()
    }
  }
}
