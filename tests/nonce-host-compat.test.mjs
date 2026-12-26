import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build, stop } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
let tmpDir
let storeMod
let toolsMod
let healthMod
let tasksMod
let bridgeMod

async function bundle(entry, name) {
  const out = path.join(tmpDir, `${name}.mjs`)
  const res = await build({
    entryPoints: [path.join(root, entry)],
    outfile: out,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    write: false,
  })
  await writeFile(out, res.outputFiles[0].contents)
  return import(pathToFileURL(out).href)
}

function makePaths(dataDir) {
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

before(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), "cli-team-nonce-compat-"))
  storeMod = await bundle("src/server/store.ts", "store")
  toolsMod = await bundle("src/server/tools.ts", "tools")
  healthMod = await bundle("src/server/health.ts", "health")
  tasksMod = await bundle("src/server/tasks.ts", "tasks")
  bridgeMod = await bundle("src/ui/bridge.ts", "bridge")
})

after(async () => {
  await stop()
  await rm(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }).catch(() => undefined)
})

test("UI HTML injects inline __CLI_TEAM_NONCE__ alongside meta tag and tools declare _appNonce on all appOnlyWrite schemas", async (t) => {
  const prevRoot = process.env.CLI_TEAM_PLUGIN_ROOT
  process.env.CLI_TEAM_PLUGIN_ROOT = root
  t.after(() => {
    if (prevRoot === undefined) delete process.env.CLI_TEAM_PLUGIN_ROOT
    else process.env.CLI_TEAM_PLUGIN_ROOT = prevRoot
  })
  const store = new storeMod.Store(makePaths(path.join(tmpDir, "ui-data")))
  await store.init()
  t.after(() => store.releaseWriterLock())

  const uiRes = await toolsMod.resourcesReadResult(toolsMod.UI_RESOURCE_URI, store.paths, store)
  const html = uiRes?.contents?.[0]?.text ?? ""
  const metaNonce = /<meta\s+name="cli-team-nonce"\s+content="([a-f0-9]+)"/i.exec(html)?.[1]
  const inlineNonce = /globalThis\.__CLI_TEAM_NONCE__\s*=\s*"([a-f0-9]+)"/i.exec(html)?.[1]
  assert.ok(metaNonce, "meta cli-team-nonce must remain for standalone")
  assert.equal(inlineNonce, metaNonce, "inline __CLI_TEAM_NONCE__ must match meta nonce")

  const defs = toolsMod.toolDefinitions()
  const appOnlyWriters = defs.filter((def) => def._meta?.appOnlyWrite === true)
  assert.equal(appOnlyWriters.length, 17)
  for (const def of appOnlyWriters) {
    assert.equal(def.inputSchema?.properties?._appNonce?.type, "string", `${def.name} missing _appNonce schema`)
  }
  const readOnlyDef = defs.find((def) => def.name === "team_snapshot")
  assert.equal(readOnlyDef.inputSchema?.properties?._appNonce, undefined, "read tool must not expose _appNonce")
})

test("callTool accepts _appNonce when host strips _meta, rejects missing/forged/conflicting nonce, and avoids duplicate prefix", async (t) => {
  const prevRoot = process.env.CLI_TEAM_PLUGIN_ROOT
  process.env.CLI_TEAM_PLUGIN_ROOT = root
  t.after(() => {
    if (prevRoot === undefined) delete process.env.CLI_TEAM_PLUGIN_ROOT
    else process.env.CLI_TEAM_PLUGIN_ROOT = prevRoot
  })
  const store = new storeMod.Store(makePaths(path.join(tmpDir, "auth-data")))
  await store.init()
  t.after(() => store.releaseWriterLock())
  const health = new healthMod.HealthService(store)
  const tasks = new tasksMod.TaskManager(store, health)
  const deps = { store, tasks, health }

  const uiRes = await toolsMod.resourcesReadResult(toolsMod.UI_RESOURCE_URI, store.paths, store)
  const html = uiRes?.contents?.[0]?.text ?? ""
  const nonce = /<meta\s+name="cli-team-nonce"\s+content="([a-f0-9]+)"/i.exec(html)?.[1]
  assert.ok(nonce)

  const missing = await toolsMod.callTool("team_config_set", { patch: { maxParallel: 3 } }, { additionalDirectories: [] }, deps)
  assert.equal(missing.isError, true)
  assert.match(missing.content[0].text, /^team_config_set 需要有效的运行期 sessionNonce/)
  assert.doesNotMatch(missing.content[0].text, /team_config_set:\s*team_config_set/)

  const forgedArg = await toolsMod.callTool("team_config_set", { patch: { maxParallel: 3 }, _appNonce: "deadbeef" }, { additionalDirectories: [] }, deps)
  assert.equal(forgedArg.isError, true)
  assert.match(forgedArg.content[0].text, /校验失败/)

  const conflict = await toolsMod.callTool(
    "team_config_set",
    { patch: { maxParallel: 3 }, _appNonce: "deadbeef" },
    { additionalDirectories: [], sessionNonce: nonce },
    deps,
  )
  assert.equal(conflict.isError, true)
  assert.match(conflict.content[0].text, /校验失败/)

  const validFallback = await toolsMod.callTool(
    "team_config_set",
    { patch: { maxParallel: 3 }, _appNonce: nonce },
    { additionalDirectories: [] },
    deps,
  )
  assert.equal(validFallback.isError, undefined, JSON.stringify(validFallback))
  assert.equal(store.config.maxParallel, 3)

  const nonAppWrite = await toolsMod.callTool(
    "team_cancel",
    { taskId: "t_nonexist", _appNonce: nonce },
    { additionalDirectories: [] },
    deps,
  )
  assert.equal(nonAppWrite.isError, true)
  assert.match(nonAppWrite.content[0].text, /不支持的字段: _appNonce/)
})

