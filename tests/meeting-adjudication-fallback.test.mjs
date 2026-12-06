import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const meetingCli = path.join(root, "tests/fixtures/meeting-cli.mjs")
const BROKEN_FIXTURE_PATH = path.join(root, "tests/fixtures/chair-final-meeting_f20199f713d448c7b0fe.txt")

// The switch that gates chair-final parsing; keep in sync with FEATURE_SWITCHES.
const PARSING_ENV = "CLI_TEAM_MEETING_ADJUDICATION_PARSING"

const CORE_PROVIDER_IDS = [
  "claude",
  "codex",
  "codebuddy",
  "qwen",
  "doubao",
  "kimi",
  "stepcode",
  "opencode",
  "antigravity",
  "qoder",
]

function disabledCore(exclude = []) {
  return Object.fromEntries(
    CORE_PROVIDER_IDS.filter((id) => !exclude.includes(id)).map((id) => [id, { enabled: false }]),
  )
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
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString()
  })
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString()
    let index
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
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
    clientInfo: { name: "meeting-adjudication-fallback", version: "1.0.0" },
  })
  client.child.stdin.write(
    `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`,
  )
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

function meetingProvider(id, flags = []) {
  return {
    name: id,
    executable: process.execPath,
    enabled: true,
    model: "",
    color: "#123456",
    custom: {
      name: id,
      executable: process.execPath,
      args: [meetingCli, ...flags],
      promptMode: "arg",
      outputFormat: "ndjson",
      color: "#123456",
    },
  }
}

async function configureProviders(client, providers) {
  const configured = await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { ...disabledCore(), ...providers } } },
  })
  assert.equal(configured.isError, undefined, JSON.stringify(configured))
  for (const id of Object.keys(providers)) {
    await client.request("tools/call", {
      name: "team_provider_probe",
      arguments: { providerId: id, checkUpdate: false },
    })
  }
}

async function waitForMeeting(client, meetingId, predicate, timeout = 30000) {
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

async function createMeeting(client, temp, args) {
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: { cwd: temp, rounds: 1, ...args },
  })
  assert.equal(created.isError, undefined, JSON.stringify(created))
  const meetingId = created.structuredContent.meeting.id
  return waitForMeeting(client, meetingId, (meeting) => meeting.status === "finished")
}

async function startClient(t, extraEnv = {}) {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-adj-fallback-"))
  const client = createClient(temp, extraEnv)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  return { client, temp }
}

function normalizeDissent(item) {
  return Object.fromEntries(
    Object.entries(item).filter(([key, value]) => !(key === "providerId" && value === undefined)),
  )
}

// ---------------------------------------------------------------------------
// B-5: turning meetingAdjudicationParsing off must restore the legacy strict
// degradation, where a degraded/failed summary makes the decision unavailable.
// ---------------------------------------------------------------------------

test("B5: with the parsing switch off a degraded summary makes the decision unavailable again", async (t) => {
  // Switch ON: chair succeeds, summary degrades, but the decision is still decided.
  const on = await startClient(t)
  await configureProviders(on.client, {
    m_chair: meetingProvider("m_chair", ["--chair-broken"]),
    m_summary: meetingProvider("m_summary", ["--json-summary"]),
    m_fail: meetingProvider("m_fail", ["--always-fail"]),
  })
  const onMeeting = await createMeeting(on.client, on.temp, {
    topic: "开关开启议题",
    participantIds: ["m_chair", "m_summary", "m_fail"],
    summarizerProviderId: "m_summary",
    chairProviderId: "m_chair",
  })
  assert.equal(onMeeting.summaryStatus, "degraded", JSON.stringify(onMeeting))
  assert.equal(onMeeting.chairDecisionStatus, "ok", JSON.stringify(onMeeting))
  assert.equal(onMeeting.decisionStatus, "decided", JSON.stringify(onMeeting))

  // Switch OFF: the same scenario degrades to unavailable, while the three-state
  // stage fields stay identical (they are never gated by this switch).
  const off = await startClient(t, { [PARSING_ENV]: "0" })
  await configureProviders(off.client, {
    m_chair: meetingProvider("m_chair", ["--chair-broken"]),
    m_summary: meetingProvider("m_summary", ["--json-summary"]),
    m_fail: meetingProvider("m_fail", ["--always-fail"]),
  })
  const offMeeting = await createMeeting(off.client, off.temp, {
    topic: "开关关闭议题",
    participantIds: ["m_chair", "m_summary", "m_fail"],
    summarizerProviderId: "m_summary",
    chairProviderId: "m_chair",
  })
  assert.equal(offMeeting.summaryStatus, "degraded", JSON.stringify(offMeeting))
  assert.equal(offMeeting.chairDecisionStatus, "ok", JSON.stringify(offMeeting))
  assert.equal(offMeeting.decisionStatus, "unavailable", JSON.stringify(offMeeting))
  assert.ok(
    (offMeeting.parseWarnings ?? []).some((warning) => warning.includes("裁决解析开关已关闭")),
    `开关关闭时必须记录解析开关告警，实际值: ${JSON.stringify(offMeeting.parseWarnings)}`,
  )
  assert.ok(
    (offMeeting.finalDecision?.openRisks ?? []).some((risk) => risk.includes("裁决不可用")),
    `开关关闭时不可用原因必须写入残余风险，实际值: ${JSON.stringify(offMeeting.finalDecision)}`,
  )
})

