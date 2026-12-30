import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { build } from "esbuild"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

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

test("Stage 2: normalizeConfig strips legacy wsl/wslCliBridge and migrates material-only theme names into appearance.material", async () => {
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
    assert.equal(cfg.appearance.theme, "system")
    assert.equal(cfg.appearance.material, "liquid-glass")
    assert.equal(normalizeConfig({ appearance: { theme: "sakura" } }).appearance.theme, "paper")
    assert.equal(normalizeConfig({ appearance: { theme: "parchment" } }).appearance.theme, "paper")
    assert.equal(normalizeConfig({ appearance: { theme: "sand" } }).appearance.theme, "paper")
    assert.equal(normalizeConfig({ appearance: { theme: "light" } }).appearance.theme, "paper")
    const prism = normalizeConfig({ appearance: { theme: "prism" } }).appearance
    assert.equal(prism.theme, "system")
    assert.equal(prism.material, "obsidian-prism")
    assert.equal(normalizeConfig({ appearance: { theme: "midnight" } }).appearance.theme, "graphite")
    assert.equal(normalizeConfig({ appearance: { theme: "forest" } }).appearance.theme, "graphite")
    const frosted = normalizeConfig({ appearance: { theme: "frosted-glass" } }).appearance
    assert.equal(frosted.theme, "system")
    assert.equal(frosted.material, "frosted-glass")
    assert.equal(normalizeConfig({ appearance: { theme: "dark" } }).appearance.theme, "graphite")

    const wslHits = execFileSync("git", ["grep", "-in", "wsl", "--", "src/"], { cwd: root, encoding: "utf8" }).trim().split(/\r?\n/).filter(Boolean)
    assert.equal(wslHits.length, 1, `Expected only 1 wsl reference in src/, got:\n${wslHits.join("\n")}`)
    assert.match(wslHits[0], /^src\/server\/config\.ts:/)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test("0.27.0 optical constraints: solid disables backdrop-filter, optical blur scoped, zero CSS data:image and zero Web Storage", async () => {
  const { readdir, readFile } = await import("node:fs/promises")
  const walk = async (dir) => {
    const out = []
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) out.push(...(await walk(full)))
      else out.push(full)
    }
    return out
  }
  const files = await walk(path.join(root, "src"))
  const cssFiles = files.filter((file) => file.endsWith(".css"))
  assert.ok(cssFiles.length > 0, "must find CSS source files under src/")

  // Lightweight CSS block parser (recurses into conditional group rules, skips keyframes).
  const parseRules = (rawCss, out = []) => {
    const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, "")
    let cursor = 0
    while (cursor < css.length) {
      const open = css.indexOf("{", cursor)
      if (open < 0) break
      const header = css.slice(cursor, open).trim()
      let depth = 1
      let pos = open + 1
      let quote = null
      for (; pos < css.length && depth > 0; pos += 1) {
        const ch = css[pos]
        if (quote) {
          if (ch === quote && css[pos - 1] !== "\\") quote = null
          continue
        }
        if (ch === '"' || ch === "'") { quote = ch; continue }
        if (ch === "{") depth += 1
        else if (ch === "}") depth -= 1
      }
      const body = css.slice(open + 1, Math.max(open + 1, pos - 1))
      cursor = pos
      if (!header || header.startsWith("@")) {
        if (/^@(media|supports|layer|container)\b/.test(header)) parseRules(body, out)
        continue
      }
      out.push({ selector: header, body })
    }
    return out
  }

  const splitSelectors = (selectorText) => {
    const parts = []
    let current = ""
    let depth = 0
    for (const ch of selectorText) {
      if (ch === "(" || ch === "[") depth += 1
      if (ch === ")" || ch === "]") depth -= 1
      if (ch === "," && depth === 0) {
        parts.push(current.trim())
        current = ""
      } else current += ch
    }
    if (current.trim()) parts.push(current.trim())
    return parts
  }

  const dataImageHits = []
  const nonSolidBlurViolations = []
  const scopeViolations = []
  const opticalSelectors = new Set()
  let solidGlobalBlurOff = false
  let solidTokenBlurNone = false

  for (const cssFile of cssFiles) {
    const text = await readFile(cssFile, "utf8")
    const rel = path.relative(root, cssFile).replace(/\\/g, "/")
    if (/data\s*:\s*image\//i.test(text)) dataImageHits.push(rel)

    for (const rule of parseRules(text)) {
      if (rule.selector.trim() === '[data-material="solid"]' && /--mat-blur\s*:\s*none\b/.test(rule.body)) {
        solidTokenBlurNone = true
      }
      const selectors = splitSelectors(rule.selector)
      const blurMatches = [...rule.body.matchAll(/(?:^|;)\s*(?:-webkit-)?backdrop-filter\s*:\s*([^;}]+)/gi)]
      for (const match of blurMatches) {
        const value = match[1].replace(/!important/gi, "").trim().toLowerCase()
        if (value === "none") {
          if (selectors.length > 0 && selectors.every((sel) => sel.includes('[data-material="solid"]'))) {
            solidGlobalBlurOff = true
          }
          continue
        }
        // Non-none backdrop-filter: must be scoped to non-solid material and an allowed optical surface.
        for (const sel of selectors) {
          opticalSelectors.add(sel)
          if (!sel.includes(':not([data-material="solid"])')) {
            nonSolidBlurViolations.push(`${rel}: ${sel} -> ${match[1].trim()}`)
          }
          const allowedSurface = sel.includes(".topbar")
            || sel.includes(".chat-composer")
            || sel.includes(".avatar-popover")
            || (sel.includes(".flow-drawer") && (sel.includes(".is-open") || sel.includes(".is-expanded") || sel.includes('data-open="true"')))
          if (!allowedSurface) scopeViolations.push(`${rel}: ${sel} -> ${match[1].trim()}`)
        }
      }
    }
  }

  assert.equal(solidTokenBlurNone, true, '[data-material="solid"] token block must set --mat-blur: none')
  assert.equal(solidGlobalBlurOff, true, 'every [data-material="solid"] selector rule must enforce backdrop-filter: none')
  assert.deepEqual(nonSolidBlurViolations, [], `non-none backdrop-filter must exclude [data-material="solid"]:\n${nonSolidBlurViolations.join("\n")}`)
  assert.deepEqual(scopeViolations, [], `non-none backdrop-filter must stay within topbar/floating composer/open flow drawer/active popover:\n${scopeViolations.join("\n")}`)
  // 0.28.0 已移除死选择器 .avatar-popover，仅保留 3 个真实光学玻璃面（topbar/chat-composer/展开的 flow-drawer）。
  assert.ok(opticalSelectors.size >= 3, `expected positive optical surface selectors, found ${opticalSelectors.size}`)
  assert.deepEqual(dataImageHits, [], `CSS data:image payload is forbidden: ${dataImageHits.join(", ")}`)

  const webStorageHits = []
  for (const file of files) {
    if (!/\.(ts|tsx|js|mjs|css)$/.test(file)) continue
    const content = await readFile(file, "utf8")
    if (/\b(?:localStorage|sessionStorage)\b/.test(content)) {
      webStorageHits.push(path.relative(root, file).replace(/\\/g, "/"))
    }
  }
  assert.deepEqual(webStorageHits, [], `Web Storage (localStorage/sessionStorage) is forbidden in src/: ${webStorageHits.join(", ")}`)
  console.log(`[0.27 optical] cssFiles=${cssFiles.length}, non-none optical selectors=${opticalSelectors.size}, solidBlurOff=${solidGlobalBlurOff}, cssDataImage=0, webStorage=0`)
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
  // Scratch dir lives under os.tmpdir() (never inside the repo root). The tmp-filter
  // root is injected explicitly via { tmpRoot } so the fixture stays deterministic
  // even when the repo itself sits inside /tmp (containers/CI).
  const temp = await mkdtemp(path.join(os.tmpdir(), "ctc-roots-"))
  const fakeTmpRoot = path.join(temp, "fake-tmp-root")
  const tmpTaskDir = path.join(fakeTmpRoot, `ctc-v026-tmp-task-${process.pid}-${Math.random().toString(16).slice(2)}`)
  await mkdir(tmpTaskDir, { recursive: true })
  try {
    const { mergeUniquePaths, recentWorkspaceRoots } = await bundleMod("src/server/tools/shared.ts", temp)
    const realProject = path.resolve(root)
    const dirA = path.join(realProject, "src")
    const dirB = path.join(realProject, "tests")
    const missingDir = path.join(realProject, "__does_not_exist_ctc_0260__")
    const fakeDataDir = path.join(realProject, "scripts")
    const fakeDataSub = path.join(fakeDataDir, "nested")
    const tasks = [
      { cwd: tmpTaskDir },
      { cwd: missingDir },
      { cwd: fakeDataSub },
      { cwd: dirA },
      { cwd: dirB },
      { cwd: dirA },
    ]
    const roots = recentWorkspaceRoots(tasks, fakeDataDir, 8, { tmpRoot: fakeTmpRoot })
    assert.deepEqual(roots, [dirA, dirB])
    const merged = mergeUniquePaths([dirA], [dirB, dirA])
    assert.equal(merged.length, 2)
  } finally {
    await rm(temp, { recursive: true, force: true })
    await rm(tmpTaskDir, { recursive: true, force: true })
  }
})
