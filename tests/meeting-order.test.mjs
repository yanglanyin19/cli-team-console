import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const meetingCli = path.join(root, "tests/fixtures/meeting-cli.mjs")

const CORE_PROVIDER_IDS = ["claude", "codex", "codebuddy", "qwen", "doubao", "kimi", "stepcode", "opencode", "antigravity"]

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
  function request(method, params = {}, timeout = 25000) {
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
    clientInfo: { name: "meeting-order", version: "1.0.0" },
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

function meetingProvider(id, fixtureArgs = []) {
  return {
    name: id,
    executable: process.execPath,
    enabled: true,
    model: "",
    color: "#123456",
    custom: {
      name: id,
      executable: process.execPath,
      args: [meetingCli, ...fixtureArgs],
      promptMode: "arg",
      outputFormat: "ndjson",
      color: "#123456",
    },
  }
}

async function configure(client, providers) {
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { ...disabledCore(), ...providers } } },
  })
  for (const id of Object.keys(providers)) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }
}

async function waitForMeeting(client, meetingId, predicate, timeout = 25000) {
  const started = Date.now()
  let meeting
  while (Date.now() - started < timeout) {
    const snapshot = await client.request("tools/call", { name: "team_snapshot", arguments: {} })
    meeting = snapshot.structuredContent.meetings?.find((item) => item.id === meetingId)
    if (meeting && predicate(meeting)) return meeting
    await new Promise((resolve) => setTimeout(resolve, 120))
  }
  throw new Error(`meeting did not reach expected state: ${JSON.stringify(meeting)}`)
}

async function createMeeting(client, args) {
  const created = await client.request("tools/call", { name: "team_meeting_create", arguments: args })
  assert.equal(created.isError, undefined, JSON.stringify(created))
  return created.structuredContent.meeting
}

function roundOrder(meeting, round) {
  return meeting.utterances.filter((item) => item.round === round).map((item) => item.providerId)
}

/** Bundle the pure order helpers so the tests exercise the real source. */
async function loadOrderModule(temp) {
  const { build } = await import("esbuild")
  const outfile = path.join(temp, "meeting-order.mjs")
  await build({
    entryPoints: [path.join(root, "src/shared/meeting-order.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
  })
  return import(pathToFileURL(outfile).href)
}

// ---- pure order table ----

test("order helpers: append on check, remove on uncheck, idempotent reordering", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-order-pure-"))
  t.after(() => cleanup(temp))
  const order = await loadOrderModule(temp)

  let current = []
  current = order.appendSelection(current, "b")
  current = order.appendSelection(current, "a")
  current = order.appendSelection(current, "c")
  assert.deepEqual(current, ["b", "a", "c"])
  // Checking an already selected CLI never duplicates it.
  assert.deepEqual(order.appendSelection(current, "b"), ["b", "a", "c"])

  // Unchecking removes it and keeps the relative order of the rest.
  assert.deepEqual(order.removeSelection(order.removeSelection(current, "a"), "zzz"), ["b", "c"])

  // Moving is clamped: a step at the edge is a no-op, and an absolute move is
  // idempotent (repeating it yields the same order).
  const movedUp = order.moveBy(current, "c", "up")
  assert.deepEqual(movedUp, ["b", "c", "a"])
  assert.deepEqual(order.moveBy(current, "b", "up"), current, "moving the first entry up is a no-op")
  assert.deepEqual(order.moveBy(current, "c", "down"), current, "moving the last entry down is a no-op")

  const toIndex = order.moveToIndex(current, "b", 2)
  assert.deepEqual(toIndex, ["a", "c", "b"])
  assert.deepEqual(order.moveToIndex(toIndex, "b", 2), toIndex)
  assert.deepEqual(order.moveToIndex(current, "missing", 0), current)

  assert.deepEqual(order.dedupeOrder(["a", " a ", "", "b", "a"]), ["a", "b"])
})

test("order table rejects task-ownership write fields", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-order-guard-"))
  t.after(() => cleanup(temp))
  const order = await loadOrderModule(temp)

  assert.deepEqual(order.findOwnershipWriteFields({ topic: "x", participantIds: ["a"], orderVersion: 2 }), [])
  assert.deepEqual(order.findOwnershipWriteFields({ ownerId: "a" }), ["ownerId"])
  assert.deepEqual(order.findOwnershipWriteFields({ order: { ownerProviderId: "a" } }), ["order.ownerProviderId"])
  assert.deepEqual(order.findOwnershipWriteFields({ taskIds: ["t1"] }), ["taskIds"])
  assert.deepEqual(order.findOwnershipWriteFields({ meta: [{ writeback: true }] }), ["meta[0].writeback"])
})

// ---- server: order is the single source of truth ----

