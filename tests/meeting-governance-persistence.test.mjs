/**
 * 会议治理落盘与头像上传开关的补充验收。
 *
 * 与 tests/meeting-governance.test.mjs、tests/feature-switches.test.mjs 互补：
 * 这里只验证「写盘」与「拒绝上传」这两条其它文件没有覆盖的事实。
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const meetingCli = path.join(root, "tests/fixtures/meeting-cli.mjs")

/** 1x1 transparent PNG. */
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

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
    clientInfo: { name: "meeting-governance-persistence", version: "1.0.0" },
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

function call(client, name, args) {
  return client.request("tools/call", { name, arguments: args })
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
  await call(client, "team_config_set", { patch: { providers: { ...disabledCore(), ...providers } } })
  for (const id of Object.keys(providers)) {
    await call(client, "team_provider_probe", { providerId: id, checkUpdate: false })
  }
}

async function waitForMeeting(client, meetingId, predicate, timeout = 30000) {
  const started = Date.now()
  let meeting
  while (Date.now() - started < timeout) {
    const snapshot = await call(client, "team_snapshot", {})
    meeting = snapshot.structuredContent.meetings?.find((item) => item.id === meetingId)
    if (meeting && predicate(meeting)) return meeting
    await new Promise((resolve) => setTimeout(resolve, 120))
  }
  throw new Error(`meeting did not reach expected state: ${JSON.stringify(meeting)}`)
}

/** The persisted meeting record — the only place a human decision may land. */
async function readMeetingFile(temp, meetingId) {
  return JSON.parse(await readFile(path.join(temp, "meetings", `${meetingId}.json`), "utf8"))
}

async function avatarFiles(temp) {
  try {
    return (await readdir(path.join(temp, "avatars"))).filter((name) => !name.endsWith(".tmp"))
  } catch {
    return []
  }
}

// ---- 1) human approve / override 落盘 ----

test("human approve and override are written to the meeting record on disk", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-gov-disk-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await configure(client, {
    p_chair: meetingProvider("p_chair"),
    p_bad1: meetingProvider("p_bad1", ["--always-fail"]),
    p_bad2: meetingProvider("p_bad2", ["--always-fail"]),
  })

  const created = await call(client, "team_meeting_create", {
    topic: "落盘验收",
    participantIds: ["p_chair", "p_bad1", "p_bad2"],
    rounds: 1,
    summarizerProviderId: "p_chair",
    chairProviderId: "p_chair",
    cwd: temp,
  })
  assert.equal(created.isError, undefined, JSON.stringify(created))
  const meetingId = created.structuredContent.meeting.id

  const finished = await waitForMeeting(client, meetingId, (meeting) => meeting.status === "finished")
  // One valid speaker of the required two: the outcome needs a human sign-off.
  assert.equal(finished.decisionStatus, "partial_quorum")
  assert.equal(finished.finalDecision.requiresHumanApproval, true)
  const frozenOrder = finished.orderSnapshot.orderedParticipantIds
  const recordedAt = finished.finishedAt

  // ---- approved: the recorded adjudication is confirmed, never rewritten ----
  const approved = await call(client, "team_meeting_human_decision", {
    meetingId,
    action: "approved",
    note: "人工确认无误",
  })
  assert.equal(approved.isError, undefined, JSON.stringify(approved))
  assert.equal(approved.structuredContent.meeting.humanReview.action, "approved")

  const onDiskApproved = await readMeetingFile(temp, meetingId)
  assert.equal(onDiskApproved.humanReview.action, "approved")
  assert.equal(onDiskApproved.humanReview.note, "人工确认无误")
  assert.ok(onDiskApproved.humanReview.at, "the review must be timestamped on disk")
  assert.equal(onDiskApproved.decisionStatus, "partial_quorum")
  assert.equal(onDiskApproved.finalDecision.requiresHumanApproval, false)

  // ---- override: the human decision replaces the final decision ----
  const overridden = await call(client, "team_meeting_human_decision", {
    meetingId,
    action: "override",
    note: "人工收口",
    adoptedPoints: ["人工采纳一"],
    rejectedDissents: [{ providerId: "p_bad1", point: "异议丁", reason: "理由戊" }],
    openRisks: ["风险己"],
  })
  assert.equal(overridden.isError, undefined, JSON.stringify(overridden))

  const onDiskOverride = await readMeetingFile(temp, meetingId)
  assert.equal(onDiskOverride.decisionStatus, "human_override")
  assert.equal(onDiskOverride.humanReview.action, "override")
  assert.equal(onDiskOverride.humanReview.note, "人工收口")
  assert.deepEqual(onDiskOverride.finalDecision.adoptedPoints, ["人工采纳一"])
  assert.deepEqual(onDiskOverride.finalDecision.rejectedDissents, [
    { providerId: "p_bad1", point: "异议丁", reason: "理由戊" },
  ])
  assert.deepEqual(onDiskOverride.finalDecision.openRisks, ["风险己"])
  assert.equal(onDiskOverride.finalDecision.requiresHumanApproval, false)
  // A human decision never touches the frozen speaking order or the end time.
  assert.deepEqual(onDiskOverride.orderSnapshot.orderedParticipantIds, frozenOrder)
  assert.equal(onDiskOverride.finishedAt, recordedAt)

  // A governance write may never smuggle task ownership in.
  const illegal = await call(client, "team_meeting_human_decision", {
    meetingId,
    action: "approved",
    ownerId: "p_chair",
  })
  assert.equal(illegal.isError, true, JSON.stringify(illegal))
  assert.match(JSON.stringify(illegal), /归属|回写/)

  // The record survives a server restart: it was really written to disk.
  await closeClient(client)
  const reopened = createClient(temp)
  t.after(async () => {
    await closeClient(reopened)
  })
  await initClient(reopened)
  const detail = await call(reopened, "team_meeting_detail", { meetingId })
  assert.equal(detail.isError, undefined, JSON.stringify(detail))
  assert.equal(detail.structuredContent.meeting.decisionStatus, "human_override")
  assert.equal(detail.structuredContent.meeting.humanReview.action, "override")
  assert.deepEqual(detail.structuredContent.meeting.finalDecision.adoptedPoints, ["人工采纳一"])

  // No task was ever created by a governance write.
  const snapshot = await call(reopened, "team_snapshot", {})
  assert.deepEqual(snapshot.structuredContent.tasks, [])
})

