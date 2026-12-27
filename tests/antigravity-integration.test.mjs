import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"
import { installSessionNonce } from "./helpers/session.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const fixture = path.join(root, "tests/fixtures/antigravity-cli.mjs")
const CORE_PROVIDER_IDS = ["claude", "codex", "codebuddy", "qwen", "doubao", "kimi", "stepcode", "opencode", "antigravity", "qoder"]

let unitBundleDir
let buildAntigravity
let buildSessionSettings

test.before(async () => {
  // 纯函数单测所需的模块打包（adapter 参数构建 + antigravity 权限策略）。
  unitBundleDir = await mkdtemp(path.join(os.tmpdir(), "cli-team-agy-unit-"))
  const outfile = path.join(unitBundleDir, "agy-unit.mjs")
  await build({
    stdin: {
      loader: "ts",
      resolveDir: root,
      contents: [
        `export { buildAntigravity } from ${JSON.stringify(path.join(root, "src/providers/antigravity/adapter.ts").replace(/\\/g, "/"))};`,
        `export { buildSessionSettings } from ${JSON.stringify(path.join(root, "src/server/antigravity-policy.ts").replace(/\\/g, "/"))};`,
      ].join("\n"),
    },
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    logLevel: "silent",
  })
  const mod = await import(pathToFileURL(outfile).href)
  buildAntigravity = mod.buildAntigravity
  buildSessionSettings = mod.buildSessionSettings
})

test.after(async () => {
  if (unitBundleDir) await rm(unitBundleDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(() => undefined)
})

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
    await cleanup(dataDir).catch(() => undefined)
    await cleanup(home).catch(() => undefined)
  })
  await initClient(client)
  const configured = await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { ...disabledCore(), antigravity: { enabled: true, model: "" } } } },
  })
  assert.equal(configured.isError, undefined, JSON.stringify(configured))
  return { client, dataDir, home, record, settingsFile }
}

