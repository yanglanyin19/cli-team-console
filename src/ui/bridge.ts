import { asNumber, asString, isRecord } from "./dom.js"

export type ConnectionState = "connecting" | "connected" | "degraded" | "disconnected"

export interface HostContext {
  theme?: "light" | "dark"
  displayMode?: "inline" | "fullscreen" | "pip" | string
  locale?: string
  styles?: unknown
  availableDisplayModes?: string[]
  [key: string]: unknown
}

export interface HostInfo {
  name?: string
  version?: string
}

export interface HostCapabilities {
  [key: string]: unknown
}

export interface InitializeResult {
  protocolVersion?: string
  hostInfo?: HostInfo
  hostCapabilities?: HostCapabilities
  hostContext?: HostContext
}

export interface BridgeCallbacks {
  onConnection?: (state: ConnectionState, detail?: string) => void
  onHostContext?: (context: HostContext) => void
  onToolResult?: (result: unknown) => void
  onToolCancelled?: (params: unknown) => void
  onTeamChanged?: (revision: number) => void
  onTeardown?: () => void
  /** Standalone idle session expired: UI must stop reconnecting/polling. */
  onSessionExpired?: (detail?: string) => void
}

export interface RequestOptions {
  timeoutMs?: number
  label?: string
}

export class BridgeError extends Error {
  readonly code: string
  readonly timeout: boolean
  readonly detail?: unknown

  constructor(message: string, code: string, timeout = false, detail?: unknown) {
    super(message)
    this.name = "BridgeError"
    this.code = code
    this.timeout = timeout
    this.detail = detail
  }
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (reason: BridgeError) => void
  timer: number
  method: string
  label: string
}

const PROTOCOL_VERSION = "2026-01-26"
const INIT_TIMEOUT_MS = 10_000
const READ_TIMEOUT_MS = 25_000
const WRITE_TIMEOUT_MS = 45_000

/** Standalone serves the app top-level with a one-time token in the fragment. */
function standaloneToken(): string {
  if (typeof window === "undefined" || window.parent !== window) return ""
  if (window.location.protocol !== "http:" && window.location.protocol !== "https:") return ""
  return new URLSearchParams(window.location.hash.slice(1)).get("token") ?? ""
}

function hasStandaloneMeta(): boolean {
  if (typeof document === "undefined") return false
  return document.querySelector('meta[name="cli-team-standalone"]')?.getAttribute("content") === "1"
}

function readRuntimeNonce(): string {
  const fromGlobal = (globalThis as { __CLI_TEAM_NONCE__?: unknown }).__CLI_TEAM_NONCE__
  if (typeof fromGlobal === "string" && fromGlobal.trim()) return fromGlobal.trim()
  if (typeof document !== "undefined") {
    return document.querySelector('meta[name="cli-team-nonce"]')?.getAttribute("content")?.trim() || ""
  }
  return ""
}

export class HostBridge {
  private readonly callbacks: BridgeCallbacks
  private readonly pending = new Map<string | number, PendingRequest>()
  private readonly listener: (event: MessageEvent) => void
  private sequence = 0
  private disposed = false
  private initialized = false
  private state: ConnectionState = "connecting"
  private hostInfo: HostInfo = {}
  private capabilities: HostCapabilities = {}
  private context: HostContext = {}
  private stateDetail = ""
  private httpToken = standaloneToken()
  private events: EventSource | null = null
  /** standalone SSE 是否仍在推送；断线后即使轮询成功也不能算“事件驱动可用”。 */
  private eventsHealthy = false
  /** standalone 会话过期后进入终态：停止重连/轮询，等待用户从终端重开。 */
  private expired = false
  /** 记录转发 tools/call 时剥离 _meta 的 appOnlyWrite 工具，避免影响非 appOnlyWrite 工具的严格参数校验。 */
  private readonly argNonceTools = new Set<string>()

  constructor(callbacks: BridgeCallbacks) {
    this.callbacks = callbacks
    this.listener = (event: MessageEvent) => this.receive(event)
    if (!this.isStandalone) window.addEventListener("message", this.listener)
  }

  get isStandalone(): boolean {
    return Boolean(this.httpToken) || hasStandaloneMeta()
  }

  get connectionState(): ConnectionState {
    return this.state
  }

