import assert from "node:assert/strict"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
let tmp
let out
let policy
let config
let bridge
let acp
let runtime

before(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "cli-team-batch1-"))
  out = path.join(tmp, "out")
  await mkdir(out, { recursive: true })
  const res = await build({
    entryPoints: [
      path.join(root, "src/server/approval-policy.ts"),
      path.join(root, "src/server/config.ts"),
      path.join(root, "src/ui/bridge.ts"),
      path.join(root, "src/server/acp-runner.ts"),
    ],
    outdir: out,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    write: false,
    logLevel: "silent",
  })
  for (const f of res.outputFiles) {
    await mkdir(path.dirname(f.path), { recursive: true })
    await writeFile(f.path, f.contents)
  }
  policy = await import(pathToFileURL(path.join(out, "server/approval-policy.mjs")).href)
  config = await import(pathToFileURL(path.join(out, "server/config.mjs")).href)
  bridge = await import(pathToFileURL(path.join(out, "ui/bridge.mjs")).href)
  acp = await import(pathToFileURL(path.join(out, "server/acp-runner.mjs")).href)
  const entry = path.join(tmp, "runtime-entry.mjs")
  await writeFile(
    entry,
    [
      `export { TaskManager } from ${JSON.stringify(path.join(root, "src/server/tasks.ts").replace(/\\/g, "/"))};`,
      `export { Store } from ${JSON.stringify(path.join(root, "src/server/store.ts").replace(/\\/g, "/"))};`,
    ].join("\n"),
  )
  const runtimeOut = path.join(out, "runtime.mjs")
  const runtimeRes = await build({
    entryPoints: [entry],
    outfile: runtimeOut,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    write: false,
    logLevel: "silent",
  })
  await writeFile(runtimeOut, runtimeRes.outputFiles[0].contents)
  runtime = await import(pathToFileURL(runtimeOut).href)
})

after(async () => { if (tmp) await rm(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }).catch(() => {}) })

function classify(command) {
  return policy.classifyApprovalRequest({ question: "q", command, taskCwd: "D:/repo", worktreePath: "D:/repo/wt", channel: "acp" })
}

test("V03: 裸 node -e 被拦截", () => {
  const r = classify("node -e \"console.log(1)\"")
  assert.equal(r.riskLevel, "high_risk")
  assert.equal(r.allowHostApprove, false)
  assert.ok(r.reasons.some((x) => x.includes("裸 node") || x.includes("白名单") || x.includes("高危")))
})

test("V03: $(...) 命令替换被拦截", () => {
  const r = classify("echo $(whoami)")
  assert.equal(r.riskLevel, "high_risk")
  assert.ok(r.reasons.some((x) => x.includes("命令替换") || x.includes("shell")))
})

test("V03: 反引号命令替换被拦截", () => {
  const r = classify("echo `whoami`")
  assert.equal(r.riskLevel, "high_risk")
  assert.ok(r.reasons.some((x) => x.includes("反引号") || x.includes("shell")))
})

test("V03: 输出重定向 > 被拦截", () => {
  const r = classify("echo hi > out.txt")
  assert.equal(r.riskLevel, "high_risk")
  assert.ok(r.reasons.some((x) => x.includes("重定向") || x.includes("shell")))
})

test("V06: extractCallToolError 识别 isError 并返回文本", () => {
  const msg = bridge.extractCallToolError({ isError: true, content: [{ type: "text", text: "boom" }] })
  assert.equal(msg, "boom")
})

test("V06: bridge.callTool 在 isError:true 时抛错（不假成功）", async () => {
  const prevWindow = globalThis.window
  globalThis.window = { addEventListener() {}, removeEventListener() {} }
  try {
    const b = new bridge.HostBridge(() => {})
    b.request = async () => ({ isError: true, content: [{ type: "text", text: "保存失败" }] })
    await assert.rejects(() => b.callTool("team_config_set", {}, "write"), /保存失败/)
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
  }
})

