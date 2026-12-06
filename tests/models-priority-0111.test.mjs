import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const meetingCli = path.join(root, "tests/fixtures/meeting-cli.mjs")
const CORE_PROVIDER_IDS = ["claude", "codex", "codebuddy", "qwen", "doubao", "kimi", "stepcode", "opencode", "antigravity", "qoder"]

function disabledCore() {
  return Object.fromEntries(CORE_PROVIDER_IDS.map((id) => [id, { enabled: false }]))
}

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
  const scriptPath = path.join(binDir, `${name}-cli.js`)
  await writeFile(scriptPath, scriptBody)
  await writeFile(path.join(binDir, `${name}.cmd`), shimText(`${name}-cli.js`))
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
    clientInfo: { name: "models-priority-0.11.1", version: "1.0.0" },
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

function fixtureMeetingProvider(id) {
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

async function waitForMeeting(client, meetingId, predicate, timeout = 25000) {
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

const OPENCODE_FREE_MODELS = [
  "opencode/big-pickle",
  "opencode/deepseek-v4.1-flash-free",
  "opencode/flint-40b-free",
  "opencode/hy4-flash-free",
  "opencode/iceman-free",
  "opencode/mimo-v2.6-flash-free",
  "opencode/nemotron-3.5-lightning-free",
  "opencode/nemotron-3.5-super-vl-free",
  "opencode/seaglass-alpha-free",
  "opencode/tidepool-alpha-free",
]

const CODEBUDDY_OFFICIAL_MODELS = [
  "hy4std",
  "hy4flash-free",
  "hy4flash",
  "minimax-m4",
  "deepseek-v4.1-flash",
  "glm-5.4",
  "glm-5.3",
  "glm-5.3-flash",
  "glm-5.2",
  "space-bunny",
  "minimax-m3.1-flash",
  "minimax-m2.7",
  "kimi-k3.1-pro",
  "kimi-k3-1",
  "kimi-k2.8-preview",
  "deepseek-v4-pro",
  "step-5",
  "mimo-v2.6-pro",
]

const CODEBUDDY_CUSTOM_MODELS = ["deepseek-flash", "mimo-v2.6-flash", "codearts/deepseek-v4.1-flash-1017"]

function codebuddyHelpScript() {
  const line = `  --model <model>  Model for the current session. Please provide the model ID. Currently supported: (${CODEBUDDY_OFFICIAL_MODELS.join(", ")})`
  return [
    "process.stdout.write('Usage: codebuddy [options] [prompt]' + String.fromCharCode(10))",
    `process.stdout.write(${JSON.stringify(line)} + String.fromCharCode(10))`,
  ].join("\n")
}

test("opencode realtime models win and are not merged with the old cache snapshot", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-opencode-realtime-"))
  const home = path.join(temp, "home")
  const binDir = path.join(temp, "bin")
  const cacheDir = path.join(home, ".cache", "opencode")
  await mkdir(cacheDir, { recursive: true })
  await writeFile(path.join(cacheDir, "models.json"), JSON.stringify({
    anthropic: { models: { "claude-sonnet-5-5": { name: "Claude Sonnet 5.5" } } },
    openai: { models: [{ id: "gpt-5", name: "GPT-5" }] },
  }))
  await makeShim(binDir, "opencode", [
    "const args = process.argv.slice(2)",
    "if (args[0] === '--version') { process.stdout.write('2.4.4' + String.fromCharCode(10)); process.exit(0) }",
    `if (args[0] === 'models') { process.stdout.write(${JSON.stringify(OPENCODE_FREE_MODELS.join("\n"))} + String.fromCharCode(10)); process.exit(0) }`,
  ].join("\n"))
  const client = createClient(temp, {
    HOME: home,
    USERPROFILE: home,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
  })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  const models = await client.request("tools/call", { name: "team_provider_models", arguments: { providerId: "opencode" } })
  assert.equal(models.isError, undefined, JSON.stringify(models))
  const provider = models.structuredContent.provider
  const ids = provider.models.map((model) => model.id)
  assert.deepEqual(ids, OPENCODE_FREE_MODELS)
  assert.equal(ids.includes("anthropic/claude-sonnet-5-5"), false, "old cache snapshot must not be merged")
  assert.equal(ids.includes("gpt-5"), false)
  assert.match(provider.detail ?? "", /实时列表/)
})

test("opencode with an empty auth list stays usable for free models", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-opencode-auth-"))
  const home = path.join(temp, "home")
  const binDir = path.join(temp, "bin")
  const record = path.join(temp, "argv.txt")
  await makeShim(binDir, "opencode", [
    "import fs from 'node:fs'",
    "const args = process.argv.slice(2)",
    "if (args[0] === '--version') { process.stdout.write('2.4.4' + String.fromCharCode(10)); process.exit(0) }",
    "if (args[0] === 'auth') { process.stdout.write('[]' + String.fromCharCode(10)); process.exit(0) }",
    `if (args[0] === 'models') { process.stdout.write(${JSON.stringify(OPENCODE_FREE_MODELS.join("\n"))} + String.fromCharCode(10)); process.exit(0) }`,
    "if (process.env.CLI_TEAM_TEST_RECORD) fs.appendFileSync(process.env.CLI_TEAM_TEST_RECORD, JSON.stringify(args) + String.fromCharCode(10))",
    "const prompt = args[args.length - 1] || ''",
    "const text = prompt.includes('meeting-minutes') ? '【各方观点】' + String.fromCharCode(10) + '- opencode：支持方案一。' + String.fromCharCode(10) + '【最终方案】' + String.fromCharCode(10) + '先验证再推广。' : '支持方案一，需先验证。'",
    "process.stdout.write(JSON.stringify({ type: 'text', part: { text } }) + String.fromCharCode(10))",
  ].join("\n"))
  const client = createClient(temp, {
    HOME: home,
    USERPROFILE: home,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    CLI_TEAM_TEST_RECORD: record,
  })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  const probed = await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: "opencode", checkUpdate: false } })
  const health = probed.structuredContent.health
  assert.equal(health.installed, true, JSON.stringify(health))
  assert.equal(health.auth, "unknown", JSON.stringify(health))
  assert.match(health.authDetail ?? "", /免费模型/)

  const helper = fixtureMeetingProvider("opencode_helper")
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { ...disabledCore(), opencode: { enabled: true, model: "" }, opencode_helper: helper } } },
  })
  await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: "opencode_helper", checkUpdate: false } })
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: { topic: "免费模型会议", participantIds: ["opencode", "opencode_helper"], rounds: 1, summarizerProviderId: "opencode_helper", cwd: temp },
  })
  assert.equal(created.isError, undefined, JSON.stringify(created))
  await waitForMeeting(client, created.structuredContent.meeting.id, (meeting) => meeting.status === "finished")
  const calls = (await readFile(record, "utf8")).trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
  assert.equal(calls.length, 1, JSON.stringify(calls))
  const args = calls[0]
  assert.deepEqual(args.slice(0, 4), ["run", "--format", "json", "--agent"], JSON.stringify(args))
  assert.equal(args[4], "plan")
  assert.ok(args[5].includes("免费模型会议"), JSON.stringify(args))
})

