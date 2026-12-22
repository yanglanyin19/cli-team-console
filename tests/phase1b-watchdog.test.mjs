import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"
import { extractUiNonce } from "./helpers/session.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
let tempRoot
let watchdogModule
let storeModule
let healthModule
let recoveryModule
let toolsModule
let tasksModule
let concurrencyModule

function pathsFor(data) {
  return {
    root, data,
    config: path.join(data, "config.json"), runs: path.join(data, "runs.json"), health: path.join(data, "health.json"),
    modelsCache: path.join(data, "models-cache.json"), tasks: path.join(data, "tasks"), logs: path.join(data, "logs"),
    worktrees: path.join(data, "worktrees"), bundles: path.join(data, "bundles"), assets: path.join(data, "assets"),
    avatars: path.join(data, "avatars"), auditDir: path.join(data, "audit"), approvalAudit: path.join(data, "audit", "approvals.jsonl"),
    writerLock: path.join(data, "writer.lock.json"), tmp: path.join(data, "tmp"),
  }
}

function makeTask(id, overrides = {}) {
  return {
    id,
    runId: "run-phase1b",
    sessionId: "s1",
    providerId: "doubao",
    providerName: "Doubao",
    title: id,
    prompt: "prompt",
    mode: "read",
    model: "kept-model",
    status: "failed",
    createdAt: "2026-12-11T00:00:00.000Z",
    finishedAt: "2026-12-11T00:01:00.000Z",
    exitCode: 1,
    error: "fixture failure",
    cwd: root,
    resumeMode: "none",
    skillIds: [],
    injectedSkills: [],
    events: [],
    progress: { phase: "done", label: "失败" },
    dependsOn: [],
    executionMode: "standalone",
    attempt: 1,
    ...overrides,
  }
}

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

before(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), "phase1b-watchdog-"))
  const outDir = path.join(tempRoot, "modules")
  await mkdir(outDir, { recursive: true })
  const result = await build({
    entryPoints: [
      path.join(root, "src/server/watchdog.ts"),
      path.join(root, "src/server/store.ts"),
      path.join(root, "src/server/health.ts"),
      path.join(root, "src/server/task-recovery.ts"),
      path.join(root, "src/server/tools.ts"),
      path.join(root, "src/server/tasks.ts"),
      path.join(root, "src/server/concurrency-guard.ts"),
    ],
    outdir: outDir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    write: false,
  })
  for (const file of result.outputFiles) await writeFile(file.path, file.contents)
  watchdogModule = await import(pathToFileURL(path.join(outDir, "watchdog.mjs")).href)
  storeModule = await import(pathToFileURL(path.join(outDir, "store.mjs")).href)
  healthModule = await import(pathToFileURL(path.join(outDir, "health.mjs")).href)
  recoveryModule = await import(pathToFileURL(path.join(outDir, "task-recovery.mjs")).href)
  toolsModule = await import(pathToFileURL(path.join(outDir, "tools.mjs")).href)
  tasksModule = await import(pathToFileURL(path.join(outDir, "tasks.mjs")).href)
  concurrencyModule = await import(pathToFileURL(path.join(outDir, "concurrency-guard.mjs")).href)
})

after(async () => {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined)
})

test("process-group cleanup uses Windows taskkill /T /F and POSIX negative pid", async () => {
  assert.deepEqual(watchdogModule.windowsTaskkillArgs(123), ["/PID", "123", "/T", "/F"])
  const calls = []
  const kill = async (pid, platform) => { calls.push({ pid, platform }); return undefined }
  await watchdogModule.cleanupProcessGroup(123, "win32", kill)
  await watchdogModule.cleanupProcessGroup(456, "linux", kill)
  assert.deepEqual(calls, [{ pid: 123, platform: "win32" }, { pid: 456, platform: "linux" }])
  const command = await watchdogModule.cleanupProcessGroup(789, "win32", async () => "taskkill exit 1")
  assert.equal(command, "taskkill exit 1")
})