  get connectionDetail(): string {
    return this.stateDetail
  }

  get hostContext(): HostContext {
    return this.context
  }

  get hostCapabilities(): HostCapabilities {
    return this.capabilities
  }

  get host(): HostInfo {
    return this.hostInfo
  }

  get sessionId(): string | undefined {
    for (const key of ["sessionId", "threadId", "conversationId", "chatId"]) {
      const value = this.context[key]
      if (typeof value === "string" && value.trim()) return value.trim().slice(0, 200)
    }
    return undefined
  }

  get isConnected(): boolean {
    return this.initialized && !this.disposed
  }

  /** True once the standalone idle session has expired; UI must not poll again. */
  get sessionExpired(): boolean {
    return this.expired
  }

  /** True only while the standalone SSE channel is delivering frames. */
  get eventStreamHealthy(): boolean {
    return this.eventsHealthy && this.events !== null && !this.disposed
  }

  hasCapability(name: string): boolean {
    return Boolean(this.capabilities[name])
  }

  async initialize(): Promise<InitializeResult> {
    if (this.disposed) {
      throw new BridgeError("页面已拆除", "teardown")
    }
    if (window.parent === window && !this.isStandalone) {
      this.setConnection("disconnected", "当前页面不在宿主 iframe 中")
      throw new BridgeError("当前页面不在宿主 iframe 中，无法连接 MCP Apps 桥接", "no_parent")
    }
    this.setConnection("connecting", "正在与宿主建立连接")
    const result = await this.request<InitializeResult>(
      "ui/initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        appInfo: { name: "cli-team-console", version: "0.24.0" },
        appCapabilities: {
          tools: { listChanged: false },
        },
      },
      { timeoutMs: INIT_TIMEOUT_MS, label: "ui/initialize" },
    )
    if (!isRecord(result)) {
      throw new BridgeError("宿主返回的连接初始化结果无效", "bad_initialize", false, result)
    }
    this.initialized = true
    if (isRecord(result.hostInfo)) {
      this.hostInfo = {
        name: asString(result.hostInfo.name) || undefined,
        version: asString(result.hostInfo.version) || undefined,
      }
    }
    if (isRecord(result.hostCapabilities)) this.capabilities = result.hostCapabilities
    if (isRecord(result.hostContext)) this.context = { ...result.hostContext }
    this.notify("ui/notifications/initialized", {})
    this.setConnection("connected", "桥接已连接")
    if (this.isStandalone) this.startEvents()
    if (Object.keys(this.context).length > 0) this.callbacks.onHostContext?.(this.context)
    return result
  }

  request<T = unknown>(method: string, params: unknown, options: RequestOptions = {}): Promise<T> {
    if (this.expired) return Promise.reject(new BridgeError("会话已过期，请从终端重新打开控制台链接", "session_expired"))
    if (this.isStandalone) return this.httpRequest<T>(method, params, options)
    if (this.disposed) {
      return Promise.reject(new BridgeError("页面已拆除，无法继续调用", "teardown"))
    }
    const id = `app-${++this.sequence}`
    const label = options.label ?? method
    const timeoutMs = options.timeoutMs ?? READ_TIMEOUT_MS
    const message = { jsonrpc: "2.0", id, method, params }
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        if (!this.pending.has(id)) return
        this.pending.delete(id)
        const timeout = new BridgeError(
          `${label} 在 ${Math.round(timeoutMs / 1000)} 秒内未得到宿主确认`,
          "timeout",
          true,
        )
        reject(timeout)
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
        method,
        label,
      })
      try {
        this.post(message)
      } catch (error) {
        window.clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof BridgeError ? error : new BridgeError("无法向宿主发送消息", "post_failed", false, error))
      }
    })
  }

  async callTool<T = unknown>(
    name: string,
    args: Record<string, unknown> = {},
    mode: "read" | "write" = "read",
  ): Promise<T> {
    const timeoutMs = mode === "write" ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS
    const nonce = readRuntimeNonce()
    const send = async (useArgFallback: boolean): Promise<T> => {
      const payloadArgs = useArgFallback && nonce ? { ...args, _appNonce: nonce } : args
      const meta = !useArgFallback && nonce ? { _meta: { sessionNonce: nonce } } : {}
      const result = await this.request<T>(
        "tools/call",
        { name, arguments: payloadArgs, ...meta },
        { timeoutMs, label: `tools/call ${name}` },
      )
      const toolError = extractCallToolError(result)
      if (toolError) throw new BridgeError(toolError, "tool_error", false, result)
      return result
    }
    const useArg = mode === "write" && !this.isStandalone && this.argNonceTools.has(name) && Boolean(nonce)
    try {
      return await send(useArg)
    } catch (error) {
      // 某些 MCP Apps 宿主会剥离 iframe tools/call 的自定义 _meta；
      // 仅在服务端写前明确报“缺少运行期 sessionNonce”（非错值、非超时、零副作用）时改走 _appNonce 重试一次。
      if (
        !useArg &&
        mode === "write" &&
        !this.isStandalone &&
        Boolean(nonce) &&
        error instanceof BridgeError &&
        error.code === "tool_error" &&
        /需要有效的运行期 sessionNonce/.test(error.message)
      ) {
        this.argNonceTools.add(name)
        return await send(true)
      }
      throw error
    }
  }

  async openLink(url: string): Promise<boolean> {
    if (!this.hasCapability("openLinks")) return false
    const result = await this.request<unknown>("ui/open-link", { url }, { timeoutMs: 10_000, label: "ui/open-link" })
    return !(isRecord(result) && result.isError === true)
  }

  async downloadFile(filename: string, mimeType: string, text: string): Promise<boolean> {
    if (!this.hasCapability("downloadFile")) return false
    const result = await this.request<unknown>(
      "ui/download-file",
      {
        contents: [
          {
            type: "resource",
            resource: {
              uri: `ui://cli-team-console/export/${encodeURIComponent(filename)}`,
              mimeType,
              text,
            },
          },
        ],
      },
      { timeoutMs: 20_000, label: "ui/download-file" },
    )
    return !(isRecord(result) && result.isError === true)
  }

  notify(method: string, params: unknown): void {
    if (this.isStandalone) return
    if (this.disposed) return
    try {
      this.post({ jsonrpc: "2.0", method, params })
    } catch {
      /* notifications are best-effort */
    }
  }

  markDegraded(detail: string): void {
    if (!this.initialized || this.disposed || this.expired) return
    this.setConnection("degraded", detail)
  }

  markConnected(detail = "快照已同步"): void {
    if (!this.initialized || this.disposed || this.expired) return
    if (this.state !== "connected" || this.stateDetail !== detail) this.setConnection("connected", detail)
  }

  /** Enter the terminal expired state: stop SSE, reject in-flight, notify the app. */
  private expireSession(detail = "会话已过期，请从终端重新打开控制台链接"): void {
    if (this.expired) return
    this.expired = true
    this.events?.close()
    this.events = null
    this.eventsHealthy = false
    this.setConnection("disconnected", detail)
    for (const [id, pending] of this.pending) {
      window.clearTimeout(pending.timer)
      pending.reject(new BridgeError(detail, "session_expired"))
      this.pending.delete(id)
    }
    this.callbacks.onSessionExpired?.(detail)
  }

  dispose(): void {
    this.events?.close();this.events = null;this.eventsHealthy = false
    if (this.disposed) return
    this.disposed = true
    window.removeEventListener("message", this.listener)
    for (const [id, pending] of this.pending) {
      window.clearTimeout(pending.timer)
      pending.reject(new BridgeError("页面已拆除，调用已取消", "teardown"))
      this.pending.delete(id)
    }
    this.setConnection("disconnected", "页面已拆除")
  }

  private async httpRequest<T>(method: string, params: unknown, options: RequestOptions): Promise<T> {
    if (this.disposed) throw new BridgeError("页面已拆除，无法继续调用", "teardown")
    if (this.expired) throw new BridgeError("会话已过期，请从终端重新打开控制台链接", "session_expired")
    const label = options.label ?? method
    const timeoutMs = options.timeoutMs ?? READ_TIMEOUT_MS
    const controller = new AbortController()
    const timer = window.setTimeout(() => controller.abort(), timeoutMs)
    try {
      const headers: Record<string, string> = { "content-type": "application/json" }
      if (this.httpToken) headers["x-cli-team-token"] = this.httpToken
      const response = await fetch(`${window.location.origin}/rpc`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: `app-${++this.sequence}`, method, params }),
        signal: controller.signal,
      })
      if (response.status === 401 || response.status === 403) {
        this.expireSession("会话已过期，请从终端重新打开控制台链接")
        throw new BridgeError(`${label} 会话已过期，请从终端重新打开控制台链接`, "session_expired")
      }
      if (response.status !== 200) throw new BridgeError(`${label} 被 standalone 拒绝（HTTP ${response.status}）`, "http_status")
      if (this.httpToken) {
        this.httpToken = ""
        try {
          window.history.replaceState(null, "", window.location.pathname + window.location.search)
        } catch {
          /* ignore history restriction */
        }
      }
      const data: unknown = await response.json()
      if (!isRecord(data)) throw new BridgeError(`${label} 返回无效响应`, "bad_response")
      if (isRecord(data.error)) throw new BridgeError(asString(data.error.message) || `${label} 失败`, "rpc_error", false, data.error)
      return data.result as T
    } catch (error) {
      if (controller.signal.aborted) throw new BridgeError(`${label} 在 ${Math.round(timeoutMs / 1000)} 秒内未得到 standalone 确认`, "timeout", true)
      throw error instanceof BridgeError ? error : new BridgeError(`${label} 无法连接 standalone`, "http_failed", false, error)
    } finally {
      window.clearTimeout(timer)
    }
  }

  private startEvents(): void {
    if (this.disposed || this.events) return
    const source = new EventSource(`${window.location.origin}/events`)
    source.onopen = () => {
      // 重连成功即恢复事件驱动；失败时回退到 1s/4s 轮询。
      this.eventsHealthy = true
      this.setConnection("connected", "standalone 事件流已连接")
    }
    source.onmessage = (event) => {
      this.eventsHealthy = true
      try {
        const data: unknown = JSON.parse(event.data as string)
        if (isRecord(data)) this.handleIncoming(data, typeof data.id === "string" || typeof data.id === "number" ? data.id : null)
      } catch {
        /* ignore malformed frames */
      }
    }
    source.onerror = () => {
      // EventSource 会自动重连，但断线期间必须显式回退到轮询，否则首屏后
      // 一直等事件、不再刷新。onopen 重连成功后再恢复事件驱动。
      this.eventsHealthy = false
      this.markDegraded("standalone 事件流中断，已回退 1s/4s 轮询")
    }
    this.events = source
  }

  private setConnection(state: ConnectionState, detail = ""): void {
    const changed = this.state !== state || this.stateDetail !== detail
    this.state = state
    this.stateDetail = detail
    if (changed) this.callbacks.onConnection?.(state, detail)
  }

  private post(message: unknown): void {
    if (this.disposed) throw new BridgeError("页面已拆除", "teardown")
    window.parent.postMessage(message, "*")
  }

  private receive(event: MessageEvent): void {
    if (this.disposed || event.source !== window.parent) return
    const data: unknown = event.data
    if (!isRecord(data) || data.jsonrpc !== "2.0") return

    const hasId = "id" in data && (typeof data.id === "string" || typeof data.id === "number")
    const isResponse = hasId && ("result" in data || "error" in data) && !("method" in data)
    if (isResponse) {
      this.handleResponse(data)
      return
    }
    if (typeof data.method !== "string") return
    this.handleIncoming(data, hasId ? (data.id as string | number) : null)
  }

  private handleResponse(data: Record<string, unknown>): void {
    const id = data.id as string | number
    const pending = this.pending.get(id)
    if (!pending) return
    this.pending.delete(id)
    window.clearTimeout(pending.timer)
    if ("error" in data) {
      const rawError = data.error
      const message =
        isRecord(rawError) && typeof rawError.message === "string" && rawError.message.length > 0
          ? rawError.message
          : `${pending.label} 返回错误`
      const code =
        isRecord(rawError) && (typeof rawError.code === "number" || typeof rawError.code === "string")
          ? String(rawError.code)
          : "rpc_error"
      pending.reject(new BridgeError(message, code, false, rawError))
      return
    }
    pending.resolve(data.result)
  }

  private handleIncoming(data: Record<string, unknown>, id: string | number | null): void {
    const method = data.method as string
    const params = data.params

    switch (method) {
      case "ping":
        if (id !== null) this.respond(id, {})
        return
      case "ui/notifications/tool-result":
        this.callbacks.onToolResult?.(params)
        return
      case "ui/notifications/tool-cancelled":
        this.callbacks.onToolCancelled?.(params)
        return
      case "ui/notifications/cli-team-changed": {
        const revision = isRecord(params) && typeof params.revision === "number" ? params.revision : 0
        this.callbacks.onTeamChanged?.(revision)
        return
      }
      case "ui/notifications/host-context-changed": {
        const patch = isRecord(params) ? params : {}
        this.context = { ...this.context, ...patch }
        if (patch.theme === "light" || patch.theme === "dark") this.context.theme = patch.theme
        this.callbacks.onHostContext?.(this.context)
        return
      }
      case "ui/resource-teardown":
        if (id !== null) this.respond(id, {})
        this.callbacks.onTeardown?.()
        return
      case "ui/notifications/resource-teardown":
        this.callbacks.onTeardown?.()
        return
      case "ui/notifications/session-expired":
        // Standalone idle session expired: terminal state, no reconnect/poll.
        this.expireSession(
          isRecord(params) && typeof params.message === "string" && params.message.trim()
            ? params.message
            : "会话已过期，请从终端重新打开控制台链接",
        )
        return
      case "ui/notifications/tool-input":
      case "ui/notifications/tool-input-partial":
        return
      default:
        if (id !== null) {
          this.respondError(id, -32601, `不支持的方法：${method}`)
        }
    }
  }

  private respond(id: string | number, result: unknown): void {
    try {
      this.post({ jsonrpc: "2.0", id, result })
    } catch {
      /* ignore */
    }
  }

  private respondError(id: string | number, code: number, message: string): void {
    try {
      this.post({ jsonrpc: "2.0", id, error: { code, message } })
    } catch {
      /* ignore */
    }
  }
}

