import { spawn, type ChildProcess } from "node:child_process"
import type { PermissionDenial, TeamTask } from "../shared/types.js"
import { isQoderSdkWorkerRemoved, isRetryableStartupArgError } from "../shared/capabilities.js"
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
import { formatError, isRecord, nowIso, truncateBytes } from "./util.js"
import { createProcessWatchdog, formatProcessFailure, waitForProcess, watchdogIdleTimeoutMs } from "./watchdog.js"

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
  finalizeInterrupted: (task: TeamTask, runtime: TaskRuntime) => Promise<void>
  finalizeCancelled: (task: TeamTask, runtime: TaskRuntime, reason: string | undefined, exitCode?: number | null) => Promise<void>
}): Promise<{ deferredRetry: boolean; failureText: string }> {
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
    finalizeInterrupted,
    finalizeCancelled,
  } = input

  const state = createParseState()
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
  const permissionDenials: PermissionDenial[] = []
  const denialByKey = new Map<string, PermissionDenial>()
  const eventSink = createTaskEventSink((event) => {
    store.appendEvent(
      task.id,
      unrestricted ? { ...event, data: { ...event.data, unrestricted: true } } : event,
    )
  }, featureEnabled("eventFrameCoalesce"))
  const appendTaskEvent = (event: Parameters<Store["appendEvent"]>[1]): void => eventSink.push(event)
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
      if (event.type === "tool") hadToolCalls = true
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
    watchdog?.touch()
    for (const line of stdoutSplitter.push(chunk)) handleStdout(line)
  })
  child.stderr?.on("data", (chunk: string) => {
    watchdog?.touch()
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

  const outcome = await waitForProcess(child, watchdog)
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
      text: "看门狗：CLI 长时无输出，已终止进程组；已保留半截输出。",
      data: { kind: "watchdog_timeout", idleTimeoutMs: watchdogIdleTimeoutMs(), cleanupError: outcome.cleanupError },
    })
  }

  if (runtime.interruptReason) {
    await finalizeInterrupted(task, runtime)
    return { deferredRetry: false, failureText: "" }
  }
  if (runtime.cancelRequested) {
    await finalizeCancelled(task, runtime, runtime.cancelReason ?? "任务已取消", outcome.code)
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
    return { deferredRetry: true, failureText: failure }
  }
  const result = resultText || (succeeded ? "编辑任务已完成（检测到文件/工具变更，CLI 未返回总结文本）。" : "")
  const error = failure
    ? `${failure}${stderrTail.trim() ? `\n${truncateBytes(stderrTail.trim(), 4000)}` : ""}`
    : undefined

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
    appendTaskEvent({
      type: "error",
      role: "system",
      text: truncateBytes(error, 8000),
      data: { exitCode: outcome.code, signal: outcome.signal },
      cliError: state.cliError,
    })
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
      if (denialCount > 0) current.permissionDenials = [...permissionDenials]
      if (state.sessionId) current.providerSessionId = state.sessionId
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
}
