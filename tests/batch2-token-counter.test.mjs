/**
 * S2-3 streaming token counter contract tests.
 *
 * Covers:
 * - real-machine fixtures (qoder / codebuddy / opencode) parsed through the
 *   adapters into UsageAccumulator with verified status and 0% reconcile error
 * - multi-attempt / invocation isolation and duplicate-frame dedupe
 * - reconcile warning when terminal summary differs from stream by > 2%
 * - cancelled / failed / incomplete streams stay partial
 * - doubao and unverified CLIs stay unreported
 * - ACP feeds only turnUsage into the accumulator (never contextUsage)
 * - cacheHitRate formula
 * - intermediate in-memory update + 200ms debounce persist without revision
 *   bump; terminal state bumps revision
 * - legacy tasks without `usage` stay undefined in the store
 * - no provider history-log scanning or char/byte estimation in usage modules
 */
import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
let tmp
let usageMod
let adaptersMod
let runtimeMod

function providerStub(id, extra = {}) {
  return {
    id,
    name: id,
    executable: id,
    enabled: true,
    model: "",
    color: "#22c55e",
    installUrl: "",
    homepageUrl: "",
    updateUrl: "",
    commands: { version: [], auth: [], install: [], update: [], checkUpdate: [], quota: [] },
    ...extra,
  }
}

async function bundleOut(name, entry, outDir) {
  const outfile = path.join(outDir, `${name}.mjs`)
  await build({
    entryPoints: [path.join(root, entry)],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    sourcemap: false,
    logLevel: "error",
  })
  return outfile
}

test.before(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "ctc-batch2-token-"))
  const out = path.join(tmp, "out")
  await mkdir(out, { recursive: true })
  usageMod = await import(pathToFileURL(await bundleOut("usage", "src/shared/usage.ts", out)).href)
  adaptersMod = await import(pathToFileURL(await bundleOut("adapters", "src/server/adapters.ts", out)).href)
  const entry = path.join(tmp, "runtime-entry.mjs")
  await writeFile(
    entry,
    [
      `export { TaskManager } from ${JSON.stringify(path.join(root, "src/server/tasks.ts").replace(/\\/g, "/"))};`,
      `export { Store } from ${JSON.stringify(path.join(root, "src/server/store.ts").replace(/\\/g, "/"))};`,
    ].join("\n"),
  )
  const runtimeOut = path.join(out, "runtime.mjs")
  const res = await build({
    entryPoints: [entry],
    outfile: runtimeOut,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    logLevel: "error",
  })
  assert.ok(res.errors.length === 0)
  runtimeMod = await import(pathToFileURL(runtimeOut).href)
})

test.after(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }).catch(() => {})
})

async function parseFixture(provider, options = {}) {
  const attempt = options.attempt ?? 1
  const invocationId = options.invocationId ?? `${provider}-inv-1`
  const adapter = adaptersMod.adapterFor(providerStub(provider))
  const state = adaptersMod.createParseState({ attempt, invocationId })
  const text = await readFile(path.join(root, "tests/fixtures/usage", `${provider}.jsonl`), "utf8")
  for (const line of text.split(/\r?\n/).filter((line) => line.trim())) {
    adapter.parseLine(line, state)
  }
  return { adapter, state, lines: text.split(/\r?\n/).filter((line) => line.trim()) }
}

function accumulatorFor(provider, samples) {
  const acc = new usageMod.UsageAccumulator({ providerId: provider })
  for (const sample of samples) acc.add(sample)
  return acc
}

