/**
 * Phase 4 standalone transport: loopback binding, one-time token exchange,
 * Origin/Host locks, no CORS, session cookie flags and the static whitelist.
 * The module is bundled from src so the tests exercise the real implementation.
 */
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build, stop } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

let tmpRoot
let handle
let base
let token
let cookie = ""

function req(method, pathname, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const request = http.request(base + pathname, { method, headers }, (response) => {
      const chunks = []
      response.on("data", (chunk) => chunks.push(chunk))
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString("utf8") }))
    })
    request.on("error", reject)
    if (body) request.write(body)
    request.end()
  })
}

function rpc(headers = {}, body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: {} }) {
  return req("POST", "/rpc", { "content-type": "application/json", ...headers }, JSON.stringify(body))
}

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), "phase4-standalone-"))
  const dist = path.join(tmpRoot, "dist")
  await mkdir(path.join(dist, "assets", "icons"), { recursive: true })
  await writeFile(path.join(dist, "app.html"), "<html>standalone /* APP_STYLE */ /* APP_SCRIPT */</html>")
  await writeFile(path.join(dist, "app.js"), "console.log(1)")
  await writeFile(path.join(dist, "app.css"), "body{}")
  await writeFile(path.join(dist, "assets", "icons", "entry-dark.svg"), "<svg/>")
  const outfile = path.join(tmpRoot, "standalone.mjs")
  await build({ entryPoints: [path.join(root, "src/server/standalone.ts")], bundle: true, platform: "node", format: "esm", outfile, logLevel: "error" })
  const mod = await import(pathToFileURL(outfile).href)
  handle = await mod.startStandalone({
    distDir: dist,
    hostInfo: { name: "test" },
    hostContext: {},
    dispatch: (request, respond) => respond({ id: request.id, result: { ok: true, method: request.method } }),
    readAvatar: async (fileName) => {
      if (fileName !== "claude_0123456789abcdef.png") throw Object.assign(new Error("missing"), { status: 404 })
      return {
        mime: "image/png",
        bytes: Buffer.from("png-bytes"),
        headers: {
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; img-src 'self'; sandbox",
          "Cross-Origin-Resource-Policy": "same-origin",
        },
      }
    },
  })
  base = "http://127.0.0.1:" + handle.port
  token = new URL(handle.url).hash.slice(1).replace("token=", "")
  assert.ok(token.length >= 32)
})

after(async () => {
  await handle.close()
  await stop()
  await rm(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
})

test("the listener is loopback-only with a kernel-assigned port", () => {
  assert.ok(handle.url.startsWith("http://127.0.0.1:"))
  assert.ok(handle.port > 0)
  assert.ok(handle.url.includes("#token="))
})

test("the app shell is served with CSP and without any CORS header", async () => {
  const res = await req("GET", "/")
  assert.equal(res.status, 200)
  assert.match(res.headers["content-type"], /text\/html/)
  assert.match(res.headers["content-security-policy"], /default-src 'self'/)
  assert.equal(res.headers["access-control-allow-origin"], undefined)
  assert.ok(res.body.includes("standalone"))
  assert.match(res.body, /\/app(?:\.[a-f0-9]+)?\.js/, "app.js (or content-hashed variant) must be referenced")
  assert.ok(res.body.includes('name="cli-team-standalone"'), "standalone meta marker must be injected")
  assert.ok(!res.body.includes("APP_SCRIPT"), "placeholders must be substituted")
})

test("unknown paths and path traversal never leak files", async () => {
  assert.equal((await req("GET", "/nope")).status, 404)
  const a = await req("GET", "/assets/../secret.txt")
  const b = await req("GET", "/assets/%2e%2e%2fsecret.txt")
  assert.ok(a.status === 403 || a.status === 404)
  assert.ok(b.status === 403 || b.status === 404)
})

test("whitelisted assets are served from dist", async () => {
  const res = await req("GET", "/assets/icons/entry-dark.svg")
  assert.equal(res.status, 200)
  assert.match(res.headers["content-type"], /image\/svg/)
})

test("rpc without a token is refused", async () => {
  assert.equal((await rpc()).status, 403)
  assert.equal((await rpc({ "x-cli-team-token": "wrong" })).status, 403)
})

test("a preflight request is always refused", async () => {
  assert.equal((await req("OPTIONS", "/rpc")).status, 403)
})

test("the event stream requires a session", async () => {
  assert.equal((await req("GET", "/events")).status, 403)
})

test("the one-time token is exchanged for an HttpOnly SameSite=Strict session", async () => {
  const res = await rpc({ "x-cli-team-token": token })
  assert.equal(res.status, 200)
  const raw = res.headers["set-cookie"]
  const setCookie = Array.isArray(raw) ? raw.join(";") : String(raw ?? "")
  assert.match(setCookie, /HttpOnly/)
  assert.match(setCookie, /SameSite=Strict/)
  cookie = setCookie.split(";")[0]
  assert.ok(cookie.startsWith("cli_team_session="))
  const parsed = JSON.parse(res.body)
  assert.equal(parsed.result.ok, true)
  assert.equal(parsed.result.method, "tools/call")
})

test("the token cannot be replayed after the exchange", async () => {
  assert.equal((await rpc({ "x-cli-team-token": token })).status, 403)
})

test("the session cookie authorizes further rpc calls", async () => {
  const res = await rpc({ cookie })
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(res.body).result.ok, true)
})

