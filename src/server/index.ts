/**
 * MCP stdio / standalone entry.
 *
 * 0.21.0 startup split: this entry module stays tiny and answers initialize,
 * ping and a cached first-screen team_snapshot immediately. The full server
 * graph (store/health/tasks/tools) lives in ./core.ts and is loaded through a
 * dynamic import that starts right after stdin listeners are attached.
 */
import { readFileSync } from "node:fs"
import path from "node:path"
import { freezeDataDirInfo, serverPaths } from "./paths.js"
import type { CoreApi } from "./core.js"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const SUPPORTED_PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]
const LATEST_PROTOCOL_VERSION = "2025-11-25"
const MAX_REQUEST_BYTES = 10 * 1024 * 1024
const UI_RESOURCE_URI = "ui://cli-team-console/dashboard.html"
const AVATAR_RESOURCE_PREFIX = "ui://cli-team-console/avatar/"
const CAT_ASSET_RESOURCE_PREFIX = "cli-team://asset/cat/"

const MODULE_EVAL_AT = performance.now()
const standaloneMode = process.argv.includes("--mode=standalone")
const inFlightRequests = new Map<string, AbortController>()
const responseSinks = new Map<string | number, (message: Record<string, unknown>) => void>()
let broadcaster: ((message: Record<string, unknown>) => void) | null = null
let closing = false
let initializeServedAt: number | null = null
let clientSupportsRoots = false
let rootsInitialized = false
const queuedRootsMessages: unknown[] = []

function readServerVersion(root: string): string {
  try {
    const raw = JSON.parse(readFileSync(path.join(root, "dist", "build.json"), "utf8"))
    if (isRecord(raw) && typeof raw.version === "string" && raw.version.trim()) return raw.version.trim()
  } catch {
    // Fall through to the manifest default.
  }
  return "0.21.0"
}

// Freeze the data directory before any path helper runs; the cached snapshot
// fast path below reads straight from this frozen location.
freezeDataDirInfo()
const entryPaths = serverPaths()
const serverVersion = readServerVersion(entryPaths.root)
const processStartAt = 0

function pluginRootDist(): string {
  return path.join(entryPaths.root, "dist")
}

function writeMessage(message: Record<string, unknown>): void {
  const id = message.id
  if ((typeof id === "string" || typeof id === "number") && responseSinks.has(id)) {
    const sink = responseSinks.get(id)
    responseSinks.delete(id)
    sink?.({ jsonrpc: "2.0", ...message })
    return
  }
  if (standaloneMode) {
    broadcaster?.({ jsonrpc: "2.0", ...message })
    return
  }
  if (process.stdout.destroyed) return
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
}

function reply(id: string | number, result: Record<string, unknown>): void {
  writeMessage({ id, result })
}

function replyError(id: string | number | null, code: number, message: string, data?: unknown): void {
  writeMessage({
    id,
    error: {
      code,
      message,
      ...(data === undefined ? {} : { data }),
    },
  })
}

function initialize(params: Record<string, unknown>): Record<string, unknown> {
  clientSupportsRoots = isRecord(params.capabilities) && isRecord(params.capabilities.roots)
  if (core) core.setRootsSupported(clientSupportsRoots)
  const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : ""
  const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION
  return {
    protocolVersion,
    capabilities: {
      tools: { listChanged: false },
      resources: { subscribe: false, listChanged: false },
      logging: {},
    },
    serverInfo: {
      name: "cli-team-console",
      title: "CLI 团队控制台",
      version: serverVersion,
    },
    instructions:
      "本 Server 监督本机编程 CLI。先调用 team_snapshot。派发任务用 team_delegate，等待用 team_wait，追加指令用 team_send，停止用 team_cancel。CLI 请求授权时由用户在控制台调用 team_approve 回传决定，不得自行批准。写任务默认使用独立 Git worktree，不自动提交或合并。不得读取凭证，不得默认绕过 CLI 权限。",
  }
}

// ---- lazy core ------------------------------------------------------------

let core: CoreApi | null = null
let corePromise: Promise<CoreApi> | null = null

function loadCore(): Promise<CoreApi> {
  if (!corePromise) {
    corePromise = import("./core.js")
      .then((mod) => {
        const api = mod.createCore({
          standaloneMode,
          serverVersion,
          writeMessage,
          getBroadcaster: () => broadcaster,
          timings: { processStartAt, mainEvalAt: MODULE_EVAL_AT },
        })
        core = api
        api.setRootsSupported(clientSupportsRoots)
        if (rootsInitialized) api.onInitialized()
        if (initializeServedAt !== null) api.markInitializeServedAt(initializeServedAt)
        for (const message of queuedRootsMessages.splice(0)) {
          try {
            api.handleRootsResponse(message)
          } catch {
            // ignore malformed host responses
          }
        }
        return api
      })
      .catch((error) => {
        // 避免瞬态加载失败把 corePromise 永久卡在 rejected 状态。
        corePromise = null
        throw error
      })
  }
  return corePromise
}

