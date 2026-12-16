import type { CliInvocationError, ProviderConfig, TaskEvent, TaskMode } from "../shared/types.js"
import { describeCliError, parseCliInvocationError } from "../shared/cli-error.js"
import { providerCatalogEntry } from "../shared/providers.js"
import { modelEffortSuffix, qoderContextWindowArg, resolveContextDegradation, resolveEffortDegradation, type ParamDegradation } from "../shared/capabilities.js"
import { featureEnabled } from "./features.js"
import { isRecord, oneLine, truncateBytes } from "./util.js"

export interface AntigravityInvocationOptions {
  /** 已解析的会话模式；缺省时按 mode/sandboxAvailable 推导 */
  sessionMode?: "plan" | "auto" | "accept-edits"
  sandboxAvailable?: boolean | "probe"
  sessionSettingsPath?: string
  disableSlashCommands?: boolean
  printTimeoutMs?: number
  /** 仅当 unrestricted 门禁全部满足时由 tasks.ts 设为 true */
  unrestricted?: boolean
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
  sawResult: boolean
  outputText: string[]
  /** 从 init 事件记录的真实权限模式（反映 toolPermission，不是 --mode） */
  permissionMode?: string
}

export function createParseState(): ParseState {
  return { sawResult: false, outputText: [] }
}

export interface ProviderAdapter {
  id: string
  supportsResume: boolean
  supportsContinue: boolean
  outputFormat: "text" | "ndjson"
  build(input: InvocationInput): Invocation
  parseLine(line: string, state: ParseState): ParsedEvent[]
}

const MAX_PARSED_TEXT = 64 * 1024 - 1024
const MAX_OUTPUT_LINES = 200
const MAX_OUTPUT_LINE_BYTES = 8 * 1024

function pushOutputText(state: ParseState, line: string): void {
  state.outputText.push(truncateBytes(line, MAX_OUTPUT_LINE_BYTES))
  if (state.outputText.length > MAX_OUTPUT_LINES) {
    state.outputText.splice(0, state.outputText.length - MAX_OUTPUT_LINES)
  }
}

function text(value: unknown): string {
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return ""
}