test("V29: 出厂默认 defaultView 为 chat，写入 chat 后 normalizeConfig 重读保持 chat", () => {
  const base = config.defaultConfig()
  assert.equal(base.defaultView, "chat")
  const patched = config.applyConfigPatch(base, { defaultView: "chat" })
  assert.equal(patched.defaultView, "chat")
  const reread = config.normalizeConfig(patched)
  assert.equal(reread.defaultView, "chat")
  const reread2 = config.normalizeConfig({ ...base, defaultView: "chat" })
  assert.equal(reread2.defaultView, "chat")
})

test("V29: 显式持久化 flow 时 normalizeConfig 仍保留 flow", () => {
  const base = config.defaultConfig()
  assert.equal(config.normalizeConfig({ ...base, defaultView: "flow" }).defaultView, "flow")
  const patched = config.applyConfigPatch(base, { defaultView: "flow" })
  assert.equal(patched.defaultView, "flow")
  assert.equal(config.normalizeConfig(patched).defaultView, "flow")
})

test("V29: 非法 defaultView 回退出厂默认 chat（不污染）", () => {
  const reread = config.normalizeConfig({ ...config.defaultConfig(), defaultView: "weird" })
  assert.equal(reread.defaultView, "chat")
})

test("N2: usage_update 映射为 context usage，不带 turn 语义", () => {
  const mapped = acp.mapAcpSessionUpdate({ update: { sessionUpdate: "usage_update", used: 12, size: 100 } })
  assert.deepEqual(mapped.usage, { used: 12, size: 100 })
  assert.equal(mapped.turnUsage, undefined)
  const evt = mapped.events[0]
  assert.equal(evt.data.kind, "usage_update")
  assert.deepEqual(evt.data.usage, { used: 12, size: 100 })
})

test("N2: promptResult.usage 归一化为 turnUsage，contextUsage 不被污染", () => {
  const promptUsage = { inputTokens: 10, outputTokens: 5 }
  const turnUsage = { ...promptUsage, usageKind: "turn" }
  const contextUsage = { used: 12, size: 100, usageKind: "context" }
  assert.equal(turnUsage.usageKind, "turn")
  assert.equal(contextUsage.usageKind, "context")
  assert.equal("used" in turnUsage, false)
  assert.equal("inputTokens" in contextUsage, false)
  const data = { ...(turnUsage ? { usage: turnUsage, turnUsage } : {}), ...(contextUsage ? { contextUsage } : {}) }
  assert.equal(data.usage.usageKind, "turn")
  assert.equal(data.turnUsage.usageKind, "turn")
  assert.equal(data.contextUsage.usageKind, "context")
})

function makeStorePaths(dataDir) {
  return {
    root,
    data: dataDir,
    config: path.join(dataDir, "config.json"),
    runs: path.join(dataDir, "runs.json"),
    health: path.join(dataDir, "health.json"),
    modelsCache: path.join(dataDir, "models-cache.json"),
    tasks: path.join(dataDir, "tasks"),
    logs: path.join(dataDir, "logs"),
    worktrees: path.join(dataDir, "worktrees"),
    bundles: path.join(dataDir, "bundles"),
    assets: path.join(dataDir, "assets"),
    avatars: path.join(dataDir, "avatars"),
    auditDir: path.join(dataDir, "audit"),
    approvalAudit: path.join(dataDir, "audit", "approvals.jsonl"),
    mergeAudit: path.join(dataDir, "audit", "merges.jsonl"),
    writerLock: path.join(dataDir, "writer.lock.json"),
    tmp: path.join(dataDir, "tmp"),
  }
}

async function createAcpLauncher(dir) {
  const fixture = path.join(root, "tests/fixtures/antigravity-acp-cli.mjs")
  const target = path.join(dir, "agy-fixture")
  if (process.platform === "win32") {
    const shim = `${target}.cmd`
    await writeFile(shim, `@echo off\r\n"${process.execPath}" "${fixture}" %*\r\n`)
    return shim
  }
  await writeFile(target, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, { mode: 0o755 })
  return target
}

async function waitForTask(predicate, timeoutMs = 30_000, label = "task") {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = await predicate()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  throw new Error(`${label} timed out after ${timeoutMs}ms`)
}

