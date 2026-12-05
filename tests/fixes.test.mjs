import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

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
    clientInfo: { name: "fixes", version: "1.0.0" },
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

function meetingProvider(id, extra = {}) {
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
    ...extra,
  }
}

function fixtureProvider(id, fixtureArgs, extra = {}) {
  return {
    ...meetingProvider(id),
    custom: {
      name: id,
      executable: process.execPath,
      args: [meetingCli, ...fixtureArgs],
      promptMode: "arg",
      outputFormat: "ndjson",
      color: "#123456",
    },
    ...extra,
  }
}

async function waitForMeeting(client, meetingId, predicate, timeout = 20000) {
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

async function waitForInstallJob(client, providerId, timeout = 25000) {
  const started = Date.now()
  let job
  while (Date.now() - started < timeout) {
    const snapshot = await client.request("tools/call", { name: "team_snapshot", arguments: {} })
    job = snapshot.structuredContent.installJobs?.find((item) => item.providerId === providerId)
    if (job && job.status !== "running") return job
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`install job did not finish: ${JSON.stringify(job)}`)
}

// ---- D1: 会议发言/纪要重复 ----

test("deduplicates meeting text when a CLI emits message and result payloads", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-dedupe-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { ...disabledCore(), dedupe_a: meetingProvider("dedupe_a"), dedupe_b: meetingProvider("dedupe_b") } } },
  })
  for (const id of ["dedupe_a", "dedupe_b"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: { topic: "去重测试", participantIds: ["dedupe_a", "dedupe_b"], rounds: 1, summarizerProviderId: "dedupe_a", cwd: temp },
  })
  const meetingId = created.structuredContent.meeting.id
  const finished = await waitForMeeting(client, meetingId, (meeting) => meeting.status === "finished")
  const utterance = finished.utterances.find((item) => item.providerId === "dedupe_a")
  assert.equal(utterance.status, "done")
  assert.equal((utterance.text.match(/SPOKE:/g) ?? []).length, 1, utterance.text)
  assert.equal((finished.summary.text.match(/议题：fixture 会议议题/g) ?? []).length, 1, finished.summary.text)
})

test("deduplicates deltas followed by the full message and result", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-dedupe-delta-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: {
      patch: {
        providers: {
          ...disabledCore(),
          delta: fixtureProvider("delta", ["--delta-dup"]),
          plain: meetingProvider("plain"),
        },
      },
    },
  })
  for (const id of ["delta", "plain"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: { topic: "增量去重", participantIds: ["delta", "plain"], rounds: 1, summarizerProviderId: "plain", cwd: temp },
  })
  const meetingId = created.structuredContent.meeting.id
  const finished = await waitForMeeting(client, meetingId, (meeting) => meeting.status === "finished")
  const utterance = finished.utterances.find((item) => item.providerId === "delta")
  assert.equal(utterance.status, "done")
  assert.equal((utterance.text.match(/Hello/g) ?? []).length, 1, utterance.text)
  assert.equal(utterance.text.includes("Hello worldHello"), false, utterance.text)
})

// ---- #7: prompt 体积 ----

test("caps meeting prompts below the Windows argv limit", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-prompt-cap-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: {
      patch: {
        providers: {
          ...disabledCore(),
          longspeaker: fixtureProvider("longspeaker", ["--long"]),
          lenprobe: fixtureProvider("lenprobe", ["--report-len"]),
        },
      },
    },
  })
  for (const id of ["longspeaker", "lenprobe"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: { topic: "长会议", participantIds: ["longspeaker", "lenprobe"], rounds: 1, summarizerProviderId: "lenprobe", cwd: temp },
  })
  const meetingId = created.structuredContent.meeting.id
  const finished = await waitForMeeting(client, meetingId, (meeting) => meeting.status === "finished")
  const probe = finished.utterances.find((item) => item.providerId === "lenprobe")
  assert.equal(probe.status, "done")
  const match = /PROMPT_CHARS:(\d+)/.exec(probe.text)
  assert.ok(match, probe.text.slice(0, 200))
  const chars = Number(match[1])
  assert.ok(chars > 500, `prompt too small: ${chars}`)
  assert.ok(chars <= 16_384, `prompt exceeds safe argv budget: ${chars}`)
})

// ---- #10: 超时部分文本 ----

test("marks a timed-out utterance as failed but keeps partial text", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-timeout-"))
  const client = createClient(temp, { CLI_TEAM_MEETING_UTTERANCE_TIMEOUT_MS: "1200" })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: {
      patch: {
        providers: {
          ...disabledCore(),
          hanger: fixtureProvider("hanger", ["--hang"]),
          finisher: meetingProvider("finisher"),
        },
      },
    },
  })
  for (const id of ["hanger", "finisher"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: { topic: "超时测试", participantIds: ["hanger", "finisher"], rounds: 1, summarizerProviderId: "finisher", cwd: temp },
  })
  const meetingId = created.structuredContent.meeting.id
  const finished = await waitForMeeting(client, meetingId, (meeting) => meeting.status === "finished", 25000)
  const hung = finished.utterances.find((item) => item.providerId === "hanger")
  assert.equal(hung.status, "failed", JSON.stringify(hung))
  assert.match(hung.error ?? "", /超时/)
  assert.match(hung.text, /PARTIAL-HANG/, "partial text should be kept")
})

// ---- #8: 创建前复验参与者 ----

test("verifies participant install state before creating a meeting", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-participant-probe-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: {
      patch: {
        providers: {
          ...disabledCore(),
          goodp: meetingProvider("goodp"),
          missingp: {
            name: "Missing CLI",
            executable: "definitely-missing-xyz",
            enabled: true,
            model: "",
            color: "#123456",
            commands: { version: ["--version"], auth: [], install: [], update: [], checkUpdate: [] },
            custom: {
              id: "missingp",
              name: "Missing CLI",
              executable: "definitely-missing-xyz",
              args: [],
              promptMode: "arg",
              outputFormat: "text",
              color: "#123456",
            },
          },
        },
      },
    },
  })
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: { topic: "未安装", participantIds: ["goodp", "missingp"], rounds: 1, cwd: temp },
  })
  assert.equal(created.isError, true, JSON.stringify(created))
  assert.match(JSON.stringify(created), /未安装/)
})

test("verifies participant login state before creating a meeting", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-participant-auth-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: {
      patch: {
        providers: {
          ...disabledCore(),
          gooda: meetingProvider("gooda"),
          loggedout: meetingProvider("loggedout", {
            commands: {
              version: ["--version"],
              auth: [process.execPath, "-e", "console.error('not logged in'); process.exit(1)"],
              install: [],
              update: [],
              checkUpdate: [],
            },
          }),
        },
      },
    },
  })
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: { topic: "未登录", participantIds: ["gooda", "loggedout"], rounds: 1, cwd: temp },
  })
  assert.equal(created.isError, true, JSON.stringify(created))
  assert.match(JSON.stringify(created), /未登录/)
})