test("a forged Origin or Host is refused even with a valid session", async () => {
  assert.equal((await rpc({ cookie, origin: "https://evil.example" })).status, 403)
  assert.equal((await rpc({ cookie, host: "evil.example" })).status, 403)
  assert.equal((await req("GET", "/", { origin: "https://evil.example" })).status, 403)
})

test("CLI_TEAM_PROFILE_DIR relocates the whole profile pocket", async () => {
  const outfile = path.join(tmpRoot, "paths.mjs")
  await build({ entryPoints: [path.join(root, "src/server/paths.ts")], bundle: true, platform: "node", format: "esm", outfile, logLevel: "error" })
  const pocket = path.join(tmpRoot, "pocket")
  // 宿主环境可能预设 CLI_TEAM_DATA_DIR（如 Antigravity 插件目录），本用例验证纯 profile 兜底路径。
  const ambient = {
    CLI_TEAM_DATA_DIR: process.env.CLI_TEAM_DATA_DIR,
    QODER_PLUGIN_DATA: process.env.QODER_PLUGIN_DATA,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
  }
  delete process.env.CLI_TEAM_DATA_DIR
  delete process.env.QODER_PLUGIN_DATA
  delete process.env.XDG_DATA_HOME
  process.env.CLI_TEAM_PROFILE_DIR = pocket
  try {
    const mod = await import(pathToFileURL(outfile).href)
    assert.equal(mod.dataDirInfo().dir, path.resolve(pocket))
    assert.equal(mod.dataDir(), path.resolve(pocket))
    assert.equal(mod.serverPaths().data, path.resolve(pocket))
  } finally {
    delete process.env.CLI_TEAM_PROFILE_DIR
    for (const [key, value] of Object.entries(ambient)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test("CLI_TEAM_DATA_DIR still wins over the profile pocket", async () => {
  const outfile = path.join(tmpRoot, "paths2.mjs")
  await build({ entryPoints: [path.join(root, "src/server/paths.ts")], bundle: true, platform: "node", format: "esm", outfile, logLevel: "error" })
  const explicit = path.join(tmpRoot, "explicit")
  process.env.CLI_TEAM_PROFILE_DIR = path.join(tmpRoot, "pocket2")
  process.env.CLI_TEAM_DATA_DIR = explicit
  try {
    const mod = await import(pathToFileURL(outfile).href)
    assert.equal(mod.dataDirInfo().dir, path.resolve(explicit))
  } finally {
    delete process.env.CLI_TEAM_PROFILE_DIR
    delete process.env.CLI_TEAM_DATA_DIR
  }
})

test("standalone /avatars/ requires a session cookie and carries security headers", async () => {
  assert.equal((await req("GET", "/avatars/claude_0123456789abcdef.png")).status, 403)
  assert.equal((await req("GET", "/avatars/..%2fconfig.json", { cookie })).status, 403)
  assert.equal((await req("GET", "/avatars/missing.png", { cookie })).status, 404)
  const ok = await req("GET", "/avatars/claude_0123456789abcdef.png", { cookie })
  assert.equal(ok.status, 200)
  assert.equal(ok.headers["content-type"], "image/png")
  assert.equal(ok.headers["x-content-type-options"], "nosniff")
  assert.equal(ok.headers["cross-origin-resource-policy"], "same-origin")
  assert.equal(ok.headers["access-control-allow-origin"], undefined)
  assert.equal(ok.body, "png-bytes")
})