test("the submitted click order decides the speaking order and is frozen", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-order-run-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await configure(client, {
    o_a: meetingProvider("o_a"),
    o_b: meetingProvider("o_b"),
    o_c: meetingProvider("o_c"),
  })

  const created = await createMeeting(client, {
    topic: "顺序即执行序",
    participantIds: ["o_c", "o_a", "o_b"],
    rounds: 2,
    summarizerProviderId: "o_c",
    orderVersion: 7,
    cwd: temp,
  })
  assert.deepEqual(created.orderSnapshot.orderedParticipantIds, ["o_c", "o_a", "o_b"])
  assert.equal(created.orderSnapshot.orderVersion, 7)
  assert.ok(created.orderSnapshot.frozenAt, "the order must be frozen at creation")

  const finished = await waitForMeeting(client, created.id, (meeting) => meeting.status === "finished")
  assert.deepEqual(roundOrder(finished, 1), ["o_c", "o_a", "o_b"])
  assert.deepEqual(roundOrder(finished, 2), ["o_c", "o_a", "o_b"])
  assert.deepEqual(finished.orderSnapshot.orderedParticipantIds, ["o_c", "o_a", "o_b"])
  assert.deepEqual(
    Object.entries(finished.orderSnapshot.slotStates).sort(),
    [["o_a", "done"], ["o_b", "done"], ["o_c", "done"]],
  )
  assert.equal(finished.decisionStatus, "decided")
})

test("reordering the same participants yields exactly the new order", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-order-reorder-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await configure(client, {
    r_a: meetingProvider("r_a"),
    r_b: meetingProvider("r_b"),
    r_c: meetingProvider("r_c"),
  })

  const first = await createMeeting(client, {
    topic: "第一场",
    participantIds: ["r_a", "r_b", "r_c"],
    rounds: 1,
    summarizerProviderId: "r_a",
    cwd: temp,
  })
  const firstDone = await waitForMeeting(client, first.id, (meeting) => meeting.status === "finished")
  assert.deepEqual(roundOrder(firstDone, 1), ["r_a", "r_b", "r_c"])

  const second = await createMeeting(client, {
    topic: "第二场",
    participantIds: ["r_c", "r_b", "r_a"],
    rounds: 1,
    summarizerProviderId: "r_a",
    cwd: temp,
  })
  const secondDone = await waitForMeeting(client, second.id, (meeting) => meeting.status === "finished")
  assert.deepEqual(roundOrder(secondDone, 1), ["r_c", "r_b", "r_a"])
  // Reordering a later meeting never rewrites the frozen order of an earlier one.
  assert.deepEqual(firstDone.orderSnapshot.orderedParticipantIds, ["r_a", "r_b", "r_c"])
})

test("unchecked CLIs never take part in the meeting", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-order-unchecked-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await configure(client, {
    u_1: meetingProvider("u_1"),
    u_2: meetingProvider("u_2"),
    u_3: meetingProvider("u_3"),
  })

  const created = await createMeeting(client, {
    topic: "未勾选不参会",
    participantIds: ["u_3", "u_1"],
    rounds: 1,
    summarizerProviderId: "u_3",
    cwd: temp,
  })
  const finished = await waitForMeeting(client, created.id, (meeting) => meeting.status === "finished")
  assert.equal(finished.utterances.some((item) => item.providerId === "u_2"), false)
  assert.equal(finished.participants.some((item) => item.providerId === "u_2"), false)
  assert.deepEqual(finished.orderSnapshot.orderedParticipantIds, ["u_3", "u_1"])
  assert.equal("u_2" in finished.orderSnapshot.slotStates, false)

  // An explicit empty order is not a fallback request: it is rejected.
  const empty = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: { topic: "空顺序", participantIds: [], rounds: 1, cwd: temp },
  })
  assert.equal(empty.isError, true, JSON.stringify(empty))
  assert.match(JSON.stringify(empty), /至少需要 2 个/)
})

test("a failing chair is never replaced by another CLI", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-chair-fail-"))
  const record = path.join(temp, "prompts.txt")
  const client = createClient(temp, { CLI_TEAM_PROMPT_RECORD: record })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await configure(client, {
    chair: meetingProvider("chair", ["--always-fail"]),
    c_b: meetingProvider("c_b"),
    c_c: meetingProvider("c_c"),
  })

  const created = await createMeeting(client, {
    topic: "主席失败",
    participantIds: ["chair", "c_b", "c_c"],
    rounds: 1,
    summarizerProviderId: "c_b",
    chairProviderId: "chair",
    cwd: temp,
  })
  assert.equal(created.chairProviderId, "chair")
  const finished = await waitForMeeting(client, created.id, (meeting) => meeting.status === "finished")

  assert.equal(finished.decisionStatus, "unavailable")
  assert.equal(finished.finalDecision.requiresHumanApproval, true)
  assert.deepEqual(finished.finalDecision.adoptedPoints, [])
  assert.ok(finished.finalDecision.openRisks.some((risk) => risk.includes("裁决不可用")))
  assert.equal(finished.dissentRecords.some((item) => item.providerId === "chair"), true)

  // Only the chair itself ever received a chair prompt.
  const chairLines = fs.readFileSync(record, "utf8").trim().split(/\r?\n/).filter((line) => line.startsWith("chair\t"))
  assert.equal(chairLines.length, 1, record)
  assert.equal(chairLines[0].split("\t")[3], "chair")
  const chairUtterances = finished.utterances.filter((item) => item.phase === "chair_opening" || item.phase === "final")
  assert.equal(chairUtterances.length, 1)
  assert.ok(chairUtterances.every((item) => item.providerId === "chair" && item.status === "failed"))
})

