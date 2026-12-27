import type { CliInvocationError, ProviderConfig, TaskEvent, TaskMode } from "../shared/types.js"
import type { UsageSample, UsageSampleKind } from "../shared/usage.js"
import { isUsageVerifiedProvider } from "../shared/usage.js"
import { describeCliError, parseCliInvocationError } from "../shared/cli-error.js"
import type { ParamDegradation } from "../shared/capabilities.js"
import { isRecord, oneLine, truncateBytes } from "../server/util.js"

export { isRecord, truncateBytes } from "../server/util.js"

export interface AntigravityInvocationOptions {
  /** 已解析的会话模式；缺省时按 mode/sandboxAvailable 推导 */
  sessionMode?: "plan" | "auto" | "accept-edits"
  sandboxAvailable?: boolean | "probe"
  sessionSettingsPath?: string
  disableSlashCommands?: boolean
  printTimeoutMs?: number
  /** 仅当 unrestricted 门禁全部满足时由 tasks.ts 设为 true */
  unrestricted?: boolean
  /** 零副作用空 stderr exit 1 单次重试标志（位于 -p 之前） */
  noServer?: boolean
}

export interface InvocationInput {
  provider: ProviderConfig
  prompt: string
  mode: TaskMode
  model: string
  reasoningEffort?: string
  contextWindow?: string
  resumeSessionId?: string
  preferContinue?: boolean
  addDirs: string[]
  pluginDirs: string[]
  antigravity?: AntigravityInvocationOptions
  /** CLI 实际版本号，用于能力矩阵里带版本的差异判断。 */
  providerVersion?: string
  /** 为 true 时跳过可选增强参数（启动参数被拒后的两级回退重试轮次）。 */
  stripOptionalParams?: boolean
  /** OpenCode standalone 已通过 OPENCODE_CONFIG_CONTENT 注入任务级上下文，不记降级。 */
  opencodeContextInjected?: boolean
  /** OpenCode daemon pool lease URL; when set (and not standalone), use `--server <url>`. */
  opencodeServerUrl?: string
}

export interface Invocation {
  command: string
  args: string[]
  stdin?: string
  resumeMode: "native" | "context" | "none"
  /** 实际发生的参数降级明细；零降级时不设置该属性。 */
  degradedParams?: ParamDegradation[]
}

export interface ParsedEvent {
  type: TaskEvent["type"]
  role?: TaskEvent["role"]
  text: string
  data?: Record<string, unknown>
  /** Structured CLI failure; present only for error events that carried one. */
  cliError?: CliInvocationError
}

export interface ParseState {
  sessionId?: string
  lastAssistantText?: string
  resultText?: string
  errorText?: string
  /** Structured failure of the current run (never retried automatically). */
  cliError?: CliInvocationError
  usage?: Record<string, unknown>
  /** Real stream usage samples extracted by the adapter (fed directly to UsageAccumulator). */
  usageSamples: UsageSample[]
  /** Attempt number of the current invocation; part of the usage dedupe key. */
  attempt: number
  /** Unique id of this CLI invocation; part of the usage dedupe key. */
  invocationId: string
  sawResult: boolean
  outputText: string[]
  /** 从 init 事件记录的真实权限模式（反映 toolPermission，不是 --mode） */
  permissionMode?: string
  /** 最近一条解析到的步骤类型（如 init / agent_response / tool / result） */
  lastStepType?: string
  /** 已解析到的合法 JSON 事件总数 */
  eventCount?: number
}

export interface ParseStateOptions {
  attempt?: number
  invocationId?: string
}

export function createParseState(options?: ParseStateOptions): ParseState {
  return {
    sawResult: false,
    outputText: [],
    usageSamples: [],
    attempt: options?.attempt ?? 1,
    invocationId: options?.invocationId ?? "default",
    eventCount: 0,
  }
}

export interface ExtractedUsageCounts {
  input: number
  cacheRead: number
  cacheCreation: number
  output: number
  reasoning?: number
}

function finiteCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** Extract snake_case token fields (qoder / codebuddy usage objects). */
export function extractSnakeUsage(value: unknown): ExtractedUsageCounts | undefined {
  if (!isRecord(value)) return undefined
  const keys = ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]
  const hasRecognized = keys.some((key) => finiteCount(value[key]) !== undefined)
  if (!hasRecognized) return undefined
  return {
    input: finiteCount(value.input_tokens) ?? 0,
    cacheRead: finiteCount(value.cache_read_input_tokens) ?? 0,
    cacheCreation: finiteCount(value.cache_creation_input_tokens) ?? 0,
    output: finiteCount(value.output_tokens) ?? 0,
  }
}

