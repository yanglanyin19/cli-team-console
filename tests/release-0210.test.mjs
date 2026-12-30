import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
let tempRoot
const mod = {}

async function bundleModules(entries, outDir) {
  await mkdir(outDir, { recursive: true })
  const result = await build({
    entryPoints: entries.map(([name, file]) => ({ in: path.join(root, file), out: name })),
    outdir: outDir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    loader: { ".svg": "dataurl", ".png": "dataurl", ".webp": "dataurl" },
    write: false,
  })
  for (const file of result.outputFiles) await writeFile(file.path, file.contents)
}

before(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), "release-0210-"))
  const outDir = path.join(tempRoot, "modules")
  await bundleModules(
    [
      ["watchdog", "src/server/watchdog.ts"],
      ["config", "src/server/config.ts"],
      ["store", "src/server/store.ts"],
      ["models", "src/server/models.ts"],
      ["adapters", "src/server/adapters.ts"],
      ["slash", "src/ui/slash.ts"],
      ["model-ui", "src/ui/model.ts"],
      ["process", "src/server/process.ts"],
    ],
    outDir,
  )
  for (const name of ["watchdog", "config", "store", "models", "adapters", "slash", "model-ui", "process"]) {
    mod[name.replace("-", "")] = await import(pathToFileURL(path.join(outDir, `${name}.mjs`)).href)
  }
})

after(async () => {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }).catch(() => undefined)
})

function manualClock() {
  let now = 0
  let nextId = 1
  const timers = new Map()
  return {
    now: () => now,
    setTimer: (callback, ms) => {
      const id = nextId++
      timers.set(id, { callback, at: now + ms })
      return id
    },
    clearTimer: (id) => timers.delete(id),
    advance: (ms) => {
      now += ms
      for (const [id, timer] of [...timers.entries()]) {
        if (timer.at > now) continue
        timers.delete(id)
        timer.callback()
      }
    },
  }
}

// ---- watchdog defaults & multi-signal shadow --------------------------------

test("0.21 watchdog defaults: notify-only, 120s prompt, hard cap off, ACP 5min", () => {
  const settings = mod.watchdog.resolveWatchdogSettings(undefined, {})
  assert.equal(settings.mode, "notify")
  assert.equal(settings.idleTimeoutMs, 120_000)
  assert.equal(settings.autoKillAfterMs, 0)
  assert.equal(settings.acpIdleTimeoutMs, 300_000)
  const fromEnv = mod.watchdog.resolveWatchdogSettings(
    { mode: "auto", idleTimeoutMs: 500, autoKillAfterMs: 2000 },
    { CLI_TEAM_WATCHDOG_MODE: "notify", CLI_TEAM_WATCHDOG_IDLE_MS: "800", CLI_TEAM_WATCHDOG_AUTO_KILL_MS: "0" },
  )
  assert.equal(fromEnv.mode, "notify")
  // 0.22.0 (V28/D4): 旧值 800ms 与 config 里的 500ms 都低于服务端下限，
  // 必须被钳制到 MIN_WATCHDOG_IDLE_MS=1000ms，而不是原样透传。
  assert.equal(fromEnv.idleTimeoutMs, 1000)
  assert.equal(fromEnv.idleTimeoutMs, mod.watchdog.MIN_WATCHDOG_IDLE_MS)
  assert.equal(fromEnv.autoKillAfterMs, 0)
  // 合规值（>= 1000ms）原样保留。
  const compliantEnv = mod.watchdog.resolveWatchdogSettings({}, { CLI_TEAM_WATCHDOG_IDLE_MS: "1800" })
  assert.equal(compliantEnv.idleTimeoutMs, 1800)
  const clampedConfig = mod.watchdog.resolveWatchdogSettings({ mode: "notify", idleTimeoutMs: 800 }, {})
  assert.equal(clampedConfig.idleTimeoutMs, 1000)
})

test("multi-signal liveness: process alive alone is not sufficient for active", () => {
  const aliveOnly = mod.watchdog.evaluateLivenessSignals({
    alive: true,
    outputChanged: false,
    cpuMsDelta: 0,
    logMtimeChanged: false,
    taskFileMtimeChanged: false,
    childSetChanged: false,
    outputBytes: 0,
    childCount: 1,
  })
  assert.equal(aliveOnly.alive, true)
  assert.equal(aliveOnly.shadowActive, false)
  assert.deepEqual(aliveOnly.shadowReasons, [])
  const working = mod.watchdog.evaluateLivenessSignals({
    alive: true,
    outputChanged: false,
    cpuMsDelta: 12.5,
    logMtimeChanged: true,
    taskFileMtimeChanged: false,
    childSetChanged: false,
    outputBytes: 100,
    childCount: 2,
  })
  assert.equal(working.shadowActive, true)
  assert.ok(working.shadowReasons.includes("cpu_delta"))
  assert.ok(working.shadowReasons.includes("log_mtime"))
})

