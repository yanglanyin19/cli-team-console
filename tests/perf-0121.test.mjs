import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { installSessionNonce } from "./helpers/session.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function shimText(scriptName) {
  return [
    "@ECHO off",
    "SETLOCAL",
    'SET "dp0=%~dp0"',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ") ELSE (",
    '  SET "_prog=node"',
    "  SET PATHEXT=%PATHEXT:;.JS;=;%",
    ")",
    `endLocal & "%_prog%"  "%dp0%\\${scriptName}" %*`,
  ].join("\r\n")
}

async function makeShim(binDir, name, scriptBody) {
  await mkdir(binDir, { recursive: true })
  const scriptPath = path.join(binDir, `${name}-cli.cjs`)
  await writeFile(scriptPath, scriptBody)
  await writeFile(path.join(binDir, `${name}.cmd`), shimText(`${name}-cli.cjs`))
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
      else entry.resolve({ result: message.result, rawBytes: Buffer.byteLength(line, "utf8") })
    }
  })
  function rawRequest(method, params = {}, timeout = 25000) {
    const id = ++sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`${method} timed out: ${stderr.slice(-1200)}`))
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
    clientInfo: { name: "perf-0.12.1", version: "1.0.0" },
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

test("0.12.1: startup skips eager .jsonl read and lazy-loads full log on team_task_detail", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-perf-lazy-"))
  await mkdir(path.join(temp, "tasks"), { recursive: true })
  await mkdir(path.join(temp, "logs"), { recursive: true })
  const taskId = "task_lazy_hist_01"
  const tailEvents = []
  const allEvents = []
  for (let seq = 1; seq <= 120; seq += 1) {
    const ev = {
      seq,
      at: new Date(1700000000000 + seq * 1000).toISOString(),
      type: "message",
      role: "assistant",
      text: `event-line-${seq}`,
    }
    allEvents.push(ev)
    if (seq > 100) tailEvents.push(ev)
  }
  await writeFile(path.join(temp, "tasks", `${taskId}.json`), JSON.stringify({
    id: taskId,
    runId: "run_lazy_01",
    providerId: "qoder",
    providerName: "Qoder CLI",
    title: "历史大日志任务",
    prompt: "inspect",
    mode: "read",
    model: "",
    status: "succeeded",
    createdAt: "2026-12-06T00:00:00.000Z",
    cwd: temp,
    events: tailEvents,
    progress: { phase: "done", label: "完成" },
  }))
  await writeFile(
    path.join(temp, "logs", `${taskId}.jsonl`),
    allEvents.map((ev) => JSON.stringify(ev)).join("\n") + "\n",
  )

  const client = createClient(temp)
  t.after(async () => { await closeClient(client); await cleanup(temp) })
  await initClient(client)

  const snapRes = await client.request("tools/call", { name: "team_snapshot", arguments: { eventLimit: 20 } })
  const snapTask = snapRes.result.structuredContent.tasks.find((item) => item.id === taskId)
  assert.ok(snapTask)
  // Startup did not pre-read .jsonl, so snapshot only has the persisted 20 tail events (seq 101..120).
  assert.equal(snapTask.events.length, 20)
  assert.equal(snapTask.events[0].seq, 101)

  const detailRes = await client.request("tools/call", {
    name: "team_task_detail",
    arguments: { taskId, eventLimit: 400 },
  })
  const detailTask = detailRes.result.structuredContent.task
  assert.equal(detailTask.events.length, 120)
  assert.equal(detailTask.events[0].seq, 1)
  assert.equal(detailTask.events.at(-1).seq, 120)
})

test("0.12.1: team_snapshot supports sinceRevision conditional response and updates on mutation", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-perf-rev-"))
  const client = createClient(temp)
  t.after(async () => { await closeClient(client); await cleanup(temp) })
  await initClient(client)

  const first = await client.request("tools/call", { name: "team_snapshot", arguments: { eventLimit: 20 } })
  const rev1 = first.result.structuredContent.revision
  assert.ok(typeof rev1 === "number" && rev1 >= 1)

  const second = await client.request("tools/call", {
    name: "team_snapshot",
    arguments: { sinceRevision: rev1, eventLimit: 20 },
  })
  assert.equal(second.result.structuredContent.unchanged, true)
  assert.equal(second.result.structuredContent.revision, rev1)
  assert.ok(second.rawBytes < first.rawBytes / 5, `expected tiny response, got ${second.rawBytes} vs ${first.rawBytes}`)

  await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { maxParallel: 3 } },
  })

  const third = await client.request("tools/call", {
    name: "team_snapshot",
    arguments: { sinceRevision: rev1, eventLimit: 20 },
  })
  assert.equal(third.result.structuredContent.unchanged, undefined)
  assert.ok(third.result.structuredContent.revision > rev1)
  assert.equal(third.result.structuredContent.config.maxParallel, 3)
})

