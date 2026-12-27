/**
 * Standalone transport: a loopback-only HTTP bridge that serves the same
 * single-file app and speaks the same JSON-RPC surface as the MCP transport.
 *
 * Security locks (all mandatory, none optional):
 *   - listen on 127.0.0.1 only, kernel-assigned port
 *   - one-time token in the URL fragment, exchanged for a session cookie
 *   - Origin/Host must match the loopback origin, no CORS, preflight denied
 *   - HttpOnly + SameSite=Strict session with an idle timeout
 *   - static files are served from a fixed dist whitelist, never from disk paths
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { readdir, readFile } from "node:fs/promises"
import http from "node:http"
import path from "node:path"
import { brotliCompressSync, gzipSync } from "node:zlib"
import { markUiNonceIssued, runtimeSessionNonce } from "./runtime-auth.js"

export interface StandaloneOptions {
  distDir: string
  dispatch(request: unknown, respond: (message: Record<string, unknown>) => void): void
  hostInfo: Record<string, unknown>
  hostContext: Record<string, unknown>
  idleTimeoutMs?: number
  /** Idle sweep cadence; overridable so tests can drive expiry deterministically. */
  idleSweepIntervalMs?: number
  /** Server version surfaced by /api/health. */
  version?: string
  /** Readiness probe callback for /api/health (503 until core store is loaded). */
  isReady?: () => boolean
  readAvatar?: (fileName: string) => Promise<{ mime: string; bytes: Buffer; headers: Record<string, string> }>
}

export interface StandaloneHandle {
  url: string
  port: number
  broadcast(message: Record<string, unknown>): void
  close(): Promise<void>
}

const SESSION_COOKIE = "cli_team_session"
const STATIC_FILES: Record<string, string> = { "/": "app.html", "/app.html": "app.html", "/app.js": "app.js", "/app.css": "app.css" }
const MIME: Record<string, string> = {
  "app.html": "text/html; charset=utf-8",
  "app.js": "text/javascript; charset=utf-8",
  "app.css": "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  svg: "image/svg+xml",
}
const CSP = "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'"
const SSE_HEARTBEAT_MS = 15_000
const SSE_RING_SIZE = 256
const IMMUTABLE_CACHE = "public, max-age=31536000, immutable"
const REVALIDATE_CACHE = "public, max-age=0, must-revalidate"
const HASHED_APP_ROUTE = /^\/app\.[a-f0-9]{12}\.(?:js|css)$/
const CONTENT_HASH_TOKEN = /(?:^|[._-])(?:[a-f0-9]{8,}|[A-Z0-9]{8,})(?=[._-]|$)/

function hasContentHash(route: string): boolean {
  return CONTENT_HASH_TOKEN.test(path.posix.basename(route))
}

/** SSE frame telling the client its idle session has expired (D3 / V17). */
const SESSION_EXPIRED_FRAME =
  `data: ${JSON.stringify({ jsonrpc: "2.0", method: "ui/notifications/session-expired", params: { reason: "idle_timeout" } })}\n\n`

