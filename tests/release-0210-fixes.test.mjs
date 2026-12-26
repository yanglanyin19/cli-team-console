/**
 * 0.21.0 hidden-defect fixes regression suite.
 *
 * Covers: snapshot epoch / unchanged collision, cross-session batch digest,
 * watchdog prompt residue, multi-signal re-arm busy loop, ACP active-turn idle,
 * OpenCode env merge + WSL env propagation, slash palette safety, and
 * confirm-dialog default focus.
 */
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
let tmpRoot
const mod = {}

function serverPathsFor(dataDir) {
  return {
    root,
    data: dataDir,
    config: path.join(dataDir, "config.json"),
    runs: path.join(dataDir, "runs.json"),
    health: path.join(dataDir, "health.json"),
    modelsCache: path.join(dataDir, "models-cache.json"),
    tasks: path.join(dataDir, "tasks"),
    logs: path.join(dataDir, "logs"),
    worktrees: path.join(dataDir, "worktrees"),
    bundles: path.join(dataDir, "bundles"),
    assets: path.join(dataDir, "assets"),
    avatars: path.join(dataDir, "avatars"),
    tmp: path.join(dataDir, "tmp"),
  }
}

async function bundleModules(entries, outDir) {
  await mkdir(outDir, { recursive: true })
  const result = await build({
    entryPoints: entries.map(([name, file]) => ({ in: path.join(root, file), out: name })),
    outdir: outDir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    splitting: true,
    platform: "node",
    format: "esm",
    target: "node22",
    loader: { ".svg": "dataurl", ".png": "dataurl", ".webp": "dataurl" },
    logLevel: "silent",
    write: false,
  })
  for (const file of result.outputFiles) await writeFile(file.path, file.contents)
}

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), "release-0210-fixes-"))
  const outDir = path.join(tmpRoot, "modules")
  await bundleModules(
    [
      ["watchdog", "src/server/watchdog.ts"],
      ["store", "src/server/store.ts"],
      ["models", "src/server/models.ts"],
      ["wsl", "src/server/wsl.ts"],
      ["slash", "src/ui/slash.ts"],
      ["approval-policy", "src/server/approval-policy.ts"],
      ["config", "src/server/config.ts"],
      ["task-watchdog-control", "src/server/task-watchdog-control.ts"],
      ["task-recovery", "src/server/task-recovery.ts"],
      ["tools", "src/server/tools.ts"],
      ["tasks", "src/server/tasks.ts"],
      ["health", "src/server/health.ts"],
      ["vendor-catalog", "src/server/vendor-catalog.ts"],
    ],
    outDir,
  )
  for (const name of [
    "watchdog",
    "store",
    "models",
    "wsl",
    "slash",
    "approval-policy",
    "config",
    "task-watchdog-control",
    "task-recovery",
    "tools",
    "tasks",
    "health",
    "vendor-catalog",
  ]) {
    mod[name.replace(/-/g, "")] = await import(pathToFileURL(path.join(outDir, `${name}.mjs`)).href)
  }
})

after(async () => {
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }).catch(() => undefined)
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
    pending: () => timers.size,
  }
}

