/**
 * Phase 1A hot-path tests: idle scan skip, model cache fallback, 24ms event
 * coalescing and concurrent health probing. Modules are bundled from src so
 * the tests exercise the real implementations.
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, describe, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build, stop } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
let tmpRoot
let storeModule
let modelsModule
let healthModule
let coalescerModule
let toolsModule
let tasksModule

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
    writerLock: path.join(data, "writer.lock.json"),
    tmp: path.join(data, "tmp"),
  }
}

function makeTask(id, overrides = {}) {
  return {
    id,
    runId: "run-phase1a",
    providerId: "qoder",
    providerName: "Qoder",
    title: id,
    prompt: "prompt",
    mode: "read",
    model: "model",
    status: "succeeded",
    createdAt: "2026-12-11T00:00:00.000Z",
    cwd: root,
    resumeMode: "none",
    skillIds: [],
    injectedSkills: [],
    events: [],
    progress: { phase: "done", label: "" },
    dependsOn: [],
    executionMode: "standalone",
    attempt: 1,
    ...overrides,
  }
}

function p95(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)]
}

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), "phase1a-tests-"))
  const outDir = path.join(tmpRoot, "modules")
  await mkdir(outDir, { recursive: true })
  const result = await build({
    entryPoints: [
      path.join(root, "src/server/store.ts"),
      path.join(root, "src/server/models.ts"),
      path.join(root, "src/server/health.ts"),
      path.join(root, "src/server/event-coalescer.ts"),
      path.join(root, "src/server/tools.ts"),
      path.join(root, "src/server/tasks.ts"),
    ],
    outdir: outDir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    write: false,
  })
  for (const file of result.outputFiles) {
    await writeFile(file.path, file.contents)
  }
  storeModule = await import(pathToFileURL(path.join(outDir, "store.mjs")).href)
  modelsModule = await import(pathToFileURL(path.join(outDir, "models.mjs")).href)
  healthModule = await import(pathToFileURL(path.join(outDir, "health.mjs")).href)
  coalescerModule = await import(pathToFileURL(path.join(outDir, "event-coalescer.mjs")).href)
  toolsModule = await import(pathToFileURL(path.join(outDir, "tools.mjs")).href)
  tasksModule = await import(pathToFileURL(path.join(outDir, "tasks.mjs")).href)
  await stop()
})

after(async () => {
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
})

describe("Health concurrent probe", () => {
  test("mock cold probe p95 <=200ms with 30 force+fresh samples", async () => {
    const tempRoot = path.join(root, "artifacts", "tmp")
    await mkdir(tempRoot, { recursive: true })
    const child = spawn(process.execPath, [path.join(root, "tests", "fixtures", "phase1a-health-perf.mjs")], {
      env: { ...process.env, TEMP: tempRoot, TMP: tempRoot },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk) => { stdout += chunk })
    child.stderr.on("data", (chunk) => { stderr += chunk })
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL")
        reject(new Error(`health perf fixture timed out: ${stderr.slice(-800)}`))
      }, 60_000)
      child.once("error", (error) => { clearTimeout(timer); reject(error) })
      child.once("close", (value) => { clearTimeout(timer); resolve(value) })
    })
    assert.equal(code, 0, stderr)
    const report = JSON.parse(stdout.trim())
    await mkdir(path.join(root, "artifacts", "phase1a"), { recursive: true })
    await writeFile(path.join(root, "artifacts", "phase1a", "health-perf-last.json"), `${JSON.stringify(report, null, 2)}\n`)
    assert.equal(report.samples, 30)
    assert.deepEqual(report.sourceCounts, { live: 30 }, "cold samples must not be cache hits")
    assert.ok(report.p95 <= 200, `mock cold probe p95 ${report.p95.toFixed(1)}ms > 200ms; spawn-to-script p95 version=${report.spawnToScriptMs.version.p95.toFixed(1)}ms auth=${report.spawnToScriptMs.auth.p95.toFixed(1)}ms`)
  })

  test("version/auth must overlap (barrier) and cache source stays explicit", async (t) => {
    process.env.CLI_TEAM_HEALTH_PROBE_CACHE = "1"
    t.after(() => { delete process.env.CLI_TEAM_HEALTH_PROBE_CACHE })
    const temp = path.join(tmpRoot, "health")
    const data = path.join(temp, "data")
    const store = new storeModule.Store(pathsFor(data))
    await store.init()
    t.after(() => store.releaseWriterLock())
    const script = path.join(temp, "fake-health.cjs")
    await writeFile(script, [
      "const fs = require('node:fs')",
      "const path = require('node:path')",
      "const mode = process.argv[2]",
      "const other = mode === 'version' ? 'auth' : 'version'",
      `const dir = ${JSON.stringify(temp)}`,
      "fs.writeFileSync(path.join(dir, mode + '.started'), '')",
      "const deadline = Date.now() + 1000",
      "while (!fs.existsSync(path.join(dir, other + '.started')) && Date.now() < deadline) {}",
      "if (!fs.existsSync(path.join(dir, other + '.started'))) process.exit(2)",
      "if (mode === 'version') console.log('1.2.3')",
      "else console.log('logged in')",
    ].join("\n"))
    store.config.providers.fake = {
      id: "fake",
      name: "Fake",
      executable: process.execPath,
      enabled: true,
      model: "",
      color: "#123456",
      commands: {
        version: [process.execPath, script, "version"],
        auth: [process.execPath, script, "auth"],
        quota: [],
        install: [],
        update: [],
        checkUpdate: [],
        models: [],
      },
    }
    const service = new healthModule.HealthService(store)
    const live = await service.probeProvider("fake", { force: true, fresh: true })
    assert.equal(live.installed, true, "version/auth barrier proves concurrent execution")
    assert.equal(live.source, "live")
    const cached = await service.probeProvider("fake")
    assert.equal(cached.source, "cache")
    assert.ok(cached.cachedAt)
  })

  test("host probes report source live when probe cache is permanently enabled", async (t) => {
    const data = path.join(tmpRoot, "health-host-source")
    const store = new storeModule.Store(pathsFor(data))
    await store.init()
    t.after(() => store.releaseWriterLock())
    store.config.providers.fake = {
      id: "fake",
      name: "Fake",
      executable: process.execPath,
      enabled: true,
      model: "",
      color: "#123456",
      commands: {
        version: [process.execPath, "-e", "console.log('1.2.3')"],
        auth: [process.execPath, "-e", "console.log('logged in')"],
        quota: [],
        install: [],
        update: [],
        checkUpdate: [],
        models: [],
      },
    }
    const service = new healthModule.HealthService(store)
    const health = await service.probeProvider("fake", { force: true, fresh: true })
    assert.equal(health.installed, true)
    assert.equal(health.source, "live")
  })

  test("forced/fresh probe failures throw instead of returning the stale cache", async (t) => {
    process.env.CLI_TEAM_HEALTH_PROBE_CACHE = "1"
    t.after(() => { delete process.env.CLI_TEAM_HEALTH_PROBE_CACHE })
    const data = path.join(tmpRoot, "health-forced")
    const store = new storeModule.Store(pathsFor(data))
    await store.init()
    t.after(() => store.releaseWriterLock())
    store.config.providers.fake = {
      id: "fake",
      name: "Fake",
      executable: process.execPath,
      enabled: true,
      model: "",
      color: "#123456",
      commands: { version: [], auth: [], quota: [], install: [], update: [], checkUpdate: [], models: [] },
    }
    store.health.fake = {
      providerId: "fake",
      installed: false,
      auth: "unknown",
      quota: { state: "unknown" },
      update: { status: "unknown" },
      checkedAt: "2026-12-11T00:00:00.000Z",
    }
    const service = new healthModule.HealthService(store)
    service.runProbe = async () => { throw new Error("probe boom") }
    await assert.rejects(service.probeProvider("fake", { force: true }), /probe boom/, "forced probe must surface the error")
    await assert.rejects(service.probeProvider("fake", { fresh: true }), /probe boom/, "fresh probe must surface the error")
    const cached = await service.probeProvider("fake")
    assert.equal(cached.source, "stale-cache", "non-forced probes may still fall back to the stale cache")
  })
})

describe("Store idle scan skip", () => {
  test("single writer skips the tasks scan when nothing external changed", async (t) => {
    process.env.CLI_TEAM_STORE_IDLE_SKIP_SCAN = "1"
    t.after(() => { delete process.env.CLI_TEAM_STORE_IDLE_SKIP_SCAN })
    const data = path.join(tmpRoot, "idle-scan")
    await mkdir(path.join(data, "tasks"), { recursive: true })
    await mkdir(path.join(data, "logs"), { recursive: true })
    for (let index = 0; index < 100; index += 1) {
      const id = `task-${String(index).padStart(3, "0")}`
      await writeFile(path.join(data, "tasks", `${id}.json`), JSON.stringify(makeTask(id)))
    }
    const store = new storeModule.Store(pathsFor(data))
    await store.init()
    t.after(() => store.releaseWriterLock())
    await store.refreshFromDisk(true)
    const scansBefore = store.getTaskScanCount()
    const samples = []
    for (let index = 0; index < 30; index += 1) {
      const started = performance.now()
      await store.refreshFromDisk(true)
      samples.push(performance.now() - started)
    }
    console.log(`store refresh p95=${p95(samples).toFixed(3)}ms`)
    assert.equal(store.getTaskScanCount(), scansBefore, "no external change must not rescan")
    assert.ok(p95(samples) <= 0.5, `refresh p95 ${p95(samples).toFixed(3)}ms > 0.5ms`)
  })

  test("read-only instance always scans and sees the writer's new task", async (t) => {
    process.env.CLI_TEAM_STORE_IDLE_SKIP_SCAN = "1"
    t.after(() => { delete process.env.CLI_TEAM_STORE_IDLE_SKIP_SCAN })
    const data = path.join(tmpRoot, "multi-process")
    const writer = new storeModule.Store(pathsFor(data))
    await writer.init()
    t.after(() => writer.releaseWriterLock())
    const reader = new storeModule.Store(pathsFor(data))
    await reader.init()
    t.after(() => reader.releaseWriterLock())
    // Two Store instances in one process share pid identity, so the lock check
    // would treat the second as the same writer. Force the read-only role to
    // model a separate UI process deterministically.
    reader.readOnlyMode = true
    reader.holdsWriterLock = false
    const task = makeTask("task-external-01")
    writer.addTask(task)
    await writer.flushAll()
    const scansBefore = reader.getTaskScanCount()
    await reader.refreshFromDisk(true)
    assert.ok(reader.getTask(task.id), "reader must see the writer's task")
    assert.ok(reader.getTaskScanCount() > scansBefore, "read-only reader must scan")
  })

  test("external create/delete and in-place config/runs edits are detected while idle skip is on", async (t) => {
    process.env.CLI_TEAM_STORE_IDLE_SKIP_SCAN = "1"
    process.env.CLI_TEAM_STORE_WATCH = "poll"
    t.after(() => {
      delete process.env.CLI_TEAM_STORE_IDLE_SKIP_SCAN
      delete process.env.CLI_TEAM_STORE_WATCH
    })
    const data = path.join(tmpRoot, "idle-scan-external")
    await mkdir(path.join(data, "tasks"), { recursive: true })
    const store = new storeModule.Store(pathsFor(data))
    await store.init()
    t.after(() => store.releaseWriterLock())
    await store.refreshFromDisk(true)
    const scansBefore = store.getTaskScanCount()
    await new Promise((resolve) => setTimeout(resolve, 20))
    // External create: the tasks-directory mtime changes, so the fast path must scan.
    const created = makeTask("task-external-added")
    await writeFile(path.join(data, "tasks", `${created.id}.json`), JSON.stringify(created))
    await store.refreshFromDisk(true)
    assert.ok(store.getTask(created.id), "external task creation must be seen")
    assert.ok(store.getTaskScanCount() > scansBefore, "external create must trigger a scan")
    // External delete: also a directory mtime change; the scan must run again.
    const scansBeforeDelete = store.getTaskScanCount()
    await rm(path.join(data, "tasks", `${created.id}.json`))
    await store.refreshFromDisk(true)
    assert.ok(store.getTaskScanCount() > scansBeforeDelete, "external delete must trigger a scan")
    // In-place config rewrite does not touch the data/tasks directory mtime.
    await new Promise((resolve) => setTimeout(resolve, 20))
    const config = JSON.parse(await readFile(path.join(data, "config.json"), "utf8"))
    config.maxParallel = 5
    await writeFile(path.join(data, "config.json"), JSON.stringify(config))
    await store.refreshFromDisk(true)
    assert.equal(store.getConfig().maxParallel, 5, "in-place config.json rewrite must be seen")
    // In-place runs rewrite is the same class of change.
    await new Promise((resolve) => setTimeout(resolve, 20))
    const runsRaw = JSON.parse(await readFile(path.join(data, "runs.json"), "utf8").catch(() => "[]"))
    const runs = Array.isArray(runsRaw) ? runsRaw : []
    runs.push({ id: "run-external", title: "external", createdAt: "2026-01-01T00:00:00.000Z", taskIds: [], status: "running", executionMode: "parallel" })
    await writeFile(path.join(data, "runs.json"), JSON.stringify(runs))
    await store.refreshFromDisk(true)
    assert.ok(store.getRun("run-external"), "in-place runs.json rewrite must be seen")
  })

  test("in-place task rewrite is a documented boundary until the directory changes", async (t) => {
    process.env.CLI_TEAM_STORE_IDLE_SKIP_SCAN = "1"
    process.env.CLI_TEAM_STORE_WATCH = "poll"
    t.after(() => {
      delete process.env.CLI_TEAM_STORE_IDLE_SKIP_SCAN
      delete process.env.CLI_TEAM_STORE_WATCH
    })
    const data = path.join(tmpRoot, "idle-scan-inplace")
    await mkdir(path.join(data, "tasks"), { recursive: true })
    const store = new storeModule.Store(pathsFor(data))
    await store.init()
    t.after(() => store.releaseWriterLock())
    const task = makeTask("task-inplace", { title: "before" })
    store.addTask(task)
    await store.flushAll()
    await store.refreshFromDisk(true)
    const file = path.join(data, "tasks", `${task.id}.json`)
    await new Promise((resolve) => setTimeout(resolve, 20))
    const parsed = JSON.parse(await readFile(file, "utf8"))
    parsed.title = "after"
    await writeFile(file, JSON.stringify(parsed))
    await store.refreshFromDisk(true)
    assert.equal(store.getTask(task.id).title, "before", "in-place rewrite without a directory mtime change is out of scope")
    // Any real directory change triggers a full scan that re-stats and reloads it.
    await new Promise((resolve) => setTimeout(resolve, 20))
    const marker = path.join(data, "tasks", "touch.json")
    await writeFile(marker, "{}")
    await store.refreshFromDisk(true)
    await rm(marker)
    assert.equal(store.getTask(task.id).title, "after", "the next directory change re-reads the rewritten file")
  })
})

describe("Model cache fallback", () => {
  function antigravityProvider(script) {
    return {
      id: "antigravity",
      name: "Antigravity",
      executable: process.execPath,
      enabled: true,
      model: "",
      color: "#4285F4",
      commands: {
        version: [process.execPath, script, "version"],
        auth: [],
        models: [process.execPath, script, "models"],
        install: [],
        update: [],
        checkUpdate: [],
        quota: [],
      },
    }
  }

  test("a fresh legacy cache without sourcesKey is used without spawning the CLI", async () => {
    const temp = path.join(tmpRoot, "models-legacy")
    await mkdir(temp, { recursive: true })
    const marker = path.join(temp, "spawned")
    const cacheFile = path.join(temp, "models-cache.json")
    await writeFile(cacheFile, JSON.stringify({
      version: 1,
      entries: {
        antigravity: {
          updatedAt: Date.now(),
          models: [{ id: "cached-model", source: "CLI 实时列表", origin: "vendor" }],
          detail: "legacy cache without sourcesKey",
        },
      },
    }))
    const script = path.join(temp, "mark.cjs")
    await writeFile(script, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x")\nprocess.exit(1)\n`)
    const provider = antigravityProvider(script)
    const discovery = await modelsModule.discoverProviderModels(provider, {
      cacheFile,
      homeDir: path.join(temp, "home"),
      env: { ...process.env, PATH: process.env.PATH ?? "" },
    })
    assert.equal(discovery.cached, true)
    assert.equal(discovery.stale, false, "a legacy entry inside the TTL must not be treated as permanently stale")
    await assert.rejects(readFile(marker, "utf8"), "legacy fresh cache must not spawn the CLI")
    await modelsModule.assertProviderModelKnown(provider, "cached-model", { cacheFile, homeDir: path.join(temp, "home") })
    await assert.rejects(readFile(marker, "utf8"), "dispatch validation must answer from the fresh legacy cache")
  })

  test("a missing executable enters cooldown instead of probing on every request", async () => {
    const temp = path.join(tmpRoot, "models-cooldown")
    await mkdir(temp, { recursive: true })
    const cacheFile = path.join(temp, "models-cache.json")
    const provider = antigravityProvider(path.join(temp, "unused.mjs"))
    provider.executable = "cli-team-missing-binary-xyz"
    provider.commands.version = []
    provider.commands.models = ["cli-team-missing-binary-xyz", "--models"]
    const options = { cacheFile, homeDir: path.join(temp, "home"), env: { ...process.env, PATH: process.env.PATH ?? "" } }
    const first = await modelsModule.discoverProviderModels(provider, options)
    assert.match(first.detail, /实时模型命令失败/)
    const second = await modelsModule.discoverProviderModels(provider, options)
    assert.match(second.detail, /冷却中/, "missing-executable failures must set the realtime cooldown")
  })

  test("persistent realtime failure does not force a discovery on every dispatch", async () => {
    const temp = path.join(tmpRoot, "models-force-cooldown")
    const home = path.join(temp, "home")
    await mkdir(path.join(home, ".gemini", "antigravity-cli"), { recursive: true })
    await writeFile(path.join(home, ".gemini", "antigravity-cli", "settings.json"), JSON.stringify({ models: { availableModels: ["kept-model"] } }))
    const counter = path.join(temp, "spawns.txt")
    const script = path.join(temp, "fail-count.cjs")
    await writeFile(script, `require("node:fs").appendFileSync(${JSON.stringify(counter)}, "x\\n")\nprocess.exit(1)\n`)
    const provider = antigravityProvider(script)
    // discoverModelsFromCommand resolves `provider.executable` + argv directly,
    // so pass the script itself as the first model-list argument.
    provider.commands.models = [script, "models"]
    const cacheFile = path.join(temp, "models-cache.json")
    for (let index = 0; index < 3; index += 1) {
      await modelsModule.assertProviderModelKnown(provider, "kept-model", { cacheFile, homeDir: home })
    }
    const spawns = (await readFile(counter, "utf8")).trim().split(/\r?\n/).filter(Boolean)
    assert.equal(spawns.length, 1, "a failing realtime command must be cooled down in-process between dispatches")
  })

  test("stale cache never rescues a model removed from the CLI", async () => {
    const temp = path.join(tmpRoot, "models-stale-assert")
    const home = path.join(temp, "home")
    await mkdir(path.join(home, ".gemini", "antigravity-cli"), { recursive: true })
    await writeFile(path.join(home, ".gemini", "antigravity-cli", "settings.json"), JSON.stringify({ models: { availableModels: ["kept-model"] } }))
    const cacheFile = path.join(temp, "models-cache.json")
    await writeFile(cacheFile, JSON.stringify({
      version: 1,
      entries: {
        antigravity: {
          updatedAt: Date.now() - 60 * 60_000,
          models: [{ id: "removed-model", source: "CLI 实时列表", origin: "vendor" }],
          detail: "expired cache",
          sourcesKey: "expired-key",
        },
      },
    }))
    const script = path.join(temp, "fail-models.mjs")
    await writeFile(script, "if (process.argv[2] === 'models') { console.error('boom'); process.exit(1) }\nconsole.log('1.2.3')\n")
    const provider = antigravityProvider(script)
    await modelsModule.assertProviderModelKnown(provider, "kept-model", { cacheFile, homeDir: home })
    await assert.rejects(
      modelsModule.assertProviderModelKnown(provider, "removed-model", { cacheFile, homeDir: home }),
      /不在 .* 的本机模型列表中/,
    )
    await assert.rejects(
      modelsModule.assertProviderModelKnown(provider, "definitely-not-a-model", { cacheFile, homeDir: home }),
      /不在 .* 的本机模型列表中/,
    )
  })

  test("a config mtime change marks the cached list stale", async () => {
    const temp = path.join(tmpRoot, "models-stale")
    const home = path.join(temp, "home")
    await mkdir(path.join(home, ".gemini", "antigravity-cli"), { recursive: true })
    await writeFile(path.join(home, ".gemini", "antigravity-cli", "settings.json"), JSON.stringify({ model: "m1" }))
    const cacheFile = path.join(temp, "models-cache.json")
    await writeFile(cacheFile, JSON.stringify({
      version: 1,
      entries: {
        antigravity: {
          updatedAt: Date.now(),
          models: [{ id: "cached-model", source: "CLI 实时列表", origin: "vendor" }],
          detail: "cached",
          sourcesKey: "stale-key",
        },
      },
    }))
    const script = path.join(temp, "fail-models.mjs")
    await writeFile(script, "process.exit(1)\n")
    const discovery = await modelsModule.discoverProviderModels(antigravityProvider(script), {
      cacheFile,
      homeDir: home,
      cachedOnly: true,
      env: { ...process.env, PATH: process.env.PATH ?? "" },
    })
    assert.equal(discovery.cached, true)
    assert.equal(discovery.stale, true)
  })
})

describe("24ms event coalescing", () => {
  test("merges high-frequency message frames and flushes on the window", async () => {
    const events = []
    const sink = new coalescerModule.TaskEventCoalescer((event) => events.push(event))
    for (let index = 0; index < 50; index += 1) {
      sink.push({ type: "message", role: "assistant", text: "a" })
    }
    assert.equal(events.length, 0, "frames wait for the 24ms window")
    await new Promise((resolve) => setTimeout(resolve, 35))
    assert.equal(events.length, 1)
    assert.equal(events[0].text, "a".repeat(50))
  })

  test("terminal, approval and cancel frames flush immediately and keep order", () => {
    const events = []
    const sink = new coalescerModule.TaskEventCoalescer((event) => events.push(event))
    sink.push({ type: "message", role: "assistant", text: "partial" })
    sink.push({ type: "status", role: "system", text: "done", data: { kind: "terminal" } })
    assert.deepEqual(events.map((event) => event.text), ["partial", "done"])
    sink.push({ type: "tool", role: "tool", text: "approval", data: { kind: "acp_permission" } })
    assert.equal(events.at(-1).text, "approval")
    sink.push({ type: "status", role: "system", text: "cancelled", data: { kind: "cancel" } })
    assert.equal(events.at(-1).text, "cancelled")
  })

  test("bounded buffer never loses frames", async () => {
    const events = []
    const sink = new coalescerModule.TaskEventCoalescer((event) => events.push(event))
    for (let index = 0; index < 200; index += 1) {
      sink.push({ type: "raw", role: index % 2 ? "system" : "assistant", text: `line-${index}`, data: { stream: "stdout" } })
    }
    assert.ok(events.length <= 128, "buffer is bounded")
    sink.close()
    assert.equal(events.length, 200)
  })
})