function contentText(content: unknown): string {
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

function extractText(value: Record<string, unknown>): string {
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

function sessionIdOf(value: Record<string, unknown>): string | undefined {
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

function toolEvent(name: string, input: unknown): ParsedEvent {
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

function errorEvent(message: string, data?: Record<string, unknown>, cliError?: CliInvocationError): ParsedEvent {
  return { type: "error", role: "system", text: truncateBytes(message, MAX_PARSED_TEXT), data, cliError }
}

function rawEvent(value: Record<string, unknown>, providerId: string): ParsedEvent {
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

function messageEvent(value: Record<string, unknown>, role: TaskEvent["role"] = "assistant"): ParsedEvent | null {
  const body = extractText(value)
  if (!body.trim()) return null
  return { type: "message", role, text: truncateBytes(body, MAX_PARSED_TEXT) }
}

function recordSession(value: Record<string, unknown>, state: ParseState): void {
  const sessionId = sessionIdOf(value)
  if (sessionId) state.sessionId = sessionId
}

function handleCommonResult(value: Record<string, unknown>, state: ParseState, providerId: string): ParsedEvent[] | null {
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
    const cliError = featureEnabled("adapterStructuredErrors") ? parseCliInvocationError(value) : undefined
    const errorsArrayText = Array.isArray(value.errors) ? value.errors.map(text).filter(Boolean).join("; ") : ""
    const message =
      (cliError ? describeCliError(cliError) : "") ||
      errorsArrayText ||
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

function claudeCompatibleParse(line: string, state: ParseState, providerId: string): ParsedEvent[] {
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
    const label =
      typeof parsed.subtype === "string" && parsed.subtype === "init"
        ? `${labelPrefix} 会话已初始化`
        : `${labelPrefix} 系统事件`
    return [{ type: "status", role: "system", text: label, data: { rawType: type, subtype: parsed.subtype } }]
  }
  if (type === "assistant" && isRecord(parsed.message)) {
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
    if (isRecord(parsed.usage)) state.usage = parsed.usage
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

function claudeParse(line: string, state: ParseState): ParsedEvent[] {
  return claudeCompatibleParse(line, state, "claude")
}

function codexParse(line: string, state: ParseState): ParsedEvent[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    pushOutputText(state, line)
    return [{ type: "raw", role: "system", text: truncateBytes(line, MAX_PARSED_TEXT) }]
  }
  if (!isRecord(parsed)) return [{ type: "raw", role: "system", text: truncateBytes(line, MAX_PARSED_TEXT) }]
  recordSession(parsed, state)
  const common = handleCommonResult(parsed, state, "codex")
  if (common) return common
  const type = typeof parsed.type === "string" ? parsed.type : ""
  if (type === "thread.started" || type === "turn.started") {
    const label = type === "thread.started" ? "Codex 会话已初始化" : "Codex 开始处理"
    return [{ type: "status", role: "system", text: label, data: { rawType: type } }]
  }
  if (type === "turn.completed") {
    if (isRecord(parsed.usage)) state.usage = parsed.usage
    return [{ type: "status", role: "system", text: "Codex 回合完成", data: { usage: parsed.usage } }]
  }
  if (type === "item.started" || type === "item.updated" || type === "item.completed") {
    const item = isRecord(parsed.item) ? parsed.item : {}
    const itemType = typeof item.type === "string" ? item.type : ""
    if (itemType === "agent_message" || itemType === "assistant_message") {
      if (type !== "item.completed") return []
      const body = extractText(item)
      if (!body) return []
      state.lastAssistantText = truncateBytes(body, MAX_PARSED_TEXT)
      return [{ type: "message", role: "assistant", text: state.lastAssistantText }]
    }
    if (itemType === "reasoning") {
      return type === "item.completed" ? [{ type: "raw", role: "assistant", text: "[reasoning]", data: { rawType: itemType } }] : []
    }
    if (itemType === "command_execution" || itemType === "mcp_tool_call" || itemType === "file_change" || itemType === "web_search") {
      if (type !== "item.started" && type !== "item.completed") return []
      const command = text(item.command) || (Array.isArray(item.command) ? item.command.map(String).join(" ") : "")
      return [toolEvent(itemType, command || extractText(item) || item)]
    }
    return [rawEvent(parsed, "codex")]
  }
  const message = messageEvent(parsed)
  if (message) {
    state.lastAssistantText = message.text
    return [message]
  }
  return [rawEvent(parsed, "codex")]
}

function openCodeParse(line: string, state: ParseState): ParsedEvent[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    pushOutputText(state, line)
    return [{ type: "raw", role: "system", text: truncateBytes(line, MAX_PARSED_TEXT) }]
  }
  if (!isRecord(parsed)) return [{ type: "raw", role: "system", text: truncateBytes(line, MAX_PARSED_TEXT) }]
  recordSession(parsed, state)
  const common = handleCommonResult(parsed, state, "opencode")
  if (common) return common
  const type = typeof parsed.type === "string" ? parsed.type : ""
  const part = isRecord(parsed.part) ? parsed.part : isRecord(parsed.properties) ? parsed.properties : {}
  if (type === "text") {
    const body = extractText(part) || extractText(parsed)
    if (!body) return []
    state.lastAssistantText = truncateBytes(body, MAX_PARSED_TEXT)
    return [{ type: "message", role: "assistant", text: state.lastAssistantText }]
  }
  if (type === "tool" || type === "tool_call") {
    const name = text(part.tool) || text(part.name) || text(parsed.name) || "tool"
    return [toolEvent(name, part.input ?? part.args ?? part.state ?? {})]
  }
  if (type === "step_start") {
    return [{ type: "status", role: "system", text: "OpenCode 开始处理", data: { rawType: type } }]
  }
  if (type === "step_finish") {
    if (isRecord(part.tokens)) state.usage = part.tokens
    return [{ type: "status", role: "system", text: "OpenCode 回合完成", data: { rawType: type, tokens: part.tokens } }]
  }
  if (type === "reasoning") {
    return [{ type: "raw", role: "assistant", text: "[reasoning]", data: { rawType: type } }]
  }
  if (type === "result" || type === "final") {
    const body = text(parsed.result) || extractText(parsed)
    if (body) {
      state.resultText = truncateBytes(body, MAX_PARSED_TEXT)
      state.sawResult = true
      return [{ type: "result", role: "assistant", text: state.resultText }]
    }
  }
  const message = messageEvent(parsed)
  if (message) {
    state.lastAssistantText = message.text
    return [message]
  }
  return [rawEvent(parsed, "opencode")]
}

function genericParse(line: string, state: ParseState, providerId: string): ParsedEvent[] {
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
    return claudeParse(line, state)
  }
  if (type === "result" || type === "final" || type === "task_result") {
    state.sawResult = true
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
    return [{ type: "status", role: "system", text: "CLI 会话已初始化", data: { rawType: type } }]
  }
  const message = messageEvent(parsed)
  if (message) {
    state.lastAssistantText = message.text
    return [message]
  }
  return [rawEvent(parsed, providerId)]
}

const ANTIGRAVITY_TOOL_INFO_MAX_CHARS = 2000
const ANTIGRAVITY_PERMISSION_DENIED_RE = /permission denied|requires approval|not allowed|auto-denied/i

function durationMsOf(seconds: unknown): number | undefined {
  return typeof seconds === "number" && Number.isFinite(seconds) ? Math.round(seconds * 1000) : undefined
}

function serializeAntigravityToolInfo(value: unknown): { raw: string; truncated: string } {
  if (value === undefined || value === null) return { raw: "", truncated: "" }
  let raw = ""
  if (typeof value === "string") {
    raw = value
  } else {
    try {
      raw = JSON.stringify(value)
    } catch {
      raw = "[unserializable]"
    }
  }
  const truncated =
    raw.length > ANTIGRAVITY_TOOL_INFO_MAX_CHARS ? raw.slice(0, ANTIGRAVITY_TOOL_INFO_MAX_CHARS) : raw
  return { raw, truncated }
}

function antigravityParse(line: string, state: ParseState): ParsedEvent[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    pushOutputText(state, line)
    return [{ type: "raw", role: "system", text: truncateBytes(line, MAX_PARSED_TEXT) }]
  }
  if (!isRecord(parsed)) {
    pushOutputText(state, line)
    return [{ type: "raw", role: "system", text: truncateBytes(line, MAX_PARSED_TEXT) }]
  }
  recordSession(parsed, state)
  const event = text(parsed.event)
  if (event === "init") {
    const initObj = isRecord(parsed.init) ? parsed.init : {}
    const cwd = typeof initObj.cwd === "string" ? initObj.cwd : undefined
    const tools = Array.isArray(initObj.tools) ? initObj.tools : []
    const permissionMode =
      typeof initObj.permission_mode === "string" && initObj.permission_mode.trim()
        ? initObj.permission_mode.trim()
        : undefined
    state.permissionMode = permissionMode
    return [
      {
        type: "status",
        role: "system",
        text: `Antigravity 会话已初始化（权限模式：${permissionMode ?? "unknown"}）`,
        data: {
          kind: "session_init",
          permissionMode,
          toolCount: tools.length,
          cwd,
        },
      },
    ]
  }
  if (event === "step_update" && isRecord(parsed.step_update)) {
    const update = parsed.step_update
    const stepType = text(update.step_type)
    if (stepType === "agent_response") {
      const delta = text(update.text_delta) || text(update.text)
      if (!delta) return []
      state.lastAssistantText = truncateBytes((state.lastAssistantText ?? "") + delta, MAX_PARSED_TEXT)
      const data: Record<string, unknown> = {}
      if (isRecord(update.usage)) {
        state.usage = update.usage
        data.usage = update.usage
      }
      const durationMs = durationMsOf(update.duration_seconds)
      if (durationMs !== undefined) data.durationMs = durationMs
      const message: ParsedEvent = {
        type: "message",
        role: "assistant",
        text: truncateBytes(delta, MAX_PARSED_TEXT),
      }
      if (Object.keys(data).length > 0) message.data = data
      return [message]
    }
    if (stepType === "tool") {
      const toolName = text(update.tool_name) || "tool"
      const toolState = text(update.state)
      const { raw: rawToolInfo, truncated: toolInfo } = serializeAntigravityToolInfo(update.tool_info)
      const durationMs = durationMsOf(update.duration_seconds)
      const data: Record<string, unknown> = {
        toolName,
        state: toolState,
        toolInfo,
      }
      if (durationMs !== undefined) data.durationMs = durationMs
      const events: ParsedEvent[] = [
        {
          type: "tool",
          role: "tool",
          text: toolName,
          data,
        },
      ]
      if (toolState === "ERROR" && ANTIGRAVITY_PERMISSION_DENIED_RE.test(rawToolInfo)) {
        events.push({
          type: "status",
          role: "system",
          text: `工具被权限限制：${toolName}`,
          data: { kind: "permission_denied", source: "tool", tool: toolName },
        })
      }
      return events
    }
    if (stepType === "user_input") return []
    return genericParse(line, state, "antigravity")
  }
  if (event === "result" && isRecord(parsed.result)) {
    const res = parsed.result
    state.sawResult = true
    const status = text(res.status)
    const response = text(res.response)
    const deniedActions = Array.isArray(res.denied_actions) ? res.denied_actions : []
    const events: ParsedEvent[] = []
    for (const item of deniedActions) {
      if (!isRecord(item)) continue
      const action = text(item.action) || "unknown"
      const displayName = text(item.display_name)
      events.push({
        type: "status",
        role: "system",
        text: `权限限制：${action}（${displayName || action}）`,
        data: {
          kind: "permission_denied",
          source: "result",
          action,
          displayName,
        },
      })
    }
    if (status !== "SUCCESS") {
      const statusLabel = status || "UNKNOWN"
      const detail =
        text(res.error) ||
        (isRecord(res.error) ? extractText(res.error) : "") ||
        text(res.text)
      const errorSummary = detail ? `${statusLabel}: ${detail}` : statusLabel
      state.errorText = truncateBytes(errorSummary, 8000)
      const errorText = detail
        ? `Antigravity 执行失败：${statusLabel}（${detail}）`
        : `Antigravity 执行失败：${statusLabel}`
      events.push(errorEvent(errorText, { provider: "antigravity", rawType: "result", status: statusLabel }))
      return events
    }
    const resultData: Record<string, unknown> = { status }
    if (isRecord(res.usage)) {
      state.usage = res.usage
      resultData.usage = res.usage
    }
    const durationMs = durationMsOf(res.duration_seconds)
    if (durationMs !== undefined) resultData.durationMs = durationMs
    if (typeof res.num_turns === "number" && Number.isFinite(res.num_turns)) {
      resultData.numTurns = res.num_turns
    }
    if (response.trim()) {
      state.resultText = truncateBytes(response, MAX_PARSED_TEXT)
      events.push({
        type: "result",
        role: "assistant",
        text: state.resultText,
        data: resultData,
      })
    } else {
      events.push({
        type: "status",
        role: "system",
        text: "回合结束（无文本输出）",
        data: resultData,
      })
    }
    return events
  }
  if (event === "error") {
    const message = text(parsed.message) || text(parsed.error) || "Antigravity 报告错误"
    state.errorText = truncateBytes(message, 8000)
    return [errorEvent(message, { provider: "antigravity", rawType: "error" })]
  }
  return genericParse(line, state, "antigravity")
}

function textParse(line: string, state: ParseState): ParsedEvent[] {
  if (!line.trim()) return []
  pushOutputText(state, line)
  state.lastAssistantText = truncateBytes(state.outputText.join("\n"), MAX_PARSED_TEXT)
  return [{ type: "message", role: "assistant", text: truncateBytes(line, MAX_PARSED_TEXT) }]
}

/** 仅在有降级时挂上 degradedParams，保持零降级时数据结构干净。 */
function attachDegradedParams(invocation: Invocation, degradations: ParamDegradation[]): Invocation {
  if (degradations.length > 0) invocation.degradedParams = degradations
  return invocation
}

function buildClaude(input: InvocationInput): Invocation {
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", input.mode === "read" ? "plan" : "acceptEdits"]
  if (input.model) args.push("--model", input.model)
  if (input.resumeSessionId) args.push("-r", input.resumeSessionId)
  for (const dir of input.addDirs) args.push("--add-dir", dir)
  return {
    command: input.provider.executable,
    args,
    stdin: input.prompt,
    resumeMode: input.resumeSessionId ? "native" : "none",
  }
}

function buildCodex(input: InvocationInput): Invocation {
  const args = ["exec"]
  if (input.resumeSessionId) {
    args.push("resume", input.resumeSessionId)
  }
  args.push("--json", "--sandbox", input.mode === "read" ? "read-only" : "workspace-write")
  if (input.model) args.push("--model", input.model)
  const degradations: ParamDegradation[] = []
  if (!input.stripOptionalParams && input.reasoningEffort) {
    const effort = resolveEffortDegradation("codex", input.reasoningEffort, input.providerVersion)
    if (effort.degraded) degradations.push(effort.degraded)
    if (effort.effective) args.push("-c", `model_reasoning_effort="${effort.effective}"`)
  }
  args.push(input.prompt)
  return attachDegradedParams(
    {
      command: input.provider.executable,
      args,
      resumeMode: input.resumeSessionId ? "native" : "none",
    },
    degradations,
  )
}

function buildOpenCode(input: InvocationInput): Invocation {
  const args = ["run", "--format", "json"]
  if (input.provider.opencodeStandalone === true) args.push("--standalone")
  const degradations: ParamDegradation[] = []
  let resolvedModel = input.model?.trim() ?? ""
  let thinkingEnabled = false
  if (featureEnabled("capabilityNegotiation") && !input.stripOptionalParams && input.reasoningEffort) {
    const effort = resolveEffortDegradation("opencode", input.reasoningEffort, input.providerVersion)
    if (effort.degraded) degradations.push(effort.degraded)
    if (effort.effective) {
      thinkingEnabled = true
      if (resolvedModel && !resolvedModel.includes("#")) {
        resolvedModel = `${resolvedModel}#${effort.effective}`
      }
    }
  }
  if (resolvedModel) args.push("--model", resolvedModel)
  if (thinkingEnabled) args.push("--thinking")
  if (input.resumeSessionId) args.push("--session", input.resumeSessionId)
  else if (input.preferContinue) args.push("--continue")
  args.push(input.prompt)
  if (
    featureEnabled("capabilityNegotiation") &&
    !input.stripOptionalParams &&
    input.contextWindow &&
    !input.opencodeContextInjected
  ) {
    const context = resolveContextDegradation("opencode", input.contextWindow, input.providerVersion)
    if (context.degraded) degradations.push(context.degraded)
  }
  return attachDegradedParams(
    {
      command: input.provider.executable,
      args,
      resumeMode: input.resumeSessionId || input.preferContinue ? "native" : "none",
    },
    degradations,
  )
}

function buildAntigravity(input: InvocationInput): Invocation {
  // agy 的 -p 参数会吞掉紧随其后的参数作为 prompt，因此所有原生选项必须放在 -p 之前。
  const agy = input.antigravity
  const resolvedMode =
    input.mode === "read"
      ? "plan"
      : (agy?.sessionMode ?? (agy?.sandboxAvailable === true ? "auto" : "accept-edits"))

  const args: string[] = ["--output-format", "stream-json", "--mode", resolvedMode]

  if (input.mode === "edit" && agy?.sandboxAvailable === true) {
    args.push("--sandbox")
  }
  if (agy?.sessionSettingsPath && agy.sessionSettingsPath.trim()) {
    args.push("--settings", agy.sessionSettingsPath)
  }
  if (input.model && input.model.trim()) {
    args.push("--model", input.model)
  }
  const degradations: ParamDegradation[] = []
  if (!input.stripOptionalParams && typeof input.reasoningEffort === "string" && input.reasoningEffort.trim()) {
    const suffix = modelEffortSuffix(input.model)
    if (suffix) {
      // The model id already encodes the effort; sending --effort too makes
      // newer agy builds fail with a conflict. Omit it and keep a trace.
      degradations.push({
        field: "reasoningEffort",
        from: input.reasoningEffort,
        to: "",
        reason: `模型 ${input.model} 已包含思考档位后缀 ${suffix}，已省略 --effort 以避免冲突`,
      })
    } else {
      // 不再静默过滤 minimal：走能力矩阵就近降级并留下可追溯的 degradedParams。
      const effort = resolveEffortDegradation("antigravity", input.reasoningEffort, input.providerVersion)
      if (effort.degraded) degradations.push(effort.degraded)
      if (effort.effective) args.push("--effort", effort.effective)
    }
  }

  const seenDirs = new Set<string>()
  for (const dir of [...input.pluginDirs, ...input.addDirs]) {
    if (!dir || seenDirs.has(dir)) continue
    seenDirs.add(dir)
    args.push("--add-dir", dir)
  }

  if (agy?.disableSlashCommands === true) {
    args.push("--disable-slash-commands")
  }
  if (typeof agy?.printTimeoutMs === "number" && Number.isInteger(agy.printTimeoutMs) && agy.printTimeoutMs > 0) {
    args.push("--print-timeout", `${agy.printTimeoutMs}ms`)
  }
  if (input.resumeSessionId) {
    args.push("--conversation", input.resumeSessionId)
  } else if (input.preferContinue === true) {
    args.push("-c")
  }
  if (agy?.unrestricted === true) {
    args.push("--dangerously-skip-permissions")
  }

  args.push("-p", input.prompt)
  return attachDegradedParams(
    {
      command: input.provider.executable,
      args,
      resumeMode: input.resumeSessionId || input.preferContinue ? "native" : "none",
    },
    degradations,
  )
}

function buildQwen(input: InvocationInput): Invocation {
  const args = ["-p", "--output-format", "stream-json", "--approval-mode", input.mode === "read" ? "plan" : "auto"]
  if (input.model) args.push("--model", input.model)
  if (input.resumeSessionId) args.push("--resume", input.resumeSessionId)
  else if (input.preferContinue) args.push("--continue")
  args.push(input.prompt)
  return {
    command: input.provider.executable,
    args,
    resumeMode: input.resumeSessionId || input.preferContinue ? "native" : "none",
  }
}

function buildCodeBuddy(input: InvocationInput): Invocation {
  // -y / --dangerously-skip-permissions is required for non-interactive runs;
  // without it write operations are blocked by the CLI (audit 0.10.0).
  const args = ["-p", "--output-format", "stream-json", "-y", "--permission-mode", input.mode === "read" ? "plan" : "acceptEdits"]
  if (input.model) args.push("--model", input.model)
  const degradations: ParamDegradation[] = []
  if (!input.stripOptionalParams && input.reasoningEffort) {
    const effort = resolveEffortDegradation("codebuddy", input.reasoningEffort, input.providerVersion)
    if (effort.degraded) degradations.push(effort.degraded)
    if (effort.effective) args.push("--effort", effort.effective)
  }
  if (!input.stripOptionalParams && input.contextWindow) {
    const context = resolveContextDegradation("codebuddy", input.contextWindow, input.providerVersion)
    if (context.degraded) degradations.push(context.degraded)
    if (context.effective) args.push("--autocompact", context.effective)
  }
  for (const dir of input.pluginDirs) args.push("--plugin-dir", dir)
  if (input.resumeSessionId) args.push("-r", input.resumeSessionId)
  else if (input.preferContinue) args.push("-c")
  args.push(input.prompt)
  return attachDegradedParams(
    {
      command: input.provider.executable,
      args,
      resumeMode: input.resumeSessionId || input.preferContinue ? "native" : "none",
    },
    degradations,
  )
}

const PROMPT_VALUE_FLAGS = new Set(["-p", "-t", "--message"])

function buildPromptCli(input: InvocationInput, promptArgs: string[] = ["-p"]): Invocation {
  // 若 promptArgs 末尾是接收提示词文本的选项（如 -p / -t / --message），必须在其之前插入 --model，
  // 否则后续的 --model <model> 会被提示词选项吞成文本，导致真实 prompt 变成孤立位置参数或报错。
  const lastArg = promptArgs[promptArgs.length - 1]
  const args: string[] = []
  if (lastArg && PROMPT_VALUE_FLAGS.has(lastArg)) {
    args.push(...promptArgs.slice(0, -1))
    if (input.model) args.push("--model", input.model)
    args.push(lastArg, input.prompt)
  } else {
    args.push(...promptArgs)
    if (input.model) args.push("--model", input.model)
    args.push(input.prompt)
  }
  return { command: input.provider.executable, args, resumeMode: "none" }
}

function buildQoder(input: InvocationInput): Invocation {
  // 使用 -o stream-json 避免 -p 纯文本模式下全程缓冲无进度事件；
  // read 用 dont_ask 只读防挂起，edit 在非交互下用 auto，且所有参数置于 -p <prompt> 之前。
  const args = [
    "-o",
    "stream-json",
    "--permission-mode",
    input.mode === "read" ? "dont_ask" : "auto",
  ]
  if (input.model) args.push("--model", input.model)
  const degradations: ParamDegradation[] = []
  if (!input.stripOptionalParams && input.reasoningEffort) {
    const effort = resolveEffortDegradation("qoder", input.reasoningEffort, input.providerVersion)
    if (effort.degraded) degradations.push(effort.degraded)
    if (effort.effective) args.push("--reasoning-effort", effort.effective)
  }
  if (!input.stripOptionalParams && input.contextWindow) {
    const context = resolveContextDegradation("qoder", input.contextWindow, input.providerVersion)
    if (context.degraded) degradations.push(context.degraded)
    if (context.effective) {
      const numeric = qoderContextWindowArg(context.effective)
      if (numeric) args.push("--context-window", numeric)
      else {
        degradations.push({
          field: "contextWindow",
          from: input.contextWindow,
          to: "",
          reason: "qodercli 要求正整数 contextWindow，已省略无法转换为正整数的值",
        })
      }
    }
  }
  for (const dir of input.pluginDirs) args.push("--plugin-dir", dir)
  for (const dir of input.addDirs) args.push("--add-dir", dir)
  if (input.resumeSessionId) args.push("-r", input.resumeSessionId)
  else if (input.preferContinue) args.push("-c")
  args.push("-p", input.prompt)
  return attachDegradedParams(
    {
      command: input.provider.executable,
      args,
      resumeMode: input.resumeSessionId || input.preferContinue ? "native" : "none",
    },
    degradations,
  )
}

function buildDoubao(input: InvocationInput): Invocation {
  // Doubao requires native options to be front-loaded; -p consumes its prompt.
  // stream-json avoids full-turn stdout buffering; ask_always keeps read-only calls safe.
  const args: string[] = ["--output-format", "stream-json"]
  if (input.model) args.push("--model", input.model)
  const degradations: ParamDegradation[] = []
  if (!input.stripOptionalParams && input.reasoningEffort) {
    const effort = resolveEffortDegradation("doubao", input.reasoningEffort, input.providerVersion)
    if (effort.degraded) degradations.push(effort.degraded)
    if (effort.effective) args.push("--effort", effort.effective)
  }
  args.push("--permission-mode", input.mode === "read" ? "ask_always" : "always_allow")
  // doubao 2.40.2 headless --resume/-c can crash with 0xC000013A; continuation uses team-context.
  args.push("-p", input.prompt)
  return attachDegradedParams(
    {
      command: input.provider.executable,
      args,
      resumeMode: "none",
    },
    degradations,
  )
}

function buildCustom(input: InvocationInput): Invocation {
  const custom = input.provider.custom
  if (!custom) throw new Error(`provider ${input.provider.id} 缺少自定义配置`)
  const args = [...custom.args]
  if (input.model && custom.modelFlag) args.push(custom.modelFlag, input.model)
  if (input.resumeSessionId && custom.resumeFlag) args.push(custom.resumeFlag, input.resumeSessionId)
  let stdin: string | undefined
  if (custom.promptMode === "stdin") stdin = input.prompt
  else args.push(input.prompt)
  return {
    command: custom.executable,
    args,
    stdin,
    resumeMode: input.resumeSessionId ? "native" : "none",
  }
}

const claudeAdapter: ProviderAdapter = {
  id: "claude",
  supportsResume: true,
  supportsContinue: false,
  outputFormat: "ndjson",
  build: buildClaude,
  parseLine: (line, state) => claudeParse(line, state),
}

const codexAdapter: ProviderAdapter = {
  id: "codex",
  supportsResume: true,
  supportsContinue: false,
  outputFormat: "ndjson",
  build: buildCodex,
  parseLine: (line, state) => codexParse(line, state),
}

const openCodeAdapter: ProviderAdapter = {
  id: "opencode",
  supportsResume: true,
  supportsContinue: true,
  outputFormat: "ndjson",
  build: buildOpenCode,
  parseLine: (line, state) => openCodeParse(line, state),
}

const antigravityAdapter: ProviderAdapter = {
  id: "antigravity",
  supportsResume: true,
  supportsContinue: true,
  outputFormat: "ndjson",
  build: buildAntigravity,
  parseLine: antigravityParse,
}

const qwenAdapter: ProviderAdapter = {
  id: "qwen",
  supportsResume: true,
  supportsContinue: true,
  outputFormat: "ndjson",
  build: buildQwen,
  parseLine: (line, state) => genericParse(line, state, "qwen"),
}

const codeBuddyAdapter: ProviderAdapter = {
  id: "codebuddy",
  supportsResume: true,
  supportsContinue: true,
  outputFormat: "ndjson",
  build: buildCodeBuddy,
  parseLine: (line, state) => genericParse(line, state, "codebuddy"),
}

const qoderAdapter: ProviderAdapter = {
  id: "qoder",
  supportsResume: true,
  supportsContinue: true,
  outputFormat: "ndjson",
  build: buildQoder,
  parseLine: (line, state) => claudeCompatibleParse(line, state, "qoder"),
}

const doubaoAdapter: ProviderAdapter = {
  id: "doubao",
  // doubao 2.40.2 headless resume can exit 0xC000013A; continuation uses team-context instead.
  supportsResume: false,
  supportsContinue: false,
  outputFormat: "ndjson",
  build: buildDoubao,
  parseLine: (line, state) => claudeCompatibleParse(line, state, "doubao"),
}

function textCliAdapter(id: string, promptArgs: string[] = ["-p"]): ProviderAdapter {
  return {
    id,
    supportsResume: false,
    supportsContinue: false,
    outputFormat: "text",
    build: (input) => buildPromptCli(input, promptArgs),
    parseLine: (line, state) => textParse(line, state),
  }
}

function catalogTextAdapter(id: string): ProviderAdapter {
  return textCliAdapter(id, providerCatalogEntry(id)?.promptArgs ?? ["-p"])
}

function catalogJsonAdapter(id: string): ProviderAdapter {
  return {
    id,
    supportsResume: false,
    supportsContinue: false,
    outputFormat: "ndjson",
    build: (input) => buildPromptCli(input, providerCatalogEntry(id)?.promptArgs ?? ["--json"]),
    parseLine: (line, state) => genericParse(line, state, id),
  }
}

const adapters: Record<string, ProviderAdapter> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  codebuddy: codeBuddyAdapter,
  qwen: qwenAdapter,
  opencode: openCodeAdapter,
  antigravity: antigravityAdapter,
  doubao: doubaoAdapter,
  qoder: qoderAdapter,
  kimi: catalogTextAdapter("kimi"),
  stepcode: catalogTextAdapter("stepcode"),
  minimax: catalogTextAdapter("minimax"),
  mimo: catalogJsonAdapter("mimo"),
  aider: catalogTextAdapter("aider"),
  copilot: catalogTextAdapter("copilot"),
  goose: catalogTextAdapter("goose"),
  droid: catalogJsonAdapter("droid"),
  cline: catalogJsonAdapter("cline"),
}

export function adapterFor(provider: ProviderConfig): ProviderAdapter {
  if (provider.custom) {
    return {
      id: provider.id,
      supportsResume: !!provider.custom.resumeFlag,
      supportsContinue: false,
      outputFormat: provider.custom.outputFormat,
      build: buildCustom,
      parseLine: (line, state) =>
        provider.custom?.outputFormat === "ndjson"
          ? genericParse(line, state, provider.id)
          : textParse(line, state),
    }
  }
  const adapter = adapters[provider.id]
  if (!adapter) throw new Error(`不支持的 provider: ${provider.id}（可在配置中添加 custom 定义）`)
  return adapter
}