interface CachedAsset {
  bytes: Buffer
  hash: string
  etag: string
  mime: string
  immutable: boolean
  br?: Buffer
  gzip?: Buffer
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

function sessionOf(request: http.IncomingMessage): string {
  for (const part of (request.headers.cookie ?? "").split(";")) {
    const [key, value] = part.split("=")
    if (key?.trim() === SESSION_COOKIE) return (value ?? "").trim()
  }
  return ""
}

function deny(response: http.ServerResponse, code = 403): void {
  if (!response.headersSent) response.writeHead(code, { "content-type": "text/plain; charset=utf-8" })
  response.end(code === 404 ? "not found" : "forbidden")
}

/** Build the in-memory asset cache with 12-hex SHA-256 hashes and br/gzip variants. */
async function buildAssetCache(distDir: string, assetsRoot: string, cacheEnabled: boolean): Promise<Map<string, CachedAsset>> {
  const assets = new Map<string, CachedAsset>()
  const add = (route: string, bytes: Buffer, mime: string, immutable: boolean, hashedAlias = false): void => {
    const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 12)
    const asset: CachedAsset = {
      bytes, hash, etag: `"${hash}"`, mime, immutable,
      ...(cacheEnabled ? { br: brotliCompressSync(bytes), gzip: gzipSync(bytes) } : {}),
    }
    assets.set(route, asset)
    if (hashedAlias) {
      const ext = path.extname(route)
      const hashedRoute = ext
        ? `${route.slice(0, -ext.length)}.${hash}${ext}`
        : `${route}.${hash}`
      assets.set(hashedRoute, { ...asset, immutable: true })
    }
  }
  const readOptional = async (name: string): Promise<Buffer | null> => {
    try { return await readFile(path.join(distDir, name)) } catch { return null }
  }
  const css = await readOptional("app.css")
  const js = await readOptional("app.js")
  // Unhashed routes revalidate via ETag/304; their content-hashed aliases are immutable.
  if (css) add("/app.css", css, MIME["app.css"], false, true)
  if (js) add("/app.js", js, MIME["app.js"], false, true)
  const cssHash = assets.get("/app.css")?.hash ?? "none"
  const jsHash = assets.get("/app.js")?.hash ?? "none"
  // app.html is not immutable: its nonce/meta placeholders are process-bound.
  markUiNonceIssued()
  const html = await readOptional("app.html")
  if (html) {
    const shell = html.toString("utf8")
      .replace("/* APP_STYLE */", () =>
        `<meta name="cli-team-standalone" content="1">\n  <meta name="cli-team-nonce" content="${runtimeSessionNonce()}">\n  <link rel="stylesheet" href="/app.${cssHash}.css">`)
      .replace("/* APP_SCRIPT */", () => `<script defer src="/app.${jsHash}.js"></script>`)
    add("/app.html", Buffer.from(shell, "utf8"), MIME["app.html"], false)
  }
  const files: string[] = []
  const walk = async (dir: string): Promise<void> => {
    let entries: import("node:fs").Dirent[] = []
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (entry.isDirectory()) await walk(path.join(dir, entry.name))
      else if (entry.isFile()) files.push(path.relative(assetsRoot, path.join(dir, entry.name)).split(path.sep).join("/"))
    }
  }
  await walk(assetsRoot)
  for (const relative of files) {
    try {
      const bytes = await readFile(path.join(assetsRoot, relative))
      const route = `/assets/${relative}`
      add(route, bytes, MIME[path.extname(relative).slice(1)] ?? "application/octet-stream", hasContentHash(route))
    } catch { /* skip unreadable asset */ }
  }
  return assets
}

function notModified(request: http.IncomingMessage, asset: CachedAsset, cacheEnabled: boolean): boolean {
  if (!cacheEnabled) return false
  const header = request.headers["if-none-match"]
  if (!header) return false
  return header.split(",").some((token) => {
    const value = token.trim()
    return value === "*" || value === asset.etag || value === `W/${asset.etag}`
  })
}

function sendAsset(request: http.IncomingMessage, response: http.ServerResponse, asset: CachedAsset, cacheEnabled: boolean): void {
  const headers: Record<string, string> = {
    "content-type": asset.mime,
    "content-security-policy": CSP,
    "cache-control": cacheEnabled ? (asset.immutable ? IMMUTABLE_CACHE : REVALIDATE_CACHE) : "no-store",
  }
  if (cacheEnabled) {
    headers.etag = asset.etag
    headers.vary = "Accept-Encoding"
  }
  const fresh = notModified(request, asset, cacheEnabled)
  if (fresh) {
    response.writeHead(304, headers)
    response.end()
    return
  }
  if (request.method === "HEAD") {
    response.writeHead(200, headers)
    response.end()
    return
  }
  if (!cacheEnabled) {
    response.writeHead(200, headers)
    response.end(asset.bytes)
    return
  }
  const encodings = String(request.headers["accept-encoding"] ?? "").toLowerCase()
  let body = asset.bytes
  if (asset.br && /\bbr\b/.test(encodings)) {
    headers["content-encoding"] = "br"
    body = asset.br
  } else if (asset.gzip && /\bgzip\b/.test(encodings)) {
    headers["content-encoding"] = "gzip"
    body = asset.gzip
  }
  response.writeHead(200, headers)
  response.end(body)
}

