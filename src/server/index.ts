import { readFileSync } from "node:fs"
import path from "node:path"
import { HealthService } from "./health.js"
import { RootsRequester } from "./roots.js"
import { distDir, freezeDataDirInfo, pluginRoot, serverPaths } from "./paths.js"
import { recordSessionId, serverIdentity } from "./process-identity.js"
import { Store } from "./store.js"
import { TaskManager, type RequestContext } from "./tasks.js"
import { callTool, createSnapshotPrebuilder, resourcesListResult, resourcesReadResult, toolDefinitions, type SnapshotPrebuilder } from "./tools.js"
import { UI_RESOURCE_URI } from "./ui.js"
import { CAT_ASSET_RESOURCE_PREFIX } from "./assets.js"
import { featureEnabled } from "./features.js"
import { readAvatarFile } from "./avatars.js"
import { startStandalone } from "./standalone.js"
import { AVATAR_RESOURCE_PREFIX } from "../shared/avatars.js"
import { isRecord, nowIso } from "./util.js"

const SUPPORTED_PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]
const LATEST_PROTOCOL_VERSION = "2025-11-25"
const MAX_REQUEST_BYTES = 10 * 1024 * 1024

/** 进行中的 tools/call 请求，key 为 String(id)，供 notifications/cancelled 取消。 */
const inFlightRequests = new Map<string, AbortController>()
const standaloneMode = process.argv.includes("--mode=standalone")
const responseSinks = new Map<string | number, (message: Record<string, unknown>) => void>()
let broadcaster: ((message: Record<string, unknown>) => void) | null = null

function readServerVersion(): string {
  try {
    const raw = JSON.parse(readFileSync(path.join(distDir(), "build.json"), "utf8"))
    if (isRecord(raw) && typeof raw.version === "string" && raw.version.trim()) return raw.version.trim()
  } catch {
    // Fall through to the manifest default.
  }
  return "0.19.4"
}

// Resolve and freeze the data directory at the earliest possible moment: every
// path below (Store, HealthService, TaskManager) and every later reader
// (serverIdentity) must see the same directory for the whole lifetime of this
// process, even if `~/.qoder-cn` appears while it runs.
freezeDataDirInfo()
const paths = serverPaths()
const store = new Store(paths)
const health = new HealthService(store)
const tasks = new TaskManager(store, health)
const roots = new RootsRequester((message) => writeMessage(message))
let closing = false
let readyPromise: Promise<void> | null = null
let cachedWorkspaceRoots: string[] = []
let rootsFetchPromise: Promise<string[]> | null = null
let snapshotPrebuilder: SnapshotPrebuilder | undefined

function refreshWorkspaceRoots(): Promise<string[]> {
  if (!roots.isSupported) return Promise.resolve(cachedWorkspaceRoots)
  if (rootsFetchPromise) return rootsFetchPromise
  rootsFetchPromise = roots
    .list(1500)
    .then((items) => {
      const resolved = items
        .map((item) => item.path)
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      if (resolved.length) cachedWorkspaceRoots = [...new Set(resolved)]
      return cachedWorkspaceRoots
    })
    .catch(() => cachedWorkspaceRoots)
    .finally(() => {
      rootsFetchPromise = null
    })
  return rootsFetchPromise
}

async function ensureReady(): Promise<void> {
  if (readyPromise) await readyPromise
}

const serverVersion = readServerVersion()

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

