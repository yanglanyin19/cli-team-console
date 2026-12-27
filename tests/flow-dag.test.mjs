import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { installSessionNonce } from "./helpers/session.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const flowCli = path.join(root, "tests/fixtures/flow-cli.mjs")

const CORE_PROVIDER_IDS = ["claude", "codex", "codebuddy", "qwen", "doubao", "kimi", "stepcode", "opencode", "antigravity", "qoder"]

function disabledCore(exclude = []) {
  return Object.fromEntries(CORE_PROVIDER_IDS.filter((id) => !exclude.includes(id)).map((id) => [id, { enabled: false }]))
}

function createClient(temp, extraEnv = {}) {
  const child = spawn(process.execPath, [path.join(root, "dist/server.mjs")], {
    env: { ...process.env, CLI_TEAM_DATA_DIR: temp, ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
  })
  let buffer = ""
  let stderr = ""
  let sequence = 0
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
      if (message.id === undefined || !pending.has(message.id)) continue
      const entry = pending.get(message.id)
      pending.delete(message.id)
      clearTimeout(entry.timer)
      if (message.error) entry.reject(new Error(message.error.message))
      else entry.resolve(message.result)
    }
  })
  function rawRequest(method, params = {}, timeout = 30000) {
    const id = ++sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`${method} timed out: ${stderr.slice(-1500)}`))
      }, timeout)
      pending.set(id, { resolve, reject, timer })
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    })
  }
  const request = installSessionNonce(rawRequest)
  return { child, request }
}

async function initClient(client) {
  await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "flow-dag", version: "1.0.0" },
  })
  client.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)
}

async function closeClient(client) {
  await new Promise((resolve) => {
    if (client.child.exitCode !== null || client.child.signalCode !== null) return resolve()
    client.child.once("close", resolve)
    client.child.stdin.end()
    client.child.kill()
  })
}

function cleanup(temp) {
  return rm(temp, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
}

function flowProvider(id, fixtureArgs = []) {
  return {
    name: id,
    executable: process.execPath,
    enabled: true,
    model: "",
    color: "#123456",
    custom: {
      name: id,
      executable: process.execPath,
      args: [flowCli, ...fixtureArgs],
      promptMode: "arg",
      outputFormat: "ndjson",
      color: "#123456",
    },
  }
}

async function configure(client, providers, maxParallel = 3) {
  const configured = await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { maxParallel, providers: { ...disabledCore(), ...providers } } },
  })
  assert.equal(configured.isError, undefined, JSON.stringify(configured))
}

function delegate(client, args) {
  return client.request("tools/call", {
    name: "team_delegate",
    arguments: args,
    _meta: { "com.qoder/request-context-v1": { cwd: os.tmpdir(), additionalDirectories: [] } },
  })
}

async function snapshot(client) {
  return (await client.request("tools/call", { name: "team_snapshot", arguments: {} })).structuredContent
}

async function waitForRun(client, runId, timeout = 30000) {
  const waited = await client.request("tools/call", {
    name: "team_wait",
    arguments: { runId, timeoutMs: timeout },
  })
  assert.equal(waited.isError, undefined, JSON.stringify(waited))
  return waited.structuredContent
}

function readRecord(file) {
  return fs.readFileSync(file, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [kind, taskId, at] = line.split("\t")
      return { kind, taskId, at: Number(at) }
    })
}

/** Bundle a pure shared module so the tests exercise the real source. */
async function loadModule(temp, name, entry) {
  const { build } = await import("esbuild")
  const outfile = path.join(temp, `${name}.mjs`)
  await build({
    entryPoints: [path.join(root, entry)],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
  })
  return import(pathToFileURL(outfile).href)
}

// ---- pure DAG + projection ----

