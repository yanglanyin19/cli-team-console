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
import { childLedgerEnabled, sharedChildLedger, type ChildLedger } from "./runtime/child-ledger.js"
import { processStartTime } from "./process-identity.js"
import { ev, formatError, isRecord, truncateBytes } from "./util.js"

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
  return "0.31.0"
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
  currentValue?: string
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

/** Raised when an explicitly requested model is unavailable or cannot be applied over ACP (fail-closed). */
export class AcpModelUnavailableError extends Error {
  readonly isModelUnavailable = true
  constructor(message: string) {
    super(message)
    this.name = "AcpModelUnavailableError"
  }
}

export type AcpProviderProfile = "antigravity" | "doubao" | "opencode"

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
  /** ChildLedger ownership registration (HD-02); defaults to sharedChildLedger. */
  childLedger?: ChildLedger
  taskId?: string
  providerId?: string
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
  if (opts.providerProfile === "opencode") {
    return ["acp"]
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
  const sources = [isRecord(toolCall.rawInput) ? toolCall.rawInput : undefined, isRecord(toolCall.args) ? toolCall.args : undefined]
  let direct: string | undefined
  for (const src of sources) for (const k of ["CommandLine", "command", "cmd"] as const) if (!direct) direct = asNonEmptyString(src?.[k])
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
        ev("raw", "system", truncateBytes(serializeBounded(params), MAX_ACP_TEXT_BYTES), { source: "acp" }),
      ],
    }
  }
  const update = params.update
  const kind = asNonEmptyString(update.sessionUpdate) ?? "unknown"

  if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
    const chunk = extractUpdateChunkText(update)
    if (!chunk) return { events: [] }
    const text = truncateBytes(chunk, MAX_ACP_TEXT_BYTES)
    return kind === "agent_message_chunk"
      ? { assistantDelta: chunk, events: [ev("message", "assistant", text)] }
      : { events: [ev("message", "assistant", text, { thought: true })] }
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
        ev("status", "system", typeof update.used === "number" && typeof update.size === "number"
              ? `ACP 上下文用量：${update.used}/${update.size}`
              : "ACP 用量更新", { kind: "usage_update", usage }),
      ],
    }
  }

  // Pure session metadata frames carry no user-visible transcript content.
  if (kind === "available_commands_update" || kind === "config_option_update" || kind === "current_mode_update") {
    return { events: [] }
  }

  return {
    events: [
      ev("raw", "system", truncateBytes(serializeBounded(update), MAX_ACP_TEXT_BYTES), { source: "acp", sessionUpdate: kind }),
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
  private msgId = 0
  private pending = new Map<string, PendingRpc>()
  private handshake: AcpHandshake | null = null
  private sessId: string | undefined
  private lastModeUpdateId: string | undefined
  private modeUpdateSeq = 0
  private closed = false
  private closePromise: Promise<void> | null = null
  private exited = false
  private iTimer: NodeJS.Timeout | null = null
  private errTail = ""
  private gen = 0
  private turnGen: number | null = null
  private tDone = false
  private staleN = 0
  private readonly pendKeys = new Set<string>()
  private ledgerPid: number | undefined
  private ledgerRef: ChildLedger | undefined

  private unregisterLedger(): void {
    const pid = this.ledgerPid
    if (pid === undefined) return
    this.ledgerPid = undefined
    const ledger = this.ledgerRef
    this.ledgerRef = undefined
    try { ledger?.unregister(pid) } catch { /* best effort */ }
  }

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
    return this.errTail
  }

  /** Current turn generation; every `beginTurn`/`endTurn` advances it. */
  getGeneration(): number {
    return this.gen
  }

  /** Count of late frames dropped because their turn had already closed. */
  getStaleDroppedCount(): number {
    return this.staleN
  }

  /** True while the child process is spawned and still running (memory + exit events only). */
  isAlive(): boolean {
    return (
      !this.closed &&
      !this.exited &&
      this.child !== null &&
      this.child.exitCode === null &&
      this.child.signalCode === null
    )
  }

  /** Child process PID when a child handle exists. */
  pid(): number | undefined {
    return this.child?.pid
  }

  /** Best-effort process-tree kill without the graceful-close dance. */
  async killTree(graceMs = 800): Promise<void> {
    const child = this.child
    if (!child || this.exited || child.exitCode !== null || child.signalCode !== null) return
    await killProcessTree(child, graceMs).then(() => {}, () => {})
  }

  /** Open a new turn generation; late frames from earlier turns become stale. */
  beginTurn(): number {
    this.gen += 1
    this.turnGen = this.gen
    this.tDone = false
    return this.gen
  }

  /** Close the given (or active) turn so any later frame is stale. */
  endTurn(gen?: number): number {
    if (gen === undefined || gen === this.turnGen) {
      this.turnGen = null
      this.tDone = true
      this.gen += 1
    }
    return this.gen
  }

  private clearIT(): void {
    if (this.iTimer) {
      clearTimeout(this.iTimer)
      this.iTimer = null
    }
  }

  private bumpIdle(): void {
    this.clearIT()
    if (this.closed) return
    const ms = this.opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
    if (ms <= 0) return
    this.iTimer = setTimeout(() => {
      // 回合进行中（等待长工具调用等）5 分钟无帧并不等于会话死亡：只上报
      // 活跃回合 idle 信号并重新计时，绝不强杀正在执行的任务回合。
      const activeTurn = this.turnGen !== null
      this.emit("idleTimeout", { activeTurn })
      if (activeTurn) {
        this.bumpIdle()
        return
      }
      void this.close()
    }, ms)
    this.iTimer.unref()
  }

  private wFrame(frame: Record<string, unknown>): void {
    const stdin = this.child?.stdin
    if (!stdin || stdin.destroyed || !stdin.writable) {
      throw new Error("ACP 标准输入不可写")
    }
    this.bumpIdle()
    stdin.write(`${JSON.stringify(frame)}\n`, "utf8")
  }

  private sReq(method: string, params: Record<string, unknown>, timeoutOverrideMs?: number, isPrompt = false): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("ACP 会话已关闭"))
    const id = ++this.msgId
    const key = String(id)
    const timeoutMs = timeoutOverrideMs ?? this.opts.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS
    if (isPrompt) this.pendKeys.add(key)
    return new Promise<unknown>((resolve, reject) => {
      const done = (ok: boolean, val: unknown): void => {
        this.pending.delete(key)
        this.pendKeys.delete(key)
        clearTimeout(timer)
        if (ok) resolve(val)
        else reject(val)
      }
      const timer = setTimeout(() => {
        done(false, new Error(isPrompt ? `ACP ${method} 超时` : `ACP 请求超时（${method}）`))
      }, timeoutMs)
      this.pending.set(key, { resolve: (v) => done(true, v), reject: (e) => done(false, e), timer })
      try {
        this.wFrame({ jsonrpc: "2.0", id, method, params })
      } catch (error) {
        done(false, error instanceof Error ? error : new Error(formatError(error)))
      }
    })
  }

  private sNote(method: string, params: Record<string, unknown>): void {
    if (this.closed) return
    try {
      this.wFrame({ jsonrpc: "2.0", method, params })
    } catch {
      // Ignore write failures during shutdown/cancel.
    }
  }

  private hLine(line: string): void {
    if (this.closed) return
    if (!line.trim()) return
    this.bumpIdle()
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
        if (this.turnGen === null) {
          this.staleN += 1
          this.emit("stale", { method: "session/request_permission", generation: this.gen })
          // Answer immediately so the child never hangs waiting on a dead turn.
          try {
            this.wFrame({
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
        request.generation = this.gen
        this.emit("permission", request)
        return
      }
      // Refuse unsupported reverse RPCs cleanly so the server does not stall.
      try {
        this.wFrame({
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
        const updateKind = isRecord(parsed.params) && isRecord(parsed.params.update)
          ? parsed.params.update.sessionUpdate
          : undefined
        if (updateKind === "current_mode_update" && isRecord(parsed.params) && isRecord(parsed.params.update)) {
          const modeId = asNonEmptyString(parsed.params.update.modeId)
          this.modeUpdateSeq += 1
          if (modeId) this.lastModeUpdateId = modeId
        }
        if (updateKind === "available_commands_update" || updateKind === "config_option_update" || updateKind === "current_mode_update") {
          return
        }
        if (this.tDone && this.turnGen === null) {
          this.staleN += 1
          this.emit("stale", { method: "session/update", generation: this.gen })
          return
        }
        this.emit("update", parsed.params, this.gen)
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
        if (code === -32000 || /\b(?:auth(?:entication|orization)?|login|unauthenticated|unauthorized)\b/i.test(message)) {
          const loginHint = this.opts.providerProfile === "doubao"
            ? "请先完成豆包 CLI 登录"
            : this.opts.providerProfile === "opencode"
              ? "请先运行 opencode auth login 完成登录"
              : "请先运行 agy acp --login 完成登录"
          entry.reject(new AcpAuthError(`${message}（${loginHint}）`))
        } else {
          entry.reject(new Error(code !== undefined ? `[${code}] ${message}` : message))
        }
        return
      }
      entry.resolve(parsed.result)
    }
  }

  private rejAll(reason: string): void {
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
    // HD-02: register immediately on child PID creation; unregister on exit/close.
    if (child.pid && childLedgerEnabled()) {
      const ledger = this.opts.childLedger ?? sharedChildLedger
      this.ledgerPid = child.pid
      this.ledgerRef = ledger
      ledger.register({
        pid: child.pid,
        exePath: spec.file,
        startedAtIso: new Date().toISOString(),
        ownerPid: process.pid,
        ownerStartToken: processStartTime(),
        providerId: this.opts.providerId ?? this.opts.providerProfile ?? "acp",
        ...(this.opts.taskId ? { taskId: this.opts.taskId } : {}),
      })
      child.once("exit", () => this.unregisterLedger())
      child.once("close", () => this.unregisterLedger())
    }
    child.stdin?.on("error", () => {})
    child.stdout?.setEncoding("utf8")
    child.stderr?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => {
      for (const line of this.splitter.push(chunk)) this.hLine(line)
    })
    child.stderr?.on("data", (chunk: string) => {
      this.errTail = truncateBytes(this.errTail + chunk, 64 * 1024)
      this.emit("stderr", chunk)
    })
    child.on("error", (error) => {
      this.exited = true
      this.rejAll(`ACP 进程启动失败: ${formatError(error)}`)
      this.emit("exit", { code: null, signal: null, error: formatError(error) })
    })
    child.on("close", (code, signal) => {
      this.exited = true
      for (const line of this.splitter.flush()) this.hLine(line)
      this.clearIT()
      this.rejAll(`ACP 进程已退出（code=${code ?? "null"}）`)
      this.emit("exit", { code, signal })
    })
    this.bumpIdle()

    const raw = await this.sReq("initialize", {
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
    if (authMethods.length === 0 && this.opts.providerProfile !== "opencode") {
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

  private pSess(raw: unknown, fallbackSessionId?: string): AcpSessionInfo {
    const rec = isRecord(raw) ? raw : {}
    const sessionId =
      asNonEmptyString(rec.sessionId) ?? asNonEmptyString(rec.session_id) ?? fallbackSessionId
    if (!sessionId) throw new Error("ACP 会话响应未返回有效 sessionId")

    const idList = (arr: unknown, pick: (o: Record<string, unknown>) => string | undefined): string[] | undefined =>
      Array.isArray(arr) ? arr.filter(isRecord).map(pick).filter((x): x is string => !!x) : undefined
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
          const currentValue = typeof opt.currentValue === "string" ? opt.currentValue : undefined
          return [
            {
              id,
              category: asNonEmptyString(opt.category),
              ...(currentValue !== undefined ? { currentValue } : {}),
              ...(values.length ? { values } : {}),
            },
          ]
        })
      : undefined

    const modeOpt = configOptions?.find((o) => o.category === "mode" || o.id === "mode")
    const modelOpt = configOptions?.find((o) => o.category === "model" || o.id === "model")
    const modes = isRecord(rec.modes) ? rec.modes : undefined
    const currentModeId = asNonEmptyString(modes?.currentModeId) ?? (!modes ? asNonEmptyString(modeOpt?.currentValue) : undefined)
    const availableModeIds = idList(modes?.availableModes, (m) => asNonEmptyString(m.id)) ?? (!modes ? modeOpt?.values : undefined)
    const models = isRecord(rec.models) ? rec.models : undefined
    const availableModelIds = idList(models?.availableModels, (m) => asNonEmptyString(m.modelId) ?? asNonEmptyString(m.id)) ?? (!models ? modelOpt?.values : undefined)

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
    if (opts.additionalDirectories?.length && this.opts.providerProfile !== "opencode") {
      params.additionalDirectories = opts.additionalDirectories
    }
    const raw = await this.sReq("session/new", params)
    const info = this.pSess(raw)
    this.sessId = info.sessionId
    return info
  }

  async loadSession(sessionId: string): Promise<AcpSessionInfo> {
    const caps = this.handshake?.agentCapabilities
    const sessionCaps = isRecord(caps?.sessionCapabilities) ? caps.sessionCapabilities : {}
    if ("resume" in sessionCaps) {
      try {
        const resumed = await this.sReq("session/resume", { sessionId, cwd: this.opts.cwd })
        const info = this.pSess(resumed, sessionId)
        this.sessId = info.sessionId
        return info
      } catch {
        // Specification §7.4: tolerate `session/resume` failures and fall back to `session/load`.
      }
    }
    if (caps?.loadSession === true || "load" in sessionCaps) {
      const loaded = await this.sReq("session/load", { sessionId, cwd: this.opts.cwd })
      const info = this.pSess(loaded, sessionId)
      this.sessId = info.sessionId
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
    const setOpt = (configId: string, value: string): Promise<unknown> =>
      this.sReq("session/set_config_option", { sessionId, configId, value }, 5_000)

    const opencodeModern = this.opts.providerProfile === "opencode" && process.env.CLI_TEAM_ACP_OPENCODE_LEGACY_PREFS !== "1"

    // 1. 会话模式（read -> plan；opencode edit -> build；其他 edit -> accept-edits）
    if (opencodeModern) {
      const modeOpt = session.configOptions?.find((opt) => opt.category === "mode" || opt.id === "mode")
      const modeIds = session.availableModeIds?.length ? session.availableModeIds : modeOpt?.values
      if (prefs.mode === "edit") {
        const writable = (modeIds ?? []).filter((id) => !/^(?:plan|read|readonly|read-only|accept-edits)$/i.test(id))
        const targetMode =
          writable.find((id) => id.toLowerCase() === "build") ??
          writable.find((id) => /build|edit|code|agent|accept/i.test(id)) ??
          (modeIds?.length ? undefined : "build")
        const seqBefore = this.modeUpdateSeq
        try {
          if (!targetMode || targetMode === "plan" || (modeIds?.length ? !modeIds.includes(targetMode) : false)) {
            throw new Error(`无可用写入模式（可选：${(modeIds ?? []).join("/") || "无"}）`)
          }
          if (session.currentModeId !== targetMode || this.lastModeUpdateId === "plan") {
            try {
              await this.sReq("session/set_mode", { sessionId, modeId: targetMode }, 5_000)
              applied.push(`mode=${targetMode}`)
            } catch (setModeErr) {
              if (!modeOpt) throw setModeErr
              try {
                await setOpt(modeOpt.id, targetMode)
                applied.push(`mode=${targetMode}`)
              } catch {
                throw setModeErr
              }
            }
          } else if (session.currentModeId === targetMode) {
            // Already in the requested writable mode.
          }
          if (this.modeUpdateSeq === seqBefore) {
            const modeWaitDeadline = Date.now() + 50
            while (this.modeUpdateSeq === seqBefore && Date.now() < modeWaitDeadline) {
              await new Promise((resolve) => setTimeout(resolve, 5))
            }
          }
          const reportedAfter = this.modeUpdateSeq > seqBefore ? this.lastModeUpdateId : undefined
          const declaredPlan = session.currentModeId === "plan" || this.lastModeUpdateId === "plan"
          const effectiveMode = reportedAfter ?? (declaredPlan ? "plan" : targetMode)
          if (effectiveMode === "plan" || effectiveMode !== targetMode) {
            throw new Error(`模式仍为 ${effectiveMode ?? "未知"}（只读 plan），未切换到 ${targetMode}`)
          }
        } catch (error) {
          // FAIL-CLOSED: an edit task must never run on OpenCode stuck in read-only plan mode.
          throw new Error(`OpenCode ACP 编辑模式切换未生效（目标 ${targetMode ?? "build"}），已拒绝以只读 plan 模式继续：${formatError(error)}`)
        }
      } else if (prefs.mode === "read") {
        const targetMode = !modeIds?.length || modeIds.includes("plan") ? "plan" : undefined
        if (targetMode && session.currentModeId !== targetMode) {
          try {
            await this.sReq("session/set_mode", { sessionId, modeId: targetMode }, 5_000)
            applied.push(`mode=${targetMode}`)
          } catch (error) {
            warnings.push(`ACP 模式切换（${targetMode}）未生效：${formatError(error)}`)
          }
        }
      }
    } else {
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
          await this.sReq("session/set_mode", { sessionId, modeId: targetModeId }, 5_000)
          applied.push(`mode=${targetModeId}`)
        } catch (error) {
          warnings.push(`ACP 模式切换（${targetModeId}）未生效：${formatError(error)}`)
        }
      }
    }

    // 2. 模型选择（opencode 有 model configOption 时直走 set_config_option；显式模型未确认生效即 fail-closed）
    const targetModel = prefs.model?.trim()
    if (targetModel) {
      const modelOpt = session.configOptions?.find(
        (opt) => opt.category === "model" || opt.id.toLowerCase() === "model",
      )
      if (session.availableModelIds && !session.availableModelIds.includes(targetModel)) {
        throw new AcpModelUnavailableError(`ACP 服务端可用模型列表不包含显式指定的模型 ${targetModel}，已拒绝静默使用默认模型`)
      } else if (opencodeModern && modelOpt) {
        try {
          await setOpt(modelOpt.id, targetModel)
          applied.push(`model=${targetModel}`)
        } catch (cfgErr) {
          throw new AcpModelUnavailableError(`ACP 模型设置（${targetModel}）未生效，已拒绝静默使用默认模型：${formatError(cfgErr)}`)
        }
      } else {
        try {
          await this.sReq("session/set_model", { sessionId, modelId: targetModel }, 5_000)
          applied.push(`model=${targetModel}`)
        } catch (error) {
          if (modelOpt) {
            try {
              await setOpt(modelOpt.id, targetModel)
              applied.push(`model=${targetModel}`)
            } catch (cfgErr) {
              throw new AcpModelUnavailableError(`ACP 模型设置（${targetModel}）未生效，已拒绝静默使用默认模型：${formatError(cfgErr)}`)
            }
          } else {
            throw new AcpModelUnavailableError(`ACP 模型设置（${targetModel}）未生效，已拒绝静默使用默认模型：${formatError(error)}`)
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
          await setOpt(effortOpt.id, resolved.effective)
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
    const result = await this.sReq("session/prompt", { sessionId, prompt: [{ type: "text", text }] }, promptTimeoutMs, true)
    if (!isRecord(result)) return { stopReason: "end_turn" }
    return {
      stopReason: asNonEmptyString(result.stopReason) ?? "end_turn",
      usage: isRecord(result.usage) ? result.usage : undefined,
    }
  }

  async cancel(sessionId: string): Promise<void> {
    // Close the turn before notifying: any frame that arrives afterwards is stale.
    this.endTurn()
    this.sNote("session/cancel", { sessionId })
    // Reject the in-flight prompt immediately so callers never hang on cancel.
    for (const key of [...this.pendKeys]) {
      this.pendKeys.delete(key)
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
    if (expectedGeneration !== undefined && expectedGeneration !== this.gen) {
      throw new Error("ACP 授权请求已过期（generation 不匹配）")
    }
    this.wFrame({
      jsonrpc: "2.0",
      id: requestId,
      result: buildAcpPermissionResult(options, decision),
    })
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    if (this.closed) return Promise.resolve()
    this.closePromise = this.closeOnce()
    return this.closePromise
  }

  private async closeOnce(): Promise<void> {
    const child = this.child
    // Bound session/close RPC round-trip to <= 250ms before stdin EOF / tree kill.
    if (this.sessId && child && child.exitCode === null && child.signalCode === null && child.stdin?.writable) {
      const rpc = this.sReq("session/close", { sessionId: this.sessId }, 250).catch(() => undefined)
      let timer: NodeJS.Timeout | undefined
      const bound = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 250)
      })
      await Promise.race([rpc.then(() => undefined), bound]).finally(() => {
        if (timer) clearTimeout(timer)
      })
    }
    this.closed = true
    this.clearIT()
    this.rejAll("ACP 会话已关闭")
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
        }, 50)
        const onClose = (): void => {
          clearTimeout(timer)
          resolve(true)
        }
        child.once("close", onClose)
      })
      if (!exitedQuickly && child.exitCode === null && child.signalCode === null) {
        await killProcessTree(child, 800).catch(() => {})
      }
    }
    this.unregisterLedger()
  }
}
