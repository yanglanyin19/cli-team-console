import { existsSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { TaskExecutionMode, TeamTask } from "../../shared/types.js"
import { isPluginRootPath } from "../paths.js"
import type { HealthService } from "../health.js"
import type { Store } from "../store.js"
import type { RequestContext, TaskManager } from "../tasks.js"
import { assertPlainText, isPathInside, isRecord, truncateBytes } from "../util.js"

export interface ToolCallResult {
  content: Array<{ type: "text"; text: string }>
  structuredContent?: Record<string, unknown>
  isError?: boolean
}

export interface ToolDependencies {
  store: Store
  tasks: TaskManager
  health: HealthService
}

/** 统一 handler 签名：参数对象、请求上下文与依赖，返回工具调用结果。 */
export type ToolHandler = (
  args: Record<string, unknown>,
  context: RequestContext,
  deps: ToolDependencies,
) => Promise<ToolCallResult>

export type JsonSchema = Record<string, unknown>

export interface ToolAnnotations {
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export interface ToolDefinition {
  name: string
  title: string
  description: string
  inputSchema: JsonSchema
  annotations: ToolAnnotations
  icons?: Array<{ src: string; mimeType: string; theme?: "light" | "dark" }>
  _meta: Record<string, unknown>
}

export function fail(message: string): ToolCallResult {
  return { isError: true, content: [{ type: "text", text: message }] }
}

export function ok(text: string, structuredContent?: Record<string, unknown>): ToolCallResult {
  return { content: [{ type: "text", text }], structuredContent }
}

export function requireArgs(args: unknown): Record<string, unknown> {
  if (args === undefined || args === null) return {}
  if (!isRecord(args)) throw new Error("工具参数必须是对象")
  return args
}

export function assertKeys(value: Record<string, unknown>, allowed: string[], label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`${label} 包含不支持的字段: ${key}`)
  }
}

export function optionalString(value: unknown, label: string, maxBytes: number): string | undefined {
  if (value === undefined) return undefined
  return assertPlainText(value, label, maxBytes)
}

export function stringArray(value: unknown, label: string, maxItems: number): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error(`${label} 必须是数组`)
  if (value.length > maxItems) throw new Error(`${label} 最多 ${maxItems} 项`)
  const result: string[] = []
  for (const [index, item] of value.entries()) {
    if (typeof item !== "string") throw new Error(`${label}[${index}] 必须是字符串`)
    result.push(item)
  }
  return result
}

export function integerArray(value: unknown, label: string, maxItems: number): number[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error(`${label} 必须是数组`)
  if (value.length > maxItems) throw new Error(`${label} 最多 ${maxItems} 项`)
  const result: number[] = []
  for (const [index, item] of value.entries()) {
    if (typeof item !== "number" || !Number.isInteger(item) || item < 0) {
      throw new Error(`${label}[${index}] 必须是非负整数`)
    }
    result.push(item)
  }
  return result
}

export function optionalExecutionMode(value: unknown, label: string): TaskExecutionMode | undefined {
  if (value === undefined) return undefined
  if (value !== "serial" && value !== "parallel" && value !== "standalone") {
    throw new Error(`${label} 只能是 serial、parallel 或 standalone`)
  }
  return value
}

export function asPath(value: unknown, label: string): string | undefined {
  const text = optionalString(value, label, 2048)
  if (text === undefined) return undefined
  if (text.includes("\u0000") || /[\r\n]/.test(text)) throw new Error(`${label} 含非法字符`)
  return text
}

export function taskStatusSummary(task: TeamTask): string {
  const result = task.result ? `\n结果: ${truncateBytes(task.result, 1200)}` : ""
  const error = task.error ? `\n错误: ${truncateBytes(task.error, 800)}` : ""
  return `- ${task.id} | ${task.providerName} | ${task.status} | ${task.title}${result}${error}`
}

export function isStandaloneContext(context?: RequestContext): boolean {
  return context?.standalone === true
}

export function mergeUniquePaths(...lists: ReadonlyArray<ReadonlyArray<string>>): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const list of lists) {
    for (const item of list) {
      if (typeof item !== "string" || !item.trim()) continue
      const resolved = path.resolve(item)
      const key = process.platform === "win32" ? resolved.toLowerCase() : resolved
      if (seen.has(key)) continue
      seen.add(key)
      result.push(resolved)
    }
  }
  return result
}

const RECENT_ROOTS_TTL_MS = 2000
let recentRootsCache: { key: string; at: number; value: string[] } | null = null

export function recentWorkspaceRoots(
  tasks: readonly TeamTask[],
  dataDir?: string,
  max = 8,
  options?: { tmpRoot?: string },
): string[] {
  const tmpRoot = options?.tmpRoot?.trim() ? path.resolve(options.tmpRoot) : path.resolve(os.tmpdir())
  const last = tasks[tasks.length - 1]
  const cacheKey = [tasks.length, last?.id ?? "", last?.cwd ?? "", dataDir ?? "", max, tmpRoot].join("\u0000")
  const now = Date.now()
  if (recentRootsCache && recentRootsCache.key === cacheKey && now - recentRootsCache.at < RECENT_ROOTS_TTL_MS) {
    return [...recentRootsCache.value]
  }
  const dataRoot = dataDir?.trim() ? path.resolve(dataDir) : ""
  const seen = new Set<string>()
  const result: string[] = []
  for (let i = tasks.length - 1; i >= 0 && result.length < max; i -= 1) {
    const raw = tasks[i]?.cwd
    if (typeof raw !== "string" || !raw.trim() || isPluginRootPath(raw)) continue
    const resolved = path.resolve(raw)
    if (isPathInside(tmpRoot, resolved)) continue
    if (dataRoot && isPathInside(dataRoot, resolved)) continue
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved
    if (seen.has(key)) continue
    let okDir = false
    try {
      okDir = existsSync(resolved) && statSync(resolved).isDirectory()
    } catch {
      okDir = false
    }
    if (!okDir) continue
    seen.add(key)
    result.push(resolved)
  }
  recentRootsCache = { key: cacheKey, at: now, value: result }
  return [...result]
}

export function workspaceRootsFromContext(context?: RequestContext): string[] {
  const candidates = [
    context?.cwd,
    ...(context?.additionalDirectories ?? []),
    ...(context?.workspaceRoots ?? []),
  ]
  const seen = new Set<string>()
  const result: string[] = []
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate.trim()) continue
    if (isPluginRootPath(candidate)) continue
    const resolved = path.resolve(candidate)
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved
    if (seen.has(key)) continue
    seen.add(key)
    result.push(resolved)
  }
  if (!result.length && !isPluginRootPath(process.cwd())) result.push(path.resolve(process.cwd()))
  return result
}

export function resolveDelegateContext(context: RequestContext, tasks: ReadonlyArray<{ cwd?: string }>): RequestContext {
  const hostRoots = [context.cwd, ...(context.additionalDirectories ?? []), ...(context.workspaceRoots ?? [])]
    .filter((item): item is string => !!item?.trim() && !isPluginRootPath(item))
  if (hostRoots.length > 0) return context
  const taskCwd = tasks.find((t) => t.cwd?.trim())?.cwd?.trim()
  if (taskCwd) {
    return { ...context, cwd: taskCwd, additionalDirectories: [], workspaceRoots: [] }
  }
  if (isPluginRootPath(process.cwd())) {
    throw new Error("未提供有效工作目录，且当前进程目录为插件根目录，已拒绝回退；请显式指定项目目录 cwd")
  }
  return { ...context, cwd: process.cwd(), additionalDirectories: [], workspaceRoots: [] }
}