test("DAG helpers: serial chain layers, parallel fan-out, cycle rejection", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-dag-pure-"))
  t.after(() => cleanup(temp))
  const dag = await loadModule(temp, "task-dag", "src/shared/task-dag.ts")

  const serial = dag.layoutDag([
    { id: "a", dependsOn: [] },
    { id: "b", dependsOn: ["a"] },
    { id: "c", dependsOn: ["b"] },
  ])
  assert.deepEqual(serial.layers, [["a"], ["b"], ["c"]])
  assert.deepEqual(serial.implicitRoot, ["a"])
  assert.deepEqual(serial.cyclic, [])
  assert.deepEqual(serial.edges, [
    { from: "a", to: "b" },
    { from: "b", to: "c" },
  ])

  // Fan-out then fan-in: no dependency means the same layer, not a fake order.
  const parallel = dag.layoutDag([
    { id: "root", dependsOn: [] },
    { id: "x", dependsOn: ["root"] },
    { id: "y", dependsOn: ["root"] },
    { id: "join", dependsOn: ["x", "y"] },
  ])
  assert.deepEqual(parallel.layers, [["root"], ["x", "y"], ["join"]])

  const cyclic = dag.layoutDag([
    { id: "p", dependsOn: ["q"] },
    { id: "q", dependsOn: ["p"] },
  ])
  assert.deepEqual(cyclic.cyclic.sort(), ["p", "q"])

  // A cycle is rejected with a readable path, an acyclic graph is accepted.
  const graph = new Map([
    ["p", ["q"]],
    ["q", ["p"]],
  ])
  assert.throws(() => dag.assertAcyclic(graph), (error) => {
    assert.equal(error.name, "TaskDependencyCycleError")
    assert.match(error.message, /任务依赖成环/)
    assert.ok(error.cycle.length >= 3, error.message)
    return true
  })
  assert.equal(dag.detectCycle(new Map([["a", []], ["b", ["a"]]])), null)

  // Legacy values keep their compatibility defaults.
  assert.deepEqual(dag.normalizeDependsOn(undefined), [])
  assert.deepEqual(dag.normalizeDependsOn([" a ", "a", "", 3]), ["a"])
  assert.equal(dag.normalizeExecutionMode(undefined), "standalone")
  assert.equal(dag.normalizeExecutionMode("serial"), "serial")
  assert.equal(dag.normalizeAttempt(undefined), 1)
  assert.equal(dag.normalizeAttempt(0), 1)
})

test("legacy tasks without dependencies land in implicit_root and stay unlayered", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-dag-implicit-"))
  t.after(() => cleanup(temp))
  const projection = await loadModule(temp, "flow-projection", "src/shared/flow-projection.ts")

  const legacy = [
    { id: "t1", status: "succeeded", createdAt: "2026-01-01T00:00:00.000Z" },
    { id: "t2", status: "running", createdAt: "2026-01-01T00:00:01.000Z" },
  ]
  const dag = projection.dagProjection(legacy)
  assert.deepEqual(dag.implicitRoot, ["t1", "t2"])
  assert.deepEqual(dag.edges, [])
  assert.ok(dag.nodes.every((node) => node.lane === "implicit_root" && node.implicit))
  // Run order decides the order inside the lane; status never does.
  assert.deepEqual(dag.order, ["t1", "t2"])
  assert.deepEqual(projection.dagProjection(legacy, ["t2", "t1"]).order, ["t2", "t1"])

  // The legacy projection still sorts by status rank, which is exactly what
  // the DAG projection must not do.
  assert.deepEqual(projection.legacyStatusProjection(legacy).order, ["t2", "t1"])
})

test("shadow compare reports explainable differences and never rewrites facts", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-dag-shadow-"))
  t.after(() => cleanup(temp))
  const projection = await loadModule(temp, "flow-projection", "src/shared/flow-projection.ts")

  const tasks = [
    { id: "a", status: "succeeded", createdAt: "2026-01-01T00:00:00.000Z", order: 0, executionMode: "serial" },
    { id: "b", status: "failed", createdAt: "2026-01-01T00:00:01.000Z", order: 1, executionMode: "serial", dependsOn: ["a"], attempt: 2, blockedByUpstream: ["a"] },
  ]
  const before = JSON.stringify(tasks)
  const diagnostics = projection.buildFlowDiagnostics(tasks, ["a", "b"])
  assert.equal(JSON.stringify(tasks), before, "projections must not mutate task facts")

  assert.equal(diagnostics.equal, false)
  assert.equal(diagnostics.differenceCount, diagnostics.differences.length)
  assert.ok(diagnostics.differences.length > 0)
  for (const difference of diagnostics.differences) {
    assert.ok(difference.taskId, JSON.stringify(difference))
    assert.ok(["order", "lane", "edge", "blocked"].includes(difference.kind), difference.kind)
    assert.ok(difference.explanation && difference.explanation.length > 10, JSON.stringify(difference))
    assert.ok(difference.legacy && difference.dag, JSON.stringify(difference))
  }
  // The real dependency edge and the upstream block are both explained.
  assert.ok(diagnostics.differences.some((item) => item.kind === "edge" && item.dag === "a → b"))
  assert.ok(diagnostics.differences.some((item) => item.kind === "blocked" && item.taskId === "b"))
  assert.ok(diagnostics.differences.some((item) => item.kind === "lane" && item.dag === "layer:1"))

  // Two projections that agree produce no differences.
  const plain = [
    { id: "t1", status: "succeeded", createdAt: "2026-01-01T00:00:00.000Z" },
    { id: "t2", status: "succeeded", createdAt: "2026-01-01T00:00:01.000Z" },
  ]
  assert.deepEqual(projection.compareFlowProjections(
    projection.legacyStatusProjection(plain),
    projection.dagProjection(plain),
  ), [])
  assert.equal(projection.buildFlowDiagnostics(plain).equal, true)
})

