import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { installSessionNonce } from "./helpers/session.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const promptDumpCli = path.join(root, "tests/fixtures/prompt-dump-cli.mjs")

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
    clientInfo: { name: "feature-switches", version: "1.0.0" },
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

function customProvider(id, fixture) {
  return {
    name: id,
    executable: process.execPath,
    enabled: true,
    model: "",
    color: "#123456",
    custom: {
      name: id,
      executable: process.execPath,
      args: [fixture],
      promptMode: "arg",
      outputFormat: "ndjson",
      color: "#123456",
    },
  }
}

async function configure(client, patch) {
  const configured = await client.request("tools/call", { name: "team_config_set", arguments: { patch } })
  assert.equal(configured.isError, undefined, JSON.stringify(configured))
}

function delegate(client, args) {
  return client.request("tools/call", {
    name: "team_delegate",
    arguments: args,
    _meta: { "com.qoder/request-context-v1": { cwd: root, additionalDirectories: [] } },
  })
}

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

// ---- pure: switch registry ----

test("every switch is declared with an env var, a default and a label", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-switch-registry-"))
  t.after(() => cleanup(temp))
  const features = await loadModule(temp, "features", "src/shared/features.ts")

  const names = features.FEATURE_SWITCHES.map((entry) => entry.name)
  assert.deepEqual(names, [
    "antigravityAcpTransport",
    "doubaoAcpTransport",
    "taskWatchdog",
    "wslCliBridge",
    "mergeWorktreeReview",
    "opencodeDaemonPool",
  ])
  assert.equal(features.DEFAULT_FEATURE_FLAGS.antigravityAcpTransport, false)
  assert.equal(features.DEFAULT_FEATURE_FLAGS.doubaoAcpTransport, false)
  assert.equal(features.DEFAULT_FEATURE_FLAGS.wslCliBridge, false)
  assert.equal(features.DEFAULT_FEATURE_FLAGS.mergeWorktreeReview, false)
  assert.equal(features.DEFAULT_FEATURE_FLAGS.taskWatchdog, true)
  assert.equal(features.DEFAULT_FEATURE_FLAGS.opencodeDaemonPool, false)
  assert.equal(features.featureSwitch("opencodeDaemonPool").tier, "internal")
  for (const entry of features.FEATURE_SWITCHES) {
    assert.match(entry.env, /^CLI_TEAM_[A-Z_]+$/)
    assert.ok(entry.label.length > 0 && entry.description.length > 0)
  }

  // Only an explicit off value disables a switch.
  assert.equal(features.switchEnabled(undefined), true)
  assert.equal(features.switchEnabled("1"), true)
  assert.equal(features.switchEnabled("0"), false)
  assert.equal(features.switchEnabled("false"), false)
  assert.equal(features.switchEnabled("off"), false)

  // An unknown or missing flag never flips a switch silently.
  const defaults = features.normalizeFeatureFlags(undefined)
  assert.equal(defaults.taskWatchdog, true)
  assert.equal(defaults.mergeWorktreeReview, false)
  const partial = features.normalizeFeatureFlags({ taskWatchdog: false, nonsense: true })
  assert.equal(partial.taskWatchdog, false)
  assert.equal("nonsense" in partial, false)
  assert.equal(features.normalizeFeatureFlags({ mergeWorktreeReview: "0" }).mergeWorktreeReview, false)
  assert.equal(features.normalizeFeatureFlags({ mergeWorktreeReview: "1" }).mergeWorktreeReview, true)
})

test("structured CLI errors stay permanently enabled in v0.25.0", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-switch-adapter-"))
  t.after(() => cleanup(temp))
  const adapters = await loadModule(temp, "adapters", "src/server/adapters.ts")

  const provider = {
    id: "opencode",
    name: "OpenCode",
    executable: "opencode",
    enabled: true,
    model: "opencode/hy4-flash-free",
    color: "#fff",
    installUrl: "",
    homepageUrl: "",
    updateUrl: "",
    commands: { version: [], auth: [], update: [] },
  }
  const payload = {
    type: "error",
    timestamp: 1796457055154,
    error: {
      type: "provider.free-limit",
      message: "Free usage limit reached.",
      status: 429,
      retryAfterMs: 61490000,
    },
  }

  const previous = process.env.CLI_TEAM_ADAPTER_STRUCTURED_ERRORS
  process.env.CLI_TEAM_ADAPTER_STRUCTURED_ERRORS = "0"
  try {
    const state = adapters.createParseState()
    const events = adapters.adapterFor(provider).parseLine(JSON.stringify(payload), state)
    assert.equal(events.length, 1)
    assert.equal(events[0].cliError.category, "quota_exhausted")
    assert.equal(provider.model, "opencode/hy4-flash-free")
  } finally {
    if (previous === undefined) delete process.env.CLI_TEAM_ADAPTER_STRUCTURED_ERRORS
    else process.env.CLI_TEAM_ADAPTER_STRUCTURED_ERRORS = previous
  }
})

