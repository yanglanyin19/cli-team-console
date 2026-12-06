import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const meetingCli = path.join(root, "tests/fixtures/meeting-cli.mjs")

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
    clientInfo: { name: "meeting-governance", version: "1.0.0" },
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

function meetingProvider(id) {
  return {
    name: id,
    executable: process.execPath,
    enabled: true,
    model: "",
    color: "#123456",
    custom: {
      name: id,
      executable: process.execPath,
      args: [meetingCli],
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

async function setupProviders(client, ids) {
  await configure(client, { providers: { ...disabledCore(), ...Object.fromEntries(ids.map((id) => [id, meetingProvider(id)])) } })
  for (const id of ids) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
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

const GOVERNANCE_MEETING = {
  id: "meeting_gov",
  topic: "治理视图议题",
  participants: [
    { providerId: "claude", providerName: "Claude Code" },
    { providerId: "codex", providerName: "Codex" },
    { providerId: "qwen", providerName: "QwenCode" },
  ],
  summarizerProviderId: "claude",
  rounds: 1,
  status: "finished",
  createdAt: "2026-12-01T00:00:00.000Z",
  finishedAt: "2026-12-01T00:10:00.000Z",
  chairProviderId: "claude",
  quorumConfig: { minValidSpeakers: 3, minRatio: 1 },
  decisionStatus: "partial_quorum",
  finalDecision: {
    adoptedPoints: ["采纳要点一"],
    rejectedDissents: [{ providerId: "codex", point: "异议甲", reason: "理由乙" }],
    openRisks: ["有效发言方 2 个，低于法定人数 3 个"],
    requiresHumanApproval: true,
  },
  dissentRecords: [
    {
      providerId: "qwen",
      providerName: "QwenCode",
      reason: "CLI 退出码 1",
      cliError: { category: "quota_exhausted", message: "free quota exhausted", httpStatus: 429, retryAfterMs: 60000 },
    },
  ],
  orderSnapshot: {
    orderVersion: 2,
    orderedParticipantIds: ["claude", "codex", "qwen"],
    frozenAt: "2026-12-01T00:00:00.000Z",
    slotStates: { claude: "done", codex: "done", qwen: "failed" },
  },
  utterances: [
    { id: "u1", meetingId: "meeting_gov", round: 1, providerId: "claude", providerName: "Claude Code", status: "done", phase: "chair_opening", seq: 1, text: "开场" },
    { id: "u2", meetingId: "meeting_gov", round: 1, providerId: "claude", providerName: "Claude Code", status: "done", phase: "round", seq: 2, text: "观点" },
    { id: "u3", meetingId: "meeting_gov", round: 1, providerId: "codex", providerName: "Codex", status: "done", phase: "round", seq: 3, text: "观点" },
    { id: "u4", meetingId: "meeting_gov", round: 1, providerId: "qwen", providerName: "QwenCode", status: "failed", phase: "round", seq: 4, text: "", error: "CLI 退出码 1" },
    { id: "u5", meetingId: "meeting_gov", round: 2, providerId: "claude", providerName: "Claude Code", status: "done", phase: "final", seq: 5, text: "裁决" },
  ],
  summary: { text: "结论：分阶段推进。", byCli: true, providerId: "claude", providerName: "Claude Code", createdAt: "2026-12-01T00:09:00.000Z" },
  revision: 7,
}

// ---- pure: governance read model + ADR ----

test("governance view projects chair, decision status, quorum, dissent and the final decision", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-gov-view-"))
  t.after(() => cleanup(temp))
  const governance = await loadModule(temp, "meeting-governance", "src/shared/meeting-governance.ts")

  const view = governance.governanceView(GOVERNANCE_MEETING)
  assert.equal(view.hasGovernance, true)
  assert.equal(view.chairProviderId, "claude")
  assert.equal(view.chairName, "Claude Code")
  assert.equal(view.decisionStatus, "partial_quorum")
  assert.equal(view.decisionLabel, governance.DECISION_STATUS_LABEL.partial_quorum)
  assert.equal(view.decisionTone, "warn")
  // Chair opening / final utterances never count as ordinary valid speakers.
  assert.deepEqual(governance.validSpeakers(GOVERNANCE_MEETING), ["claude", "codex"])
  assert.equal(view.quorum.required, 3)
  assert.equal(view.quorum.valid, 2)
  assert.equal(view.quorum.met, false)
  assert.match(view.quorum.text, /未达标/)
  assert.equal(view.dissent.length, 1)
  assert.equal(view.dissent[0].providerName, "QwenCode")
  assert.equal(view.dissent[0].cliError.category, "quota_exhausted")
  assert.deepEqual(view.final.adoptedPoints, ["采纳要点一"])
  assert.equal(view.final.rejectedDissents[0].point, "异议甲")
  assert.equal(view.final.requiresHumanApproval, true)
  // Finished + governance record + switch on: the human entry is available.
  assert.equal(view.reviewable, true)
  assert.equal(view.humanReview, undefined)
})

test("governance view stays read-only when the chairGovernance switch is off", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-gov-readonly-"))
  t.after(() => cleanup(temp))
  const governance = await loadModule(temp, "meeting-governance", "src/shared/meeting-governance.ts")
  const features = await loadModule(temp, "features", "src/shared/features.ts")

  const flags = features.normalizeFeatureFlags({ chairGovernance: false })
  const view = governance.governanceView(GOVERNANCE_MEETING, flags)
  // Historical fields are still shown...
  assert.equal(view.hasGovernance, true)
  assert.equal(view.decisionStatus, "partial_quorum")
  assert.equal(view.final.adoptedPoints.length, 1)
  // ...but the human confirm/override entry is not offered.
  assert.equal(view.reviewable, false)
  assert.match(view.reviewBlockedReason, /只读/)

  const legacy = governance.governanceView({ ...GOVERNANCE_MEETING, chairProviderId: undefined, decisionStatus: undefined, finalDecision: undefined, dissentRecords: undefined })
  assert.equal(legacy.hasGovernance, false)
  assert.equal(legacy.reviewable, false)
})

test("a running meeting cannot be confirmed or overridden", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-gov-running-"))
  t.after(() => cleanup(temp))
  const governance = await loadModule(temp, "meeting-governance", "src/shared/meeting-governance.ts")
  const view = governance.governanceView({ ...GOVERNANCE_MEETING, status: "running" })
  assert.equal(view.reviewable, false)
  assert.match(view.reviewBlockedReason, /结束后/)
})

test("ADR export is pure, complete and read-only", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-gov-adr-"))
  t.after(() => cleanup(temp))
  const governance = await loadModule(temp, "meeting-governance", "src/shared/meeting-governance.ts")

  const adr = governance.buildMeetingAdr(GOVERNANCE_MEETING, "2026-12-05T00:00:00.000Z")
  assert.match(adr, /# ADR：治理视图议题/)
  assert.match(adr, /- 会议 ID：meeting_gov/)
  assert.match(adr, /- 主席：Claude Code/)
  assert.match(adr, /部分达标/)
  assert.match(adr, /有效发言 2 \/ 需要 3/)
  assert.match(adr, /## 采纳要点[\s\S]*采纳要点一/)
  assert.match(adr, /## 未采纳异议[\s\S]*异议甲：理由乙/)
  assert.match(adr, /## 残余风险[\s\S]*低于法定人数 3 个/)
  assert.match(adr, /## 缺席与异议记录[\s\S]*QwenCode（qwen）：CLI 退出码 1/)
  assert.match(adr, /## 人工确认[\s\S]*未人工确认（该裁决要求人工确认）/)
  assert.match(adr, /## 会议纪要[\s\S]*分阶段推进/)
  assert.match(adr, /不含任何任务归属、配置或代码写入/)
  // Same facts, same document.
  assert.equal(adr, governance.buildMeetingAdr(GOVERNANCE_MEETING, "2026-12-05T00:00:00.000Z"))

  const overridden = governance.buildMeetingAdr({
    ...GOVERNANCE_MEETING,
    decisionStatus: "human_override",
    humanReview: { action: "override", note: "人工收口", at: "2026-12-05T01:00:00.000Z" },
  })
  assert.match(overridden, /人工覆写（human_override）/)
  assert.match(overridden, /人工已覆写（2026-12-05T01:00:00.000Z）：人工收口/)
})

test("B6: ADR contains the full chair final text including text beyond 4000 chars", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-gov-adr-b6-"))
  t.after(() => cleanup(temp))
  const governance = await loadModule(temp, "meeting-governance", "src/shared/meeting-governance.ts")

  const tailMarker = "TAIL-MARKER-END"
  const longChairText = `${"主席原始终裁审计正文内容。".repeat(380)}\n${tailMarker}`
  assert.ok(longChairText.length > 4000, `测试夹具长度必须大于 4000，实际为 ${longChairText.length}`)

  const adr = governance.buildMeetingAdr(
    {
      ...GOVERNANCE_MEETING,
      chairFinalText: longChairText,
      parseWarnings: [],
    },
    "2026-12-05T00:00:00.000Z",
  )

  assert.match(adr, /## 主席原始终裁/)
  assert.ok(adr.includes(longChairText), "ADR 必须完整输出 chairFinalText，不得做二次裁剪")
  assert.ok(adr.includes(tailMarker), "ADR 必须包含 4000 字符之后的唯一尾串")
  assert.match(adr, /- 原文状态：未截断/)

  const truncatedAdr = governance.buildMeetingAdr(
    {
      ...GOVERNANCE_MEETING,
      chairFinalText: longChairText,
      parseWarnings: ["主席原始终裁超过上限，已截断"],
    },
    "2026-12-05T00:00:00.000Z",
  )
  assert.match(truncatedAdr, /- 原文状态：.*已截断/)

  const filteredAdr = governance.buildMeetingAdr(
    {
      ...GOVERNANCE_MEETING,
      chairFinalText: longChairText,
      parseWarnings: ["已过滤部分控制字符噪音"],
    },
    "2026-12-05T00:00:00.000Z",
  )
  assert.match(filteredAdr, /- 原文状态：.*已清洗/)
})

test("B6b: ADR reports a missing chair final text", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-gov-adr-b6b-"))
  t.after(() => cleanup(temp))
  const governance = await loadModule(temp, "meeting-governance", "src/shared/meeting-governance.ts")

  const adr = governance.buildMeetingAdr(
    {
      ...GOVERNANCE_MEETING,
      chairFinalText: undefined,
    },
    "2026-12-05T00:00:00.000Z",
  )

  assert.match(adr, /## 主席原始终裁/)
  assert.ok(adr.includes("（未记录主席原始终裁正文）"), "缺少 chairFinalText 时必须明确说明未记录")
  assert.match(adr, /- 原文状态：/)
})

// ---- integration: chair governance, human review and ADR ----

test("chair governance records a decision and supports human approve, override and ADR export", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-gov-run-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await setupProviders(client, ["m_alpha", "m_beta"])

  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: {
      topic: "治理裁决议题",
      participantIds: ["m_alpha", "m_beta"],
      rounds: 1,
      summarizerProviderId: "m_alpha",
      chairProviderId: "m_alpha",
      cwd: temp,
    },
  })
  assert.equal(created.isError, undefined, JSON.stringify(created))
  const meetingId = created.structuredContent.meeting.id
  const finished = await waitForMeeting(client, meetingId, (meeting) => meeting.status === "finished")

  // Chair opening + final adjudication both ran for the declared chair only.
  assert.equal(finished.chairProviderId, "m_alpha")
  const chairUtterances = finished.utterances.filter((utterance) => utterance.phase === "chair_opening" || utterance.phase === "final")
  assert.equal(chairUtterances.length, 2, JSON.stringify(finished.utterances))
  assert.ok(chairUtterances.every((utterance) => utterance.providerId === "m_alpha"))
  assert.equal(finished.decisionStatus, "decided")
  assert.ok(finished.finalDecision.adoptedPoints.some((point) => point.includes("采纳要点一")), JSON.stringify(finished.finalDecision))
  assert.ok(finished.finalDecision.rejectedDissents.some((item) => item.point.includes("异议甲")))
  assert.ok(finished.finalDecision.openRisks.some((risk) => risk.includes("风险丙")))
  assert.equal(finished.finalDecision.requiresHumanApproval, false)
  assert.equal(finished.dissentRecords.length, 0)

  // Read-only ADR export.
  const adr = await client.request("tools/call", { name: "team_meeting_adr", arguments: { meetingId } })
  assert.equal(adr.isError, undefined, JSON.stringify(adr))
  const markdown = adr.structuredContent.adr.markdown
  assert.match(markdown, /# ADR：治理裁决议题/)
  assert.match(markdown, /采纳要点一/)
  assert.match(markdown, /不含任何任务归属、配置或代码写入/)
  assert.equal(adr.structuredContent.adr.meetingId, meetingId)

  // Human confirmation.
  const approved = await client.request("tools/call", {
    name: "team_meeting_human_decision",
    arguments: { meetingId, action: "approved", note: "已与业务确认" },
  })
  assert.equal(approved.isError, undefined, JSON.stringify(approved))
  assert.equal(approved.structuredContent.meeting.humanReview.action, "approved")
  assert.equal(approved.structuredContent.meeting.humanReview.note, "已与业务确认")
  assert.equal(approved.structuredContent.meeting.decisionStatus, "decided")

  // Human override replaces the final decision and marks the status.
  const overridden = await client.request("tools/call", {
    name: "team_meeting_human_decision",
    arguments: {
      meetingId,
      action: "override",
      note: "人工收口",
      adoptedPoints: ["人工采纳点"],
      rejectedDissents: [{ point: "人工异议", reason: "人工理由" }],
      openRisks: ["人工风险"],
    },
  })
  assert.equal(overridden.isError, undefined, JSON.stringify(overridden))
  const overriddenMeeting = overridden.structuredContent.meeting
  assert.equal(overriddenMeeting.decisionStatus, "human_override")
  assert.equal(overriddenMeeting.humanReview.action, "override")
  assert.deepEqual(overriddenMeeting.finalDecision.adoptedPoints, ["人工采纳点"])
  assert.equal(overriddenMeeting.finalDecision.rejectedDissents[0].point, "人工异议")
  assert.deepEqual(overriddenMeeting.finalDecision.openRisks, ["人工风险"])
  assert.equal(overriddenMeeting.finalDecision.requiresHumanApproval, false)

  // The override survives a restart (single write path, persisted meeting facts).
  const detail = await client.request("tools/call", { name: "team_meeting_detail", arguments: { meetingId } })
  assert.equal(detail.structuredContent.meeting.decisionStatus, "human_override")
  assert.equal(detail.structuredContent.meeting.humanReview.action, "override")

  // Governance never becomes a task-ownership writer.
  const illegal = await client.request("tools/call", {
    name: "team_meeting_human_decision",
    arguments: { meetingId, action: "approved", assignee: "m_beta" },
  })
  assert.equal(illegal.isError, true, JSON.stringify(illegal))
  assert.match(JSON.stringify(illegal), /归属|回写/)

  const unknownMeeting = await client.request("tools/call", {
    name: "team_meeting_human_decision",
    arguments: { meetingId: "meeting_missing", action: "approved" },
  })
  assert.equal(unknownMeeting.isError, true, JSON.stringify(unknownMeeting))
})

test("chairGovernance off degrades to a plain sequential discussion and keeps history read-only", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-gov-off-"))
  const client = createClient(temp, { CLI_TEAM_MEETING_CHAIR_GOVERNANCE: "0" })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await setupProviders(client, ["m_alpha", "m_beta"])

  const snapshot = await client.request("tools/call", { name: "team_snapshot", arguments: {} })
  assert.equal(snapshot.structuredContent.features.chairGovernance, false)

  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: {
      topic: "降级议题",
      participantIds: ["m_alpha", "m_beta"],
      rounds: 1,
      summarizerProviderId: "m_alpha",
      chairProviderId: "m_alpha",
      cwd: temp,
    },
  })
  assert.equal(created.isError, undefined, JSON.stringify(created))
  const meetingId = created.structuredContent.meeting.id
  const finished = await waitForMeeting(client, meetingId, (meeting) => meeting.status === "finished")

  // No chair, no adjudication, no governance fields at all.
  assert.equal(finished.chairProviderId, undefined)
  assert.equal(finished.quorumConfig, undefined)
  assert.equal(finished.decisionStatus, undefined)
  assert.equal(finished.finalDecision, undefined)
  assert.equal(finished.dissentRecords, undefined)
  assert.ok(finished.utterances.every((utterance) => !utterance.phase || utterance.phase === "round"))
  assert.equal(finished.utterances.filter((utterance) => utterance.status === "done").length, 2)
  // It is still a normal discussion with minutes.
  assert.equal(finished.summary.byCli, true)
  assert.ok((finished.notes ?? []).some((note) => note.includes("主席治理开关已关闭")))

  // The human entry is refused while the switch is off.
  const refused = await client.request("tools/call", {
    name: "team_meeting_human_decision",
    arguments: { meetingId, action: "approved" },
  })
  assert.equal(refused.isError, true, JSON.stringify(refused))
  assert.match(JSON.stringify(refused), /只读/)

  // Read-only ADR export still works for the degraded meeting.
  const adr = await client.request("tools/call", { name: "team_meeting_adr", arguments: { meetingId } })
  assert.equal(adr.isError, undefined, JSON.stringify(adr))
  assert.match(adr.structuredContent.adr.markdown, /未设主席/)
})

// ---- B-T2: 总结降级不升级为裁决失败 ----

function providerWithFlags(id, flags) {
  const base = meetingProvider(id)
  return { ...base, custom: { ...base.custom, args: [meetingCli, ...flags] } }
}

test("B-T2: chair succeeds while summarizer degrades and the decision still counts as decided (fail-closed)", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-gov-bt2-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)

  // Chair emits the real broken chair final text (--chair-broken).
  // Summarizer emits an invalid JSON dump (--json-summary) -> degraded fallback summary.
  const chair = providerWithFlags("m_chair", ["--chair-broken"])
  const summary = providerWithFlags("m_summary", ["--json-summary"])
  await configure(client, { providers: { ...disabledCore(), m_chair: chair, m_summary: summary } })
  for (const id of ["m_chair", "m_summary"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }

  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: {
      topic: "总结降级议题",
      participantIds: ["m_chair", "m_summary"],
      rounds: 1,
      summarizerProviderId: "m_summary",
      chairProviderId: "m_chair",
      cwd: temp,
    },
  })
  assert.equal(created.isError, undefined, JSON.stringify(created))
  const meetingId = created.structuredContent.meeting.id
  const finished = await waitForMeeting(client, meetingId, (meeting) => meeting.status === "finished")

  // The chair produced its final text, so the chair stage is ok.
  assert.equal(finished.chairDecisionStatus, "ok", JSON.stringify(finished))
  // The summarizer degraded (invalid JSON dump -> structured fallback), but that
  // must never be promoted into a decision failure.
  assert.equal(finished.summaryStatus, "degraded", JSON.stringify(finished))
  assert.notEqual(finished.decisionStatus, "unavailable", JSON.stringify(finished))
  assert.equal(finished.decisionStatus, "decided", JSON.stringify(finished))
  // Fail-closed: a degraded summary still requires human sign-off.
  assert.equal(finished.finalDecision.requiresHumanApproval, true, JSON.stringify(finished.finalDecision))
  // The raw chair final text is preserved.
  assert.equal(typeof finished.chairFinalText, "string", JSON.stringify(finished.chairFinalText))
  assert.ok(finished.chairFinalText.trim().length > 0, "chairFinalText must not be empty")
})