test("recovery tools are app-only and absent from the model-visible list", () => {
  const definitions = toolsModule.toolDefinitions()
  for (const name of ["team_task_retry", "team_task_takeover"]) {
    const definition = definitions.find((item) => item.name === name)
    assert.ok(definition, `${name} must exist for the console channel`)
    assert.deepEqual(definition._meta, { ui: { visibility: ["app"] }, appOnlyWrite: true }, `${name} must use appOnlyWriteMeta`)
  }
  const modelVisible = definitions.filter((item) => {
    const visibility = item._meta?.ui?.visibility
    return !Array.isArray(visibility) || visibility.includes("model")
  })
  assert.equal(modelVisible.some((item) => item.name === "team_task_retry" || item.name === "team_task_takeover"), false)
})

test("watchdog disabled keeps the legacy doubao crash text exactly", () => {
  process.env.CLI_TEAM_TASK_WATCHDOG = "0"
  assert.equal(
    watchdogModule.formatProcessFailure("doubao", { code: 3221225786, signal: null }, ""),
    "CLI 退出码 3221225786",
  )
  process.env.CLI_TEAM_TASK_WATCHDOG = "1"
  try {
    assert.match(watchdogModule.formatProcessFailure("doubao", { code: 3221225786, signal: null }, ""), /0xC000013A/)
  } finally {
    delete process.env.CLI_TEAM_TASK_WATCHDOG
  }
})

test("watchdog cleans up after an abnormal exit", async () => {
  const clock = manualClock()
  const kills = []
  const watchdog = watchdogModule.createProcessWatchdog({ pid: 123 }, {
    idleTimeoutMs: 100,
    platform: "win32",
    clock,
    kill: async (pid) => { kills.push(pid); return undefined },
  })
  const outcome = await watchdog.wait(Promise.resolve({ code: 1, signal: null }))
  assert.equal(outcome.code, 1)
  assert.deepEqual(kills, [123])
})

test("watchdog timeout is deterministic with a manual clock and kills the process group", async () => {
  const clock = manualClock()
  const kills = []
  let close
  const closed = new Promise((resolve) => { close = resolve })
  const watchdog = watchdogModule.createProcessWatchdog({ pid: 321 }, {
    idleTimeoutMs: 100,
    mode: "auto",
    platform: "win32",
    clock,
    kill: async (pid) => {
      kills.push(pid)
      close({ code: null, signal: "SIGKILL" })
      return undefined
    },
  })
  const waiting = watchdog.wait(closed)
  clock.advance(100)
  const outcome = await waiting
  assert.equal(outcome.timedOut, true)
  assert.deepEqual(kills, [321])
})

test("idle watchdog pauses while an approval is pending and kills again after it clears", async () => {
  const clock = manualClock()
  const kills = []
  let paused = true
  let close
  const closed = new Promise((resolve) => { close = resolve })
  const watchdog = watchdogModule.createProcessWatchdog({ pid: 654 }, {
    idleTimeoutMs: 100,
    mode: "auto",
    platform: "win32",
    clock,
    isPaused: () => paused,
    kill: async (pid) => {
      kills.push(pid)
      close({ code: null, signal: "SIGKILL" })
      return undefined
    },
  })
  const waiting = watchdog.wait(closed)
  clock.advance(100)
  clock.advance(100)
  clock.advance(100)
  assert.deepEqual(kills, [], "a task waiting for approval must never be killed for silence")
  paused = false
  clock.advance(100)
  const outcome = await waiting
  assert.equal(outcome.timedOut, true)
  assert.deepEqual(kills, [654], "the hard kill must resume after the approval clears")
})

test("watchdog default path sweeps a wsl.exe child before the host tree kill", async () => {
  const clock = manualClock()
  const swept = []
  const fake = {
    pid: 2147483647,
    spawnfile: path.join(tempRoot, "wsl.exe"),
    spawnargs: ["wsl.exe", "-d", "Ubuntu-24.04", "--", "env", "CLI_TEAM_WSL_TASK=marker-123", "/usr/bin/node"],
  }
  const watchdog = watchdogModule.createProcessWatchdog(fake, {
    idleTimeoutMs: 100,
    platform: "win32",
    clock,
    wslCleanup: async (child) => {
      assert.equal(child, fake)
      swept.push(child.spawnargs[child.spawnargs.length - 1])
    },
  })
  const outcome = await watchdog.wait(Promise.resolve({ code: 1, signal: null }))
  assert.equal(outcome.code, 1)
  assert.deepEqual(swept, ["/usr/bin/node"], "the WSL inner-process sweep must run on the default Windows path")
  assert.ok(outcome.cleanupError, "the host tree kill still runs (and reports its failure) after the sweep")
})

