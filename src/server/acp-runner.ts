/**
 * Antigravity ACP (Agent Client Protocol v1 over stdio NDJSON) session runner.
 *
 * Implements the interactive `agy acp --stdio` transport for Phase 2:
 * - Handshake (`initialize`), session creation/resume/load, prompt, cancel, close
 * - Real-time `session/update` mapping and `session/request_permission` handling
 * - Read-only diagnosis of global `permissions.deny` rules and allow-rule hints
 *
 * This module NEVER writes `~/.gemini/antigravity-cli/settings.json` or any
 * user global config; it contains zero filesystem write imports.
 */
import { spawn, type ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { safeAllowRules } from "./antigravity-policy.js"
import type { ParsedEvent } from "./adapters.js"
import { resolveEffortDegradation } from "../shared/capabilities.js"
import { buildSpawnSpec, killProcessTree, LineSplitter } from "./process.js"
import { providerSpawnEnv } from "./cli-env.js"
import { formatError, isRecord, truncateBytes } from "./util.js"

const MAX_ACP_TEXT_BYTES = 64 * 1024
const MAX_ACP_INFO_CHARS = 2000
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000
const DEFAULT_RPC_TIMEOUT_MS = 30_000

let cachedPackageVersion: string | undefined

/** V32: read the current package/plugin version instead of a stale hard-coded literal. */
function bundledPackageVersion(): string {
  if (cachedPackageVersion) return cachedPackageVersion
  let dir = path.dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 6; depth += 1) {
    try {
      const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as { name?: unknown; version?: unknown }
      if (pkg.name === "cli-team-console" && typeof pkg.version === "string" && pkg.version.trim()) {
        cachedPackageVersion = pkg.version.trim()
        return cachedPackageVersion
      }
    } catch {
      // keep walking up
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return "0.24.0"
}

const PERMISSION_DENIED_TEXT_RE =
  /permission denied|auto-denied|denied by.*(?:rule|policy)|not allowed|blocked by (?:rule|policy)/i

export interface AcpPermissionOption {
  optionId: string
  name?: string
  kind?: string
}

export interface AcpPermissionRequest {
  requestId: string | number
  sessionId?: string
  toolCallId?: string
  toolName: string
  title: string
  command?: string
  question: string
  options: AcpPermissionOption[]
  /** Turn generation this request belongs to; stale requests are dropped. */
  generation?: number
}

export interface AcpHandshake {
  protocolVersion: number
  agentCapabilities: Record<string, unknown>
  agentInfo?: { name?: string; version?: string }
  authMethods: Array<{ id: string; name?: string; description?: string }>
}

export interface AcpSessionConfigOption {
  id: string
  category?: string
  /** 服务端声明的可选值；存在时用于校验降级档位确实可下发。 */
  values?: string[]
}

export interface AcpSessionInfo {
  sessionId: string
  currentModeId?: string
  availableModeIds?: string[]
  availableModelIds?: string[]
  configOptions?: AcpSessionConfigOption[]
}

export interface AcpSessionPreferencesResult {
  applied: string[]
  warnings: string[]
}

export interface AcpPromptResult {
  stopReason: string
  usage?: Record<string, unknown>
}

export type AcpProviderProfile = "antigravity" | "doubao"

export interface AcpRunnerOptions {
  providerProfile?: AcpProviderProfile
  executable: string
  cwd: string
  addDirs?: string[]
  sandboxAvailable?: boolean | "probe"
  mode?: "read" | "edit"
  model?: string
  reasoningEffort?: string
  unrestricted?: boolean
  env?: Record<string, string | undefined>
  idleTimeoutMs?: number
  rpcTimeoutMs?: number
  clientVersion?: string
}

export interface AcpUpdateMapped {
  events: ParsedEvent[]
  assistantDelta?: string
  usage?: Record<string, unknown>
  deniedWithoutPrompt?: {
    toolCallId?: string
    tool: string
    target?: string
  }
}

export interface GlobalAcpRuleDiagnosis {
  broadDeny: boolean
  matchedDenyRules: string[]
}

/** Build ACP CLI flags for `antigravity` or `doubao`. Never enables bypass flags automatically. */
export function buildAcpArgs(opts: {
  providerProfile?: AcpProviderProfile
  cwd?: string
  model?: string
  reasoningEffort?: string
  addDirs?: string[]
  sandboxAvailable?: boolean | "probe"
  mode?: "read" | "edit"
  unrestricted?: boolean
}): string[] {
  if (opts.providerProfile === "doubao") {
    const args = ["acp", "serve"]
    if (opts.cwd) args.push("-C", opts.cwd)
    if (opts.model?.trim()) args.push("--model", opts.model.trim())
    if (opts.reasoningEffort?.trim()) args.push("--effort", opts.reasoningEffort.trim())
    args.push("--permission-mode", opts.mode === "edit" ? "auto" : "plan")
    return args
  }
  const args = ["acp", "--stdio"]
  const seen = new Set<string>()
  for (const dir of opts.addDirs ?? []) {
    if (!dir || seen.has(dir)) continue
    seen.add(dir)
    args.push("--add-dir", dir)
  }
  if (opts.mode === "edit" && opts.sandboxAvailable === true) {
    args.push("--sandbox")
  }
  if (opts.unrestricted === true) {
    args.push("--dangerously-skip-permissions")
  }
  return args
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined
}

function extractCommandString(toolCall: Record<string, unknown>): string | undefined {
  const rawInput = isRecord(toolCall.rawInput) ? toolCall.rawInput : undefined
  const args = isRecord(toolCall.args) ? toolCall.args : undefined
  const direct =
    asNonEmptyString(rawInput?.CommandLine) ??
    asNonEmptyString(rawInput?.command) ??
    asNonEmptyString(rawInput?.cmd) ??
    asNonEmptyString(args?.CommandLine) ??
    asNonEmptyString(args?.command) ??
    asNonEmptyString(args?.cmd)
  if (direct) return direct.slice(0, 4000)
  const kind = asNonEmptyString(toolCall.kind)
  const title = asNonEmptyString(toolCall.title)
  if (kind === "execute" && title) return title.slice(0, 4000)
  return undefined
}

function serializeBounded(value: unknown): string {
  if (value === undefined || value === null) return ""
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
  return raw.length > MAX_ACP_INFO_CHARS ? raw.slice(0, MAX_ACP_INFO_CHARS) : raw
}

/** Parse a `session/request_permission` request payload verified against Antigravity ACP 1.5.25. */
export function parseAcpPermissionRequest(
  requestId: string | number,
  params: unknown,
): AcpPermissionRequest {
  const record = isRecord(params) ? params : {}
  const toolCall = isRecord(record.toolCall) ? record.toolCall : {}
  const toolName = asNonEmptyString(toolCall.name) ?? asNonEmptyString(toolCall.kind) ?? "tool"
  const title = asNonEmptyString(toolCall.title) ?? toolName
  const command = extractCommandString(toolCall)
  const rawOptions = Array.isArray(record.options) ? record.options : []
  const options: AcpPermissionOption[] = rawOptions
    .filter(isRecord)
    .flatMap((opt) => {
      const optionId = asNonEmptyString(opt.optionId)
      if (!optionId) return []
      return [{
        optionId,
        name: asNonEmptyString(opt.name),
        kind: asNonEmptyString(opt.kind),
      }]
    })
  const question = command
    ? `Antigravity 请求授权执行 ${toolName}：${command}`
    : `Antigravity 请求授权：${title}`
  return {
    requestId,
    sessionId: asNonEmptyString(record.sessionId),
    toolCallId: asNonEmptyString(toolCall.toolCallId),
    toolName,
    title,
    command,
    question: question.slice(0, 800),
    options,
  }
}

export type AcpPermissionResult =
  | { outcome: { outcome: "selected"; optionId: string } }
  | { outcome: { outcome: "cancelled" } }

/**
 * Build the JSON-RPC `result` object for a `session/request_permission` response.
 * Fail-closed:
 * - `allow` matches ONLY exact `kind === "allow_once"` (never upgrades to `allow_always`
 *   and never uses loose substring matching); throws when missing.
 * - `deny` matches exact `kind === "reject_once"` then `"reject_always"`, otherwise
 *   returns `{ outcome: { outcome: "cancelled" } }` (never emits hardcoded `"allow"`/`"deny"`).
 */
export function buildAcpPermissionResult(
  options: readonly AcpPermissionOption[],
  decision: "allow" | "deny",
): AcpPermissionResult {
  if (decision === "allow") {
    const exactOnce = options.find((o) => o.kind === "allow_once" && o.optionId.trim().length > 0)
    if (!exactOnce) {
      throw new Error("ACP 授权选项缺少 allow_once，已拒绝自动升级为永久授权或模糊匹配")
    }
    return { outcome: { outcome: "selected", optionId: exactOnce.optionId } }
  }
  const rejectOnce = options.find((o) => o.kind === "reject_once" && o.optionId.trim().length > 0)
  if (rejectOnce) return { outcome: { outcome: "selected", optionId: rejectOnce.optionId } }
  const rejectAlways = options.find((o) => o.kind === "reject_always" && o.optionId.trim().length > 0)
  if (rejectAlways) return { outcome: { outcome: "selected", optionId: rejectAlways.optionId } }
  return { outcome: { outcome: "cancelled" } }
}

function extractUpdateChunkText(update: Record<string, unknown>): string {
  const content = update.content
  if (typeof content === "string") return content
  if (isRecord(content) && typeof content.text === "string") return content.text
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === "string") return item
        if (isRecord(item) && typeof item.text === "string") return item.text
        if (isRecord(item) && isRecord(item.content) && typeof item.content.text === "string") {
          return item.content.text
        }
        return ""
      })
      .join("")
  }
  if (typeof update.text === "string") return update.text
  return ""
}

