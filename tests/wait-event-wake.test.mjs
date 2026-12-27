import assert from "node:assert/strict"
import fs from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const abs = (rel) => path.resolve(root, rel).replace(/\\/g, "/")

let bundleDir
let mod

function pathsFor(dataDir) {
  return {
    root,
    data: dataDir,
    config: path.join(dataDir, "config.json"),
    runs: path.join(dataDir, "runs.json"),
    health: path.join(dataDir, "health.json"),
    modelsCache: path.join(dataDir, "models-cache.json"),
    tasks: path.join(dataDir, "tasks"),
    threads: path.join(dataDir, "threads"),
    logs: path.join(dataDir, "logs"),
    bundles: path.join(dataDir, "bundles"),
    assets: path.join(dataDir, "assets"),
    avatars: path.join(dataDir, "avatars"),
    auditDir: path.join(dataDir, "audit"),
    approvalAudit: path.join(dataDir, "audit", "approvals.jsonl"),
    writerLock: path.join(dataDir, "writer.lock.json"),
    tmp: path.join(dataDir, "tmp"),
  }
}

function makeTask(id, overrides = {}) {
  const now = new Date().toISOString()
  return {
    id,
    runId: `run-${id}`,
    sessionId: "session-wait-test",
    threadId: id,
    providerId: "fixture-wait",
    providerName: "Fixture Wait",
    title: `task ${id}`,
    prompt: "wait test",
    mode: "read",
    model: "",
    reasoningEffort: "",
    contextWindow: "",
    status: "running",
    createdAt: now,
    cwd: root,
    resumeMode: "none",
    skillIds: [],
    injectedSkills: [],
    events: [{ seq: 1, at: now, type: "status", role: "system", text: "running" }],
    progress: { phase: "working", label: "执行中" },
    dependsOn: [],
    order: 0,
    executionMode: "standalone",
    attempt: 1,
    ...overrides,
  }
}

function healthStub(store) {
  return {
    health: store.health,
    markAntigravitySandboxUnavailable() {},
    probeProvider: async () => undefined,
  }
}

async function createFixture(label) {
  const temp = await mkdtemp(path.join(os.tmpdir(), `ctc-wait-${label}-`))
  const store = new mod.Store(pathsFor(path.join(temp, "data")))
  await store.init()
  store.config.maxParallel = 1
  const manager = new mod.TaskManager(store, healthStub(store), { startOrphanReaper: false })
  const dispose = async () => {
    try { await manager.shutdown() } catch { /* best effort */ }
    try { await store.releaseWriterLock?.() } finally {
      await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined)
    }
  }
  return { store, manager, dispose }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function percentile(sorted, ratio) {
  return sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1))]
}