test("0.12.1: models SWR cache (cachedOnly, disk persistence, cache hit, force bypass)", { skip: process.platform !== "win32" }, async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-perf-models-"))
  const binDir = path.join(temp, "bin")
  const countFile = path.join(temp, "qoder-calls.txt")
  await makeShim(binDir, "qodercli", [
    "const fs = require('node:fs')",
    `const file = ${JSON.stringify(countFile)}`,
    "const prev = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0",
    "const next = prev + 1",
    "fs.writeFileSync(file, String(next))",
    "if (process.argv.includes('--list-models')) {",
    "  process.stdout.write('MODEL\\nqoder-fast-' + next + '\\n')",
    "} else {",
    "  process.stdout.write('1.0.0\\n')",
    "}",
  ].join("\n"))

  const client = createClient(temp, { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` })
  t.after(async () => { await closeClient(client); await cleanup(temp) })
  await initClient(client)

  // cachedOnly must not spawn qodercli
  const fast = await client.request("tools/call", {
    name: "team_provider_models",
    arguments: { cachedOnly: true },
  })
  assert.equal(fast.result.isError, undefined)
  assert.ok(fast.result.structuredContent.staleProviderIds.includes("qoder"))
  let calls = 0
  try { calls = Number(await readFile(countFile, "utf8")) } catch {}
  assert.equal(calls, 0)

  // Real discovery invokes qodercli once and persists models-cache.json
  const live1 = await client.request("tools/call", {
    name: "team_provider_models",
    arguments: { providerId: "qoder" },
  })
  assert.ok(live1.result.structuredContent.provider.models.some((m) => m.id === "qoder-fast-1"))
  assert.equal(Number(await readFile(countFile, "utf8")), 1)

  // Second non-forced read hits in-memory/disk cache without spawning qodercli
  const cached = await client.request("tools/call", {
    name: "team_provider_models",
    arguments: { providerId: "qoder" },
  })
  assert.ok(cached.result.structuredContent.provider.models.some((m) => m.id === "qoder-fast-1"))
  assert.equal(cached.result.structuredContent.provider.cached, true)
  assert.equal(Number(await readFile(countFile, "utf8")), 1)

  // force=true bypasses cache and re-runs qodercli
  const forced = await client.request("tools/call", {
    name: "team_provider_models",
    arguments: { providerId: "qoder", force: true },
  })
  assert.ok(forced.result.structuredContent.provider.models.some((m) => m.id === "qoder-fast-2"))
  assert.equal(Number(await readFile(countFile, "utf8")), 2)

  // New server process loads persisted models-cache.json from disk without spawning
  const client2 = createClient(temp, { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` })
  t.after(async () => { await closeClient(client2) })
  await initClient(client2)
  const diskCached = await client2.request("tools/call", {
    name: "team_provider_models",
    arguments: { providerId: "qoder" },
  })
  assert.ok(diskCached.result.structuredContent.provider.models.some((m) => m.id === "qoder-fast-2"))
  assert.equal(diskCached.result.structuredContent.provider.cached, true)
  assert.equal(Number(await readFile(countFile, "utf8")), 2)
})

test("0.12.1: slow CLI enters cooldown after failure and force=true bypasses cooldown", { skip: process.platform !== "win32" }, async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-perf-cooldown-"))
  const binDir = path.join(temp, "bin")
  const callsFile = path.join(temp, "opencode-calls.txt")
  await makeShim(binDir, "opencode", [
    "const fs = require('node:fs')",
    `const file = ${JSON.stringify(callsFile)}`,
    "const prev = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0",
    "fs.writeFileSync(file, String(prev + 1))",
    "process.stderr.write('boom\\n')",
    "process.exit(1)",
  ].join("\n"))

  const client = createClient(temp, { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` })
  t.after(async () => { await closeClient(client); await cleanup(temp) })
  await initClient(client)

  const first = await client.request("tools/call", {
    name: "team_provider_models",
    arguments: { providerId: "opencode" },
  })
  assert.match(first.result.structuredContent.provider.detail ?? "", /实时模型命令失败/)
  assert.equal(Number(await readFile(callsFile, "utf8")), 1)

  // Cooldown prevents re-spawning failing command on non-forced call
  const second = await client.request("tools/call", {
    name: "team_provider_models",
    arguments: { providerId: "opencode" },
  })
  assert.match(second.result.structuredContent.provider.detail ?? "", /冷却中/)
  assert.equal(Number(await readFile(callsFile, "utf8")), 1)

  // Replace shim with working output and verify force=true clears cooldown
  await makeShim(binDir, "opencode", "process.stdout.write('opencode/fast-recovered\\n')")
  const third = await client.request("tools/call", {
    name: "team_provider_models",
    arguments: { providerId: "opencode", force: true },
  })
  assert.ok(third.result.structuredContent.provider.models.some((m) => m.id === "opencode/fast-recovered"))
})