/**
 * Record a verified-provider usage sample. Unverified providers and doubao
 * never produce samples (they remain `unreported`), so no fields are guessed.
 */
export function recordUsageSample(
  state: ParseState,
  providerId: string,
  source: string,
  kind: UsageSampleKind,
  counts: ExtractedUsageCounts,
): void {
  if (!isUsageVerifiedProvider(providerId)) return
  if (!state.usageSamples) state.usageSamples = []
  state.usageSamples.push({
    attempt: Number.isInteger(state.attempt) && state.attempt > 0 ? state.attempt : 1,
    invocationId: state.invocationId || "default",
    providerId,
    source,
    kind,
    input: counts.input,
    cacheRead: counts.cacheRead,
    cacheCreation: counts.cacheCreation,
    output: counts.output,
    ...(counts.reasoning !== undefined ? { reasoning: counts.reasoning } : {}),
  })
}

export interface ProviderAdapter {
  id: string
  supportsResume: boolean
  supportsContinue: boolean
  outputFormat: "text" | "ndjson"
  build(input: InvocationInput): Invocation
  parseLine(line: string, state: ParseState): ParsedEvent[]
}

/**
 * Read-only, declarative health metadata for a provider, colocated with its
 * adapter (v0.26.0 Stage 3 Layer 3). The live probe remains authoritative in
 * `src/server/health.ts`; these profiles are additive wiring hints only.
 */
export interface ProviderHealthProfile {
  providerId: string
  executable: string
  versionProbe: string[]
  authProbe: string[]
  updateSource: "npm" | "pypi" | "github" | "vendor" | "winget" | "none"
  /** Static notes surfaced by health diagnostics (never credentials). */
  notes: string
}

export const MAX_PARSED_TEXT = 64 * 1024 - 1024
const MAX_OUTPUT_LINES = 200
const MAX_OUTPUT_LINE_BYTES = 8 * 1024

export function pushOutputText(state: ParseState, line: string): void {
  state.outputText.push(truncateBytes(line, MAX_OUTPUT_LINE_BYTES))
  if (state.outputText.length > MAX_OUTPUT_LINES) {
    state.outputText.splice(0, state.outputText.length - MAX_OUTPUT_LINES)
  }
}

export function text(value: unknown): string {
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return ""
}

export function contentText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts: string[] = []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (typeof block.text === "string") parts.push(block.text)
    else if (typeof block.content === "string") parts.push(block.content)
    else if (block.type === "tool_result") {
      const inner = contentText(block.content)
      if (inner) parts.push(inner)
    }
  }
  return parts.join("\n")
}

export function extractText(value: Record<string, unknown>): string {
  const direct = text(value.text) || text(value.delta && isRecord(value.delta) ? value.delta.text : "")
  if (direct) return direct
  if (typeof value.content === "string") return value.content
  if (Array.isArray(value.content)) {
    const joined = contentText(value.content)
    if (joined) return joined
  }
  if (isRecord(value.message)) {
    if (typeof value.message.content === "string") return value.message.content
    const joined = contentText(value.message.content)
    if (joined) return joined
  }
  if (isRecord(value.part)) {
    const inner = extractText(value.part)
    if (inner) return inner
  }
  if (isRecord(value.item)) {
    const inner = extractText(value.item)
    if (inner) return inner
  }
  if (Array.isArray(value.choices)) {
    const first = value.choices[0]
    if (isRecord(first) && isRecord(first.message)) {
      return contentText(first.message.content) || text(first.message.content)
    }
  }
  return ""
}

export function sessionIdOf(value: Record<string, unknown>): string | undefined {
  const candidates = [
    value.session_id,
    value.sessionId,
    value.sessionID,
    value.thread_id,
    value.threadId,
    value.threadID,
    value.conversation_id,
    value.conversationId,
    value.conversationID,
    value.chat_id,
    value.chatId,
    value.chatID,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim().slice(0, 200)
  }
  for (const key of ["session", "thread", "conversation"]) {
    const nested = value[key]
    if (isRecord(nested) && typeof nested.id === "string" && nested.id.trim()) return nested.id.trim().slice(0, 200)
  }
  return undefined
}