test("B5b: with the switch off no fabricated dissent is produced", async (t) => {
  const { client, temp } = await startClient(t, { [PARSING_ENV]: "0" })
  await configureProviders(client, {
    m_chair: meetingProvider("m_chair", ["--chair-broken"]),
    m_summary: meetingProvider("m_summary", ["--json-summary"]),
    m_fail: meetingProvider("m_fail", ["--always-fail"]),
  })
  const meeting = await createMeeting(client, temp, {
    topic: "禁止伪造异议议题",
    participantIds: ["m_chair", "m_summary", "m_fail"],
    summarizerProviderId: "m_summary",
    chairProviderId: "m_chair",
  })

  assert.equal(meeting.decisionStatus, "unavailable", JSON.stringify(meeting))
  assert.ok(Array.isArray(meeting.finalDecision?.rejectedDissents), JSON.stringify(meeting.finalDecision))
  assert.deepEqual(meeting.finalDecision.rejectedDissents, [])

  // The failing participant still produces a dissent record, but it must NOT be
  // copied into the structured decision and no placeholder reason may appear.
  assert.ok((meeting.dissentRecords ?? []).length > 0, JSON.stringify(meeting.dissentRecords))
  assert.ok(!JSON.stringify(meeting).includes("未说明理由"), "整条记录中不得出现“未说明理由”")
  for (const record of meeting.dissentRecords ?? []) {
    assert.ok(
      !meeting.finalDecision.rejectedDissents.some((item) => item.providerId === record.providerId),
      "dissentRecords 不得被复制进 rejectedDissents",
    )
  }
})

// ---------------------------------------------------------------------------
// B-7: ASCII section titles survive output hygiene; real JSON dumps do not.
// ---------------------------------------------------------------------------

test("B7: ASCII section titles survive the server pipeline", async (t) => {
  const { client, temp } = await startClient(t)
  await configureProviders(client, {
    m_chair: meetingProvider("m_chair", ["--chair-ascii"]),
    m_summary: meetingProvider("m_summary"),
  })
  const meeting = await createMeeting(client, temp, {
    topic: "ASCII 节标题议题",
    participantIds: ["m_chair", "m_summary"],
    summarizerProviderId: "m_summary",
    chairProviderId: "m_chair",
  })

  const chairFinalText = meeting.chairFinalText ?? ""
  assert.ok(chairFinalText.includes("[采纳]"), `缺少【采纳】标题: ${JSON.stringify(chairFinalText)}`)
  assert.ok(
    chairFinalText.includes("[未采纳异议]"),
    `缺少被硬换行拆开后又拼回的【未采纳异议】标题: ${JSON.stringify(chairFinalText)}`,
  )
  assert.ok(chairFinalText.includes("[残余风险]"), `缺少【残余风险】标题: ${JSON.stringify(chairFinalText)}`)

  // No title may be reported as a filtered dump line.
  assert.ok(
    !(meeting.parseWarnings ?? []).some((warning) => /过滤\s*\d+\s*行疑似原始转储/.test(warning)),
    `标题不得被当作原始转储过滤，实际告警: ${JSON.stringify(meeting.parseWarnings)}`,
  )

  // Structured outcome comes from the chair body, not from the summarizer's plan.
  assert.deepEqual(meeting.finalDecision.adoptedPoints, ["主席采纳点甲"], JSON.stringify(meeting.finalDecision))
  assert.deepEqual(
    meeting.finalDecision.rejectedDissents.map(normalizeDissent),
    [{ point: "异议子项", reason: "理由子项" }],
    JSON.stringify(meeting.finalDecision),
  )
  assert.deepEqual(meeting.finalDecision.openRisks, ["主席风险点丙"], JSON.stringify(meeting.finalDecision))
  assert.ok(
    !meeting.finalDecision.adoptedPoints.some((point) => point.includes("分阶段推进")),
    "采纳要点不得回退到总结者的最终方案",
  )
})

