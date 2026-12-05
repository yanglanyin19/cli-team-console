import type { ProviderConfig, TaskEvent, TeamTask } from "../shared/types.js"

export interface ContextStats {
  model: string
  reasoningEffort: string
  contextWindow: string
  rounds: number
  userMessages: number
  assistantMessages: number
  toolEvents: number
  chars: number
  tokens: number
  windowTokens?: number
  usedPercent?: number
  windowLabel: string
  summary: string
  messages: Array<{ role: string; text: string; at?: string }>
  note: string
}

function isCjk(char: string): boolean {
  return /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(char)
}

export function estimateTokens(text: string): number {
  let tokens = 0
  let latin = 0
  for (const char of text) {
    if (isCjk(char)) tokens += 1
    else if (/\s/.test(char)) latin += 0.25
    else latin += 0.28
  }
  return Math.ceil(tokens + latin)
}

export function formatTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0"
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`
  if (value >= 1000) return `${(value / 1000).toFixed(value >= 100_000 ? 0 : 1)}K`
  return String(Math.round(value))
}

function windowTokensFor(value: string): number | undefined {
  if (value === "400k") return 400 * 1024
  if (value === "1m") return 1024 * 1024
  return undefined
}

function relevantText(event: TaskEvent): string {
  return event.text.replace(/\s+/g, " ").trim()
}

function roleLabel(role: TaskEvent["role"]): string {
  if (role === "assistant") return "CLI"
  if (role === "user") return "用户"
  if (role === "tool") return "工具"
  return "系统"
}

export function contextStats(task: TeamTask, provider: ProviderConfig | undefined): ContextStats {
  const model = task.model || provider?.model || "CLI 默认模型"
  const reasoningEffort = task.reasoningEffort || provider?.reasoningEffort || ""
  const contextWindow = task.contextWindow || provider?.contextWindow || ""
  const conversation = task.events.filter((event) => event.type === "message" || event.type === "result" || event.type === "error")
  const userMessages = 1 + conversation.filter((event) => event.role === "user").length
  const assistantMessages = conversation.filter((event) => event.role === "assistant").length
  const toolEvents = task.events.filter((event) => event.type === "tool").length
  const pieces: string[] = [task.prompt]
  for (const event of task.events) {
    if (event.type === "raw") continue
    const text = relevantText(event)
    if (text) pieces.push(text)
  }
  if (task.result) pieces.push(task.result)
  if (task.error) pieces.push(task.error)
  const corpus = pieces.join("\n")
  const tokens = estimateTokens(corpus)
  const windowTokens = windowTokensFor(contextWindow)
  const usedPercent = windowTokens ? Math.min(100, (tokens / windowTokens) * 100) : undefined
  const summarySource = conversation
    .filter((event) => event.role === "assistant" && relevantText(event))
    .slice(-3)
    .map((event) => relevantText(event))
  const summary = summarySource.join(" / ") || task.result || task.prompt.replace(/\s+/g, " ").slice(0, 240)
  const messages = [
    { role: "用户", text: task.prompt.replace(/\s+/g, " ").slice(0, 320), at: task.createdAt },
    ...conversation
      .filter((event) => relevantText(event))
      .slice(-6)
      .map((event) => ({ role: roleLabel(event.role), text: relevantText(event).slice(0, 320), at: event.at })),
  ]
  return {
    model,
    reasoningEffort,
    contextWindow,
    rounds: Math.max(userMessages, assistantMessages),
    userMessages,
    assistantMessages,
    toolEvents,
    chars: corpus.length,
    tokens,
    windowTokens,
    usedPercent,
    windowLabel: contextWindow ? contextWindow.toUpperCase() : "未设置",
    summary,
    messages,
    note: "Token 为页面估算值，不是厂商账单；原生 resume 的历史上下文可能不在本插件事件中。",
  }
}