test("R1 fixtures: qoder/codebuddy/opencode normalize to verified with 0% reconcile error", async () => {
  // qoder: result.usage is all zero integers in the sanitized capture.
  const qoder = await parseFixture("qoder")
  const qoderAcc = accumulatorFor("qoder", qoder.state.usageSamples)
  const qoderSummary = qoderAcc.finalize("completed")
  assert.equal(qoder.state.sawResult, true)
  assert.equal(qoderSummary.status, "verified")
  assert.equal(qoderSummary.input, 0)
  assert.equal(qoderSummary.cacheRead, 0)
  assert.equal(qoderSummary.cacheCreation, 0)
  assert.equal(qoderSummary.output, 0)
  assert.equal(qoderSummary.cacheHitRate, null)
  assert.equal(qoderSummary.reconcileWarning, undefined)
  const qoderResultLine = JSON.parse(qoder.lines.find((line) => JSON.parse(line).type === "result"))
  assert.equal(qoderSummary.input, qoderResultLine.usage.input_tokens)
  assert.equal(qoderSummary.output, qoderResultLine.usage.output_tokens)
  assert.equal(qoderSummary.cacheRead, qoderResultLine.usage.cache_read_input_tokens)
  assert.equal(qoderSummary.cacheCreation, qoderResultLine.usage.cache_creation_input_tokens)

  // codebuddy: system.usage_update total.usage / assistant.message.usage / result.usage.
  const codebuddy = await parseFixture("codebuddy")
  assert.ok(codebuddy.state.usageSamples.length >= 3, "codebuddy emits stream usage samples")
  const codebuddyAcc = accumulatorFor("codebuddy", codebuddy.state.usageSamples)
  const codebuddySummary = codebuddyAcc.finalize("completed")
  assert.equal(codebuddySummary.status, "verified")
  assert.equal(codebuddySummary.input, 28577)
  assert.equal(codebuddySummary.output, 19)
  assert.equal(codebuddySummary.cacheRead, 1024)
  assert.equal(codebuddySummary.cacheCreation, 0)
  assert.equal(codebuddySummary.reconcileWarning, undefined)
  assert.ok(Math.abs(codebuddySummary.cacheHitRate - 1024 / (28577 + 1024 + 0)) < 1e-12)
  const codebuddyResultLine = JSON.parse(codebuddy.lines.find((line) => JSON.parse(line).type === "result"))
  assert.equal(codebuddySummary.input, codebuddyResultLine.usage.input_tokens)
  assert.equal(codebuddySummary.output, codebuddyResultLine.usage.output_tokens)
  assert.equal(codebuddySummary.cacheRead, codebuddyResultLine.usage.cache_read_input_tokens)
  assert.equal(codebuddySummary.cacheCreation, codebuddyResultLine.usage.cache_creation_input_tokens)

  // opencode: no result line; complete step_finish cumulative is terminal.
  const opencode = await parseFixture("opencode")
  assert.equal(opencode.state.lastAssistantText, "OK")
  assert.ok(opencode.state.usageSamples.length >= 1)
  const opencodeAcc = accumulatorFor("opencode", opencode.state.usageSamples)
  const opencodeSummary = opencodeAcc.finalize("completed")
  assert.equal(opencodeSummary.status, "verified")
  assert.equal(opencodeSummary.input, 3402)
  assert.equal(opencodeSummary.output, 3)
  assert.equal(opencodeSummary.cacheRead, 1536)
  assert.equal(opencodeSummary.cacheCreation, 0)
  assert.equal(opencodeSummary.reasoning, 0)
  assert.equal(opencodeSummary.reconcileWarning, undefined)
  assert.ok(Math.abs(opencodeSummary.cacheHitRate - 1536 / (3402 + 1536 + 0)) < 1e-12)
})

