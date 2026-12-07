import { lstat, readFile, realpath } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

export interface HostMcpServerSummary {
  name: string
  transport: "stdio" | "http" | "sse" | "unknown"
  source: string
  snippet: string
}

type JsonRecord = Record<string, unknown>

const REDACTED = "<REDACTED>"
const SENSITIVE_FLAGS = new Set([
  "--token",
  "--api-key",
  "--api_key",
  "--apikey",
  "--secret",
  "--password",
  "--auth",
  "--authorization",
  "--credentials",
  "-k",
  "-t",
])
const SECRET_ARGUMENT_PATTERN = /(?:sk-|ghp_|gho_|AIza|Bearer\s+)/i
const LONG_TOKEN_PATTERN = /[A-Za-z0-9._~+/=-]{24,}/

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function pathKey(value: string): string {
  const resolved = path.resolve(value)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

function isPathInside(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child))
  if (relative === "") return true
  if (path.isAbsolute(relative)) return false
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !relative.startsWith("../")
}

function detectTransport(rawConfig: JsonRecord): HostMcpServerSummary["transport"] {
  const explicit = rawConfig.transport ?? rawConfig.type
  if (typeof explicit === "string") {
    const value = explicit.trim().toLowerCase()
    if (value.includes("sse")) return "sse"
    if (value.includes("http")) return "http"
    if (value.includes("stdio")) return "stdio"
  }
  if (typeof rawConfig.url === "string") {
    try {
      const url = new URL(rawConfig.url)
      return /\/sse\/?$/i.test(url.pathname) ? "sse" : "http"
    } catch {
      return "unknown"
    }
  }
  if (typeof rawConfig.command === "string" && rawConfig.command.trim()) return "stdio"
  return "unknown"
}

function sanitizeUrl(value: string): string {
  try {
    const url = new URL(value)
    const origin = url.origin === "null" ? `${url.protocol}//${url.host}` : url.origin
    return `${origin}${url.pathname}`
  } catch {
    return REDACTED
  }
}

function sanitizeCommand(value: string): string {
  const command = value.trim()
  if (!command) return REDACTED
  return /[\\/]/.test(command) ? path.posix.basename(command.replace(/\\/g, "/")) : command
}

function sanitizeRedactedRecord(value: unknown): JsonRecord | undefined {
  if (!isRecord(value)) return undefined
  const sanitized: JsonRecord = Object.create(null)
  for (const key of Object.keys(value).sort()) sanitized[key] = REDACTED
  return sanitized
}

function sanitizeArgs(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const sanitized: string[] = []
  let redactNext = false
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index]
    if (redactNext) {
      sanitized.push(REDACTED)
      redactNext = false
      continue
    }
    if (typeof item !== "string") {
      sanitized.push(REDACTED)
      continue
    }

    const equalsMatch = item.match(/^([^=]+)=(.*)$/s)
    if (equalsMatch) {
      sanitized.push(`${equalsMatch[1]}=${REDACTED}`)
      continue
    }

    const lower = item.toLowerCase()
    if (SENSITIVE_FLAGS.has(lower)) {
      sanitized.push(item)
      redactNext = true
      continue
    }
    if (SECRET_ARGUMENT_PATTERN.test(item) || LONG_TOKEN_PATTERN.test(item)) {
      sanitized.push(REDACTED)
      continue
    }
    sanitized.push(item)
  }
  return sanitized
}

/** Build a normalized, credential-free MCP server snippet. */
export function sanitizeMcpSnippet(
  name: string,
  rawConfig: unknown,
): { transport: HostMcpServerSummary["transport"]; snippet: string } {
  const raw = isRecord(rawConfig) ? rawConfig : {}
  const sanitized: JsonRecord = Object.create(null)
  if (typeof raw.command === "string") sanitized.command = sanitizeCommand(raw.command)
  const args = sanitizeArgs(raw.args)
  if (args) sanitized.args = args
  const env = sanitizeRedactedRecord(raw.env)
  if (env) sanitized.env = env
  const headers = sanitizeRedactedRecord(raw.headers)
  if (headers) sanitized.headers = headers
  if (typeof raw.url === "string") sanitized.url = sanitizeUrl(raw.url)

  return {
    transport: detectTransport(raw),
    snippet: JSON.stringify({ mcpServers: { [name]: sanitized } }, null, 2),
  }
}

interface McpConfigCandidate {
  file: string
  baseDir: string
  source: string
}

async function assertNoSymlinkComponents(baseDir: string, file: string): Promise<void> {
  const base = path.resolve(baseDir)
  const target = path.resolve(file)
  const relative = path.relative(base, target)
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("MCP config path escapes its base directory")
  }
  let current = base
  const baseInfo = await lstat(base)
  if (baseInfo.isSymbolicLink()) throw new Error("MCP config base directory is a symlink")
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    const info = await lstat(current)
    if (info.isSymbolicLink()) throw new Error("MCP config path contains a symlink")
  }
}

async function readMcpConfig(candidate: McpConfigCandidate): Promise<JsonRecord | null> {
  try {
    await assertNoSymlinkComponents(candidate.baseDir, candidate.file)
    const info = await lstat(candidate.file)
    if (!info.isFile() || info.size > 2 * 1024 * 1024) return null
    const baseReal = await realpath(candidate.baseDir)
    const fileReal = await realpath(candidate.file)
    if (!isPathInside(baseReal, fileReal)) return null
    const parsed: unknown = JSON.parse(await readFile(fileReal, "utf8"))
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** Discover only allowlisted host MCP configs without writing or spawning. */
export async function discoverHostMcpServers(
  options?: { homeDir?: string; workspaceDirs?: string[] },
): Promise<HostMcpServerSummary[]> {
  const homeDir = path.resolve(options?.homeDir ?? os.homedir())
  const candidates: McpConfigCandidate[] = [
    { file: path.join(homeDir, ".gemini", "antigravity", "mcp_config.json"), baseDir: homeDir, source: "Antigravity" },
    { file: path.join(homeDir, ".qoder", "mcp.json"), baseDir: homeDir, source: "Qoder" },
    { file: path.join(homeDir, ".qoder-cn", "mcp.json"), baseDir: homeDir, source: "Qoder CN" },
    { file: path.join(homeDir, ".claude.json"), baseDir: homeDir, source: "Claude Code" },
  ]

  const seenWorkspaces = new Set<string>()
  for (const workspaceDir of options?.workspaceDirs ?? []) {
    const workspace = path.resolve(workspaceDir)
    const key = pathKey(workspace)
    if (seenWorkspaces.has(key)) continue
    seenWorkspaces.add(key)
    candidates.push({ file: path.join(workspace, ".mcp.json"), baseDir: workspace, source: "工作区 .mcp.json" })
  }

  const summaries: HostMcpServerSummary[] = []
  for (const candidate of candidates) {
    const config = await readMcpConfig(candidate)
    if (!config || !isRecord(config.mcpServers)) continue
    for (const name of Object.keys(config.mcpServers).sort()) {
      const rawConfig = config.mcpServers[name]
      if (!isRecord(rawConfig)) continue
      const { transport, snippet } = sanitizeMcpSnippet(name, rawConfig)
      summaries.push({ name, transport, source: candidate.source, snippet })
    }
  }
  return summaries
}
