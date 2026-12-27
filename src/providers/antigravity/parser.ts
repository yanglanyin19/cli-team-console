import {
  MAX_PARSED_TEXT,
  errorEvent,
  extractText,
  genericParse,
  isRecord,
  pushOutputText,
  recordSession,
  text,
  truncateBytes,
  type ParsedEvent,
  type ParseState,
} from "../common.js"

const ANTIGRAVITY_TOOL_INFO_MAX_CHARS = 2000
const ANTIGRAVITY_PERMISSION_DENIED_RE = /permission[_ ]denied|requires approval|not allowed|auto-denied/i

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

function findToolNameInText(value: string): string {
  // 优先提取 mcp_* 工具名，其次提取 tool "..." 形式中的工具名。
  const mcpMatch = /\bmcp_[A-Za-z0-9_-]+/.exec(value)
  if (mcpMatch) return mcpMatch[0]
  const quotedMatch = /\btool\s+["'`]([^"'`]+)["'`]/i.exec(value)
  return quotedMatch?.[1] ?? ""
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
  state.eventCount = (state.eventCount ?? 0) + 1
  recordSession(parsed, state)
  const event = text(parsed.event)
  if (event === "init") {
    state.lastStepType = "init"
  } else if (event === "step_update" && isRecord(parsed.step_update)) {
    const stepType = text(parsed.step_update.step_type)
    if (stepType) state.lastStepType = stepType
  } else if (event === "result") {
    state.lastStepType = "result"
  }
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
      const toolName = text(update.tool_name) || text(update.tool) || "tool"
      const toolState = text(update.state)
      const { raw: rawToolInfo, truncated: toolInfo } = serializeAntigravityToolInfo(update.tool_info)
      const durationMs = durationMsOf(update.duration_seconds)
      const data: Record<string, unknown> = {
        toolName,
        tool: toolName,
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
      const denialSource = `${rawToolInfo} ${text(update.error)} ${text(update.message)}`
      if (toolState === "ERROR" && ANTIGRAVITY_PERMISSION_DENIED_RE.test(denialSource)) {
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
    // 仅扫描明确的工具/拒绝字段，避免把普通计划/思考文本误判为权限拒绝（P1-1）。
    const explicitDenialFields = [
      text(update.state),
      text(update.tool),
      text(update.tool_name),
      serializeAntigravityToolInfo(update.tool_info).raw,
      text(update.error),
      text(update.message),
      serializeAntigravityToolInfo(update.denied_actions).raw,
    ]
      .filter(Boolean)
      .join(" ")
    if (explicitDenialFields && ANTIGRAVITY_PERMISSION_DENIED_RE.test(explicitDenialFields)) {
      const deniedTool =
        text(update.tool_name) || text(update.tool) || findToolNameInText(explicitDenialFields) || "tool"
      return [
        {
          type: "status",
          role: "system",
          text: `工具被权限限制：${deniedTool}`,
          data: { kind: "permission_denied", source: "tool", tool: deniedTool },
        },
      ]
    }
    return genericParse(line, state, "antigravity")
  }
  if (event === "result" && isRecord(parsed.result)) {
    const res = parsed.result
    state.sawResult = true
    const status = text(res.status)
    const response = text(res.response)
    const deniedActions = Array.isArray(res.denied_actions) ? res.denied_actions : []
    const events: ParsedEvent[] = []
    const seenDeniedTools = new Set<string>()
    for (const item of deniedActions) {
      if (!isRecord(item)) continue
      const action = text(item.action) || "unknown"
      const displayName = text(item.display_name)
      const itemTool = text(item.tool) || text(item.tool_name) || displayName || action
      if (itemTool) seenDeniedTools.add(itemTool)
      events.push({
        type: "status",
        role: "system",
        text: `权限限制：${action}（${displayName || action}）`,
        data: {
          kind: "permission_denied",
          source: "result",
          action,
          displayName,
          ...(itemTool ? { tool: itemTool } : {}),
        },
      })
    }
    // 兼容部分版本在 result.permission_denials 中返回被拒 MCP 工具名的形态。
    const permissionDenials = Array.isArray(res.permission_denials) ? res.permission_denials : []
    for (const item of permissionDenials) {
      const itemTool = isRecord(item)
        ? text(item.tool) || text(item.tool_name) || text(item.name) || text(item.display_name)
        : text(item)
      if (!itemTool || seenDeniedTools.has(itemTool)) continue
      seenDeniedTools.add(itemTool)
      events.push({
        type: "status",
        role: "system",
        text: `权限限制：${itemTool}`,
        data: { kind: "permission_denied", source: "result", tool: itemTool, action: itemTool },
      })
    }
    if (status !== "SUCCESS") {
      const statusLabel = status || "UNKNOWN"
      const detail =
        text(res.error) ||
        (isRecord(res.error) ? extractText(res.error) : "") ||
        text(res.text)
      const errorSummary = detail ? `${statusLabel}: ${detail}` : statusLabel
      if (detail || !state.errorText) state.errorText = truncateBytes(errorSummary, 8000)
      const detailDenied = ANTIGRAVITY_PERMISSION_DENIED_RE.test(detail)
      const detailTool = detailDenied ? findToolNameInText(detail) : ""
      const errorText = detail
        ? `Antigravity 执行失败：${statusLabel}（${detail}）`
        : `Antigravity 执行失败：${statusLabel}`
      events.push(
        errorEvent(errorText, {
          provider: "antigravity",
          rawType: "result",
          status: statusLabel,
          ...(detailDenied ? { kind: "permission_denied" } : {}),
          ...(detailTool ? { tool: detailTool } : {}),
        }),
      )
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
    const message =
      text(parsed.message) ||
      text(parsed.error) ||
      (isRecord(parsed.error) ? text(parsed.error.message) || extractText(parsed.error) : "") ||
      "Antigravity 报告错误"
    const isDenied = ANTIGRAVITY_PERMISSION_DENIED_RE.test(`${message} ${serializeAntigravityToolInfo(parsed.error).raw}`)
    const toolName = isDenied
      ? text(parsed.tool) ||
        text(parsed.tool_name) ||
        (isRecord(parsed.error) ? text(parsed.error.tool) || text(parsed.error.tool_name) : "") ||
        findToolNameInText(message)
      : ""
    state.errorText = truncateBytes(
      isDenied && toolName && !message.includes(toolName) ? `${message}（被拒工具：${toolName}）` : message,
      8000,
    )
    return [
      errorEvent(message, {
        provider: "antigravity",
        rawType: "error",
        ...(isDenied ? { kind: "permission_denied" } : {}),
        ...(isDenied && toolName ? { tool: toolName } : {}),
      }),
    ]
  }
  return genericParse(line, state, "antigravity")
}