// ---- server: real dependency persistence and scheduling ----

test("serial mode chains dependencies and executes strictly in order", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-dag-serial-"))
  const record = path.join(temp, "flow-record.txt")
  const client = createClient(temp, { CLI_TEAM_FLOW_RECORD: record })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await configure(client, { s_1: flowProvider("s_1", ["--sleep", "300"]) })

  const delegated = await delegate(client, {
    title: "串行链",
    executionMode: "serial",
    tasks: [
      { providerId: "s_1", title: "第一步", prompt: "step one" },
      { providerId: "s_1", title: "第二步", prompt: "step two" },
      { providerId: "s_1", title: "第三步", prompt: "step three" },
    ],
  })
  assert.equal(delegated.isError, undefined, JSON.stringify(delegated))
  const tasks = delegated.structuredContent.tasks
  assert.equal(delegated.structuredContent.run.executionMode, "serial")
  assert.deepEqual(tasks.map((task) => task.executionMode), ["serial", "serial", "serial"])
  assert.deepEqual(tasks.map((task) => task.order), [0, 1, 2])
  assert.deepEqual(tasks.map((task) => task.attempt), [1, 1, 1])
  assert.deepEqual(tasks[0].dependsOn, [])
  assert.deepEqual(tasks[1].dependsOn, [tasks[0].id])
  assert.deepEqual(tasks[2].dependsOn, [tasks[1].id])

  const waited = await waitForRun(client, delegated.structuredContent.run.id)
  assert.equal(waited.timedOut, false, JSON.stringify(waited))
  for (const task of waited.tasks) assert.equal(task.status, "succeeded", JSON.stringify(task))

  // No two serial tasks of the run ever overlapped, and the order is the
  // delegate order.
  const entries = readRecord(record)
  const span = (id) => ({
    start: entries.find((item) => item.taskId === id && item.kind === "start")?.at ?? 0,
    end: entries.find((item) => item.taskId === id && item.kind === "end")?.at ?? 0,
  })
  const spans = tasks.map((task) => span(task.id))
  assert.ok(spans.every((item) => item.start > 0 && item.end >= item.start), JSON.stringify(entries))
  for (let index = 1; index < spans.length; index += 1) {
    assert.ok(spans[index].start >= spans[index - 1].end, `task ${index} started before its upstream finished: ${JSON.stringify(spans)}`)
  }
})

test("parallel mode keeps tasks dependency-free and lets them overlap", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-dag-parallel-"))
  const record = path.join(temp, "flow-record.txt")
  const client = createClient(temp, { CLI_TEAM_FLOW_RECORD: record })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await configure(client, { p_1: flowProvider("p_1", ["--sleep", "400"]) }, 3)

  const delegated = await delegate(client, {
    title: "并行",
    executionMode: "parallel",
    tasks: [
      { providerId: "p_1", title: "A", prompt: "alpha" },
      { providerId: "p_1", title: "B", prompt: "beta" },
    ],
  })
  assert.equal(delegated.isError, undefined, JSON.stringify(delegated))
  const tasks = delegated.structuredContent.tasks
  assert.deepEqual(tasks.map((task) => task.executionMode), ["parallel", "parallel"])
  assert.deepEqual(tasks.map((task) => task.dependsOn), [[], []])

  const waited = await waitForRun(client, delegated.structuredContent.run.id)
  assert.equal(waited.timedOut, false, JSON.stringify(waited))
  for (const task of waited.tasks) assert.equal(task.status, "succeeded", JSON.stringify(task))

  const entries = readRecord(record)
  const started = tasks.map((task) => entries.find((item) => item.taskId === task.id && item.kind === "start")?.at ?? 0)
  const ended = tasks.map((task) => entries.find((item) => item.taskId === task.id && item.kind === "end")?.at ?? 0)
  assert.ok(started.every((value) => value > 0), JSON.stringify(entries))
  // Without dependencies both tasks run at the same time.
  assert.ok(Math.max(...started) < Math.min(...ended), `expected overlap: ${JSON.stringify({ started, ended })}`)
})