export function extractCallToolError(result: unknown): string | null {
  if (!isRecord(result)) return null
  if (result.isError !== true) return null
  const content = result.content
  if (Array.isArray(content)) {
    for (const block of content) {
      if (isRecord(block) && block.type === "text" && typeof block.text === "string") return block.text
    }
  }
  if (isRecord(result.error) && typeof result.error.message === "string") return result.error.message
  return "工具返回 isError=true"
}

export function unwrapStructured(result: unknown): unknown {
  if (!isRecord(result)) return result
  if (isRecord(result.structuredContent)) return result.structuredContent
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
        const text = block.text.trim()
        if (text.startsWith("{") || text.startsWith("[")) {
          try {
            return JSON.parse(text) as unknown
          } catch {
            return text
          }
        }
        return text
      }
    }
  }
  return result
}

export function errorText(error: unknown): string {
  if (error instanceof BridgeError) {
    if (error.timeout) return `未确认：${error.message}。已停止本次请求，未自动重试。`
    return error.message
  }
  if (error instanceof Error) return error.message
  if (isRecord(error) && typeof error.message === "string") return error.message
  return typeof error === "string" ? error : "未知错误"
}

export function errorIsTimeout(error: unknown): boolean {
  return error instanceof BridgeError && error.timeout
}

/** 将保存成功态文案（如「模型设置已保存」「已启用 X」）转为自然失败标题，避免「已保存失败」。 */
export function configFailureLabel(label: string): string {
  if (label === "已自动保存") return "自动保存失败"
  if (label.endsWith("已保存")) return `${label.slice(0, -3)}保存失败`
  if (label.endsWith("已开启")) return `${label.slice(0, -3)}开启失败`
  if (label.endsWith("已关闭")) return `${label.slice(0, -3)}关闭失败`
  if (label.includes("已切换为")) return `${label.replace("已切换为", "切换为")}失败`
  if (label.includes("已恢复")) return `${label.replace("已恢复", "恢复")}失败`
  if (label.startsWith("已")) return `${label.slice(1)}失败`
  return `${label}失败`
}

export function resultRevision(result: unknown): number {
  if (isRecord(result) && isRecord(result.structuredContent)) {
    return asNumber(result.structuredContent.revision)
  }
  return -1
}