test("UsageAccumulator isolates (attempt, invocationId) and deduplicates repeated frames", () => {
  // Repeated cumulative frames for one invocation do not stack.
  const cumulativeAcc = new usageMod.UsageAccumulator({ providerId: "qoder" })
  const cumulative = {
    attempt: 1,
    invocationId: "inv-a",
    providerId: "qoder",
    source: "assistant.message.usage",
    kind: "cumulative",
    input: 100,
    cacheRead: 10,
    cacheCreation: 0,
    output: 20,
  }
  cumulativeAcc.add(cumulative)
  cumulativeAcc.add({ ...cumulative })
  assert.equal(cumulativeAcc.snapshot().input, 100)
  assert.equal(cumulativeAcc.snapshot().output, 20)

  // Newer cumulative frame replaces the previous snapshot on the same group.
  cumulativeAcc.add({ ...cumulative, input: 140, output: 25 })
  assert.equal(cumulativeAcc.snapshot().input, 140)
  assert.equal(cumulativeAcc.snapshot().output, 25)

  // Final frame settles the same group to the reported total.
  cumulativeAcc.add({ ...cumulative, kind: "final", input: 140, output: 25 })
  const summaryA = cumulativeAcc.finalize("completed")
  assert.equal(summaryA.status, "verified")
  assert.equal(summaryA.input, 140)
  assert.equal(summaryA.output, 25)

  // Another attempt is isolated and adds to the total instead of overwriting it.
  cumulativeAcc.add({
    attempt: 2,
    invocationId: "inv-b",
    providerId: "qoder",
    source: "result.usage",
    kind: "final",
    input: 200,
    cacheRead: 20,
    cacheCreation: 0,
    output: 30,
  })
  const summaryB = cumulativeAcc.finalize("completed")
  assert.equal(summaryB.status, "verified")
  assert.equal(summaryB.input, 340)
  assert.equal(summaryB.cacheRead, 30)
  assert.equal(summaryB.output, 55)

  // Duplicate delta frames are deduplicated; distinct deltas accumulate.
  const deltaAcc = new usageMod.UsageAccumulator({ providerId: "opencode" })
  const delta = {
    attempt: 1,
    invocationId: "step-inv",
    providerId: "opencode",
    source: "step_finish.part.tokens",
    kind: "delta",
    input: 50,
    cacheRead: 0,
    cacheCreation: 0,
    output: 5,
  }
  deltaAcc.add(delta)
  deltaAcc.add({ ...delta })
  assert.equal(deltaAcc.snapshot().input, 50)
  deltaAcc.add({ ...delta, input: 60, output: 7 })
  const deltaSummary = deltaAcc.finalize("completed")
  assert.equal(deltaSummary.status, "verified")
  assert.equal(deltaSummary.input, 110)
  assert.equal(deltaSummary.output, 12)
})

test("reconcile > 2% records reconcileWarning without averaging or fabricating", () => {
  const acc = new usageMod.UsageAccumulator({ providerId: "qoder" })
  acc.add({
    attempt: 1,
    invocationId: "inv-reconcile",
    providerId: "qoder",
    source: "assistant.message.usage",
    kind: "cumulative",
    input: 1000,
    cacheRead: 0,
    cacheCreation: 0,
    output: 100,
  })
  acc.add({
    attempt: 1,
    invocationId: "inv-reconcile",
    providerId: "qoder",
    source: "result.usage",
    kind: "final",
    input: 1200,
    cacheRead: 0,
    cacheCreation: 0,
    output: 100,
  })
  const summary = acc.finalize("completed")
  assert.equal(summary.input, 1200, "terminal summary wins; never averaged with stream")
  assert.equal(summary.output, 100)
  assert.equal(summary.status, "partial")
  assert.equal(typeof summary.reconcileWarning, "string")
  assert.match(summary.reconcileWarning, /2%|终态/)
})

test("cancelled/failed runs without terminal summary stay partial", async () => {
  // codebuddy fixture with result lines removed: stream usage exists, no final.
  const codebuddy = await parseFixture("codebuddy")
  const withoutResult = codebuddy.state.usageSamples.filter((sample) => sample.kind !== "final")
  assert.ok(withoutResult.length >= 2)
  const cancelled = accumulatorFor("codebuddy", withoutResult).finalize("cancelled")
  assert.equal(cancelled.status, "partial")
  assert.equal(cancelled.input, 28577)
  assert.equal(cancelled.output, 19)

  const failed = accumulatorFor("codebuddy", withoutResult).finalize("failed")
  assert.equal(failed.status, "partial")
  assert.equal(failed.input, 28577)

  // OpenCode step_finish only verifies when the run completed normally.
  const opencode = await parseFixture("opencode")
  const opencodeCancelled = accumulatorFor("opencode", opencode.state.usageSamples).finalize("cancelled")
  assert.equal(opencodeCancelled.status, "partial")
  assert.equal(opencodeCancelled.input, 3402)
})

test("doubao and unverified CLIs remain unreported", async () => {
  const doubao = await parseFixture("doubao")
  assert.equal(doubao.state.usageSamples.length, 0, "doubao never guesses usage fields")
  const doubaoSummary = accumulatorFor("doubao", doubao.state.usageSamples).finalize("completed")
  assert.equal(doubaoSummary.status, "unreported")
  assert.equal(doubaoSummary.input, 0)
  assert.equal(doubaoSummary.output, 0)
  assert.equal(doubaoSummary.cacheHitRate, null)

  // Unverified provider stays unreported even if a sample is manually supplied.
  const unverified = new usageMod.UsageAccumulator({ providerId: "qwen" })
  unverified.add({
    attempt: 1,
    invocationId: "qwen-inv",
    providerId: "qwen",
    source: "result.usage",
    kind: "final",
    input: 10,
    cacheRead: 0,
    cacheCreation: 0,
    output: 5,
  })
  const unverifiedSummary = unverified.finalize("completed")
  assert.equal(unverifiedSummary.status, "unreported")
})