export function toolEvent(name: string, input: unknown): ParsedEvent {
  const safeName = oneLine(name || "tool", 120)
  let inputText = ""
  try {
    inputText = truncateBytes(JSON.stringify(input ?? {}), 4000)
  } catch {
    inputText = "[unserializable input]"
  }
  return {
    type: "tool",
    role: "assistant",
    text: `工具调用: ${safeName}${inputText && inputText !== "{}" ? ` ${inputText}` : ""}`,
    data: { name: safeName, input: input ?? null },
  }
}

export function errorEvent(message: string, data?: Record<string, unknown>, cliError?: CliInvocationError): ParsedEvent {
  return { type: "error", role: "system", text: truncateBytes(message, MAX_PARSED_TEXT), data, cliError }
}

export function rawEvent(value: Record<string, unknown>, providerId: string): ParsedEvent {
  let serialized = ""
  try {
    serialized = JSON.stringify(value)
  } catch {
    serialized = "[unserializable]"
  }
  return {
    type: "raw",
    role: "system",
    text: truncateBytes(serialized, MAX_PARSED_TEXT),
    data: { provider: providerId, rawType: typeof value.type === "string" ? value.type : "unknown", raw: value },
  }
}

export function messageEvent(value: Record<string, unknown>, role: TaskEvent["role"] = "assistant"): ParsedEvent | null {
  const body = extractText(value)
  if (!body.trim()) return null
  return { type: "message", role, text: truncateBytes(body, MAX_PARSED_TEXT) }
}

export function recordSession(value: Record<string, unknown>, state: ParseState): void {
  const sessionId = sessionIdOf(value)
  if (sessionId) state.sessionId = sessionId
}

export function handleCommonResult(value: Record<string, unknown>, state: ParseState, providerId: string): ParsedEvent[] | null {
  const type = typeof value.type === "string" ? value.type.toLowerCase() : ""
  if (
    type === "error" ||
    type === "failed" ||
    type === "failure" ||
    type.endsWith(".error") ||
    type.endsWith(".failed") ||
    value.is_error === true ||
    value.isError === true
  ) {
    // Structured payloads (OpenCode 429, provider quota errors…) must keep their
    // real reason: message / type / status / retryAfterMs, never headers or
    // credentials. Unstructured payloads keep the legacy text extraction.
    // With `adapter.structuredErrors` off only the basic text extraction runs;
    // the failure is still terminal (no retry, no silent model switch).
    const cliError = parseCliInvocationError(value)
    // OpenCode 2.6.7 / AI SDK frames carry the readable reason under
    // `error.data.message` (`{ type: "error", error: { name, data } }`). Only that
    // single whitelisted field is read here — headers, credentials, the request
    // object and the raw response body are never copied.
    const structuredDataText =
      isRecord(value.error) && isRecord(value.error.data)
        ? truncateBytes(text(value.error.data.message), MAX_PARSED_TEXT)
        : ""
    const errorsArrayText = Array.isArray(value.errors) ? value.errors.map(text).filter(Boolean).join("; ") : ""
    const message =
      (cliError ? describeCliError(cliError) : "") ||
      errorsArrayText ||
      structuredDataText ||
      extractText(value) ||
      text(value.result) ||
      (isRecord(value.result) ? extractText(value.result) : "") ||
      text(value.error) ||
      (isRecord(value.error) ? extractText(value.error) : "") ||
      text(value.message) ||
      "CLI 报告错误"
    state.errorText = truncateBytes(message, 8000)
    // A quota/rate-limit failure is terminal for this run: never retried here
    // and never worked around by silently switching the configured model.
    state.cliError = cliError
    return [errorEvent(message, { provider: providerId, rawType: type }, cliError)]
  }
  return null
}

const CLAUDE_COMPAT_LABELS: Record<string, string> = {
  claude: "Claude",
  qoder: "Qoder",
  doubao: "豆包",
}