test("notify-only watchdog prompts without killing, supports continue/extend/terminate", async () => {
  const clock = manualClock()
  const kills = []
  const notices = []
  const signals = []
  let close
  const closed = new Promise((resolve) => { close = resolve })
  const watchdog = mod.watchdog.createProcessWatchdog({ pid: 111 }, {
    idleTimeoutMs: 100,
    platform: "linux",
    clock,
    listChildren: async (pid) => [pid],
    cpuUsageMs: () => 0,
    kill: async (pid) => { kills.push(pid); return undefined },
    onSignal: (snapshot, meta) => signals.push({ snapshot, meta }),
    onNotice: (snapshot) => notices.push(snapshot),
  })
  let resolved = false
  const waiting = watchdog.wait(closed).then((outcome) => { resolved = true; return outcome })
  clock.advance(100)
  await delay(5)
  assert.equal(kills.length, 0, "default mode must not auto-kill")
  assert.equal(notices.length, 1)
  assert.equal(signals[0].meta.decision, "notify")
  assert.equal(watchdog.noticePending(), true)
  assert.equal(resolved, false)
  // Continue waiting resets the idle baseline and clears the prompt.
  watchdog.continueWaiting()
  assert.equal(watchdog.noticePending(), false)
  clock.advance(100)
  await delay(5)
  assert.equal(notices.length, 2)
  // Extend resets baseline and extends the threshold.
  watchdog.extend(500)
  assert.equal(watchdog.noticePending(), false)
  clock.advance(100)
  await delay(5)
  assert.equal(notices.length, 2, "extended threshold should not re-prompt at the old boundary")
  // User-confirmed terminate kills the process group and resolves timedOut.
  const terminating = watchdog.terminate()
  close({ code: null, signal: "SIGKILL" })
  await terminating
  const outcome = await waiting
  assert.equal(outcome.timedOut, true)
  assert.equal(outcome.watchdogTerminated, true)
  assert.equal(outcome.watchdogReason, "user")
  assert.deepEqual(kills, [111])
})

test("auto hard cap only kills when explicitly configured (notify still happens first)", async () => {
  const clock = manualClock()
  const kills = []
  const notices = []
  let close
  const closed = new Promise((resolve) => { close = resolve })
  const watchdog = mod.watchdog.createProcessWatchdog({ pid: 222 }, {
    idleTimeoutMs: 100,
    autoKillAfterMs: 250,
    platform: "linux",
    clock,
    listChildren: async (pid) => [pid],
    kill: async (pid) => { kills.push(pid); close({ code: null, signal: "SIGKILL" }); return undefined },
    onNotice: (snapshot) => notices.push(snapshot),
  })
  const waiting = watchdog.wait(closed)
  clock.advance(100)
  await delay(5)
  assert.equal(notices.length, 1)
  assert.equal(kills.length, 0)
  clock.advance(100)
  await delay(5)
  assert.equal(kills.length, 0, "still below hard cap")
  clock.advance(100)
  await delay(5)
  await delay(5)
  const outcome = await waiting
  assert.equal(kills.length, 1)
  assert.equal(outcome.timedOut, true)
  assert.equal(outcome.watchdogReason, "auto")
})

test("watchdog signal snapshot records child pids, CPU, file mtimes and shadow conclusion", async () => {
  const clock = manualClock()
  const signals = []
  const logFile = path.join(tempRoot, "signal-log.jsonl")
  const taskFile = path.join(tempRoot, "signal-task.json")
  await writeFile(logFile, "a\n")
  await writeFile(taskFile, "{}\n")
  let cpu = 0
  let childPids = [333]
  const watchdog = mod.watchdog.createProcessWatchdog({ pid: 333 }, {
    idleTimeoutMs: 100,
    platform: "linux",
    clock,
    // Fake PIDs 333/334 must never probe live OS PIDs (PID 333 may be a real daemon on some hosts).
    isPidAlive: () => false,
    files: () => ({ logFile, taskFile }),
    listChildren: async () => childPids,
    cpuUsageMs: () => (cpu += 9),
    onSignal: (snapshot) => signals.push(snapshot),
  })
  const waiting = watchdog.wait(new Promise(() => {}))
  clock.advance(100)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(signals.length, 1)
  const snap = signals[0]
  assert.equal(snap.childPid, 333)
  assert.deepEqual(snap.childPids, [333])
  assert.equal(typeof snap.cpuMs, "number")
  assert.equal(typeof snap.logMtimeMs, "number")
  assert.equal(typeof snap.taskFileMtimeMs, "number")
  assert.equal(snap.signals.alive, false)
  assert.equal(snap.signals.shadowActive, true, "CPU/mtime delta keeps shadow-active even when pid is fake")
  childPids = [333, 334]
  await writeFile(logFile, "b\n")
  watchdog.continueWaiting()
  clock.advance(100)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(signals.length, 2)
  assert.deepEqual(signals[1].childPids, [333, 334])
  assert.ok(signals[1].signals.shadowReasons.includes("child_set"))
  watchdog.stop()
  void waiting
})