/** Map one `session/update` notification into `TaskEvent` fragments without throwing. */
export function mapAcpSessionUpdate(params: unknown): AcpUpdateMapped {
  if (!isRecord(params) || !isRecord(params.update)) {
    return {
      events: [
        {
          type: "raw",
          role: "system",
          text: truncateBytes(serializeBounded(params), MAX_ACP_TEXT_BYTES),
          data: { source: "acp" },
        },
      ],
    }
  }
  const update = params.update
  const kind = asNonEmptyString(update.sessionUpdate) ?? "unknown"

  if (kind === "agent_message_chunk") {
    const chunk = extractUpdateChunkText(update)
    if (!chunk) return { events: [] }
    return {
      assistantDelta: chunk,
      events: [{ type: "message", role: "assistant", text: truncateBytes(chunk, MAX_ACP_TEXT_BYTES) }],
    }
  }

  if (kind === "agent_thought_chunk") {
    const chunk = extractUpdateChunkText(update)
    if (!chunk) return { events: [] }
    return {
      events: [
        {
          type: "message",
          role: "assistant",
          text: truncateBytes(chunk, MAX_ACP_TEXT_BYTES),
          data: { thought: true },
        },
      ],
    }
  }

  if (kind === "tool_call" || kind === "tool_call_update") {
    const toolName = asNonEmptyString(update.name) ?? asNonEmptyString(update.kind) ?? "tool"
    const toolCallId = asNonEmptyString(update.toolCallId)
    const status = asNonEmptyString(update.status)
    const title = asNonEmptyString(update.title)
    const command = extractCommandString(update)
    const rawOutputText = serializeBounded(update.rawOutput ?? update.content)
    const data: Record<string, unknown> = {
      toolName,
      ...(toolCallId ? { toolCallId } : {}),
      ...(status ? { state: status } : {}),
      ...(title ? { title } : {}),
      ...(update.rawInput !== undefined ? { rawInput: serializeBounded(update.rawInput) } : {}),
      ...(rawOutputText ? { rawOutput: rawOutputText } : {}),
    }
    const denied =
      (status === "failed" || status === "error" || status === "denied") &&
      PERMISSION_DENIED_TEXT_RE.test(rawOutputText)
    return {
      events: [
        {
          type: "tool",
          role: "tool",
          text: title ? `${toolName}: ${title}` : toolName,
          data,
        },
      ],
      ...(denied
        ? {
            deniedWithoutPrompt: {
              toolCallId,
              tool: toolName,
              target: command ?? title,
            },
          }
        : {}),
    }
  }

  if (kind === "usage_update") {
    const usage: Record<string, unknown> = {}
    if (typeof update.used === "number") usage.used = update.used
    if (typeof update.size === "number") usage.size = update.size
    return {
      usage,
      events: [
        {
          type: "status",
          role: "system",
          text:
            typeof update.used === "number" && typeof update.size === "number"
              ? `ACP 上下文用量：${update.used}/${update.size}`
              : "ACP 用量更新",
          data: { kind: "usage_update", usage },
        },
      ],
    }
  }

  return {
    events: [
      {
        type: "raw",
        role: "system",
        text: truncateBytes(serializeBounded(update), MAX_ACP_TEXT_BYTES),
        data: { source: "acp", sessionUpdate: kind },
      },
    ],
  }
}