test("codebuddy parses --help support list and merges models.json custom models only", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-codebuddy-help-"))
  const home = path.join(temp, "home")
  const binDir = path.join(temp, "bin")
  const codebuddyDir = path.join(home, ".codebuddy")
  const storageDir = path.join(codebuddyDir, "local_storage")
  await mkdir(storageDir, { recursive: true })
  await writeFile(path.join(codebuddyDir, "models.json"), JSON.stringify({
    models: CODEBUDDY_CUSTOM_MODELS.map((id) => ({
      id,
      name: id,
      vendor: "user",
      apiKey: "SECRET_TOKEN_SHOULD_NOT_LEAK",
    })),
  }))
  await writeFile(path.join(storageDir, "stale.info"), JSON.stringify({
    data: { models: [{ id: "stale-local-model", name: "Stale" }] },
    authentication: { token: "SECRET_TOKEN_SHOULD_NOT_LEAK" },
  }))
  await makeShim(binDir, "codebuddy", codebuddyHelpScript())
  const client = createClient(temp, {
    HOME: home,
    USERPROFILE: home,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
  })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  const models = await client.request("tools/call", { name: "team_provider_models", arguments: { providerId: "codebuddy" } })
  assert.equal(models.isError, undefined, JSON.stringify(models))
  const provider = models.structuredContent.provider
  const ids = provider.models.map((model) => model.id)
  assert.equal(provider.models.length, CODEBUDDY_OFFICIAL_MODELS.length + CODEBUDDY_CUSTOM_MODELS.length)
  for (const id of CODEBUDDY_OFFICIAL_MODELS) {
    assert.ok(ids.includes(id), `missing official model ${id}`)
    assert.equal(provider.models.find((model) => model.id === id).origin, "vendor")
  }
  for (const id of CODEBUDDY_CUSTOM_MODELS) {
    const cliId = `custom-local:${id}`
    const model = provider.models.find((entry) => entry.id === cliId)
    assert.ok(model, `missing custom model ${cliId}: ${JSON.stringify(ids)}`)
    assert.equal(model.origin, "user")
    assert.match(model.source, /models\.json$/)
  }
  assert.equal(ids.includes("stale-local-model"), false, "old local_storage cache must not be merged")
  assert.equal(JSON.stringify(models).includes("SECRET_TOKEN_SHOULD_NOT_LEAK"), false)
  assert.match(provider.detail ?? "", /实时列表/)
})