test("HostBridge reads __CLI_TEAM_NONCE__ without meta tag and falls back to _appNonce only when host strips _meta", async (t) => {
  const prevGlobalNonce = globalThis.__CLI_TEAM_NONCE__
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  t.after(() => {
    globalThis.__CLI_TEAM_NONCE__ = prevGlobalNonce
    globalThis.window = prevWindow
    globalThis.document = prevDocument
  })

  const nonce = "a1".repeat(32)
  globalThis.__CLI_TEAM_NONCE__ = nonce
  globalThis.document = { querySelector: () => null }
  const sent = []
  globalThis.window = {
    parent: {},
    location: { protocol: "about:", hash: "" },
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout,
    clearTimeout,
  }
  const bridge = new bridgeMod.HostBridge({})
  bridge.request = async (method, params) => {
    sent.push({ method, params })
    // Simulate a host that strips _meta.sessionNonce and only forwards name/arguments.
    const forwardedMeta = undefined
    if (params.name === "team_config_set") {
      if (!forwardedMeta?.sessionNonce && params.arguments?._appNonce !== nonce) {
        return { isError: true, content: [{ type: "text", text: "team_config_set 需要有效的运行期 sessionNonce（仅允许通过控制台 UI 触发）" }] }
      }
      return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } }
    }
    return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } }
  }

  const first = await bridge.callTool("team_config_set", { patch: { maxParallel: 2 } }, "write")
  assert.equal(first.structuredContent.ok, true)
  assert.equal(sent.length, 2)
  assert.equal(sent[0].params._meta?.sessionNonce, nonce)
  assert.equal(sent[0].params.arguments._appNonce, undefined)
  assert.equal(sent[1].params.arguments._appNonce, nonce)

  // Second call for same tool goes directly via _appNonce without extra failed round-trip.
  await bridge.callTool("team_config_set", { patch: { maxParallel: 4 } }, "write")
  assert.equal(sent.length, 3)
  assert.equal(sent[2].params.arguments._appNonce, nonce)

  // Non-appOnlyWrite tool must NOT receive _appNonce even after another tool fell back.
  await bridge.callTool("team_cancel", { taskId: "task_1" }, "write")
  assert.equal(sent.length, 4)
  assert.equal(sent[3].params.arguments._appNonce, undefined)
})

test("configFailureLabel converts completion labels without contradictory 已保存失败", () => {
  assert.equal(bridgeMod.configFailureLabel("Qoder CLI 模型设置已保存"), "Qoder CLI 模型设置保存失败")
  assert.equal(bridgeMod.configFailureLabel("主题已保存"), "主题保存失败")
  assert.equal(bridgeMod.configFailureLabel("OpenCode --standalone 已开启"), "OpenCode --standalone 开启失败")
  assert.equal(bridgeMod.configFailureLabel("WSL 桥接已关闭"), "WSL 桥接关闭失败")
  assert.equal(bridgeMod.configFailureLabel("看门狗已切换为自动终止"), "看门狗切换为自动终止失败")
  assert.equal(bridgeMod.configFailureLabel("Qoder CLI 猫咪已恢复内置"), "Qoder CLI 猫咪恢复内置失败")
  assert.equal(bridgeMod.configFailureLabel("已添加自定义 CLI foo"), "添加自定义 CLI foo失败")
  assert.equal(bridgeMod.configFailureLabel("已自动保存"), "自动保存失败")
  assert.equal(bridgeMod.configFailureLabel("配置写入"), "配置写入失败")
})