// ---- fast cached first snapshot -------------------------------------------

function snapshotCacheEnabled(): boolean {
  const raw = (process.env.CLI_TEAM_SNAPSHOT_DISK_CACHE ?? "").trim().toLowerCase()
  if (raw === "0" || raw === "false" || raw === "off") return false
  if (raw === "1" || raw === "true" || raw === "on") return true
  try {
    const cfg = JSON.parse(readFileSync(path.join(entryPaths.data, "config.json"), "utf8")) as unknown
    if (isRecord(cfg) && isRecord(cfg.featureOverrides) && cfg.featureOverrides.snapshotDiskCache === false) {
      return false
    }
  } catch {
    // 配置文件不存在或不可解析时按默认开启处理。
  }
  return true
}

function tryCachedSnapshot(args: unknown): Record<string, unknown> | null {
  if (!snapshotCacheEnabled()) return null
  if (!isRecord(args)) return null
  if (args.refreshHealth === true || args.incremental === true || args.sinceRevision !== undefined) return null
  const file = path.join(entryPaths.data, "snapshot-cache.json")
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(file, "utf8")) as unknown
  } catch {
    return null
  }
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.snapshot)) return null
  const cached = raw.snapshot as Record<string, unknown>
  if (!isRecord(cached.config) || !Array.isArray(cached.tasks) || typeof cached.revision !== "number") return null
  const savedAt = typeof raw.savedAt === "string" ? raw.savedAt : new Date().toISOString()
  const sessionId = typeof args.sessionId === "string" ? args.sessionId.trim() : ""
  // 首屏缓存只用于“先画出框架”，绝不携带可点击的审批/看门狗提示：
  // 旧进程、旧工作区留下的待审按钮点下去会命中已失效的请求甚至误杀进程。
  const rawTasks = Array.isArray(cached.tasks) ? cached.tasks : []
  const safeTasks = rawTasks
    .filter((task): task is Record<string, unknown> => isRecord(task))
    .map((task) => {
      const { approval: _dropApproval, pendingApprovals: _dropPending, watchdogPrompt: _dropWatchdog, ...rest } = task
      void _dropApproval
      void _dropPending
      void _dropWatchdog
      return rest
    })
  const snapshot = {
    ...cached,
    tasks: safeTasks,
    ...(sessionId ? { currentSessionId: sessionId } : {}),
    cached: true,
    cachedAt: savedAt,
    _perf: {
      refreshMs: 0,
      snapshotMs: 0,
      totalMs: 0,
      taskCount: safeTasks.length,
    },
  }
  const total = safeTasks.length
  return {
    content: [
      {
        type: "text",
        text: `团队快照（首屏磁盘缓存 ${savedAt}，共 ${total} 个任务；后台正在刷新真实状态与探活结果）。`,
      },
    ],
    structuredContent: snapshot,
  }
}

// ---- request handling -----------------------------------------------------