test("B7b: real JSON array dumps are still removed", async (t) => {
  const { client, temp } = await startClient(t)
  await configureProviders(client, {
    m_chair: meetingProvider("m_chair", ["--chair-json"]),
    m_summary: meetingProvider("m_summary"),
  })
  const meeting = await createMeeting(client, temp, {
    topic: "JSON 转储过滤议题",
    participantIds: ["m_chair", "m_summary"],
    summarizerProviderId: "m_summary",
    chairProviderId: "m_chair",
  })

  const chairFinalText = meeting.chairFinalText ?? ""
  assert.ok(!chairFinalText.includes('[{ "a": 1 }]'), `JSON 数组转储未被删除: ${JSON.stringify(chairFinalText)}`)
  assert.ok(!chairFinalText.includes("[1, 2]"), `数字数组转储未被删除: ${JSON.stringify(chairFinalText)}`)
  assert.ok(
    (meeting.parseWarnings ?? []).some((warning) => /疑似原始转储/.test(warning)),
    `被删除的转储行必须记录告警，实际值: ${JSON.stringify(meeting.parseWarnings)}`,
  )
  assert.deepEqual(meeting.finalDecision.openRisks, ["风险丙"], JSON.stringify(meeting.finalDecision))
})

// ---------------------------------------------------------------------------
// N-2: verbatim chair final capture and an independent 64KB truncation signal.
// ---------------------------------------------------------------------------

test("N2: chair final text is verbatim (no injected newlines)", async (t) => {
  const { client, temp } = await startClient(t)
  await configureProviders(client, {
    m_chair: meetingProvider("m_chair", ["--chair-broken"]),
    m_summary: meetingProvider("m_summary"),
  })
  const meeting = await createMeeting(client, temp, {
    topic: "逐字保真议题",
    participantIds: ["m_chair", "m_summary"],
    summarizerProviderId: "m_summary",
    chairProviderId: "m_chair",
  })

  const fixture = await readFile(BROKEN_FIXTURE_PATH, "utf8")
  const expected = fixture.replace(/\r\n/g, "\n").trim()
  assert.equal(
    meeting.chairFinalText,
    expected,
    `chairFinalText 必须与流式正文逐字一致，实际长度 ${meeting.chairFinalText?.length}，期望长度 ${expected.length}`,
  )
})

test("N2b: a raw capture above 64KB records a truncation warning", async (t) => {
  const { client, temp } = await startClient(t)
  await configureProviders(client, {
    m_chair: meetingProvider("m_chair", ["--chair-long"]),
    m_summary: meetingProvider("m_summary"),
  })
  const meeting = await createMeeting(client, temp, {
    topic: "超长终裁议题",
    participantIds: ["m_chair", "m_summary"],
    summarizerProviderId: "m_summary",
    chairProviderId: "m_chair",
  })

  assert.ok(
    (meeting.parseWarnings ?? []).some((warning) => warning.includes("64KB") && warning.includes("截断")),
    `64KB 捕获截断必须产生独立告警，实际值: ${JSON.stringify(meeting.parseWarnings)}`,
  )
})

// ---------------------------------------------------------------------------
// N-3: human override must reject an empty point or reason and not mutate.
// ---------------------------------------------------------------------------

test("N3: human override rejects an empty point and an empty reason", async (t) => {
  const { client, temp } = await startClient(t)
  await configureProviders(client, {
    m_alpha: meetingProvider("m_alpha"),
    m_beta: meetingProvider("m_beta"),
  })
  const meeting = await createMeeting(client, temp, {
    topic: "人工覆写校验议题",
    participantIds: ["m_alpha", "m_beta"],
    summarizerProviderId: "m_alpha",
    chairProviderId: "m_alpha",
  })
  const meetingId = meeting.id
  assert.equal(meeting.humanReview, undefined, JSON.stringify(meeting.humanReview))
  const statusBefore = meeting.decisionStatus

  const emptyPoint = await client.request("tools/call", {
    name: "team_meeting_human_decision",
    arguments: {
      meetingId,
      action: "override",
      rejectedDissents: [{ point: "", reason: "理由" }],
    },
  })
  assert.equal(emptyPoint.isError, true, JSON.stringify(emptyPoint))
  assert.match(JSON.stringify(emptyPoint), /point 不能为空/)

  const emptyReason = await client.request("tools/call", {
    name: "team_meeting_human_decision",
    arguments: {
      meetingId,
      action: "override",
      rejectedDissents: [{ point: "异议", reason: "" }],
    },
  })
  assert.equal(emptyReason.isError, true, JSON.stringify(emptyReason))
  assert.match(JSON.stringify(emptyReason), /reason 不能为空/)

  // Neither rejected call may have written anything.
  const detail = await client.request("tools/call", { name: "team_meeting_detail", arguments: { meetingId } })
  assert.equal(detail.isError, undefined, JSON.stringify(detail))
  const after = detail.structuredContent.meeting
  assert.equal(after.humanReview, undefined, JSON.stringify(after.humanReview))
  assert.equal(after.decisionStatus, statusBefore, JSON.stringify(after.decisionStatus))
})
