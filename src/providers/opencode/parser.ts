import {
  MAX_PARSED_TEXT,
  extractText,
  handleCommonResult,
  isRecord,
  messageEvent,
  pushOutputText,
  rawEvent,
  recordSession,
  recordUsageSample,
  text,
  toolEvent,
  truncateBytes,
  type ParsedEvent,
  type ParseState,
} from "../common.js"

/**
 * OpenCode 2.6.7 (`run --format json`) emits AI-SDK failures as
 * `{ error: { name, data: { message, ref, statusCode } } }` at the top level, and
 * its event stream wraps the very same object in `properties`
 * (`{ type: "session.error", properties: { error } }`). Hoist the wrapped form so
 * the shared whitelist parser sees identical shapes; only the `error` object is
 * moved, no other field (headers/credentials/body) is copied.
 */
function hoistWrappedErrorFrame(value: Record<string, unknown>, type: string): Record<string, unknown> {
  if (isRecord(value.error)) return value
  const lower = type.toLowerCase()
  if (!(lower.endsWith("error") || lower === "failed" || lower === "failure")) return value
  const wrapped = isRecord(value.properties) ? value.properties : undefined
  if (!wrapped || !isRecord(wrapped.error)) return value
  return {
    type: "error",
    error: wrapped.error,
    ...(value.timestamp !== undefined ? { timestamp: value.timestamp } : {}),
  }
}

export function openCodeParse(line: string, state: ParseState): ParsedEvent[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    pushOutputText(state, line)
    return [{ type: "raw", role: "system", text: truncateBytes(line, MAX_PARSED_TEXT) }]
  }
  if (!isRecord(parsed)) return [{ type: "raw", role: "system", text: truncateBytes(line, MAX_PARSED_TEXT) }]
  recordSession(parsed, state)
  const type = typeof parsed.type === "string" ? parsed.type : ""
  const common = handleCommonResult(hoistWrappedErrorFrame(parsed, type), state, "opencode")
  if (common) return common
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
    if (isRecord(part.tokens)) {
      state.usage = part.tokens
      const tokens = part.tokens
      const cache = isRecord(tokens.cache) ? tokens.cache : {}
      const num = (value: unknown): number | undefined =>
        typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
      const input = num(tokens.input)
      const output = num(tokens.output)
      const cacheRead = num(cache.read)
      const cacheWrite = num(cache.write)
      const reasoning = num(tokens.reasoning)
      if (input !== undefined || output !== undefined || cacheRead !== undefined || cacheWrite !== undefined) {
        recordUsageSample(state, "opencode", "step_finish.part.tokens", "delta", {
          input: input ?? 0,
          output: output ?? 0,
          cacheRead: cacheRead ?? 0,
          cacheCreation: cacheWrite ?? 0,
          ...(reasoning !== undefined ? { reasoning } : {}),
        })
      }
    }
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
