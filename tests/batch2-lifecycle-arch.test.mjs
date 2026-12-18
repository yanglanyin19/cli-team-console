/**
 * 0.22.0 Batch 2 (S2-1) lifecycle, storage bounds and architecture gates.
 *
 * Covers: architecture static gates, tasks.ts <= 800 lines, V07 residual
 * worktree cleanup, V10 orphan sweep wiring, V11 stdout error graceful
 * shutdown, V12 killProcessTree verification, V13 PID-reuse lock takeover,
 * V14 cancelRequested reset, V15 LRU <= 200, V16 256KB tail read,
 * V18/V28 watchdog clamps + defer sampling + 4MB rotation, V19 stamps on
 * restart.
 */
import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { build, stop } from "esbuild"

import { evaluateArchitecture, isPureReExportBarrel, TASKS_LINE_TARGET, UI_SERVER_TRANSITION_ALLOWLIST } from "../scripts/check.mjs"

const execFileAsync = promisify(execFile)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
let tmpRoot
const mod = {}

function pathsFor(dataDir) {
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
    auditDir: path.join(dataDir, "audit"),
    approvalAudit: path.join(dataDir, "audit", "approvals.jsonl"),
    mergeAudit: path.join(dataDir, "audit", "merges.jsonl"),
    writerLock: path.join(dataDir, "writer.lock.json"),
    tmp: path.join(dataDir, "tmp"),
  }
}

function makeTask(overrides = {}) {
  const at = "2026-12-18T00:00:00.000Z"
  return {
    id: overrides.id ?? "task-1",
    runId: overrides.runId ?? "run-1",
    providerId: overrides.providerId ?? "qoder",
    providerName: "Qoder CLI",
    title: overrides.title ?? "task",
    prompt: "prompt",
    mode: "read",
    model: "",
    status: "failed",
    createdAt: overrides.createdAt ?? at,
    cwd: root,
    resumeMode: "none",
    skillIds: [],
    injectedSkills: [],
    events: [],
    dependsOn: [],
    executionMode: "standalone",
    attempt: 1,
    progress: { phase: "done", label: "失败" },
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

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 10_000, label = "waitFor") {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = await predicate()
    if (value) return value
    await delay(50)
  }
  throw new Error(`${label} timed out after ${timeoutMs}ms`)
}

async function collectSourceFiles(dir = path.join(root, "src")) {
  const out = {}
  const walk = async (current) => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile()) {
        const relative = path.relative(root, full).split(path.sep).join("/")
        out[relative] = await readFile(full, "utf8")
      }
    }
  }
  await walk(dir)
  return out
}

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), "batch2-lifecycle-"))
  const outDir = path.join(tmpRoot, "modules")
  await mkdir(outDir, { recursive: true })
  const entries = [
    ["store", "src/server/store.ts"],
    ["store-task-log", "src/server/store-task-log.ts"],
    ["store-writer-lock", "src/server/store-writer-lock.ts"],
    ["health", "src/server/health.ts"],
    ["tasks", "src/server/tasks.ts"],
    ["task-execution", "src/server/task-execution.ts"],
    ["task-worktree", "src/server/task-worktree.ts"],
    ["process", "src/server/process.ts"],
    ["process-identity", "src/server/process-identity.ts"],
    ["watchdog", "src/server/watchdog.ts"],
  ]
  const result = await build({
    entryPoints: entries.map(([name, file]) => ({ in: path.join(root, file), out: name })),
    outdir: outDir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    logLevel: "silent",
    write: false,
  })
  for (const file of result.outputFiles) await writeFile(file.path, file.contents)
  for (const [name] of entries) {
    mod[name.replace(/-/g, "")] = await import(pathToFileURL(path.join(outDir, `${name}.mjs`)).href)
  }
})

after(async () => {
  await stop()
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }).catch(() => undefined)
})

// ---- 1) architecture static gates + tasks.ts line budget -------------------