/** 安装指向自定义 fixture 脚本的 `agy` 启动器。 */
async function installAgyScript(binDir, scriptPath) {
  await mkdir(binDir, { recursive: true })
  if (process.platform === "win32") {
    const cmd = `@ECHO off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`
    await writeFile(path.join(binDir, "agy.cmd"), cmd)
  } else {
    await writeFile(path.join(binDir, "agy"), `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 })
  }
}

/** 用测试内生成的自定义 agy fixture 脚本拉起隔离服务（A4-H4 场景）。 */
async function setupWithScript(t, scriptSource, extraEnv = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "cli-team-agy-data-"))
  const home = await mkdtemp(path.join(os.tmpdir(), "cli-team-agy-home-"))
  const binDir = path.join(dataDir, "bin")
  const settingsDir = path.join(home, ".gemini", "antigravity-cli")
  await mkdir(settingsDir, { recursive: true })
  const settingsFile = path.join(settingsDir, "settings.json")
  await writeFile(settingsFile, JSON.stringify({ permissions: { deny: ["command(rm)"], ask: [] } }))
  const scriptPath = path.join(dataDir, "agy-custom-fixture.mjs")
  await writeFile(scriptPath, scriptSource, "utf8")
  await installAgyScript(binDir, scriptPath)
  const record = path.join(dataDir, "agy-record.jsonl")
  const client = createClient(dataDir, {
    HOME: home,
    USERPROFILE: home,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    AGY_FIXTURE_RECORD: record,
    ...extraEnv,
  })
  t.after(async () => {
    await closeClient(client)
    await cleanup(dataDir).catch(() => undefined)
    await cleanup(home).catch(() => undefined)
  })
  await initClient(client)
  const configured = await client.request("tools/call", {
    name: "team_config_set",
    arguments: { patch: { providers: { ...disabledCore(), antigravity: { enabled: true, model: "" } } } },
  })
  assert.equal(configured.isError, undefined, JSON.stringify(configured))
  return { client, dataDir, home, record, settingsFile }
}

/** 自定义 fixture 公共前缀：应答健康探针并记录任务调用 argv。 */
const AGY_CUSTOM_FIXTURE_PREFIX = [
  'import fs from "node:fs"',
  "const args = process.argv.slice(2)",
  'const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n")',
  'if (args.includes("--version")) { process.stdout.write("1.6.4\\n"); process.exit(0) }',
  'if (args[0] === "auth") { process.stdout.write("logged in as fixture\\n"); process.exit(0) }',
  'if (args[0] === "usage") { process.stdout.write(JSON.stringify({ used: 0, limit: 100 }) + "\\n"); process.exit(0) }',
  'if (args[0] === "models") { process.stdout.write("fixture-model\\tFixture Model\\n"); process.exit(0) }',
  'if (process.env.AGY_FIXTURE_RECORD) fs.appendFileSync(process.env.AGY_FIXTURE_RECORD, JSON.stringify(args) + "\\n")',
].join("\n")

function customFixtureScript(lines) {
  return [AGY_CUSTOM_FIXTURE_PREFIX, ...lines].join("\n")
}

async function readInvocations(record) {
  const text = await readFile(record, "utf8").catch(() => "")
  return text.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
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

// ---- 0.28.0 A4-H4 新增：--no-server 单次重试、终态诊断摘要与 read 模式只读隔离 ----

test("A4-H4(a): buildAntigravity 在 noServer=true 时把 --no-server 放在 -p 之前", () => {
  const baseInput = {
    provider: { id: "antigravity", executable: "agy" },
    prompt: "只回复 正常完成",
    mode: "read",
    model: "",
    addDirs: [],
    pluginDirs: [],
  }
  const withNoServer = buildAntigravity({ ...baseInput, antigravity: { noServer: true } })
  const flagIndex = withNoServer.args.indexOf("--no-server")
  const printIndex = withNoServer.args.indexOf("-p")
  assert.ok(flagIndex >= 0, `--no-server 缺失: ${JSON.stringify(withNoServer.args)}`)
  assert.ok(printIndex >= 0, `-p 缺失: ${JSON.stringify(withNoServer.args)}`)
  assert.ok(flagIndex < printIndex, `--no-server 必须位于 -p 之前: ${JSON.stringify(withNoServer.args)}`)
  // 未设置 noServer 时不得注入该参数
  const withoutFlag = buildAntigravity({ ...baseInput, antigravity: {} })
  assert.equal(withoutFlag.args.includes("--no-server"), false, JSON.stringify(withoutFlag.args))
})

test("A4-H4(e): read 模式 buildSessionSettings 以 permissions.deny 实现只读隔离", () => {
  const base = {
    platform: process.platform,
    mode: "read",
    sandboxAvailable: "probe",
    taskCwd: path.join(os.tmpdir(), "agy-read-cwd"),
    homeDir: path.join(os.tmpdir(), "agy-read-home"),
  }
  const settings = buildSessionSettings({ ...base, profile: "scoped" })
  const deny = settings.settings.permissions.deny
  for (const rule of ["write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"]) {
    assert.ok(deny.includes(rule), `read 模式 deny 规则缺少 ${rule}: ${JSON.stringify(deny)}`)
  }
  // 内置敏感路径与危险命令 deny 规则同样随 --settings 下发
  assert.ok(deny.some((rule) => rule.startsWith("read_file(") && rule.includes(".ssh")), JSON.stringify(deny))
  assert.ok(deny.some((rule) => rule.startsWith("read_file(") && rule.includes(".env")), JSON.stringify(deny))
  assert.ok(deny.some((rule) => rule.startsWith("command(regex:")), JSON.stringify(deny))
  // strict 只读额外拒绝 command(*)
  const strict = buildSessionSettings({ ...base, profile: "strict" })
  assert.ok(strict.settings.permissions.deny.includes("command(*)"), JSON.stringify(strict.settings.permissions.deny))
})

test("A4-H4(b): 空 stderr exit 1 触发单次 --no-server 重试，第二次仍失败即停止（无第三次执行）", async (t) => {
  const { client, dataDir, record } = await setupWithScript(t, customFixtureScript([
    "// 零副作用：不输出任何 JSON 事件、助手正文或工具调用，stderr 为空",
    "process.exit(1)",
  ]))
  const taskId = await delegate(client, dataDir)
  const waited = await waitTask(client, taskId)
  assert.equal(waited.structuredContent.tasks[0].status, "failed", JSON.stringify(waited.structuredContent.tasks[0]))

  const task = await taskDetail(client, taskId)
  const invocations = await readInvocations(record)
  assert.equal(invocations.length, 2, `只允许首次 + 单次 --no-server 重试: ${JSON.stringify(invocations)}`)
  assert.equal(invocations[0].includes("--no-server"), false, `首轮不应带 --no-server: ${JSON.stringify(invocations[0])}`)
  const flagIndex = invocations[1].indexOf("--no-server")
  const printIndex = invocations[1].indexOf("-p")
  assert.ok(flagIndex >= 0 && printIndex >= 0 && flagIndex < printIndex, `重试必须把 --no-server 放在 -p 之前: ${JSON.stringify(invocations[1])}`)

  const retryEvents = task.events.filter((event) => event.data?.kind === "startup_arg_retry")
  assert.equal(retryEvents.length, 1, `expected exactly one startup_arg_retry: ${JSON.stringify(task.events)}`)
  assert.equal(retryEvents[0].data?.retryKind, "agy_empty_exit1")
  assert.match(String(retryEvents[0].data?.reason ?? ""), /空 stderr|--no-server/)
})

test("A4-H4(b): 第二次携带 --no-server 时成功返回并保留 startup_arg_retry", async (t) => {
  const { client, dataDir, record } = await setupWithScript(t, customFixtureScript([
    'if (args.includes("--no-server")) {',
    '  out({ event: "init", init: { cwd: process.cwd(), tools: ["a"], permission_mode: "request-review" } })',
    '  out({ event: "result", result: { status: "SUCCESS", response: "重试完成" } })',
    "  process.exit(0)",
    "}",
    "process.exit(1)",
  ]))
  const taskId = await delegate(client, dataDir)
  const waited = await waitTask(client, taskId)
  assert.equal(waited.structuredContent.tasks[0].status, "succeeded", JSON.stringify(waited.structuredContent.tasks[0]))

  const task = await taskDetail(client, taskId)
  assert.equal(task.result, "重试完成")
  const invocations = await readInvocations(record)
  assert.equal(invocations.length, 2, JSON.stringify(invocations))
  assert.equal(invocations[0].includes("--no-server"), false)
  assert.ok(invocations[1].includes("--no-server"))
  assert.ok(invocations[1].indexOf("--no-server") < invocations[1].indexOf("-p"))
  const retryEvents = task.events.filter((event) => event.data?.kind === "startup_arg_retry")
  assert.equal(retryEvents.length, 1, JSON.stringify(task.events))
})

test("A4-H4(c)/(e): 非空 stderr 不触发 --no-server 重试，且 read 模式 --settings 内含 permissions.deny", async (t) => {
  const snapshot = path.join(os.tmpdir(), `agy-settings-snapshot-${process.pid}-${Date.now()}.json`)
  t.after(() => rm(snapshot, { force: true }).catch(() => undefined))
  const { client, dataDir, record } = await setupWithScript(t, customFixtureScript([
    'const settingsIndex = args.indexOf("--settings")',
    "if (settingsIndex >= 0 && process.env.AGY_SETTINGS_SNAPSHOT) {",
    '  const settings = JSON.parse(fs.readFileSync(args[settingsIndex + 1], "utf8"))',
    "  fs.writeFileSync(process.env.AGY_SETTINGS_SNAPSHOT, JSON.stringify(settings))",
    "}",
    'process.stderr.write("fatal: upstream workspace mount unavailable\\n")',
    "process.exit(1)",
  ]), { AGY_SETTINGS_SNAPSHOT: snapshot })

  const taskId = await delegate(client, dataDir)
  const waited = await waitTask(client, taskId)
  assert.equal(waited.structuredContent.tasks[0].status, "failed", JSON.stringify(waited.structuredContent.tasks[0]))

  const task = await taskDetail(client, taskId)
  const invocations = await readInvocations(record)
  assert.equal(invocations.length, 1, `非空 stderr 不得触发 --no-server 重试: ${JSON.stringify(invocations)}`)
  assert.equal(task.events.some((event) => event.data?.kind === "startup_arg_retry"), false)

  // read 模式通过 --settings 写入 permissions.deny 实现只读隔离（不依赖 --mode plan）
  const settingsIndex = invocations[0].indexOf("--settings")
  assert.ok(settingsIndex >= 0 && invocations[0][settingsIndex + 1]?.endsWith(".json"), JSON.stringify(invocations[0]))
  const settings = JSON.parse(await readFile(snapshot, "utf8"))
  const deny = settings?.permissions?.deny
  assert.ok(Array.isArray(deny), `--settings 缺少 permissions.deny: ${JSON.stringify(settings)}`)
  for (const rule of ["write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"]) {
    assert.ok(deny.includes(rule), `--settings permissions.deny 缺少 ${rule}: ${JSON.stringify(deny)}`)
  }
  assert.ok(deny.some((rule) => rule.startsWith("command(regex:")), `--settings permissions.deny 缺少内置危险命令规则: ${JSON.stringify(deny)}`)
})

test("A4-H4(c): 有副作用（已输出助手正文）时不触发 --no-server 重试", async (t) => {
  const { client, dataDir, record } = await setupWithScript(t, customFixtureScript([
    'out({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "已开始处理" } })',
    "process.exit(1)",
  ]))
  const taskId = await delegate(client, dataDir)
  const waited = await waitTask(client, taskId)
  assert.equal(waited.structuredContent.tasks[0].status, "failed", JSON.stringify(waited.structuredContent.tasks[0]))

  const task = await taskDetail(client, taskId)
  const invocations = await readInvocations(record)
  assert.equal(invocations.length, 1, `有副作用不得触发 --no-server 重试: ${JSON.stringify(invocations)}`)
  assert.equal(task.events.some((event) => event.data?.kind === "startup_arg_retry"), false)
})

test("A4-H4(c): CLI_TEAM_ERROR_RETRY=0 时不触发 --no-server 重试", async (t) => {
  const { client, dataDir, record } = await setupWithScript(
    t,
    customFixtureScript(["process.exit(1)"]),
    { CLI_TEAM_ERROR_RETRY: "0" },
  )
  const taskId = await delegate(client, dataDir)
  const waited = await waitTask(client, taskId)
  assert.equal(waited.structuredContent.tasks[0].status, "failed", JSON.stringify(waited.structuredContent.tasks[0]))

  const task = await taskDetail(client, taskId)
  const invocations = await readInvocations(record)
  assert.equal(invocations.length, 1, `CLI_TEAM_ERROR_RETRY=0 不得触发重试: ${JSON.stringify(invocations)}`)
  assert.equal(task.events.some((event) => event.data?.kind === "startup_arg_retry"), false)
})

test("A4-H4(d): 终态失败摘要包含 lastStepType/eventCount 与被拒 MCP 工具名", async (t) => {
  const { client, dataDir, record } = await setupWithScript(t, customFixtureScript([
    'out({ event: "init", init: { cwd: process.cwd(), tools: ["mcp_agy-fast_fast_batch_search"], permission_mode: "request-review" } })',
    'out({ event: "step_update", step_update: { step_type: "tool", tool_name: "mcp_agy-fast_fast_batch_search", state: "ERROR", tool_info: "permission denied: tool requires approval (auto-denied)" } })',
    'process.stderr.write("fixture: terminal failure after denied MCP tool\\n")',
    "process.exit(2)",
  ]))
  const taskId = await delegate(client, dataDir)
  const waited = await waitTask(client, taskId)
  assert.equal(waited.structuredContent.tasks[0].status, "failed", JSON.stringify(waited.structuredContent.tasks[0]))

  const task = await taskDetail(client, taskId)
  const error = String(task.error ?? "")
  assert.match(error, /lastStepType=tool/, `终态失败摘要缺少 lastStepType: ${error}`)
  assert.match(error, /eventCount=2/, `终态失败摘要缺少 eventCount: ${error}`)
  assert.match(error, /mcp_agy-fast_fast_batch_search/, `终态失败摘要缺少被拒 MCP 工具名: ${error}`)
  assert.ok(
    task.permissionDenials?.some((item) => item.tool === "mcp_agy-fast_fast_batch_search"),
    `permissionDenials 必须保留 data.tool 具体工具名: ${JSON.stringify(task.permissionDenials)}`,
  )
  // 工具事件属于副作用，不得触发 --no-server 重试
  const invocations = await readInvocations(record)
  assert.equal(invocations.length, 1, JSON.stringify(invocations))
})
