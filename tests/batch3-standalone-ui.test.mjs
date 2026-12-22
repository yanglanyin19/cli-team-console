/**
 * Batch 3 (S3-2): V17 standalone keep-alive / session_expired, read-only button
 * guards, Token HUD three-state formatting and the app.js byte budget.
 *
 * V17 rules: only real task/output events (broadcast) or explicit user /rpc calls
 * refresh the idle session; a bare SSE connection must NOT keep it alive. When it
 * expires the server pushes a session-expired frame before clearing the session.
 */
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build, stop } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const APP_JS_LIMIT = 413_696

let tmpRoot
let standaloneMod
let usageHudMod
let capabilitiesMod

function rpcReq(port, headers = {}, body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: {} }) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      `http://127.0.0.1:${port}/rpc`,
      { method: "POST", headers: { "content-type": "application/json", ...headers } },
      (response) => {
        const chunks = []
        response.on("data", (chunk) => chunks.push(chunk))
        response.on("end", () =>
          resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString("utf8") }),
        )
      },
    )
    request.on("error", reject)
    request.write(JSON.stringify(body))
    request.end()
  })
}

function openEvents(port, cookie) {
  return new Promise((resolve, reject) => {
    const request = http.get(`http://127.0.0.1:${port}/events`, { headers: { cookie } }, (response) => {
      const state = { status: response.statusCode, data: "", ended: false }
      response.on("data", (chunk) => {
        state.data += chunk.toString("utf8")
      })
      response.on("end", () => {
        state.ended = true
      })
      resolve(state)
    })
    request.on("error", reject)
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function exchangeCookie(port, token) {
  const res = await rpcReq(port, { "x-cli-team-token": token })
  assert.equal(res.status, 200)
  const raw = res.headers["set-cookie"]
  const setCookie = Array.isArray(raw) ? raw.join(";") : String(raw ?? "")
  return setCookie.split(";")[0]
}

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), "batch3-standalone-"))
  const dist = path.join(tmpRoot, "dist")
  await mkdir(path.join(dist, "assets", "icons"), { recursive: true })
  await writeFile(path.join(dist, "app.html"), "<html>/* APP_STYLE */ /* APP_SCRIPT */</html>")
  await writeFile(path.join(dist, "app.js"), "console.log(1)")
  await writeFile(path.join(dist, "app.css"), "body{}")
  await writeFile(path.join(dist, "assets", "icons", "entry-dark.svg"), "<svg/>")

  const standaloneOut = path.join(tmpRoot, "standalone.mjs")
  await build({
    entryPoints: [path.join(root, "src/server/standalone.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: standaloneOut,
    logLevel: "error",
  })
  standaloneMod = await import(pathToFileURL(standaloneOut).href)

  const usageOut = path.join(tmpRoot, "usage-hud.mjs")
  await build({
    entryPoints: [path.join(root, "src/shared/usage-hud.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: usageOut,
    logLevel: "error",
  })
  usageHudMod = await import(pathToFileURL(usageOut).href)

  const capOut = path.join(tmpRoot, "capabilities.mjs")
  await build({
    entryPoints: [path.join(root, "src/shared/capabilities.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: capOut,
    logLevel: "error",
  })
  capabilitiesMod = await import(pathToFileURL(capOut).href)

  globalThis.__dist = dist
})

after(async () => {
  await stop()
  await rm(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
})

async function startServer(options) {
  const handle = await standaloneMod.startStandalone({
    distDir: globalThis.__dist,
    hostInfo: { name: "test" },
    hostContext: {},
    dispatch: (request, respond) => respond({ id: request.id, result: { ok: true } }),
    ...options,
  })
  const token = new URL(handle.url).hash.replace(/^#token=/, "")
  return { handle, token }
}

// ---- V17: a bare SSE connection must NOT keep the session alive -----------

test("V17: SSE heartbeat does not keep an idle session alive; session_expired is pushed", async () => {
  const { handle, token } = await startServer({ idleTimeoutMs: 150, idleSweepIntervalMs: 30 })
  try {
    const cookie = await exchangeCookie(handle.port, token)
    const events = await openEvents(handle.port, cookie)
    assert.equal(events.status, 200, "SSE should connect with a valid session")

    // Wait well past idle + one sweep without any /rpc or broadcast.
    for (let i = 0; i < 30 && !events.data.includes("session-expired"); i += 1) await sleep(30)

    assert.match(events.data, /session-expired/, "client should receive a session-expired frame")
    for (let i = 0; i < 20 && !events.ended; i += 1) await sleep(20)
    assert.equal(events.ended, true, "server should close the expired SSE stream")

    // Session is cleared: the old cookie can no longer authorise requests.
    const after = await rpcReq(handle.port, { cookie })
    assert.equal(after.status, 403)
  } finally {
    await handle.close()
  }
})

// ---- V17: real task/output broadcast DOES keep the session alive -----------

test("V17: real task output events keep the session alive past the idle window", async () => {
  const { handle, token } = await startServer({ idleTimeoutMs: 300, idleSweepIntervalMs: 40 })
  try {
    const cookie = await exchangeCookie(handle.port, token)
    // Broadcast (a real server-pushed notification) every ~100ms for ~700ms,
    // comfortably longer than the 300ms idle window.
    for (let i = 0; i < 7; i += 1) {
      handle.broadcast({ jsonrpc: "2.0", method: "ui/notifications/cli-team-changed", params: { revision: i } })
      await sleep(100)
    }
    const alive = await rpcReq(handle.port, { cookie })
    assert.equal(alive.status, 200, "broadcast activity should have refreshed lastActivity")
  } finally {
    await handle.close()
  }
})

// ---- V17: explicit user /rpc calls also keep the session alive ------------

test("V17: user /rpc operations keep the session alive", async () => {
  const { handle, token } = await startServer({ idleTimeoutMs: 200, idleSweepIntervalMs: 40 })
  try {
    const cookie = await exchangeCookie(handle.port, token)
    let lastStatus = 0
    for (let i = 0; i < 8; i += 1) {
      const res = await rpcReq(handle.port, { cookie })
      lastStatus = res.status
      await sleep(80)
    }
    assert.equal(lastStatus, 200, "periodic /rpc calls should keep the session valid")
  } finally {
    await handle.close()
  }
})

// ---- Token HUD three-state contract ---------------------------------------

test("Token HUD: verified shows cache-read/input/output details and cacheHitRate", () => {
  const text = usageHudMod.tokenHudText({
    status: "verified",
    input: 1000,
    cacheRead: 3000,
    cacheCreation: 500,
    output: 2000,
    cacheHitRate: 3000 / 4500,
  })
  assert.match(text, /缓存读 3K\(命中 67%\)/)
  assert.match(text, /输入 1\.5K\(新 1K\/写 500\)/)
  assert.match(text, /输出 2K/)
  assert.match(text, /verified/)
})

test("Token HUD: partial is explicitly labelled 实时/未终态", () => {
  const text = usageHudMod.tokenHudText({
    status: "partial",
    input: 100,
    cacheRead: 0,
    cacheCreation: 0,
    output: 50,
    cacheHitRate: 0,
  })
  assert.match(text, /实时\/未终态/)
  assert.doesNotMatch(text, /verified/)
})

test("Token HUD: unreported / legacy task shows 未上报 and no numbers", () => {
  assert.equal(usageHudMod.tokenHudText(undefined), "Tokens 未上报")
  assert.equal(
    usageHudMod.tokenHudText({ status: "unreported", input: 0, cacheRead: 0, cacheCreation: 0, output: 0, cacheHitRate: null }),
    "Tokens 未上报",
  )
})

// ---- capabilities/provider-manifest decoupling ----------------------------

test("capabilities no longer depends on provider-manifest (5.3KB kept out of app.js)", async () => {
  const source = await readFile(path.join(root, "src/shared/capabilities.ts"), "utf8")
  assert.doesNotMatch(source, /from\s+["']\.\/provider-manifest/, "capabilities.ts must not import provider-manifest")
  // The provider-specific startup-arg patterns now live inline and still work.
  assert.equal(capabilitiesMod.isRetryableStartupArgError("running failed: unknown flag --thinking"), true)
  assert.equal(capabilitiesMod.isRetryableStartupArgError("model foo#bar is not supported"), true)
  // Non-retryable failures must still short-circuit.
  assert.equal(capabilitiesMod.isRetryableStartupArgError("rate limit exceeded"), false)
})

// ---- read-only button guards (source contract) ----------------------------

test("read-only mode disables write buttons across chat / approval / merge / settings", async () => {
  const chat = await readFile(path.join(root, "src/ui/components/chat.ts"), "utf8")
  assert.match(chat, /const locked=expired\|\|readOnly\|\|hostOwned/)
  assert.match(chat, /this\.sendBtn\.disabled=locked\|\|busy\|\|this\.submitting\|\|/)
  assert.match(chat, /this\.stopBtn\.disabled=locked/)
  assert.match(chat, /this\.closeBtn\.disabled=locked\|\|!t/)
  assert.match(chat, /this\.readOnlyBar\.hidden=false/)

  const taskSession = await readFile(path.join(root, "src/ui/components/task-session.ts"), "utf8")
  assert.match(taskSession, /readOnly/)
  assert.match(taskSession, /data\.readonlyApproval|dataset\.readonlyApproval/)

  const flow = await readFile(path.join(root, "src/ui/components/flow.ts"), "utf8")
  assert.match(flow, /readOnlyMode/)
  assert.match(flow, /allow\.disabled = true/)

  const diff = await readFile(path.join(root, "src/ui/components/diff-drawer.ts"), "utf8")
  assert.match(diff, /readOnly/)
  assert.match(diff, /mergeBtn\.disabled = true/)

  const settings = await readFile(path.join(root, "src/ui/components/settings.ts"), "utf8")
  assert.match(settings, /settings-readonly-bar|agyReadOnly/)
})

// ---- app.js byte budget ----------------------------------------------------

test(`app.js stays within the hard budget (<= ${APP_JS_LIMIT}B)`, async () => {
  const info = await stat(path.join(root, "dist/app.js"))
  assert.ok(info.size > 0, "dist/app.js should be built")
  assert.ok(info.size <= APP_JS_LIMIT, `dist/app.js ${info.size}B exceeds ${APP_JS_LIMIT}B`)
})
