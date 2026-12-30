import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import type {
  AcpContextUsage,
  AcpTurnUsage,
  AntigravityPermissionProfile,
  PermissionDenial,
  ProviderConfig,
  TaskMode,
  TeamTask,
} from "../shared/types.js"
import { UsageAccumulator, type UsageSample } from "../shared/usage.js"
import { CHECKPOINT_PROMPT_PREFIX } from "../shared/team-context.js"
import {
  AcpAuthError,
  AcpSessionRunner,
  diagnoseGlobalAcpRules,
  mapAcpSessionUpdate,
  suggestAllowRuleForCommand,
  type AcpPermissionRequest,
  type AcpProviderProfile,
  type AcpSessionInfo,
} from "./acp-runner.js"
import { buildAcpBaselineKey } from "./acp-baseline.js"
import { buildSessionSettings, resolveUnrestricted } from "./antigravity-policy.js"
import { createTaskEventSink } from "./event-coalescer.js"
import { featureEnabled } from "./features.js"
import { resolveWatchdogSettings } from "./watchdog.js"
import type { Store } from "./store.js"
import { enqueueApproval } from "./task-approvals.js"
import type { LocalTask, TaskRuntime } from "./task-scheduler.js"
import { acpHotPool, type AcpHotPool, type AcpHotPoolEntry } from "./runtime/acp-pool.js"
import type { ChildLedger } from "./runtime/child-ledger.js"
import { ev, atomicWriteText, formatError, isRecord, nowIso, pathKey, randomId, truncateBytes } from "./util.js"

export const AGY_SESSION_TMP_PREFIX = "agy-settings"

/** One resolved Antigravity `--settings` session, or a refusal when the gate fails. */
export interface AntigravitySessionBuild {
  sandboxAvailable: boolean | "probe"
  sessionSettingsPath?: string
  sessionMode?: "plan" | "auto" | "accept-edits"
  disableSlashCommands?: boolean
  unrestricted?: boolean
}

/** Human-readable text for each unrestricted-gate refusal code. */
export const UNRESTRICTED_FAILURE_TEXT: Record<string, string> = {
  unrestricted_not_confirmed: "高权限免审未确认或已过期（24h），请在设置页重新确认",
  unrestricted_requires_worktree: "高权限免审仅允许在宿主隔离工作区使用（当前无内置隔离，已拒绝）",
  unrestricted_read_forbidden: "只读任务不允许高权限免审",
  unrestricted_switch_off: "未启用 Antigravity 受控 headless，高权限免审不可用",
}

export { buildAcpBaselineKey } from "./acp-baseline.js"

const sev = (text: string, data?: Record<string, unknown>): { type: "status"; role: "system"; text: string; data?: Record<string, unknown> } =>
  data === undefined ? ev("status", "system", text) : ev("status", "system", text, data)

const unlMsg = (code: string): string =>
  `${code}：${UNRESTRICTED_FAILURE_TEXT[code] ?? "高权限免审不可用"}`

function normalizeAgyProfile(provider: ProviderConfig): AntigravityPermissionProfile {
  const raw = provider.permissionPolicy?.profile
  return raw === "strict" || raw === "scoped" || raw === "unrestricted" ? raw : "scoped"
}

function acpCount(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value
  }
  return undefined
}

/**
 * Normalize an ACP turn usage payload into a UsageSample.
 * Only turn-scoped token fields are read; context usage (`used`/`size`) is
 * never accepted here.
 */
export function usageSampleFromAcpTurnUsage(
  turnUsage: AcpTurnUsage | Record<string, unknown>,
  providerId: string,
  attempt: number,
  invocationId: string,
): UsageSample | undefined {
  if (!isRecord(turnUsage)) return undefined
  const input = acpCount(turnUsage, ["inputTokens", "input_tokens", "input"])
  const output = acpCount(turnUsage, ["outputTokens", "output_tokens", "output"])
  const cacheRead = acpCount(turnUsage, [
    "cacheReadInputTokens",
    "cacheReadTokens",
    "cache_read_input_tokens",
    "cacheRead",
  ])
  const cacheCreation = acpCount(turnUsage, [
    "cacheCreationInputTokens",
    "cacheCreationTokens",
    "cache_creation_input_tokens",
    "cacheCreation",
  ])
  const reasoning = acpCount(turnUsage, ["reasoningTokens", "reasoning_tokens", "reasoning"])
  if (input === undefined && output === undefined && cacheRead === undefined && cacheCreation === undefined) {
    return undefined
  }
  return {
    attempt,
    invocationId,
    providerId,
    source: "acp.promptResult.usage",
    kind: "final",
    input: input ?? 0,
    cacheRead: cacheRead ?? 0,
    cacheCreation: cacheCreation ?? 0,
    output: output ?? 0,
    ...(reasoning !== undefined ? { reasoning } : {}),
  }
}