test("watchdog liveness helper treats EPERM as alive and ESRCH as dead", () => {
  const originalKill = process.kill
  try {
    process.kill = () => {
      const error = new Error("operation not permitted")
      error.code = "EPERM"
      throw error
    }
    assert.equal(mod.watchdog.isPidAlive(424242), true, "EPERM means the process exists but is protected and must count as alive")
    process.kill = () => {
      const error = new Error("no such process")
      error.code = "ESRCH"
      throw error
    }
    assert.equal(mod.watchdog.isPidAlive(424243), false, "ESRCH must be treated as dead")
  } finally {
    process.kill = originalKill
  }
})

// ---- config / migration -----------------------------------------------------

test("0.21 config normalization keeps legacy 0.20 fields and adds watchdog/modelContextOverrides", () => {
  const legacy = {
    version: 1,
    selectionMode: "manual",
    maxParallel: 5,
    chatSendKey: "mod-enter",
    providers: {
      opencode: {
        id: "opencode",
        name: "OpenCode",
        executable: "opencode",
        enabled: true,
        model: "opencode/big-pickle",
        color: "#64748b",
        comments: "keep?",
        providers: "ignored",
      },
    },
    members: {},
  }
  const normalized = mod.config.normalizeConfig(legacy)
  assert.equal(normalized.selectionMode, "manual")
  assert.equal(normalized.maxParallel, 5)
  assert.equal(normalized.chatSendKey, "mod-enter")
  assert.equal(normalized.watchdog.mode, "notify")
  assert.equal(normalized.watchdog.autoKillAfterMs, 0)
  assert.equal(normalized.providers.opencode.model, "opencode/big-pickle")
  // Patching watchdog and modelContextOverrides validates and persists.
  const patched = mod.config.applyConfigPatch(normalized, {
    watchdog: { mode: "auto", idleTimeoutMs: 30000, autoKillAfterMs: 60000, acpIdleTimeoutMs: 120000 },
    providers: { opencode: { modelContextOverrides: { "opencode/big-pickle": 131072, bad: -1 } } },
  })
  assert.equal(patched.watchdog.mode, "auto")
  assert.equal(patched.watchdog.idleTimeoutMs, 30000)
  assert.equal(patched.watchdog.autoKillAfterMs, 60000)
  assert.deepEqual(patched.providers.opencode.modelContextOverrides, { "opencode/big-pickle": 131072 })
  assert.throws(() => mod.config.applyConfigPatch(normalized, { watchdog: { mode: "kill" } }), /watchdog\.mode/)
})

// ---- OpenCode metadata & context injection ----------------------------------

test("OpenCode billing/context metadata: verifiable free list, config limit.context, user override precedence", async () => {
  const home = path.join(tempRoot, "oc-home")
  const dir = path.join(home, ".config", "opencode")
  await mkdir(dir, { recursive: true })
  await writeFile(
    path.join(dir, "opencode.json"),
    JSON.stringify({
      providers: {
        opencode: {
          models: {
            "big-pickle": { name: "Big Pickle", limit: { context: 128000 } },
            "deepseek-v4.1-flash-free": { name: "DeepSeek Free" },
          },
        },
        custom: {
          models: {
            "my-model": { name: "My Model", limit: { context: 64000 }, cost: { input: 0.2, output: 0.8 } },
            "mystery": { name: "Mystery" },
          },
        },
      },
    }),
  )
  const provider = {
    id: "opencode",
    name: "OpenCode",
    executable: "opencode",
    enabled: true,
    model: "opencode/big-pickle",
    color: "#64748b",
    installUrl: "",
    homepageUrl: "",
    updateUrl: "",
    commands: { version: ["--version"], auth: [], update: [] },
    modelContextOverrides: { "custom/my-model": 262144 },
  }
  const discovered = await mod.models.discoverProviderModels(provider, {
    homeDir: home,
    env: {},
    skipRealtime: true,
  })
  const byId = new Map(discovered.models.map((m) => [m.id, m]))
  const bigPickle = byId.get("opencode/big-pickle")
  assert.equal(bigPickle.billing, "free")
  assert.match(bigPickle.billingSource, /opencode\.ai\/docs\/zen/)
  assert.equal(bigPickle.contextMax, 128000)
  assert.equal(bigPickle.contextSource, "config")
  const free = byId.get("opencode/deepseek-v4.1-flash-free")
  assert.equal(free.billing, "free")
  assert.equal(free.contextSource, "unknown")
  const custom = byId.get("custom/my-model")
  assert.equal(custom.billing, "paid")
  assert.equal(custom.contextMax, 262144)
  assert.equal(custom.contextSource, "user")
  const mystery = byId.get("custom/mystery")
  assert.equal(mystery.billing, "unknown")
  assert.equal(mystery.contextMax, undefined)
  assert.equal(mystery.contextSource, "unknown")

  // Task-level snapshot uses user override > config limit.context > unknown.
  const snapOverride = await mod.models.resolveModelSnapshot(provider, "custom/my-model", { homeDir: home, env: {} })
  assert.equal(snapOverride.contextMax, 262144)
  assert.equal(snapOverride.contextSource, "user")
  const snapConfig = await mod.models.resolveModelSnapshot(provider, "opencode/big-pickle", { homeDir: home, env: {} })
  assert.equal(snapConfig.contextMax, 128000)
  assert.equal(snapConfig.contextSource, "config")
  const snapTask = await mod.models.resolveModelSnapshot(provider, "opencode/big-pickle", {
    homeDir: home,
    env: {},
    contextWindow: "400k",
  })
  assert.equal(snapTask.contextMax, 400000)
  assert.equal(snapTask.contextSource, "user")
  const snapUnknown = await mod.models.resolveModelSnapshot(provider, "custom/mystery", { homeDir: home, env: {} })
  assert.equal(snapUnknown.contextMax, undefined)
  assert.equal(snapUnknown.contextSource, "unknown")
  // Injection payload merges only the model limit; it never contains secrets
  // or rewrites opencode.json.
  const injected = mod.models.buildOpenCodeConfigInjection({ model: "custom/my-model", contextMax: 262144 })
  const payload = JSON.parse(injected.OPENCODE_CONFIG_CONTENT)
  assert.equal(payload.providers.custom.models["my-model"].limit.context, 262144)
  assert.equal(mod.models.buildOpenCodeConfigInjection({ model: "no-slash", contextMax: 1000 }), null)
  assert.equal(mod.models.classifyOpenCodeBilling("opencode/big-pickle").billing, "free")
  assert.equal(mod.models.classifyOpenCodeBilling("opencode/unknown-model").billing, "unknown")
})

