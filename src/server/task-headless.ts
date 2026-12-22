import { spawn, type ChildProcess } from "node:child_process"
import path from "node:path"
import type { PermissionDenial, TeamTask, WatchdogSignalSnapshot } from "../shared/types.js"
import { isQoderSdkWorkerRemoved, isRetryableStartupArgError } from "../shared/capabilities.js"
import { UsageAccumulator } from "../shared/usage.js"
import { createParseState, type ProviderAdapter } from "./adapters.js"
import { providerSpawnEnv } from "./cli-env.js"
import { createTaskEventSink } from "./event-coalescer.js"
import { featureEnabled } from "./features.js"
import type { HealthService } from "./health.js"
import { LineSplitter, type SpawnSpec } from "./process.js"
import type { Store } from "./store.js"
import { detectApprovalPrompt, requestApproval } from "./task-approvals.js"
import type { TaskRuntime } from "./task-scheduler.js"
import { recordCrossModifiedFiles } from "./task-worktree.js"
import { listWorktreeChangedFiles } from "./worktree.js"
import { recordMetric } from "./metrics.js"
import { formatError, isRecord, nowIso, randomId, truncateBytes } from "./util.js"
import { createProcessWatchdog, formatProcessFailure, resolveWatchdogSettings, waitForProcess } from "./watchdog.js"

const DOUBAO_NOISE_EVENT_RE = /^(?:im_request_|im_stream_|im_task_|cli_task_|cli_device_ready|cli_input_skills_loaded|cli_runtime_update_|sandbox_prepared)/

export function classifyDoubaoInternalNoise(line: string): { isNoise: boolean; eventName?: string } {
  const match = /^\[cli-chat\]\s*(\{.+\})\s*$/.exec(line.trim())
  if (!match) return { isNoise: false }
  try {
    const parsed = JSON.parse(match[1]) as unknown
    if (!isRecord(parsed)) return { isNoise: false }
    const level = typeof parsed.level === "string" ? parsed.level.toLowerCase() : ""
    const eventName = typeof parsed.eventName === "string" ? parsed.eventName : ""
    if (level === "info" && DOUBAO_NOISE_EVENT_RE.test(eventName)) {
      return { isNoise: true, eventName }
    }
  } catch {
    // Non-JSON lines are preserved verbatim.
  }
  return { isNoise: false }
}

/** Antigravity headless auto-denies any tool that needed an interactive prompt. */
const AGY_SOFT_DENY = /headless mode cannot prompt for, so it was auto-denied/i
const AGY_DENY_TOOL = /a tool required the "([a-z_]+)" permission/i
const AGY_DENY_HINT = /\(e\.g\.\s*([a-z_]+\(<target>\))\)/i
const AGY_MODE_DOWN = /warning:\s*--mode\s+([a-z-]+)\s+is not available:.*continuing in the default mode\./i