test("a custom options.kill keeps the legacy path and never triggers the WSL sweep", async () => {
  const clock = manualClock()
  const kills = []
  const sweeps = []
  const watchdog = watchdogModule.createProcessWatchdog(
    { pid: 123, spawnfile: path.join(tempRoot, "wsl.exe"), spawnargs: ["wsl.exe"] },
    {
      idleTimeoutMs: 100,
      platform: "win32",
      clock,
      kill: async (pid) => { kills.push(pid); return undefined },
      wslCleanup: async () => { sweeps.push(1) },
    },
  )
  const outcome = await watchdog.wait(Promise.resolve({ code: 2, signal: null }))
  assert.equal(outcome.code, 2)
  assert.deepEqual(kills, [123])
  assert.deepEqual(sweeps, [])
})

test("a task never becomes terminal before its tail event is in events", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "phase1b-terminal-order-"))
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) })
  const data = path.join(dir, "data")
  const scripts = path.join(dir, "scripts")
  await mkdir(scripts, { recursive: true })
  const failScript = path.join(scripts, "fail.cjs")
  const okScript = path.join(scripts, "ok.cjs")
  const stallScript = path.join(scripts, "stall.cjs")
  await writeFile(failScript, "process.stderr.write('boom\\n')\nprocess.exit(1)\n")
  await writeFile(okScript, "process.stdout.write('ok-output\\n')\n")
  await writeFile(stallScript, "process.stdout.write('partial-m1\\n')\nsetInterval(() => {}, 1000)\n")
  const custom = (id, script) => ({
    id,
    name: id,
    executable: process.execPath,
    enabled: true,
    model: "",
    color: "#123456",
    custom: { name: id, executable: process.execPath, args: [script], promptMode: "arg", outputFormat: "ndjson" },
  })
  const store = new storeModule.Store(pathsFor(data))
  await store.init()
  t.after(() => store.releaseWriterLock())
  store.config.providers = {
    ...store.config.providers,
    m1fail: custom("m1fail", failScript),
    m1ok: custom("m1ok", okScript),
    m1stall: custom("m1stall", stallScript),
  }
  const health = new healthModule.HealthService(store)
  const manager = new tasksModule.TaskManager(store, health)

  // Snapshot events at the exact moment a task first flips to a terminal
  // status, i.e. what any in-process observer can see at that instant.
  const terminals = []
  const originalUpdate = store.updateTask.bind(store)
  store.updateTask = async (id, mutator, immediate) =>
    originalUpdate(id, (taskRef) => {
      const wasTerminal = storeModule.isTerminalStatus(taskRef.status)
      mutator(taskRef)
      if (!wasTerminal && storeModule.isTerminalStatus(taskRef.status)) {
        const last = taskRef.events.at(-1)
        terminals.push({ id, status: taskRef.status, last: last ? { type: last.type, text: last.text } : null })
      }
    }, immediate)

  store.addTask(makeTask("m1-queued-cancel", { status: "queued", providerId: "m1fail" }))
  await store.flushAll()
  await manager.cancel("m1-queued-cancel", "测试取消")

  for (const [id, kind] of [["m1-fail-task", "fail"], ["m1-interrupt", "interrupt"], ["m1-cancel", "cancel"]]) {
    store.addTask(makeTask(id, { status: "running", startedAt: "2026-12-11T00:00:00.000Z", providerId: "m1fail" }))
    const seeded = store.getTask(id)
    const runtime = manager.runtimeFor(id)
    if (kind === "fail") await manager.failTask(seeded, "boom")
    else if (kind === "interrupt") {
      runtime.interruptReason = "测试中断"
      await manager.finalizeInterrupted(seeded, runtime)
    } else {
      await manager.finalizeCancelled(seeded, runtime, "测试取消", 1)
    }
  }

  process.env.CLI_TEAM_TASK_WATCHDOG = "1"
  process.env.CLI_TEAM_WATCHDOG_IDLE_MS = "300"
  process.env.CLI_TEAM_WATCHDOG_MODE = "auto"
  t.after(() => {
    delete process.env.CLI_TEAM_TASK_WATCHDOG
    delete process.env.CLI_TEAM_WATCHDOG_IDLE_MS
    delete process.env.CLI_TEAM_WATCHDOG_MODE
  })
  for (const [id, providerId] of [["m1-cli-fail", "m1fail"], ["m1-cli-ok", "m1ok"], ["m1-cli-timeout", "m1stall"]]) {
    store.addTask(makeTask(id, { status: "queued", providerId }))
    await store.flushAll()
    await manager.execute(id)
  }

  assert.ok(terminals.length >= 7, `every terminal transition must be captured: ${JSON.stringify(terminals)}`)
  for (const item of terminals) {
    assert.ok(item.last, `task ${item.id} reached ${item.status} with no tail event`)
    if (item.status === "failed" || item.status === "interrupted") {
      assert.equal(item.last.type, "error", `${item.id} (${item.status}) must contain its error event: ${JSON.stringify(item.last)}`)
    } else if (item.status === "cancelled") {
      assert.equal(item.last.type, "status")
      assert.match(item.last.text, /任务已取消/)
    } else if (item.status === "succeeded") {
      assert.equal(item.last.type, "result", `${item.id} must contain its result event: ${JSON.stringify(item.last)}`)
    }
  }
})

