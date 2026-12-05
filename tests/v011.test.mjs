import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import fs from "node:fs"
import { existsSync, readdirSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const meetingCli = path.join(root, "tests/fixtures/meeting-cli.mjs")
const CORE_PROVIDER_IDS = ["claude", "codex", "codebuddy", "qwen", "doubao", "kimi", "stepcode", "opencode", "antigravity"]

function disabledCore() {
  return Object.fromEntries(CORE_PROVIDER_IDS.map((id) => [id, { enabled: false }]))
}

function createClient(temp, extraEnv = {}, options = {}) {
  const child = spawn(process.execPath, [path.join(root, "dist/server.mjs")], {
    env: { ...process.env, CLI_TEAM_DATA_DIR: temp, ...extraEnv },
    cwd: options.cwd,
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
      if (message.method === "roots/list" && message.id !== undefined) {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { roots: options.roots ?? [] } })}\n`)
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
  function request(method, params = {}, timeout = 25000, meta) {
    const id = ++sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`${method} timed out: ${stderr.slice(-1500)}`))
      }, timeout)
      pending.set(id, { resolve, reject, timer })
      const payload = { jsonrpc: "2.0", id, method, params }
      if (meta) payload.params = { ...params, _meta: meta }
      child.stdin.write(`${JSON.stringify(payload)}\n`)
    })
  }
  return { child, request }
}

async function initClient(client, { roots = false } = {}) {
  await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: roots ? { roots: {} } : {},
    clientInfo: { name: "regression-011", version: "1.0.0" },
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

test("restores doubao/antigravity with individual-use warnings and drops trae", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-restored-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  const snapshot = await client.request("tools/call", { name: "team_snapshot", arguments: {} })
  const providers = snapshot.structuredContent.config.providers
  for (const id of ["doubao", "antigravity"]) {
    assert.ok(providers[id], `${id} must be present`)
    assert.equal(providers[id].enabled, true, `${id} must default enabled`)
  }
  assert.equal(providers.doubao.individualUse, "yes")
  assert.equal(providers.doubao.individualUseNotice, undefined)
  assert.equal(providers.trae, undefined, "trae must not be present")
  assert.equal(providers.antigravity.individualUse, "conditional")
  assert.match(providers.antigravity.individualUseNotice ?? "", /香港|澳门/)
  assert.match(providers.antigravity.individualUseNotice ?? "", /中国大陆/)
  assert.deepEqual(providers.doubao.commands.install.slice(-1), ["--registry=https://registry.npmjs.org/"])
  assert.ok(providers.doubao.commands.update.length > 0)
  assert.ok(providers.doubao.commands.checkUpdate.length > 0)
  assert.equal(providers.antigravity.commands.update[0], "agy")
  for (const id of ["antigravity"]) {
    assert.equal(providers[id].commands.install[0], "powershell", `${id} must have a PowerShell installer`)
    assert.ok(providers[id].commands.update.length > 0, `${id} must have an update command`)
    assert.deepEqual(providers[id].commands.version, ["--version"])
    assert.equal(providers[id].commands.checkUpdate.length, 0)
    assert.match(providers[id].updateCheckNote ?? "", /无公开版本端点/)
  }
  assert.equal(providers.iflow, undefined, "still-removed iflow must stay absent")
  const addRemoved = await client.request("tools/call", { name: "team_provider_add", arguments: { providerId: "iflow" } })
  assert.equal(addRemoved.isError, true)
})

test("exposes real scheduler state including same-cwd mutex", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-scheduler-"))
  const workspace = path.join(temp, "ws")
  await mkdir(workspace, { recursive: true })
  const slow = path.join(temp, "slow-cli.mjs")
  await writeFile(slow, "await new Promise((r) => setTimeout(r, 900)); console.log('SLOW_DONE')\n")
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
        maxParallel: 2,
        providers: {
          ...disabledCore(),
          slowcli: {
            name: "Slow CLI",
            executable: process.execPath,
            enabled: true,
            model: "",
            color: "#123456",
            custom: {
              name: "Slow CLI",
              executable: process.execPath,
              args: [slow],
              promptMode: "arg",
              outputFormat: "text",
              color: "#123456",
            },
          },
        },
      },
    },
  })
  const delegated = await client.request(
    "tools/call",
    {
      name: "team_delegate",
      arguments: {
        title: "Scheduler test",
        tasks: [
          { providerId: "slowcli", title: "Edit A", prompt: "A", mode: "edit", worktree: false, cwd: workspace },
          { providerId: "slowcli", title: "Edit B", prompt: "B", mode: "edit", worktree: false, cwd: workspace },
        ],
      },
    },
    20000,
    { "com.qoder/request-context-v1": { cwd: temp, additionalDirectories: [] } },
  )
  assert.equal(delegated.isError, undefined, JSON.stringify(delegated))
  const taskIds = delegated.structuredContent.tasks.map((task) => task.id)
  let observed = null
  const started = Date.now()
  while (Date.now() - started < 8000) {
    const snapshot = await client.request("tools/call", { name: "team_snapshot", arguments: {} })
    const scheduler = snapshot.structuredContent.scheduler
    if (!observed) observed = scheduler
    if (scheduler && scheduler.cwdBlockedQueued >= 1) { observed = scheduler; break }
    await new Promise((resolve) => setTimeout(resolve, 60))
  }
  assert.ok(observed, "scheduler missing from snapshot")
  assert.equal(observed.maxParallel, 2)
  assert.ok(observed.runningCount >= 1)
  assert.ok(observed.cwdBlockedQueued >= 1, `cwd mutex not observed: ${JSON.stringify(observed)}`)
  const waited = await client.request("tools/call", {
    name: "team_wait",
    arguments: { taskIds, timeoutMs: 15000, waitFor: "all" },
  }, 20000)
  assert.equal(waited.structuredContent.timedOut, false)
  assert.ok(waited.structuredContent.tasks.every((task) => task.status === "succeeded"))
})

test("writes meeting minutes into the workspace and returns the file path", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-minutes-"))
  const workspace = path.join(temp, "workspace")
  await mkdir(workspace, { recursive: true })
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { ...disabledCore(), min_a: meetingProvider("min_a"), min_b: meetingProvider("min_b") } } },
  })
  for (const id of ["min_a", "min_b"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: {
      topic: "SQLite WAL 讨论",
      participantIds: ["min_a", "min_b"],
      rounds: 1,
      summarizerProviderId: "min_a",
      cwd: workspace,
    },
  })
  assert.equal(created.isError, undefined, JSON.stringify(created))
  const meetingId = created.structuredContent.meeting.id
  assert.equal(created.structuredContent.meeting.workspaceDir, await realpath(workspace))
  const finished = await waitForMeeting(client, meetingId, (meeting) => meeting.status === "finished")
  assert.ok(finished.summary?.filePath, JSON.stringify(finished.summary))
  assert.ok(finished.summary.filePath.startsWith(await realpath(workspace)), finished.summary.filePath)
  const content = await readFile(finished.summary.filePath, "utf8")
  assert.match(content, /会议纪要：SQLite WAL 讨论/)
  assert.match(content, /【各方观点】/)
  assert.match(content, /【最终方案】/)
  assert.equal(finished.summary.fileError, undefined)
})

test("reports a readable file error when the minutes workspace disappears", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-minutes-fail-"))
  const workspace = path.join(temp, "workspace")
  await mkdir(workspace, { recursive: true })
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { ...disabledCore(), fail_a: meetingProvider("fail_a"), fail_b: meetingProvider("fail_b") } } },
  })
  for (const id of ["fail_a", "fail_b"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: { topic: "落盘失败", participantIds: ["fail_a", "fail_b"], rounds: 1, summarizerProviderId: "fail_a", cwd: workspace },
  })
  const meetingId = created.structuredContent.meeting.id
  // Replace the workspace directory with a file so the final write fails.
  await rm(workspace, { recursive: true, force: true })
  await writeFile(workspace, "blocked")
  const finished = await waitForMeeting(client, meetingId, (meeting) => meeting.status === "finished")
  assert.ok(finished.summary?.text, "summary text must still be available")
  assert.equal(finished.summary.filePath, undefined)
  assert.match(finished.summary.fileError ?? "", /写入失败|无法解析/)
})


test("resolves minutes workspace from MCP roots when available", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-roots-"))
  const workspace = await mkdtemp(path.join(os.tmpdir(), "cli-team-roots-ws-"))
  const client = createClient(temp, {}, { roots: [{ uri: pathToFileURL(workspace).href, name: "workspace" }] })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
    await cleanup(workspace)
  })
  await initClient(client, { roots: true })
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { ...disabledCore(), r_a: meetingProvider("r_a"), r_b: meetingProvider("r_b") } } },
  })
  for (const id of ["r_a", "r_b"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }
  const preview = await client.request("tools/call", { name: "team_meeting_workspace", arguments: {} })
  assert.equal(preview.structuredContent.workspace.dir, await realpath(workspace))
  assert.equal(preview.structuredContent.workspace.source, "roots")
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: {
      topic: "roots 工作空间",
      participantIds: ["r_a", "r_b"],
      rounds: 1,
      summarizerProviderId: "r_a",
      cwd: workspace,
    },
  })
  assert.equal(created.isError, undefined, JSON.stringify(created))
  assert.equal(created.structuredContent.meeting.workspaceDir, await realpath(workspace))
  const meetingId = created.structuredContent.meeting.id
  const finished = await waitForMeeting(client, meetingId, (meeting) => meeting.status === "finished")
  assert.ok(finished.summary?.filePath?.startsWith(path.join(await realpath(workspace), "meetings")), finished.summary?.filePath)
})

test("ignores server process cwd and falls back to the data dir (process layer removed)", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-process-cwd-"))
  const workspace = await mkdtemp(path.join(os.tmpdir(), "cli-team-process-ws-"))
  const client = createClient(temp, {}, { cwd: workspace })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
    await cleanup(workspace)
  })
  await initClient(client)
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { ...disabledCore(), p_a: meetingProvider("p_a"), p_b: meetingProvider("p_b") } } },
  })
  for (const id of ["p_a", "p_b"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }
  const preview = await client.request("tools/call", { name: "team_meeting_workspace", arguments: {} })
  assert.equal(await realpath(preview.structuredContent.workspace.dir), await realpath(temp))
  assert.equal(preview.structuredContent.workspace.source, "data")
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: {
      topic: "process cwd ignored",
      participantIds: ["p_a", "p_b"],
      rounds: 1,
      summarizerProviderId: "p_a",
      cwd: temp,
    },
  })
  assert.equal(created.isError, undefined, JSON.stringify(created))
  await waitForMeeting(client, created.structuredContent.meeting.id, (meeting) => meeting.status === "finished")
})

test("falls back to the plugin data dir and flags it when no workspace can be resolved", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-data-fallback-"))
  // cwd = repo root == plugin root, so process cwd must be rejected.
  const client = createClient(temp, {}, { cwd: root })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { ...disabledCore(), d_a: meetingProvider("d_a"), d_b: meetingProvider("d_b") } } },
  })
  for (const id of ["d_a", "d_b"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }
  const preview = await client.request("tools/call", { name: "team_meeting_workspace", arguments: {} })
  assert.equal(await realpath(preview.structuredContent.workspace.dir), await realpath(temp))
  assert.equal(preview.structuredContent.workspace.source, "data")
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: {
      topic: "data fallback",
      participantIds: ["d_a", "d_b"],
      rounds: 1,
      summarizerProviderId: "d_a",
      cwd: temp,
    },
  })
  assert.equal(created.isError, undefined, JSON.stringify(created))
  const finished = await waitForMeeting(client, created.structuredContent.meeting.id, (meeting) => meeting.status === "finished")
  const minutePath = await realpath(finished.summary.filePath)
  assert.ok(minutePath.startsWith(path.join(await realpath(temp), "meetings")), finished.summary?.filePath)
})

test("stopped meetings still write minutes with the real final status", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-stopped-minutes-"))
  const workspace = await mkdtemp(path.join(os.tmpdir(), "cli-team-stopped-ws-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
    await cleanup(workspace)
  })
  await initClient(client)
  const slow = {
    ...meetingProvider("slow_a"),
    custom: {
      name: "slow_a",
      executable: process.execPath,
      args: [meetingCli, "--slow"],
      promptMode: "arg",
      outputFormat: "ndjson",
      color: "#123456",
    },
  }
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { ...disabledCore(), slow_a: slow, slow_b: meetingProvider("slow_b") } } },
  })
  for (const id of ["slow_a", "slow_b"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: { topic: "停止落盘", participantIds: ["slow_a", "slow_b"], rounds: 3, summarizerProviderId: "slow_a", cwd: workspace },
  })
  const meetingId = created.structuredContent.meeting.id
  await waitForMeeting(client, meetingId, (meeting) => meeting.utterances.some((u) => u.status === "speaking"), 15000)
  await client.request("tools/call", { name: "team_meeting_stop", arguments: { meetingId, reason: "test stop" } })
  const finished = await waitForMeeting(client, meetingId, (meeting) => meeting.status === "stopped", 15000)
  assert.ok(finished.minutesFile?.path, JSON.stringify(finished))
  const content = await readFile(finished.minutesFile.path, "utf8")
  assert.match(content, /状态：已停止/)
  assert.match(content, /→/)
  assert.match(content, /会议被停止/)
})

test("rejects an unusable explicit minutes directory with a readable error", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-bad-cwd-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { ...disabledCore(), b_a: meetingProvider("b_a"), b_b: meetingProvider("b_b") } } },
  })
  for (const id of ["b_a", "b_b"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: {
      topic: "坏目录",
      participantIds: ["b_a", "b_b"],
      rounds: 1,
      cwd: path.join(temp, "does-not-exist", "nested"),
    },
  })
  assert.equal(created.isError, true, JSON.stringify(created))
  assert.match(JSON.stringify(created), /纪要目录不可用/)
})

test("skips non-file and missing roots and falls back to the data dir", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-roots-skip-"))
  const missing = await mkdtemp(path.join(os.tmpdir(), "cli-team-roots-missing-"))
  await cleanup(missing)
  const client = createClient(temp, {}, {
    roots: [
      { uri: "https://example.com/not-a-file-root" },
      { uri: pathToFileURL(missing).href, name: "gone" },
    ],
  })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client, { roots: true })
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { ...disabledCore(), s_a: meetingProvider("s_a"), s_b: meetingProvider("s_b") } } },
  })
  for (const id of ["s_a", "s_b"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }
  const preview = await client.request("tools/call", { name: "team_meeting_workspace", arguments: {} })
  assert.equal(await realpath(preview.structuredContent.workspace.dir), await realpath(temp))
  assert.equal(preview.structuredContent.workspace.source, "data")
})

test("keeps legitimate punctuation and short repeats (mergeStreamText edges)", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-edge-text-"))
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
          edge: {
            ...meetingProvider("edge"),
            custom: {
              name: "edge",
              executable: process.execPath,
              args: [meetingCli, "--edge-text"],
              promptMode: "arg",
              outputFormat: "ndjson",
              color: "#123456",
            },
          },
          edge2: meetingProvider("edge2"),
        },
      },
    },
  })
  for (const id of ["edge", "edge2"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: {
      topic: "边缘文本",
      participantIds: ["edge", "edge2"],
      rounds: 1,
      summarizerProviderId: "edge2",
      cwd: temp,
    },
  })
  const meetingId = created.structuredContent.meeting.id
  const finished = await waitForMeeting(client, meetingId, (meeting) => meeting.status === "finished")
  const utterance = finished.utterances.find((item) => item.providerId === "edge")
  assert.ok(utterance.text.includes("A。" + String.fromCharCode(10) + "。"), utterance.text)
  assert.equal((utterance.text.match(/同意。/g) ?? []).length, 2, utterance.text)
})

test("sweeps late re-parented children after a meeting turn", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-orphan-"))
  const marker = path.join(temp, "orphan-marker.txt")
  // A uniquely named copy simulates agy.exe so the sweep can verify name-based
  // cleanup without risking unrelated node processes.
  const agyPath = path.join(temp, "agy.exe")
  await copyFile(process.execPath, agyPath)
  const client = createClient(temp, { CLI_TEAM_ORPHAN_MARKER: marker })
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
          orph: {
            name: "orph",
            executable: agyPath,
            enabled: true,
            model: "",
            color: "#123456",
            orphanSweep: true,
            orphanImages: ["agy.exe"],
            custom: {
              name: "orph",
              executable: agyPath,
              args: [path.join(root, "tests/fixtures/delayed-child-cli.mjs")],
              promptMode: "arg",
              outputFormat: "ndjson",
              color: "#123456",
              orphanSweep: true,
              orphanImages: ["agy.exe"],
            },
          },
          orph2: meetingProvider("orph2"),
        },
      },
    },
  })
  for (const id of ["orph", "orph2"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: {
      topic: "孤儿清理",
      participantIds: ["orph", "orph2"],
      rounds: 1,
      summarizerProviderId: "orph2",
      cwd: temp,
    },
  })
  const meetingId = created.structuredContent.meeting.id
  await waitForMeeting(client, meetingId, (meeting) => meeting.status === "finished")
  const swept = await waitForMeeting(
    client,
    meetingId,
    (meeting) => (meeting.notes ?? []).some((note) => note.includes("已清理延迟残留进程")),
    15000,
  )
  assert.ok(swept.notes.some((note) => note.includes("已清理延迟残留进程")), JSON.stringify(swept.notes))
  assert.equal(existsSync(marker), false, "late orphan should have been swept before writing the marker")
})

test("never writes meeting minutes into the plugin repository root", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-root-guard-"))
  const before = readdirSync(root).filter((name) => name.startsWith("meeting-") && name.endsWith(".md")).sort()
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { ...disabledCore(), g_a: meetingProvider("g_a"), g_b: meetingProvider("g_b") } } },
  })
  for (const id of ["g_a", "g_b"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }
  const missingCwd = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: { topic: "缺少目录", participantIds: ["g_a", "g_b"], rounds: 1, summarizerProviderId: "g_a" },
  })
  assert.equal(missingCwd.isError, true, JSON.stringify(missingCwd))
  assert.equal(missingCwd.structuredContent?.needsInput, true)
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: {
      topic: "仓库守卫",
      participantIds: ["g_a", "g_b"],
      rounds: 1,
      summarizerProviderId: "g_a",
      cwd: temp,
    },
  })
  await waitForMeeting(client, created.structuredContent.meeting.id, (meeting) => meeting.status === "finished")
  const after = readdirSync(root).filter((name) => name.startsWith("meeting-") && name.endsWith(".md")).sort()
  assert.deepEqual(after, before, "meeting minutes must not be written into the plugin repo root")
})

test("meeting prompts forbid tools and record the declared meeting flags", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-prompt-rules-"))
  const record = path.join(temp, "prompts.txt")
  const client = createClient(temp, { CLI_TEAM_PROMPT_RECORD: record })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  const baseSpeaker = meetingProvider("rules_a")
  const speaker = {
    ...baseSpeaker,
    // Force the fixture prompt through a -p flag so this test proves meeting
    // flags are inserted BEFORE the print flag, not between -p and its prompt.
    custom: { ...baseSpeaker.custom, args: [meetingCli, "-p"] },
    commands: { version: ["--version"], auth: [], install: [], update: [], checkUpdate: [], models: [], meetingArgs: ["--no-tools"] },
  }
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { ...disabledCore(), rules_a: speaker, rules_b: meetingProvider("rules_b") } } },
  })
  for (const id of ["rules_a", "rules_b"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: { topic: "提示词约束", participantIds: ["rules_a", "rules_b"], rounds: 1, summarizerProviderId: "rules_a", cwd: temp },
  })
  await waitForMeeting(client, created.structuredContent.meeting.id, (meeting) => meeting.status === "finished")
  const lines = fs.readFileSync(record, "utf8").trim().split(/\r?\n/)
  const speak = lines.filter((line) => line.startsWith("speak\t")).map((line) => JSON.parse(line.split("\t")[1]))
  const summary = lines.filter((line) => line.startsWith("summary\t")).map((line) => JSON.parse(line.split("\t")[1]))
  assert.ok(speak.length >= 1 && summary.length === 1, record)
  for (const prompt of speak) {
    assert.match(prompt, /禁止调用任何工具/)
    assert.match(prompt, /禁止读取/)
    assert.match(prompt, /禁止输出原始日志/)
  }
  assert.match(summary[0], /【各方观点】/)
  assert.match(summary[0], /【最终方案】/)
  assert.match(summary[0], /不超过 240 字/)
  assert.match(summary[0], /只写一行/)
  assert.match(summary[0], /禁止调用任何工具/)
  // meetingArgs must be present in the actual argv of the speaker invocation,
  // and must never land between -p and the prompt that -p consumes.
  const speakerLine = lines.find((line) => line.startsWith("speak\t"))
  const argv = JSON.parse(speakerLine.split("\t")[2])
  const flagIndex = argv.indexOf("--no-tools")
  const printIndex = argv.indexOf("-p")
  assert.ok(flagIndex >= 0, JSON.stringify(argv))
  assert.ok(printIndex > flagIndex, `--no-tools must be before -p: ${JSON.stringify(argv)}`)
  assert.equal(printIndex, argv.length - 1, JSON.stringify(argv))
  const summaryLine = lines.find((line) => line.startsWith("summary\t"))
  const summaryArgv = JSON.parse(summaryLine.split("\t")[2])
  assert.ok(summaryArgv.indexOf("--no-tools") >= 0 && summaryArgv.indexOf("--no-tools") < summaryArgv.indexOf("-p"), JSON.stringify(summaryArgv))
})

test("rejects a JSON summary dump and falls back to local structure", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-json-summary-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  const summarizer = {
    ...meetingProvider("json_sum"),
    custom: {
      name: "json_sum",
      executable: process.execPath,
      args: [meetingCli, "--json-summary"],
      promptMode: "arg",
      outputFormat: "ndjson",
      color: "#123456",
    },
  }
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { ...disabledCore(), json_sum: summarizer, json_b: meetingProvider("json_b") } } },
  })
  for (const id of ["json_sum", "json_b"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: { topic: "JSON 总结", participantIds: ["json_sum", "json_b"], rounds: 1, summarizerProviderId: "json_sum", cwd: temp },
  })
  const finished = await waitForMeeting(client, created.structuredContent.meeting.id, (meeting) => meeting.status === "finished")
  assert.equal(finished.summary.byCli, false, JSON.stringify(finished.summary))
  assert.match(finished.summary.error ?? "", /输出异常/)
  assert.match(finished.summary.text, /【各方观点】/)
  assert.match(finished.summary.text, /【最终方案】/)
  assert.equal(finished.summary.text.trim().startsWith("{"), false)
})

test("sanitizes and caps raw JSON dumps emitted by a participant", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-dump-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  const dumper = {
    ...meetingProvider("dumper"),
    custom: {
      name: "dumper",
      executable: process.execPath,
      args: [meetingCli, "--dump-json"],
      promptMode: "arg",
      outputFormat: "ndjson",
      color: "#123456",
    },
  }
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { ...disabledCore(), dumper, dump_b: meetingProvider("dump_b") } } },
  })
  for (const id of ["dumper", "dump_b"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: { topic: "dump", participantIds: ["dumper", "dump_b"], rounds: 1, summarizerProviderId: "dump_b", cwd: temp },
  })
  const finished = await waitForMeeting(client, created.structuredContent.meeting.id, (meeting) => meeting.status === "finished")
  const utterance = finished.utterances.find((item) => item.providerId === "dumper")
  assert.match(utterance.text, /已移除疑似原始/)
  assert.ok(utterance.text.length <= 4000 + 20, String(utterance.text.length))
  assert.equal(utterance.text.includes("meeting_fixture_dump"), false)
})

test("meeting create without cwd returns needsInput instead of starting", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-needs-input-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { ...disabledCore(), n_a: meetingProvider("n_a"), n_b: meetingProvider("n_b") } } },
  })
  for (const id of ["n_a", "n_b"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: { topic: "缺少目录", participantIds: ["n_a", "n_b"], rounds: 1 },
  })
  assert.equal(created.isError, true, JSON.stringify(created))
  assert.equal(created.structuredContent?.needsInput, true)
  assert.ok(created.structuredContent?.workspace?.dir, JSON.stringify(created.structuredContent))
  const meetings = await client.request("tools/call", { name: "team_meeting_list", arguments: {} })
  assert.equal(meetings.structuredContent.meetings.length, 0, "no meeting should be created")
})

test("rejects a summary with leading text and cat -n meeting JSON", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-catn-summary-"))
  const client = createClient(temp)
  t.after(async () => { await closeClient(client); await cleanup(temp) })
  await initClient(client)
  const summarizer = { ...meetingProvider("catn_sum"), custom: { name: "catn_sum", executable: process.execPath, args: [meetingCli, "--catn-summary"], promptMode: "arg", outputFormat: "ndjson", color: "#123456" } }
  await client.request("tools/call", { name: "team_config_set", arguments: { patch: { providers: { ...disabledCore(), catn_sum: summarizer, catn_b: meetingProvider("catn_b") } } } })
  for (const id of ["catn_sum", "catn_b"]) await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  const created = await client.request("tools/call", { name: "team_meeting_create", arguments: { topic: "catn summary", participantIds: ["catn_sum", "catn_b"], rounds: 1, summarizerProviderId: "catn_sum", cwd: temp } })
  const finished = await waitForMeeting(client, created.structuredContent.meeting.id, (meeting) => meeting.status === "finished")
  assert.equal(finished.summary.byCli, false, JSON.stringify(finished.summary))
  assert.match(finished.summary.error ?? "", /输出异常/)
  assert.match(finished.summary.text, /【各方观点】/)
  assert.match(finished.summary.text, /【最终方案】/)
})

test("filters PowerShell directory dumps while keeping the viewpoint", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-ps-dump-"))
  const client = createClient(temp)
  t.after(async () => { await closeClient(client); await cleanup(temp) })
  await initClient(client)
  const dumper = { ...meetingProvider("ps_dump"), custom: { name: "ps_dump", executable: process.execPath, args: [meetingCli, "--ps-dump"], promptMode: "arg", outputFormat: "ndjson", color: "#123456" } }
  await client.request("tools/call", { name: "team_config_set", arguments: { patch: { providers: { ...disabledCore(), ps_dump: dumper, ps_b: meetingProvider("ps_b") } } } })
  for (const id of ["ps_dump", "ps_b"]) await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  const created = await client.request("tools/call", { name: "team_meeting_create", arguments: { topic: "ps dump", participantIds: ["ps_dump", "ps_b"], rounds: 1, summarizerProviderId: "ps_b", cwd: temp } })
  const finished = await waitForMeeting(client, created.structuredContent.meeting.id, (meeting) => meeting.status === "finished")
  const utterance = finished.utterances.find((item) => item.providerId === "ps_dump")
  assert.match(utterance.text, /正常观点/)
  assert.equal(utterance.text.includes("Directory of"), false)
  assert.equal(utterance.text.includes("<DIR>"), false)
})

test("filters credential-bearing config dumps from meeting records", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-config-dump-"))
  const client = createClient(temp)
  t.after(async () => { await closeClient(client); await cleanup(temp) })
  await initClient(client)
  const dumper = { ...meetingProvider("config_dump"), custom: { name: "config_dump", executable: process.execPath, args: [meetingCli, "--config-dump"], promptMode: "arg", outputFormat: "ndjson", color: "#123456" } }
  await client.request("tools/call", { name: "team_config_set", arguments: { patch: { providers: { ...disabledCore(), config_dump: dumper, config_b: meetingProvider("config_b") } } } })
  for (const id of ["config_dump", "config_b"]) await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  const created = await client.request("tools/call", { name: "team_meeting_create", arguments: { topic: "config dump", participantIds: ["config_dump", "config_b"], rounds: 1, summarizerProviderId: "config_b", cwd: temp } })
  const finished = await waitForMeeting(client, created.structuredContent.meeting.id, (meeting) => meeting.status === "finished")
  const utterance = finished.utterances.find((item) => item.providerId === "config_dump")
  assert.match(utterance.text, /正常观点/)
  assert.equal(utterance.text.includes("secret-value-never-return"), false)
  assert.equal(utterance.text.includes("apiKey"), false)
})
