import {
  MAX_PARSED_TEXT,
  extractText,
  isRecord,
  handleCommonResult,
  messageEvent,
  pushOutputText,
  rawEvent,
  recordSession,
  text,
  toolEvent,
  truncateBytes,
  type ParsedEvent,
  type ParseState,
} from "../common.js"

export function codexParse(line: string, state: ParseState): ParsedEvent[] {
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
