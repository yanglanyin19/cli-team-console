import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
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

function makeTask(id, providerId, overrides = {}) {
  const now = new Date().toISOString()
  return {
    id,
    runId: `run-${id}`,
    sessionId: "session-circuit-test",
    threadId: id,
    providerId,
    providerName: providerId,
    title: `task ${id}`,
    prompt: "circuit test",
    mode: "read",
    model: "",
    reasoningEffort: "",
    contextWindow: "",
    status: "queued",
    createdAt: now,
    cwd: root,
    resumeMode: "none",
    skillIds: [],
    injectedSkills: [],
    events: [{ seq: 1, at: now, type: "status", role: "system", text: "queued" }],
    progress: { phase: "queued", label: "排队中" },
    dependsOn: [],
    order: 0,
    executionMode: "standalone",
    attempt: 1,
    ...overrides,
  }
}

function trip(breaker, providerId) {
  for (let i = 0; i < 5; i += 1) {
    const snap = breaker.recordFailure(providerId, { category: "process_error" })
    if (i < 4) assert.equal(snap.state, "closed", `failure ${i + 1} of 5 must not open circuit`)
  }
  assert.equal(breaker.check(providerId).state, "open")
}

test.before(async () => {
  bundleDir = await mkdtemp(path.join(os.tmpdir(), "ctc-circuit-bundle-"))
  await build({
    stdin: {
      loader: "ts",
      resolveDir: root,
      contents: [
        `export { CircuitBreaker, CircuitOpenError, isAttributableCircuitFailure } from ${JSON.stringify(abs("src/server/runtime/circuit-breaker.ts"))};`,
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

test("60s sliding window: 5 attributable failures within window open circuit with Chinese error and ISO retryAt", () => {
  let clock = 1_800_000_000_000
  const breaker = new mod.CircuitBreaker({ now: () => clock })

  // Old failures outside the 60s sliding window must expire.
  clock -= 61_000
  for (let i = 0; i < 4; i += 1) {
    breaker.recordFailure("p-slide", { category: "timeout" })
    clock += 200
  }
  clock += 61_000
  assert.equal(breaker.snapshot()["p-slide"]?.failures ?? 0, 0, "failures older than 60s are pruned")
  assert.equal(breaker.check("p-slide").state, "closed")

  // Now 5 fresh failures inside the window trip on exactly the 5th.
  trip(breaker, "p-slide")
  const decision = breaker.check("p-slide")
  assert.equal(decision.allowed, false)
  assert.equal(decision.ok, false)
  assert.equal(decision.state, "open")
  assert.match(decision.message, /熔断/, "open error message must be in Chinese")
  assert.ok(decision.retryAt, "retryAt must be present")
  assert.equal(new Date(decision.retryAt).toISOString(), decision.retryAt, "retryAt must be canonical ISO timestamp")

  assert.throws(
    () => breaker.assertAllowed("p-slide"),
    (err) => {
      assert.ok(err instanceof mod.CircuitOpenError)
      assert.equal(err.code, "provider_circuit_open")
      assert.match(err.message, /熔断/)
      assert.equal(new Date(err.retryAt).toISOString(), err.retryAt)
      return true
    },
  )
})

test("non-attributable failures (cancelled, approval rejection, parameter validation) never count", () => {
  const breaker = new mod.CircuitBreaker()
  const excluded = [
    "cancelled",
    "canceled",
    "abort",
    "approval_denied",
    "approval_rejected",
    "permission_denied",
    "permission_rejected",
    "invalid_param",
    "invalid_argument",
    "validation_error",
    "schema_error",
  ]
  for (const category of excluded) {
    assert.equal(mod.isAttributableCircuitFailure({ category }), false, `${category} must be non-attributable`)
    for (let i = 0; i < 8; i += 1) {
      const snap = breaker.recordFailure("p-exclude", { category })
      assert.equal(snap.state, "closed")
      assert.equal(snap.failureCount, 0, `${category} must not increment failure count`)
    }
  }
  assert.equal(mod.isAttributableCircuitFailure({ category: "rate_limit" }), true)
  assert.equal(mod.isAttributableCircuitFailure({ category: "process_error" }), true)
})

test("cooldown clamps retryAfterMs into [30_000, 600_000] ms", () => {
  for (const [retryAfterMs, expectedMs] of [
    [1, 30_000],
    [29_999, 30_000],
    [45_000, 45_000],
    [600_001, 600_000],
    [9_999_999, 600_000],
  ]) {
    let clock = 1_800_000_000_000
    const breaker = new mod.CircuitBreaker({ now: () => clock })
    for (let i = 0; i < 4; i += 1) breaker.recordFailure("p-cool", { category: "process_error" })
    const opened = breaker.recordFailure("p-cool", { category: "process_error", retryAfterMs })
    assert.equal(opened.state, "open")
    assert.equal(opened.retryAtMs - clock, expectedMs, `retryAfterMs=${retryAfterMs} should clamp to ${expectedMs}ms`)

    clock += expectedMs - 1
    assert.equal(breaker.check("p-cool").allowed, false, "still open 1ms before retryAt")
    clock += 1
    assert.equal(breaker.check("p-cool").state, "half-open", "reaches half-open at retryAt")
  }
})

test("half-open concurrency limit is exactly 1; success closes and clears window; failure reopens", () => {
  let clock = 1_800_000_000_000
  const breaker = new mod.CircuitBreaker({ now: () => clock })
  const p = "p-half"

  // Failure path: half-open probe failure returns to open and re-arms cooldown.
  for (let i = 0; i < 5; i += 1) breaker.recordFailure(p, { category: "process_error", retryAfterMs: 30_000 })
  clock += 30_000
  const probe1 = breaker.check(p)
  assert.equal(probe1.allowed, true)
  assert.equal(probe1.state, "half-open")
  assert.equal(probe1.probe, true)
  const probe2 = breaker.check(p)
  assert.equal(probe2.allowed, false, "second concurrent half-open probe must fast-fail")
  assert.equal(probe2.state, "half-open")
  assert.match(probe2.message, /半开试探中/)
  assert.ok(probe2.retryAt)
  assert.throws(() => breaker.assertAllowed(p), mod.CircuitOpenError)

  const reOpened = breaker.recordFailure(p, { category: "process_error", retryAfterMs: 30_000 })
  assert.equal(reOpened.state, "open")
  assert.equal(breaker.check(p).allowed, false)

  // Success path: next half-open probe succeeds -> closed and window cleared.
  clock += 30_000
  assert.equal(breaker.check(p).probe, true)
  assert.equal(breaker.check(p).allowed, false, "still only one concurrent probe")
  const closed = breaker.recordSuccess(p)
  assert.equal(closed.state, "closed")
  assert.equal(closed.failureCount, 0)
  for (let i = 0; i < 4; i += 1) {
    const snap = breaker.recordFailure(p, { category: "process_error" })
    assert.equal(snap.failureCount, i + 1, "cleared window starts counting from zero")
  }

  // recordSuccess in closed state also clears accumulated non-tripped failures.
  breaker.recordSuccess(p)
  assert.equal(breaker.snapshot()[p].failureCount, 0)
})

test("open state never silently switches provider in CircuitBreaker or TaskManager", async () => {
  let clock = 1_800_000_000_000
  const breaker = new mod.CircuitBreaker({ now: () => clock })
  for (let i = 0; i < 5; i += 1) breaker.recordFailure("antigravity", { category: "process_error", retryAfterMs: 60_000 })
  assert.equal(breaker.check("antigravity").allowed, false)
  assert.equal(breaker.check("opencode").allowed, true, "healthy provider stays closed independently")
  assert.equal(breaker.check("opencode").state, "closed")

  const temp = await mkdtemp(path.join(os.tmpdir(), "ctc-circuit-mgr-"))
  const store = new mod.Store(pathsFor(path.join(temp, "data")))
  await store.init()
  try {
    const providerIds = ["antigravity", "opencode"]
    for (const id of providerIds) {
      const provider = store.config.providers[id]
      provider.enabled = true
      provider.custom = {
        id,
        name: provider.name,
        executable: process.execPath,
        args: ["-e", "process.stdout.write('should-not-spawn')"],
        promptMode: "arg",
        outputFormat: "text",
        color: "#667788",
      }
      provider.model = ""
    }
    store.config.selectionMode = "manual"
    store.config.maxParallel = 2
    const taskId = "task-open-keep-provider"
    const queuedId = "task-open-queued"
    store.addTask(makeTask(taskId, "antigravity", { status: "failed", finishedAt: new Date().toISOString() }))
    store.addTask(makeTask(queuedId, "antigravity", { status: "queued" }))

    const health = { health: store.health, markAntigravitySandboxUnavailable() {}, probeProvider: async () => undefined }
    const manager = new mod.TaskManager(store, health, { circuitBreaker: breaker, startOrphanReaper: false })
    try {
      // Implicit follow-up on the open provider fails fast with CircuitOpenError instead of switching provider.
      await assert.rejects(
        manager.send(taskId, "继续但不得自动换 provider", { cwd: root, additionalDirectories: [], workspaceRoots: [root] }),
        (err) => {
          assert.ok(err instanceof mod.CircuitOpenError)
          assert.match(err.message, /熔断/)
          assert.ok(err.retryAt)
          return true
        },
      )
      assert.equal(store.getTask(taskId).providerId, "antigravity", "failed task must not be silently moved to another provider")
      assert.equal(store.listTasks().filter((t) => t.providerId === "opencode").length, 0, "no implicit fallback task created on opencode")

      // Queued tasks on the open provider fast-fail with retryAt and stay attributed to original provider.
      manager.pump()
      const queuedAfter = await manager.wait([queuedId], undefined, 5_000, "all")
      const failedQueued = queuedAfter.tasks.find((t) => t.id === queuedId)
      assert.equal(failedQueued.status, "failed", JSON.stringify(failedQueued))
      assert.equal(failedQueued.providerId, "antigravity")
      assert.match(failedQueued.error ?? "", /熔断/)
      assert.match(failedQueued.error ?? "", /retryAt=/)
    } finally {
      await manager.shutdown().catch(() => undefined)
    }
  } finally {
    await store.releaseWriterLock?.()
    await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined)
  }
})

test("CircuitBreaker peek/releaseProbe/timeout prevent half-open probe slot leaks (Qoder P1-1)", () => {
  let now = 10_000
  const breaker = new mod.CircuitBreaker({ threshold: 2, windowMs: 60_000, halfOpenProbeTimeoutMs: 5_000, now: () => now })
  breaker.recordFailure("qoder", { category: "process_error" })
  breaker.recordFailure("qoder", { category: "process_error" })
  assert.equal(breaker.snapshot().qoder.state, "open")

  // Advance past 30s cooldown to half-open.
  now += 31_000
  const peeked = breaker.peek("qoder")
  assert.equal(peeked.allowed, true)
  assert.equal(peeked.state, "half-open")
  assert.equal(breaker.snapshot().qoder.halfOpenInFlight, 0, "peek must not reserve probe slot")

  // Reserve slot, verify concurrent probe blocked, then releaseProbe (e.g. cancelled).
  assert.equal(breaker.check("qoder").allowed, true)
  assert.equal(breaker.check("qoder").allowed, false)
  breaker.releaseProbe("qoder")
  assert.equal(breaker.snapshot().qoder.halfOpenInFlight, 0)

  // Re-reserve and let probe time out without outcome -> auto-reclaimed.
  assert.equal(breaker.check("qoder").allowed, true)
  assert.equal(breaker.check("qoder").allowed, false)
  now += 5_001
  assert.equal(breaker.check("qoder").allowed, true, "stale half-open probe must auto-reclaim after timeout")
  assert.equal(breaker.recordSuccess("qoder").state, "closed")
})