// ---- 8) avatarCustomUpload 关闭拒绝上传 ----

test("avatarCustomUpload off refuses the upload without writing a file", async (t) => {
  // Every documented off value must disable the upload, not just "0".
  for (const value of ["0", "off", "false"]) {
    const temp = await mkdtemp(path.join(os.tmpdir(), `cli-team-gov-avatar-${value}-`))
    const client = createClient(temp, { CLI_TEAM_AVATAR_CUSTOM_UPLOAD: value })
    t.after(async () => {
      await closeClient(client)
      await cleanup(temp)
    })
    await initClient(client)

    const snapshot = await call(client, "team_snapshot", {})
    assert.equal(snapshot.structuredContent.features.avatarCustomUpload, false, `value=${value}`)

    const uploaded = await call(client, "team_avatar_upload", {
      providerId: "claude",
      dataBase64: PNG_BASE64,
      fileName: "a.png",
      mime: "image/png",
    })
    assert.equal(uploaded.isError, true, JSON.stringify(uploaded))
    assert.match(JSON.stringify(uploaded), /自定义头像上传已被开关关闭/)
    assert.deepEqual(await avatarFiles(temp), [], "the switch must refuse the upload without writing")

    // Built-in animals stay fully usable.
    const selected = await call(client, "team_avatar_select", { providerId: "claude", builtinId: "codex" })
    assert.equal(selected.isError, undefined, JSON.stringify(selected))
    assert.equal(selected.structuredContent.avatar.builtinId, "codex")
  }
})

// ---- B-T4: 总结/主席三态落盘 + 旧会议推导 ----

function legacyMeeting(id, overrides = {}) {
  return {
    id,
    topic: "旧会议",
    participants: [{ providerId: "claude", providerName: "Claude Code" }],
    summarizerProviderId: "claude",
    rounds: 1,
    status: "finished",
    createdAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:10:00.000Z",
    utterances: [],
    revision: 1,
    ...overrides,
  }
}