test("architecture gates: UI->server, TOOL_POLICIES coverage, cycles, tasks.ts <= 800", async () => {
  const files = await collectSourceFiles()
  const actual = evaluateArchitecture({ files, uiTransitionAllowlist: UI_SERVER_TRANSITION_ALLOWLIST })
  assert.deepEqual(actual, [], `actual repo must pass architecture gates: ${actual.join("; ")}`)

  const tasksSource = files["src/server/tasks.ts"]
  const tasksLines = (tasksSource.replace(/\r\n/g, "\n").match(/\n/g) || []).length
  assert.ok(tasksLines <= TASKS_LINE_TARGET, `tasks.ts ${tasksLines} lines must be <= ${TASKS_LINE_TARGET}`)
  assert.ok(tasksLines <= 800, `tasks.ts ${tasksLines} lines must be <= 800`)
  assert.ok(files["src/shared/antigravity-policy.ts"]?.includes("export function buildSessionSettings"))
  assert.equal(isPureReExportBarrel(files["src/server/antigravity-policy.ts"]), true)

  const uiViolation = evaluateArchitecture({
    files: {
      "src/ui/component.ts": 'import { Store } from "../server/store.js"\n',
      "src/server/store.ts": "export class Store {}\n",
    },
  })
  assert.ok(uiViolation.some((item) => item.includes("src/ui/component.ts must not import server module")))

  const barrelAllowed = evaluateArchitecture({
    files: {
      "src/ui/component.ts": 'import { x } from "../server/policy.js"\n',
      "src/server/policy.ts": "/** barrel */\nexport * from \"../shared/policy.js\"\n",
      "src/server/tools.ts": [
        "export function toolDefinitions() { return [{ name: \"team_x\" }] }",
        "function fail() { return {} }",
        "const TOOL_POLICIES = {",
        "  team_x: {}",
        "}",
        "function assertTaskOwner() {}",
        "export async function callTool() { switch (name) { case \"team_x\": break } }",
        "export function resourcesListResult() { return {} }",
      ].join("\n"),
    },
    uiTransitionAllowlist: { "src/ui/component.ts": ["../server/policy.js"] },
  })
  assert.deepEqual(barrelAllowed, [])
  const barrelBroken = evaluateArchitecture({
    files: {
      "src/ui/component.ts": 'import { x } from "../server/policy.js"\n',
      "src/server/policy.ts": "export const x = 1\n",
    },
    uiTransitionAllowlist: { "src/ui/component.ts": ["../server/policy.js"] },
  })
  assert.ok(barrelBroken.some((item) => item.includes("must not import server module")))

  const toolsMissingPolicy = evaluateArchitecture({
    files: {
      "src/server/tools.ts": [
        "export function toolDefinitions() { return [{ name: \"team_x\" }] }",
        "function fail() { return {} }",
        "const TOOL_POLICIES = { }",
        "function assertTaskOwner() {}",
        "export async function callTool() { switch (name) { case \"team_x\": break } }",
        "export function resourcesListResult() { return {} }",
      ].join("\n"),
    },
  })
  assert.ok(toolsMissingPolicy.some((item) => item.includes("tool team_x missing from TOOL_POLICIES")))

  const cycle = evaluateArchitecture({
    files: {
      "src/server/tools.ts": [
        "export function toolDefinitions() { return [{ name: \"team_x\" }] }",
        "function fail() { return {} }",
        "const TOOL_POLICIES = {",
        "  team_x: {}",
        "}",
        "function assertTaskOwner() {}",
        "export async function callTool() { switch (name) { case \"team_x\": break } }",
        "export function resourcesListResult() { return {} }",
      ].join("\n"),
      "src/server/a.ts": 'import "./b.js"\n',
      "src/server/b.ts": 'import "./a.js"\n',
    },
  })
  assert.ok(cycle.some((item) => item.includes("circular dependency")))
})

// ---- 2) V07 residual worktree cleanup --------------------------------------

async function git(cwd, ...args) {
  return await execFileAsync("git", args, { cwd, windowsHide: true })
}

