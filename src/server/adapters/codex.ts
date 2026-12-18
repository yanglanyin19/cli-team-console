import { resolveEffortDegradation, type ParamDegradation } from "../../shared/capabilities.js"
import { providerManifest } from "../../shared/provider-manifest.js"
import {
  MAX_PARSED_TEXT,
  attachDegradedParams,
  extractText,
  handleCommonResult,
  messageEvent,
  pushOutputText,
  rawEvent,
  recordSession,
  text,
  toolEvent,
  truncateBytes,
  validResumeSessionId,
  type Invocation,
  type InvocationInput,
  type ParsedEvent,
  type ParseState,
  type ProviderAdapter,
} from "./common.js"
import { isRecord } from "../util.js"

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

export function buildCodex(input: InvocationInput): Invocation {
  const manifest = providerManifest("codex")
  const args = ["exec"]
  const resumeSessionId = validResumeSessionId(input.resumeSessionId)
  if (resumeSessionId) {
    args.push("resume", resumeSessionId)
  }
  args.push("--json", "--sandbox", input.mode === "read" ? "read-only" : "workspace-write")
  if (input.model) args.push("--model", input.model)
  const degradations: ParamDegradation[] = []
  if (!input.stripOptionalParams && input.reasoningEffort) {
    const effort = resolveEffortDegradation("codex", input.reasoningEffort, input.providerVersion)
    if (effort.degraded) degradations.push(effort.degraded)
    if (effort.effective) args.push("-c", `model_reasoning_effort="${effort.effective}"`)
  }
  // V21: positional prompt is preceded by `--` so dash-led prompts stay text.
  if (manifest?.prompt.positionalDelimiter !== false) args.push("--")
  args.push(input.prompt)
  return attachDegradedParams(
    {
      command: input.provider.executable,
      args,
      resumeMode: resumeSessionId ? "native" : "none",
    },
    degradations,
  )
}

export const codexAdapter: ProviderAdapter = {
  id: "codex",
  supportsResume: true,
  supportsContinue: false,
  outputFormat: "ndjson",
  build: buildCodex,
  parseLine: (line, state) => codexParse(line, state),
}
