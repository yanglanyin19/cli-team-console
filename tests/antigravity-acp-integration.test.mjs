import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { installSessionNonce } from "./helpers/session.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const fixture = path.join(root, "tests/fixtures/antigravity-acp-cli.mjs")
const CORE_PROVIDER_IDS = ["claude", "codex", "codebuddy", "qwen", "doubao", "kimi", "stepcode", "opencode", "antigravity", "qoder"]

function disabledCore() {
  return Object.fromEntries(CORE_PROVIDER_IDS.map((id) => [id, { enabled: false }]))
}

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
    clientInfo: { name: "antigravity-acp-integration", version: "1.0.0" },
  })
  client.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)
}

async function closeClient(client) {
  await new Promise((resolve) => {
    if (client.child.exitCode !== null || client.child.signalCode !== null) return resolve()
    const killTimer = setTimeout(() => {
      if (client.child.exitCode === null && client.child.signalCode === null) client.child.kill()
    }, 2500)
    killTimer.unref?.()
    client.child.once("close", () => {
      clearTimeout(killTimer)
      resolve()
    })
    client.child.stdin.end()
  })
}

function cleanup(dir) {
  return rm(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
}

async function setup(t, scenario, options = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "cli-team-agy-acp-data-"))
  const home = await mkdtemp(path.join(os.tmpdir(), "cli-team-agy-acp-home-"))
  const binDir = path.join(dataDir, "bin")
  const settingsDir = path.join(home, ".gemini", "antigravity-cli")
  await mkdir(settingsDir, { recursive: true })
  const settingsFile = path.join(settingsDir, "settings.json")
  const globalContent = options.globalSettings ?? { permissions: { deny: ["command(rm)"], ask: [] } }
  await writeFile(settingsFile, JSON.stringify(globalContent), "utf8")
  await installAgy(binDir)
  const record = path.join(dataDir, "acp-record.jsonl")
  const client = createClient(dataDir, {
    HOME: home,
    USERPROFILE: home,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    CLI_TEAM_AGY_ACP_TRANSPORT: options.acpEnabled ?? "1",
    AGY_ACP_SCENARIO: scenario,
    AGY_ACP_RECORD: record,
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

async function delegate(client, dataDir, mode = "edit") {
  const delegated = await client.request("tools/call", {
    name: "team_delegate",
    arguments: {
      title: "antigravity acp task",
      tasks: [{ providerId: "antigravity", title: "antigravity acp task", prompt: "run test", mode, cwd: dataDir, worktree: false }],
    },
    _meta: { "com.qoder/request-context-v1": { cwd: dataDir, additionalDirectories: [] } },
  })
  assert.equal(delegated.isError, undefined, JSON.stringify(delegated))
  return delegated.structuredContent.tasks[0].id
}

async function taskDetail(client, taskId) {
  const detail = await client.request("tools/call", { name: "team_task_detail", arguments: { taskId, eventLimit: 800 } })
  assert.equal(detail.isError, undefined, JSON.stringify(detail))
  return detail.structuredContent.task
}

async function waitForStatus(client, taskId, targets, timeout = 12000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    const task = await taskDetail(client, taskId)
    if (targets.includes(task.status)) return task
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`task ${taskId} did not reach ${targets.join("|")} within ${timeout}ms`)
}

async function waitTask(client, taskId, timeout = 20000) {
  return client.request(
    "tools/call",
    { name: "team_wait", arguments: { taskIds: [taskId], timeoutMs: timeout, waitFor: "all" } },
    timeout + 5000,
  )
}

test("ACP approve-allow roundtrip completes task and never modifies global settings", async (t) => {
  const { client, dataDir, settingsFile } = await setup(t, "approve-allow")
  const before = await stat(settingsFile)

  const taskId = await delegate(client, dataDir)
  const waiting = await waitForStatus(client, taskId, ["waiting_approval"])
  assert.equal(waiting.approval?.status, "pending")
  assert.match(waiting.approval?.command ?? "", /git status/)
  assert.ok(waiting.events.some((e) => e.data?.kind === "acp_permission" && e.data?.suggestedAllowRule))

  const uiRes = await client.request("resources/read", { uri: "ui://cli-team-console/dashboard.html" })
  const nonce = /<meta\s+name="cli-team-nonce"\s+content="([^"]+)"/i.exec(uiRes?.contents?.[0]?.text ?? "")?.[1]
  assert.ok(nonce)

  const approved = await client.request("tools/call", {
    name: "team_approve",
    arguments: { taskId, decision: "allow" },
    _meta: { sessionNonce: nonce },
  })
  assert.equal(approved.isError, undefined, JSON.stringify(approved))

  const waited = await waitTask(client, taskId)
  assert.equal(waited.structuredContent.tasks[0].status, "succeeded")
  const task = await taskDetail(client, taskId)
  assert.match(task.result ?? "", /approved-and-ran/)

  const after = await stat(settingsFile)
  assert.equal(after.size, before.size)
  assert.equal(after.mtimeMs, before.mtimeMs)
})