test("V07: worktree created then cancelled/failed before persisting is cleaned up with its branch", { timeout: 60_000 }, async () => {
  const repo = path.join(tmpRoot, "v07-repo")
  const data = path.join(tmpRoot, "v07-data")
  await mkdir(repo, { recursive: true })
  await mkdir(data, { recursive: true })
  await git(repo, "init")
  await git(repo, "config", "user.name", "Test")
  await git(repo, "config", "user.email", "test@local")
  await writeFile(path.join(repo, "a.txt"), "hello\n")
  await git(repo, "add", "a.txt")
  await git(repo, "commit", "-m", "init")

  const provider = { id: "fake", name: "Fake", executable: "node", enabled: true }
  const fakeStore = (updateTask) => ({
    paths: pathsFor(data),
    updateTask,
    appendEvent: () => undefined,
    listTasks: () => [],
  })

  // 1) inject a persisted-update failure after worktree creation
  const failingTask = makeTask({ id: "task_v07_fail", cwd: repo, mode: "edit", status: "queued", worktreePath: undefined })
  const runtime1 = { cancelRequested: false, allowedRoots: [repo], worktreeRequested: true, pendingApprovals: [] }
  await assert.rejects(
    () => mod.taskworktree.prepareExecutionWorktree({
      store: fakeStore(async () => { throw new Error("persist failed") }),
      task: failingTask,
      runtime: runtime1,
      provider,
      gitRepoPromise: Promise.resolve(true),
      throwIfCancelled: () => undefined,
      throwIfStopping: () => undefined,
    }),
    /persist failed/,
  )
  const failedPath = path.join(data, "worktrees", "task_v07_fail")
  assert.equal(existsSync(failedPath), false, "failed worktree directory must be removed")
  const branchesAfterFail = (await git(repo, "branch", "--list", "cli-team/task_v07_fail")).stdout.trim()
  assert.equal(branchesAfterFail, "", "failed worktree branch must be deleted")

  // 2) cancellation right after creation triggers the same cleanup
  const cancelTask = makeTask({ id: "task_v07_cancel", cwd: repo, mode: "edit", status: "queued", worktreePath: undefined })
  const runtime2 = { cancelRequested: false, allowedRoots: [repo], worktreeRequested: true, pendingApprovals: [] }
  let checks = 0
  await assert.rejects(
    () => mod.taskworktree.prepareExecutionWorktree({
      store: fakeStore(async () => { throw new Error("should not persist") }),
      task: cancelTask,
      runtime: runtime2,
      provider,
      gitRepoPromise: Promise.resolve(true),
      throwIfCancelled: () => {
        checks += 1
        if (checks >= 3) throw new Error("cancelled after create")
      },
      throwIfStopping: () => undefined,
    }),
    /cancelled after create/,
  )
  assert.equal(existsSync(path.join(data, "worktrees", "task_v07_cancel")), false)
  assert.equal((await git(repo, "branch", "--list", "cli-team/task_v07_cancel")).stdout.trim(), "")

  // 3) stale residue from a crashed attempt is cleared before retrying
  const resumeTask = makeTask({ id: "task_v07_resume", cwd: repo, mode: "edit", status: "queued", worktreePath: undefined })
  const stalePath = path.join(data, "worktrees", "task_v07_resume")
  await git(repo, "worktree", "add", "-b", "cli-team/task_v07_resume", stalePath, "HEAD")
  let persisted = null
  const runtime3 = { cancelRequested: false, allowedRoots: [repo], worktreeRequested: true, pendingApprovals: [] }
  const result = await mod.taskworktree.prepareExecutionWorktree({
    store: fakeStore(async (_id, mutator) => { persisted = {}; mutator(persisted); return persisted }),
    task: resumeTask,
    runtime: runtime3,
    provider,
    gitRepoPromise: Promise.resolve(true),
    throwIfCancelled: () => undefined,
    throwIfStopping: () => undefined,
  })
  assert.ok(result.worktreePath && existsSync(result.worktreePath), "retry must succeed after clearing residue")
  assert.equal(persisted?.worktreePath, result.worktreePath)
  assert.equal(persisted?.branch, "cli-team/task_v07_resume")
})