function toolContext(params: Record<string, unknown>, signal?: AbortSignal): RequestContext & { signal?: AbortSignal } {
  const meta = isRecord(params._meta) ? params._meta : {}
  const rawContext =
    (isRecord(meta["host/request-context-v1"]) && meta["host/request-context-v1"]) ||
    (isRecord(meta["mcp/request-context-v1"]) && meta["mcp/request-context-v1"]) ||
    (isRecord(meta["com.qoder/request-context-v1"]) && meta["com.qoder/request-context-v1"]) ||
    (isRecord(meta["qoder/request-context-v1"]) && meta["qoder/request-context-v1"]) ||
    (isRecord(meta.requestContext) && meta.requestContext) ||
    (isRecord(meta.context) && meta.context) ||
    {}
  const cwd = typeof rawContext.cwd === "string" && rawContext.cwd.trim() && !rawContext.cwd.includes("\u0000")
    ? rawContext.cwd.trim().slice(0, 2048)
    : undefined
  const additionalDirectories = Array.isArray(rawContext.additionalDirectories)
    ? rawContext.additionalDirectories
        .filter((item): item is string => typeof item === "string" && !!item.trim() && !item.includes("\u0000"))
        .slice(0, 32)
        .map((item) => item.trim().slice(0, 2048))
    : []
  const turnContext = isRecord(meta["host/turnContext"])
    ? meta["host/turnContext"]
    : isRecord(meta.turnContext)
      ? meta.turnContext
      : isRecord(meta["com.qoder/turnContext"])
        ? meta["com.qoder/turnContext"]
        : {}
  const sessionId =
    typeof turnContext.sessionId === "string"
      ? turnContext.sessionId.slice(0, 200)
      : typeof rawContext.sessionId === "string"
        ? rawContext.sessionId.slice(0, 200)
        : undefined
  // Process identity reports the most recent request-level sessionId.
  recordSessionId(sessionId)
  const existing: RequestContext = {
    cwd,
    additionalDirectories,
    sessionId,
    workspaceRoots: cachedWorkspaceRoots.length ? [...cachedWorkspaceRoots] : undefined,
  }
  // 透传取消信号：整合阶段由 tasks.wait / health.probeMany 消费 context.signal，
  // 本阶段只完成基建与编译契约，不改动 tasks.ts / tools.ts。
  return { ...existing, ...(signal ? { signal } : {}) } as RequestContext & { signal?: AbortSignal }
}