test("OpenCode adapter skips context degradation only when injection is verified; .cmd spawn stays direct", async () => {
  const provider = {
    id: "opencode",
    name: "OpenCode",
    executable: "opencode",
    enabled: true,
    model: "",
    color: "#64748b",
    installUrl: "",
    homepageUrl: "",
    updateUrl: "",
    opencodeStandalone: true,
    commands: { version: ["--version"], auth: [], update: [] },
  }
  const base = {
    provider,
    prompt: "hi",
    mode: "read",
    model: "custom/my-model",
    contextWindow: "128k",
    addDirs: [],
    pluginDirs: [],
  }
  const injected = mod.adapters.adapterFor(provider).build({ ...base, opencodeContextInjected: true })
  assert.equal(injected.degradedParams, undefined, "injected standalone context must not be recorded as degraded")
  const notInjected = mod.adapters.adapterFor(provider).build({ ...base, opencodeContextInjected: false })
  assert.ok(notInjected.degradedParams?.some((item) => item.field === "contextWindow"))
  if (process.platform === "win32") {
    // .cmd shim resolution without cmd.exe (0.20 behavior pinned again for 0.21).
    const binDir = path.join(tempRoot, "cmd-bin")
    await mkdir(binDir, { recursive: true })
    await writeFile(path.join(binDir, "tool-cli.js"), "process.stdout.write('ok')\n")
    await writeFile(
      path.join(binDir, "tool.cmd"),
      ["@ECHO off", 'SET "dp0=%~dp0"', 'endLocal & node "%dp0%\\tool-cli.js" %*'].join("\r\n"),
    )
    const spec = await mod.process.buildSpawnSpec(path.join(binDir, "tool.cmd"), ["--version"])
    assert.equal(path.basename(spec.file).toLowerCase(), path.basename(process.execPath).toLowerCase())
    assert.ok(spec.args[0].endsWith("tool-cli.js"))
    assert.equal(spec.shim, true)
  }
})

// ---- snapshot cache / incremental / crash flush / legacy task ---------------

test("snapshot delta merge: applies changed tasks/order and rejects mismatched base revision", () => {
  const previous = {
    revision: 10,
    config: {},
    runs: [],
    tasks: [
      { id: "a", status: "succeeded", events: [{ seq: 1 }] },
      { id: "b", status: "running", events: [{ seq: 1 }] },
    ],
    health: {},
    installJobs: [],
    scheduler: {},
    skillCatalog: [],
    assets: { cats: {} },
  }
  const incoming = {
    ...previous,
    revision: 11,
    tasks: [{ id: "b", status: "succeeded", events: [{ seq: 2 }] }],
    delta: { incremental: true, baseRevision: 10, revision: 11, order: ["a", "b", "c"], changedTaskIds: ["b"], full: false },
  }
  const merged = mod.modelui.applySnapshotDelta(previous, incoming)
  assert.ok(merged)
  assert.deepEqual(merged.tasks.map((t) => [t.id, t.status]), [["a", "succeeded"], ["b", "succeeded"]])
  assert.equal(merged.delta, undefined)
  const bad = mod.modelui.applySnapshotDelta(previous, { ...incoming, delta: { ...incoming.delta, baseRevision: 9 } })
  assert.equal(bad, null)
  const inconsistent = mod.modelui.applySnapshotDelta(previous, {
    ...incoming,
    tasks: [{ id: "zzz", status: "failed", events: [] }],
    delta: { ...incoming.delta, order: ["a"] },
  })
  assert.equal(inconsistent, null)
})

