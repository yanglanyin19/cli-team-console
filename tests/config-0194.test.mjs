/**
 * 0.19.4 config & MCP protocol tests: chatSendKey default/validation,
 * wsl bridge config persistence/rejection and team_wsl_discover schema/result.
 */
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build, stop } from "esbuild"
import { extractUiNonce } from "./helpers/session.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
let tmpRoot
let prevPluginRoot
let configMod
let storeMod
let toolsMod
let featuresMod

function makePaths(data) {
  return {
    root, data,
    config: path.join(data, "config.json"), runs: path.join(data, "runs.json"), health: path.join(data, "health.json"),
    modelsCache: path.join(data, "models-cache.json"), tasks: path.join(data, "tasks"), logs: path.join(data, "logs"),
    worktrees: path.join(data, "worktrees"), bundles: path.join(data, "bundles"), assets: path.join(data, "assets"),
    avatars: path.join(data, "avatars"), auditDir: path.join(data, "audit"), approvalAudit: path.join(data, "audit", "approvals.jsonl"),
    writerLock: path.join(data, "writer.lock.json"), tmp: path.join(data, "tmp"),
  }
}

before(async () => {
  prevPluginRoot = process.env.CLI_TEAM_PLUGIN_ROOT
  process.env.CLI_TEAM_PLUGIN_ROOT = root
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), "config-0194-"))
  const bundle = async (entry) => {
    const outfile = path.join(tmpRoot, entry.replace(/[^a-z0-9]/gi, "_") + ".mjs")
    await build({ entryPoints: [path.join(root, entry)], bundle: true, platform: "node", format: "esm", outfile, logLevel: "error" })
    return await import(pathToFileURL(outfile).href)
  }
  configMod = await bundle("src/server/config.ts")
  storeMod = await bundle("src/server/store.ts")
  toolsMod = await bundle("src/server/tools.ts")
  featuresMod = await bundle("src/server/features.ts")
})

after(async () => {
  if (prevPluginRoot === undefined) delete process.env.CLI_TEAM_PLUGIN_ROOT
  else process.env.CLI_TEAM_PLUGIN_ROOT = prevPluginRoot
  delete process.env.CLI_TEAM_WSL_CLI_BRIDGE
  delete process.env.CLI_TEAM_WSL_DISTRO
  await stop()
  await rm(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
})

test("defaultConfig sets chatSendKey=enter and wsl={enabled:false,distro:'',defaultCwd:''}", () => {
  const cfg = configMod.defaultConfig()
  assert.equal(cfg.chatSendKey, "enter")
  assert.deepEqual(cfg.wsl, { enabled: false, distro: "", defaultCwd: "" })
})

test("applyConfigPatch validates chatSendKey and wsl fields", () => {
  const base = configMod.defaultConfig()
  const updated = configMod.applyConfigPatch(base, {
    chatSendKey: "mod-enter",
    wsl: { enabled: true, distro: "Ubuntu-24.04", defaultCwd: "/home/dev/work" },
  })
  assert.equal(updated.chatSendKey, "mod-enter")
  assert.deepEqual(updated.wsl, { enabled: true, distro: "Ubuntu-24.04", defaultCwd: "/home/dev/work" })

  assert.throws(() => configMod.applyConfigPatch(base, { chatSendKey: "tab" }), /chatSendKey/)
  assert.throws(() => configMod.applyConfigPatch(base, { wsl: { distro: "bad; rm -rf /" } }), /wsl\.distro/)
  assert.throws(() => configMod.applyConfigPatch(base, { wsl: { defaultCwd: "D:\\work" } }), /wsl\.defaultCwd/)
  assert.throws(() => configMod.applyConfigPatch(base, { wsl: { defaultCwd: "/mnt/d/work" } }), /wsl\.defaultCwd/)
  assert.throws(() => configMod.applyConfigPatch(base, { wsl: { defaultCwd: "/home/../etc" } }), /wsl\.defaultCwd/)
})

test("Store + team_config_set persists chatSendKey and discovers WSL", async () => {
  delete process.env.CLI_TEAM_WSL_CLI_BRIDGE
  delete process.env.CLI_TEAM_WSL_DISTRO
  const dataDir = path.join(tmpRoot, "store-case")
  const store = new storeMod.Store(makePaths(dataDir))
  await store.init()

  const defs = toolsMod.toolDefinitions()
  assert.ok(defs.some((d) => d.name === "team_wsl_discover"))

  const deps = {
    store,
    tasks: { pump() {} },
    health: { async probeMany() { return {} } },
  }
  const uiRes = await toolsMod.resourcesReadResult(toolsMod.UI_RESOURCE_URI, store.paths, store)
  const sessionNonce = extractUiNonce(uiRes)
  assert.ok(sessionNonce, "UI resource must expose a runtime sessionNonce")
  const context = { cwd: root, additionalDirectories: [], sessionNonce }
  const res = await toolsMod.callTool(
    "team_config_set",
    { patch: { chatSendKey: "mod-enter", wsl: { enabled: true, distro: "Ubuntu-24.04" } } },
    context,
    deps,
  )
  assert.equal(res.isError, undefined)
  assert.equal(res.structuredContent.config.chatSendKey, "mod-enter")
  assert.deepEqual(res.structuredContent.config.wsl, { enabled: true, distro: "Ubuntu-24.04", defaultCwd: "" })

  if (process.platform === "win32") {
    const blocked = await toolsMod.callTool(
      "team_delegate",
      { tasks: [{ providerId: "claude", title: "isolation check", prompt: "test", cwd: "/root/project" }] },
      context,
      deps,
    )
    assert.equal(blocked.isError, true)
    assert.match(blocked.content[0].text, /彻底隔离/)
  }

  // Same-bundle check on featuresMod runtime state
  featuresMod.setWslRuntimeConfig(res.structuredContent.config.wsl)
  assert.equal(featuresMod.featureEnabled("wslCliBridge"), true)
  assert.equal(featuresMod.getWslDistroConfig(), "Ubuntu-24.04")

  const discoverRes = await toolsMod.callTool("team_wsl_discover", { distro: "Ubuntu-24.04" }, context, deps)
  assert.equal(discoverRes.isError, undefined)
  assert.equal(typeof discoverRes.structuredContent.available, "boolean")
  assert.ok(Array.isArray(discoverRes.structuredContent.distros))
  assert.ok(Array.isArray(discoverRes.structuredContent.commands))
})