function initialize(params: Record<string, unknown>): Record<string, unknown> {
  const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : ""
  roots.setSupported(isRecord(params.capabilities) && isRecord(params.capabilities.roots))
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

async function handleRequest(request: unknown): Promise<void> {
  if (!isRecord(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    replyError(null, -32600, "Invalid request")
    return
  }
  if (request.id === undefined) {
    if (request.method === "notifications/initialized" && roots.isSupported) {
      void refreshWorkspaceRoots()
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
        const result = initialize(params)
        if (featureEnabled("startupSnapshotPrebuild")) await ensureReady()
        reply(id, result)
        return
      }
      case "ping":
        reply(id, {})
        return
      case "tools/list": {
        reply(id, { tools: toolDefinitions() })
        return
      }
      case "resources/list":
        reply(id, resourcesListResult())
        return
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
        const isAvatar = params.uri.startsWith(AVATAR_RESOURCE_PREFIX)
        const isCatAsset = params.uri.startsWith(CAT_ASSET_RESOURCE_PREFIX)
        if (params.uri !== UI_RESOURCE_URI && !isAvatar && !isCatAsset) {
          replyError(id, -32602, `Resource not found: ${params.uri}`)
          return
        }
        if (isAvatar || isCatAsset) await ensureReady()
        try {
          reply(id, await resourcesReadResult(params.uri, paths, store))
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
        const controller = new AbortController()
        inFlightRequests.set(String(id), controller)
        try {
          await ensureReady()
          if (roots.isSupported && cachedWorkspaceRoots.length === 0) {
            await refreshWorkspaceRoots()
          }
          // 取消可能发生在等待就绪或工具执行期间，回复前统一检查，避免回写已取消请求。
          if (controller.signal.aborted) {
            replyError(id, -32800, "请求已取消")
            return
          }
          const result = await callTool(
            params.name,
            params.arguments,
            toolContext(params, controller.signal),
            { store, tasks, health, snapshotPrebuilder },
          )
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
  // Responses to server-initiated requests (roots/list) are consumed here
  // instead of being treated as malformed client requests.
  if (roots.handleMessage(parsed)) return
  void handleRequest(parsed)
}

async function shutdown(reason: string): Promise<void> {
  if (closing) return
  closing = true
  process.stderr.write(`cli-team-console: shutting down (${reason}) at ${nowIso()}\n`)
  await ensureReady().catch(() => undefined)
  try {
    await tasks.shutdown()
  } catch (error) {
    process.stderr.write(`cli-team-console: task shutdown failed: ${(error as Error).message}\n`)
  }
  try {
    await store.flushAll()
  } catch (error) {
    process.stderr.write(`cli-team-console: store flush failed: ${(error as Error).message}\n`)
  }
  try {
    await store.releaseWriterLock()
  } catch (error) {
    process.stderr.write(`cli-team-console: writer lock release failed: ${(error as Error).message}\n`)
  }
  process.exit(0)
}

const STARTUP_HEALTH_TTL_MS = 5 * 60_000

async function bootstrap(): Promise<void> {
  const identity = serverIdentity()
  try {
    await store.init()
  } catch (error) {
    process.stderr.write(`cli-team-console: store init failed: ${(error as Error).message}\n`)
  }
  process.stderr.write(
    `cli-team-console ${serverVersion} started; root=${pluginRoot()} data=${paths.data} protocol=${LATEST_PROTOCOL_VERSION}\n`,
  )
  process.stderr.write(
    `cli-team-console identity: pid=${identity.pid} pidStartTime=${identity.pidStartTime} startedAt=${identity.startedAt} dataDirSource=${identity.dataDirSource}\n`,
  )

  if (featureEnabled("startupSnapshotPrebuild")) {
    snapshotPrebuilder = createSnapshotPrebuilder({ store, tasks, health })
    await snapshotPrebuilder.prepare()
  }

  // Only probe enabled providers missing a recent persisted health snapshot.
  const now = Date.now()
  const staleIds = Object.values(store.config.providers)
    .filter((provider) => {
      if (!provider.enabled) return false
      const cached = store.health[provider.id]
      const checkedAt = cached?.checkedAt ? Date.parse(cached.checkedAt) : NaN
      return !cached || !Number.isFinite(checkedAt) || now - checkedAt > STARTUP_HEALTH_TTL_MS
    })
    .map((provider) => provider.id)
  if (staleIds.length) {
    const probeTimer = setTimeout(() => {
      if (closing) return
      void health.probeMany(staleIds, { force: false, lightweight: true }).catch((error) => {
        process.stderr.write(`cli-team-console: background health probe failed: ${(error as Error).message}\n`)
      })
    }, 1500)
    probeTimer.unref()
  }
}

async function main(): Promise<void> {
  if (standaloneMode) {
    const hostInfo = { name: "cli-team-console standalone", version: serverVersion }
    const hostContext = { displayMode: "fullscreen" }
    // Single-directory sandbox: standalone has no host roots, so every tool call
    // is confined to the launch directory unless the operator points the env var
    // elsewhere. This never widens the MCP-mode sandbox.
    const standaloneRoot = path.resolve(process.env.CLI_TEAM_STANDALONE_ROOT ?? process.cwd())
    const handle = await startStandalone({
      distDir: distDir(),
      hostInfo,
      hostContext,
      readAvatar: (fileName) => readAvatarFile(paths, fileName),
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
    // standalone uncaught: a stray rejection must not kill a long-lived workbench.
    process.on("uncaughtException", (error) => {
      process.stderr.write(`cli-team-console: uncaughtException: ${error.stack ?? error.message}
`)
    })
    process.on("unhandledRejection", (reason) => {
      process.stderr.write(`cli-team-console: unhandledRejection: ${reason instanceof Error ? reason.message : String(reason)}
`)
    })
    readyPromise = bootstrap()
    await readyPromise
    return
  }
  // Attach stdin listeners immediately so MCP initialize/tools/list/resources/list
  // respond with zero disk-init blocking while store loads concurrently.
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

  readyPromise = bootstrap()
  await readyPromise
}

void main().catch((error) => {
  process.stderr.write(`cli-team-console: fatal startup error: ${(error as Error).message}\n`)
  process.exit(1)
})
