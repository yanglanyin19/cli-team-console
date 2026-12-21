import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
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
  function rawRequest(method, params = {}, timeout = 20000) {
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

async function initClient(client) {
  await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "models-0.11.1", version: "1.0.0" },
  })
  client.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)
}

async function makeShim(binDir, name, scriptBody) {
  await mkdir(binDir, { recursive: true })
  const scriptPath = path.join(binDir, `${name}-cli.js`)
  await writeFile(scriptPath, scriptBody)
  await writeFile(path.join(binDir, `${name}.cmd`), shimText(`${name}-cli.js`))
}

test("discovers doubao models from the CLI list command", { skip: process.platform !== "win32" }, async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-doubao-models-"))
  const binDir = path.join(temp, "bin")
  await makeShim(binDir, "doubao", [
    "const payload = { type: 'result', result: { type: 'model_list', models: [",
    "  { id: 'seed-lite-7b', name: '豆包 2.1 Lite', is_default: false },",
    "  { id: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek V4.1 Flash', is_default: true },",
    "] } }",
    "process.stdout.write(JSON.stringify(payload) + '\\n')",
  ].join("\n"))
  const client = createClient(temp, { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  const models = await client.request("tools/call", { name: "team_provider_models", arguments: { providerId: "doubao" } })
  assert.equal(models.isError, undefined, JSON.stringify(models))
  const provider = models.structuredContent.provider
  const ids = provider.models.map((model) => model.id)
  assert.ok(ids.includes("seed-lite-7b"), JSON.stringify(ids))
  assert.ok(ids.includes("person-deepseek-v4-1-flash-261017"), JSON.stringify(ids))
  assert.equal(provider.models.find((model) => model.id === "person-deepseek-v4-1-flash-261017").isDefault, true)
  assert.match(provider.detail ?? "", /实时列表/)
})

test("prefers realtime antigravity models and skips the stale snapshot", { skip: process.platform !== "win32" }, async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-agy-models-"))
  const binDir = path.join(temp, "bin")
  await makeShim(binDir, "agy", [
    "process.stdout.write('gemini-4-neon-high\\tGemini 4 Neon (High)\\n')",
    "process.stdout.write('claude-sonnet-5-5-high\\tClaude Sonnet 5.5 (High)\\n')",
  ].join("\n"))
  const client = createClient(temp, { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { antigravity: { model: "legacy-selected-model" } } } },
  })
  const models = await client.request("tools/call", { name: "team_provider_models", arguments: { providerId: "antigravity" } })
  assert.equal(models.isError, undefined, JSON.stringify(models))
  const provider = models.structuredContent.provider
  const ids = provider.models.map((model) => model.id)
  assert.ok(ids.includes("gemini-4-neon-high"), JSON.stringify(ids))
  assert.ok(ids.includes("claude-sonnet-5-5-high"), JSON.stringify(ids))
  assert.equal(ids.includes("gemini-3.5-flash"), false, "stale snapshot must not be merged when realtime succeeds")
  assert.equal(ids.includes("gpt-oss-120b"), false)
  const legacy = provider.models.find((model) => model.id === "legacy-selected-model")
  assert.equal(legacy?.origin, "configured")
  assert.match(provider.detail ?? "", /实时列表/)
})