test("ACP approve-deny forwards deny selection cleanly", async (t) => {
  const { client, dataDir } = await setup(t, "approve-deny")
  const taskId = await delegate(client, dataDir)
  await waitForStatus(client, taskId, ["waiting_approval"])

  const uiRes = await client.request("resources/read", { uri: "ui://cli-team-console/dashboard.html" })
  const nonce = /<meta\s+name="cli-team-nonce"\s+content="([^"]+)"/i.exec(uiRes?.contents?.[0]?.text ?? "")?.[1]
  assert.ok(nonce)

  const denied = await client.request("tools/call", {
    name: "team_approve",
    arguments: { taskId, decision: "deny" },
    _meta: { sessionNonce: nonce },
  })
  assert.equal(denied.isError, undefined, JSON.stringify(denied))

  const waited = await waitTask(client, taskId)
  assert.equal(waited.structuredContent.tasks[0].status, "succeeded")
  const task = await taskDetail(client, taskId)
  assert.match(task.result ?? "", /denied-by-user/)
})

test("ACP cancel sends session/cancel and transitions task to cancelled", async (t) => {
  const { client, dataDir, record } = await setup(t, "cancel")
  const taskId = await delegate(client, dataDir)
  await waitForStatus(client, taskId, ["running"])

  // Wait until ACP prompt has been sent so `session/cancel` goes out over stdio.
  const started = Date.now()
  while (Date.now() - started < 5000) {
    const raw = await readFile(record, "utf8").catch(() => "")
    if (raw.includes("session/prompt")) break
    await new Promise((resolve) => setTimeout(resolve, 60))
  }

  const cancelled = await client.request("tools/call", {
    name: "team_cancel",
    arguments: { taskId, reason: "acp test cancel" },
  })
  assert.equal(cancelled.isError, undefined, JSON.stringify(cancelled))

  const waited = await waitTask(client, taskId)
  assert.equal(waited.structuredContent.tasks[0].status, "cancelled")
  const log = await readFile(record, "utf8")
  assert.ok(log.includes("session/cancel"), `expected session/cancel in log:\n${log}`)
})

test("ACP rule-denied emits acp_rule_denied when tool fails without permission prompt", async (t) => {
  const { client, dataDir } = await setup(t, "rule-denied")
  const taskId = await delegate(client, dataDir)
  const waited = await waitTask(client, taskId)
  assert.equal(waited.structuredContent.tasks[0].status, "failed")

  const task = await taskDetail(client, taskId)
  assert.ok(task.events.some((e) => e.data?.kind === "acp_rule_denied"))
})

test("ACP detects overly broad global deny rule (command(*)) read-only", async (t) => {
  const { client, dataDir, settingsFile } = await setup(t, "ok", {
    globalSettings: { permissions: { deny: ["command(*)"], ask: [] } },
  })
  const before = await stat(settingsFile)
  const taskId = await delegate(client, dataDir)
  const waited = await waitTask(client, taskId)
  assert.equal(waited.structuredContent.tasks[0].status, "succeeded")

  const task = await taskDetail(client, taskId)
  assert.ok(task.events.some((e) => e.data?.kind === "acp_broad_deny"))
  const after = await stat(settingsFile)
  assert.equal(after.size, before.size)
  assert.equal(after.mtimeMs, before.mtimeMs)
})

test("ACP handshake failure deterministically falls back to Phase 1 headless with acp_fallback event", async (t) => {
  const { client, dataDir } = await setup(t, "handshake-fail")
  const taskId = await delegate(client, dataDir)
  const waited = await waitTask(client, taskId)
  assert.equal(waited.structuredContent.tasks[0].status, "succeeded")

  const task = await taskDetail(client, taskId)
  assert.ok(task.events.some((e) => e.data?.kind === "acp_fallback"))
  assert.match(task.result ?? "", /fallback-headless-ok/)
})

test("when antigravityAcpTransport switch is off, tasks run via Phase 1 headless", async (t) => {
  const { client, dataDir, record } = await setup(t, "approve-allow", { acpEnabled: "0" })
  const taskId = await delegate(client, dataDir)
  const waited = await waitTask(client, taskId)
  assert.equal(waited.structuredContent.tasks[0].status, "succeeded")

  const task = await taskDetail(client, taskId)
  assert.match(task.result ?? "", /fallback-headless-ok/)
  const log = await readFile(record, "utf8")
  assert.equal(log.includes('"acp"'), false)
})