export async function runHeadlessProcess(input: {
  store: Store
  health: HealthService
  task: TeamTask
  runtime: TaskRuntime
  adapter: ProviderAdapter
  spec: SpawnSpec
  cwd: string
  stdin: string | undefined
  keepStdinOpen: boolean
  unrestricted: boolean
  allowArgRetry?: boolean
  /** Precomputed OpenCode context injection env from task-execution.ts (avoids duplicate calculation). */
  opencodeContextEnv?: Record<string, string>
  /** Shared accumulator across retried invocations within the same attempt. */
  usageAccumulator?: UsageAccumulator
  finalizeInterrupted: (task: TeamTask, runtime: TaskRuntime) => Promise<void>
  finalizeCancelled: (task: TeamTask, runtime: TaskRuntime, reason: string | undefined, exitCode?: number | null) => Promise<void>
}): Promise<{ deferredRetry: boolean; failureText: string; rejectionText?: string }> {
  const {
    store,
    health,
    task,
    runtime,
    adapter,
    spec,
    cwd,
    stdin,
    keepStdinOpen,
    unrestricted,
    allowArgRetry = false,
    usageAccumulator: sharedUsageAccumulator,
    finalizeInterrupted,
    finalizeCancelled,
  } = input

  const invocationId = randomId("inv")
  const usageAccumulator = sharedUsageAccumulator ?? new UsageAccumulator({ providerId: task.providerId })
  let consumedUsageSamples = 0
  const state = createParseState({ attempt: task.attempt ?? 1, invocationId })
  const stdoutSplitter = new LineSplitter()
  const stderrSplitter = new LineSplitter(512 * 1024)
  const runStartSeq = task.events.at(-1)?.seq ?? 0
  let stderrTail = ""
  let sessionRecorded = false
  let firstOutput = true
  let hadSideEffects = false
  let hadToolCalls = false
  let doubaoNoiseCount = 0
  let doubaoNoiseLastEvent = ""
  // 适配器解析到的 error 事件先挂起：只有确认本次不会触发“剥离可选参数重试”时
  // 才按终态落盘，避免重试前先写一条“不会自动重试”的自相矛盾文案。
  const deferredErrorEvents: ReturnType<ProviderAdapter["parseLine"]>[number][] = []
  const runStartedAt = Date.now()
  const permissionDenials: PermissionDenial[] = []
  const denialByKey = new Map<string, PermissionDenial>()
  const eventSink = createTaskEventSink((event) => {
    store.appendEvent(
      task.id,
      unrestricted ? { ...event, data: { ...event.data, unrestricted: true } } : event,
    )
  }, featureEnabled("eventFrameCoalesce"))
  const appendTaskEvent = (event: Parameters<Store["appendEvent"]>[1]): void => eventSink.push(event)
  /**
   * 判断某条 error 事件是否属于“可能被剥离可选参数重试”的启动参数拒绝。
   * P2-7：触发降级重试的 stderr 行可能晚于 error 事件到达，因此此刻“还没能确认
   * 不可重试”的 error（unknown/process_error）也要先挂起；明确不可重试的类别
   * （限流/配额/鉴权/超时/权限/0xC000013A）仍立即落盘，保持错误可见性。
   */
  const DEFINITIVE_NON_RETRY_CATEGORIES = new Set(["rate_limit", "quota_exhausted", "auth", "timeout"])
  const shouldDeferError = (event: ReturnType<ProviderAdapter["parseLine"]>[number]): boolean => {
    if (!allowArgRetry || hadSideEffects) return false
    const category = event.cliError?.category
    if (category && DEFINITIVE_NON_RETRY_CATEGORIES.has(category)) return false
    if (/0xC000013A|3221225786/.test(event.text)) return false
    if (event.data?.kind === "permission_denied") return false
    return true
  }
  // 被挂起的 error 事件必须在任何提前返回（中断/取消/终态）前落盘，否则会丢事实。
  const flushDeferredErrors = (): void => {
    if (!deferredErrorEvents.length) return
    const pending = deferredErrorEvents.splice(0, deferredErrorEvents.length)
    for (const event of pending) appendTaskEvent(event)
  }
  const flushDoubaoNoise = (): void => {
    if (doubaoNoiseCount <= 0) return
    const count = doubaoNoiseCount
    const lastEventName = doubaoNoiseLastEvent
    doubaoNoiseCount = 0
    doubaoNoiseLastEvent = ""
    appendTaskEvent({
      type: "raw",
      role: "system",
      text: `[豆包内部状态已折叠 ${count} 条${lastEventName ? `，最近: ${lastEventName}` : ""}]`,
      data: {
        stream: "stderr",
        internalNoise: true,
        noiseGroup: "doubao_im",
        collapsedCount: count,
        ...(lastEventName ? { lastEventName } : {}),
      },
    })
  }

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
      health.markAntigravitySandboxUnavailable(reason)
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

  // OpenCode standalone context injection (verified v2.4.5): reuse the single
  // env computed by task-execution.ts when provided; only compute here if a
  // caller invoked runHeadlessProcess directly without passing it.
  const opencodeContextEnv = input.opencodeContextEnv ?? (await import("./models.js")).buildOpenCodeContextEnv({
    providerId: task.providerId,
    standalone: store.config.providers.opencode?.opencodeStandalone === true,
    enabled: featureEnabled("opencodeContextInjection"),
    modelSnapshot: task.modelSnapshot,
    existing: process.env.OPENCODE_CONFIG_CONTENT,
  })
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
        ...opencodeContextEnv,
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
  const watchdogSettings = resolveWatchdogSettings(store.config.watchdog)
  const watchdog = featureEnabled("taskWatchdog")
    ? createProcessWatchdog(child, {
        mode: watchdogSettings.mode,
        idleTimeoutMs: watchdogSettings.idleTimeoutMs,
        autoKillAfterMs: watchdogSettings.autoKillAfterMs,
        isPaused: () => runtime.pendingApprovals.length > 0,
        files: () => ({
          logFile: path.join(store.paths.logs, `${task.id}.jsonl`),
          taskFile: path.join(store.paths.tasks, `${task.id}.json`),
        }),
        onSignal: (snapshot: WatchdogSignalSnapshot, meta) => {
          void store.appendWatchdogSignal({
            kind: "watchdog_signal",
            at: snapshot.capturedAt,
            taskId: task.id,
            providerId: task.providerId,
            decision: meta.decision,
            mode: meta.mode,
            idleTimeoutMs: meta.idleTimeoutMs,
            autoKillAfterMs: meta.autoKillAfterMs,
            ...snapshot,
          })
        },
        onNotice: async (snapshot: WatchdogSignalSnapshot, meta) => {
          const promptId = randomId("wd")
          await store.updateTask(task.id, (current) => {
            current.watchdogPrompt = {
              id: promptId,
              requestedAt: snapshot.capturedAt,
              idleMs: snapshot.idleMs,
              idleTimeoutMs: meta.idleTimeoutMs,
              autoKillAfterMs: meta.autoKillAfterMs,
              mode: meta.mode,
              snapshot,
            }
          })
          appendTaskEvent({
            type: "status",
            role: "system",
            text: `看门狗：CLI 已 ${Math.round(snapshot.idleMs / 1000)} 秒无输出，进程仍在运行（未自动终止）。请选择继续等待、延长或终止。`,
            data: { kind: "watchdog_notice", promptId, idleMs: snapshot.idleMs, idleTimeoutMs: meta.idleTimeoutMs, autoKillAfterMs: meta.autoKillAfterMs, snapshot },
          })
        },
        onActivity: () => {
          // 输出恢复后清掉残留提示：否则旧提示会留在任务记录里（重启读回），
          // 用户对着旧提示点“终止”会误杀仍在正常输出的 CLI。
          if (!store.getTask(task.id)?.watchdogPrompt) return
          void store.updateTask(task.id, (current) => { current.watchdogPrompt = undefined }).catch(() => undefined)
        },
      })
    : undefined
  if (watchdog) runtime.watchdog = watchdog
  child.stdin?.on("error", () => undefined)

  const handleEvent = (events: ReturnType<ProviderAdapter["parseLine"]>): void => {    for (const event of events) {
      if (event.type === "tool") hadToolCalls = true
      if (event.type === "tool" || (event.type === "message" && event.role === "assistant")) {
        hadSideEffects = true
      }
      if (event.type === "error" && shouldDeferError(event)) {
        // 只有“可能剥离可选参数重试”的 error 才需要挂起：适配器此刻给出的文案
        // （如“不会自动重试”）是终态结论，而本进程随后可能被降级重试。其余错误
        // （限流/配额/鉴权等不可重试）保持原来的即时落盘，不拖慢错误可见性。
        deferredErrorEvents.push(event)
      } else {
        appendTaskEvent(event)
      }
      if (event.data?.kind === "permission_denied") {
        const action = typeof event.data.action === "string" && event.data.action
          ? event.data.action
          : typeof event.data.tool === "string" && event.data.tool
            ? event.data.tool
            : "command"
        const displayName = typeof event.data.displayName === "string" && event.data.displayName
          ? event.data.displayName
          : undefined
        const tool = typeof event.data.tool === "string" && event.data.tool ? event.data.tool : undefined
        const target = typeof event.data.target === "string" && event.data.target
          ? event.data.target
          : typeof event.data.command === "string" && event.data.command
            ? event.data.command
            : undefined
        const suggestedRule = typeof event.data.suggestedRule === "string" && event.data.suggestedRule
          ? event.data.suggestedRule
          : undefined
        const source = event.data.source === "stderr" ? "stderr" : "result"
        recordDenial({
          kind: "permission_denied",
          action,
          ...(displayName ? { displayName } : {}),
          ...(tool ? { tool } : {}),
          ...(target ? { target } : {}),
          ...(suggestedRule ? { suggestedRule } : {}),
          source,
          at: nowIso(),
        })
      }
    }
    if (firstOutput && events.length) {
      firstOutput = false
      const now = Date.now()
      recordMetric(store.paths, "task_first_output", {
        taskId: task.id,
        providerId: task.providerId,
        dispatchToFirstOutputMs: now - Date.parse(task.createdAt),
        runToFirstOutputMs: now - runStartedAt,
      })
      void store.updateTask(task.id, (current) => {
        if (current.status === "running") current.progress = { phase: "working", label: "执行中" }
      })
    }
  }

  const isStructuredJsonLine = (rawLine: string): boolean => {
    const trimmed = rawLine.trim()
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false
    try {
      const parsed = JSON.parse(trimmed) as unknown
      return isRecord(parsed)
    } catch {
      return false
    }
  }

  const drainUsageSamples = (): void => {
    const samples = state.usageSamples ?? []
    if (samples.length <= consumedUsageSamples) return
    for (let index = consumedUsageSamples; index < samples.length; index += 1) {
      usageAccumulator.add(samples[index])
    }
    consumedUsageSamples = samples.length
    const summary = usageAccumulator.snapshot()
    task.usage = summary
    store.updateTaskUsageDebounced(task.id, summary)
  }

  const handleStdout = (line: string): void => {
    if (!line.trim()) return
    const detectedApproval =
      keepStdinOpen && !(adapter.outputFormat === "ndjson" && isStructuredJsonLine(line))
        ? detectApprovalPrompt(line)
        : null
    let events
    try {
      events = adapter.parseLine(line, state)
    } catch (error) {
      events = [{ type: "raw" as const, role: "system" as const, text: truncateBytes(line, 32 * 1024), data: { parseError: formatError(error) } }]
    }
    // Usage frames bypass the event coalescer entirely so high-frequency
    // message/raw batching can never drop token counters.
    drainUsageSamples()
    if (state.sessionId && !sessionRecorded) {
      sessionRecorded = true
      void store.updateTask(task.id, (current) => {
        current.providerSessionId = state.sessionId
      })
    }
    handleEvent(events)
    if (detectedApproval) requestApproval(store, task.id, runtime, detectedApproval)
    if (state.sawResult) {
      void store.updateTask(task.id, (current) => {
        if (current.status === "running") current.progress = { phase: "finishing", label: "收尾中" }
      })
    }
  }

  child.stdout?.setEncoding("utf8")
  child.stderr?.setEncoding("utf8")
  child.stdout?.on("data", (chunk: string) => {
    watchdog?.touch(Buffer.byteLength(chunk, "utf8"))
    for (const line of stdoutSplitter.push(chunk)) handleStdout(line)
  })
  child.stderr?.on("data", (chunk: string) => {
    watchdog?.touch(Buffer.byteLength(chunk, "utf8"))
    stderrTail = truncateBytes(stderrTail + chunk, 64 * 1024)
    for (const line of stderrSplitter.push(chunk)) {
      if (!line.trim()) continue
      if (task.providerId === "doubao") {
        const noise = classifyDoubaoInternalNoise(line)
        if (noise.isNoise) {
          doubaoNoiseCount += 1
          doubaoNoiseLastEvent = noise.eventName ?? doubaoNoiseLastEvent
          continue
        }
      }
      flushDoubaoNoise()
      appendTaskEvent({
        type: "raw",
        role: "system",
        text: truncateBytes(line, 32 * 1024),
        data: { stream: "stderr" },
      })
      if (task.providerId === "antigravity") handleAntigravityStderr(line)
      const detectedApproval = keepStdinOpen ? detectApprovalPrompt(line) : null
      if (detectedApproval) requestApproval(store, task.id, runtime, detectedApproval)
    }
  })

  if (stdin !== undefined) {
    child.stdin?.end(stdin, "utf8")
  } else if (!keepStdinOpen) {
    child.stdin?.end()
  }

  let suppressDeferredFlush = false
  try {
  const outcome = await waitForProcess(child, watchdog)
  runtime.watchdog = undefined
  runtime.pendingApprovals = []
  for (const line of stdoutSplitter.flush()) handleStdout(line)
  for (const line of stderrSplitter.flush()) {
    if (!line.trim()) continue
    if (task.providerId === "doubao") {
      const noise = classifyDoubaoInternalNoise(line)
      if (noise.isNoise) {
        doubaoNoiseCount += 1
        doubaoNoiseLastEvent = noise.eventName ?? doubaoNoiseLastEvent
        continue
      }
    }
    flushDoubaoNoise()
    appendTaskEvent({ type: "raw", role: "system", text: truncateBytes(line, 32 * 1024), data: { stream: "stderr" } })
    if (task.providerId === "antigravity") handleAntigravityStderr(line)
  }
  flushDoubaoNoise()
  eventSink.close()

  if (outcome.timedOut) {
    appendTaskEvent({
      type: "status",
      role: "system",
      text: outcome.cleanupError
        ? `看门狗：进程组清理异常（可能存在残留进程：${outcome.cleanupError}）；已保留日志与现场。`
        : outcome.watchdogReason === "user"
          ? "看门狗：用户确认终止进程组；已保留完整日志与现场（不承诺 checkpoint/resume，仅支持 CLI 原生 resume 或换 CLI/重开）。"
          : "看门狗：CLI 长时无输出，已由自动模式/硬上限终止进程组；已保留半截输出与现场。",
      data: {
        kind: "watchdog_timeout",
        idleTimeoutMs: watchdogSettings.idleTimeoutMs,
        autoKillAfterMs: watchdogSettings.autoKillAfterMs,
        mode: watchdogSettings.mode,
        reason: outcome.watchdogReason ?? "auto",
        cleanupError: outcome.cleanupError,
      },
    })
  }

  if (runtime.interruptReason) {
    task.usage = usageAccumulator.finalize("interrupted")
    flushDeferredErrors()
    await finalizeInterrupted(task, runtime)
    return { deferredRetry: false, failureText: "" }
  }
  if (runtime.cancelRequested) {
    task.usage = usageAccumulator.finalize("cancelled")
    flushDeferredErrors()
    await finalizeCancelled(task, runtime, runtime.cancelReason ?? "任务已取消", outcome.code)
    return { deferredRetry: false, failureText: "" }
  }
  if (task.status === "interrupted" || task.status === "cancelled") {
    flushDeferredErrors()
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
  if (!failure && !resultText && denialCount > 0) {
    const tools = permissionDenials.map((item) => item.tool ?? item.action).join(", ")
    failure = `headless 权限被拒且无产出（${denialCount} 项：${tools}）`
  }
  if (task.providerId === "antigravity") {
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
  let verifiedWorktreeChanges = false
  if (!failure && !resultText) {
    const changedFiles = (task.mode === "edit" && task.worktreePath)
      ? await listWorktreeChangedFiles(task.worktreePath).catch(() => [])
      : []
    verifiedWorktreeChanges = changedFiles.length > 0
    if (task.mode !== "edit" || (!verifiedWorktreeChanges && !hadToolCalls)) {
      failure = "CLI 以退出码 0 结束，但未返回任何有效输出且无已验证副作用（empty_output_exit_zero）"
      state.cliError = state.cliError ?? {
        message: failure,
        code: "empty_output_exit_zero",
        category: "process_error",
        retryable: false,
      }
    }
  }
  const succeeded = !failure
  const categoryAllowsArgRetry =
    outcome.code !== 3221225786 &&
    !/0xC000013A|3221225786/.test(`${failure}\n${stderrTail}`) &&
    (!state.cliError?.category || state.cliError.category === "unknown" || state.cliError.category === "process_error")
  if (
    !succeeded &&
    allowArgRetry &&
    !hadSideEffects &&
    categoryAllowsArgRetry &&
    isRetryableStartupArgError(`${failure}\n${stderrTail}`)
  ) {
    // 这次失败只是“参数被拒”，马上会剥离可选参数重试一次；把适配器给的终态
    // 结论（如“不会自动重试”“CLI 调用失败”）从回传文案里去掉，交给调用方按
    // 重试事实措辞，避免同一次运行先宣告失败又自动重试。
    // P2-8：全局剥离“CLI 调用失败”及相邻分隔符，覆盖 `HTTP 4xx/5xx · CLI 调用
    // 失败：...` 这类非行首出现，而不是只锚定行首。
    const rejectionText = failure
      .replace(/\s*[·•]\s*不会自动重试/g, "")
      .replace(/\s*[·•]\s*CLI\s*调用失败\s*[:：]?\s*/g, " · ")
      .replace(/CLI\s*调用失败\s*[:：]?\s*/g, "")
      .replace(/(?:\s*[·•]\s*)+/g, " · ")
      .replace(/^\s*[·•]\s*/, "")
      .replace(/\s*[·•]\s*$/, "")
      .trim() || failure
    // 首轮触发降级重试：首轮 error 事件不落盘，交由 startup_arg_rejected 留痕，
    // 避免既宣告终态失败又自动重试的自相矛盾文案。
    suppressDeferredFlush = true
    return { deferredRetry: true, failureText: failure, rejectionText }
  }
  const result = resultText || (succeeded ? "编辑任务已完成（检测到文件/工具变更，CLI 未返回总结文本）。" : "")
  // 到这里已确认本次不会触发降级重试：把挂起的 error 事件按产生顺序补写，
  // 与最终任务状态保持一致（终态失败时仍由下面的去重逻辑合并同文案事件）。
  flushDeferredErrors()

  const error = failure
    ? `${failure}${stderrTail.trim() ? `\n${truncateBytes(stderrTail.trim(), 4000)}` : ""}`
    : undefined
  const finalUsage = usageAccumulator.finalize(succeeded ? "completed" : "failed")

  if (succeeded && task.mode === "edit" && task.worktreePath) {
    await recordCrossModifiedFiles(store, task).catch(() => undefined)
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
    const errorText = truncateBytes(error, 8000)
    const last = task.events.at(-1)
    if (!last || last.type !== "error" || last.text !== errorText) {
      appendTaskEvent({
        type: "error",
        role: "system",
        text: errorText,
        data: { exitCode: outcome.code, signal: outcome.signal },
        cliError: state.cliError,
      })
    }
  }
  await store.updateTask(
    task.id,
    (current) => {
      current.status = succeeded ? "succeeded" : "failed"
      current.finishedAt = nowIso()
      current.exitCode = outcome.code ?? undefined
      current.result = result ? truncateBytes(result, 512 * 1024) : undefined
      current.resultTruncated = result ? Buffer.byteLength(result, "utf8") > 512 * 1024 : undefined
      current.error = error ? truncateBytes(error, 8000) : undefined
      current.progress = { phase: "done", label: succeeded ? "已完成" : "失败" }
      current.pendingApprovals = undefined
      current.watchdogPrompt = undefined
      if (outcome.watchdogTerminated) current.watchdogTerminated = true
      if (denialCount > 0) current.permissionDenials = [...permissionDenials]
      if (state.sessionId) current.providerSessionId = state.sessionId
      current.usage = finalUsage
      if (state.usage) {
        const lastStatus = [...current.events].reverse().find((event) => event.type === "status")
        if (lastStatus) lastStatus.data = { ...lastStatus.data, usage: state.usage }
      }
    },
    true,
  )
  store.recomputeRunStatus(task.runId)
  await store.flushTask(task.id)

  if (succeeded) {
    void health.probeProvider(task.providerId, { force: false }).catch(() => undefined)
  }
  return { deferredRetry: false, failureText: failure }
  } catch (error) {
    // P2-6：waitForProcess 抛错或后续处理异常退出时，try/finally 确保挂起的
    // error 事件不静默丢弃。注意：触发降级重试时首轮 error 事件刻意不落盘，
    // 由 task-execution 的 startup_arg_rejected 事件留痕（suppressDeferredFlush）。
    if (!suppressDeferredFlush) flushDeferredErrors()
    throw error
  } finally {
    runtime.watchdog = undefined
    runtime.pendingApprovals = []
    try { eventSink.close() } catch { /* ignore */ }
    if (!suppressDeferredFlush) flushDeferredErrors()
  }
}
