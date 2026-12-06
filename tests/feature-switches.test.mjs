import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const meetingCli = path.join(root, "tests/fixtures/meeting-cli.mjs")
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
  function request(method, params = {}, timeout = 30000) {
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
    "avatarCustomUpload",
    "adapterStructuredErrors",
    "meetingOrder",
    "chairGovernance",
    "flowDataSource",
    "flowCanvas",
    "memberView",
    "meetingCrossProcess",
    "meetingAdjudicationParsing",
    "antigravityScopedHeadless",
    "antigravityAcpTransport",
  ])
  // The two Antigravity switches ship with fixed defaults: scoped headless is
  // on, ACP transport stays off until Phase 2.
  assert.equal(features.DEFAULT_FEATURE_FLAGS.antigravityScopedHeadless, true)
  assert.equal(features.DEFAULT_FEATURE_FLAGS.antigravityAcpTransport, false)
  for (const entry of features.FEATURE_SWITCHES) {
    assert.match(entry.env, /^CLI_TEAM_[A-Z_]+$/)
    assert.ok(entry.label.length > 0 && entry.description.length > 0)
  }
  // flow.canvas is a real switch since P2-1: on by default, still independent
  // from flow.dataSource (turning it off only drops the interactive canvas).
  const canvas = features.featureSwitch("flowCanvas")
  assert.equal(canvas.reserved, undefined)
  assert.equal(canvas.defaultEnabled, true)

  // Only an explicit off value disables a switch.
  assert.equal(features.switchEnabled(undefined), true)
  assert.equal(features.switchEnabled("1"), true)
  assert.equal(features.switchEnabled("0"), false)
  assert.equal(features.switchEnabled("false"), false)
  assert.equal(features.switchEnabled("off"), false)

  // An unknown or missing flag never flips a switch silently.
  const defaults = features.normalizeFeatureFlags(undefined)
  assert.equal(defaults.chairGovernance, true)
  assert.equal(defaults.memberView, true)
  assert.equal(defaults.flowCanvas, true)
  assert.equal(defaults.flowDataSource, true)
  assert.equal(defaults.meetingCrossProcess, true)
  assert.equal(defaults.meetingAdjudicationParsing, true)
  const partial = features.normalizeFeatureFlags({ memberView: false, nonsense: true })
  assert.equal(partial.memberView, false)
  assert.equal(partial.meetingOrder, true)
  assert.equal("nonsense" in partial, false)
  // The two flow switches stay orthogonal: either one can be off alone.
  assert.equal(features.normalizeFeatureFlags({ flowCanvas: "0" }).flowCanvas, false)
  assert.equal(features.normalizeFeatureFlags({ flowCanvas: "0" }).flowDataSource, true)
  assert.equal(features.normalizeFeatureFlags({ flowDataSource: "0" }).flowCanvas, true)
  // The two new meeting switches stay orthogonal: either one can be off alone.
  assert.equal(features.normalizeFeatureFlags({ meetingCrossProcess: "0" }).meetingCrossProcess, false)
  assert.equal(features.normalizeFeatureFlags({ meetingCrossProcess: "0" }).meetingAdjudicationParsing, true)
  assert.equal(features.normalizeFeatureFlags({ meetingAdjudicationParsing: "0" }).meetingAdjudicationParsing, false)
  assert.equal(features.normalizeFeatureFlags({ meetingAdjudicationParsing: "0" }).meetingCrossProcess, true)
})

test("meeting.order off falls back to the deterministic catalog order", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-switch-order-"))
  t.after(() => cleanup(temp))
  const order = await loadModule(temp, "meeting-order", "src/shared/meeting-order.ts")

  assert.deepEqual(order.deterministicCatalogOrder(["m_beta", "m_alpha", "m_beta"]), ["m_alpha", "m_beta"])
  assert.deepEqual(order.deterministicCatalogOrder(["m_beta", "m_alpha"]), order.deterministicCatalogOrder(["m_alpha", "m_beta"]))
  assert.deepEqual(order.dedupeOrder(["m_beta", "m_alpha"]), ["m_beta", "m_alpha"])
})