test("codebuddy help failure still returns models.json custom models", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-codebuddy-fail-"))
  const home = path.join(temp, "home")
  const binDir = path.join(temp, "bin")
  const codebuddyDir = path.join(home, ".codebuddy")
  await mkdir(codebuddyDir, { recursive: true })
  await writeFile(path.join(codebuddyDir, "models.json"), JSON.stringify({
    models: CODEBUDDY_CUSTOM_MODELS.map((id) => ({ id, name: id, vendor: "user" })),
  }))
  await makeShim(binDir, "codebuddy", "process.stderr.write('help failed' + String.fromCharCode(10)); process.exit(1)")
  const client = createClient(temp, {
    HOME: home,
    USERPROFILE: home,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
  })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  const models = await client.request("tools/call", { name: "team_provider_models", arguments: { providerId: "codebuddy" } })
  assert.equal(models.isError, undefined, JSON.stringify(models))
  const provider = models.structuredContent.provider
  const ids = provider.models.map((model) => model.id)
  for (const id of CODEBUDDY_CUSTOM_MODELS) {
    assert.ok(ids.includes(`custom-local:${id}`), JSON.stringify(ids))
  }
  assert.ok(ids.length > 0, "a failed command must not produce an empty model list")
  assert.match(provider.detail ?? "", /实时模型命令失败/)
  assert.match(provider.detail ?? "", /回退配置发现/)
})

test("qwen prefers settings modelProviders over the model-registry and snapshot", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-qwen-priority-"))
  const home = path.join(temp, "home")
  const binDir = path.join(temp, "bin")
  const qwenDir = path.join(home, ".qwen")
  await mkdir(qwenDir, { recursive: true })
  await mkdir(binDir, { recursive: true })
  await writeFile(path.join(qwenDir, "settings.json"), JSON.stringify({
    model: { name: "group/night-free" },
    modelProviders: {
      openai: [
        { id: "group/night-free", name: "group/night-free" },
        { id: "qwen3.8-max", name: "[QwenCloud Standard] qwen3.8-max" },
        { id: "deepseek-v4-pro-0813", name: "DeepSeek V4 Pro" },
      ],
    },
  }))
  await writeFile(path.join(qwenDir, "model-registry.json"), JSON.stringify({
    models: [
      { id: "registry-only-model", name: "Registry Only" },
      { id: "qwen3-coder-plus", name: "Qwen3 Coder Plus" },
    ],
  }))
  const client = createClient(temp, {
    HOME: home,
    USERPROFILE: home,
    PATH: binDir,
  })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  const models = await client.request("tools/call", { name: "team_provider_models", arguments: { providerId: "qwen" } })
  assert.equal(models.isError, undefined, JSON.stringify(models))
  const provider = models.structuredContent.provider
  const ids = provider.models.map((model) => model.id).sort()
  assert.deepEqual(ids, ["deepseek-v4-pro-0813", "group/night-free", "qwen3.8-max"])
  assert.equal(ids.includes("registry-only-model"), false)
  assert.equal(ids.includes("qwen3-coder-plus"), false, "vendor snapshot must not be merged when settings has models")
  assert.equal(provider.models.find((model) => model.id === "group/night-free").isDefault, true)
  assert.equal(provider.models.every((model) => model.origin === "user"), true)
})