test("a cyclic dependency graph is rejected and nothing is persisted", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-dag-cycle-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await configure(client, { c_1: flowProvider("c_1") })

  const cyclic = await delegate(client, {
    title: "成环",
    tasks: [
      { providerId: "c_1", title: "A", prompt: "alpha", dependsOnIndexes: [1] },
      { providerId: "c_1", title: "B", prompt: "beta", dependsOnIndexes: [0] },
    ],
  })
  assert.equal(cyclic.isError, true, JSON.stringify(cyclic))
  assert.match(JSON.stringify(cyclic), /任务依赖成环/)

  const selfDep = await delegate(client, {
    tasks: [{ providerId: "c_1", title: "A", prompt: "alpha", dependsOnIndexes: [0] }],
  })
  assert.equal(selfDep.isError, true, JSON.stringify(selfDep))
  assert.match(JSON.stringify(selfDep), /不能依赖自身/)

  const unknown = await delegate(client, {
    tasks: [{ providerId: "c_1", title: "A", prompt: "alpha", dependsOnTaskIds: ["task_missing"] }],
  })
  assert.equal(unknown.isError, true, JSON.stringify(unknown))
  assert.match(JSON.stringify(unknown), /不存在的任务/)

  const outOfRange = await delegate(client, {
    tasks: [{ providerId: "c_1", title: "A", prompt: "alpha", dependsOnIndexes: [5] }],
  })
  assert.equal(outOfRange.isError, true, JSON.stringify(outOfRange))
  assert.match(JSON.stringify(outOfRange), /越界索引/)

  // A rejected batch leaves no task facts behind.
  const state = await snapshot(client)
  assert.deepEqual(state.tasks, [])
})