test("a chair that is not a participant is rejected", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-chair-invalid-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await configure(client, {
    v_1: meetingProvider("v_1"),
    v_2: meetingProvider("v_2"),
  })
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: { topic: "主席越界", participantIds: ["v_1", "v_2"], rounds: 1, chairProviderId: "v_3", cwd: temp },
  })
  assert.equal(created.isError, true, JSON.stringify(created))
  assert.match(JSON.stringify(created), /主席必须是会议参与者之一/)
})

test("quorum degradation is recorded instead of silently passing", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-quorum-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await configure(client, {
    q_good: meetingProvider("q_good"),
    q_bad1: meetingProvider("q_bad1", ["--always-fail"]),
    q_bad2: meetingProvider("q_bad2", ["--always-fail"]),
  })

  const partial = await createMeeting(client, {
    topic: "部分缺席",
    participantIds: ["q_good", "q_bad1", "q_bad2"],
    rounds: 1,
    summarizerProviderId: "q_good",
    cwd: temp,
  })
  assert.equal(partial.quorumConfig.minValidSpeakers, 2)
  const partialDone = await waitForMeeting(client, partial.id, (meeting) => meeting.status === "finished")
  assert.equal(partialDone.decisionStatus, "partial_quorum")
  assert.equal(partialDone.finalDecision.requiresHumanApproval, true)
  assert.equal(partialDone.dissentRecords.length, 2)
  assert.ok(partialDone.finalDecision.openRisks.some((risk) => risk.includes("低于法定人数")))
  assert.equal(partialDone.dissentRecords.every((item) => !!item.reason), true)
})

test("an all-failed meeting is marked insufficient_quorum", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-quorum-none-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await configure(client, {
    n_bad1: meetingProvider("n_bad1", ["--always-fail"]),
    n_bad2: meetingProvider("n_bad2", ["--always-fail"]),
  })
  const created = await createMeeting(client, {
    topic: "全员失败",
    participantIds: ["n_bad1", "n_bad2"],
    rounds: 1,
    summarizerProviderId: "n_bad1",
    cwd: temp,
  })
  const finished = await waitForMeeting(client, created.id, (meeting) => meeting.status === "finished")
  assert.equal(finished.decisionStatus, "insufficient_quorum")
  assert.deepEqual(finished.finalDecision.adoptedPoints, [])
  assert.equal(finished.finalDecision.requiresHumanApproval, true)
})

test("a cancelled meeting leaves no ghost slots", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-order-cancel-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await configure(client, {
    s_slow: meetingProvider("s_slow", ["--slow"]),
    s_b: meetingProvider("s_b"),
    s_c: meetingProvider("s_c"),
  })
  const created = await createMeeting(client, {
    topic: "[[SLOW]] 取消",
    participantIds: ["s_slow", "s_b", "s_c"],
    rounds: 3,
    summarizerProviderId: "s_slow",
    cwd: temp,
  })
  await waitForMeeting(client, created.id, (meeting) => meeting.utterances.some((item) => item.status === "speaking"), 15000)
  await client.request("tools/call", { name: "team_meeting_stop", arguments: { meetingId: created.id, reason: "test stop" } })
  const final = await waitForMeeting(client, created.id, (meeting) => meeting.status === "stopped", 15000)

  const states = final.orderSnapshot.slotStates
  for (const id of ["s_slow", "s_b", "s_c"]) {
    assert.ok(["done", "failed", "timeout", "cancelled"].includes(states[id]), `${id} left in ${states[id]}`)
  }
  assert.equal(states.s_b, "cancelled")
  assert.equal(states.s_c, "cancelled")
  // No utterance was ever created for a slot that never started.
  assert.equal(final.utterances.some((item) => item.providerId === "s_b" || item.providerId === "s_c"), false)
  assert.ok(final.utterances.every((item) => item.status !== "speaking"))
})

test("the meeting order table refuses ownership writes and creates no task", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-order-owner-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await configure(client, {
    w_1: meetingProvider("w_1"),
    w_2: meetingProvider("w_2"),
  })

  for (const extra of [{ ownerId: "w_1" }, { taskIds: ["task_1"] }, { orderVersion: 2, writeback: { ownerProviderId: "w_2" } }]) {
    const created = await client.request("tools/call", {
      name: "team_meeting_create",
      arguments: { topic: "越权写入", participantIds: ["w_1", "w_2"], rounds: 1, cwd: temp, ...extra },
    })
    assert.equal(created.isError, true, JSON.stringify(created))
    assert.match(JSON.stringify(created), /归属|回写/)
  }

  const snapshot = await client.request("tools/call", { name: "team_snapshot", arguments: {} })
  assert.deepEqual(snapshot.structuredContent.tasks, [])
  assert.deepEqual(snapshot.structuredContent.meetings, [])
})