test("which prefers a real Windows launcher over an earlier extensionless shim", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-which-order-"))
  const pathA = path.join(temp, "pathA")
  const pathB = path.join(temp, "pathB")
  await mkdir(pathA, { recursive: true })
  await writeFile(path.join(pathA, "agy"), "#!/bin/sh\necho stale-git-bash-shim\n")
  await makeShim(pathB, "agy", [
    "const args = process.argv.slice(2)",
    "if (args[0] === '--version') { process.stdout.write('1.5.24' + String.fromCharCode(10)); process.exit(0) }",
    "if (args[0] === 'models') { process.stdout.write('gemini-test' + String.fromCharCode(9) + 'Gemini Test' + String.fromCharCode(10)); process.exit(0) }",
  ].join("\n"))
  const client = createClient(temp, {
    PATH: `${pathA}${path.delimiter}${pathB}${path.delimiter}${process.env.PATH ?? ""}`,
  })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  const probed = await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: "antigravity", checkUpdate: false } })
  const health = probed.structuredContent.health
  assert.equal(health.installed, true, JSON.stringify(health))
  assert.match(health.executablePath ?? "", /pathB\\agy\.cmd$/i)
  assert.equal(health.version, "1.5.24", JSON.stringify(health))

  const models = await client.request("tools/call", { name: "team_provider_models", arguments: { providerId: "antigravity" } })
  const ids = models.structuredContent.provider.models.map((model) => model.id)
  assert.ok(ids.includes("gemini-test"), JSON.stringify(ids))
})

test("doubao front-loads native options before -p and passes the switched model", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-doubao-order-"))
  const binDir = path.join(temp, "bin")
  const record = path.join(temp, "argv.txt")
  await makeShim(binDir, "doubao", [
    "import fs from 'node:fs'",
    "const args = process.argv.slice(2)",
    "if (args[0] === '--version') { process.stdout.write('2.39.2' + String.fromCharCode(10)); process.exit(0) }",
    "if (args[0] === 'model') { process.stdout.write(JSON.stringify({ result: { models: [{ id: 'seed-lite-7b', name: 'Seed Lite' }] } }) + String.fromCharCode(10)); process.exit(0) }",
    "if (process.env.CLI_TEAM_TEST_RECORD) fs.appendFileSync(process.env.CLI_TEAM_TEST_RECORD, JSON.stringify(args) + String.fromCharCode(10))",
    "process.stdout.write('OK' + String.fromCharCode(10))",
  ].join("\n"))
  const client = createClient(temp, {
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    CLI_TEAM_TEST_RECORD: record,
  })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { ...disabledCore(), doubao: { enabled: true, model: "seed-lite-7b" } } } },
  })
  const delegated = await client.request("tools/call", {
    name: "team_delegate",
    arguments: {
      title: "Doubao order",
      tasks: [{ providerId: "doubao", title: "Doubao order", prompt: "只回复 OK 并验证参数顺序", mode: "read", cwd: temp }],
    },
  })
  assert.equal(delegated.isError, undefined, JSON.stringify(delegated))
  const taskId = delegated.structuredContent.tasks[0].id
  const waited = await client.request("tools/call", { name: "team_wait", arguments: { taskIds: [taskId], timeoutMs: 15000, waitFor: "all" } }, 20000)
  assert.equal(waited.structuredContent.tasks[0].status, "succeeded", JSON.stringify(waited.structuredContent.tasks[0]))
  const calls = (await readFile(record, "utf8")).trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
  assert.equal(calls.length, 1, JSON.stringify(calls))
  const args = calls[0]
  assert.equal(args[0], "--model")
  assert.equal(args[1], "seed-lite-7b")
  assert.equal(args[2], "--permission-mode")
  assert.equal(args[3], "ask_always")
  assert.equal(args[4], "-p")
  assert.ok(args[5].includes("只回复 OK"), JSON.stringify(args))
  assert.equal(args.length, 6)
})