function makeTask(overrides = {}) {
  const at = "2026-01-01T00:00:00.000Z"
  return {
    id: overrides.id ?? "task-1",
    runId: "run-1",
    providerId: "qoder",
    providerName: "Qoder",
    title: "task",
    prompt: "prompt",
    mode: "read",
    model: "",
    status: "succeeded",
    createdAt: at,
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

// ---- 1) revision epoch + loadTasks bump ------------------------------------

test("store epoch is pid:startTime and loadTasks bumps revision so first delta sees all tasks", async () => {
  const dataDir = path.join(tmpRoot, "epoch-store")
  const paths = serverPathsFor(dataDir)
  await mkdir(paths.tasks, { recursive: true })
  await writeFile(path.join(paths.tasks, "task-1.json"), JSON.stringify(makeTask({ id: "task-1" })))
  await writeFile(path.join(paths.tasks, "task-2.json"), JSON.stringify(makeTask({ id: "task-2" })))
  const store = new mod.store.Store(paths)
  await store.init()
  assert.match(store.epoch, /^\d+:.+$/, "epoch must be pid:startTime")
  assert.ok(store.revision > 1, "revision must be bumped after loadTasks")
  // Every loaded task is visible to a sinceRevision=0 incremental request.
  for (const task of store.listTasks()) {
    assert.ok(store.taskRevision(task.id) > 0, `${task.id} must carry a revision`)
  }
  await store.flushAll()
})

test("stale watchdogPrompt on terminal task is dropped on load; pending kept", async () => {
  const dataDir = path.join(tmpRoot, "watchdog-prompt-store")
  const paths = serverPathsFor(dataDir)
  await mkdir(paths.tasks, { recursive: true })
  const prompt = {
    id: "wd-1",
    requestedAt: "2026-01-01T00:00:00.000Z",
    idleMs: 120000,
    idleTimeoutMs: 120000,
    autoKillAfterMs: 0,
    mode: "notify",
    snapshot: { capturedAt: "2026-01-01T00:00:00.000Z", childPid: 1, childPids: [1], alive: true, cpuMs: 0, outputBytes: 0, lastOutputAt: "2026-01-01T00:00:00.000Z", idleMs: 120000 },
  }
  await writeFile(path.join(paths.tasks, "cancelled.json"), JSON.stringify(makeTask({ id: "cancelled", status: "cancelled", watchdogPrompt: prompt })))
  await writeFile(path.join(paths.tasks, "running.json"), JSON.stringify(makeTask({ id: "running", status: "running", watchdogPrompt: prompt })))
  const store = new mod.store.Store(paths)
  await store.init()
  assert.equal(store.getTask("cancelled")?.watchdogPrompt, undefined, "terminal task must not keep a stale prompt")
  assert.ok(store.getTask("running")?.watchdogPrompt, "running task keeps its prompt")
  await store.flushAll()
})

// ---- 2) multi-task batch digest --------------------------------------------

test("approval batch digest is computed over all pending tasks, not a subset", () => {
  const seed = [
    { taskId: "b", approvalId: "a2", command: "git push", question: "push?" },
    { taskId: "a", approvalId: "a1", command: "npm test", question: "test?" },
  ]
  const digest = mod.approvalpolicy.computeApprovalBatchDigest(seed)
  // Order independent (sorted by taskId/approvalId).
  assert.equal(mod.approvalpolicy.computeApprovalBatchDigest([...seed].reverse()), digest)
  // A subset yields a different digest, so the server must accept the full one.
  const subset = mod.approvalpolicy.computeApprovalBatchDigest([seed[1]])
  assert.notEqual(subset, digest)
})

// ---- 3) watchdog prompt residue + busy loop + ACP active idle --------------

test("watchdog touch after notice fires onActivity to clear the prompt", async () => {
  const clock = manualClock()
  let activities = 0
  let notices = 0
  const wd = mod.watchdog.createProcessWatchdog(
    { pid: 999999, once() {}, on() {} },
    {
      clock,
      platform: "linux",
      idleTimeoutMs: 1000,
      autoKillAfterMs: 0,
      mode: "notify",
      kill: async () => undefined,
      listChildren: async () => [],
      isPaused: () => false,
      onNotice: () => { notices += 1 },
      onSignal: () => {},
      onActivity: () => { activities += 1 },
    },
  )
  const closed = new Promise(() => {})
  void wd.wait(closed)
  clock.advance(1500)
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(notices, 1, "notice fired once")
  wd.touch(10)
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(activities, 1, "activity after a notice clears the prompt")
  wd.stop()
})

test("watchdog enforce+shadow defers without a 1ms busy re-arm loop", async (t) => {
  process.env.CLI_TEAM_WATCHDOG_MULTI_SIGNAL_ENFORCE = "1"
  t.after(() => { delete process.env.CLI_TEAM_WATCHDOG_MULTI_SIGNAL_ENFORCE })
  const clock = manualClock()
  let defers = 0
  let cpu = 100
  const wd = mod.watchdog.createProcessWatchdog(
    { pid: 999999, once() {}, on() {} },
    {
      clock,
      platform: "linux",
      idleTimeoutMs: 1000,
      autoKillAfterMs: 2000,
      mode: "auto",
      kill: async () => undefined,
      listChildren: async () => [],
      isPaused: () => false,
      shadowMultiSignal: true,
      multiSignalMode: "enforce",
      cpuUsageMs: () => (cpu += 15),
      onSignal: (_s, meta) => { if (meta.decision === "defer") defers += 1 },
      onNotice: () => {},
    },
  )
  void wd.wait(new Promise(() => {}))
  // First idle tick: shadow says active -> defer and re-arm at the full idle window.
  clock.advance(1500)
  await new Promise((r) => setTimeout(r, 10))
  const afterFirst = clock.pending()
  assert.equal(defers, 1, "enforce+shadowActive must defer once at first idle tick")
  clock.advance(1)
  // A 1ms re-arm loop would fire hundreds of defers; we must not.
  for (let i = 0; i < 20; i += 1) clock.advance(1)
  await new Promise((r) => setTimeout(r, 10))
  assert.ok(defers <= 2, `defer must not loop at 1ms (got ${defers})`)
  assert.equal(afterFirst, 1, "exactly one timer re-armed after the defer")
  wd.stop()
})

// ---- 4) OpenCode env merge + WSL propagation -------------------------------

test("OPENCODE_CONFIG_CONTENT merges into existing user env instead of overwriting", () => {
  const existing = JSON.stringify({ providers: { anthropic: { models: { "claude-x": { limit: { context: 100000 } } } } }, custom: "keep" })
  const merged = mod.models.buildOpenCodeConfigInjection({ model: "opencode/zen-free", contextMax: 200000, existing })
  assert.ok(merged, "injection produced")
  const payload = JSON.parse(merged.OPENCODE_CONFIG_CONTENT)
  assert.equal(payload.custom, "keep", "unrelated user keys preserved")
  assert.equal(payload.providers.anthropic.models["claude-x"].limit.context, 100000, "other provider preserved")
  assert.equal(payload.providers.opencode.models["zen-free"].limit.context, 200000, "our limit applied")
})

test("OPENCODE_CONFIG_CONTENT refuses to clobber an unparseable user value", () => {
  const merged = mod.models.buildOpenCodeConfigInjection({ model: "opencode/zen-free", contextMax: 200000, existing: "not-json" })
  assert.equal(merged, null)
})

test("buildOpenCodeContextEnv only injects for standalone user-override snapshots", () => {
  const snap = { model: "opencode/zen-free", contextMax: 200000, contextSource: "user" }
  assert.deepEqual(
    Object.keys(mod.models.buildOpenCodeContextEnv({ providerId: "opencode", standalone: false, enabled: true, modelSnapshot: snap })),
    [],
    "non-standalone never injects",
  )
  assert.deepEqual(
    Object.keys(mod.models.buildOpenCodeContextEnv({ providerId: "opencode", standalone: true, enabled: false, modelSnapshot: snap })),
    [],
    "switch off never injects",
  )
  assert.ok(
    Object.keys(mod.models.buildOpenCodeContextEnv({ providerId: "opencode", standalone: true, enabled: true, modelSnapshot: snap })).includes("OPENCODE_CONFIG_CONTENT"),
    "standalone + enabled + user override injects",
  )
})

test("WSL inner env carries OPENCODE_CONFIG_CONTENT into the distro", () => {
  const inner = mod.wsl.buildWslInnerEnvArgs("/usr/bin:/bin", { OPENCODE_CONFIG_CONTENT: "{\"a\":1}", HOME: "/root" })
  assert.ok(inner.includes("OPENCODE_CONFIG_CONTENT={\"a\":1}"), "injection env must reach the inner process")
})

// ---- 5) slash palette safety -----------------------------------------------

test("slash detection never intercepts path-like tokens or double slashes", () => {
  assert.equal(mod.slash.detectSlashToken("/usr/bin", 8), null)
  assert.equal(mod.slash.detectSlashToken("ls /", 4)?.query, "", "trailing slash is still a command token but not a path")
  assert.equal(mod.slash.detectSlashToken("//double", 8), null)
  assert.equal(mod.slash.detectSlashToken("a/b /model", 10)?.query, "model")
})

test("slash palette filters keep console/cli/skill group order stable", () => {
  const items = mod.slash.filterSlashItems("")
  const order = { console: 0, cli: 1, skill: 2 }
  for (let i = 1; i < items.length; i += 1) {
    assert.ok(order[items[i - 1].group] <= order[items[i].group])
  }
})

// ---- 6) 0.21.0 review & audit regression fixes ------------------------------

test("watchdog without child cpu sampler never triggers host-CPU false shadowActive and advances baseline on touch", async () => {
  const clock = manualClock()
  const signals = []
  const wd = mod.watchdog.createProcessWatchdog(
    { pid: 999998, once() {}, on() {} },
    {
      clock,
      platform: "linux",
      idleTimeoutMs: 1000,
      autoKillAfterMs: 0,
      mode: "notify",
      kill: async () => undefined,
      listChildren: async () => [],
      isPaused: () => false,
      shadowMultiSignal: true,
      onSignal: (snapshot) => signals.push(snapshot),
      onNotice: () => {},
    },
  )
  void wd.wait(new Promise(() => {}))
  // Simulate early startup output, then silence for 1200ms.
  wd.touch(128)
  clock.advance(1200)
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(signals.length, 1)
  assert.equal(signals[0].signals.outputChanged, false, "startup output before silence must not mark outputChanged=true")
  assert.equal(signals[0].signals.cpuMsDelta, 0, "host process.cpuUsage must not be counted as child cpuMsDelta")
  assert.equal(signals[0].signals.shadowActive, false, "truly silent worker must not be falsely flagged active")
  wd.stop()
})

test("decideTaskWatchdog rejects decision when no watchdogPrompt or noticePending exists", async () => {
  const dir = await mkdtemp(path.join(tmpRoot, "wd-ctrl-"))
  const store = new mod.store.Store(serverPathsFor(dir))
  await store.init()
  store.addTask(makeTask({ id: "t_no_prompt", status: "running", watchdogPrompt: undefined }))
  await assert.rejects(
    () => mod.taskwatchdogcontrol.decideTaskWatchdog(store, "t_no_prompt", { watchdog: { noticePending: () => false } }, "terminate"),
    /没有待决的看门狗提示/,
  )
  await store.releaseWriterLock()
})

test("watchdog kill failure clears watchdogTerminated and reports cleanupError clearly", async () => {
  const clock = manualClock()
  let close
  const closed = new Promise((resolve) => { close = resolve })
  const wd = mod.watchdog.createProcessWatchdog(
    { pid: 777777, once() {}, on() {} },
    {
      clock,
      platform: "win32",
      idleTimeoutMs: 100,
      autoKillAfterMs: 0,
      mode: "auto",
      kill: async () => "taskkill exit 128",
      onNotice: () => {},
    },
  )
  const waiting = wd.wait(closed)
  clock.advance(120)
  await new Promise((r) => setTimeout(r, 20))
  clock.advance(2500)
  const outcome = await waiting
  assert.equal(outcome.timedOut, true)
  assert.equal(outcome.cleanupError, "taskkill exit 128")
  assert.equal(outcome.watchdogTerminated, false)
  const msg = mod.watchdog.formatProcessFailure("qoder", outcome)
  assert.match(msg, /失败|残留/)
  assert.match(msg, /taskkill exit 128/)
  close({ code: null, signal: "SIGKILL" })
})

test("config rejects autoKillAfterMs <= idleTimeoutMs and normalizes invalid legacy values", () => {
  const cur = mod.config.defaultConfig()
  assert.throws(
    () => mod.config.applyConfigPatch(cur, { watchdog: { idleTimeoutMs: 60_000, autoKillAfterMs: 30_000 } }),
    /严格大于/,
  )
  const valid = mod.config.applyConfigPatch(cur, { watchdog: { idleTimeoutMs: 60_000, autoKillAfterMs: 120_000 } })
  assert.equal(valid.watchdog?.autoKillAfterMs, 120_000)
  const sanitized = mod.config.normalizeWatchdogConfig({ mode: "notify", idleTimeoutMs: 60_000, autoKillAfterMs: 60_000 })
  assert.equal(sanitized.autoKillAfterMs, 0)
})

test("OPENCODE_CONFIG_CONTENT refuses nested non-object overwrite", () => {
  const existing = JSON.stringify({ providers: { opencode: "not-an-object" } })
  assert.equal(mod.models.buildOpenCodeConfigInjection({ model: "opencode/zen-free", contextMax: 200000, existing }), null)
  const arrLimit = JSON.stringify({ providers: { opencode: { models: { "zen-free": { limit: [123] } } } } })
  assert.equal(mod.models.buildOpenCodeConfigInjection({ model: "opencode/zen-free", contextMax: 200000, existing: arrLimit }), null)
})

test("vendor catalog includes current Antigravity models including gemini-4-hydrogen-high", () => {
  assert.ok(mod.vendorcatalog.VENDOR_MODEL_CATALOG.antigravity.some((m) => m.id === "gemini-4-hydrogen-high"))
})

test("incremental snapshot keeps all waiting_approval tasks synchronized with latest batchDigest", async () => {
  const dir = await mkdtemp(path.join(tmpRoot, "inc-digest-"))
  const paths = serverPathsFor(dir)
  const store = new mod.store.Store(paths)
  await store.init()
  const approvalA = { id: "app_a", requestedAt: "2026-01-01T00:00:00.000Z", question: "run A?", command: "npm test", status: "pending", riskLevel: "low_risk" }
  const approvalB = { id: "app_b", requestedAt: "2026-01-01T00:00:01.000Z", question: "run B?", command: "git status", status: "pending", riskLevel: "low_risk" }
  store.addTask(makeTask({ id: "task_a", sessionId: "s1", status: "waiting_approval", approval: approvalA, pendingApprovals: [approvalA] }))
  const revAfterA = store.revision
  store.addTask(makeTask({ id: "task_b", sessionId: "s1", status: "waiting_approval", approval: approvalB, pendingApprovals: [approvalB] }))
  const health = new mod.health.HealthService(store)
  const tasks = new mod.tasks.TaskManager(store, health)
  const snapRes = await mod.tools.callTool(
    "team_snapshot",
    { incremental: true, sinceRevision: revAfterA },
    { sessionId: "s1" },
    { store, tasks, health },
  )
  const deltaTasks = snapRes.structuredContent.tasks
  const taskA = deltaTasks.find((t) => t.id === "task_a")
  const taskB = deltaTasks.find((t) => t.id === "task_b")
  assert.ok(taskA && taskB, "both waiting_approval tasks must be refreshed in incremental snapshot")
  assert.equal(taskA.approval.batchDigest, taskB.approval.batchDigest)
  await store.releaseWriterLock()
})

test("TaskManager.send clearing model to empty string recomputes modelSnapshot using provider default and honors modelContextOverrides", async (t) => {
  const dir = await mkdtemp(path.join(tmpRoot, "send-snap-"))
  const noopScript = path.join(dir, "send-snap-noop.mjs")
  await writeFile(noopScript, "process.stdout.write('send-snap-ok\\n')\n")
  const store = new mod.store.Store(serverPathsFor(dir))
  await store.init()
  t.after(async () => { await store.releaseWriterLock().catch(() => undefined) })
  await store.setConfig({
    ...store.config,
    providers: {
      ...store.config.providers,
      opencode: {
        ...store.config.providers.opencode,
        enabled: true,
        model: "opencode/big-pickle",
        contextWindow: "64000",
        modelContextOverrides: { "opencode/big-pickle": "200000" },
        // 使用无副作用的本地 fixture，避免在测试机上真实拉起 opencode run。
        custom: {
          name: "OpenCode",
          executable: process.execPath,
          args: [noopScript],
          promptMode: "arg",
          outputFormat: "text",
          color: "#123456",
        },
      },
    },
  })
  store.addTask(makeTask({ id: "t_oc", providerId: "opencode", providerName: "OpenCode", status: "succeeded", model: "opencode/zen-free", cwd: root }))
  const health = new mod.health.HealthService(store)
  const tasks = new mod.tasks.TaskManager(store, health)
  t.after(async () => { await tasks.shutdown().catch(() => undefined) })
  const updated = await tasks.send("t_oc", "continue", { cwd: root, additionalDirectories: [] }, { model: "" })
  assert.equal(updated.model, "")
  assert.equal(updated.modelSnapshot?.model, "opencode/big-pickle")
  assert.equal(updated.modelSnapshot?.contextMax, 200000, "modelContextOverrides must not be overridden by provider.contextWindow")
  assert.equal(updated.modelSnapshot?.contextSource, "user")
})

test("TaskRecovery.takeover rejects cross-environment Windows/WSL task handoff", async () => {
  const dir = await mkdtemp(path.join(tmpRoot, "takeover-wsl-"))
  const store = new mod.store.Store(serverPathsFor(dir))
  await store.init()
  await store.setConfig({
    ...store.config,
    providers: {
      ...store.config.providers,
      qoder: { ...store.config.providers.qoder, enabled: true },
      "wsl-doubao": { ...store.config.providers["wsl-doubao"], enabled: true, env: { host: "wsl", distro: "Ubuntu" } },
    },
  })
  store.addTask(makeTask({ id: "t_win", providerId: "qoder", providerName: "Qoder CLI", status: "failed", cwd: process.platform === "win32" ? root : "C:\\repo\\win" }))
  store.addTask(makeTask({ id: "t_wsl", providerId: "wsl-doubao", providerName: "豆包 WSL", status: "failed", cwd: "/home/user/proj" }))
  const recovery = new mod.taskrecovery.TaskRecovery(store, () => {})
  await assert.rejects(() => recovery.takeover("t_win", "wsl-doubao"), /WSL CLI 不支持接管 Windows/)
  // 0.22.1 收窄：仅 win32 下禁止非 WSL provider 接管 "/" 路径任务（Linux 下 "/" 为原生路径）。
  if (process.platform === "win32") {
    await assert.rejects(() => recovery.takeover("t_wsl", "qoder"), /Windows CLI 不支持接管 WSL/)
  }
  await store.releaseWriterLock()
})

test("Store refuses log/task writes in readOnlyMode and flushAllSync is a no-op", async () => {
  const dir = await mkdtemp(path.join(tmpRoot, "ro-flush-"))
  const paths = serverPathsFor(dir)
  const store = new mod.store.Store(paths)
  await store.init()
  store.addTask(makeTask({ id: "t_ro", status: "running" }))
  await store.flushAll()
  store.markReadOnly("simulated read-only")
  // 0.22.0 V04：只读模式在写入口即拒绝，而不是静默写入内存缓冲。
  assert.throws(
    () => store.appendEvent("t_ro", { type: "status", role: "system", text: "should not flush" }),
    /只读降级状态，禁止写入/,
  )
  assert.throws(
    () => store.addTask(makeTask({ id: "t_ro_new" })),
    /只读降级状态，禁止写入/,
  )
  store.flushAllSync()
  // Read log file: must not contain the read-only line after markReadOnly
  const { readFileSync, existsSync } = await import("node:fs")
  const logFile = path.join(paths.logs, "t_ro.jsonl")
  const text = existsSync(logFile) ? readFileSync(logFile, "utf8") : ""
  assert.ok(!text.includes("should not flush"), "readOnlyMode must never write logs during flushAllSync")
})