test.before(async () => {
  bundleDir = await mkdtemp(path.join(os.tmpdir(), "ctc-wait-bundle-"))
  await build({
    stdin: {
      loader: "ts",
      resolveDir: root,
      contents: [
        `export { TaskManager } from ${JSON.stringify(abs("src/server/tasks.ts"))};`,
        `export { Store } from ${JSON.stringify(abs("src/server/store.ts"))};`,
      ].join("\n"),
    },
    outfile: path.join(bundleDir, "mod.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    logLevel: "silent",
  })
  mod = await import(pathToFileURL(path.join(bundleDir, "mod.mjs")).href)
})

test.after(async () => {
  if (bundleDir) await rm(bundleDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined)
})

test("wait() wakes on store.onRevision updates with p95 <= 20ms (event-driven, not 200ms polling)", async () => {
  const { store, manager, dispose } = await createFixture("p95")
  try {
    const taskId = "task-p95"
    store.addTask(makeTask(taskId, { status: "running" }))
    await store.flushTask(taskId)

    // One integration sample through public Store.updateTask (real revision bump path).
    const publicUpdateStart = performance.now()
    const publicWait = manager.wait([taskId], undefined, 5_000, "all")
    setImmediate(() => {
      void store.updateTask(taskId, (current) => {
        current.status = "succeeded"
        current.finishedAt = new Date().toISOString()
      })
    })
    const publicResult = await publicWait
    const publicElapsed = performance.now() - publicUpdateStart
    assert.equal(publicResult.timedOut, false)
    assert.equal(publicResult.tasks[0]?.status, "succeeded")
    assert.ok(publicElapsed < 50, `public updateTask wake should be immediate, got ${publicElapsed.toFixed(2)}ms`)

    const samples = []
    const endToEnd = []
    const task = store.getTask(taskId)
    for (let i = 0; i < 80; i += 1) {
      task.status = "running"
      task.finishedAt = undefined
      const started = performance.now()
      const pending = manager.wait([taskId], undefined, 5_000, "all")
      let eventAt = 0
      await new Promise((resolve) => {
        setImmediate(() => {
          task.status = "succeeded"
          task.finishedAt = new Date().toISOString()
          eventAt = performance.now()
          store.bumpRevision()
          resolve()
        })
      })
      const result = await pending
      const finished = performance.now()
      assert.equal(result.timedOut, false)
      assert.equal(result.tasks[0]?.status, "succeeded")
      samples.push(finished - eventAt)
      endToEnd.push(finished - started)
    }
    samples.sort((a, b) => a - b)
    endToEnd.sort((a, b) => a - b)
    const p50 = percentile(samples, 0.5)
    const p95 = percentile(samples, 0.95)
    const max = samples.at(-1)
    const e2eP95 = percentile(endToEnd, 0.95)
    console.log(`[wait-event-wake] n=80 onRevision->return p50=${p50.toFixed(3)}ms p95=${p95.toFixed(3)}ms max=${max.toFixed(3)}ms; end-to-end p95=${e2eP95.toFixed(3)}ms (legacy poll baseline ~200ms)`)
    assert.ok(p95 <= 20, `onRevision wake p95 must be <= 20ms, got ${p95.toFixed(3)}ms (samples=${samples.map((v) => v.toFixed(2)).join(",")})`)
    assert.ok(max < 200, `max wake latency ${max.toFixed(3)}ms must beat the 200ms legacy polling interval`)
    assert.equal(store.bus.lC(), 0, "wait() must unsubscribe its onRevision listener after returning")
  } finally {
    await dispose()
  }
})

test("terminal and non-escalated waiting_approval wake immediately with zero extra readdir when no DirWatcher event is pending", async () => {
  const { store, manager, dispose } = await createFixture("noreaddir")
  try {
    const terminalId = "task-terminal"
    const approvalId = "task-approval"
    const approvalTransitionId = "task-approval-transition"
    const escalatedId = "task-escalated"
    store.addTask(makeTask(terminalId, { status: "succeeded", finishedAt: new Date().toISOString() }))
    store.addTask(makeTask(approvalId, {
      status: "waiting_approval",
      approval: { id: "ap-non-escalated", status: "pending", tool: "Bash", question: "允许吗？" },
      pendingApprovals: [{ id: "ap-non-escalated", status: "pending", tool: "Bash", question: "允许吗？", escalatedToUser: false }],
    }))
    store.addTask(makeTask(approvalTransitionId, { status: "running" }))
    store.addTask(makeTask(escalatedId, {
      status: "waiting_approval",
      approval: { id: "ap-escalated", status: "pending", escalatedToUser: true },
      pendingApprovals: [{ id: "ap-escalated", status: "pending", escalatedToUser: true }],
    }))
    await store.flushAll()
    // Drain own persistence/fs.watch notifications so the measured window has a clean watcher state.
    await delay(120)
    await store.refreshFromDisk(false)
    assert.equal(store.hasPendingEvent(), false, "precondition: no pending DirWatcher event")
    assert.equal(store.session.ensureDirWatcher().isWatching(), true, "precondition: live fs.watch active for idle skip")

    let readdirCalls = 0
    let refreshCalls = 0
    const originalReaddir = fs.promises.readdir
    const originalRefresh = store.refreshFromDisk.bind(store)
    fs.promises.readdir = (...args) => {
      readdirCalls += 1
      return originalReaddir(...args)
    }
    store.refreshFromDisk = async (...args) => {
      refreshCalls += 1
      return originalRefresh(...args)
    }
    syncBuiltinESMExports()
    const scanCountBefore = store.getTaskScanCount()

    try {
      const t0 = performance.now()
      const terminalRes = await manager.wait([terminalId], undefined, 5_000, "all")
      const terminalMs = performance.now() - t0
      assert.equal(terminalRes.timedOut, false)
      assert.ok(terminalMs < 20, `already-terminal wait took ${terminalMs.toFixed(3)}ms`)

      const t1 = performance.now()
      const approvalRes = await manager.wait([approvalId], undefined, 5_000, "all")
      const approvalMs = performance.now() - t1
      assert.equal(approvalRes.timedOut, false)
      assert.equal(approvalRes.waitingApproval, true)
      assert.ok(approvalMs < 20, `non-escalated waiting_approval wake took ${approvalMs.toFixed(3)}ms`)

      // Non-escalated waiting_approval transition must also wake via onRevision without disk scan.
      const transitionTask = store.getTask(approvalTransitionId)
      const transitionPending = manager.wait([approvalTransitionId], undefined, 5_000, "all")
      setImmediate(() => {
        transitionTask.status = "waiting_approval"
        transitionTask.approval = { id: "ap-transition", status: "pending", escalatedToUser: false }
        transitionTask.pendingApprovals = [{ id: "ap-transition", status: "pending", escalatedToUser: false }]
        store.bumpRevision()
      })
      const transitionRes = await transitionPending
      assert.equal(transitionRes.waitingApproval, true)

      // An approval already escalated to the user is NOT host-review-pending: it keeps waiting until abort.
      const abortController = new AbortController()
      const escalatedPending = manager.wait([escalatedId], undefined, 5_000, "all", abortController.signal)
      setTimeout(() => abortController.abort(), 25)
      const escalatedRes = await escalatedPending
      assert.equal(escalatedRes.cancelled, true, "escalated-to-user approval must wait rather than falsely returning host review")

      assert.equal(store.hasPendingEvent(), false, "no DirWatcher event should have appeared during the window")
      assert.equal(refreshCalls, 0, "wait() must not call refreshFromDisk without timer fallback or pending DirWatcher event")
      assert.equal(readdirCalls, 0, `expected zero extra readdir calls, got ${readdirCalls}`)
      assert.equal(store.getTaskScanCount(), scanCountBefore, "task scan counter must not advance during event-driven wake")
      console.log(`[wait-event-wake] zero-readdir window: terminal=${terminalMs.toFixed(3)}ms, nonEscalatedApproval=${approvalMs.toFixed(3)}ms, readdir=0, refreshFromDisk=0`)
    } finally {
      fs.promises.readdir = originalReaddir
      syncBuiltinESMExports()
      store.refreshFromDisk = originalRefresh
    }
  } finally {
    await dispose()
  }
})

test("wait() AbortSignal cancellation returns immediately and cleans up listeners", async () => {
  const { store, manager, dispose } = await createFixture("abort")
  try {
    const taskId = "task-abort"
    store.addTask(makeTask(taskId, { status: "running" }))
    await store.flushTask(taskId)
    await delay(100)
    await store.refreshFromDisk(false)

    const controller = new AbortController()
    const t0 = performance.now()
    const pending = manager.wait([taskId], undefined, 10_000, "all", controller.signal)
    setTimeout(() => controller.abort(), 15)
    const result = await pending
    const elapsed = performance.now() - t0
    assert.equal(result.timedOut, false)
    assert.equal(result.cancelled, true)
    assert.ok(elapsed < 100, `abort wake took ${elapsed.toFixed(2)}ms, expected < 100ms (and far below 200ms/10s timeout)`)
    assert.equal(store.bus.lC(), 0)

    const preAborted = new AbortController()
    preAborted.abort()
    const t1 = performance.now()
    const preResult = await manager.wait([taskId], undefined, 10_000, "all", preAborted.signal)
    const preElapsed = performance.now() - t1
    assert.equal(preResult.cancelled, true)
    assert.ok(preElapsed < 20, `pre-aborted signal must return synchronously/fast, got ${preElapsed.toFixed(3)}ms`)
    assert.equal(store.bus.lC(), 0)
    console.log(`[wait-event-wake] abort wake=${elapsed.toFixed(3)}ms, pre-aborted=${preElapsed.toFixed(3)}ms`)
  } finally {
    await dispose()
  }
})