async function handleRequest(request: unknown): Promise<void> {
  if (!isRecord(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    replyError(null, -32600, "Invalid request")
    return
  }
  if (request.id === undefined) {
    if (request.method === "notifications/initialized") {
      rootsInitialized = true
      if (core) core.onInitialized()
      else void loadCore().then((api) => api.onInitialized())
    }
    // 通知类消息无需回复；notifications/cancelled 用于取消进行中的 tools/call。
    if (request.method === "notifications/cancelled" && isRecord(request.params)) {
      const rawId = request.params.requestId
      if (typeof rawId === "string" || typeof rawId === "number") {
        const controller = inFlightRequests.get(String(rawId))
        if (controller) {
          const rawReason = request.params.reason
          const reason = typeof rawReason === "string" && rawReason.trim() ? rawReason : "cancelled"
          controller.abort(reason)
          inFlightRequests.delete(String(rawId))
        }
      }
    }
    return
  }
  if (typeof request.id !== "string" && typeof request.id !== "number") {
    replyError(null, -32600, "Invalid request identifier")
    return
  }
  const id = request.id
  const params = request.params === undefined ? {} : request.params
  if (!isRecord(params)) {
    replyError(id, -32602, "Parameters must be an object")
    return
  }
  const method = request.method
  try {
    switch (method) {
      case "initialize": {
        reply(id, initialize(params))
        if (initializeServedAt === null) {
          initializeServedAt = performance.now()
          if (core) core.markInitializeServedAt(initializeServedAt)
        }
        // Reply first, then start loading the core graph in the background so
        // the handshake is never delayed by heavy module parsing.
        setTimeout(() => void loadCore(), 0)
        return
      }
      case "ping":
        reply(id, {})
        return
      case "tools/list": {
        const api = await loadCore()
        reply(id, { tools: api.toolDefinitions() })
        return
      }
      case "resources/list": {
        const api = await loadCore()
        reply(id, api.resourcesList())
        return
      }
      case "resources/templates/list":
        reply(id, { resourceTemplates: [] })
        return
      case "prompts/list":
        reply(id, { prompts: [] })
        return
      case "resources/read": {
        if (typeof params.uri !== "string" || !params.uri.trim()) {
          replyError(id, -32602, "resources/read requires a uri")
          return
        }
        const uri = params.uri
        const isAvatar = uri.startsWith(AVATAR_RESOURCE_PREFIX)
        const isCatAsset = uri.startsWith(CAT_ASSET_RESOURCE_PREFIX)
        if (uri !== UI_RESOURCE_URI && !isAvatar && !isCatAsset) {
          replyError(id, -32602, `Resource not found: ${uri}`)
          return
        }
        const api = await loadCore()
        await api.bootstrap().catch(() => undefined)
        try {
          reply(id, await api.resourcesRead(uri))
        } catch (error) {
          process.stderr.write(`cli-team-console: resources/read failed: ${(error as Error).message}\n`)
          replyError(
            id,
            isAvatar || isCatAsset ? -32602 : -32603,
            isAvatar || isCatAsset ? (error as Error).message : "Failed to read UI resource",
          )
        }
        return
      }
      case "tools/call": {
        if (typeof params.name !== "string" || !params.name.trim()) {
          replyError(id, -32602, "tools/call requires a tool name")
          return
        }
        if (params.arguments !== undefined && !isRecord(params.arguments)) {
          replyError(id, -32602, "Tool arguments must be an object")
          return
        }
        // Fast path: cached first-screen snapshot answers before the store is ready.
        if (params.name === "team_snapshot" && (!core || !core.isStoreReady())) {
          const cached = tryCachedSnapshot(params.arguments)
          if (cached) {
            reply(id, cached)
            setTimeout(() => void loadCore(), 0)
            return
          }
        }
        const controller = new AbortController()
        inFlightRequests.set(String(id), controller)
        try {
          const api = await loadCore()
          await api.bootstrap().catch(() => undefined)
          if (controller.signal.aborted) {
            replyError(id, -32800, "请求已取消")
            return
          }
          const meta = isRecord(params._meta) ? params._meta : {}
          const result = await api.callToolWithMeta(params.name, params.arguments, meta, controller.signal)
          if (controller.signal.aborted) {
            replyError(id, -32800, "请求已取消")
            return
          }
          reply(id, result as unknown as Record<string, unknown>)
          return
        } finally {
          inFlightRequests.delete(String(id))
        }
      }
      case "logging/setLevel":
        reply(id, {})
        return
      case "shutdown":
        reply(id, {})
        return
      default:
        replyError(id, -32601, `Method not supported: ${method}`)
    }
  } catch (error) {
    process.stderr.write(`cli-team-console: ${method} failed: ${(error as Error).message}\n`)
    replyError(id, -32603, "Internal error")
  }
}

function looksLikeResponse(message: unknown): boolean {
  return isRecord(message) && typeof message.method !== "string" && ("result" in message || "error" in message)
}

function handleLine(rawLine: string): void {
  const line = rawLine.trim()
  if (!line) return
  if (Buffer.byteLength(line, "utf8") > MAX_REQUEST_BYTES) {
    process.stderr.write("cli-team-console: request exceeds 10MB, dropped\n")
    replyError(null, -32600, "Request too large")
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    replyError(null, -32700, "Invalid JSON")
    return
  }
  if (Array.isArray(parsed)) {
    replyError(null, -32600, "MCP does not support JSON-RPC batch requests")
    return
  }
  // Responses to server-initiated roots/list are consumed here instead of
  // being treated as malformed client requests.
  if (looksLikeResponse(parsed)) {
    if (core) {
      if (core.handleRootsResponse(parsed)) return
    } else {
      queuedRootsMessages.push(parsed)
      void loadCore()
      return
    }
  }
  void handleRequest(parsed)
}

async function shutdown(reason: string): Promise<void> {
  if (closing) return
  closing = true
  process.stderr.write(`cli-team-console: shutting down (${reason}) at ${new Date().toISOString()}\n`)
  try {
    const api = core ?? (corePromise ? await corePromise : null)
    if (api) await api.shutdown(reason)
  } catch (error) {
    process.stderr.write(`cli-team-console: shutdown failed: ${(error as Error).message}\n`)
  }
  process.exit(0)
}

async function main(): Promise<void> {
  if (standaloneMode) {
    const { startStandalone } = await import("./standalone.js")
    const hostInfo = { name: "cli-team-console standalone", version: serverVersion }
    const hostContext = { displayMode: "fullscreen" }
    const standaloneRoot = path.resolve(process.env.CLI_TEAM_STANDALONE_ROOT ?? process.cwd())
    const handle = await startStandalone({
      distDir: pluginRootDist(),
      hostInfo,
      hostContext,
      readAvatar: async (fileName) => {
        const api = await loadCore()
        return await api.readAvatar(fileName)
      },
      dispatch: (request, respond) => {
        if (isRecord(request) && request.method === "ui/initialize") {
          respond({ id: request.id as string | number, result: { protocolVersion: "2026-01-26", hostInfo, hostCapabilities: {}, hostContext } })
          return
        }
        if (isRecord(request) && request.method === "tools/call" && isRecord(request.params)) {
          const meta = isRecord(request.params._meta) ? request.params._meta : {}
          if (!isRecord(meta["host/request-context-v1"])) request.params._meta = { ...meta, "host/request-context-v1": { cwd: standaloneRoot } }
        }
        const id = isRecord(request) && (typeof request.id === "string" || typeof request.id === "number") ? request.id : null
        if (id !== null) responseSinks.set(id, respond)
        void handleRequest(request).catch((error: unknown) => {
          if (id !== null) responseSinks.delete(id)
          respond({ id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } })
        })
      },
    })
    broadcaster = handle.broadcast
    process.stderr.write(`cli-team-console standalone: ${handle.url}\n`)
    process.on("SIGINT", () => void shutdown("SIGINT"))
    process.on("SIGTERM", () => void shutdown("SIGTERM"))
    process.on("uncaughtException", (error) => {
      process.stderr.write(`cli-team-console: uncaughtException: ${error.stack ?? error.message}\n`)
    })
    process.on("unhandledRejection", (reason) => {
      process.stderr.write(`cli-team-console: unhandledRejection: ${reason instanceof Error ? reason.message : String(reason)}\n`)
    })
    return
  }
  // Attach stdin listeners immediately so MCP initialize/ping/tools/list
  // respond with zero disk-init blocking while core loads concurrently.
  let buffer = ""
  let discardedLongLine = false
  process.stdin.setEncoding("utf8")
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk
    let newlineIndex = buffer.indexOf("\n")
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex)
      buffer = buffer.slice(newlineIndex + 1)
      if (discardedLongLine) {
        discardedLongLine = false
      } else {
        handleLine(line)
      }
      newlineIndex = buffer.indexOf("\n")
    }
    if (Buffer.byteLength(buffer, "utf8") > MAX_REQUEST_BYTES) {
      process.stderr.write("cli-team-console: input buffer exceeds 10MB; discarding until newline\n")
      buffer = ""
      discardedLongLine = true
    }
  })
  process.stdin.on("end", () => void shutdown("stdin end"))
  process.stdin.on("close", () => void shutdown("stdin close"))
  process.stdin.on("error", (error) => {
    process.stderr.write(`cli-team-console: stdin error: ${error.message}\n`)
    void shutdown("stdin error")
  })
  process.stdout.on("error", (error) => {
    process.stderr.write(`cli-team-console: stdout error: ${error.message}\n`)
    process.exit(1)
  })
  process.on("SIGINT", () => void shutdown("SIGINT"))
  process.on("SIGTERM", () => void shutdown("SIGTERM"))
  process.on("uncaughtException", (error) => {
    process.stderr.write(`cli-team-console: uncaughtException: ${error.stack ?? error.message}\n`)
  })
  process.on("unhandledRejection", (reason) => {
    process.stderr.write(`cli-team-console: unhandledRejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}\n`)
  })
  // Keep the process alive while stdin is open, even if no other handles remain.
  process.stdin.resume()
}

void main().catch((error) => {
  process.stderr.write(`cli-team-console: fatal startup error: ${(error as Error).message}\n`)
  process.exit(1)
})