export function claudeCompatibleParse(line: string, state: ParseState, providerId: string): ParsedEvent[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    pushOutputText(state, line)
    return [{ type: "raw", role: "system", text: truncateBytes(line, MAX_PARSED_TEXT) }]
  }
  if (!isRecord(parsed)) return [{ type: "raw", role: "system", text: truncateBytes(line, MAX_PARSED_TEXT) }]
  recordSession(parsed, state)
  const common = handleCommonResult(parsed, state, providerId)
  if (common) return common
  const labelPrefix = CLAUDE_COMPAT_LABELS[providerId] ?? providerId
  const type = typeof parsed.type === "string" ? parsed.type : ""
  if (type === "system") {
    const subtype = typeof parsed.subtype === "string" ? parsed.subtype : ""
    if (subtype === "usage_update") {
      const usageSource = isRecord(parsed.usage)
        ? parsed.usage
        : isRecord(parsed.data) && isRecord(parsed.data.usage)
          ? parsed.data.usage
          : parsed
      const counts = extractSnakeUsage(usageSource)
      if (counts) recordUsageSample(state, providerId, "system.usage_update", "cumulative", counts)
    }
    const label =
      typeof parsed.subtype === "string" && parsed.subtype === "init"
        ? `${labelPrefix} 会话已初始化`
        : `${labelPrefix} 系统事件`
    return [{ type: "status", role: "system", text: label, data: { rawType: type, subtype: parsed.subtype } }]
  }
  if (type === "assistant" && isRecord(parsed.message)) {
    if (isRecord(parsed.message.usage)) {
      const counts = extractSnakeUsage(parsed.message.usage)
      if (counts) recordUsageSample(state, providerId, "assistant.message.usage", "cumulative", counts)
    }
    const blocks = Array.isArray(parsed.message.content) ? parsed.message.content : []
    const events: ParsedEvent[] = []
    const texts: string[] = []
    for (const block of blocks) {
      if (!isRecord(block)) continue
      if (block.type === "text" && typeof block.text === "string") texts.push(block.text)
      else if (block.type === "tool_use") {
        events.push(toolEvent(typeof block.name === "string" ? block.name : "tool", block.input))
      } else if (block.type === "thinking" || block.type === "redacted_thinking") {
        events.push({ type: "raw", role: "assistant", text: "[thinking]", data: { rawType: "thinking" } })
      }
    }
    if (texts.length) {
      const joined = truncateBytes(texts.join("\n"), MAX_PARSED_TEXT)
      state.lastAssistantText = joined
      events.unshift({ type: "message", role: "assistant", text: joined })
    }
    return events
  }
  if (type === "user" && isRecord(parsed.message)) {
    const blocks = Array.isArray(parsed.message.content) ? parsed.message.content : []
    const events: ParsedEvent[] = []
    for (const block of blocks) {
      if (!isRecord(block)) continue
      if (block.type === "tool_result") {
        const body = contentText(block.content) || (typeof block.content === "string" ? block.content : "")
        events.push({
          type: "tool",
          role: "tool",
          text: truncateBytes(body || "[tool result]", MAX_PARSED_TEXT),
          data: { isError: block.is_error === true },
        })
      }
    }
    return events
  }
  if (type === "result") {
    state.sawResult = true
    const body =
      text(parsed.result) ||
      (isRecord(parsed.result) ? extractText(parsed.result) : "") ||
      extractText(parsed)
    if (body) state.resultText = truncateBytes(body, MAX_PARSED_TEXT)
    if (isRecord(parsed.usage)) {
      state.usage = parsed.usage
      const counts = extractSnakeUsage(parsed.usage)
      if (counts) recordUsageSample(state, providerId, "result.usage", "final", counts)
    }
    const events: ParsedEvent[] = []
    if (Array.isArray(parsed.permission_denials) && parsed.permission_denials.length > 0) {
      events.push({
        type: "status",
        role: "system",
        text: `${labelPrefix} 权限限制：${parsed.permission_denials.length} 次工具调用被拒绝`,
        data: { kind: "permission_denied", source: "result", denials: parsed.permission_denials },
      })
    }
    events.push(
      body
        ? { type: "result", role: "assistant", text: state.resultText ?? body, data: { subtype: parsed.subtype, usage: parsed.usage } }
        : { type: "status", role: "system", text: `${labelPrefix} 回合结束`, data: { subtype: parsed.subtype } },
    )
    return events
  }
  if (type === "stream_event" && isRecord(parsed.event)) {
    const inner = parsed.event
    if (isRecord(inner.delta) && typeof inner.delta.text === "string" && inner.delta.text) {
      state.lastAssistantText = truncateBytes((state.lastAssistantText ?? "") + inner.delta.text, MAX_PARSED_TEXT)
      return [{ type: "message", role: "assistant", text: truncateBytes(inner.delta.text, MAX_PARSED_TEXT) }]
    }
    return []
  }
  const message = messageEvent(parsed)
  return message ? [message] : [rawEvent(parsed, providerId)]
}

export function claudeParse(line: string, state: ParseState): ParsedEvent[] {
  return claudeCompatibleParse(line, state, "claude")
}

