import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { build } from "esbuild"
import { pathToFileURL } from "node:url"

const root = process.cwd()

async function bundleMod(entry, tempDir) {
  const out = path.join(tempDir, `${path.basename(entry, path.extname(entry))}-${Math.random().toString(16).slice(2)}.mjs`)
  await build({
    entryPoints: [path.resolve(root, entry)],
    outfile: out,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    logLevel: "silent",
  })
  return import(pathToFileURL(out).href)
}

function httpGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: "GET", headers }, (res) => {
      const chunks = []
      res.on("data", (c) => chunks.push(c))
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on("error", reject)
    req.end()
  })
}

function httpPost(url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const req = http.request(url, { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data), ...headers } }, (res) => {
      const chunks = []
      res.on("data", (c) => chunks.push(c))
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }))
    })
    req.on("error", reject)
    req.write(data)
    req.end()
  })
}

test("Stage 2: WorkspaceEditQueue serializes same and parent/child cwds, parallelizes disjoint dirs", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "ctc-v026-wg-"))
  try {
    const mod = await bundleMod("src/server/runtime/workspace-guard.ts", temp)
    const q = new mod.WorkspaceEditQueue()
    const repo = path.join(temp, "repo")
    const sub = path.join(repo, "src")
    const other = path.join(temp, "other")

    const events = []
    const r1 = await q.acquire(repo)
    events.push("repo:start")

    let subStarted = false
    const pSub = q.acquire(sub).then((rel) => { subStarted = true; events.push("sub:start"); return rel })
    // Disjoint directory must acquire immediately without waiting on repo.
    const rOther = await q.acquire(other)
    events.push("other:start")
    assert.equal(subStarted, false, "parent/child edit cwd must block until parent releases")
    assert.equal(q.totalWaiters(), 1)
    assert.equal(q.activeCount(), 2)

    rOther()
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(subStarted, false, "releasing disjoint cwd must not unblock child cwd")

    r1()
    const rSub = await pSub
    assert.equal(subStarted, true)
    assert.equal(q.totalWaiters(), 0)
    rSub()
    assert.equal(q.activeCount(), 0)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test("Stage 2: Antigravity unrestricted mode fails closed without isolated worktree", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "ctc-v026-agy-"))
  try {
    const { resolveUnrestricted } = await bundleMod("src/shared/antigravity-policy.ts", temp)
    const res = resolveUnrestricted({
      profile: "unrestricted",
      confirmedAt: new Date().toISOString(),
      mode: "edit",
      cwd: temp,
      worktreePath: undefined,
      scopedHeadlessEnabled: true,
    })
    assert.equal(res.allowed, false)
    assert.equal(res.reasonCode, "unrestricted_requires_worktree")
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test("Stage 2: normalizeConfig silently strips legacy wsl/wslCliBridge and src has only 1 wsl line", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "ctc-v026-cfg-"))
  try {
    const { normalizeConfig } = await bundleMod("src/server/config.ts", temp)
    const cfg = normalizeConfig({
      wsl: { enabled: true, distro: "Ubuntu" },
      featureOverrides: { wslCliBridge: true, taskWatchdog: false },
      appearance: { theme: "liquid-glass" },
    })
    assert.equal("wsl" in cfg, false)
    assert.equal("wslCliBridge" in (cfg.featureOverrides ?? {}), false)
    assert.equal(cfg.featureOverrides?.taskWatchdog, false)
    assert.equal(cfg.appearance.theme, "graphite")
    assert.equal(normalizeConfig({ appearance: { theme: "sakura" } }).appearance.theme, "paper")
    assert.equal(normalizeConfig({ appearance: { theme: "parchment" } }).appearance.theme, "paper")
    assert.equal(normalizeConfig({ appearance: { theme: "sand" } }).appearance.theme, "paper")
    assert.equal(normalizeConfig({ appearance: { theme: "light" } }).appearance.theme, "paper")
    assert.equal(normalizeConfig({ appearance: { theme: "prism" } }).appearance.theme, "graphite")
    assert.equal(normalizeConfig({ appearance: { theme: "midnight" } }).appearance.theme, "graphite")
    assert.equal(normalizeConfig({ appearance: { theme: "forest" } }).appearance.theme, "graphite")
    assert.equal(normalizeConfig({ appearance: { theme: "frosted-glass" } }).appearance.theme, "graphite")
    assert.equal(normalizeConfig({ appearance: { theme: "dark" } }).appearance.theme, "graphite")

    const wslHits = execFileSync("git", ["grep", "-in", "wsl", "--", "src/"], { cwd: root, encoding: "utf8" }).trim().split(/\r?\n/).filter(Boolean)
    assert.equal(wslHits.length, 1, `Expected only 1 wsl reference in src/, got:\n${wslHits.join("\n")}`)
    assert.match(wslHits[0], /^src\/server\/config\.ts:/)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test("Stage 5: zero backdrop-filter or removed glass/prism theme names in src/", () => {
  let hits = ""
  try {
    hits = execFileSync("git", ["grep", "-inE", 'backdrop-filter|liquid-glass|frosted-glass|"prism"', "--", "src/"], { cwd: root, encoding: "utf8" }).trim()
  } catch (err) {
    if (err.status !== 1) throw err
  }
  assert.equal(hits, "", `Unexpected banned theme/blur hits:\n${hits}`)
})

test("Stage 4: standalone ETag/304, br/gzip, immutable hashed assets, cache=off non-empty body & SSE replay", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "ctc-v026-sa-"))
  const distDir = path.join(temp, "dist")
  await mkdir(distDir, { recursive: true })
  await writeFile(path.join(distDir, "app.html"), "<!doctype html><html><head>/* APP_STYLE */</head><body>/* APP_SCRIPT */</body></html>", "utf8")
  await writeFile(path.join(distDir, "app.js"), "console.log('hello standalone v026');".repeat(40), "utf8")
  await writeFile(path.join(distDir, "app.css"), "body{background:#0E0F12;color:#E6E8EE}".repeat(40), "utf8")

  const prev = process.env.CLI_TEAM_STANDALONE_CACHE
  delete process.env.CLI_TEAM_STANDALONE_CACHE
  const { startStandalone } = await bundleMod("src/server/standalone.ts", temp)

  const handle = await startStandalone({
    distDir,
    hostInfo: { name: "test", version: "0.26.0" },
    hostContext: {},
    version: "0.26.0",
    dispatch: (req, respond) => respond({ id: req.id ?? 1, result: { ok: true } }),
  })
  try {
    const base = `http://127.0.0.1:${handle.port}`
    const token = handle.url.split("#token=")[1]

    const htmlRes = await httpGet(`${base}/app.html`)
    assert.equal(htmlRes.status, 200)
    assert.ok(htmlRes.headers.etag)
    assert.match(htmlRes.headers["cache-control"] ?? "", /must-revalidate/)
    const htmlText = htmlRes.body.toString("utf8")
    const jsMatch = /\/app\.[0-9a-f]{12}\.js/.exec(htmlText)
    assert.ok(jsMatch, "app.html should reference hashed app.<hash>.js")

    // 304 on matching ETag
    const html304 = await httpGet(`${base}/app.html`, { "if-none-match": htmlRes.headers.etag })
    assert.equal(html304.status, 304)

    // Hashed asset is immutable + br negotiated
    const jsBr = await httpGet(`${base}${jsMatch[0]}`, { "accept-encoding": "br, gzip" })
    assert.equal(jsBr.status, 200)
    assert.match(jsBr.headers["cache-control"] ?? "", /immutable/)
    assert.equal(jsBr.headers["content-encoding"], "br")

    // Unhashed route is gzip negotiated + revalidate
    const jsGz = await httpGet(`${base}/app.js`, { "accept-encoding": "gzip" })
    assert.equal(jsGz.status, 200)
    assert.equal(jsGz.headers["content-encoding"], "gzip")
    assert.match(jsGz.headers["cache-control"] ?? "", /must-revalidate/)

    // Authenticate session and verify SSE Last-Event-ID replay without duplicates
    const authRes = await httpPost(`${base}/rpc`, { jsonrpc: "2.0", id: 1, method: "ping" }, { "x-cli-team-token": token })
    assert.equal(authRes.status, 200)
    const cookie = (authRes.headers["set-cookie"]?.[0] ?? "").split(";")[0]
    assert.ok(cookie)

    handle.broadcast({ jsonrpc: "2.0", method: "ev", params: { n: 1 } })
    handle.broadcast({ jsonrpc: "2.0", method: "ev", params: { n: 2 } })
    handle.broadcast({ jsonrpc: "2.0", method: "ev", params: { n: 3 } })

    const sseText = await new Promise((resolve, reject) => {
      const req = http.request(`${base}/events`, { headers: { cookie, "last-event-id": "1" } }, (res) => {
        let buf = ""
        res.setEncoding("utf8")
        res.on("data", (chunk) => {
          buf += chunk
          if (buf.includes("id: 3")) { req.destroy(); resolve(buf) }
        })
      })
      req.on("error", (err) => { if (!String(err).includes("aborted")) reject(err) })
      setTimeout(() => { req.destroy(); resolve("") }, 1500).unref()
      req.end()
    })
    assert.equal(sseText.includes("id: 1\n"), false, "event 1 must not be replayed")
    assert.equal(sseText.includes("id: 2\n"), true, "event 2 must be replayed")
    assert.equal(sseText.includes("id: 3\n"), true, "event 3 must be replayed")
  } finally {
    await handle.close()
  }

  // CLI_TEAM_STANDALONE_CACHE=off must still return full non-empty body with no-store
  process.env.CLI_TEAM_STANDALONE_CACHE = "off"
  const handleOff = await startStandalone({
    distDir,
    hostInfo: { name: "test", version: "0.26.0" },
    hostContext: {},
    version: "0.26.0",
    dispatch: (req, respond) => respond({ id: req.id ?? 1, result: { ok: true } }),
  })
  try {
    const res = await httpGet(`http://127.0.0.1:${handleOff.port}/app.js`, { "accept-encoding": "br, gzip" })
    assert.equal(res.status, 200)
    assert.equal(res.headers["cache-control"], "no-store")
    assert.equal(res.headers["content-encoding"], undefined)
    assert.ok(res.body.toString("utf8").includes("hello standalone v026"))
  } finally {
    await handleOff.close()
    if (prev === undefined) delete process.env.CLI_TEAM_STANDALONE_CACHE
    else process.env.CLI_TEAM_STANDALONE_CACHE = prev
    await rm(temp, { recursive: true, force: true })
  }
})

test("0.26.0 UI fix: recentWorkspaceRoots keeps existing non-tmp/non-data dirs and skips missing/tmp/data/plugin dirs", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "ctc-v026-roots-"))
  try {
    const { mergeUniquePaths, recentWorkspaceRoots } = await bundleMod("src/server/tools/shared.ts", temp)
    const realProject = path.resolve(root)
    const dirA = path.join(realProject, "src")
    const dirB = path.join(realProject, "tests")
    const missingDir = path.join(realProject, "__does_not_exist_ctc_0260__")
    const fakeDataDir = path.join(realProject, "scripts")
    const fakeDataSub = path.join(fakeDataDir, "nested")
    const tasks = [
      { cwd: temp },
      { cwd: missingDir },
      { cwd: fakeDataSub },
      { cwd: dirA },
      { cwd: dirB },
      { cwd: dirA },
    ]
    const roots = recentWorkspaceRoots(tasks, fakeDataDir)
    assert.deepEqual(roots, [dirA, dirB])
    const merged = mergeUniquePaths([dirA], [dirB, dirA])
    assert.equal(merged.length, 2)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})