const BROAD_DENY_PATTERNS: readonly RegExp[] = [
  /^command\(\*\)$/i,
  /^command\(regex:\s*\.\*\s*\)$/i,
  /^command\(regex:\s*\^\.\*\$\s*\)$/i,
  /^command\(regex:\s*\.\+\s*\)$/i,
  /^command\(regex:\s*\^\.\+\$\s*\)$/i,
]

/** Inspect user global `settings.json` (read-only) for overly broad command deny rules that suppress ACP prompts. */
export function diagnoseGlobalAcpRules(rawSettings: unknown): GlobalAcpRuleDiagnosis {
  if (!isRecord(rawSettings) || !isRecord(rawSettings.permissions)) {
    return { broadDeny: false, matchedDenyRules: [] }
  }
  const deny = Array.isArray(rawSettings.permissions.deny)
    ? rawSettings.permissions.deny.filter((item): item is string => typeof item === "string")
    : []
  const matched = deny.filter((rule) => BROAD_DENY_PATTERNS.some((re) => re.test(rule.trim())))
  return { broadDeny: matched.length > 0, matchedDenyRules: matched }
}

/** Check if a command matches one of the built-in safe allow rules so the UI can suggest adding it (read-only). */
export function suggestAllowRuleForCommand(
  command: string | undefined,
  platform: string,
): string | undefined {
  const cmd = command?.trim()
  if (!cmd) return undefined
  const rules = safeAllowRules(platform, "scoped", "edit")
  for (const rule of rules) {
    const match = /^command\((.+)\)$/.exec(rule)
    if (!match) continue
    const target = match[1]
    if (target.startsWith("regex:")) {
      try {
        const re = new RegExp(`^${target.slice("regex:".length)}$`, "i")
        if (re.test(cmd)) return rule
      } catch {
        continue
      }
    } else if (cmd === target || cmd.startsWith(`${target} `)) {
      return rule
    }
  }
  return undefined
}