async function waitForFile(file, timeout = 5000) {
  const deadline = Date.now() + timeout
  while (true) {
    try {
      const text = await readFile(file, "utf8")
      if (text.trim()) return text
    } catch (error) {
      if (Date.now() > deadline) throw error
    }
    await new Promise((resolve) => setImmediate(resolve))
  }
}

async function waitForPidDeath(pid, timeout = 5000) {
  const deadline = Date.now() + timeout
  while (watchdogModule.isPidAlive(pid)) {
    if (Date.now() > deadline) throw new Error(`pid ${pid} is still alive after watchdog cleanup`)
    await new Promise((resolve) => setImmediate(resolve))
  }
}

test("real process group is recorded while alive and descendants are killed after abnormal exit", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "phase1b-process-tree-"))
  const parentScript = path.join(root, "tests", "fixtures", "process-tree-parent.cjs")
  const parent = spawn(process.execPath, [parentScript], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: { ...process.env, PROCESS_TREE_DIR: dir },
  })
  const pids = []
  t.after(async () => {
    for (const pid of pids) {
      if (!watchdogModule.isPidAlive(pid)) continue
      if (process.platform === "win32") {
        await new Promise((resolve) => {
          const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" })
          killer.once("close", resolve)
          killer.once("error", resolve)
        })
      } else {
        try { process.kill(pid, "SIGKILL") } catch { /* already dead */ }
      }
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  })
  const watchdog = watchdogModule.createProcessWatchdog(parent)
  const closed = watchdogModule.waitForProcess(parent, watchdog)
  const parentPid = Number(await waitForFile(path.join(dir, "parent.pid")))
  const childPid = Number(await waitForFile(path.join(dir, "child.pid")))
  const grandchildPid = Number(await waitForFile(path.join(dir, "grandchild.pid")))
  pids.push(parentPid, childPid, grandchildPid)
  const tracked = await watchdog.snapshot()
  assert.ok(tracked.includes(parentPid), `process group ${parentPid} must be recorded while parent is alive; tracked=${tracked.join(",")}`)
  await writeFile(path.join(dir, "release"), "go")
  const outcome = await closed
  assert.equal(outcome.code, 17)
  await waitForPidDeath(parentPid)
  await waitForPidDeath(childPid)
  await waitForPidDeath(grandchildPid)
})