export async function startStandalone(options: StandaloneOptions): Promise<StandaloneHandle> {
  const distDir = path.resolve(options.distDir)
  const assetsRoot = path.join(distDir, "assets")
  const idle = options.idleTimeoutMs ?? 30 * 60_000
  const sweepMs = options.idleSweepIntervalMs ?? 60_000
  const cacheEnabled = (process.env.CLI_TEAM_STANDALONE_CACHE ?? "").trim().toLowerCase() !== "off"
  const assets = await buildAssetCache(distDir, assetsRoot, cacheEnabled)
  const startedAtMs = Date.now()
  let token = randomBytes(32).toString("hex")
  let session = ""
  let lastActivity = Date.now()
  let sseSeq = 0
  const sseRing: Array<{ id: number; frame: string }> = []
  const clients = new Set<http.ServerResponse>()

  function broadcast(message: Record<string, unknown>): void {
    // A server-pushed notification is a real task/output event: it counts as
    // activity and keeps the idle session alive. Pure SSE (re)connect frames do
    // not, so an idle tab cannot pin the session open forever (V17).
    lastActivity = Date.now()
    sseSeq += 1
    const frame = `id: ${sseSeq}\ndata: ${JSON.stringify(message)}\n\n`
    sseRing.push({ id: sseSeq, frame })
    if (sseRing.length > SSE_RING_SIZE) sseRing.shift()
    for (const client of clients) client.write(frame)
  }

  const server = http.createServer((request, response) => {
    void route(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500)
      response.end()
    })
  })

  async function route(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const host = request.headers.host ?? ""
    if (host !== `127.0.0.1:${port}`) return deny(response)
    const origin = request.headers.origin
    if (origin && origin !== `http://127.0.0.1:${port}`) return deny(response)
    if (request.method === "OPTIONS") return deny(response)
    response.setHeader("x-content-type-options", "nosniff")
    const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`)

    if (url.pathname === "/api/health") {
      if (request.method !== "GET" && request.method !== "HEAD") return deny(response, 405)
      // Intentionally do NOT refresh `lastActivity`: health probes must not pin
      // the 30-minute idle session open, and `sessionActive` is never exposed.
      const ready = options.isReady ? options.isReady() : true
      const status = ready ? 200 : 503
      const body = JSON.stringify({
        ok: ready,
        ready,
        mode: "standalone",
        version: options.version ?? "0.27.0",
        uptimeMs: Math.max(0, Date.now() - startedAtMs),
        host: `127.0.0.1:${port}`,
      })
      response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
      response.end(request.method === "HEAD" ? undefined : body)
      return
    }

    if (url.pathname === "/rpc") {
      if (request.method !== "POST") return deny(response, 405)
      let current = sessionOf(request)
      if (!session || current !== session) {
        const presented = request.headers["x-cli-team-token"]
        if (typeof presented !== "string" || !token || !safeEqual(presented, token)) return deny(response)
        token = ""
        session = randomBytes(32).toString("hex")
        current = session
        response.setHeader("set-cookie", `${SESSION_COOKIE}=${session}; HttpOnly; SameSite=Strict; Path=/`)
      }
      lastActivity = Date.now()
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of request) {
        const buffer = chunk as Buffer
        size += buffer.length
        if (size > 10 * 1024 * 1024) return deny(response, 413)
        chunks.push(buffer)
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")
      } catch {
        return deny(response, 400)
      }
      let answered = false
      options.dispatch(parsed, (message) => {
        if (answered) return
        answered = true
        const body = JSON.stringify({ jsonrpc: "2.0", ...message })
        response.writeHead(200, { "content-type": "application/json; charset=utf-8" })
        response.end(body)
      })
      return
    }

    if (url.pathname === "/events") {
      if (!session || sessionOf(request) !== session) return deny(response)
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" })
      response.write(": connected\n\n")
      // Replay only events after the client's last received id (no duplicates).
      const rawId = request.headers["last-event-id"] ?? url.searchParams.get("lastEventId") ?? url.searchParams.get("last-event-id")
      const lastId = typeof rawId === "string" && /^\d+$/.test(rawId.trim()) ? Number(rawId.trim()) : -1
      if (lastId >= 0) {
        for (const item of sseRing) {
          if (item.id > lastId) response.write(item.frame)
        }
      }
      clients.add(response)
      request.on("close", () => clients.delete(response))
      return
    }

    if (url.pathname.startsWith("/avatars/")) {
      if (request.method !== "GET") return deny(response, 405)
      if (!session || sessionOf(request) !== session) return deny(response)
      if (!options.readAvatar) return deny(response, 404)
      let rawName: string
      try {
        rawName = decodeURIComponent(url.pathname.slice("/avatars/".length))
      } catch {
        return deny(response, 400)
      }
      if (!rawName || rawName.includes("/") || rawName.includes(String.fromCharCode(92)) || rawName.includes("..")) {
        return deny(response)
      }
      try {
        const avatar = await options.readAvatar(rawName)
        response.writeHead(200, { ...avatar.headers, "Content-Type": avatar.mime })
        response.end(avatar.bytes)
      } catch (error) {
        const status = typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : 404
        return deny(response, status)
      }
      return
    }

    if (request.method !== "GET" && request.method !== "HEAD") return deny(response, 405)
    const staticName = STATIC_FILES[url.pathname]
    let asset: CachedAsset | undefined
    if (staticName) asset = assets.get(`/${staticName}`)
    else if (HASHED_APP_ROUTE.test(url.pathname)) asset = assets.get(url.pathname)
    else if (url.pathname.startsWith("/assets/")) {
      const relative = url.pathname.slice("/assets/".length)
      if (!relative || relative.includes("..") || relative.includes(String.fromCharCode(92))) return deny(response)
      asset = assets.get(url.pathname)
    }
    if (!asset) return deny(response, 404)
    sendAsset(request, response, asset, cacheEnabled)
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === "string" || address.address !== "127.0.0.1") {
    server.close()
    throw new Error("standalone 必须绑定 127.0.0.1")
  }
  const port = address.port
  // Heartbeat keeps idle Proxy/TCP links alive without refreshing `lastActivity`.
  const heartbeatTimer = setInterval(() => {
    for (const client of clients) {
      try { client.write(": heartbeat\n\n") } catch { /* client already gone */ }
    }
  }, SSE_HEARTBEAT_MS)
  heartbeatTimer.unref()
  const timer = setInterval(() => {
    if (Date.now() - lastActivity <= idle) return
    // Notify connected clients before tearing the session down so the UI can
    // stop reconnect/poll and guide the user back to the terminal link (D3).
    for (const client of clients) {
      try {
        client.write(SESSION_EXPIRED_FRAME)
      } catch {
        /* client already gone */
      }
    }
    session = ""
    for (const client of clients) client.end()
    clients.clear()
  }, sweepMs)
  timer.unref()

  return {
    url: `http://127.0.0.1:${port}/#token=${token}`,
    port,
    broadcast,
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(timer)
        clearInterval(heartbeatTimer)
        for (const client of clients) client.end()
        clients.clear()
        server.close(() => resolve())
      }),
  }
}
