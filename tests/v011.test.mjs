import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { installSessionNonce } from "./helpers/session.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const CORE_PROVIDER_IDS = ["claude", "codex", "codebuddy", "qwen", "doubao", "kimi", "stepcode", "opencode", "antigravity"]

function disabledCore() {
  return Object.fromEntries(CORE_PROVIDER_IDS.map((id) => [id, { enabled: false }]))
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
  function rawRequest(method, params = {}, timeout = 25000, meta) {
    const id = ++sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`${method} timed out: ${stderr.slice(-1500)}`))
      }, timeout)
      pending.set(id, { resolve, reject, timer })
      const payload = { jsonrpc: "2.0", id, method, params }
      if (meta) payload.params = { ...params, _meta: { ...(params?._meta ?? {}), ...meta } }
      child.stdin.write(`${JSON.stringify(payload)}\n`)
    })
  }
  const request = installSessionNonce(rawRequest)
  return { child, request }
}

async function initClient(client) {
  await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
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