test("doubao 0xC000013A has an explicit non-retrying crash message", () => {
  process.env.CLI_TEAM_TASK_WATCHDOG = "1"
  try {
    const message = watchdogModule.formatProcessFailure("doubao", { code: 3221225786, signal: null }, "")
    assert.match(message, /0xC000013A/)
    assert.match(message, /不会自动重试/)
  } finally {
    delete process.env.CLI_TEAM_TASK_WATCHDOG
  }
})

test("retry and takeover preserve model/permissions and reuse redacted team-context", async (t) => {
  process.env.CLI_TEAM_TASK_WATCHDOG = "1"
  t.after(() => { delete process.env.CLI_TEAM_TASK_WATCHDOG })
  const data = path.join(tempRoot, "recovery")
  const store = new storeModule.Store(pathsFor(data))
  await store.init()
  t.after(() => store.releaseWriterLock())
  store.config.providers.opencode.enabled = true
  const secret = "sk-abcdefghijklmnopqrstuvwxyz123456"
  store.addTask(makeTask("task-upstream", {
    providerId: "opencode",
    providerName: "OpenCode",
    status: "succeeded",
    result: `upstream result ${secret}`,
    error: undefined,
    exitCode: undefined,
  }))
  store.addTask(makeTask("task-failed", { result: "partial output" }))
  await store.updateTask("task-failed", (current) => {
    current.mode = "edit"
    current.skillIds = ["skill-a"]
    current.injectedSkills = ["skill-a"]
    current.worktreePath = path.join(tempRoot, "worktree")
    current.branch = "phase1b/worktree"
    current.scopePaths = ["src/"]
    current.memberSnapshot = { contextScope: "current_session" }
    current.approval = { status: "approved", note: "fixture" }
    current.pendingApprovals = [{ id: "approval-1", command: "echo safe", status: "pending" }]
    current.permissionDenials = [{ kind: "permission_denied", action: "command", source: "fixture", at: "2026-12-11T00:00:00.000Z" }]
  }, true)
  await store.flushAll()
  const permissionFields = ["mode", "skillIds", "injectedSkills", "cwd", "worktreePath", "branch", "scopePaths", "memberSnapshot", "approval", "permissionDenials", "executionMode", "dependsOn"]
  const permissionSnapshot = (task) => Object.fromEntries(permissionFields.map((field) => [field, task[field]]))
  const beforePermissions = permissionSnapshot(store.getTask("task-failed"))
  let pumps = 0
  const recovery = new recoveryModule.TaskRecovery(store, () => { pumps += 1 })
  const retried = await recovery.retry("task-failed", "test retry")
  assert.equal(retried.status, "queued")
  assert.equal(retried.attempt, 2)
  assert.equal(retried.model, "kept-model")
  assert.deepEqual(permissionSnapshot(retried), beforePermissions)
  assert.equal(retried.pendingApprovals, undefined, "retry must not broaden pending approvals")
  assert.equal(pumps, 1)
  await store.updateTask("task-failed", (current) => { current.status = "failed" }, true)
  const result = await recovery.takeover("task-failed", "opencode", "test takeover")
  assert.equal(result.task.providerId, "opencode")
  assert.equal(result.task.model, "kept-model")
  assert.equal(result.task.mode, beforePermissions.mode)
  assert.equal(result.task.attempt, 3)
  assert.deepEqual(permissionSnapshot(result.task), beforePermissions)
  assert.equal(result.task.pendingApprovals, undefined, "takeover must not broaden pending approvals")
  assert.match(result.context.text, /<team-readonly-context/)
  assert.match(result.context.text, /\[REDACTED:api-key\]/)
  assert.equal(result.context.text.includes(secret), false)
  assert.deepEqual(result.context.includedTaskIds, ["task-failed", "task-upstream"])
  assert.equal(recovery.consumeContext("task-failed"), result.context.text)
})