export class AcpAuthError extends Error {
  readonly isAuthError = true
  constructor(message: string) {
    super(message)
    this.name = "AcpAuthError"
  }
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  timer: NodeJS.Timeout
}

/**
 * Stateful JSON-RPC 2.0 over stdio NDJSON client for one `agy acp --stdio` child process.
 */
export class AcpSessionRunner extends EventEmitter {
  private readonly opts: AcpRunnerOptions
  private child: ChildProcess | null = null
  private splitter = new LineSplitter(2 * 1024 * 1024)
  private nextId = 0
  private pending = new Map<string, PendingRpc>()
  private handshake: AcpHandshake | null = null
  private activeSessionId: string | undefined
  private closed = false
  private idleTimer: NodeJS.Timeout | null = null
  private stderrTail = ""
  private generation = 0
  private activeTurnGeneration: number | null = null
  private turnClosed = false
  private staleDroppedCount = 0
  private readonly promptPendingKeys = new Set<string>()

  private constructor(opts: AcpRunnerOptions) {
    super()
    this.opts = opts
  }

  static create(opts: AcpRunnerOptions): AcpSessionRunner {
    return new AcpSessionRunner(opts)
  }

  getHandshake(): AcpHandshake | null {
    return this.handshake
  }

  getStderrTail(): string {
    return this.stderrTail
  }

  /** Current turn generation; every `beginTurn`/`endTurn` advances it. */
  getGeneration(): number {
    return this.generation
  }

  /** Count of late frames dropped because their turn had already closed. */
  getStaleDroppedCount(): number {
    return this.staleDroppedCount
  }

  /** True while the child process is spawned and still running. */
  isAlive(): boolean {
    return (
      !this.closed &&
      this.child !== null &&
      this.child.exitCode === null &&
      this.child.signalCode === null
    )
  }

  /** Open a new turn generation; late frames from earlier turns become stale. */
  beginTurn(): number {
    this.generation += 1
    this.activeTurnGeneration = this.generation
    this.turnClosed = false
    return this.generation
  }

  /** Close the given (or active) turn so any later frame is stale. */
  endTurn(gen?: number): number {
    if (gen === undefined || gen === this.activeTurnGeneration) {
      this.activeTurnGeneration = null
      this.turnClosed = true
      this.generation += 1
    }
    return this.generation
  }