test("an upstream failure defaults to skip_continue: downstream runs with absence explanation while upstream stays failed", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-dag-skip-continue-"))
  const record = path.join(temp, "flow-record.txt")
  // Ensure env-level block override is not inherited into the default policy check.
  const client = createClient(temp, { CLI_TEAM_FLOW_RECORD: record, CLI_TEAM_UPSTREAM_FAILURE_POLICY: "" })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await configure(client, {
    b_ok: flowProvider("b_ok"),
    b_fail: flowProvider("b_fail", ["--fail"]),
  })

  const delegated = await delegate(client, {
    title: "上游失败默认缺席继续",
    tasks: [
      { providerId: "b_fail", title: "上游", prompt: "will fail" },
      { providerId: "b_ok", title: "下游", prompt: "continue with absent upstream", dependsOnIndexes: [0] },
    ],
  })
  assert.equal(delegated.isError, undefined, JSON.stringify(delegated))
  const [upstream, downstream] = delegated.structuredContent.tasks
  assert.deepEqual(downstream.dependsOn, [upstream.id])

  const waited = await waitForRun(client, delegated.structuredContent.run.id)
  assert.equal(waited.timedOut, false, JSON.stringify(waited))
  const byId = new Map(waited.tasks.map((task) => [task.id, task]))
  const upstreamAfter = byId.get(upstream.id)
  assert.equal(upstreamAfter.status, "failed", JSON.stringify(upstreamAfter))

  const continued = byId.get(downstream.id)
  assert.equal(continued.status, "succeeded", JSON.stringify(continued))
  assert.equal(continued.blockedByUpstream?.length ?? 0, 0, "skip_continue downstream is not marked blocked_by_upstream")

  // Downstream must carry an explicit absence notice for manual takeover and receive upstream context blocks.
  const skipEvent = (continued.events ?? []).find((item) => item.data?.kind === "upstream_skip_continue")
  assert.ok(skipEvent, `missing upstream_skip_continue event: ${JSON.stringify(continued.events)}`)
  assert.deepEqual(skipEvent.data.upstreamIds, [upstream.id])
  assert.equal(skipEvent.data.manualTakeoverAvailable, true)
  assert.match(skipEvent.text, /上游成员未成功或缺席/)
  assert.match(continued.result ?? "", /team-readonly-context/, `upstream summary context must reach downstream prompt: ${continued.result}`)

  // Downstream actually started only after the failing upstream finished.
  const entries = readRecord(record)
  const upStart = entries.find((item) => item.taskId === upstream.id && item.kind === "start")
  const upEnd = entries.find((item) => item.taskId === upstream.id && item.kind === "end")
  const downStart = entries.find((item) => item.taskId === downstream.id && item.kind === "start")
  const downEnd = entries.find((item) => item.taskId === downstream.id && item.kind === "end")
  assert.ok(upStart && upEnd && downStart && downEnd, `expected lifecycle records for both tasks: ${JSON.stringify(entries)}`)
  assert.ok(downStart.at >= upEnd.at, `downstream start (${downStart.at}) must not precede upstream failure end (${upEnd.at})`)
  assert.ok(upStart.at <= upEnd.at)

  // Task facts are already terminal at team_wait return; run.status is recomputed right after
  // updateTask's flush in task-headless.ts and must converge within a bounded window (no run deadlock).
  const convergeStart = Date.now()
  let state
  let run
  while (Date.now() - convergeStart < 3_000) {
    state = await snapshot(client)
    run = state.runs.find((item) => item.id === delegated.structuredContent.run.id)
    if (run && run.status !== "running") break
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  const convergeMs = Date.now() - convergeStart
  // Run still reflects the failed upstream fact (for manual takeover), while downstream completed.
  assert.notEqual(run?.status, "running", `run.status must converge after tasks reached terminal state (lag=${convergeMs}ms)`)
  assert.equal(run?.status, "failed", JSON.stringify(run))
  console.log(`[flow-dag] skip_continue tasks terminal immediately; run.status converged to failed in ${convergeMs}ms`)
  assert.equal(state.flowDiagnostics.differences.every((item) => !!item.explanation), true)
  assert.equal(state.flowDiagnostics.differences.some((item) => item.kind === "blocked" && item.taskId === downstream.id), false)
})

test("a legacy delegate call stays standalone and a new task can depend on an existing one", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-dag-legacy-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await configure(client, { l_1: flowProvider("l_1") })

  const first = await delegate(client, {
    title: "历史派发",
    tasks: [{ providerId: "l_1", title: "无依赖", prompt: "legacy" }],
  })
  assert.equal(first.isError, undefined, JSON.stringify(first))
  const legacyTask = first.structuredContent.tasks[0]
  assert.deepEqual(legacyTask.dependsOn, [])
  assert.equal(legacyTask.executionMode, "standalone")
  assert.equal(legacyTask.attempt, 1)
  assert.equal(legacyTask.order, 0)
  assert.equal(first.structuredContent.run.executionMode, "standalone")

  const waited = await waitForRun(client, first.structuredContent.run.id)
  assert.equal(waited.tasks[0].status, "succeeded", JSON.stringify(waited.tasks[0]))

  const second = await delegate(client, {
    title: "依赖已有任务",
    tasks: [{ providerId: "l_1", title: "后继", prompt: "follow up", dependsOnTaskIds: [legacyTask.id] }],
  })
  assert.equal(second.isError, undefined, JSON.stringify(second))
  assert.deepEqual(second.structuredContent.tasks[0].dependsOn, [legacyTask.id])

  const secondWaited = await waitForRun(client, second.structuredContent.run.id)
  assert.equal(secondWaited.tasks[0].status, "succeeded", JSON.stringify(secondWaited.tasks[0]))

  // The read path exposes both projections' differences without touching facts.
  const state = await snapshot(client)
  assert.ok(state.flowDiagnostics, "snapshot must carry the read-only shadow compare")
  assert.equal(state.flowDiagnostics.equal, state.flowDiagnostics.differenceCount === 0)
  assert.equal(state.flowDiagnostics.differences.length, state.flowDiagnostics.differenceCount)
  for (const difference of state.flowDiagnostics.differences) {
    assert.ok(difference.explanation, JSON.stringify(difference))
  }
  const persisted = state.tasks.find((task) => task.id === legacyTask.id)
  assert.deepEqual(persisted.dependsOn, [], "projections must not write dependency facts")
})
