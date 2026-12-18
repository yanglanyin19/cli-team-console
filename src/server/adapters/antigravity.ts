import { modelEffortSuffix, resolveEffortDegradation, type ParamDegradation } from "../../shared/capabilities.js"
import { providerManifest } from "../../shared/provider-manifest.js"
import { isRecord, truncateBytes } from "../util.js"
import {
  MAX_PARSED_TEXT,
  attachDegradedParams,
  errorEvent,
  extractText,
  genericParse,
  pushOutputText,
  recordSession,
  text,
  validResumeSessionId,
  type Invocation,
  type InvocationInput,
  type ParsedEvent,
  type ParseState,
  type ProviderAdapter,
} from "./common.js"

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

export function antigravityParse(line: string, state: ParseState): ParsedEvent[] {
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

export function buildAntigravity(input: InvocationInput): Invocation {
  const manifest = providerManifest("antigravity")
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
  const resumeSessionId = validResumeSessionId(input.resumeSessionId)
  if (resumeSessionId) {
    args.push(manifest?.resume.resumeFlag ?? "--conversation", resumeSessionId)
  }
  // V20: never fall back to bare -c/--continue without a valid session id.
  if (agy?.unrestricted === true) {
    args.push("--dangerously-skip-permissions")
  }

  args.push(manifest?.prompt.promptFlag ?? "-p", input.prompt)
  return attachDegradedParams(
    {
      command: input.provider.executable,
      args,
      resumeMode: resumeSessionId ? "native" : "none",
    },
    degradations,
  )
}

export const antigravityAdapter: ProviderAdapter = {
  id: "antigravity",
  supportsResume: true,
  supportsContinue: true,
  outputFormat: "ndjson",
  build: buildAntigravity,
  parseLine: antigravityParse,
}