function finalUtterance(meetingId) {
  return {
    id: `${meetingId}-final`,
    meetingId,
    round: 2,
    providerId: "claude",
    providerName: "Claude Code",
    status: "done",
    phase: "final",
    text: "主席裁决正文",
    seq: 1,
  }
}

test("B-T4: summary/chair stage status is persisted, echoed by detail and derived for legacy records", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-gov-bt4-"))
  let client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await configure(client, {
    q_ok: meetingProvider("q_ok"),
    q_peer: meetingProvider("q_peer"),
  })

  // ---- real meeting: both "ok" states must reach disk and detail ----
  const created = await call(client, "team_meeting_create", {
    topic: "三态落盘",
    participantIds: ["q_ok", "q_peer"],
    rounds: 1,
    summarizerProviderId: "q_ok",
    chairProviderId: "q_ok",
    cwd: temp,
  })
  assert.equal(created.isError, undefined, JSON.stringify(created))
  const meetingId = created.structuredContent.meeting.id
  const finished = await waitForMeeting(client, meetingId, (meeting) => meeting.status === "finished")
  assert.equal(finished.summaryStatus, "ok", JSON.stringify(finished))
  assert.equal(finished.chairDecisionStatus, "ok", JSON.stringify(finished))

  const onDisk = await readMeetingFile(temp, meetingId)
  assert.equal(onDisk.summaryStatus, "ok", "summary status must be persisted")
  assert.equal(onDisk.chairDecisionStatus, "ok", "chair status must be persisted")

  const detail = await call(client, "team_meeting_detail", { meetingId })
  assert.equal(detail.isError, undefined, JSON.stringify(detail))
  assert.equal(detail.structuredContent.meeting.summaryStatus, onDisk.summaryStatus)
  assert.equal(detail.structuredContent.meeting.chairDecisionStatus, onDisk.chairDecisionStatus)

  // ---- legacy records: absent fields must be derived, never undefined ----
  await closeClient(client)
  await writeFile(
    path.join(temp, "meetings", "legacy_ok.json"),
    JSON.stringify(
      legacyMeeting("legacy_ok", {
        summary: { text: "结论", byCli: true, createdAt: "2026-01-01T00:09:00.000Z" },
        utterances: [finalUtterance("legacy_ok")],
      }),
    ),
    "utf8",
  )
  await writeFile(
    path.join(temp, "meetings", "legacy_degraded.json"),
    JSON.stringify(
      legacyMeeting("legacy_degraded", {
        summary: { text: "本地摘要", byCli: false, createdAt: "2026-01-01T00:09:00.000Z" },
        utterances: [],
      }),
    ),
    "utf8",
  )
  await writeFile(
    path.join(temp, "meetings", "legacy_skipped.json"),
    JSON.stringify(
      legacyMeeting("legacy_skipped", {
        utterances: [finalUtterance("legacy_skipped")],
      }),
    ),
    "utf8",
  )

  client = createClient(temp)
  await initClient(client)

  const ok = await call(client, "team_meeting_detail", { meetingId: "legacy_ok" })
  assert.equal(ok.isError, undefined, JSON.stringify(ok))
  assert.equal(ok.structuredContent.meeting.summaryStatus, "ok", "byCli===true must derive summaryStatus ok")
  assert.equal(ok.structuredContent.meeting.chairDecisionStatus, "ok", "a done final utterance must derive chairDecisionStatus ok")

  const degraded = await call(client, "team_meeting_detail", { meetingId: "legacy_degraded" })
  assert.equal(degraded.isError, undefined, JSON.stringify(degraded))
  assert.equal(degraded.structuredContent.meeting.summaryStatus, "degraded", "byCli===false must derive summaryStatus degraded")
  assert.equal(degraded.structuredContent.meeting.chairDecisionStatus, "skipped", "no done final utterance must derive chairDecisionStatus skipped")

  const skipped = await call(client, "team_meeting_detail", { meetingId: "legacy_skipped" })
  assert.equal(skipped.isError, undefined, JSON.stringify(skipped))
  assert.equal(skipped.structuredContent.meeting.summaryStatus, "skipped", "no summary must derive summaryStatus skipped")
  assert.equal(skipped.structuredContent.meeting.chairDecisionStatus, "ok")
})
