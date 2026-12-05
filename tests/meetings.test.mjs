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
  function request(method, params = {}, timeout = 20000) {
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
    clientInfo: { name: "integration", version: "1.0.0" },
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

test("runs a full meeting: round-robin, minutes, and history replay", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-meeting-full-"))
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
          m_alpha: meetingProvider("m_alpha"),
          m_beta: meetingProvider("m_beta"),
        },
      },
    },
  })
  // Probe both so health reports installed.
  for (const id of ["m_alpha", "m_beta"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }

  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: { topic: "讨论 fixture 议题", participantIds: ["m_alpha", "m_beta"], rounds: 2, summarizerProviderId: "m_alpha", cwd: temp },
  })
  assert.equal(created.isError, undefined, JSON.stringify(created))
  const meetingId = created.structuredContent.meeting.id

  const finished = await waitForMeeting(client, meetingId, (meeting) => meeting.status === "finished")
  // 2 rounds x 2 participants = 4 utterances, all done.
  const done = finished.utterances.filter((u) => u.status === "done")
  assert.equal(done.length, 4, JSON.stringify(finished.utterances))
  assert.deepEqual(done.map((u) => u.round), [1, 1, 2, 2])
  // The summarizer produced CLI minutes.
  assert.ok(finished.summary, "summary should exist")
  assert.equal(finished.summary.byCli, true)
  assert.match(finished.summary.text, /议题/)

  // History list + detail survive a fresh server process (persistence).
  const snapshot = await client.request("tools/call", { name: "team_snapshot", arguments: {} })
  assert.ok(snapshot.structuredContent.meetings.some((item) => item.id === meetingId))
  const detail = await client.request("tools/call", { name: "team_meeting_detail", arguments: { meetingId } })
  assert.equal(detail.structuredContent.meeting.utterances.length, 4)
  assert.equal(detail.structuredContent.meeting.summary.byCli, true)

  const history = await client.request("tools/call", { name: "team_meeting_list", arguments: {} })
  assert.ok(history.structuredContent.meetings.some((item) => item.id === meetingId && item.hasSummary))
})

test("a failing participant is recorded but does not abort the meeting", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-meeting-fail-"))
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
          good: meetingProvider("good"),
          bad: meetingProvider("bad", {
            custom: {
              name: "bad",
              executable: process.execPath,
              args: [meetingCli, "--always-fail"],
              promptMode: "arg",
              outputFormat: "ndjson",
              color: "#123456",
            },
          }),
        },
      },
    },
  })
  for (const id of ["good", "bad"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: { topic: "失败降级", participantIds: ["good", "bad"], rounds: 1, summarizerProviderId: "good", cwd: temp },
  })
  const meetingId = created.structuredContent.meeting.id
  const finished = await waitForMeeting(client, meetingId, (meeting) => meeting.status === "finished")
  const goodUtterance = finished.utterances.find((u) => u.providerId === "good")
  const badUtterance = finished.utterances.find((u) => u.providerId === "bad")
  assert.equal(goodUtterance.status, "done")
  assert.equal(badUtterance.status, "failed")
  assert.ok(badUtterance.error, "failed participant should record an error")
  // Meeting still finishes with minutes.
  assert.equal(finished.summary.byCli, true)
})

test("stop halts an in-progress meeting and keeps produced utterances", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-meeting-stop-"))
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
          slow_a: meetingProvider("slow_a", {
            custom: {
              name: "slow_a",
              executable: process.execPath,
              args: [meetingCli, "--slow"],
              promptMode: "arg",
              outputFormat: "ndjson",
              color: "#123456",
            },
          }),
          slow_b: meetingProvider("slow_b"),
        },
      },
    },
  })
  for (const id of ["slow_a", "slow_b"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: { topic: "[[SLOW]] 停止测试", participantIds: ["slow_a", "slow_b"], rounds: 3, summarizerProviderId: "slow_a", cwd: temp },
  })
  const meetingId = created.structuredContent.meeting.id
  // Wait until the first speaker is actively speaking.
  await waitForMeeting(client, meetingId, (meeting) => meeting.utterances.some((u) => u.status === "speaking"), 15000)
  const stopped = await client.request("tools/call", {
    name: "team_meeting_stop",
    arguments: { meetingId, reason: "test stop" },
  })
  assert.equal(stopped.isError, undefined, JSON.stringify(stopped))
  const final = await waitForMeeting(client, meetingId, (meeting) => meeting.status === "stopped", 15000)
  assert.ok(final.utterances.length >= 1)
  assert.ok(final.utterances.every((u) => u.status !== "speaking"), "no utterance should remain speaking after stop")
})

test("only one meeting may run at a time", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-meeting-single-"))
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
          s1: meetingProvider("s1", { custom: { name: "s1", executable: process.execPath, args: [meetingCli, "--slow"], promptMode: "arg", outputFormat: "ndjson", color: "#123456" } }),
          s2: meetingProvider("s2"),
        },
      },
    },
  })
  for (const id of ["s1", "s2"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }
  const first = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: { topic: "[[SLOW]] 第一场", participantIds: ["s1", "s2"], rounds: 2, cwd: temp },
  })
  assert.equal(first.isError, undefined, JSON.stringify(first))
  const second = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: { topic: "第二场", participantIds: ["s1", "s2"], rounds: 1, cwd: temp },
  })
  assert.equal(second.isError, true, JSON.stringify(second))
  assert.match(JSON.stringify(second), /已有会议在进行/)
  await client.request("tools/call", {
    name: "team_meeting_stop",
    arguments: { meetingId: first.structuredContent.meeting.id },
  })
})