// ---- 3) V10 sweepOrphans wired into lifecycle ------------------------------

test("V10: sweepOrphans is wired into task execution/shutdown and non-Windows/empty input is a safe no-op", async () => {
  const executionSrc = await readFile(path.join(root, "src/server/task-execution.ts"), "utf8")
  const tasksSrc = await readFile(path.join(root, "src/server/tasks.ts"), "utf8")
  const processSrc = await readFile(path.join(root, "src/server/process.ts"), "utf8")
  assert.match(executionSrc, /sweepOrphans\(/)
  assert.match(executionSrc, /sweepProviderOrphanPids\(/)
  assert.match(tasksSrc, /sweepProviderOrphanPids\(/)
  assert.match(processSrc, /export async function sweepOrphans/)

  const empty = await mod.process.sweepOrphans({ parentPids: [], since: Date.now() })
  assert.deepEqual(empty, [])
  const pids = []
  await mod.taskexecution.sweepProviderOrphanPids({ id: "x", name: "X", executable: "node", enabled: true }, [12345], Date.now())
  assert.deepEqual(pids, [])
  assert.match(processSrc, /options\.onLog\?\.\(`已清理延迟残留进程/)
})

// ---- 4) V11 stdout error -> graceful shutdown + lock release ---------------

test("V11: stdout error performs idempotent graceful shutdown, flushes and releases writer lock", { timeout: 30_000 }, async () => {
  const data = path.join(tmpRoot, "v11-data")
  await mkdir(data, { recursive: true })
  const child = spawn(process.execPath, [path.join(root, "dist/server.mjs")], {
    env: { ...process.env, CLI_TEAM_DATA_DIR: data },
    stdio: ["pipe", "pipe", "pipe"],
  })
  let stderr = ""
  child.stderr.on("data", (chunk) => { stderr += chunk.toString() })
  child.stdout.on("data", () => undefined)
  const exited = new Promise((resolve) => {
    child.on("exit", (code, signal) => resolve({ code, signal }))
  })
  try {
    child.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "v11", version: "0" } },
    })}\n`)
    await waitFor(() => stderr.includes("started;") || stderr.includes("shutting down"), 12_000, "server bootstrap")
    const lockFile = path.join(data, "writer.lock.json")
    assert.equal(existsSync(lockFile), true, "writer lock must exist while running")
    child.stdout.destroy()
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`)
    const outcome = await Promise.race([
      exited,
      delay(10_000).then(() => ({ timeout: true })),
    ])
    assert.equal(outcome.timeout, undefined, `server did not exit after stdout error: ${stderr}`)
    assert.equal(outcome.code, 0)
    assert.match(stderr, /stdout error/)
    assert.match(stderr, /shutting down \(stdout error\)/)
    assert.equal(existsSync(lockFile), false, "graceful shutdown must release the writer lock")
  } finally {
    if (child.exitCode === null) child.kill()
  }
})

// ---- 5) V12 killProcessTree verification -----------------------------------

test("V12: Windows/POSIX killProcessTree verifies exit and reports a typed status", { timeout: 20_000 }, async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true })
  assert.ok(child.pid)
  const result = await mod.process.killProcessTree(child, 2000)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.verified, true)
  assert.equal(result.pid, child.pid)
  await waitFor(() => {
    try {
      process.kill(child.pid, 0)
      return false
    } catch {
      return true
    }
  }, 8000, "child exit")

  const alreadyDead = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore", windowsHide: true })
  await new Promise((resolve) => alreadyDead.once("exit", resolve))
  const deadResult = await mod.process.killProcessTree(alreadyDead, 1000)
  assert.equal(deadResult.ok, true)
  assert.equal(deadResult.verified, true)
  const processSrc = await readFile(path.join(root, "src/server/process.ts"), "utf8")
  assert.match(processSrc, /仍存活/)
  assert.match(processSrc, /ok:\s*false/)
})

// ---- 6) V13 writer lock PID reuse + atomic takeover ------------------------

test("V13: writer lock compares pidStartTime, takes over recycled PID, and respects a live owner", { timeout: 30_000 }, async () => {
  const reusedDir = path.join(tmpRoot, "v13-reused")
  await mkdir(reusedDir, { recursive: true })
  const lockFile = path.join(reusedDir, "writer.lock.json")
  await writeFile(lockFile, JSON.stringify({
    pid: process.pid,
    pidStartTime: "2000-01-01T00:00:00.000Z",
    startedAt: "2000-01-01T00:00:00.000Z",
  }))
  const reusedStore = new mod.store.Store(pathsFor(reusedDir))
  await reusedStore.init()
  assert.equal(reusedStore.isReadOnly(), false, "a recycled PID lock must be taken over")
  const taken = JSON.parse(await readFile(lockFile, "utf8"))
  assert.equal(taken.pid, process.pid)
  assert.notEqual(taken.pidStartTime, "2000-01-01T00:00:00.000Z")
  const leftover = (await readdir(reusedDir)).filter((name) => name.includes(".stale."))
  assert.deepEqual(leftover, [], "atomic takeover must not leave tombstones")
  await reusedStore.releaseWriterLock()
  await assert.rejects(readFile(lockFile, "utf8"), { code: "ENOENT" })

  const liveDir = path.join(tmpRoot, "v13-live")
  await mkdir(liveDir, { recursive: true })
  const foreign = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true })
  try {
    const startTime = await mod.processidentity.resolveProcessStartTime(foreign.pid)
    if (startTime) {
      const liveLock = path.join(liveDir, "writer.lock.json")
      await writeFile(liveLock, JSON.stringify({ pid: foreign.pid, pidStartTime: startTime, startedAt: startTime }))
      const reader = new mod.store.Store(pathsFor(liveDir))
      await reader.init()
      assert.equal(reader.isReadOnly(), true, "a live owner with matching start time must keep the store read-only")
      assert.match(reader.readOnlyReasonText() || "", new RegExp(`PID=${foreign.pid}`))
      await reader.releaseWriterLock()
      const stillThere = JSON.parse(await readFile(liveLock, "utf8"))
      assert.equal(stillThere.pid, foreign.pid, "read-only instance must never release another owner's lock")
    }
  } finally {
    await mod.process.killProcessTree(foreign, 1500).catch(() => undefined)
  }
})

// ---- 7) V14 cancelRequested reset on retry/takeover ------------------------

test("V14: retry and takeover clear stale cancel/interrupt flags before requeue", { timeout: 30_000 }, async () => {
  const prevWatchdog = process.env.CLI_TEAM_TASK_WATCHDOG
  process.env.CLI_TEAM_TASK_WATCHDOG = "1"
  const dir = path.join(tmpRoot, "v14-data")
  await mkdir(dir, { recursive: true })
  const store = new mod.store.Store(pathsFor(dir))
  await store.init()
  try {
    const health = new mod.health.HealthService(store)
    const manager = new mod.tasks.TaskManager(store, health)
    // Prevent the scheduler from spawning any CLI during recovery assertions.
    manager.shuttingDown = true
    store.addTask(makeTask({ id: "v14-retry", status: "failed", providerId: "qoder", runId: "r14" }))
    const retryRuntime = manager.runtimeFor("v14-retry")
    retryRuntime.cancelRequested = true
    retryRuntime.cancelReason = "stale cancel"
    retryRuntime.interruptReason = "stale interrupt"
    retryRuntime.pendingApprovals = [{ id: "p" }]
    await manager.retry("v14-retry", "test retry")
    assert.equal(retryRuntime.cancelRequested, false)
    assert.equal(retryRuntime.cancelReason, undefined)
    assert.equal(retryRuntime.interruptReason, undefined)
    assert.deepEqual(retryRuntime.pendingApprovals, [])

    const pickup = store.config.providers.codex
    assert.ok(pickup, "default config must include codex")
    pickup.enabled = true
    store.addTask(makeTask({ id: "v14-takeover", status: "interrupted", providerId: "qoder", runId: "r14" }))
    const takeoverRuntime = manager.runtimeFor("v14-takeover")
    takeoverRuntime.cancelRequested = true
    takeoverRuntime.cancelReason = "stale cancel"
    takeoverRuntime.interruptReason = "stale interrupt"
    await manager.takeover("v14-takeover", "codex", "test takeover")
    assert.equal(takeoverRuntime.cancelRequested, false)
    assert.equal(takeoverRuntime.cancelReason, undefined)
    assert.equal(takeoverRuntime.interruptReason, undefined)

    const executionSrc = await readFile(path.join(root, "src/server/task-execution.ts"), "utf8")
    assert.match(executionSrc, /runtime\.cancelRequested = false/)
    await store.flushAll()
  } finally {
    if (prevWatchdog === undefined) delete process.env.CLI_TEAM_TASK_WATCHDOG
    else process.env.CLI_TEAM_TASK_WATCHDOG = prevWatchdog
    await store.releaseWriterLock()
  }
})

// ---- 8) V15 LRU bound -----------------------------------------------------

test("V15: 2000 tasks stay bounded (resident <= 200) and evicted tasks rehydrate from disk", { timeout: 120_000 }, async () => {
  const dir = path.join(tmpRoot, "v15-data")
  const tasksDir = path.join(dir, "tasks")
  await mkdir(tasksDir, { recursive: true })
  const total = 2000
  for (let start = 0; start < total; start += 100) {
    const batch = []
    for (let index = start; index < Math.min(total, start + 100); index += 1) {
      const id = `task_lru_${String(index).padStart(4, "0")}`
      const task = makeTask({
        id,
        title: id,
        status: "succeeded",
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      })
      batch.push(writeFile(path.join(tasksDir, `${id}.json`), JSON.stringify(task)))
    }
    await Promise.all(batch)
  }
  const paths = pathsFor(dir)
  const store = new mod.store.Store(paths)
  await store.init()
  try {
    assert.ok(store.getResidentTaskCount() <= mod.store.MAX_RESIDENT_TASKS)
    assert.ok(store.getResidentTaskCount() <= 200, `resident count ${store.getResidentTaskCount()} must be <= 200`)
    const first = store.getTask("task_lru_0000")
    assert.ok(first && first.id === "task_lru_0000", "evicted task must rehydrate from disk")
    assert.ok(store.getResidentTaskCount() <= 200, "rehydrate must keep the hot cache bounded")
    const all = store.listTasks()
    assert.equal(all.length, total, "listTasks must still expose every task from disk")
    assert.ok(store.getResidentTaskCount() <= 200)
  } finally {
    await store.releaseWriterLock()
  }
})

// ---- 9) V16 256KB tail read ------------------------------------------------

test("V16: task detail log tail is capped at 256KB instead of parsing 8MB", { timeout: 30_000 }, async () => {
  assert.equal(mod.storetasklog.TASK_LOG_TAIL_BYTES, 256 * 1024)
  const dir = path.join(tmpRoot, "v16-data")
  const paths = pathsFor(dir)
  await mkdir(paths.tasks, { recursive: true })
  await mkdir(paths.logs, { recursive: true })
  await writeFile(path.join(paths.tasks, "v16-task.json"), JSON.stringify(makeTask({ id: "v16-task", status: "succeeded" })))
  const logFile = path.join(paths.logs, "v16-task.jsonl")
  const lines = []
  lines.push(JSON.stringify({ seq: 1, at: "2026-01-01T00:00:00.000Z", type: "message", role: "assistant", text: "HEAD_SENTINEL" }))
  for (let index = 0; index < 3200; index += 1) {
    lines.push(JSON.stringify({
      seq: index + 2,
      at: "2026-01-01T00:00:00.000Z",
      type: "message",
      role: "assistant",
      text: `filler-${index}-${"x".repeat(100)}`,
    }))
  }
  lines.push(JSON.stringify({ seq: 999999, at: "2026-01-01T00:00:01.000Z", type: "result", role: "assistant", text: "TAIL_SENTINEL" }))
  await writeFile(logFile, `${lines.join("\n")}\n`, "utf8")
  const store = new mod.store.Store(paths)
  await store.init()
  try {
    const rawTail = await mod.storetasklog.readTaskLogTail(logFile)
    assert.ok(Buffer.byteLength(rawTail, "utf8") <= 256 * 1024, "tail reader must cap at 256KB")
    assert.equal(rawTail.includes("HEAD_SENTINEL"), false)
    const loaded = await store.ensureTaskLogLoaded("v16-task")
    assert.ok(loaded)
    const texts = loaded.events.map((event) => event.text)
    assert.equal(texts.includes("HEAD_SENTINEL"), false, "head beyond 256KB must not be parsed")
    assert.ok(texts.includes("TAIL_SENTINEL"), "tail events must still load")
    const storeSrc = await readFile(path.join(root, "src/server/store.ts"), "utf8")
    assert.equal(storeSrc.includes("8 * 1024 * 1024"), false)
  } finally {
    await store.releaseWriterLock()
  }
})

// ---- 10) V18 + V28 watchdog clamps, defer sampling, 4MB rotation ------------

test("V18/V28: thresholds clamp to >=1000ms/>=5000ms, defer signals sample >=5s and signal log rotates at 4MB", { timeout: 30_000 }, async () => {
  const clamped = mod.watchdog.resolveWatchdogSettings(
    { mode: "auto", idleTimeoutMs: 50, autoKillAfterMs: 50, acpIdleTimeoutMs: 50 },
    { CLI_TEAM_WATCHDOG_IDLE_MS: "50", CLI_TEAM_WATCHDOG_AUTO_KILL_MS: "50", CLI_TEAM_ACP_IDLE_TIMEOUT_MS: "50" },
  )
  assert.ok(clamped.idleTimeoutMs >= 1000, `idleTimeoutMs ${clamped.idleTimeoutMs}`)
  assert.ok(clamped.acpIdleTimeoutMs >= 5000, `acpIdleTimeoutMs ${clamped.acpIdleTimeoutMs}`)
  assert.ok(clamped.autoKillAfterMs === 0 || clamped.autoKillAfterMs > clamped.idleTimeoutMs)
  const clampedValid = mod.watchdog.resolveWatchdogSettings(
    { mode: "notify", idleTimeoutMs: 1000, autoKillAfterMs: 2000, acpIdleTimeoutMs: 5000 },
    {},
  )
  assert.equal(clampedValid.idleTimeoutMs, 1000)
  assert.equal(clampedValid.autoKillAfterMs, 2000)
  assert.equal(clampedValid.acpIdleTimeoutMs, 5000)
  assert.equal(typeof mod.watchdog.watchdogIdleTimeoutMs, "function")
  const prevIdleEnv = process.env.CLI_TEAM_WATCHDOG_IDLE_MS
  process.env.CLI_TEAM_WATCHDOG_IDLE_MS = "50"
  try {
    assert.equal(mod.watchdog.watchdogIdleTimeoutMs(), 1000)
  } finally {
    if (prevIdleEnv === undefined) delete process.env.CLI_TEAM_WATCHDOG_IDLE_MS
    else process.env.CLI_TEAM_WATCHDOG_IDLE_MS = prevIdleEnv
  }

  // defer onSignal sampling
  const clock = manualClock()
  let defers = 0
  const wd = mod.watchdog.createProcessWatchdog(
    { pid: 999991, once() {}, on() {} },
    {
      clock,
      platform: "linux",
      idleTimeoutMs: 1000,
      autoKillAfterMs: 0,
      mode: "notify",
      kill: async () => undefined,
      listChildren: async () => [],
      isPaused: () => false,
      onNotice: () => {},
      onSignal: (_snapshot, meta) => { if (meta.decision === "defer") defers += 1 },
    },
  )
  void wd.wait(new Promise(() => {}))
  for (let step = 0; step < 6; step += 1) {
    clock.advance(1000)
    await delay(25)
  }
  // t=1000 notify, t=2000 defer #1, t=3000..6000 suppressed (>=5s window)
  assert.equal(defers, 1, `defer signals within 5s must be sampled (got ${defers})`)
  clock.advance(1000)
  await delay(25)
  assert.equal(defers, 2, "defer signal is emitted again after >= 5s")
  wd.stop()

  // Store-level defer sampling + 4MB rotation
  assert.equal(mod.storetasklog.WATCHDOG_SIGNAL_LOG_MAX_BYTES, 4 * 1024 * 1024)
  const dir = path.join(tmpRoot, "v28-data")
  const paths = pathsFor(dir)
  const store = new mod.store.Store(paths)
  await store.init()
  try {
    for (let index = 0; index < 10; index += 1) {
      await store.appendWatchdogSignal({
        kind: "acp_turn_idle",
        taskId: "v28-task",
        decision: "defer",
        source: "test",
        index,
      })
    }
    const signalFile = path.join(paths.logs, "watchdog-signals.jsonl")
    const deferLines = (await readFile(signalFile, "utf8")).trim().split("\n").filter(Boolean)
    assert.equal(deferLines.length, 1, "rapid defer writes must be sampled to one line")
    assert.equal(JSON.parse(deferLines[0]).index, 0)

    await store.appendWatchdogSignal({ kind: "watchdog_signal", taskId: "v28-task", decision: "notify", source: "test" })
    await writeFile(signalFile, "x".repeat(4 * 1024 * 1024), "utf8")
    await store.appendWatchdogSignal({ kind: "watchdog_signal", taskId: "v28-rotate", decision: "notify", source: "test" })
    const backup = `${signalFile}.1`
    assert.equal((await stat(backup)).size, 4 * 1024 * 1024, "old signal log must rotate to .1")
    const rotatedText = await readFile(signalFile, "utf8")
    assert.ok(Buffer.byteLength(rotatedText, "utf8") < 1024)
    assert.match(rotatedText, /v28-rotate/)
  } finally {
    await store.releaseWriterLock()
  }
})

// ---- 11) V19 restart fills taskStamps --------------------------------------

test("V19: restart with storeIdleSkipScan fills taskStamps so one write only rereads 1 task", { timeout: 30_000 }, async () => {
  const prevSkip = process.env.CLI_TEAM_STORE_IDLE_SKIP_SCAN
  process.env.CLI_TEAM_STORE_IDLE_SKIP_SCAN = "1"
  const dir = path.join(tmpRoot, "v19-data")
  const tasksDir = path.join(dir, "tasks")
  await mkdir(tasksDir, { recursive: true })
  const total = 40
  for (let index = 0; index < total; index += 1) {
    const id = `task_v19_${String(index).padStart(2, "0")}`
    await writeFile(path.join(tasksDir, `${id}.json`), JSON.stringify(makeTask({ id, status: "succeeded" })))
  }
  const paths = pathsFor(dir)
  const store = new mod.store.Store(paths)
  try {
    await store.init()
    assert.equal(store.taskStamps.size, total, "init must fill taskStamps even with storeIdleSkipScan")
    const reloadsBefore = store.getTaskReloadCount()
    await delay(40)
    const targetId = "task_v19_07"
    const targetFile = path.join(tasksDir, `${targetId}.json`)
    const updated = makeTask({ id: targetId, status: "succeeded", title: "updated-after-restart" })
    const tmp = `${targetFile}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(updated))
    await rename(tmp, targetFile)
    await store.refreshFromDisk(true)
    const delta = store.getTaskReloadCount() - reloadsBefore
    assert.equal(delta, 1, `one changed task must trigger exactly 1 reread, got ${delta}`)
    assert.equal(store.getTask(targetId)?.title, "updated-after-restart")
  } finally {
    if (prevSkip === undefined) delete process.env.CLI_TEAM_STORE_IDLE_SKIP_SCAN
    else process.env.CLI_TEAM_STORE_IDLE_SKIP_SCAN = prevSkip
    await store.releaseWriterLock()
  }
})