export function genericParse(line: string, state: ParseState, providerId: string): ParsedEvent[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    pushOutputText(state, line)
    return [{ type: "raw", role: "system", text: truncateBytes(line, MAX_PARSED_TEXT) }]
  }
  if (!isRecord(parsed)) return [{ type: "raw", role: "system", text: truncateBytes(line, MAX_PARSED_TEXT) }]
  recordSession(parsed, state)
  const common = handleCommonResult(parsed, state, providerId)
  if (common) return common
  const type = typeof parsed.type === "string" ? parsed.type : ""
  if (type === "assistant" && isRecord(parsed.message)) {
    if (isRecord(parsed.message.usage)) {
      const counts = extractSnakeUsage(parsed.message.usage)
      if (counts) recordUsageSample(state, providerId, "assistant.message.usage", "cumulative", counts)
    }
    return claudeParse(line, state)
  }
  if (type === "result" || type === "final" || type === "task_result") {
    state.sawResult = true
    if (isRecord(parsed.usage)) {
      state.usage = parsed.usage
      const counts = extractSnakeUsage(parsed.usage)
      if (counts) recordUsageSample(state, providerId, "result.usage", "final", counts)
    }
    const body = text(parsed.result) || text(parsed.response) || extractText(parsed)
    if (body) {
      state.resultText = truncateBytes(body, MAX_PARSED_TEXT)
      return [{ type: "result", role: "assistant", text: state.resultText, data: { rawType: type } }]
    }
    return [{ type: "status", role: "system", text: "回合结束", data: { rawType: type } }]
  }
  if (type === "message" || type === "assistant_message") {
    const role: TaskEvent["role"] = parsed.role === "user" ? "user" : "assistant"
    const message = messageEvent(parsed, role)
    if (message) {
      if (role === "assistant") state.lastAssistantText = message.text
      return [message]
    }
  }
  if (type === "tool_call" || type === "tool_use" || type === "tool_result") {
    if (type === "tool_result") {
      const body = extractText(parsed)
      return [{ type: "tool", role: "tool", text: truncateBytes(body || "[tool result]", MAX_PARSED_TEXT) }]
    }
    const name = text(parsed.name) || (isRecord(parsed.tool) ? text(parsed.tool.name) : "") || "tool"
    const input = parsed.input ?? parsed.arguments ?? parsed.args ?? (isRecord(parsed.tool) ? parsed.tool.input : {})
    return [toolEvent(name, input)]
  }
  if (type === "init" || type === "system") {
    if (type === "system" && providerId === "codebuddy" && parsed.subtype === "usage_update") {
      const meta = isRecord(parsed._meta) ? parsed._meta : undefined
      const turnUsage = meta && isRecord(meta["codebuddy.ai/turnUsage"])
        ? meta["codebuddy.ai/turnUsage"]
        : undefined
      const total = turnUsage && isRecord(turnUsage.total) ? turnUsage.total : undefined
      const usageSource = total && isRecord(total.usage)
        ? total.usage
        : isRecord(parsed.usage)
          ? parsed.usage
          : undefined
      const counts = extractSnakeUsage(usageSource)
      if (counts) recordUsageSample(state, "codebuddy", "system.usage_update", "cumulative", counts)
    }
    return [{ type: "status", role: "system", text: "CLI 会话已初始化", data: { rawType: type } }]
  }
  const message = messageEvent(parsed)
  if (message) {
    state.lastAssistantText = message.text
    return [message]
  }
  return [rawEvent(parsed, providerId)]
}

export function textParse(line: string, state: ParseState): ParsedEvent[] {
  if (!line.trim()) return []
  pushOutputText(state, line)
  state.lastAssistantText = truncateBytes(state.outputText.join("\n"), MAX_PARSED_TEXT)
  return [{ type: "message", role: "assistant", text: truncateBytes(line, MAX_PARSED_TEXT) }]
}

/** 仅在有降级时挂上 degradedParams，保持零降级时数据结构干净。 */
export function attachDegradedParams(invocation: Invocation, degradations: ParamDegradation[]): Invocation {
  if (degradations.length > 0) invocation.degradedParams = degradations
  return invocation
}

/**
 * V20: only a non-empty, bounded session id without control characters counts
 * as a valid native resume target. Anything else must never fall back to
 * `-c` / `--continue` (which could resume an unrelated session in the same cwd).
 */
export function validResumeSessionId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 512 || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined
  return trimmed
}

/** V21: append a positional prompt with `--` delimiter when required. */
export function pushPositionalPrompt(args: string[], prompt: string, delimiter: boolean): void {
  if (delimiter) args.push("--")
  args.push(prompt)
}
