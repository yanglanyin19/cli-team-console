// N-3 (server read model) — a persisted final decision that carries rejected
// dissents with an empty point or reason must be filtered on READ, warned about,
// and never rewritten back to disk.
//
// Drives the real `dist/server.mjs` against a mkdtemp data dir; the handwritten
// historical meeting file is written directly to <dataDir>/meetings/.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const SERVER = path.join(root, "dist/server.mjs")

function createClient(dataDir) {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, CLI_TEAM_DATA_DIR: dataDir },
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
    clientInfo: { name: "meeting-history-invalid", version: "1.0.0" },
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

function cleanup(dir) {
  return rm(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
}

/** Handwritten historical record with 7 mixed invalid entries and 1 valid entry. */
function invalidHistoryRecord(id) {
  return {
    id,
    topic: "历史裁决失效议题",
    participants: [
      { providerId: "m_alpha", providerName: "m_alpha" },
      { providerId: "m_beta", providerName: "m_beta" },
    ],
    summarizerProviderId: "m_alpha",
    rounds: 1,
    status: "finished",
    createdAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:05:00.000Z",
    utterances: [],
    decisionStatus: "decided",
    finalDecision: {
      adoptedPoints: ["保留采纳"],
      rejectedDissents: [
        { point: "", reason: "理由" },
        { point: "   ", reason: "理由" },
        { point: "异议甲", reason: "" },
        { point: "异议甲", reason: "   " },
        { point: "缺理由字段" },
        { point: 123, reason: "类型错误" },
        "not-an-object",
        { point: "异议乙", reason: "理由乙" },
      ],
      openRisks: [],
      requiresHumanApproval: false,
    },
    parseWarnings: ["原有告警"],
    revision: 3,
  }
}

async function prepareRecording(t, id) {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-history-"))
  const meetingsDir = path.join(temp, "meetings")
  await mkdir(meetingsDir, { recursive: true })
  const file = path.join(meetingsDir, `${id}.json`)
  await writeFile(file, `${JSON.stringify(invalidHistoryRecord(id), null, 2)}\n`, "utf8")
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  return { temp, file, client, id }
}

test("N3s: a historical record with empty point or reason is filtered on read and warned", async (t) => {
  const id = "meeting_history_invalid_0001"
  const { client } = await prepareRecording(t, id)

  const detail = await client.request("tools/call", {
    name: "team_meeting_detail",
    arguments: { meetingId: id },
  })
  assert.equal(detail.isError, undefined, `N3s: team_meeting_detail 失败：${JSON.stringify(detail).slice(0, 800)}`)

  const meeting = detail.structuredContent.meeting
  const dissents = meeting.finalDecision?.rejectedDissents ?? []
  assert.equal(dissents.length, 1, `N3s: 应只保留 1 条有效未采纳异议，实际 ${JSON.stringify(dissents)}`)
  assert.equal(dissents[0].point, "异议乙", `N3s: 保留项应为异议乙，实际 ${JSON.stringify(dissents[0])}`)
  assert.equal(dissents[0].reason, "理由乙", `N3s: 保留项理由应为理由乙，实际 ${JSON.stringify(dissents[0])}`)
  for (const dissent of dissents) {
    assert.ok(dissent.point.trim().length > 0, `N3s: 不得返回空 point，实际 ${JSON.stringify(dissents)}`)
    assert.ok(dissent.reason.trim().length > 0, `N3s: 不得返回空 reason，实际 ${JSON.stringify(dissents)}`)
  }
  assert.ok(
    !JSON.stringify(dissents).includes("未说明理由"),
    `N3s: 不得生成默认理由，实际 ${JSON.stringify(dissents)}`,
  )
  assert.ok(
    (meeting.parseWarnings ?? []).some((warning) => warning.includes("7 条无效未采纳异议")),
    `N3s: parseWarnings 应精确报告 7 条无效未采纳异议，实际 ${JSON.stringify(meeting.parseWarnings)}`,
  )
  assert.ok(
    (meeting.parseWarnings ?? []).includes("原有告警"),
    `N3s: 原有告警必须保留，实际 ${JSON.stringify(meeting.parseWarnings)}`,
  )
})

test("N3s2: the raw file is not rewritten merely by reading", async (t) => {
  const id = "meeting_history_invalid_0002"
  const { client, file } = await prepareRecording(t, id)

  const before = await readFile(file, "utf8")
  const first = await client.request("tools/call", { name: "team_meeting_detail", arguments: { meetingId: id } })
  assert.equal(first.isError, undefined, `N3s2: 第一次读取失败：${JSON.stringify(first).slice(0, 800)}`)
  const second = await client.request("tools/call", { name: "team_meeting_detail", arguments: { meetingId: id } })
  assert.equal(second.isError, undefined, `N3s2: 第二次读取失败：${JSON.stringify(second).slice(0, 800)}`)
  const after = await readFile(file, "utf8")

  assert.equal(after, before, "N3s2: 读取历史会议不得改写磁盘文件")
})