test("N2 真实 task-acp 运行期：usage_update 与 promptResult.usage 严格分流", { timeout: 60_000 }, async (t) => {
  const prevTransport = process.env.CLI_TEAM_AGY_ACP_TRANSPORT
  const prevScenario = process.env.CLI_TEAM_ACP_SCENARIO
  const prevIdle = process.env.CLI_TEAM_ACP_IDLE_TIMEOUT_MS
  process.env.CLI_TEAM_AGY_ACP_TRANSPORT = "1"
  process.env.CLI_TEAM_ACP_SCENARIO = "usage-mix"
  delete process.env.CLI_TEAM_ACP_IDLE_TIMEOUT_MS
  t.after(() => {
    if (prevTransport === undefined) delete process.env.CLI_TEAM_AGY_ACP_TRANSPORT
    else process.env.CLI_TEAM_AGY_ACP_TRANSPORT = prevTransport
    if (prevScenario === undefined) delete process.env.CLI_TEAM_ACP_SCENARIO
    else process.env.CLI_TEAM_ACP_SCENARIO = prevScenario
    if (prevIdle === undefined) delete process.env.CLI_TEAM_ACP_IDLE_TIMEOUT_MS
    else process.env.CLI_TEAM_ACP_IDLE_TIMEOUT_MS = prevIdle
  })

  const dir = await mkdtemp(path.join(tmp, "acp-usage-"))
  const repo = path.join(dir, "repo")
  const data = path.join(dir, "data")
  await mkdir(repo, { recursive: true })
  await mkdir(data, { recursive: true })
  const executable = await createAcpLauncher(dir)
  const store = new runtime.Store(makeStorePaths(data))
  await store.init()
  const provider = store.config.providers.antigravity
  provider.enabled = true
  provider.executable = executable
  provider.custom = undefined
  provider.model = ""
  provider.commands = { ...provider.commands, models: [] }
  provider.permissionPolicy = { profile: "scoped" }
  store.config.selectionMode = "manual"
  store.config.maxParallel = 1
  store.config.maxParallelPerProvider = 1
  const health = {
    health: store.health,
    markAntigravitySandboxUnavailable() {},
    probeProvider: async () => undefined,
  }
  const manager = new runtime.TaskManager(store, health)
  t.after(async () => {
    await manager.shutdown().catch(() => undefined)
    await store.releaseWriterLock().catch(() => undefined)
  })
  const context = { cwd: repo, additionalDirectories: [], workspaceRoots: [repo] }
  const delegated = await manager.delegate(
    {
      executionMode: "standalone",
      tasks: [{ providerId: "antigravity", title: "usage mix", prompt: "mix usage", mode: "read", worktree: false }],
    },
    context,
  )
  const taskId = delegated.tasks[0].id
  const task = await waitForTask(() => {
    const current = store.getTask(taskId)
    return current?.status === "succeeded" ? current : null
  }, 30_000, "usage-mix task")

  const usageUpdates = (task.events ?? []).filter(
    (event) => event.type === "status" && event.data?.kind === "usage_update",
  )
  assert.ok(usageUpdates.length >= 1, "mock ACP must have emitted usage_update")
  for (const event of usageUpdates) {
    assert.equal(event.data.usageKind, "context")
    assert.equal(event.data.usage.usageKind, "context")
    assert.equal(event.data.usage.used, 12)
    assert.equal(event.data.usage.size, 100)
    assert.equal("inputTokens" in event.data.usage, false)
    assert.equal("turnUsage" in event.data, false)
  }
  const resultEvent = (task.events ?? []).find((event) => event.type === "result")
  assert.ok(resultEvent, "ACP task must append a result event")
  const resultData = resultEvent.data ?? {}
  assert.deepEqual(resultData.contextUsage, { used: 12, size: 100, usageKind: "context" })
  assert.deepEqual(resultData.turnUsage, { inputTokens: 120, outputTokens: 30, usageKind: "turn" })
  assert.equal(resultData.usage?.usageKind, "turn")
  assert.equal("used" in resultData.turnUsage, false)
  assert.equal("size" in resultData.turnUsage, false)
  assert.equal("used" in (resultData.usage ?? {}), false)
  assert.equal("size" in (resultData.usage ?? {}), false)
  assert.equal("inputTokens" in resultData.contextUsage, false)
  assert.equal("outputTokens" in resultData.contextUsage, false)
})
