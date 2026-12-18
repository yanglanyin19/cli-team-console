import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { installSessionNonce } from "./helpers/session.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const fixture = path.join(root, "tests/fixtures/antigravity-cli.mjs")
const CORE_PROVIDER_IDS = ["claude", "codex", "codebuddy", "qwen", "doubao", "kimi", "stepcode", "opencode", "antigravity", "qoder"]

function disabledCore() {
  return Object.fromEntries(CORE_PROVIDER_IDS.map((id) => [id, { enabled: false }]))
}

/** Install an `agy` launcher that runs the fixture through Node. */
async function installAgy(binDir) {
  await mkdir(binDir, { recursive: true })
  if (process.platform === "win32") {
    const cmd = ["@ECHO off", "SETLOCAL", `endLocal & node "${fixture}" %*`].join("\r\n")
    await writeFile(path.join(binDir, "agy.cmd"), cmd)
  } else {
    await writeFile(path.join(binDir, "agy"), `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, { mode: 0o755 })
  }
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
  function rawRequest(method, params = {}, timeout = 25000) {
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
    clientInfo: { name: "antigravity-integration", version: "1.0.0" },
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

/**
 * Bring up one isolated server: temp data dir, temp HOME seeded with a global
 * Antigravity settings file, and an `agy` shim pointing at the fixture.
 */
async function setup(t, scenario, extraEnv = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "cli-team-agy-data-"))
  const home = await mkdtemp(path.join(os.tmpdir(), "cli-team-agy-home-"))
  const binDir = path.join(dataDir, "bin")
  const settingsDir = path.join(home, ".gemini", "antigravity-cli")
  await mkdir(settingsDir, { recursive: true })
  const settingsFile = path.join(settingsDir, "settings.json")
  await writeFile(settingsFile, JSON.stringify({ permissions: { deny: ["command(rm)"], ask: [] } }))
  await installAgy(binDir)
  const record = path.join(dataDir, "agy-record.jsonl")
  const client = createClient(dataDir, {
    HOME: home,
    USERPROFILE: home,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    AGY_FIXTURE_SCENARIO: scenario,
    AGY_FIXTURE_RECORD: record,
    ...extraEnv,
  })
  t.after(async () => {
    await closeClient(client)
    await cleanup(dataDir)
    await cleanup(home)
  })
  await initClient(client)
  const configured = await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { ...disabledCore(), antigravity: { enabled: true, model: "" } } } },
  })
  assert.equal(configured.isError, undefined, JSON.stringify(configured))
  return { client, dataDir, home, record, settingsFile }
}

async function delegate(client, dataDir, mode = "read") {
  const delegated = await client.request("tools/call", {
    name: "team_delegate",
    arguments: {
      title: "antigravity fixture",
      tasks: [{ providerId: "antigravity", title: "antigravity fixture", prompt: "只回复 正常完成", mode, cwd: dataDir, worktree: false }],
    },
    _meta: { "com.qoder/request-context-v1": { cwd: dataDir, additionalDirectories: [] } },
  })
  assert.equal(delegated.isError, undefined, JSON.stringify(delegated))
  return delegated.structuredContent.tasks[0].id
}

async function waitTask(client, taskId, timeout = 25000) {
  return client.request(
    "tools/call",
    { name: "team_wait", arguments: { taskIds: [taskId], timeoutMs: timeout, waitFor: "all" } },
    timeout + 5000,
  )
}

async function taskDetail(client, taskId) {
  const detail = await client.request("tools/call", { name: "team_task_detail", arguments: { taskId, eventLimit: 800 } })
  assert.equal(detail.isError, undefined, JSON.stringify(detail))
  return detail.structuredContent.task
}

function agySettingsLeftovers(entries) {
  return entries.filter((name) => /^agy-settings-.*\.json$/.test(name))
}

async function assertTmpClean(dataDir) {
  const tmpDir = path.join(dataDir, "tmp")
  const started = Date.now()
  let leftovers = []
  while (Date.now() - started < 6000) {
    leftovers = agySettingsLeftovers(await readdir(tmpDir))
    if (leftovers.length === 0) return
    await new Promise((resolve) => setTimeout(resolve, 120))
  }
  assert.deepEqual(leftovers, [], `tmp still holds session settings: ${leftovers.join(", ")}`)
}

test("deny-empty fails with a permission-denied reason and a recorded denial", async (t) => {
  const { client, dataDir } = await setup(t, "deny-empty")
  const taskId = await delegate(client, dataDir)
  const waited = await waitTask(client, taskId)
  assert.equal(waited.structuredContent.tasks[0].status, "failed", JSON.stringify(waited.structuredContent.tasks[0]))

  const task = await taskDetail(client, taskId)
  assert.match(task.error ?? "", /权限被拒且无产出/, JSON.stringify(task.error))
  assert.ok((task.permissionDenials?.length ?? 0) >= 1, JSON.stringify(task.permissionDenials))
  assert.ok(
    task.events.some((event) => event.data?.kind === "permission_denied"),
    JSON.stringify(task.events.map((event) => event.data)),
  )
})

test("deny-partial still succeeds but keeps the permission denial", async (t) => {
  const { client, dataDir } = await setup(t, "deny-partial")
  const taskId = await delegate(client, dataDir)
  const waited = await waitTask(client, taskId)
  assert.equal(waited.structuredContent.tasks[0].status, "succeeded", JSON.stringify(waited.structuredContent.tasks[0]))

  const task = await taskDetail(client, taskId)
  assert.ok((task.permissionDenials?.length ?? 0) >= 1, JSON.stringify(task.permissionDenials))
})

test("mode-down records a mode_downgraded event and still succeeds", async (t) => {
  const { client, dataDir } = await setup(t, "mode-down")
  const taskId = await delegate(client, dataDir, "edit")
  const waited = await waitTask(client, taskId)
  assert.equal(waited.structuredContent.tasks[0].status, "succeeded", JSON.stringify(waited.structuredContent.tasks[0]))

  const task = await taskDetail(client, taskId)
  assert.ok(
    task.events.some((event) => event.data?.kind === "mode_downgraded"),
    JSON.stringify(task.events.map((event) => event.data)),
  )
})

test("session settings are cleaned up after a normal task", async (t) => {
  const { client, dataDir } = await setup(t, "ok")
  const taskId = await delegate(client, dataDir)
  const waited = await waitTask(client, taskId)
  assert.equal(waited.structuredContent.tasks[0].status, "succeeded", JSON.stringify(waited.structuredContent.tasks[0]))
  await assertTmpClean(dataDir)
})

test("session settings are cleaned up after a failed task", async (t) => {
  const { client, dataDir } = await setup(t, "deny-empty")
  const taskId = await delegate(client, dataDir)
  const waited = await waitTask(client, taskId)
  assert.equal(waited.structuredContent.tasks[0].status, "failed", JSON.stringify(waited.structuredContent.tasks[0]))
  await assertTmpClean(dataDir)
})

test("session settings are cleaned up after a cancelled task", async (t) => {
  const { client, dataDir } = await setup(t, "ok", { AGY_FIXTURE_DELAY_MS: "8000" })
  const taskId = await delegate(client, dataDir)

  const started = Date.now()
  let running = false
  while (Date.now() - started < 8000) {
    const detail = await client.request("tools/call", { name: "team_task_detail", arguments: { taskId } })
    if (detail.structuredContent?.task?.status === "running") { running = true; break }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  assert.equal(running, true, "task never reached the running state")

  const cancelled = await client.request("tools/call", { name: "team_cancel", arguments: { taskId, reason: "test cancel" } })
  assert.equal(cancelled.isError, undefined, JSON.stringify(cancelled))
  const waited = await waitTask(client, taskId)
  assert.equal(waited.structuredContent.tasks[0].status, "cancelled", JSON.stringify(waited.structuredContent.tasks[0]))
  await assertTmpClean(dataDir)
})

test("the global Antigravity settings file is never modified by a task", async (t) => {
  const { client, dataDir, settingsFile } = await setup(t, "ok")
  const before = await stat(settingsFile)
  const taskId = await delegate(client, dataDir)
  const waited = await waitTask(client, taskId)
  assert.equal(waited.structuredContent.tasks[0].status, "succeeded", JSON.stringify(waited.structuredContent.tasks[0]))
  const after = await stat(settingsFile)
  assert.equal(after.size, before.size)
  assert.equal(after.mtimeMs, before.mtimeMs)
})

test("the task invocation receives --settings pointing at a *.json file", async (t) => {
  const { client, dataDir, record } = await setup(t, "ok")
  const taskId = await delegate(client, dataDir)
  const waited = await waitTask(client, taskId)
  assert.equal(waited.structuredContent.tasks[0].status, "succeeded", JSON.stringify(waited.structuredContent.tasks[0]))

  const calls = (await readFile(record, "utf8")).trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
  const withSettings = calls.find((args) => args.includes("--settings"))
  assert.ok(withSettings, `no invocation carried --settings: ${JSON.stringify(calls)}`)
  const index = withSettings.indexOf("--settings")
  assert.match(withSettings[index + 1] ?? "", /\.json$/, JSON.stringify(withSettings))
})

test("deny-result-only without stderr still fails and records displayName", async (t) => {
  const { client, dataDir } = await setup(t, "deny-result-only")
  const taskId = await delegate(client, dataDir)
  const waited = await waitTask(client, taskId)
  assert.equal(waited.structuredContent.tasks[0].status, "failed")

  const task = await taskDetail(client, taskId)
  assert.match(task.error ?? "", /权限被拒且无产出/)
  assert.ok(task.permissionDenials?.some((d) => d.action === "command" && d.displayName === "Bash"))
})

test("partial team_config_set patch preserves antigravity permissionPolicy", async (t) => {
  const { client } = await setup(t, "ok")
  const first = await client.request("tools/call", {
    name: "team_config_set",
    arguments: {
      patch: {
        providers: {
          antigravity: {
            permissionPolicy: { profile: "strict", extraAllowCommands: ["command(git status)"] },
          },
        },
      },
    },
  })
  assert.equal(first.isError, undefined, JSON.stringify(first))

  const second = await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { antigravity: { model: "fixture-model" } } } },
  })
  assert.equal(second.isError, undefined, JSON.stringify(second))
  const agy = second.structuredContent.config.providers.antigravity
  assert.equal(agy.model, "fixture-model")
  assert.equal(agy.permissionPolicy?.profile, "strict")
  assert.deepEqual(agy.permissionPolicy?.extraAllowCommands, ["command(git status)"])
})

test("Store.init sweeps agy-settings-*.json older than 24h while keeping recent files", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "cli-team-agy-sweep-"))
  const tmpDir = path.join(dataDir, "tmp")
  await mkdir(tmpDir, { recursive: true })
  const staleFile = path.join(tmpDir, "agy-settings-old-1234.json")
  const freshFile = path.join(tmpDir, "agy-settings-new-5678.json")
  await writeFile(staleFile, "{}\n", "utf8")
  await writeFile(freshFile, "{}\n", "utf8")
  const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000)
  await utimes(staleFile, twoDaysAgo, twoDaysAgo)

  const client = createClient(dataDir)
  t.after(async () => {
    await closeClient(client)
    await cleanup(dataDir)
  })
  await initClient(client)
  // `initialize` returns without blocking on disk init; issue a fast tool call
  // so `ensureReady()` has completed `Store.init()` before checking disk sweep.
  await client.request("tools/call", { name: "team_snapshot", arguments: { sinceRevision: 0 } })

  const entries = await readdir(tmpDir)
  assert.equal(entries.includes("agy-settings-old-1234.json"), false)
  assert.equal(entries.includes("agy-settings-new-5678.json"), true)
})