test("codebuddy/qwen/opencode pass the selected model through --model", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-model-switch-"))
  const home = path.join(temp, "home")
  const binDir = path.join(temp, "bin")
  const recordDir = path.join(temp, "records")
  await mkdir(recordDir, { recursive: true })
  const recordLine = (key) =>
    `if (process.env.CLI_TEAM_TEST_RECORD_DIR) fs.appendFileSync(process.env.CLI_TEAM_TEST_RECORD_DIR + '/${key}.txt', JSON.stringify(args) + String.fromCharCode(10))`
  await makeShim(binDir, "codebuddy", [
    "import fs from 'node:fs'",
    "const args = process.argv.slice(2)",
    "if (args[0] === '--help') { process.stdout.write('--model <model> Currently supported: (test-model)' + String.fromCharCode(10)); process.exit(0) }",
    recordLine("codebuddy"),
    "process.stdout.write(JSON.stringify({ type: 'result', result: 'OK' }) + String.fromCharCode(10))",
  ].join("\n"))
  await makeShim(binDir, "qwen", [
    "import fs from 'node:fs'",
    "const args = process.argv.slice(2)",
    recordLine("qwen"),
    "process.stdout.write(JSON.stringify({ type: 'result', result: 'OK' }) + String.fromCharCode(10))",
  ].join("\n"))
  await makeShim(binDir, "opencode", [
    "import fs from 'node:fs'",
    "const args = process.argv.slice(2)",
    "if (args[0] === 'models') { process.stdout.write('opencode/test-free' + String.fromCharCode(10)); process.exit(0) }",
    recordLine("opencode"),
    "process.stdout.write(JSON.stringify({ type: 'text', part: { text: 'OK' } }) + String.fromCharCode(10))",
  ].join("\n"))
  const client = createClient(temp, {
    HOME: home,
    USERPROFILE: home,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    CLI_TEAM_TEST_RECORD_DIR: recordDir,
  })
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
          codebuddy: { enabled: true, model: "test-model" },
          qwen: { enabled: true, model: "qwen3-max" },
          opencode: { enabled: true, model: "opencode/test-free" },
        },
      },
    },
  })
  const delegated = await client.request("tools/call", {
    name: "team_delegate",
    arguments: {
      title: "Model switch",
      tasks: [
        { providerId: "codebuddy", title: "cb", prompt: "switch cb", mode: "read", cwd: temp },
        { providerId: "qwen", title: "qw", prompt: "switch qw", mode: "read", cwd: temp },
        { providerId: "opencode", title: "oc", prompt: "switch oc", mode: "read", cwd: temp },
      ],
    },
  })
  assert.equal(delegated.isError, undefined, JSON.stringify(delegated))
  const ids = delegated.structuredContent.tasks.map((task) => task.id)
  const waited = await client.request("tools/call", { name: "team_wait", arguments: { taskIds: ids, timeoutMs: 20000, waitFor: "all" } }, 25000)
  for (const task of waited.structuredContent.tasks) {
    assert.equal(task.status, "succeeded", `${task.providerId}: ${JSON.stringify(task)}`)
  }
  for (const [key, model] of [["codebuddy", "test-model"], ["qwen", "qwen3-max"], ["opencode", "opencode/test-free"]]) {
    const lines = (await readFile(path.join(recordDir, `${key}.txt`), "utf8")).trim().split(/\r?\n/).filter(Boolean)
    const args = JSON.parse(lines.at(-1))
    const modelIndex = args.indexOf("--model")
    assert.ok(modelIndex >= 0 && args[modelIndex + 1] === model, `${key}: ${JSON.stringify(args)}`)
    assert.ok(modelIndex < args.length - 1, `${key}: model must precede the prompt`)
  }
})