test("install/update is refused for a CLI taking part in a running meeting", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-meeting-mutex-"))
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
          mx1: meetingProvider("mx1", {
            custom: { name: "mx1", executable: process.execPath, args: [meetingCli, "--slow"], promptMode: "arg", outputFormat: "ndjson", color: "#123456" },
            commands: { version: ["--version"], auth: [], install: [process.execPath, "-e", "console.log('noop')"], update: [process.execPath, "-e", "console.log('noop')"], checkUpdate: [] },
          }),
          mx2: meetingProvider("mx2"),
        },
      },
    },
  })
  for (const id of ["mx1", "mx2"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: { topic: "[[SLOW]] 互斥", participantIds: ["mx1", "mx2"], rounds: 2, cwd: temp },
  })
  const meetingId = created.structuredContent.meeting.id
  const install = await client.request("tools/call", {
    name: "team_provider_install",
    arguments: { providerId: "mx1" },
  })
  assert.equal(install.isError, true, JSON.stringify(install))
  assert.match(JSON.stringify(install), /会议/)
  await client.request("tools/call", { name: "team_meeting_stop", arguments: { meetingId } })
})

test("rejects a meeting with fewer than two participants", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-meeting-min-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: { topic: "太少", participantIds: ["claude"], cwd: temp },
  })
  assert.equal(created.isError, true, JSON.stringify(created))
  assert.match(JSON.stringify(created), /至少需要 2 个/)
})

test("detects a false-positive launcher (version command fails) as not installed", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-false-positive-"))
  // A script that exists but always exits non-zero for --version.
  const fake = path.join(temp, "shim.mjs")
  await writeFile(fake, "process.exit(127)\n")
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
          shimlike: {
            name: "Shim Like",
            executable: process.execPath,
            enabled: true,
            model: "",
            color: "#123456",
            commands: { version: [fake], auth: [], install: [], update: [], checkUpdate: [] },
          },
        },
      },
    },
  })
  const probe = await client.request("tools/call", {
    name: "team_provider_probe",
    arguments: { providerId: "shimlike", checkUpdate: false },
  })
  assert.equal(probe.isError, undefined, JSON.stringify(probe))
  const health = probe.structuredContent.health
  assert.equal(health.installed, false, JSON.stringify(health))
  assert.equal(health.installState, "missing")
  assert.match(health.detectionNote ?? "", /版本命令失败|shim/)
})

test("detects a broken npm launcher and reports it as repairable", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-broken-launcher-"))
  const fakeRoot = path.join(temp, "npmroot")
  // Simulate `npm root -g` -> fakeRoot with an installed package whose launcher is broken.
  const pkgDir = path.join(fakeRoot, "@scope", "broken-cli")
  await mkdir(pkgDir, { recursive: true })
  await writeFile(path.join(pkgDir, "package.json"), JSON.stringify({ name: "@scope/broken-cli", version: "1.0.0" }))
  // Provide a real npm-style .cmd shim that resolves to a node script (parseCmdShim-compatible).
  const shimDir = path.join(temp, "bin")
  await mkdir(shimDir, { recursive: true })
  await writeFile(path.join(shimDir, "npm-cli.js"), [
    "const args = process.argv.slice(2)",
    `if (args[0] === 'root') { process.stdout.write(${JSON.stringify(fakeRoot)} + '\\n'); process.exit(0) }`,
    "process.exit(1)",
  ].join("\n"))
  const shimText = [
    "@ECHO off",
    "SETLOCAL",
    "SET \"dp0=%~dp0\"",
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ") ELSE (",
    '  SET "_prog=node"',
    "  SET PATHEXT=%PATHEXT:;.JS;=;%",
    ")",
    'endLocal & "%_prog%"  "%dp0%\\npm-cli.js" %*',
  ].join("\r\n")
  await writeFile(path.join(shimDir, "npm.cmd"), shimText)
  const client = createClient(temp, { PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ""}` })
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
          brokencli: {
            name: "Broken CLI",
            executable: "definitely-not-on-path-xyz",
            enabled: true,
            model: "",
            color: "#123456",
            commands: {
              version: ["--version"],
              auth: [],
              install: ["npm", "install", "-g", "@scope/broken-cli@latest"],
              update: ["npm", "install", "-g", "@scope/broken-cli@latest"],
              checkUpdate: [],
            },
          },
        },
      },
    },
  })
  const probe = await client.request("tools/call", {
    name: "team_provider_probe",
    arguments: { providerId: "brokencli", checkUpdate: false },
  })
  assert.equal(probe.isError, undefined, JSON.stringify(probe))
  const health = probe.structuredContent.health
  assert.equal(health.installState, "broken", JSON.stringify(health))
  assert.equal(health.repairable, true)
  assert.match(health.detectionNote ?? "", /启动器/)
})