test("falls back to the snapshot when the antigravity models command fails", { skip: process.platform !== "win32" }, async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-agy-models-fail-"))
  const binDir = path.join(temp, "bin")
  await makeShim(binDir, "agy", "process.stderr.write('boom\\n'); process.exit(1)")
  const client = createClient(temp, { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  const models = await client.request("tools/call", { name: "team_provider_models", arguments: { providerId: "antigravity" } })
  assert.equal(models.isError, undefined, JSON.stringify(models))
  const provider = models.structuredContent.provider
  const ids = provider.models.map((model) => model.id)
  assert.ok(ids.includes("gemini-3.5-flash"), JSON.stringify(ids))
  assert.match(provider.detail ?? "", /实时模型命令失败/)
})
test("prefers realtime opencode models and skips the stale snapshot", { skip: process.platform !== "win32" }, async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-opencode-models-"))
  const binDir = path.join(temp, "bin")
  await makeShim(binDir, "opencode", [
    "process.stdout.write('opencode/big-pickle' + String.fromCharCode(10))",
    "process.stdout.write('opencode/deepseek-v4.1-flash-free' + String.fromCharCode(10))",
  ].join("\n"))
  const client = createClient(temp, { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` })
  t.after(async () => { await closeClient(client); await cleanup(temp) })
  await initClient(client)
  const models = await client.request("tools/call", { name: "team_provider_models", arguments: { providerId: "opencode" } })
  assert.equal(models.isError, undefined, JSON.stringify(models))
  const provider = models.structuredContent.provider
  const ids = provider.models.map((model) => model.id)
  assert.ok(ids.includes("opencode/big-pickle"))
  assert.equal(ids.includes("anthropic/claude-sonnet-5-5"), false)
  assert.match(provider.detail ?? "", /实时列表/)
})

test("merges codebuddy help models with custom models without stale cache", { skip: process.platform !== "win32" }, async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-codebuddy-models-"))
  const home = path.join(temp, "home")
  const binDir = path.join(temp, "bin")
  await mkdir(path.join(home, ".codebuddy"), { recursive: true })
  await writeFile(path.join(home, ".codebuddy", "models.json"), JSON.stringify({ models: [{ id: "my-local-model", name: "My Local Model", vendor: "user" }] }))
  await makeShim(binDir, "codebuddy", "process.stdout.write('--model <model> Currently supported: (hy4std, glm-5.4, custom-local:deepseek-flash)' + String.fromCharCode(10))")
  const client = createClient(temp, { USERPROFILE: home, HOME: home, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` })
  t.after(async () => { await closeClient(client); await cleanup(temp) })
  await initClient(client)
  const models = await client.request("tools/call", { name: "team_provider_models", arguments: { providerId: "codebuddy" } })
  assert.equal(models.isError, undefined, JSON.stringify(models))
  const ids = models.structuredContent.provider.models.map((model) => model.id)
  assert.ok(ids.includes("hy4std"), JSON.stringify(ids) + " detail=" + models.structuredContent.provider.detail)
  assert.ok(ids.includes("glm-5.4"))
  assert.ok(ids.includes("custom-local:my-local-model"))
  assert.equal(ids.includes("claude-sonnet-5-5"), false)
})

test("prefers qwen configured modelProviders over the vendor registry", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-qwen-models-"))
  const home = path.join(temp, "home")
  const qwenDir = path.join(home, ".qwen")
  await mkdir(qwenDir, { recursive: true })
  await writeFile(path.join(qwenDir, "settings.json"), JSON.stringify({
    model: { id: "group/night-free", name: "Night Free" },
    modelProviders: { openai: [{ id: "qwen4-max", name: "Qwen 4 Max" }, { id: "glm-5.3", name: "GLM 5.3" }] },
  }))
  await writeFile(path.join(qwenDir, "model-registry.json"), JSON.stringify({ models: [{ id: "stale-registry-model", name: "Stale" }] }))
  const client = createClient(temp, { USERPROFILE: home, HOME: home, QWEN_CODE_HOME: qwenDir })
  t.after(async () => { await closeClient(client); await cleanup(temp) })
  await initClient(client)
  const models = await client.request("tools/call", { name: "team_provider_models", arguments: { providerId: "qwen" } })
  assert.equal(models.isError, undefined, JSON.stringify(models))
  const ids = models.structuredContent.provider.models.map((model) => model.id)
  assert.ok(ids.includes("group/night-free"))
  assert.ok(ids.includes("qwen4-max"))
  assert.ok(ids.includes("glm-5.3"))
  assert.equal(ids.includes("stale-registry-model"), false)
})

test("windows which prefers a real cmd shim over an earlier extensionless file", { skip: process.platform !== "win32" }, async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-which-order-"))
  const first = path.join(temp, "first")
  const second = path.join(temp, "second")
  await mkdir(first, { recursive: true })
  await writeFile(path.join(first, "agy"), "not a windows executable")
  await makeShim(second, "agy", "process.stdout.write('gemini-4-neon-medium' + String.fromCharCode(9) + 'Gemini 4 Neon (Medium)' + String.fromCharCode(10))")
  const client = createClient(temp, { PATH: `${first}${path.delimiter}${second}${path.delimiter}${process.env.PATH ?? ""}` })
  t.after(async () => { await closeClient(client); await cleanup(temp) })
  await initClient(client)
  const models = await client.request("tools/call", { name: "team_provider_models", arguments: { providerId: "antigravity" } })
  assert.equal(models.isError, undefined, JSON.stringify(models))
  assert.ok(models.structuredContent.provider.models.some((model) => model.id === "gemini-4-neon-medium"), JSON.stringify(models.structuredContent.provider))
  assert.match(models.structuredContent.provider.detail ?? "", /实时列表/)
})