  private bumpIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    if (this.closed) return
    const ms = this.opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
    if (ms <= 0) return
    this.idleTimer = setTimeout(() => {
      // 回合进行中（等待长工具调用等）5 分钟无帧并不等于会话死亡：只上报
      // 活跃回合 idle 信号并重新计时，绝不强杀正在执行的任务回合。
      const activeTurn = this.activeTurnGeneration !== null
      this.emit("idleTimeout", { activeTurn })
      if (activeTurn) {
        this.bumpIdleTimer()
        return
      }
      void this.close()
    }, ms)
    this.idleTimer.unref()
  }

  private writeFrame(frame: Record<string, unknown>): void {
    const stdin = this.child?.stdin
    if (!stdin || stdin.destroyed || !stdin.writable) {
      throw new Error("ACP 标准输入不可写")
    }
    this.bumpIdleTimer()
    stdin.write(`${JSON.stringify(frame)}\n`, "utf8")
  }

  private sendRequest(method: string, params: Record<string, unknown>, timeoutOverrideMs?: number): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("ACP 会话已关闭"))
    const id = ++this.nextId
    const key = String(id)
    const timeoutMs = timeoutOverrideMs ?? this.opts.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(key)
        reject(new Error(`ACP 请求超时（${method}）`))
      }, timeoutMs)
      this.pending.set(key, { resolve, reject, timer })
      try {
        this.writeFrame({ jsonrpc: "2.0", id, method, params })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(key)
        reject(error instanceof Error ? error : new Error(formatError(error)))
      }
    })
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    if (this.closed) return
    try {
      this.writeFrame({ jsonrpc: "2.0", method, params })
    } catch {
      // Ignore write failures during shutdown/cancel.
    }
  }

  private handleLine(line: string): void {
    if (this.closed) return
    if (!line.trim()) return
    this.bumpIdleTimer()
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }
    if (!isRecord(parsed)) return

    // Server -> Client request (has `method` and `id`).
    if (typeof parsed.method === "string" && parsed.id !== undefined && parsed.id !== null) {
      const reqId = parsed.id as string | number
      if (parsed.method === "session/request_permission") {
        if (this.activeTurnGeneration === null) {
          this.staleDroppedCount += 1
          this.emit("stale", { method: "session/request_permission", generation: this.generation })
          // Answer immediately so the child never hangs waiting on a dead turn.
          try {
            this.writeFrame({
              jsonrpc: "2.0",
              id: reqId,
              result: buildAcpPermissionResult([], "deny"),
            })
          } catch {
            // Ignore if the process is already gone.
          }
          return
        }
        const request = parseAcpPermissionRequest(reqId, parsed.params)
        request.generation = this.generation
        this.emit("permission", request)
        return
      }
      // Refuse unsupported reverse RPCs cleanly so the server does not stall.
      try {
        this.writeFrame({
          jsonrpc: "2.0",
          id: reqId,
          error: { code: -32601, message: `Unsupported client method: ${parsed.method}` },
        })
      } catch {
        // Ignore if closing.
      }
      return
    }

    // Server -> Client notification.
    if (typeof parsed.method === "string") {
      if (parsed.method === "session/update") {
        if (this.turnClosed && this.activeTurnGeneration === null) {
          this.staleDroppedCount += 1
          this.emit("stale", { method: "session/update", generation: this.generation })
          return
        }
        this.emit("update", parsed.params, this.generation)
      }
      return
    }

    // Response to one of our requests.
    if (parsed.id !== undefined && parsed.id !== null) {
      const key = String(parsed.id)
      const entry = this.pending.get(key)
      if (!entry) return
      this.pending.delete(key)
      clearTimeout(entry.timer)
      if (isRecord(parsed.error)) {
        const code = typeof parsed.error.code === "number" ? parsed.error.code : undefined
        const message = typeof parsed.error.message === "string" ? parsed.error.message : "ACP RPC 错误"
        if (code === -32000 || /auth|login|unauthenticated/i.test(message)) {
          const loginHint = this.opts.providerProfile === "doubao" ? "请先完成豆包 CLI 登录" : "请先运行 agy acp --login 完成登录"
          entry.reject(new AcpAuthError(`${message}（${loginHint}）`))
        } else {
          entry.reject(new Error(code !== undefined ? `[${code}] ${message}` : message))
        }
        return
      }
      entry.resolve(parsed.result)
    }
  }

  private rejectAllPending(reason: string): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new Error(reason))
    }
    this.pending.clear()
  }

  async start(): Promise<AcpHandshake> {
    if (this.handshake) return this.handshake
    const args = buildAcpArgs({
      providerProfile: this.opts.providerProfile,
      cwd: this.opts.cwd,
      model: this.opts.model,
      reasoningEffort: this.opts.reasoningEffort,
      addDirs: this.opts.addDirs,
      sandboxAvailable: this.opts.sandboxAvailable,
      mode: this.opts.mode,
      unrestricted: this.opts.unrestricted,
    })
    const spec = await buildSpawnSpec(this.opts.executable, args)
    const child = spawn(spec.file, spec.args, {
      cwd: this.opts.cwd,
      env: providerSpawnEnv(this.opts.providerProfile ?? "acp", {
        ...process.env,
        NO_COLOR: "1",
        ...(this.opts.env ?? {}),
      }),
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    })
    this.child = child
    child.stdin?.on("error", () => undefined)
    child.stdout?.setEncoding("utf8")
    child.stderr?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => {
      for (const line of this.splitter.push(chunk)) this.handleLine(line)
    })
    child.stderr?.on("data", (chunk: string) => {
      this.stderrTail = truncateBytes(this.stderrTail + chunk, 64 * 1024)
      this.emit("stderr", chunk)
    })
    child.on("error", (error) => {
      this.rejectAllPending(`ACP 进程启动失败: ${formatError(error)}`)
      this.emit("exit", { code: null, signal: null, error: formatError(error) })
    })
    child.on("close", (code, signal) => {
      for (const line of this.splitter.flush()) this.handleLine(line)
      if (this.idleTimer) {
        clearTimeout(this.idleTimer)
        this.idleTimer = null
      }
      this.rejectAllPending(`ACP 进程已退出（code=${code ?? "null"}）`)
      this.emit("exit", { code, signal })
    })
    this.bumpIdleTimer()

    const raw = await this.sendRequest("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: {
        name: "cli-team-console",
        version: this.opts.clientVersion ?? bundledPackageVersion(),
      },
    })
    if (!isRecord(raw) || raw.protocolVersion !== 1) {
      throw new Error(`ACP 握手版本不兼容：${serializeBounded(raw)}`)
    }
    const authMethods = Array.isArray(raw.authMethods)
      ? raw.authMethods.filter(isRecord).flatMap((item) => {
          const id = asNonEmptyString(item.id)
          if (!id) return []
          return [{
            id,
            name: asNonEmptyString(item.name),
            description: asNonEmptyString(item.description),
          }]
        })
      : []
    const agentInfo = isRecord(raw.agentInfo)
      ? { name: asNonEmptyString(raw.agentInfo.name), version: asNonEmptyString(raw.agentInfo.version) }
      : undefined
    const agentCapabilities = isRecord(raw.agentCapabilities) ? raw.agentCapabilities : {}
    if (authMethods.length === 0) {
      const loginHint = this.opts.providerProfile === "doubao" ? "请先完成豆包 CLI 登录" : "请先运行 agy acp --login"
      throw new AcpAuthError(`ACP 未返回可用认证方式，${loginHint}`)
    }
    this.handshake = {
      protocolVersion: 1,
      agentCapabilities,
      agentInfo,
      authMethods,
    }
    return this.handshake
  }

  private parseSessionInfo(raw: unknown, fallbackSessionId?: string): AcpSessionInfo {
    const rec = isRecord(raw) ? raw : {}
    const sessionId =
      asNonEmptyString(rec.sessionId) ?? asNonEmptyString(rec.session_id) ?? fallbackSessionId
    if (!sessionId) throw new Error("ACP 会话响应未返回有效 sessionId")

    const modes = isRecord(rec.modes) ? rec.modes : undefined
    const currentModeId = asNonEmptyString(modes?.currentModeId)
    const availableModeIds = Array.isArray(modes?.availableModes)
      ? modes.availableModes.filter(isRecord).flatMap((m) => {
          const id = asNonEmptyString(m.id)
          return id ? [id] : []
        })
      : undefined

    const models = isRecord(rec.models) ? rec.models : undefined
    const availableModelIds = Array.isArray(models?.availableModels)
      ? models.availableModels.filter(isRecord).flatMap((m) => {
          const id = asNonEmptyString(m.modelId) ?? asNonEmptyString(m.id)
          return id ? [id] : []
        })
      : undefined

    const configOptions = Array.isArray(rec.configOptions)
      ? rec.configOptions.filter(isRecord).flatMap((opt) => {
          const id = asNonEmptyString(opt.id)
          if (!id) return []
          const rawValues: unknown[] | undefined = Array.isArray(opt.options)
            ? opt.options
            : Array.isArray(opt.values)
              ? opt.values
              : undefined
          const values: string[] = rawValues
            ? rawValues.flatMap((item): string[] => {
                if (typeof item === "string") return item ? [item] : []
                if (isRecord(item) && typeof item.value === "string" && item.value) return [item.value]
                return []
              })
            : []
          return [
            {
              id,
              category: asNonEmptyString(opt.category),
              ...(values.length ? { values } : {}),
            },
          ]
        })
      : undefined

    return {
      sessionId,
      ...(currentModeId ? { currentModeId } : {}),
      ...(availableModeIds?.length ? { availableModeIds } : {}),
      ...(availableModelIds?.length ? { availableModelIds } : {}),
      ...(configOptions?.length ? { configOptions } : {}),
    }
  }

  async newSession(opts: { cwd: string; additionalDirectories?: string[] }): Promise<AcpSessionInfo> {
    const params: Record<string, unknown> = {
      cwd: opts.cwd,
      mcpServers: [],
    }
    if (opts.additionalDirectories?.length) {
      params.additionalDirectories = opts.additionalDirectories
    }
    const raw = await this.sendRequest("session/new", params)
    const info = this.parseSessionInfo(raw)
    this.activeSessionId = info.sessionId
    return info
  }

  async loadSession(sessionId: string): Promise<AcpSessionInfo> {
    const caps = this.handshake?.agentCapabilities
    const sessionCaps = isRecord(caps?.sessionCapabilities) ? caps.sessionCapabilities : {}
    if ("resume" in sessionCaps) {
      try {
        const resumed = await this.sendRequest("session/resume", { sessionId, cwd: this.opts.cwd })
        const info = this.parseSessionInfo(resumed, sessionId)
        this.activeSessionId = info.sessionId
        return info
      } catch {
        // Specification §7.4: tolerate `session/resume` failures and fall back to `session/load`.
      }
    }
    if (caps?.loadSession === true || "load" in sessionCaps) {
      const loaded = await this.sendRequest("session/load", { sessionId, cwd: this.opts.cwd })
      const info = this.parseSessionInfo(loaded, sessionId)
      this.activeSessionId = info.sessionId
      return info
    }
    throw new Error("ACP 服务端不支持 session/resume 或 session/load")
  }

  /**
   * Best-effort application of task-level mode, model, and reasoning effort over ACP RPCs.
   * Individual RPC failures are reported as warnings rather than aborting the session so
   * partial or older ACP servers degrade gracefully.
   */
  async applySessionPreferences(
    session: AcpSessionInfo,
    prefs: {
      mode?: "read" | "edit"
      model?: string
      reasoningEffort?: string
    },
  ): Promise<AcpSessionPreferencesResult> {
    const applied: string[] = []
    const warnings: string[] = []
    const sessionId = session.sessionId

    // 1. 会话模式（read -> plan；edit -> accept-edits）
    const targetModeId =
      prefs.mode === "read"
        ? "plan"
        : prefs.mode === "edit" && (!session.availableModeIds || session.availableModeIds.includes("accept-edits"))
          ? "accept-edits"
          : undefined
    if (
      targetModeId &&
      session.currentModeId !== targetModeId &&
      (!session.availableModeIds || session.availableModeIds.includes(targetModeId))
    ) {
      try {
        await this.sendRequest("session/set_mode", { sessionId, modeId: targetModeId }, 5_000)
        applied.push(`mode=${targetModeId}`)
      } catch (error) {
        warnings.push(`ACP 模式切换（${targetModeId}）未生效：${formatError(error)}`)
      }
    }

    // 2. 模型选择（优先 session/set_model，不支持时尝试 configOptions 中的 model 项）
    const targetModel = prefs.model?.trim()
    if (targetModel) {
      if (session.availableModelIds && !session.availableModelIds.includes(targetModel)) {
        warnings.push(`ACP 服务端可用模型列表不包含 ${targetModel}，保持默认模型`)
      } else {
        try {
          await this.sendRequest("session/set_model", { sessionId, modelId: targetModel }, 5_000)
          applied.push(`model=${targetModel}`)
        } catch (error) {
          const modelOpt = session.configOptions?.find(
            (opt) => opt.category === "model" || opt.id.toLowerCase() === "model",
          )
          if (modelOpt) {
            try {
              await this.sendRequest(
                "session/set_config_option",
                {
                  sessionId,
                  configId: modelOpt.id,
                  value: targetModel,
                },
                5_000,
              )
              applied.push(`model=${targetModel}`)
            } catch (cfgErr) {
              warnings.push(`ACP 模型设置（${targetModel}）未生效：${formatError(cfgErr)}`)
            }
          } else {
            warnings.push(`ACP 模型设置（${targetModel}）未生效：${formatError(error)}`)
          }
        }
      }
    }

    // 3. 推理强度：走能力矩阵两级回退，绝不静默丢弃 minimal
    const targetEffort = prefs.reasoningEffort?.trim()
    if (targetEffort) {
      const providerId = this.opts.providerProfile ?? "antigravity"
      const resolved = resolveEffortDegradation(providerId, targetEffort)
      if (resolved.degraded) warnings.push(resolved.degraded.reason)
      const effortOpt = session.configOptions?.find((opt) =>
        /effort|reasoning|thought/i.test(`${opt.category ?? ""} ${opt.id}`),
      )
      if (!effortOpt) {
        warnings.push(`ACP 服务端未声明推理强度选项，配置的 ${targetEffort} 未下发`)
      } else if (!resolved.effective) {
        warnings.push(`ACP 推理强度 ${targetEffort} 不受当前 CLI 支持且无可用降级档位，已省略`)
      } else if (effortOpt.values && !effortOpt.values.includes(resolved.effective)) {
        warnings.push(
          `ACP 推理强度 ${resolved.effective} 不在服务端可选值（${effortOpt.values.join("/")}）内，未下发`,
        )
      } else {
        try {
          await this.sendRequest(
            "session/set_config_option",
            {
              sessionId,
              configId: effortOpt.id,
              value: resolved.effective,
            },
            5_000,
          )
          applied.push(`effort=${resolved.effective}`)
        } catch (error) {
          warnings.push(`ACP 推理强度设置（${resolved.effective}）未生效：${formatError(error)}`)
        }
      }
    }

    return { applied, warnings }
  }

  /** Run one `session/prompt` turn; prompt turns can run much longer than control RPCs. */
  async prompt(sessionId: string, text: string, promptTimeoutMs = 30 * 60_000): Promise<AcpPromptResult> {
    if (this.closed) throw new Error("ACP 会话已关闭")
    const id = ++this.nextId
    const key = String(id)
    this.promptPendingKeys.add(key)
    const result = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(key)
        this.promptPendingKeys.delete(key)
        reject(new Error("ACP session/prompt 超时"))
      }, promptTimeoutMs)
      this.pending.set(key, {
        resolve: (value) => {
          this.promptPendingKeys.delete(key)
          resolve(value)
        },
        reject: (reason) => {
          this.promptPendingKeys.delete(key)
          reject(reason)
        },
        timer,
      })
      try {
        this.writeFrame({
          jsonrpc: "2.0",
          id,
          method: "session/prompt",
          params: { sessionId, prompt: [{ type: "text", text }] },
        })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(key)
        this.promptPendingKeys.delete(key)
        reject(error instanceof Error ? error : new Error(formatError(error)))
      }
    })
    if (!isRecord(result)) return { stopReason: "end_turn" }
    return {
      stopReason: asNonEmptyString(result.stopReason) ?? "end_turn",
      usage: isRecord(result.usage) ? result.usage : undefined,
    }
  }

  async cancel(sessionId: string): Promise<void> {
    // Close the turn before notifying: any frame that arrives afterwards is stale.
    this.endTurn()
    this.sendNotification("session/cancel", { sessionId })
    // Reject the in-flight prompt immediately so callers never hang on cancel.
    for (const key of [...this.promptPendingKeys]) {
      this.promptPendingKeys.delete(key)
      const entry = this.pending.get(key)
      if (!entry) continue
      this.pending.delete(key)
      clearTimeout(entry.timer)
      entry.reject(new Error("ACP 会话已取消"))
    }
  }

  respondPermission(
    requestId: string | number,
    decision: "allow" | "deny",
    options: readonly AcpPermissionOption[] = [],
    expectedGeneration?: number,
  ): void {
    if (expectedGeneration !== undefined && expectedGeneration !== this.generation) {
      throw new Error("ACP 授权请求已过期（generation 不匹配）")
    }
    this.writeFrame({
      jsonrpc: "2.0",
      id: requestId,
      result: buildAcpPermissionResult(options, decision),
    })
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    if (this.activeSessionId && this.child?.stdin?.writable) {
      try {
        this.writeFrame({
          jsonrpc: "2.0",
          id: ++this.nextId,
          method: "session/close",
          params: { sessionId: this.activeSessionId },
        })
      } catch {
        // Best-effort close notification.
      }
    }
    this.rejectAllPending("ACP 会话已关闭")
    const child = this.child
    this.child = null
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.stdin?.end()
      } catch {
        // Ignore stdin end errors.
      }
      const exitedQuickly = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          child.off("close", onClose)
          resolve(false)
        }, 150)
        const onClose = (): void => {
          clearTimeout(timer)
          resolve(true)
        }
        child.once("close", onClose)
      })
      if (!exitedQuickly && child.exitCode === null && child.signalCode === null) {
        await killProcessTree(child, 6000).catch(() => undefined)
      }
    }
  }
}