test("cacheHitRate formula excludes reasoning and returns null for zero denominator", () => {
  assert.equal(usageMod.computeCacheHitRate(100, 50, 50), 0.25)
  assert.equal(usageMod.computeCacheHitRate(0, 0, 0), null)
  assert.equal(usageMod.computeCacheHitRate(0, 75, 25), 0.75)
  const acc = new usageMod.UsageAccumulator({ providerId: "opencode" })
  acc.add({
    attempt: 1,
    invocationId: "rate",
    providerId: "opencode",
    source: "step_finish.part.tokens",
    kind: "delta",
    input: 200,
    cacheRead: 100,
    cacheCreation: 100,
    output: 25,
    reasoning: 30,
  })
  const summary = acc.finalize("completed")
  assert.equal(summary.cacheHitRate, 0.25)
  assert.equal(summary.output, 25, "reasoning is kept separate from output")
  assert.equal(summary.reasoning, 30)
})

function makeStorePaths(dataDir) {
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

function minimalTask(id, overrides = {}) {
  return {
    id,
    runId: "r1",
    providerId: "qoder",
    providerName: "Qoder",
    title: "token counter",
    prompt: "reply with exactly OK",
    mode: "read",
    model: "",
    status: "queued",
    createdAt: new Date().toISOString(),
    cwd: tmp,
    resumeMode: "none",
    skillIds: [],
    injectedSkills: [],
    events: [],
    progress: { phase: "queued", label: "" },
    dependsOn: [],
    executionMode: "standalone",
    attempt: 1,
    ...overrides,
  }
}

test("intermediate usage updates memory immediately, debounce-persist without revision bump; terminal bumps", async () => {
  const dataDir = await mkdtemp(path.join(tmp, "store-usage-"))
  const store = new runtimeMod.Store(makeStorePaths(dataDir))
  await store.init()
  try {
    store.addTask(minimalTask("t_usage"))
    const revisionAfterAdd = store.revision
    const partialAcc = new usageMod.UsageAccumulator({ providerId: "qoder" })
    partialAcc.add({
      attempt: 1,
      invocationId: "inv-mid",
      providerId: "qoder",
      source: "assistant.message.usage",
      kind: "cumulative",
      input: 1000,
      cacheRead: 100,
      cacheCreation: 0,
      output: 50,
    })
    const partial = partialAcc.snapshot()
    assert.equal(partial.status, "partial")
    store.updateTaskUsageDebounced("t_usage", partial)
    store.updateTaskUsageDebounced("t_usage", partial)
    assert.equal(store.getTask("t_usage").usage.status, "partial", "memory updated synchronously")
    assert.equal(store.getTask("t_usage").usage.input, 1000)
    assert.equal(store.revision, revisionAfterAdd, "intermediate usage must not bump store revision")

    // 200ms debounce persistence writes task JSON without changing revision.
    await new Promise((resolve) => setTimeout(resolve, 350))
    const persisted = JSON.parse(await readFile(path.join(dataDir, "tasks", "t_usage.json"), "utf8"))
    assert.equal(persisted.usage.status, "partial")
    assert.equal(persisted.usage.input, 1000)
    assert.equal(store.revision, revisionAfterAdd, "debounced persist must not bump store revision")

    // Terminal finalize uses updateTask(..., true) which bumps revision.
    const finalized = usageMod.normalizeTaskUsage({
      ...partial,
      status: "verified",
      reconcileWarning: undefined,
    })
    await store.updateTask(
      "t_usage",
      (current) => {
        current.status = "succeeded"
        current.usage = finalized
      },
      true,
    )
    assert.ok(store.revision > revisionAfterAdd, "terminal state must bump revision")
    assert.equal(store.getTask("t_usage").usage.status, "verified")
    const persistedFinal = JSON.parse(await readFile(path.join(dataDir, "tasks", "t_usage.json"), "utf8"))
    assert.equal(persistedFinal.usage.status, "verified")
  } finally {
    await store.flushAll().catch(() => undefined)
    await store.releaseWriterLock().catch(() => undefined)
  }
})

test("legacy task records without usage stay undefined after normalize (no fake zeros)", async () => {
  const dataDir = await mkdtemp(path.join(tmp, "store-legacy-"))
  await mkdir(path.join(dataDir, "tasks"), { recursive: true })
  const legacyRaw = minimalTask("legacy_task", { status: "succeeded" })
  delete legacyRaw.usage
  await writeFile(path.join(dataDir, "tasks", "legacy_task.json"), JSON.stringify(legacyRaw))
  const store = new runtimeMod.Store(makeStorePaths(dataDir))
  await store.init()
  try {
    const loaded = store.getTask("legacy_task")
    assert.ok(loaded)
    assert.equal("usage" in loaded, false)
    assert.equal(loaded.usage, undefined)
  } finally {
    await store.releaseWriterLock().catch(() => undefined)
  }
})

test("round-trip store normalization keeps valid usage summary fields", () => {
  const normalized = usageMod.normalizeTaskUsage({
    status: "verified",
    providerId: "codebuddy",
    input: 28577,
    cacheRead: 1024,
    cacheCreation: 0,
    output: 19,
    cacheHitRate: 1024 / (28577 + 1024),
    sources: ["result.usage"],
    updatedAt: "2026-12-18T00:00:00.000Z",
  })
  assert.ok(normalized)
  assert.equal(normalized.status, "verified")
  assert.equal(normalized.input, 28577)
  assert.equal(normalized.cacheRead, 1024)
  assert.equal(normalized.cacheCreation, 0)
  assert.equal(normalized.output, 19)
  assert.equal(usageMod.normalizeTaskUsage(undefined), undefined)
  assert.equal(usageMod.normalizeTaskUsage({ status: "bogus" }), undefined)
})

test("usage modules contain no history-log scanning or char/byte estimation logic", async () => {
  const files = [
    "src/shared/usage.ts",
    "src/server/adapters/common.ts",
    "src/server/adapters/qoder.ts",
    "src/server/adapters/codebuddy.ts",
    "src/server/adapters/opencode.ts",
    "src/server/adapters/doubao.ts",
    "src/server/task-headless.ts",
    "src/server/task-acp.ts",
    "src/server/task-execution.ts",
  ]
  const forbidden = [
    /\.claude[\\/]+projects/i,
    /\.codex[\\/]+sessions/i,
    /\.local[\\/]+share[\\/]+opencode/i,
    /scanHistory|historyLogs?|scanExternalLogs/i,
    /estimateTokens|estimateUsage|charCount\s*\/\s*[34]/i,
  ]
  for (const relative of files) {
    const source = await readFile(path.join(root, relative), "utf8")
    for (const pattern of forbidden) {
      assert.doesNotMatch(source, pattern, `${relative} matches forbidden pattern ${pattern}`)
    }
  }
  const headless = await readFile(path.join(root, "src/server/task-headless.ts"), "utf8")
  assert.match(headless, /drainUsageSamples/)
  assert.match(headless, /usageAccumulator\.add\(/)
  assert.match(headless, /updateTaskUsageDebounced/)
  // Usage frames are drained from parse state before event handling/coalescing.
  assert.ok(
    headless.indexOf("drainUsageSamples()") < headless.indexOf("handleEvent(events)"),
    "usage samples must bypass event handling/coalescing",
  )
  const acp = await readFile(path.join(root, "src/server/task-acp.ts"), "utf8")
  assert.match(acp, /usageSampleFromAcpTurnUsage/)
  assert.match(acp, /usageKind: "context"/)
})

// ---- ACP channel: only turnUsage enters usage accumulator --------------------

async function createAcpLauncher(dir) {
  const fixture = path.join(root, "tests/fixtures/antigravity-acp-cli.mjs")
  const target = path.join(dir, "agy-fixture")
  if (process.platform === "win32") {
    const shim = `${target}.cmd`
    await writeFile(shim, `@echo off\r\n"${process.execPath}" "${fixture}" %*\r\n`)
    return shim
  }
  await writeFile(target, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, { mode: 0o755 })
  return target
}

async function waitForTask(predicate, timeoutMs = 30_000, label = "task") {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = await predicate()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  throw new Error(`${label} timed out after ${timeoutMs}ms`)
}

test("ACP task counts only turnUsage and never mixes contextUsage into task.usage", { timeout: 60_000 }, async (t) => {
  const prevTransport = process.env.CLI_TEAM_AGY_ACP_TRANSPORT
  const prevScenario = process.env.CLI_TEAM_ACP_SCENARIO
  const prevIdle = process.env.CLI_TEAM_ACP_IDLE_TIMEOUT_MS
  process.env.CLI_TEAM_AGY_ACP_TRANSPORT = "1"
  process.env.CLI_TEAM_ACP_SCENARIO = "usage-mix"
  delete process.env.CLI_TEAM_ACP_IDLE_TIMEOUT_MS
  t.after(() => {
    if (prevTransport === undefined) delete process.env.CLI_TEAM_AGY_ACP_TRANSPORT
    else process.env.CLI_TEAM_AGY_ACP_TRANSPORT = prevTransport
    if (prevScenario === undefined) delete process.env.CLI_TEAM_ACP_SCENARIO
    else process.env.CLI_TEAM_ACP_SCENARIO = prevScenario
    if (prevIdle === undefined) delete process.env.CLI_TEAM_ACP_IDLE_TIMEOUT_MS
    else process.env.CLI_TEAM_ACP_IDLE_TIMEOUT_MS = prevIdle
  })

  const dir = await mkdtemp(path.join(tmp, "acp-usage-"))
  const repo = path.join(dir, "repo")
  const data = path.join(dir, "data")
  await mkdir(repo, { recursive: true })
  await mkdir(data, { recursive: true })
  const executable = await createAcpLauncher(dir)
  const store = new runtimeMod.Store(makeStorePaths(data))
  await store.init()
  const provider = store.config.providers.antigravity
  provider.enabled = true
  provider.executable = executable
  provider.custom = undefined
  provider.model = ""
  provider.commands = { ...provider.commands, models: [] }
  provider.permissionPolicy = { profile: "scoped" }
  store.config.selectionMode = "manual"
  store.config.maxParallel = 1
  store.config.maxParallelPerProvider = 1
  const health = {
    health: store.health,
    markAntigravitySandboxUnavailable() {},
    probeProvider: async () => undefined,
  }
  const manager = new runtimeMod.TaskManager(store, health)
  t.after(async () => {
    await manager.shutdown().catch(() => undefined)
    await store.releaseWriterLock().catch(() => undefined)
  })
  const context = { cwd: repo, additionalDirectories: [], workspaceRoots: [repo] }
  const delegated = await manager.delegate(
    {
      executionMode: "standalone",
      tasks: [{ providerId: "antigravity", title: "usage mix", prompt: "mix usage", mode: "read", worktree: false }],
    },
    context,
  )
  const taskId = delegated.tasks[0].id
  const task = await waitForTask(() => {
    const current = store.getTask(taskId)
    return current?.status === "succeeded" ? current : null
  }, 30_000, "usage-mix task")

  const resultEvent = (task.events ?? []).find((event) => event.type === "result")
  assert.ok(resultEvent, "ACP task must append a result event")
  const contextUsage = resultEvent.data?.contextUsage
  const turnUsage = resultEvent.data?.turnUsage
  assert.equal(contextUsage?.used, 12)
  assert.equal(contextUsage?.size, 100)
  assert.equal(turnUsage?.inputTokens, 120)
  assert.equal(turnUsage?.outputTokens, 30)

  assert.ok(task.usage, "ACP task must persist task.usage")
  assert.equal(task.usage.input, 120, "turn input tokens counted")
  assert.equal(task.usage.output, 30, "turn output tokens counted")
  assert.equal(task.usage.cacheRead, 0)
  assert.equal(task.usage.cacheCreation, 0)
  assert.notEqual(task.usage.input, 12, "context used must never leak into token counters")
  assert.notEqual(task.usage.output, 100, "context size must never leak into token counters")
  assert.equal("used" in task.usage, false)
  assert.equal("size" in task.usage, false)
  assert.equal(task.usage.status, "unreported", "antigravity has no real-machine usage fixture yet")
})
