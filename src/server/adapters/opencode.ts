import { resolveContextDegradation, resolveEffortDegradation, type ParamDegradation } from "../../shared/capabilities.js"
import { providerManifest } from "../../shared/provider-manifest.js"
import { featureEnabled } from "../features.js"
import { isRecord } from "../util.js"
import {
  MAX_PARSED_TEXT,
  attachDegradedParams,
  extractText,
  handleCommonResult,
  messageEvent,
  pushOutputText,
  rawEvent,
  recordSession,
  recordUsageSample,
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

export function buildOpenCode(input: InvocationInput): Invocation {
  const manifest = providerManifest("opencode")
  const args = ["run", "--format", "json"]
  if (input.opencodeServerUrl && input.provider.opencodeStandalone !== true) {
    // OpenCode 2.6.4 `run --server <url>`: reuse a pooled `opencode serve`
    // daemon instead of paying a cold `--standalone` bootstrap.
    args.push("--server", input.opencodeServerUrl)
  } else if (input.provider.opencodeStandalone === true) {
    args.push("--standalone")
  }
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
      } else if (resolvedModel.includes("#")) {
        // V23: a `#variant` already pins the reasoning variant; keep the
        // request but record explicitly that effort was not appended.
        degradations.push({
          field: "reasoningEffort",
          from: input.reasoningEffort,
          to: "",
          reason: `模型 ${resolvedModel} 已包含 #variant，已跳过思考强度后缀 ${effort.effective}`,
        })
      }
    }
  }
  if (resolvedModel) args.push("--model", resolvedModel)
  if (thinkingEnabled) args.push("--thinking")
  const resumeSessionId = validResumeSessionId(input.resumeSessionId)
  if (resumeSessionId) args.push(manifest?.resume.resumeFlag ?? "--session", resumeSessionId)
  // V20: no bare --continue fallback without a valid session id.
  // V21: positional prompt preceded by `--`.
  if (manifest?.prompt.positionalDelimiter !== false) args.push("--")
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
      resumeMode: resumeSessionId ? "native" : "none",
    },
    degradations,
  )
}

export const openCodeAdapter: ProviderAdapter = {
  id: "opencode",
  supportsResume: true,
  supportsContinue: true,
  outputFormat: "ndjson",
  build: buildOpenCode,
  parseLine: (line, state) => openCodeParse(line, state),
}