test("antigravity front-loads options and inserts meeting flags before -p", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-agy-order-"))
  const home = path.join(temp, "home")
  const binDir = path.join(temp, "bin")
  const record = path.join(temp, "agy-argv.txt")
  await makeShim(binDir, "agy", [
    "import fs from 'node:fs'",
    "const args = process.argv.slice(2)",
    "if (args[0] === '--version') { process.stdout.write('1.5.24' + String.fromCharCode(10)); process.exit(0) }",
    "if (args[0] === 'models') { process.stdout.write('gemini-test' + String.fromCharCode(9) + 'Gemini Test' + String.fromCharCode(10)); process.exit(0) }",
    "if (process.env.CLI_TEAM_TEST_RECORD) fs.appendFileSync(process.env.CLI_TEAM_TEST_RECORD, JSON.stringify(args) + String.fromCharCode(10))",
    "const prompt = args[args.length - 1] || ''",
    "const text = prompt.includes('meeting-minutes') ? '【各方观点】' + String.fromCharCode(10) + '- agy：支持方案一。' + String.fromCharCode(10) + '【最终方案】' + String.fromCharCode(10) + '先验证再推广。' : '支持方案一，需先验证。'",
    "process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: text } }) + String.fromCharCode(10))",
    "process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: text } }) + String.fromCharCode(10))",
  ].join("\n"))
  const client = createClient(temp, {
    HOME: home,
    USERPROFILE: home,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    CLI_TEAM_TEST_RECORD: record,
  })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  const helper = fixtureMeetingProvider("agy_helper")
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { ...disabledCore(), antigravity: { enabled: true, model: "gemini-test" }, agy_helper: helper } } },
  })
  for (const id of ["antigravity", "agy_helper"]) {
    await client.request("tools/call", { name: "team_provider_probe", arguments: { providerId: id, checkUpdate: false } })
  }
  const created = await client.request("tools/call", {
    name: "team_meeting_create",
    arguments: { topic: "参数顺序", participantIds: ["antigravity", "agy_helper"], rounds: 1, summarizerProviderId: "antigravity", cwd: temp },
  })
  assert.equal(created.isError, undefined, JSON.stringify(created))
  const finished = await waitForMeeting(client, created.structuredContent.meeting.id, (meeting) => meeting.status === "finished")
  assert.equal(finished.summary?.byCli, true, JSON.stringify(finished.summary))
  const recorded = (await readFile(record, "utf8")).trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
  // antigravity 新增 quota 探测：`agy usage --output-format json`。把它与会议/总结调用分开断言，
  // 既保留本条用例的原有意图（两次调用都携带正确参数顺序），也固化新增的探测调用。
  const quotaCalls = recorded.filter((args) => args[0] === "usage")
  const calls = recorded.filter((args) => args[0] !== "usage")
  assert.equal(quotaCalls.length, 1, JSON.stringify(recorded))
  assert.deepEqual(quotaCalls[0], ["usage", "--output-format", "json"], JSON.stringify(recorded))
  assert.equal(calls.length, 2, JSON.stringify(calls))
  for (const args of calls) {
    assert.equal(args[0], "--output-format")
    assert.equal(args[1], "stream-json")
    const modelIndex = args.indexOf("--model")
    const modeIndex = args.indexOf("--mode")
    const printIndex = args.indexOf("-p")
    assert.ok(modelIndex > 1 && args[modelIndex + 1] === "gemini-test", JSON.stringify(args))
    assert.ok(modeIndex > modelIndex && args[modeIndex + 1] === "plan", JSON.stringify(args))
    assert.equal(printIndex, args.length - 2, JSON.stringify(args))
    assert.ok(modeIndex < printIndex, "meeting flags must come before -p")
    assert.ok(modelIndex < printIndex, "model must come before -p")
  }
})
test("argv built-in tasks close stdin so CLIs waiting for EOF can finish", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-stdin-eof-"))
  const binDir = path.join(temp, "bin")
  await makeShim(binDir, "qwen", [
    "const args = process.argv.slice(2)",
    "if (args[0] === '--version') { process.stdout.write('0.29.3' + String.fromCharCode(10)); process.exit(0) }",
    "let ended = false",
    "process.stdin.resume()",
    "process.stdin.on('end', () => { ended = true; process.stdout.write('OK' + String.fromCharCode(10)); process.exit(0) })",
    "setTimeout(() => { if (!ended) { process.stderr.write('stdin was not closed' + String.fromCharCode(10)); process.exit(9) } }, 2000)",
  ].join("\n"))
  const client = createClient(temp, { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` })
  t.after(async () => { await closeClient(client); await cleanup(temp) })
  await initClient(client)
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { ...disabledCore(), qwen: { enabled: true, model: "" } } } },
  })
  const delegated = await client.request("tools/call", {
    name: "team_delegate",
    arguments: { tasks: [{ providerId: "qwen", title: "stdin eof", prompt: "只回复 OK", mode: "read", cwd: temp, worktree: false }] },
  })
  assert.equal(delegated.isError, undefined, JSON.stringify(delegated))
  const taskId = delegated.structuredContent.tasks[0].id
  const waited = await client.request("tools/call", { name: "team_wait", arguments: { taskIds: [taskId], timeoutMs: 15000, waitFor: "all" } }, 20000)
  assert.equal(waited.structuredContent.tasks[0].status, "succeeded", JSON.stringify(waited.structuredContent.tasks[0]))
})