test("flow.dataSource keeps both read projections available without touching task facts", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-switch-flow-"))
  t.after(() => cleanup(temp))
  const flow = await loadModule(temp, "flow-projection", "src/shared/flow-projection.ts")

  const tasks = [
    { id: "t1", runId: "run", sessionId: "s", providerId: "a", providerName: "A", title: "1", prompt: "p", mode: "read", status: "succeeded", createdAt: "2026-12-01T00:00:00.000Z" },
    { id: "t2", runId: "run", sessionId: "s", providerId: "b", providerName: "B", title: "2", prompt: "p", mode: "read", status: "queued", createdAt: "2026-12-01T00:01:00.000Z", dependsOn: ["t1"] },
  ]
  const dag = flow.dagProjection(tasks, ["t1", "t2"])
  const legacy = flow.legacyStatusProjection(tasks)
  // The switch-aware selector picks exactly one of the two read projections.
  assert.equal(flow.selectFlowProjection(tasks, ["t1", "t2"], true).kind, "dag_topology")
  assert.equal(flow.selectFlowProjection(tasks, ["t1", "t2"], false).kind, "legacy_status")

  assert.ok(dag.nodes.length >= 2)
  assert.ok(legacy.nodes.length >= 2)
  // The DAG projection expresses dependency layers; the legacy one only status.
  const dagLanes = new Set(dag.nodes.map((node) => node.lane))
  assert.ok(dagLanes.has("layer:1"), JSON.stringify([...dagLanes]))
  assert.ok(dagLanes.has("implicit_root"), JSON.stringify([...dagLanes]))
  assert.ok(legacy.nodes.every((node) => node.lane.startsWith("status:")))
  // Same task facts on both paths: the switch only changes the read projection.
  assert.deepEqual(
    [...dag.nodes.map((node) => node.taskId)].sort(),
    [...legacy.nodes.map((node) => node.taskId)].sort(),
  )
})

// ---- integration: switch-off degradation ----

test("the snapshot exposes the 6 converged switches and rejects persisting internal switches", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-switch-snapshot-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  const snapshot = await client.request("tools/call", { name: "team_snapshot", arguments: {} })
  const features = snapshot.structuredContent.features
  assert.deepEqual(Object.keys(features).sort(), [
    "antigravityAcpTransport",
    "doubaoAcpTransport",
    "mergeWorktreeReview",
    "opencodeDaemonPool",
    "taskWatchdog",
    "wslCliBridge",
  ])
  assert.equal(features.taskWatchdog, true)
  assert.equal(features.opencodeDaemonPool, false)
  const badPatch = await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { featureOverrides: { opencodeDaemonPool: true } } },
  })
  assert.equal(badPatch.isError, true, "internal env-only switches must not be persistable via config patch")
})

test("upstream_summary context is injected even without memberSnapshot (decoupled from memberView)", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-switch-upstream-"))
  const dump = path.join(temp, "prompts.jsonl")
  const client = createClient(temp, { CLI_TEAM_MEMBER_VIEW: "0", CLI_TEAM_PROMPT_DUMP: dump })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await configure(client, {
    maxParallel: 1,
    providers: { ...disabledCore(), m_1: customProvider("m_1", promptDumpCli) },
  })

  const dispatched = await client.request("tools/call", {
    name: "team_delegate",
    arguments: {
      title: "上游摘要解耦验证",
      tasks: [
        { providerId: "m_1", title: "上游", prompt: "upstream work" },
        { providerId: "m_1", title: "下游", prompt: "review the work", dependsOnIndexes: [0] },
      ],
    },
    _meta: { "com.qoder/request-context-v1": { cwd: temp, additionalDirectories: [] } },
  })
  assert.equal(dispatched.isError, undefined, JSON.stringify(dispatched))
  const [upstream, downstream] = dispatched.structuredContent.tasks
  const waited = await client.request("tools/call", {
    name: "team_wait",
    arguments: { runId: dispatched.structuredContent.run.id, timeoutMs: 30000 },
  })
  assert.equal(waited.isError, undefined, JSON.stringify(waited))
  assert.equal(waited.structuredContent.tasks.every((task) => task.status === "succeeded"), true)

  const prompts = new Map(
    (await readFile(dump, "utf8"))
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [taskId, payload] = line.split("\t")
        return [taskId, JSON.parse(payload)]
      }),
  )
  const upstreamPrompt = prompts.get(upstream.id)
  const downstreamPrompt = prompts.get(downstream.id)
  assert.equal(upstreamPrompt.includes("team-readonly-context"), false)
  assert.match(downstreamPrompt, /<team-readonly-context scope="upstream_summary" readonly="true" non-instructional="true">/)
  assert.match(downstreamPrompt, /review the work/)
})