test("Store crash flush writes pending tasks/log buffers synchronously and reads legacy task JSON", async () => {
  const data = path.join(tempRoot, "crash-store")
  const paths = {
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
  const store = new mod.store.Store(paths)
  await store.init()
  // Legacy task JSON: created by 0.20.0 without new optional fields.
  const legacyFile = path.join(paths.tasks, "legacy-task.json")
  await writeFile(legacyFile, JSON.stringify({
    id: "legacy-task",
    runId: "run_legacy",
    providerId: "qoder",
    providerName: "Qoder",
    title: "legacy",
    prompt: "p",
    mode: "read",
    model: "m",
    status: "succeeded",
    createdAt: "2026-12-01T00:00:00.000Z",
    cwd: root,
    resumeMode: "none",
    skillIds: [],
    injectedSkills: [],
    events: [],
    progress: { phase: "done", label: "完成" },
  }))
  await store.refreshFromDisk({ force: true })
  const legacy = store.getTask("legacy-task")
  assert.ok(legacy)
  assert.equal(legacy.watchdogPrompt, undefined)
  assert.equal(legacy.modelSnapshot, undefined)

  store.addTask({
    ...legacy,
    id: "crash-task",
    prompt: "x".repeat(200),
    status: "running",
    events: [],
    dependsOn: [],
    executionMode: "standalone",
    attempt: 1,
  })
  store.appendEvent("crash-task", { type: "message", role: "assistant", text: "unflushed-event" })
  // Timers are debounced (200ms task JSON / 80ms log); crash flush must write now.
  store.flushAllSync()
  const taskJson = JSON.parse(await readFile(path.join(paths.tasks, "crash-task.json"), "utf8"))
  assert.equal(taskJson.id, "crash-task")
  const logText = await readFile(path.join(paths.logs, "crash-task.jsonl"), "utf8")
  assert.match(logText, /unflushed-event/)
  await store.releaseWriterLock()
})

// ---- slash palette pure logic ------------------------------------------------

test("slash palette: path-like tokens are not intercepted, fuzzy filter groups console/cli/skill", () => {
  const slash = mod.slash
  assert.equal(slash.detectSlashToken("/usr/bin", 8), null)
  assert.equal(slash.detectSlashToken("/usr/", 5), null)
  assert.equal(slash.detectSlashToken("//double", 8), null)
  assert.deepEqual(slash.detectSlashToken("/", 1), { start: 0, query: "" })
  assert.deepEqual(slash.detectSlashToken("hi /mod", 7), { start: 3, query: "mod" })
  assert.equal(slash.detectSlashToken("/usr", 4)?.query, "usr")
  const noMatch = slash.filterSlashItems("zzzzzz")
  assert.equal(noMatch.length, 0, "no matches means raw text is sent untouched")
  const skills = slash.slashSkillItems([{ id: "review-code", name: "review-code", description: "review" }])
  const all = slash.filterSlashItems("re", skills)
  assert.ok(all.length > 0)
  const groups = [...new Set(all.map((item) => item.group))]
  const order = { console: 0, cli: 1, skill: 2 }
  for (let i = 1; i < groups.length; i += 1) {
    assert.ok(order[groups[i - 1]] <= order[groups[i]], `groups must be ordered: ${groups.join(",")}`)
  }
  assert.ok(all.some((item) => item.group === "skill" && item.skillId === "review-code"))
  assert.ok(slash.filterSlashItems("model").some((item) => item.id === "model" && item.group === "console"))
  assert.ok(slash.filterSlashItems("compact").some((item) => item.id === "compact" && item.group === "cli"))
})

// ---- MCP integration: notify-only prompt + decision + signal log + cache ----

function createClient(dataDir, extraEnv = {}) {
  const child = spawn(process.execPath, [path.join(root, "dist/server.mjs")], {
    env: { ...process.env, CLI_TEAM_DATA_DIR: dataDir, ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  })
  let buffer = ""
  let stderr = ""
  let nextId = 1
  const pending = new Map()
  child.stderr.on("data", (chunk) => { stderr += chunk.toString() })
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString()
    let index
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      let message
      try { message = JSON.parse(line) } catch { continue }
      const waiter = pending.get(message.id)
      if (!waiter) continue
      pending.delete(message.id)
      clearTimeout(waiter.timer)
      if (message.error) waiter.reject(new Error(message.error.message))
      else waiter.resolve(message.result)
    }
  })
  return {
    child,
    get stderr() { return stderr },
    request: (method, params = {}, timeout = 20000) => {
      const id = nextId++
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timeout: ${stderr.slice(-600)}`)) }, timeout)
        pending.set(id, { resolve, reject, timer })
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
      })
    },
  }
}

async function closeClient(client) {
  await new Promise((resolve) => {
    if (client.child.exitCode !== null || client.child.signalCode !== null) return resolve()
    const timer = setTimeout(() => { client.child.kill(); resolve() }, 2500)
    client.child.once("close", () => { clearTimeout(timer); resolve() })
    client.child.stdin.end()
  })
}

async function initClient(client) {
  await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "release-0210", version: "0.21.0" },
  })
  client.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)
}

function customProvider(name, script) {
  return {
    name,
    executable: process.execPath,
    enabled: true,
    model: "",
    color: "#123456",
    custom: { name, executable: process.execPath, args: [script], promptMode: "arg", outputFormat: "ndjson", color: "#123456" },
  }
}

async function disableCoreAndSet(client, extra) {
  const core = ["claude", "codex", "codebuddy", "qwen", "doubao", "kimi", "stepcode", "opencode", "antigravity", "qoder"]
  const disabled = Object.fromEntries(core.map((id) => [id, { enabled: false }]))
  const res = await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { ...disabled, ...extra } } },
    _meta: { sessionNonce: await uiNonce(client) },
  })
  assert.equal(res.isError, undefined, JSON.stringify(res))
}

async function uiNonce(client) {
  const resource = await client.request("resources/read", { uri: "ui://cli-team-console/dashboard.html" })
  const html = resource?.contents?.[0]?.text ?? ""
  const match = /name="cli-team-nonce" content="([a-f0-9]+)"/i.exec(html)
  assert.ok(match, "UI resource must carry the runtime nonce")
  return match[1]
}

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }

test("watchdog MCP flow: silent interval prompts (no auto-kill), signal log recorded, decisions continue/terminate", { timeout: 60000 }, async (t) => {
  const data = await mkdtemp(path.join(tempRoot, "wd-flow-"))
  const scripts = path.join(tempRoot, "wd-scripts")
  await mkdir(scripts, { recursive: true })
  const stall = path.join(scripts, "silent-worker.cjs")
  await writeFile(stall, "process.stdout.write('first-line\\n')\nsetInterval(() => {}, 1000)\n")
  const client = createClient(data, {
    CLI_TEAM_TASK_WATCHDOG: "1",
    CLI_TEAM_WATCHDOG_IDLE_MS: "350",
  })
  t.after(async () => { await closeClient(client) })
  await initClient(client)
  await disableCoreAndSet(client, { staller: customProvider("Staller", stall) })
  const delegated = await client.request("tools/call", {
    name: "team_delegate",
    arguments: { title: "silent worker", tasks: [{ providerId: "staller", title: "silent", prompt: "hello", mode: "read" }] },
    _meta: { "com.qoder/request-context-v1": { cwd: data, additionalDirectories: [] } },
  })
  assert.equal(delegated.isError, undefined, JSON.stringify(delegated))
  const taskId = delegated.structuredContent.tasks[0].id
  // Wait for the notify-only prompt; the task must still be running (not killed).
  let snapshot
  const deadline = Date.now() + 12000
  while (Date.now() < deadline) {
    const res = await client.request("tools/call", { name: "team_snapshot", arguments: {} })
    snapshot = res.structuredContent
    const task = snapshot.tasks.find((item) => item.id === taskId)
    if (task?.watchdogPrompt) break
    await delay(120)
  }
  let task = snapshot.tasks.find((item) => item.id === taskId)
  assert.ok(task?.watchdogPrompt, `watchdog prompt expected: ${JSON.stringify(task?.events?.slice(-2))}`)
  assert.equal(task.status, "running")
  assert.equal(task.watchdogTerminated, undefined)
  assert.equal(typeof task.watchdogPrompt.snapshot.childPid, "number")
  assert.ok(task.events.some((event) => event.data?.kind === "watchdog_notice"))
  // Signal snapshot log is persisted with multi-signal fields.
  const signalLog = await readFile(path.join(data, "logs", "watchdog-signals.jsonl"), "utf8")
  const records = signalLog.trim().split("\n").map((line) => JSON.parse(line))
  assert.ok(records.some((r) => r.taskId === taskId && r.kind === "watchdog_signal" && r.signals))
  const signalRecord = records.find((r) => r.taskId === taskId)
  for (const key of ["lastOutputAt", "childPid", "cpuMs", "signals"]) assert.ok(key in signalRecord, `signal snapshot missing ${key}`)
  // Continue waiting via appOnly tool using the runtime nonce.
  const nonce = await uiNonce(client)
  const continued = await client.request("tools/call", {
    name: "team_watchdog_decision",
    arguments: { taskId, action: "continue" },
    _meta: { sessionNonce: nonce },
  })
  assert.equal(continued.isError, undefined, JSON.stringify(continued))
  await delay(150)
  let detail = (await client.request("tools/call", { name: "team_task_detail", arguments: { taskId } })).structuredContent.task
  assert.equal(detail.watchdogPrompt, undefined, "continue clears the pending prompt")
  assert.ok(detail.events.some((event) => event.data?.kind === "watchdog_decision" && event.data.action === "continue"))
  // Wait for a fresh prompt then terminate.
  let promptAgain = false
  const deadline2 = Date.now() + 8000
  while (Date.now() < deadline2) {
    detail = (await client.request("tools/call", { name: "team_task_detail", arguments: { taskId } })).structuredContent.task
    if (detail.watchdogPrompt) { promptAgain = true; break }
    await delay(120)
  }
  assert.ok(promptAgain, "a new silent window prompts again")
  const pid = detail.watchdogPrompt.snapshot.childPid
  const terminated = await client.request("tools/call", {
    name: "team_watchdog_decision",
    arguments: { taskId, action: "terminate" },
    _meta: { sessionNonce: nonce },
  })
  assert.equal(terminated.isError, undefined, JSON.stringify(terminated))
  const waited = await client.request("tools/call", { name: "team_wait", arguments: { taskIds: [taskId], timeoutMs: 20000 } }, 25000)
  const finalTask = waited.structuredContent.tasks[0]
  assert.equal(finalTask.status, "failed")
  detail = (await client.request("tools/call", { name: "team_task_detail", arguments: { taskId } })).structuredContent.task
  assert.equal(detail.watchdogTerminated, true)
  assert.match(detail.error, /保留完整日志与现场|保留现场/)
  assert.ok(detail.events.some((event) => event.data?.kind === "watchdog_timeout" && event.data.reason === "user"))
  assert.ok(detail.events.some((event) => event.text.includes("first-line")))
  await delay(250)
  let alive = true
  try { process.kill(pid, 0) } catch { alive = false }
  assert.equal(alive, false, "terminated task process must not remain as an orphan")
  // SSE-like revision listener hook: store.onRevision contract is covered by store unit test below.
})

test("snapshot disk cache fast path + incremental delta over MCP", { timeout: 60000 }, async (t) => {
  const data = await mkdtemp(path.join(tempRoot, "snap-flow-"))
  const scripts = path.join(tempRoot, "snap-scripts")
  await mkdir(scripts, { recursive: true })
  const ok = path.join(scripts, "ok.cjs")
  await writeFile(ok, "process.stdout.write('snap-ok\\n')\n")
  const client1 = createClient(data)
  t.after(async () => { await closeClient(client1) })
  await initClient(client1)
  await disableCoreAndSet(client1, { okcli: customProvider("Ok", ok) })
  const d1 = await client1.request("tools/call", {
    name: "team_delegate",
    arguments: { title: "one", tasks: [{ providerId: "okcli", title: "one", prompt: "hi", mode: "read" }] },
    _meta: { "com.qoder/request-context-v1": { cwd: data, additionalDirectories: [] } },
  })
  assert.equal(d1.isError, undefined, JSON.stringify(d1))
  const task1 = d1.structuredContent.tasks[0].id
  await client1.request("tools/call", { name: "team_wait", arguments: { taskIds: [task1], timeoutMs: 15000 } }, 20000)
  const warmSnap = (await client1.request("tools/call", { name: "team_snapshot", arguments: {} })).structuredContent
  assert.equal(warmSnap.cached, undefined)
  await delay(500)
  // Graceful shutdown flushes the debounced snapshot cache.
  await closeClient(client1)
  const cacheText = await readFile(path.join(data, "snapshot-cache.json"), "utf8")
  assert.match(cacheText, /"version": 1/)
  // New process: first snapshot is answered from disk cache immediately.
  const client2 = createClient(data)
  t.after(async () => { await closeClient(client2) })
  await initClient(client2)
  const cachedSnap = (await client2.request("tools/call", { name: "team_snapshot", arguments: {} })).structuredContent
  assert.equal(cachedSnap.cached, true)
  assert.ok(cachedSnap.tasks.some((task) => task.id === task1))
  // Wait for core/store readiness, then verify unchanged short-circuit.
  let realRevision = cachedSnap.revision
  let snap
  for (let i = 0; i < 40; i += 1) {
    const res = await client2.request("tools/call", { name: "team_snapshot", arguments: { sinceRevision: realRevision } })
    snap = res.structuredContent
    if (snap.unchanged !== true) { realRevision = snap.revision; break }
    await delay(120)
  }
  assert.ok(typeof realRevision === "number")
  // Delegate a new task; incremental poll returns only the changed task delta.
  const d2 = await client2.request("tools/call", {
    name: "team_delegate",
    arguments: { title: "two", tasks: [{ providerId: "okcli", title: "two", prompt: "hi", mode: "read" }] },
    _meta: { "com.qoder/request-context-v1": { cwd: data, additionalDirectories: [] } },
  })
  assert.equal(d2.isError, undefined, JSON.stringify(d2))
  const task2 = d2.structuredContent.tasks[0].id
  const deltaRes = await client2.request("tools/call", {
    name: "team_snapshot",
    arguments: { sinceRevision: realRevision, incremental: true },
  })
  const deltaSnap = deltaRes.structuredContent
  assert.ok(deltaSnap.delta?.incremental, JSON.stringify(deltaSnap).slice(0, 400))
  assert.ok(deltaSnap.delta.order.includes(task1))
  assert.ok(deltaSnap.delta.order.includes(task2))
  assert.ok(deltaSnap.tasks.some((task) => task.id === task2))
  assert.equal(deltaSnap.tasks.some((task) => task.id === task1 && deltaSnap.delta.changedTaskIds.includes(task2) === false), false)
  await client2.request("tools/call", { name: "team_wait", arguments: { taskIds: [task2], timeoutMs: 15000 } }, 20000)
})

test("Store.onRevision notifies subscribers (event-driven refresh source)", async () => {
  const data = path.join(tempRoot, "revision-store")
  const paths = {
    root, data,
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
  const store = new mod.store.Store(paths)
  await store.init()
  const seen = []
  const off = store.onRevision((revision) => seen.push(revision))
  store.addTask({
    id: "rev-task",
    runId: "run_rev",
    providerId: "qoder",
    providerName: "Qoder",
    title: "rev",
    prompt: "p",
    mode: "read",
    model: "",
    status: "queued",
    createdAt: new Date().toISOString(),
    cwd: root,
    resumeMode: "none",
    skillIds: [],
    injectedSkills: [],
    events: [],
    progress: { phase: "queued", label: "" },
    dependsOn: [],
    executionMode: "standalone",
    attempt: 1,
  })
  store.appendEvent("rev-task", { type: "message", role: "assistant", text: "hello" })
  off()
  store.appendEvent("rev-task", { type: "message", role: "assistant", text: "after-off" })
  assert.equal(seen.length, 2, "addTask + appendEvent notify once each while subscribed")
  assert.ok(store.taskRevision("rev-task") >= seen[1])
  await store.releaseWriterLock()
})


test("snapshot disk cache stays permanently enabled in v0.25.0 even with legacy env=0", { timeout: 60000 }, async (t) => {
  const data = await mkdtemp(path.join(tempRoot, "rollback-"))
  const scripts = path.join(tempRoot, "rollback-scripts")
  await mkdir(scripts, { recursive: true })
  const ok = path.join(scripts, "ok.cjs")
  await writeFile(ok, "process.stdout.write('rb-ok\n')\n")
  const c1 = createClient(data)
  t.after(async () => { await closeClient(c1) })
  await initClient(c1)
  await disableCoreAndSet(c1, { okcli: customProvider("Ok", ok) })
  const d1 = await c1.request("tools/call", {
    name: "team_delegate",
    arguments: { title: "rb1", tasks: [{ providerId: "okcli", title: "rb1", prompt: "hi", mode: "read" }] },
    _meta: { "com.qoder/request-context-v1": { cwd: data, additionalDirectories: [] } },
  })
  const task1 = d1.structuredContent.tasks[0].id
  await c1.request("tools/call", { name: "team_wait", arguments: { taskIds: [task1], timeoutMs: 15000 } }, 20000)
  await c1.request("tools/call", { name: "team_snapshot", arguments: {} })
  await delay(450)
  await closeClient(c1)
  assert.match(await readFile(path.join(data, "snapshot-cache.json"), "utf8"), /"version": 1/)
  const c2 = createClient(data, { CLI_TEAM_SNAPSHOT_DISK_CACHE: "0", CLI_TEAM_INCREMENTAL_SNAPSHOT: "0" })
  t.after(async () => { await closeClient(c2) })
  await initClient(c2)
  const first = (await c2.request("tools/call", { name: "team_snapshot", arguments: {} })).structuredContent
  assert.equal(first.cached, true, "snapshotDiskCache is permanently on in v0.25.0")
  assert.ok(first.tasks.some((task) => task.id === task1))
  const baseRevision = first.revision
  const d2 = await c2.request("tools/call", {
    name: "team_delegate",
    arguments: { title: "rb2", tasks: [{ providerId: "okcli", title: "rb2", prompt: "hi", mode: "read" }] },
    _meta: { "com.qoder/request-context-v1": { cwd: data, additionalDirectories: [] } },
  })
  const task2 = d2.structuredContent.tasks[0].id
  const second = (await c2.request("tools/call", {
    name: "team_snapshot",
    arguments: { sinceRevision: baseRevision, incremental: true },
  })).structuredContent
  assert.equal(second.delta, undefined, "incremental switch off must return a full snapshot")
  assert.ok(second.tasks.some((task) => task.id === task1))
  assert.ok(second.tasks.some((task) => task.id === task2))
  await c2.request("tools/call", { name: "team_wait", arguments: { taskIds: [task2], timeoutMs: 15000 } }, 20000)
})