function createMcpClient(dataDir, extraEnv = {}) {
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
      const message = JSON.parse(line)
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
    request: (method, params = {}, timeout = 15000) => {
      const id = nextId++
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timeout: ${stderr.slice(-800)}`)) }, timeout)
        pending.set(id, { resolve, reject, timer })
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
      })
    },
  }
}

async function stopMcpClient(client) {
  if (client.child.exitCode !== null || client.child.signalCode) return
  client.child.stdin.end()
  await Promise.race([
    new Promise((resolve) => client.child.once("close", resolve)),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ])
  if (client.child.exitCode !== null || client.child.signalCode) return
  if (process.platform === "win32") {
    await new Promise((resolve) => {
      const killer = spawn("taskkill", ["/PID", String(client.child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" })
      killer.once("close", resolve)
      killer.once("error", resolve)
    })
  } else {
    client.child.kill("SIGKILL")
  }
}

async function waitForTaskTerminal(client, taskId) {
  // This is a liveness safety bound, not a performance threshold. The test
  // waits for the real team_wait terminal event instead of assuming 10s is
  // enough on a loaded Windows host.
  const waited = await client.request("tools/call", {
    name: "team_wait",
    arguments: { taskIds: [taskId], timeoutMs: 60000 },
  }, 70000)
  assert.equal(waited.isError, undefined, JSON.stringify(waited))
  assert.equal(waited.structuredContent.timedOut, false, `task ${taskId} did not reach a terminal state`)
  return waited.structuredContent.tasks[0]
}

async function configureProviders(client, providers) {
  const core = ["claude", "codex", "codebuddy", "qwen", "doubao", "kimi", "stepcode", "opencode", "antigravity", "qoder"]
  const disabled = Object.fromEntries(core.map((id) => [id, { enabled: false }]))
  const uiRes = await client.request("resources/read", { uri: "ui://cli-team-console/dashboard.html" })
  const nonce = extractUiNonce(uiRes)
  assert.ok(nonce, "UI resource must expose a runtime sessionNonce")
  const result = await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { ...disabled, ...providers } } },
    _meta: { sessionNonce: nonce },
  })
  assert.equal(result.isError, undefined, JSON.stringify(result))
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

test("crash fixture preserves partial output and console-only retry/takeover keep the model", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "phase1b-crash-"))
  // 5000ms only keeps non-stall crash/takeover fixtures from being killed
  // under load; the dedicated stall test below keeps the 500ms threshold.
  const client = createMcpClient(temp, { CLI_TEAM_TASK_WATCHDOG: "1", CLI_TEAM_WATCHDOG_IDLE_MS: "5000" })
  t.after(async () => {
    await stopMcpClient(client)
    await rm(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  })
  await client.request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "phase1b", version: "0" } })
  client.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)
  const successScript = path.join(temp, "success.cjs")
  await writeFile(successScript, "process.stdout.write('takeover-ok\\n')\n")
  await configureProviders(client, {
    doubao: customProvider("Doubao", path.join(root, "tests/fixtures/doubao-crash-0xc000013a.cjs")),
    takeover: customProvider("Takeover", successScript),
  })
  const delegated = await client.request("tools/call", {
    name: "team_delegate",
    arguments: { title: "Phase 1B crash", tasks: [{ providerId: "doubao", title: "crash", prompt: "hello", mode: "read", model: "kept-model" }] },
    _meta: { "com.qoder/request-context-v1": { cwd: root, additionalDirectories: [] } },
  })
  assert.equal(delegated.isError, undefined, JSON.stringify(delegated))
  const taskId = delegated.structuredContent.tasks[0].id
  const waited = await waitForTaskTerminal(client, taskId)
  assert.equal(waited.status, "failed")
  const detail = await client.request("tools/call", { name: "team_task_detail", arguments: { taskId } })
  if (process.platform === "win32") {
    assert.match(detail.structuredContent.task.error, /0xC000013A/)
  } else {
    // POSIX 内核将退出码截断为 8 位（3221225786 & 0xff === 58）。
    assert.equal(detail.structuredContent.task.exitCode, 58)
  }
  assert.equal(detail.structuredContent.task.attempt, 1, "crash must not auto-retry")
  assert.equal(detail.structuredContent.task.events.some((event) => event.data?.kind === "startup_arg_retry"), false)
  assert.ok(detail.structuredContent.task.events.some((event) => event.text.includes("partial-crash-output")))
  if (process.platform === "win32") assert.equal(detail.structuredContent.task.exitCode, 3221225786)
  const uiRes = await client.request("resources/read", { uri: "ui://cli-team-console/dashboard.html" })
  const nonce = /<meta\s+name="cli-team-nonce"\s+content="([^"]+)"/i.exec(uiRes?.contents?.[0]?.text ?? "")?.[1]
  assert.ok(nonce)
  const retried = await client.request("tools/call", { name: "team_task_retry", arguments: { taskId, reason: "fixture retry" }, _meta: { sessionNonce: nonce } })
  assert.equal(retried.isError, undefined, JSON.stringify(retried))
  assert.equal(retried.structuredContent.task.attempt, 2)
  const retriedWait = await waitForTaskTerminal(client, taskId)
  assert.equal(retriedWait.status, "failed")
  const takeover = await client.request("tools/call", { name: "team_task_takeover", arguments: { taskId, providerId: "takeover" }, _meta: { sessionNonce: nonce } })
  assert.equal(takeover.isError, undefined, JSON.stringify(takeover))
  assert.equal(takeover.structuredContent.task.model, "kept-model")
  const done = await waitForTaskTerminal(client, taskId)
  const finalDetail = await client.request("tools/call", { name: "team_task_detail", arguments: { taskId } })
  assert.equal(done.status, "succeeded", JSON.stringify(finalDetail.structuredContent.task))
  assert.equal(done.providerId, "takeover")
})

test("0xC000013A mixed with startup-arg errors never retries in either stderr order", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "phase1b-mixed-crash-"))
  // 5000ms only keeps non-stall crash/takeover fixtures from being killed
  // under load; the dedicated stall test below keeps the 500ms threshold.
  const client = createMcpClient(temp, { CLI_TEAM_TASK_WATCHDOG: "1", CLI_TEAM_WATCHDOG_IDLE_MS: "5000" })
  t.after(async () => {
    await stopMcpClient(client)
    await rm(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  })
  await client.request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "phase1b", version: "0" } })
  client.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)
  await configureProviders(client, {
    mixA: customProvider("Mix A", path.join(root, "tests", "fixtures", "doubao-crash-mixed-a.cjs")),
    mixB: customProvider("Mix B", path.join(root, "tests", "fixtures", "doubao-crash-mixed-b.cjs")),
  })
  for (const providerId of ["mixA", "mixB"]) {
    const delegated = await client.request("tools/call", {
      name: "team_delegate",
      arguments: { title: `mixed ${providerId}`, tasks: [{ providerId, title: providerId, prompt: "hello", mode: "read", reasoningEffort: "high" }] },
      _meta: { "com.qoder/request-context-v1": { cwd: root, additionalDirectories: [] } },
    })
    assert.equal(delegated.isError, undefined, JSON.stringify(delegated))
    const taskId = delegated.structuredContent.tasks[0].id
    const waited = await waitForTaskTerminal(client, taskId)
    assert.equal(waited.status, "failed")
    const detail = await client.request("tools/call", { name: "team_task_detail", arguments: { taskId } })
    assert.equal(detail.structuredContent.task.attempt, 1, `${providerId} must not auto-retry`)
    assert.equal(detail.structuredContent.task.events.some((event) => event.data?.kind === "startup_arg_retry"), false)
    assert.match(detail.structuredContent.task.error, /0xC000013A|3221225786/)
  }
})

test("stalled child is killed and unterminated partial output is retained", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "phase1b-stall-"))
  const client = createMcpClient(temp, { CLI_TEAM_TASK_WATCHDOG: "1", CLI_TEAM_WATCHDOG_IDLE_MS: "500", CLI_TEAM_WATCHDOG_MODE: "auto" })
  t.after(async () => {
    await stopMcpClient(client)
    await rm(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  })
  await client.request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "phase1b", version: "0" } })
  client.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)
  await configureProviders(client, { staller: customProvider("Staller", path.join(root, "tests/fixtures/watchdog-stall.cjs")) })
  const delegated = await client.request("tools/call", {
    name: "team_delegate",
    arguments: { title: "Phase 1B stall", tasks: [{ providerId: "staller", title: "stall", prompt: "hello", mode: "read" }] },
    _meta: { "com.qoder/request-context-v1": { cwd: root, additionalDirectories: [] } },
  })
  const taskId = delegated.structuredContent.tasks[0].id
  const waited = await waitForTaskTerminal(client, taskId)
  assert.equal(waited.status, "failed")
  const detail = await client.request("tools/call", { name: "team_task_detail", arguments: { taskId } })
  assert.match(detail.structuredContent.task.error, /看门狗/)
  assert.ok(detail.structuredContent.task.events.some((event) => event.text.includes("partial-stall-output")))
  assert.ok(detail.structuredContent.task.events.some((event) => event.data?.stream === "stderr" && event.text.includes("partial-stderr-output")))
  assert.ok(detail.structuredContent.task.events.some((event) => event.data?.kind === "watchdog_timeout"))
})

test("coalesced frames flush before the terminal event on the watchdog timeout path", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "phase1b-coalesce-"))
  const client = createMcpClient(temp, {
    CLI_TEAM_TASK_WATCHDOG: "1",
    CLI_TEAM_WATCHDOG_IDLE_MS: "500",
    CLI_TEAM_WATCHDOG_MODE: "auto",
    CLI_TEAM_EVENT_FRAME_COALESCE: "1",
  })
  t.after(async () => {
    await stopMcpClient(client)
    await rm(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  })
  await client.request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "phase1b", version: "0" } })
  client.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)
  await configureProviders(client, { staller: customProvider("Staller", path.join(root, "tests/fixtures/watchdog-stall.cjs")) })
  const delegated = await client.request("tools/call", {
    name: "team_delegate",
    arguments: { title: "Coalesced stall", tasks: [{ providerId: "staller", title: "stall", prompt: "hello", mode: "read" }] },
    _meta: { "com.qoder/request-context-v1": { cwd: root, additionalDirectories: [] } },
  })
  const taskId = delegated.structuredContent.tasks[0].id
  await waitForTaskTerminal(client, taskId)
  const detail = await client.request("tools/call", { name: "team_task_detail", arguments: { taskId } })
  const events = detail.structuredContent.task.events
  const indexOf = (predicate) => events.findIndex(predicate)
  const stdoutPartial = indexOf((event) => event.text?.includes("partial-stall-output"))
  const stderrPartial = indexOf((event) => event.text?.includes("partial-stderr-output"))
  const timeout = indexOf((event) => event.data?.kind === "watchdog_timeout")
  const terminal = indexOf((event) => event.type === "error")
  assert.ok(stdoutPartial >= 0 && stderrPartial >= 0 && timeout >= 0 && terminal >= 0, JSON.stringify(events.map((event) => event.text)))
  assert.ok(stdoutPartial < timeout, "buffered stdout must land before the watchdog event")
  assert.ok(stderrPartial < timeout, "buffered stderr must land before the watchdog event")
  assert.ok(timeout < terminal, "the terminal error must be last")
})

test("Linux /proc/<pid>/stat parser treats zombie (Z) and dead (X) states as not alive", () => {
  assert.equal(concurrencyModule.isLinuxProcStatDead("1234 (node (v26)) Z 1 1234 1234 0 -1 0 0"), true)
  assert.equal(concurrencyModule.isLinuxProcStatDead("1234 (sh) X 1 1234 1234 0 -1 0 0"), true)
  assert.equal(concurrencyModule.isLinuxProcStatDead("1234 (node) S 1 1234 1234 0 -1 0 0"), false)
  assert.equal(concurrencyModule.isLinuxProcStatDead("1234 (node) R 1 1234 1234 0 -1 0 0"), false)
  assert.equal(concurrencyModule.isLinuxProcStatDead("1234 (node) D 1 1234 1234 0 -1 0 0"), false)
  assert.equal(concurrencyModule.isLinuxProcStatDead("malformed"), false)
})
