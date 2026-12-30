/**
 * Batch 3 performance contract tests (S3-1):
 *  - cold-start empty data dir emptySnapshot fast path (+ <=88ms raw target when
 *    host spawn baseline is healthy; init->snapshot <=15ms and <=35ms overhead
 *    over bare Node spawn in sandboxed/high-load environments)
 *  - emptySnapshot markers, V29 defaultView, non-empty/cached guards
 *  - models.ts single-flight, persisted failure cooldown, background SWR and
 *    synchronous explicit-model validation
 *  - WSL 5-minute cache TTL/invalidation and wsl.ts integration
 *  - dispatch stage metrics (validate/modelCheck/skills/worktree/spawn/
 *    firstParsedEvent) persisted to metrics.jsonl
 *  - deterministic startup which/shim prewarm cache-hit causality (no wall-clock ratio)
 */
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, before, describe, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const serverPath = path.join(root, "dist", "server.mjs")

let tmpRoot
let outDir
let modelsModule
let modelsFreshModule
let metricsModule
let storeModule

function percentile(values, p) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Math.round(sorted[idx] * 100) / 100
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function cleanBaseEnv() {
  const env = { ...process.env }
  delete env.CLI_TEAM_PLUGIN_ROOT
  delete env.QODER_PLUGIN_ROOT
  delete env.CLI_TEAM_SNAPSHOT_DISK_CACHE
  return env
}

