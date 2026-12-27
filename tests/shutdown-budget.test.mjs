import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"

const root = path.resolve(import.meta.dirname, "..")
const SHUTDOWN_BUDGET_MS = 1800

let bundlePromise

async function loadModule() {
  if (!bundlePromise) {
    bundlePromise = (async () => {
      const { build } = await import("esbuild")
      const dir = await mkdtemp(path.join(os.tmpdir(), "ctc-shutdown-bundle-"))
      const outfile = path.join(dir, "tasks-bundle.mjs")
      const asImport = (file) => JSON.stringify(file.replace(/\\/g, "/"))
      await build({
        stdin: {
          contents: [
            `export { TaskManager } from ${asImport(path.join(root, "src/server/tasks.ts"))};`,
            `export { Store } from ${asImport(path.join(root, "src/server/store.ts"))};`,
          ].join("\n"),
          resolveDir: root,
          loader: "ts",
        },
        outfile,
        bundle: true,
        platform: "node",
        format: "esm",
        target: "node22",
        logLevel: "silent",
      })
      return import(pathToFileURL(outfile).href)
    })()
  }
  return bundlePromise
}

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
    writerLock: path.join(dataDir, "writer.lock.json"),
    tmp: path.join(dataDir, "tmp"),
  }
}

function makeTask(id, status = "running") {
  const at = "2026-12-27T00:00:00.000Z"
  return {
    id,
    runId: "run-shutdown-budget",
    providerId: "qoder",
    providerName: "Qoder CLI",
    title: id,
    prompt: "shutdown budget probe",
    mode: "read",
    model: "",
    status,
    createdAt: at,
    startedAt: at,
    cwd: root,
    resumeMode: "none",
    skillIds: [],
    injectedSkills: [],
    events: [],
    dependsOn: [],
    executionMode: "standalone",
    attempt: 1,
    progress: { phase: "working", label: "执行中" },
  }
}

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function neverSettles() {
  return new Promise(() => {})
}