test("adapter.structuredErrors off keeps only the basic text extraction", async (t) => {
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

  const on = adapters.createParseState()
  const onEvents = adapters.adapterFor(provider).parseLine(JSON.stringify(payload), on)
  assert.equal(onEvents[0].cliError.category, "quota_exhausted")

  const previous = process.env.CLI_TEAM_ADAPTER_STRUCTURED_ERRORS
  process.env.CLI_TEAM_ADAPTER_STRUCTURED_ERRORS = "0"
  try {
    const off = adapters.createParseState()
    const offEvents = adapters.adapterFor(provider).parseLine(JSON.stringify(payload), off)
    assert.equal(offEvents.length, 1)
    assert.equal(offEvents[0].type, "error")
    assert.equal(offEvents[0].cliError, undefined)
    assert.equal(off.cliError, undefined)
    // The failure is still terminal: no retry and no silent model switch.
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

test("the snapshot exposes every switch and defaults them to enabled", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-switch-snapshot-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  const snapshot = await client.request("tools/call", { name: "team_snapshot", arguments: {} })
  const features = snapshot.structuredContent.features
  assert.equal(features.avatarCustomUpload, true)
  assert.equal(features.adapterStructuredErrors, true)
  assert.equal(features.meetingOrder, true)
  assert.equal(features.chairGovernance, true)
  assert.equal(features.flowDataSource, true)
  assert.equal(features.memberView, true)
  assert.equal(features.flowCanvas, true, "flow.canvas is a real switch since P2-1")
})

test("flow.canvas off keeps the read projection and only drops the canvas", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-switch-canvas-"))
  const client = createClient(temp, { CLI_TEAM_FLOW_CANVAS: "0" })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  const snapshot = await client.request("tools/call", { name: "team_snapshot", arguments: {} })
  const features = snapshot.structuredContent.features
  assert.equal(features.flowCanvas, false)
  // Orthogonal to flow.dataSource: the DAG read projection is untouched.
  assert.equal(features.flowDataSource, true)
})

test("meeting.order off ignores the submitted order but keeps the participant set", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-switch-order-run-"))
  const client = createClient(temp, { CLI_TEAM_MEETING_ORDER: "0" })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await configure(client, {
    providers: {
      ...disabledCore(),
      m_alpha: customProvider("m_alpha", meetingCli),
      m_beta: customProvider("m_beta", meetingCli),
      m_gamma: customProvider("m_gamma", meetingCli),
    },
  })
  for (const id of ["m_alpha", "m_beta", "m_gamma"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }

  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: {
      topic: "顺序降级",
      participantIds: ["m_beta", "m_alpha"],
      rounds: 1,
      summarizerProviderId: "m_alpha",
      orderVersion: 4,
      cwd: temp,
    },
  })
  assert.equal(created.isError, undefined, JSON.stringify(created))
  const meeting = created.structuredContent.meeting
  // Deterministic providerId order; m_gamma was never checked and never joins.
  assert.deepEqual(meeting.orderSnapshot.orderedParticipantIds, ["m_alpha", "m_beta"])
  assert.deepEqual(meeting.participants.map((item) => item.providerId), ["m_alpha", "m_beta"])
  assert.ok((meeting.notes ?? []).some((note) => note.includes("会议顺序开关已关闭")))

  const meetingId = meeting.id
  const started = Date.now()
  let finished
  while (Date.now() - started < 30000) {
    const snapshot = await client.request("tools/call", { name: "team_snapshot", arguments: {} })
    finished = snapshot.structuredContent.meetings?.find((item) => item.id === meetingId)
    if (finished?.status === "finished") break
    await new Promise((resolve) => setTimeout(resolve, 120))
  }
  assert.equal(finished.status, "finished")
  const roundOne = finished.utterances.filter((utterance) => utterance.round === 1 && utterance.phase !== "final")
  assert.deepEqual(roundOne.map((utterance) => utterance.providerId), ["m_alpha", "m_beta"])
})

test("team.memberView off keeps the delegate contract but assembles no member brief or context", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-switch-member-"))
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
    members: {
      "member-m_1": { providerId: "m_1", displayName: "实现者", role: "开发", capabilities: ["write"] },
      "member-reviewer": { providerId: "m_1", displayName: "评审者", role: "审查", contextScope: "upstream_summary" },
    },
  })

  const dispatched = await delegate(client, {
    title: "成员视图关闭",
    tasks: [
      { providerId: "auto", memberId: "member-m_1", title: "上游", prompt: "upstream work" },
      { providerId: "m_1", memberId: "member-reviewer", title: "下游", prompt: "review the work", dependsOnIndexes: [0] },
    ],
  })
  assert.equal(dispatched.isError, undefined, JSON.stringify(dispatched))
  const [upstream, downstream] = dispatched.structuredContent.tasks
  // The host contract is unchanged: memberId still resolves to the provider.
  assert.equal(upstream.providerId, "m_1")
  assert.equal(downstream.providerId, "m_1")
  // No member facts are frozen and no brief/context is assembled.
  assert.equal(upstream.memberSnapshot, undefined)
  assert.equal(downstream.memberSnapshot, undefined)

  const waited = await client.request("tools/call", {
    name: "team_wait",
    arguments: { runId: dispatched.structuredContent.run.id, timeoutMs: 30000 },
  })
  assert.equal(waited.isError, undefined, JSON.stringify(waited))
  assert.equal(waited.structuredContent.tasks.every((task) => task.status === "succeeded"), true, JSON.stringify(waited.structuredContent.tasks))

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
  assert.ok(upstreamPrompt && downstreamPrompt, "both CLIs must still receive a prompt")
  for (const prompt of [upstreamPrompt, downstreamPrompt]) {
    assert.equal(prompt.includes("team-member-brief"), false, prompt)
    assert.equal(prompt.includes("team-readonly-context"), false, prompt)
  }
  // The caller's own prompt is still delivered verbatim.
  assert.match(upstreamPrompt, /upstream work/)
  assert.match(downstreamPrompt, /review the work/)

  const snapshot = await client.request("tools/call", { name: "team_snapshot", arguments: {} })
  assert.equal(snapshot.structuredContent.features.memberView, false)
  // Member config itself is untouched: the switch only degrades the view.
  assert.equal(snapshot.structuredContent.config.members["member-m_1"].displayName, "实现者")
})