async function readGlobalAntigravityRaw(): Promise<unknown> {
  const file = path.join(homedir(), ".gemini", "antigravity-cli", "settings.json")
  try {
    return JSON.parse(await readFile(file, "utf8")) as unknown
  } catch {
    return undefined
  }
}

async function readGlobalAntigravityRules(): Promise<{ deny: string[]; ask: string[] }> {
  const parsed = await readGlobalAntigravityRaw()
  if (!isRecord(parsed)) return { deny: [], ask: [] }
  const permissions = isRecord(parsed.permissions) ? parsed.permissions : undefined
  const stringsOf = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []
  return {
    deny: stringsOf(permissions?.deny),
    ask: stringsOf(permissions?.ask),
  }
}

/** Detach and close a warm ACP handle, clearing its approved-command cache. */
export async function closeWarmAcp(runtime: TaskRuntime): Promise<boolean> {
  runtime.warmAcpCleanup?.()
  runtime.warmAcpCleanup = undefined
  const warm = runtime.warmAcp
  runtime.warmAcp = undefined
  if (!warm) return false
  warm.approvedCache.clear()
  acpHotPool.forget(warm.runner)
  await warm.runner.close().catch(() => {})
  return true
}

export async function buildAntigravitySession(input: {
  store: Store
  task: TeamTask
  provider: ProviderConfig
  effectiveCwd: string
  failTask: (task: TeamTask, message: string) => Promise<void>
}): Promise<AntigravitySessionBuild | undefined> {
  const { store, task, provider, effectiveCwd, failTask } = input
  const profile = normalizeAgyProfile(provider)
  const policy = provider.permissionPolicy ?? { profile: "scoped" }
  const sandboxAvailable = store.health["antigravity"]?.capabilities?.sandbox?.available ?? "probe"
  const globalRules = await readGlobalAntigravityRules()
  const decision = resolveUnrestricted({
    profile,
    confirmedAt: policy.unrestrictedConfirmedAt,
    now: Date.now(),
    mode: task.mode,
    cwd: effectiveCwd,
    scopedHeadlessEnabled: true,
  })
  if (profile === "unrestricted" && !decision.allowed) {
    await failTask(task, unlMsg(decision.reasonCode ?? "unrestricted_not_confirmed"))
    return undefined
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
  const file = path.join(store.paths.tmp, `${AGY_SESSION_TMP_PREFIX}-${task.id}-${randomId()}.json`)
  try {
    await atomicWriteText(file, `${JSON.stringify(settings.settings, null, 2)}\n`)
  } catch (error) {
    await failTask(task, `无法写入 Antigravity 会话设置：${formatError(error)}`)
    return undefined
  }
  return {
    sandboxAvailable,
    sessionSettingsPath: file,
    sessionMode: settings.mode,
    // 说明：agy v1.6.4 在启用 --disable-slash-commands 时会提示
    // “--mode plan has no effect while slash command expansion is disabled”，
    // 因此 read 模式的只读隔离完全依赖 --settings 生成的 permissions.deny，不依赖 --mode plan。
    disableSlashCommands: task.mode === "read",
    unrestricted: decision.allowed && profile === "unrestricted",
  }
}

export interface AcpExecutionInput {
  store: Store
  shuttingDown: () => boolean
  failTask: (task: TeamTask, message: string) => Promise<void>
  finalizeInterrupted: (task: TeamTask, runtime: TaskRuntime) => Promise<void>
  finalizeCancelled: (task: TeamTask, runtime: TaskRuntime, reason: string | undefined, exitCode?: number | null) => Promise<void>
  task: TeamTask
  runtime: TaskRuntime
  provider: ProviderConfig
  prompt: string
  effectiveCwd: string
  addDirs: string[]
  resumeSessionId?: string
  acpPool?: AcpHotPool
  childLedger?: ChildLedger
}

export interface AcpFallbackDecision {
  allowed: boolean
  reason: "ok" | "auth_error" | "non_handshake_error" | "permission_widening"
  detail?: string
}

const ACP_PROTOCOL_UNSUPPORTED_RE =
  /握手版本不兼容|unsupported|not implemented|method not found|-32601|unknown (?:option|flag|command)|unrecognized option|invalid option|enoent|ACP 进程启动失败/i

/**
 * Cross-bundle-safe check for AcpAuthError (survives duplicate module evaluation
 * while still requiring both name and isAuthError marker).
 */
export function isAcpAuthError(error: unknown): boolean {
  return (
    error instanceof AcpAuthError ||
    (isRecord(error) && error.name === "AcpAuthError" && error.isAuthError === true)
  )
}

/**
 * Decide whether an ACP startup failure may safely fall back to headless.
 * Never falls back on auth errors, non-handshake failures (other than explicit
 * protocol-unsupported errors), or when headless permissions would widen.
 */
export function evaluateAcpFallback(input: {
  providerProfile: AcpProviderProfile
  error: unknown
  phase: "handshake" | "session_setup"
  mode: TaskMode
  scopedHeadlessEnabled: boolean
  unrestricted: boolean
}): AcpFallbackDecision {
  if (isAcpAuthError(input.error)) {
    return { allowed: false, reason: "auth_error", detail: "ACP 认证失败，禁止静默回退到 headless" }
  }
  const message = formatError(input.error)
  if (input.phase !== "handshake" && !ACP_PROTOCOL_UNSUPPORTED_RE.test(message)) {
    return { allowed: false, reason: "non_handshake_error", detail: "仅握手失败或协议不支持时允许回退 headless" }
  }
  if (input.providerProfile === "antigravity" && input.mode === "edit" && !input.scopedHeadlessEnabled && !input.unrestricted) {
    return {
      allowed: false,
      reason: "permission_widening",
      detail: "antigravityScopedHeadless 关闭时回退 headless 会放宽编辑权限，已阻止回退",
    }
  }
  if (input.providerProfile === "doubao" && input.mode === "edit") {
    return {
      allowed: false,
      reason: "permission_widening",
      detail: "豆包 headless 编辑模式使用 always_allow（宽于 ACP auto），已阻止自动回退",
    }
  }
  return { allowed: true, reason: "ok" }
}

export async function tryRunAntigravityAcp(input: AcpExecutionInput): Promise<"handled" | "fallback"> {
  return tryRunAcpWithProfile("antigravity", input)
}

export async function tryRunDoubaoAcp(input: AcpExecutionInput): Promise<"handled" | "fallback"> {
  if (!featureEnabled("doubaoAcpTransport")) return "fallback"
  return tryRunAcpWithProfile("doubao", input)
}

export async function tryRunOpenCodeAcp(input: AcpExecutionInput): Promise<"handled" | "fallback"> {
  if (!featureEnabled("opencodeAcpTransport")) return "fallback"
  return tryRunAcpWithProfile("opencode", input)
}

async function tryRunAcpWithProfile(
  providerProfile: AcpProviderProfile,
  input: AcpExecutionInput,
): Promise<"handled" | "fallback"> {
  const {
    store,
    shuttingDown,
    failTask,
    finalizeInterrupted,
    finalizeCancelled,
    task,
    runtime,
    provider,
    prompt,
    effectiveCwd,
    addDirs,
    resumeSessionId,
  } = input
  const isAntigravity = providerProfile === "antigravity"
  const profile: AntigravityPermissionProfile = isAntigravity ? normalizeAgyProfile(provider) : "scoped"
  const policy = provider.permissionPolicy ?? { profile: "scoped" }
  const sandboxAvailable = isAntigravity
    ? (store.health["antigravity"]?.capabilities?.sandbox?.available ?? "probe")
    : false
  let unrestricted = false
  if (isAntigravity) {
    const decision = resolveUnrestricted({
      profile,
      confirmedAt: policy.unrestrictedConfirmedAt,
      now: Date.now(),
      mode: task.mode,
      cwd: effectiveCwd,
      scopedHeadlessEnabled: true,
    })
    if (profile === "unrestricted" && !decision.allowed) {
      await failTask(task, unlMsg(decision.reasonCode ?? "unrestricted_not_confirmed"))
      return "handled"
    }
    unrestricted = profile === "unrestricted" && decision.allowed
  }
  const model = task.model || provider.model
  const effort = task.reasoningEffort || provider.reasoningEffort
  const nextBaselineKey = buildAcpBaselineKey({
    cwd: effectiveCwd,
    profile: `${providerProfile}:${profile}`,
    unrestricted,
    mode: task.mode,
    model: model || "",
    reasoningEffort: effort || "",
    skillIds: task.skillIds,
    addDirs,
  })
  const idleTimeoutMs = resolveWatchdogSettings(store.config.watchdog).acpIdleTimeoutMs
  const isCheckpointTurn = runtime.followUpPrompt?.trimStart().startsWith(CHECKPOINT_PROMPT_PREFIX) ?? false
  const eventSink = createTaskEventSink((event) => {
    store.appendEvent(
      task.id,
      unrestricted ? { ...event, data: { ...event.data, unrestricted: true } } : event,
    )
  }, true)
  const appendTaskEvent = (event: Parameters<Store["appendEvent"]>[1]): void => eventSink.push(event)

  let runner: AcpSessionRunner | null = null
  let sessionId = ""
  let handshake: Awaited<ReturnType<AcpSessionRunner["start"]>> | undefined
  let sessionInfo: AcpSessionInfo | undefined
  let hotReused = false
  const expectedSid = typeof resumeSessionId === "string" && resumeSessionId.trim() ? resumeSessionId.trim() : undefined
  let acpSessionDrifted = false
  let acpDegradedReasons: string[] = []
  const applyAcpSessionBinding = (current: TeamTask): void => {
    if (expectedSid && sessionId && sessionId !== expectedSid) {
      // P1-3: ACP 同样严守覆写前漂移保护，保留原 providerSessionId
      current.driftedSessionId = sessionId
      return
    }
    current.providerSessionId = sessionId
  }
  const writeAcpReceipt = (current: TeamTask, extraDegraded?: string[]): void => {
    const reasons = extraDegraded?.length ? extraDegraded : (acpDegradedReasons.length ? acpDegradedReasons : undefined)
    current.executionReceipt = {
      requestedModel: model || undefined,
      effectiveModel: model || undefined,
      transport: "acp",
      resumeMode: expectedSid ? "native" : "none",
      ...(acpSessionDrifted ? { sessionDrifted: true } : {}),
      ...(expectedSid ? { expectedSessionId: expectedSid, actualSessionId: sessionId } : {}),
      ...(reasons ? { degradedReasons: reasons } : {}),
      updatedAt: nowIso(),
    }
  }

  const pool = input.acpPool ?? acpHotPool
  let leasedPoolEntry: AcpHotPoolEntry | undefined = pool.acquire(task, nextBaselineKey, provider.id)
  if (leasedPoolEntry) {
    if (runtime.warmAcp?.runner === leasedPoolEntry.runner) {
      runtime.warmAcpCleanup?.()
      runtime.warmAcpCleanup = undefined
      runtime.warmAcp = undefined
    }
    runner = leasedPoolEntry.runner as AcpSessionRunner
    sessionId = leasedPoolEntry.sessionId
    sessionInfo = leasedPoolEntry.sessionInfo as AcpSessionInfo | undefined
    hotReused = true
    runtime.acp = { runner, sessionId }
    store.appendEvent(task.id, sev(`复用 ACP 跨回合热池会话（generation ${leasedPoolEntry.generation}）`, {
      kind: "acp_hot_reused", sessionId, generation: leasedPoolEntry.generation, providerId: task.providerId, flashMs: 600,
    }))
  }
  const existing = runtime.warmAcp
  const sameTask = typeof existing?.taskId === "string" && existing.taskId === task.id
  const reuseAllowed = sameTask
  if (!runner && existing && existing.runner.isAlive() && existing.baselineKey === nextBaselineKey && reuseAllowed) {
    runner = existing.runner
    sessionId = existing.sessionId
    sessionInfo = existing.sessionInfo
    hotReused = true
    pool.markLeased(existing.runner)
    runtime.acp = { runner, sessionId }
    store.appendEvent(task.id, sev(`复用 ACP 热会话（generation ${existing.generation}）`, { kind: "acp_hot_reused", sessionId, generation: existing.generation, providerId: task.providerId, flashMs: 600 }))
  } else if (existing && existing.runner !== runner) {
    const reason = existing.runner.isAlive()
      ? (existing.baselineKey !== nextBaselineKey ? "baseline_changed" : "cross_task_reuse_disabled")
      : "runner_dead"
    pool.forget(existing.runner)
    runtime.warmAcpCleanup?.()
    runtime.warmAcpCleanup = undefined
    existing.approvedCache.clear()
    runtime.warmAcp = undefined
    if (runtime.acp?.runner === existing.runner) runtime.acp = runner ? { runner, sessionId } : undefined
    await existing.runner.close().catch(() => {})
    store.appendEvent(task.id, sev(`ACP 热会话不可复用（${reason}），已重建进程`, { kind: "acp_rebuilt", reason, baselineKey: nextBaselineKey }))
  }

  if (!runner) {
    const created = AcpSessionRunner.create({
      providerProfile,
      executable: provider.executable,
      cwd: effectiveCwd,
      addDirs,
      sandboxAvailable,
      mode: task.mode,
      model,
      reasoningEffort: effort,
      unrestricted,
      ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
      ...(input.childLedger ? { childLedger: input.childLedger } : {}),
      providerId: task.providerId,
      taskId: task.id,
      env: {
        CLI_TEAM_TASK_ID: task.id,
        CLI_TEAM_TASK_MODE: task.mode,
      },
    })
    runner = created
    runtime.acp = { runner: created }
    let startupPhase: "handshake" | "session_setup" = "handshake"
    try {
      handshake = await created.start()
      startupPhase = "session_setup"
      const sessionResult = resumeSessionId
        ? await created.loadSession(resumeSessionId).catch((loadError) => {
            // 严禁 loadSession 失败时静默 newSession() 丢失原原生会话
            const loadReason = formatError(loadError)
            appendTaskEvent(ev("error", "system", `ACP 恢复会话 ${resumeSessionId} 失败，已阻止静默新建会话：${loadReason}`, {
              kind: "session_load_failed",
              expectedSessionId: resumeSessionId,
              reason: loadReason,
            }))
            throw new Error(`ACP 恢复原会话 ${resumeSessionId} 失败（已阻止静默新建会话）：${loadReason}`)
          })
        : await created.newSession({ cwd: effectiveCwd, additionalDirectories: addDirs })
      sessionId = sessionResult.sessionId
      sessionInfo = sessionResult
      runtime.acp.sessionId = sessionId
      if (expectedSid && sessionId && sessionId !== expectedSid) {
        acpSessionDrifted = true
        appendTaskEvent(ev("status", "system", `ACP 检测到原生会话 ID 漂移（预期 ${expectedSid}，实际返回 ${sessionId}），已保留原绑定未覆写`, {
          kind: "session_id_drifted",
          expectedSessionId: expectedSid,
          actualSessionId: sessionId,
        }))
      }

      const prefResult = await created.applySessionPreferences(sessionResult, {
        mode: task.mode,
        model,
        reasoningEffort: effort,
      })
      acpDegradedReasons = prefResult.warnings
      if (prefResult.applied.length > 0 || prefResult.warnings.length > 0) {
        const parts: string[] = []
        if (prefResult.applied.length > 0) parts.push(`已应用 ACP 会话参数：${prefResult.applied.join(", ")}`)
        if (prefResult.warnings.length > 0) parts.push(prefResult.warnings.join("；"))
        appendTaskEvent(sev(parts.join(" | "), { kind: "acp_session_preferences", applied: prefResult.applied, warnings: prefResult.warnings }))
      }
      await store.updateTask(task.id, (current) => {
        applyAcpSessionBinding(current)
        writeAcpReceipt(current, prefResult.warnings)
      })
    } catch (error) {
      const reason = formatError(error)
      const authError = isAcpAuthError(error)
      await created.close().catch(() => {})
      runtime.acp = undefined
      if (runtime.cancelRequested || runtime.interruptReason || shuttingDown()) {
        throw error
      }
      const fallbackDecision = evaluateAcpFallback({
        providerProfile,
        error,
        phase: startupPhase,
        mode: task.mode,
        scopedHeadlessEnabled: true,
        unrestricted,
      })
      if (!fallbackDecision.allowed) {
        const eventKind = authError ? "acp_auth_failed" : "acp_fallback_blocked"
        const failureText = authError
          ? `ACP 认证失败：${reason}`
          : `ACP 启动失败且已阻止回退 headless（${fallbackDecision.detail ?? fallbackDecision.reason}）：${reason}`
        store.appendEvent(task.id, ev("error", "system", failureText, {
            kind: eventKind,
            reason,
            authError,
            fallbackBlockedReason: fallbackDecision.reason,
          }))
        await failTask(task, failureText)
        return "handled"
      }
      store.appendEvent(task.id, sev(`ACP 通道不可用，已回退到 headless：${reason}`, { kind: "acp_fallback", reason, authError: false }))
      return "fallback"
    }
  }
  if (!sessionInfo) throw new Error("ACP 会话未返回有效会话信息")

  const promptedToolCalls = new Set<string>()
  const permissionDenials: PermissionDenial[] = []
  const denialKeys = new Set<string>()
  let assistantText = ""
  let ruleDeniedReason: string | undefined
  let contextUsage: AcpContextUsage | undefined
  let turnUsage: AcpTurnUsage | undefined
  const usageInvocationId = randomId("inv")
  const usageAccumulator = new UsageAccumulator({ providerId: task.providerId })
  const seenToolCalls = new Set<string>()

  const turnGen = runner.beginTurn()
  const approvedCache = hotReused
    ? (leasedPoolEntry?.approvedCache ?? (existing && existing.runner === runner ? existing.approvedCache : new Set<string>()))
    : new Set<string>()
  const isCurrentTurn = (gen?: number): boolean =>
    gen === turnGen && !runtime.cancelRequested && !runtime.interruptReason
  const setWarmActive = async (active: boolean): Promise<void> => {
    await store.updateTask(task.id, (current) => {
      ;(current as LocalTask).acpWarmActive = active
    })
  }

  const onStderr = (chunk: string): void => {
    if (!isCurrentTurn(turnGen)) return
    const text = String(chunk ?? "").trim()
    if (!text) return
    appendTaskEvent(ev("raw", "system", truncateBytes(text, 16 * 1024), { stream: "stderr", transport: "acp" }))
  }

  const onPermission = (req: AcpPermissionRequest): void => {
    if (!isCurrentTurn(req.generation)) return
    if (req.toolCallId) promptedToolCalls.add(req.toolCallId)
    if (!runtime.acp) return
    const suggestedAllowRule = suggestAllowRuleForCommand(req.command, process.platform)
    enqueueApproval(store, task.id, runtime, {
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
    if (mapped.usage) {
      contextUsage = { ...mapped.usage, usageKind: "context" }
      store.checkContextCheckpoint(task.id, { used: contextUsage.used, size: contextUsage.size })
    }
    for (const event of mapped.events) {
      if (mapped.usage && event.data?.kind === "usage_update") {
        event.data = { ...event.data, usage: contextUsage, usageKind: "context" }
      }
      const callId = typeof event.data?.toolCallId === "string" ? event.data.toolCallId : undefined
      if (callId && event.type === "tool") seenToolCalls.add(callId)
      appendTaskEvent(event)
    }
    if (mapped.deniedWithoutPrompt) {
      const { toolCallId, tool, target } = mapped.deniedWithoutPrompt
      if (!toolCallId || !promptedToolCalls.has(toolCallId)) {
        ruleDeniedReason = `命令被全局权限规则直接拒绝：${target ?? tool}`
        const denialKey = `${tool}:${target ?? ""}`
        if (!denialKeys.has(denialKey)) {
          denialKeys.add(denialKey)
          permissionDenials.push({
            kind: "permission_denied",
            action: tool,
            tool,
            ...(target ? { target } : {}),
            source: "result",
            at: nowIso(),
          })
          task.permissionDenials = [...permissionDenials]
        }
        appendTaskEvent(sev("命令被全局权限规则直接拒绝，未弹出审批，请检查全局 deny 或复制规则片段", { kind: "acp_rule_denied", tool, target }))
      }
    }
  }

  runner.on("stderr", onStderr)
  runner.on("permission", onPermission)
  runner.on("update", onUpdate)

  let keepWarm = false
  try {
    if (hotReused && expectedSid && sessionId && sessionId !== expectedSid) {
      acpSessionDrifted = true
      appendTaskEvent(ev("status", "system", `ACP 热复用检测到会话 ID 漂移（预期 ${expectedSid}，实际 ${sessionId}），已保留原绑定未覆写`, {
        kind: "session_id_drifted",
        expectedSessionId: expectedSid,
        actualSessionId: sessionId,
      }))
    }
    await store.updateTask(task.id, (current) => {
      applyAcpSessionBinding(current)
      current.resumeMode = expectedSid ? "native" : "none"
      // P1-3: 热复用回合同样刷新 executionReceipt，不残留上一轮旧回执
      writeAcpReceipt(current)
      current.progress = { phase: "working", label: "执行中（ACP）" }
    })
    const agentVersion = handshake?.agentInfo?.version ?? "v1"
    appendTaskEvent(sev(`已启动 ${provider.name}（ACP ${agentVersion}）`, {
        kind: "acp_session_init",
        transport: "acp",
        sessionId,
        ...(handshake?.agentInfo?.name ? { agentName: handshake.agentInfo.name } : {}),
        ...(handshake?.agentInfo?.version ? { agentVersion: handshake.agentInfo.version } : {}),
      }))
    if (unrestricted) {
      appendTaskEvent(sev("Antigravity 高权限免审已启用（ACP）", {
          kind: "unrestricted_enabled",
          confirmedAt: provider.permissionPolicy?.unrestrictedConfirmedAt,
          platform: process.platform,
          sandboxAvailable,
        }))
    }
    if (isAntigravity) {
      const globalDiagnosis = diagnoseGlobalAcpRules(await readGlobalAntigravityRaw())
      if (globalDiagnosis.broadDeny) {
        appendTaskEvent(sev("全局 deny 过于宽泛，ACP 审批不会触发", { kind: "acp_broad_deny", rules: globalDiagnosis.matchedDenyRules }))
      }
    }

    const promptResult = await runner.prompt(sessionId, prompt)
    if (promptResult.usage) {
      turnUsage = { ...promptResult.usage, usageKind: "turn" }
      // Only turn-scoped usage enters the accumulator; context usage from
      // usage_update (usageKind === "context") is deliberately excluded.
      const sample = usageSampleFromAcpTurnUsage(
        turnUsage,
        task.providerId,
        task.attempt ?? 1,
        usageInvocationId,
      )
      if (sample) {
        usageAccumulator.add(sample)
        const summary = usageAccumulator.snapshot()
        task.usage = summary
        store.updateTaskUsageDebounced(task.id, summary)
      }
    }
    if (runtime.interruptReason || shuttingDown()) {
      task.usage = usageAccumulator.finalize("interrupted")
      await finalizeInterrupted(task, runtime)
      return "handled"
    }
    if (runtime.cancelRequested || promptResult.stopReason === "cancelled") {
      task.usage = usageAccumulator.finalize("cancelled")
      await finalizeCancelled(task, runtime, runtime.cancelReason ?? "任务已取消")
      return "handled"
    }

    const finalText = assistantText.trim()
    const failedByRule = !!ruleDeniedReason && !finalText
    let failedByEmpty = false
    let emptyFailureReason = ""
    if (!failedByRule && !finalText) {
      const verifiedSideEffects = task.mode === "edit" && seenToolCalls.size > 0
      if (!verifiedSideEffects) {
        failedByEmpty = true
        emptyFailureReason = "ACP 回合以退出码 0 结束，但未返回任何有效输出且无已验证副作用（empty_output_exit_zero）"
      }
    }
    const failed = failedByRule || failedByEmpty
    const resultText = finalText || (failed ? "" : "编辑任务已完成（检测到文件/工具变更，ACP 未返回总结文本）。")
    if (failedByRule) {
      appendTaskEvent(ev("error", "system", ruleDeniedReason!))
    } else if (failedByEmpty) {
      appendTaskEvent({
        type: "error",
        role: "system",
        text: emptyFailureReason,
        cliError: {
          message: emptyFailureReason,
          code: "empty_output_exit_zero",
          category: "process_error",
          retryable: false,
        },
      })
    } else {
      appendTaskEvent(ev("result", "assistant", truncateBytes(resultText, 64 * 1024), {
          transport: "acp",
          stopReason: promptResult.stopReason,
          ...(turnUsage ? { usage: turnUsage, turnUsage } : {}),
          ...(contextUsage ? { contextUsage } : {}),
          toolCount: seenToolCalls.size,
        }))
    }
    await store.updateTask(
      task.id,
      (current) => {
        current.status = failed ? "failed" : "succeeded"
        current.finishedAt = nowIso()
        current.exitCode = failed ? 1 : 0
        applyAcpSessionBinding(current)
        writeAcpReceipt(current)
        if (failed && current.executionReceipt) {
          current.executionReceipt = {
            ...current.executionReceipt,
            failureAttribution: failedByRule || permissionDenials.length > 0 ? "permission_denied" : "runtime_exit_1",
          }
        }
        current.result = resultText ? truncateBytes(resultText, 512 * 1024) : undefined
        current.error = failedByRule ? ruleDeniedReason : failedByEmpty ? emptyFailureReason : undefined
        current.progress = { phase: "done", label: failed ? "失败" : "已完成" }
        if (permissionDenials.length > 0) current.permissionDenials = [...permissionDenials]
        current.usage = usageAccumulator.finalize(failed ? "failed" : "completed")
      },
      true,
    )
    store.recomputeRunStatus(task.runId)
    await store.flushTask(task.id)
    try {
      if (resultText) {
        await store.appendThreadTurn({
          threadId: task.threadId ?? task.id,
          taskId: task.id,
          role: "assistant",
          providerId: task.providerId,
          model: task.model || provider.model || undefined,
          content: resultText,
          kind: isCheckpointTurn ? "checkpoint" : "message",
        })
      }
      if (!isCheckpointTurn) {
        store.checkContextCheckpoint(task.id, contextUsage ? { used: contextUsage.used, size: contextUsage.size } : undefined)
      }
    } catch (threadError) {
      store.appendEvent(task.id, sev(`写入 thread 记录失败：${formatError(threadError)}`, { kind: "thread_write_failed" }))
    }
    keepWarm =
      !failed &&
      !runtime.cancelRequested &&
      !runtime.interruptReason &&
      !shuttingDown() &&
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
      store.appendEvent(task.id, sev("Antigravity 高权限免审会话结束", { kind: "unrestricted_finished", unrestricted: true }))
    }
    runtime.acp = undefined
    if (keepWarm && sessionInfo) {
      const handle = {
        providerId: task.providerId,
        runner,
        sessionId,
        sessionInfo,
        baselineKey: nextBaselineKey,
        generation: runner.getGeneration(),
        approvedCache,
        lastUsedAt: Date.now(),
        taskId: task.id,
        modelKey: `${task.model || provider.model || ""}|${task.reasoningEffort || provider.reasoningEffort || ""}`,
      }
      runtime.warmAcpCleanup?.()
      runtime.warmAcp = handle
      pool.release(handle)
      leasedPoolEntry = undefined
      const logSignal = (kind: string, decision: "notify" | "defer", source: string, note: string): void => {
        void store.appendWatchdogSignal({ kind, at: nowIso(), taskId: task.id, providerId: task.providerId, decision, idleTimeoutMs, source, sessionId, note })
      }
      const releaseWarm = (reason: "idle" | "exit"): void => {
        pool.forget(handle.runner)
        if (runtime.warmAcp !== handle) return
        runtime.warmAcpCleanup?.()
        runtime.warmAcpCleanup = undefined
        runtime.warmAcp = undefined
        approvedCache.clear()
        store.appendEvent(task.id, sev(reason === "idle"
          ? `ACP 热会话空闲（${Math.round(idleTimeoutMs / 1000)}s）达阈值，已释放；日志与现场保留`
          : "ACP 热会话进程已退出", { kind: "acp_warm_closed", reason, sessionId, idleTimeoutMs }))
        if (reason === "idle") {
          logSignal("acp_warm_idle", "notify", "acp_warm_session", "ACP 热会话空闲纳入看门狗信号；只释放热复用，不终止运行中任务")
        }
        void setWarmActive(false).catch(() => {})
      }
      const onIdle = (payload?: { activeTurn?: boolean }): void => {
        // 活跃回合的 idle 不释放热会话，只记信号日志。
        if (payload?.activeTurn) {
          logSignal("acp_turn_idle", "defer", "acp_active_turn", "ACP 活跃回合 idle（可能等待长工具）；只记信号，不释放不终止")
          return
        }
        releaseWarm("idle")
      }
      const onExit = (): void => releaseWarm("exit")
      runner.once("idleTimeout", onIdle)
      runner.once("exit", onExit)
      runtime.warmAcpCleanup = () => {
        runner.off("idleTimeout", onIdle)
        runner.off("exit", onExit)
      }
      await setWarmActive(true)
    } else {
      pool.forget(runner)
      runtime.warmAcpCleanup?.()
      runtime.warmAcpCleanup = undefined
      runtime.warmAcp = undefined
      approvedCache.clear()
      await runner.close().catch(() => {})
      await setWarmActive(false).catch(() => {})
    }
  }
}