test("TaskManager.shutdown flushes interrupted state before tree-kill and finishes well under 1800ms", async () => {
  const { TaskManager, Store } = await loadModule()
  const dir = await mkdtemp(path.join(os.tmpdir(), "ctc-shutdown-order-"))
  let store
  try {
    store = new Store(pathsFor(dir))
    await store.init()
    const task = makeTask("shutdown-order-task", "running")
    store.addTask(task)

    const manager = new TaskManager(store, {
      health: store.health,
      markAntigravitySandboxUnavailable() {},
      probeProvider: async () => undefined,
    })

    const timeline = []
    // Safe fake child: pid is undefined so killProcessTree only calls our mock kill()
    // and can never send taskkill / process-group signals to a real process.
    const fakeChild = {
      pid: undefined,
      kill() {
        timeline.push("child.kill")
        return true
      },
    }
    const runtime = manager.runtimeFor(task.id)
    runtime.child = fakeChild
    runtime.acp = {
      sessionId: "sess-active-slow",
      runner: {
        cancel: async () => {
          timeline.push("active.cancel")
          await delay(60)
        },
        close: async () => {
          timeline.push("active.close:start")
          await delay(100)
          timeline.push("active.close:done")
        },
      },
    }
    const approvedCache = new Set(["npm test"])
    runtime.warmAcp = {
      sessionId: "sess-warm-slow",
      approvedCache,
      runner: {
        close: async () => {
          timeline.push("warm.close:start")
          await delay(120)
          timeline.push("warm.close:done")
        },
      },
    }
    let warmCleanupCalls = 0
    runtime.warmAcpCleanup = () => { warmCleanupCalls += 1 }

    const originalFlushAll = store.flushAll.bind(store)
    let flushCalls = 0
    store.flushAll = async () => {
      flushCalls += 1
      const label = `flushAll#${flushCalls}`
      timeline.push(`${label}:start`)
      await originalFlushAll()
      timeline.push(`${label}:done`)
    }

    const started = performance.now()
    await manager.shutdown()
    const elapsedMs = performance.now() - started

    assert.ok(elapsedMs < SHUTDOWN_BUDGET_MS, `shutdown took ${elapsedMs.toFixed(1)}ms (budget < ${SHUTDOWN_BUDGET_MS}ms)`)
    assert.equal(warmCleanupCalls, 1)
    assert.ok(timeline.includes("child.kill"), "fake child tree-kill was never attempted")
    assert.ok(timeline.includes("warm.close:start"), "warm runner close was never attempted")

    // First flushAll must complete before both child tree-kill and warm cleanup begin.
    const preFlushDone = timeline.indexOf("flushAll#1:done")
    assert.ok(preFlushDone >= 0, "pre-kill flushAll() did not complete")
    assert.ok(preFlushDone < timeline.indexOf("child.kill"), "child.kill happened before pre-kill flushAll() completed")
    assert.ok(preFlushDone < timeline.indexOf("warm.close:start"), "warm close happened before flushAll()")
    assert.ok(preFlushDone < timeline.indexOf("active.close:start"), "active close happened before flushAll()")

    const closed = store.getTask(task.id)
    assert.equal(closed.status, "interrupted")
    assert.equal(closed.error, "MCP Server 已停止，任务中断（不会自动恢复）")
    assert.equal(closed.events.some((event) => event.data?.kind === "shutdown_unverified"), false)
    assert.equal(runtime.warmAcp, undefined)
    assert.equal(runtime.acp, undefined)
    assert.equal(approvedCache.size, 0)

    // Prove interruption state was actually persisted on disk, not only kept in memory.
    const persisted = JSON.parse(await readFile(path.join(store.paths.tasks, `${task.id}.json`), "utf8"))
    assert.equal(persisted.status, "interrupted")
  } finally {
    await store?.releaseWriterLock?.().catch(() => undefined)
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test("TaskManager.shutdown bounds hanging warmAcp / slow close within budget and records shutdown_unverified", async () => {
  const { TaskManager, Store } = await loadModule()
  const dir = await mkdtemp(path.join(os.tmpdir(), "ctc-shutdown-hang-"))
  let store
  try {
    store = new Store(pathsFor(dir))
    await store.init()
    const runningTask = makeTask("shutdown-hang-running", "running")
    const approvalTask = makeTask("shutdown-hang-approval", "waiting_approval")
    store.addTask(runningTask)
    store.addTask(approvalTask)

    const manager = new TaskManager(store, {
      health: store.health,
      markAntigravitySandboxUnavailable() {},
      probeProvider: async () => undefined,
    })

    const timeline = []
    const runtimeA = manager.runtimeFor(runningTask.id)
    runtimeA.child = {
      pid: undefined,
      kill() {
        timeline.push("fake-child.kill")
        return true
      },
    }
    runtimeA.warmAcp = {
      sessionId: "sess-hanging-warm",
      approvedCache: new Set(["git status"]),
      runner: {
        killTree() {
          timeline.push("warm.killTree:start")
          return neverSettles() // simulate a child tree that never finishes cleanup
        },
        close: neverSettles,
      },
    }
    let warmCleanupA = 0
    runtimeA.warmAcpCleanup = () => { warmCleanupA += 1 }

    const runtimeB = manager.runtimeFor(approvalTask.id)
    runtimeB.acp = {
      sessionId: "sess-hanging-acp",
      runner: {
        cancel: () => {
          timeline.push("active.cancel:start")
          return neverSettles()
        },
        close: () => {
          timeline.push("active.close:start")
          return neverSettles()
        },
      },
    }

    const originalFlushAll = store.flushAll.bind(store)
    let flushCalls = 0
    store.flushAll = async () => {
      flushCalls += 1
      timeline.push(`flushAll#${flushCalls}:start`)
      if (flushCalls === 1) {
        await originalFlushAll()
        timeline.push("flushAll#1:done")
        return
      }
      // Final post-timeout flush is also slow; shutdown must race a bounded deadline
      // instead of hanging on it indefinitely.
      await delay(5000)
      await originalFlushAll()
    }

    const started = performance.now()
    await manager.shutdown()
    const elapsedMs = performance.now() - started

    assert.ok(elapsedMs < SHUTDOWN_BUDGET_MS, `shutdown with hung cleanup took ${elapsedMs.toFixed(1)}ms (expected < ${SHUTDOWN_BUDGET_MS}ms)`)
    assert.ok(timeline.indexOf("flushAll#1:done") >= 0)
    assert.ok(timeline.indexOf("flushAll#1:done") < timeline.indexOf("fake-child.kill"))
    assert.ok(timeline.indexOf("flushAll#1:done") < timeline.indexOf("warm.killTree:start"))
    assert.ok(timeline.includes("active.cancel:start"))
    assert.ok(timeline.includes("active.close:start"))

    assert.equal(warmCleanupA, 1)
    assert.equal(runtimeA.warmAcp, undefined)
    assert.equal(runtimeB.acp, undefined)

    for (const taskId of [runningTask.id, approvalTask.id]) {
      const current = store.getTask(taskId)
      assert.equal(current.status, "interrupted", "shutdown must persist interrupted status before attempting kills")
      const unverified = current.events.filter((event) => event.data?.kind === "shutdown_unverified")
      assert.equal(unverified.length, 1, `${taskId} must record exactly one shutdown_unverified event on timeout`)
      assert.match(unverified[0].text, /清理未完全核实/)
      assert.equal(
        current.events.some((event) => event.data?.kind === "acp_warm_closed" || event.data?.kind === "kill_verified"),
        false,
        "timeout must not fabricate a verified cleanup event",
      )
    }
  } finally {
    await store?.releaseWriterLock?.().catch(() => undefined)
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