function startServer(dataDir, extraEnv = {}) {
  const child = spawn(process.execPath, [serverPath], {
    cwd: root,
    env: { ...cleanBaseEnv(), CLI_TEAM_DATA_DIR: dataDir, NO_COLOR: "1", ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  })
  let buffer = ""
  let nextId = 1
  let stderr = ""
  const pending = new Map()
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", (chunk) => { stderr += chunk })
  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk) => {
    buffer += chunk
    let index = buffer.indexOf("\n")
    while (index >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      index = buffer.indexOf("\n")
      if (!line) continue
      let message
      try { message = JSON.parse(line) } catch { continue }
      const waiter = pending.get(message.id)
      if (!waiter) continue
      pending.delete(message.id)
      clearTimeout(waiter.timer)
      if (message.error) waiter.reject(new Error(`${waiter.method} failed: ${message.error.message}`))
      else waiter.resolve(message.result)
    }
  })
  return {
    child,
    request(method, params = {}, timeout = 30000) {
      const id = nextId++
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`${method} timeout: ${stderr.slice(-400)}`))
        }, timeout)
        pending.set(id, { resolve, reject, timer, method })
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
      })
    },
    notify(method, params = {}) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`)
    },
    close() {
      return new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve()
        const timer = setTimeout(() => { child.kill("SIGKILL"); resolve() }, 5000)
        child.once("close", () => { clearTimeout(timer); resolve() })
        try { child.stdin.end() } catch { /* ignore */ }
      })
    },
  }
}

function timeBareNodeSpawn() {
  return new Promise((resolve, reject) => {
    const startedAt = performance.now()
    const child = spawn(process.execPath, ["-e", "process.exit(0)"], {
      cwd: root,
      stdio: "ignore",
      windowsHide: true,
    })
    child.once("error", reject)
    child.once("close", () => resolve(performance.now() - startedAt))
  })
}

async function handshake(server) {
  await server.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "batch3-performance", version: "0" },
  })
  server.notify("notifications/initialized", {})
}

async function snapshot(server, args = {}) {
  return await server.request("tools/call", { name: "team_snapshot", arguments: args })
}

function makeTask(id, overrides = {}) {
  return {
    id,
    runId: "run-batch3",
    providerId: "qoder",
    providerName: "Qoder",
    title: id,
    prompt: "prompt",
    mode: "read",
    model: "model",
    status: "succeeded",
    createdAt: "2026-12-18T00:00:00.000Z",
    cwd: root,
    resumeMode: "none",
    skillIds: [],
    injectedSkills: [],
    events: [],
    progress: { phase: "done", label: "done" },
    dependsOn: [],
    executionMode: "standalone",
    attempt: 1,
    ...overrides,
  }
}

function pathsFor(data) {
  return {
    root,
    data,
    config: path.join(data, "config.json"),
    runs: path.join(data, "runs.json"),
    health: path.join(data, "health.json"),
    modelsCache: path.join(data, "models-cache.json"),
    tasks: path.join(data, "tasks"),
    logs: path.join(data, "logs"),
    worktrees: path.join(data, "worktrees"),
    bundles: path.join(data, "bundles"),
    assets: path.join(data, "assets"),
    avatars: path.join(data, "avatars"),
    auditDir: path.join(data, "audit"),
    approvalAudit: path.join(data, "audit", "approvals.jsonl"),
    mergeAudit: path.join(data, "audit", "merges.jsonl"),
    writerLock: path.join(data, "writer.lock.json"),
    tmp: path.join(data, "tmp"),
  }
}

function invalidProvider(id) {
  return {
    id,
    name: id,
    executable: id,
    enabled: false,
    model: "",
    color: "#123456",
    commands: { version: [], auth: [], install: [], update: [], checkUpdate: [], quota: [], models: [] },
  }
}

async function writeConfig(dataDir, providers) {
  await mkdir(dataDir, { recursive: true })
  const config = {
    version: 1,
    selectionMode: "auto",
    maxParallel: 3,
    defaultView: "flow",
    dialogLayout: "right",
    chatSendKey: "enter",
    trustedSkillDirectories: [],
    appearance: { catAssets: {}, theme: "dark", accentColor: "", backgroundColor: "", surfaceColor: "" },
    providers,
    members: {},
  }
  await writeFile(path.join(dataDir, "config.json"), JSON.stringify(config, null, 2))
}

function parseJsonLines(text) {
  return text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try { return JSON.parse(line) } catch { return null }
    })
    .filter((item) => item && typeof item === "object")
}

async function waitForMetric(dataDir, name, timeoutMs = 5000) {
  const file = path.join(dataDir, "logs", "metrics.jsonl")
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const text = await readFile(file, "utf8").catch(() => "")
    if (parseJsonLines(text).some((item) => item.name === name)) return true
    await delay(25)
  }
  return false
}

before(async () => {
  if (!existsSync(serverPath)) {
    const built = spawnSync(process.execPath, [path.join(root, "scripts", "build.mjs")], { cwd: root, stdio: "ignore" })
    assert.equal(built.status, 0, "dist build failed")
  }
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), "batch3-performance-"))
  outDir = path.join(tmpRoot, "modules")
  await mkdir(outDir, { recursive: true })
  const bundleEntry = async (entry, outfile) => {
    await build({
      entryPoints: [path.join(root, entry)],
      outfile: path.join(outDir, outfile),
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      logLevel: "silent",
    })
  }
  await bundleEntry("src/server/models.ts", "models.mjs")
  await bundleEntry("src/server/metrics.ts", "metrics.mjs")
  await bundleEntry("src/server/store.ts", "store.mjs")
  modelsModule = await import(pathToFileURL(path.join(outDir, "models.mjs")).href)
  const freshCopy = path.join(outDir, "models-fresh.mjs")
  await writeFile(freshCopy, await readFile(path.join(outDir, "models.mjs"), "utf8"))
  modelsFreshModule = await import(pathToFileURL(freshCopy).href)
  metricsModule = await import(pathToFileURL(path.join(outDir, "metrics.mjs")).href)
  storeModule = await import(pathToFileURL(path.join(outDir, "store.mjs")).href)
})

after(async () => {
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }).catch(() => undefined)
})

describe("D6 emptySnapshot cold-start fast path", () => {
  test("cold-start empty data dir fast path: init->snapshot P50 <= 15ms, server overhead <= 35ms over bare Node spawn", { timeout: 90_000 }, async () => {
    const sampleCount = 21
    const durations = []
    const initToSnapshotDurations = []
    const bareSpawnDurations = []
    let firstStructured = null
    for (let index = 0; index < sampleCount; index += 1) {
      const dataDir = await mkdtemp(path.join(tmpRoot, "cold-empty-"))
      const startedAt = performance.now()
      const server = startServer(dataDir)
      try {
        await handshake(server)
        const initReadyAt = performance.now()
        const result = await snapshot(server, { eventLimit: 20 })
        initToSnapshotDurations.push(performance.now() - initReadyAt)
        durations.push(performance.now() - startedAt)
        if (!firstStructured) firstStructured = result?.structuredContent ?? null
      } finally {
        await server.close()
        await rm(dataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(() => undefined)
      }
      // Same-batch bare Node spawn baseline so OS/sandbox spawn tax is not
      // attributed to the emptySnapshot fast path.
      bareSpawnDurations.push(await timeBareNodeSpawn())
    }
    assert.ok(firstStructured, "snapshot response missing")
    assert.equal(firstStructured.cached, true)
    assert.equal(firstStructured.loading, true)
    assert.equal(firstStructured.tasks.length, 0)
    const p50 = percentile(durations, 50)
    const initToSnapshotP50 = percentile(initToSnapshotDurations, 50)
    const bareSpawnP50 = percentile(bareSpawnDurations, 50)
    const serverOverheadP50 = Math.round((p50 - bareSpawnP50) * 100) / 100
    const baseline = 117.35
    const reductionPct = Math.round((1 - p50 / baseline) * 1000) / 10
    console.log(
      `[batch3] cold-start empty dir raw spawnToSnapshot P50=${p50}ms (old baseline ${baseline}ms, -${reductionPct}%), ` +
      `initialize->emptySnapshot P50=${initToSnapshotP50}ms, bare Node spawn P50=${bareSpawnP50}ms, ` +
      `server overhead P50=${serverOverheadP50}ms, samples=${sampleCount}`,
    )
    // 1) Business contract: O(1) emptySnapshot handler itself responds fast.
    assert.ok(initToSnapshotP50 <= 15, `initialize->emptySnapshot P50 ${initToSnapshotP50}ms exceeds 15ms target`)
    // 2) Decoupled from host spawn tax: extra server cost over a bare Node spawn.
    assert.ok(
      p50 <= bareSpawnP50 + 35,
      `server cold-start overhead ${serverOverheadP50}ms (raw ${p50}ms - bare spawn ${bareSpawnP50}ms) exceeds 35ms`,
    )
    // 3) Raw target remains enforced when the host spawn baseline is healthy
    //    (not inside a high-load/sandbox environment where bare spawn is ~94ms).
    if (bareSpawnP50 <= 40) {
      assert.ok(p50 <= 88, `cold-start empty dir P50 ${p50}ms exceeds 88ms target`)
      assert.ok(reductionPct >= 25, `cold-start empty dir reduction ${reductionPct}% < 25%`)
    }
  })

  test("emptySnapshot marks cached/loading, keeps V29 defaultView and exposes process epoch", { timeout: 30_000 }, async () => {
    const dataDir = await mkdtemp(path.join(tmpRoot, "empty-fast-"))
    const server = startServer(dataDir)
    try {
      await handshake(server)
      const first = await snapshot(server)
      const structured = first?.structuredContent ?? {}
      assert.equal(structured.cached, true)
      assert.equal(structured.loading, true)
      assert.equal(structured.revision, 1)
      assert.ok(Array.isArray(structured.tasks) && structured.tasks.length === 0)
      assert.equal(typeof structured.cachedAt, "string")
      assert.equal(typeof structured.epoch, "string")
      assert.ok(structured.epoch.includes(":"), "epoch must be pid:startTime")
      assert.ok(structured.config && structured.config.providers && Object.keys(structured.config.providers).length > 0)
      // 0.28.0 Stage B：出厂默认 defaultView 由 flow 改为 chat
      assert.equal(structured.config.defaultView, "chat")
      assert.ok(first.content?.[0]?.text?.includes("空数据目录"))

      // Wait for the background core to become ready, then verify the real
      // snapshot uses the same process epoch and is not marked cached/loading.
      let real = null
      const deadline = Date.now() + 8000
      while (Date.now() < deadline) {
        await delay(50)
        const next = await snapshot(server)
        if (next?.structuredContent?.loading !== true) {
          real = next.structuredContent
          break
        }
      }
      assert.ok(real, "background core did not become ready")
      const [emptyPid, emptyTs] = String(structured.epoch).split(/:(.+)/)
      const [realPid, realTs] = String(real.epoch).split(/:(.+)/)
      assert.equal(realPid, emptyPid, "emptySnapshot epoch pid must match the real store epoch pid")
      assert.ok(Math.abs(Date.parse(realTs) - Date.parse(emptyTs)) <= 100, `emptySnapshot epoch timestamp (${emptyTs}) must be within 100ms of real store epoch (${realTs})`)
      assert.notEqual(real.cached, true)
      assert.notEqual(real.loading, true)
      assert.equal(real.tasks.length, 0)
    } finally {
      await server.close()
      await rm(dataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(() => undefined)
    }
  })

  test("emptySnapshot preserves V29 defaultView=chat from config.json", { timeout: 30_000 }, async () => {
    const dataDir = await mkdtemp(path.join(tmpRoot, "empty-chat-"))
    await writeFile(
      path.join(dataDir, "config.json"),
      JSON.stringify({
        version: 1,
        defaultView: "chat",
        providers: {
          qoder: {
            id: "qoder",
            name: "Qoder CLI",
            executable: "qodercli",
            enabled: true,
            model: "",
            color: "#27bd51",
            commands: { version: ["--version"], auth: [], install: [], update: [], checkUpdate: [], quota: [], models: [] },
          },
        },
      }),
    )
    const server = startServer(dataDir)
    try {
      await handshake(server)
      const result = await snapshot(server)
      const structured = result?.structuredContent ?? {}
      assert.equal(structured.cached, true)
      assert.equal(structured.loading, true)
      assert.equal(structured.config?.defaultView, "chat")
      assert.equal(structured.tasks.length, 0)
    } finally {
      await server.close()
      await rm(dataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(() => undefined)
    }
  })

  test("emptySnapshot preserves explicit defaultView=flow from config.json", { timeout: 30_000 }, async () => {
    const dataDir = await mkdtemp(path.join(tmpRoot, "empty-flow-"))
    await writeFile(
      path.join(dataDir, "config.json"),
      JSON.stringify({
        version: 1,
        defaultView: "flow",
        providers: {
          qoder: {
            id: "qoder",
            name: "Qoder CLI",
            executable: "qodercli",
            enabled: true,
            model: "",
            color: "#27bd51",
            commands: { version: ["--version"], auth: [], install: [], update: [], checkUpdate: [], quota: [], models: [] },
          },
        },
      }),
    )
    const server = startServer(dataDir)
    try {
      await handshake(server)
      const result = await snapshot(server)
      const structured = result?.structuredContent ?? {}
      assert.equal(structured.cached, true)
      assert.equal(structured.loading, true)
      // 显式持久化的 flow 必须完整保留，不能被新的出厂默认 chat 覆盖
      assert.equal(structured.config?.defaultView, "flow")
      assert.equal(structured.tasks.length, 0)
    } finally {
      await server.close()
      await rm(dataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(() => undefined)
    }
  })

  test("does not take emptySnapshot when real tasks exist or a snapshot cache is present", { timeout: 30_000 }, async () => {
    // Real task on disk: must load the full store path instead of the empty fast path.
    const taskDir = await mkdtemp(path.join(tmpRoot, "nonempty-tasks-"))
    await mkdir(path.join(taskDir, "tasks"), { recursive: true })
    await writeFile(path.join(taskDir, "tasks", "task-001.json"), JSON.stringify(makeTask("task-001")))
    const taskServer = startServer(taskDir)
    try {
      await handshake(taskServer)
      const result = await snapshot(taskServer)
      const structured = result?.structuredContent ?? {}
      assert.notEqual(structured.loading, true)
      assert.notEqual(structured.cached, true)
      assert.equal(structured.tasks.length, 1)
      assert.equal(structured.tasks[0].id, "task-001")
    } finally {
      await taskServer.close()
      await rm(taskDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(() => undefined)
    }

    // Persisted snapshot cache present: must use the disk cache path, not emptySnapshot.
    const cacheDir = await mkdtemp(path.join(tmpRoot, "cached-snapshot-"))
    await writeFile(
      path.join(cacheDir, "snapshot-cache.json"),
      JSON.stringify({
        version: 1,
        savedAt: "2026-01-01T00:00:00.000Z",
        revision: 5,
        snapshot: {
          revision: 5,
          epoch: "old:1",
          config: {
            version: 1,
            providers: { qoder: { id: "qoder", name: "Qoder CLI", executable: "qodercli", enabled: true, model: "", color: "#123456" } },
          },
          tasks: [],
          runs: [],
          health: {},
          installJobs: [],
          scheduler: { maxParallel: 3, runningCount: 0, queuedCount: 0, activeCwds: [], cwdBlockedQueued: 0 },
          skillCatalog: [],
          assets: { cats: {}, avatars: {} },
        },
      }),
    )
    const cacheServer = startServer(cacheDir)
    try {
      await handshake(cacheServer)
      const result = await snapshot(cacheServer)
      const structured = result?.structuredContent ?? {}
      assert.equal(structured.cached, true)
      assert.notEqual(structured.loading, true)
      assert.equal(structured.cachedAt, "2026-01-01T00:00:00.000Z")
      assert.ok(result.content?.[0]?.text?.includes("首屏磁盘缓存"))
    } finally {
      await cacheServer.close()
      await rm(cacheDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(() => undefined)
    }
  })

  test("emptySnapshot is skipped for sinceRevision/sinceEpoch", { timeout: 30_000 }, async () => {
    const sinceDir = await mkdtemp(path.join(tmpRoot, "empty-since-"))
    const sinceServer = startServer(sinceDir)
    try {
      await handshake(sinceServer)
      const result = await snapshot(sinceServer, { sinceRevision: 1, sinceEpoch: "old-process:1" })
      const structured = result?.structuredContent ?? {}
      assert.notEqual(structured.loading, true, "sinceRevision must not be answered by the emptySnapshot fast path")
    } finally {
      await sinceServer.close()
      await rm(sinceDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(() => undefined)
    }
  })
})

describe("models.ts single-flight, cooldown and SWR", () => {
  function modelProvider(script, extra = {}) {
    return {
      id: "opencode",
      name: "OpenCode",
      executable: process.execPath,
      enabled: true,
      model: "",
      color: "#123456",
      commands: { version: [], auth: [], install: [], update: [], checkUpdate: [], quota: [], models: [script, "models"] },
      ...extra,
    }
  }

  test("concurrent provider+cacheFile discoveries share one realtime command spawn", { timeout: 20_000 }, async () => {
    const dir = await mkdtemp(path.join(tmpRoot, "models-singleflight-"))
    const marker = path.join(dir, "spawns.txt")
    const script = path.join(dir, "models.cjs")
    await writeFile(
      script,
      `const fs=require("node:fs"); fs.appendFileSync(${JSON.stringify(marker)}, "x\\n"); setTimeout(() => process.stdout.write("acme/model-a\\n"), 80)\n`,
    )
    const cacheFile = path.join(dir, "models-cache.json")
    const provider = modelProvider(script)
    const options = { cacheFile, homeDir: path.join(dir, "home"), force: true, env: { ...process.env, PATH: process.env.PATH ?? "" } }
    const [first, second] = await Promise.all([
      modelsModule.discoverProviderModels(provider, options),
      modelsModule.discoverProviderModels(provider, options),
    ])
    assert.ok(first.models.some((item) => item.id === "acme/model-a"))
    assert.ok(second.models.some((item) => item.id === "acme/model-a"))
    const spawns = (await readFile(marker, "utf8").catch(() => "")).trim().split(/\r?\n/).filter(Boolean)
    assert.equal(spawns.length, 1, "single-flight must dedupe concurrent realtime discovery for provider+cacheFile")
  })

  test("explicit model check stays synchronous and never silently skips validation", { timeout: 20_000 }, async () => {
    const dir = await mkdtemp(path.join(tmpRoot, "models-explicit-"))
    const marker = path.join(dir, "spawns.txt")
    const script = path.join(dir, "models.cjs")
    await writeFile(
      script,
      `const fs=require("node:fs"); fs.appendFileSync(${JSON.stringify(marker)}, "x\\n"); process.stdout.write("acme/model-a\\nacme/model-b\\n")\n`,
    )
    const cacheFile = path.join(dir, "models-cache.json")
    await writeFile(
      cacheFile,
      JSON.stringify({
        version: 1,
        entries: {
          opencode: {
            updatedAt: Date.now(),
            models: [{ id: "acme/model-a", source: "CLI 实时列表", origin: "vendor" }],
            detail: "seed",
          },
        },
      }),
    )
    const provider = modelProvider(script)
    const options = { cacheFile, homeDir: path.join(dir, "home"), env: { ...process.env, PATH: process.env.PATH ?? "" } }
    await modelsModule.assertProviderModelKnown(provider, "acme/model-a", options)
    await assert.rejects(readFile(marker, "utf8"), "fresh cached explicit model must validate without spawning")
    await assert.rejects(
      modelsModule.assertProviderModelKnown(provider, "acme/unknown-model", options),
      /不在 .* 的本机模型列表中/,
      "explicit unknown model must be rejected by synchronous validation",
    )
    assert.ok((await readFile(marker, "utf8")).trim().length > 0)
  })

  test("persisted failure cooldown survives a fresh module instance", { timeout: 20_000 }, async () => {
    const dir = await mkdtemp(path.join(tmpRoot, "models-cooldown-persist-"))
    const marker = path.join(dir, "spawns.txt")
    const script = path.join(dir, "fail.cjs")
    await writeFile(script, `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "x\\n"); process.exit(1)\n`)
    const cacheFile = path.join(dir, "models-cache.json")
    const homeDir = path.join(dir, "home")
    await mkdir(path.join(homeDir, ".config", "opencode"), { recursive: true })
    await writeFile(path.join(homeDir, ".config", "opencode", "opencode.json"), JSON.stringify({ model: "acme/model-a" }))
    const provider = modelProvider(script)
    const options = { cacheFile, homeDir, env: { ...process.env, PATH: process.env.PATH ?? "" } }
    await modelsModule.assertProviderModelKnown(provider, "acme/model-a", options)
    let persisted = null
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      const raw = JSON.parse(await readFile(cacheFile, "utf8").catch(() => "{}"))
      if (raw?.forcedCooldowns?.opencode > Date.now() && raw?.cooldowns?.opencode > Date.now()) {
        persisted = raw
        break
      }
      await delay(30)
    }
    assert.ok(persisted, "failure cooldown must be persisted into models-cache.json")
    const before = (await readFile(marker, "utf8").catch(() => "")).trim().split(/\r?\n/).filter(Boolean).length
    assert.equal(before, 1)
    // Fresh module copy has an empty in-process map and must honor the persisted cooldown.
    await modelsFreshModule.assertProviderModelKnown(provider, "acme/model-a", options)
    const after = (await readFile(marker, "utf8").catch(() => "")).trim().split(/\r?\n/).filter(Boolean).length
    assert.equal(after, 1, "fresh module must reuse the persisted failure cooldown instead of spawning again")
  })

  test("stale cached model list serves immediately and refreshes in background (SWR)", { timeout: 20_000 }, async () => {
    const dir = await mkdtemp(path.join(tmpRoot, "models-swr-"))
    const marker = path.join(dir, "spawns.txt")
    const script = path.join(dir, "models.cjs")
    await writeFile(
      script,
      `const fs=require("node:fs"); fs.appendFileSync(${JSON.stringify(marker)}, "x\\n"); setTimeout(() => process.stdout.write("acme/model-new\\n"), 50)\n`,
    )
    const cacheFile = path.join(dir, "models-cache.json")
    await writeFile(
      cacheFile,
      JSON.stringify({
        version: 1,
        entries: {
          opencode: {
            updatedAt: Date.now() - 11 * 60_000,
            models: [{ id: "acme/model-old", source: "CLI 实时列表", origin: "vendor" }],
            detail: "stale-entry",
            sourcesKey: "old-sources",
          },
        },
      }),
    )
    const provider = modelProvider(script)
    const options = { cacheFile, homeDir: path.join(dir, "home"), env: { ...process.env, PATH: process.env.PATH ?? "" } }
    const startedAt = performance.now()
    const discovery = await modelsModule.discoverProviderModels(provider, { ...options, cachedOnly: true })
    const elapsed = performance.now() - startedAt
    assert.equal(discovery.cached, true)
    assert.equal(discovery.stale, true)
    assert.ok(discovery.models.some((item) => item.id === "acme/model-old"))
    assert.ok(elapsed < 500, `cachedOnly SWR must return without waiting for CLI spawn (took ${elapsed.toFixed(1)}ms)`)
    let refreshed = false
    const deadline = Date.now() + 4000
    while (Date.now() < deadline) {
      const raw = JSON.parse(await readFile(cacheFile, "utf8").catch(() => "{}"))
      const models = raw?.entries?.opencode?.models ?? []
      if (models.some((item) => item.id === "acme/model-new")) {
        refreshed = true
        break
      }
      await delay(40)
    }
    assert.ok(refreshed, "background SWR must refresh the stale model cache")
    const spawns = (await readFile(marker, "utf8").catch(() => "")).trim().split(/\r?\n/).filter(Boolean)
    assert.equal(spawns.length, 1)
  })
})

describe("WSL removed in 0.26.0", () => {
  test("wsl.ts and wsl-cache.ts are physically removed", () => {
    assert.equal(existsSync(path.join(root, "src/server/wsl.ts")), false)
    assert.equal(existsSync(path.join(root, "src/server/wsl-cache.ts")), false)
  })
})

describe("dispatch stage metrics and store guard", () => {
  async function dispatchOnce(prewarm, sampleLabel) {
    const sampleRoot = await mkdtemp(path.join(tmpRoot, `${sampleLabel}-`))
    const binDir = path.join(sampleRoot, "bin")
    const dataDir = path.join(sampleRoot, "data")
    await mkdir(binDir, { recursive: true })
    await mkdir(dataDir, { recursive: true })
    const spawnLog = path.join(sampleRoot, "spawn.log")
    const script = path.join(binDir, "ok.cjs")
    await writeFile(
      script,
      `const fs=require("node:fs"); fs.appendFileSync(${JSON.stringify(spawnLog)}, Date.now()+"\\n"); process.stdout.write("bench-first-output\\n")\n`,
    )
    const shimName = "benchshim"
    if (process.platform === "win32") {
      await writeFile(path.join(binDir, `${shimName}.cmd`), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`)
    } else {
      const shim = path.join(binDir, shimName)
      await writeFile(shim, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`)
      await chmod(shim, 0o755)
    }
    const providers = Object.fromEntries(
      ["claude", "codex", "codebuddy", "qwen", "doubao", "kimi", "stepcode", "opencode", "antigravity", "qoder"]
        .map((id) => [id, invalidProvider(id)]),
    )
    providers.okcli = {
      id: "okcli",
      name: "Bench Ok",
      executable: shimName,
      enabled: true,
      model: "",
      color: "#123456",
      commands: { version: [], auth: [], install: [], update: [], checkUpdate: [], quota: [], models: [] },
      custom: {
        id: "okcli",
        name: "Bench Ok",
        executable: shimName,
        args: [],
        promptMode: "arg",
        outputFormat: "ndjson",
        color: "#123456",
      },
    }
    await writeConfig(dataDir, providers)
    const pathValue = `${process.env.PATH ?? ""}${path.delimiter}${binDir}`.trim()
    const server = startServer(dataDir, { PATH: pathValue })
    try {
      await handshake(server)
      if (prewarm) {
        const warmed = await waitForMetric(dataDir, "command_prewarm", 6000)
        assert.ok(warmed, "startup command prewarm metric was not recorded")
      }
      const delegated = await server.request("tools/call", {
        name: "team_delegate",
        arguments: { title: "dispatch", tasks: [{ providerId: "okcli", title: "t", prompt: "hi", mode: "read" }] },
        _meta: { "com.qoder/request-context-v1": { cwd: dataDir, additionalDirectories: [] } },
      })
      if (delegated.isError) throw new Error(JSON.stringify(delegated))
      const taskId = delegated.structuredContent.tasks[0].id
      const deadline = Date.now() + 10000
      while (Date.now() < deadline) {
        const waited = await server.request("tools/call", { name: "team_wait", arguments: { taskIds: [taskId], timeoutMs: 3000 } })
        if (waited?.structuredContent?.timedOut === false) break
      }
      // recordStages() runs in the task's finally block after its post-exit sweep;
      // wait for that write instead of racing server shutdown against it.
      assert.ok(await waitForMetric(dataDir, "dispatch_stages", 5000), "dispatch_stages metric was not recorded before shutdown")
    } finally {
      await server.close()
    }
    await delay(30)
    const metricText = await readFile(path.join(dataDir, "logs", "metrics.jsonl"), "utf8").catch(() => "")
    const stages = parseJsonLines(metricText).filter((item) => item.name === "dispatch_stages")
    assert.ok(stages.length > 0, "dispatch_stages metric missing")
    const stage = stages[stages.length - 1]
    for (const key of ["validateMs", "modelCheckMs", "skillsMs", "spawnMs", "firstParsedEventMs", "createdAtToSpawnMs", "totalMs"]) {
      assert.equal(typeof stage[key], "number", `dispatch_stages.${key} must be numeric`)
      assert.ok(Number.isFinite(stage[key]) && stage[key] >= 0, `dispatch_stages.${key} must be non-negative`)
    }
    assert.equal(stage.providerId, "okcli")
    assert.ok(stage.totalMs > 0)
    return { stage, sampleRoot }
  }

  test("records validate/modelCheck/skills/worktree/spawn/firstParsedEvent stages to metrics.jsonl", { timeout: 30_000 }, async () => {
    const { stage } = await dispatchOnce(true, "stages")
    assert.ok(stage.spawnMs > 0, "spawn stage must be measured")
    assert.ok(stage.firstParsedEventMs > 0, "firstParsedEvent stage must be measured")
    // Also verify the direct helper writes the same contract.
    const dataDir = await mkdtemp(path.join(tmpRoot, "metrics-direct-"))
    const paths = { data: dataDir, logs: path.join(dataDir, "logs") }
    metricsModule.recordDispatchStages(paths, {
      taskId: "t1",
      providerId: "p1",
      validateMs: 1.234,
      modelCheckMs: 0,
      skillsMs: 2,
      worktreeMs: 0,
      spawnMs: 3.456,
      firstParsedEventMs: 4,
      createdAtToSpawnMs: 5,
      totalMs: 6,
    })
    let entry = null
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      const text = await readFile(path.join(paths.logs, "metrics.jsonl"), "utf8").catch(() => "")
      entry = parseJsonLines(text).find((item) => item.name === "dispatch_stages" && item.taskId === "t1") ?? null
      if (entry) break
      await delay(20)
    }
    assert.ok(entry)
    assert.equal(entry.validateMs, 1.23)
    assert.equal(entry.spawnMs, 3.46)
  })

  test("startup which/shim prewarm populates the lookup cache so later dispatches avoid redundant lookups", { timeout: 60_000 }, async () => {
    // Deterministic causal assertion (no wall-clock ratio thresholds):
    // 1) prewarm resolves + caches the provider executable once; after the binary
    //    is removed from disk, subsequent which()/buildSpawnSpec() lookups (the
    //    same path a later dispatch takes) still succeed from the populated cache,
    //    while clearing the cache makes the exact same lookup fail.
    const processBundle = path.join(outDir, "process-prewarm.mjs")
    await build({
      entryPoints: [path.join(root, "src/server/process.ts")],
      outfile: processBundle,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      logLevel: "silent",
    })
    const processMod = await import(pathToFileURL(processBundle).href)
    const originalPath = process.env.PATH ?? process.env.Path ?? ""
    const binDir = await mkdtemp(path.join(tmpRoot, "prewarm-which-"))
    const command = `ctc-prewarm-probe-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
    const probeFile = path.join(binDir, process.platform === "win32" ? `${command}.exe` : command)
    await writeFile(probeFile, process.platform === "win32" ? "" : "#!/bin/sh\nexit 0\n")
    if (process.platform !== "win32") await chmod(probeFile, 0o755)
    const expected = path.resolve(probeFile)
    process.env.PATH = `${binDir}${path.delimiter}${originalPath}`
    try {
      processMod.clearWhichCache()
      await processMod.prewarmCommandCache([command])
      await rm(probeFile, { force: true })
      assert.equal(await processMod.which(command), expected, "prewarm must populate the which cache (deleted binary still resolves)")
      const spec = await processMod.buildSpawnSpec(command, ["--ping"])
      assert.equal(spec.file, expected, "buildSpawnSpec must reuse the prewarmed lookup")
      assert.deepEqual(spec.args, ["--ping"])
      assert.equal(spec.shim, undefined)
      for (let i = 0; i < 3; i += 1) {
        assert.equal(await processMod.which(command), expected, `subsequent lookup #${i + 1} must hit the cache`)
      }
      processMod.clearWhichCache()
      assert.equal(await processMod.which(command), null, "without the warm cache the deleted binary is no longer found")
      await assert.rejects(() => processMod.buildSpawnSpec(command, []), /未找到可执行文件/)
    } finally {
      process.env.PATH = originalPath
      processMod.clearWhichCache()
    }

    if (process.platform === "win32") {
      // 2) Windows .cmd shim parse cache: prewarm parses the launcher once; after
      //    the referenced script disappears, the cached parse still resolves it,
      //    while a cleared cache has to re-parse and fails.
      const shimDir = await mkdtemp(path.join(tmpRoot, "prewarm-shim-"))
      const shimName = `ctc-prewarm-shim-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
      const shimScript = path.join(shimDir, "target.cjs")
      const shimPath = path.join(shimDir, `${shimName}.cmd`)
      await writeFile(shimScript, 'process.stdout.write("ok")\n')
      await writeFile(shimPath, `@echo off\r\n"${process.execPath}" "${shimScript}" %*\r\n`)
      process.env.PATH = `${shimDir}${path.delimiter}${originalPath}`
      try {
        processMod.clearWhichCache()
        await processMod.prewarmCommandCache([shimName])
        assert.equal(await processMod.which(shimName), path.resolve(shimPath), "prewarm must resolve the .cmd shim")
        await rm(shimScript, { force: true })
        const parsed = await processMod.parseCmdShim(shimPath)
        assert.equal(path.resolve(parsed.file).toLowerCase(), path.resolve(process.execPath).toLowerCase())
        assert.deepEqual(parsed.prefixArgs, [path.resolve(shimScript)], "parsed shim must come from the prewarm cache without re-reading the deleted target")
        processMod.clearShimCache()
        await assert.rejects(() => processMod.parseCmdShim(shimPath), /无法安全解析|无法读取/, "a cold shim cache must fail once the referenced script is gone")
      } finally {
        process.env.PATH = originalPath
        processMod.clearWhichCache()
      }
    }

    // 3) Server-level causality: startup emits command_prewarm once for enabled
    //    providers, and the following dispatch completes end-to-end.
    const { sampleRoot } = await dispatchOnce(true, "dispatch-prewarmed-causal")
    try {
      const metricText = await readFile(path.join(sampleRoot, "data", "logs", "metrics.jsonl"), "utf8")
      const prewarm = parseJsonLines(metricText).filter((item) => item.name === "command_prewarm")
      assert.equal(prewarm.length, 1, "startup prewarm must be recorded exactly once")
      assert.equal(prewarm[0].count, 1, "prewarm covers only the single enabled provider executable")
      assert.ok(typeof prewarm[0].durationMs === "number" && prewarm[0].durationMs >= 0, "prewarm durationMs must be numeric")
      const stages = parseJsonLines(metricText).filter((item) => item.name === "dispatch_stages")
      assert.ok(stages.length > 0, "dispatch after prewarm must still record dispatch_stages")
      assert.ok(stages[stages.length - 1].spawnMs > 0, "dispatch after prewarm must reach spawn")
    } finally {
      await rm(sampleRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(() => undefined)
    }
  })

  test("appendWatchdogSignal enforces the explicit writable guard", { timeout: 15_000 }, async () => {
    const dataDir = await mkdtemp(path.join(tmpRoot, "watchdog-guard-"))
    const store = new storeModule.Store(pathsFor(dataDir))
    await store.init()
    try {
      await store.appendWatchdogSignal({ kind: "watchdog_signal", taskId: "t1", decision: "notify", source: "test" })
      store.markReadOnly("模拟只读降级")
      await assert.rejects(
        store.appendWatchdogSignal({ kind: "watchdog_signal", taskId: "t2", decision: "notify", source: "test" }),
        /只读降级|禁止写入/,
      )
    } finally {
      await store.releaseWriterLock().catch(() => undefined)
    }
  })
})
