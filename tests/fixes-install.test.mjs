import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { lstat, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { installSessionNonce } from "./helpers/session.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const CORE_PROVIDER_IDS = ["claude", "codex", "codebuddy", "qwen", "doubao", "kimi", "stepcode", "opencode", "antigravity"]

function disabledCore(exclude = []) {
  return Object.fromEntries(CORE_PROVIDER_IDS.filter((id) => !exclude.includes(id)).map((id) => [id, { enabled: false }]))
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
  function rawRequest(method, params = {}, timeout = 30000) {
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
    clientInfo: { name: "fixes-install", version: "1.0.0" },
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

async function waitForInstallJob(client, providerId, timeout = 30000, requireHealth = false) {
  const started = Date.now()
  let job
  while (Date.now() - started < timeout) {
    const snapshot = await client.request("tools/call", { name: "team_snapshot", arguments: {} })
    job = snapshot.structuredContent.installJobs?.find((item) => item.providerId === providerId)
    if (job && job.status !== "running" && (!requireHealth || job.health)) return job
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`install job did not finish: ${JSON.stringify(job)}`)
}

// ---- MAJOR-1 / #9: 存量配置命令刷新与 custom 保护 ----

test("refreshes built-in commands/links from the catalog while preserving preferences and custom providers", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-catalog-refresh-"))
  await writeFile(path.join(temp, "config.json"), JSON.stringify({
    version: 1,
    providers: {
      opencode: {
        enabled: true,
        model: "my-model",
        executable: "old-opencode",
        installUrl: "https://old.example/opencode",
        homepageUrl: "",
        commands: {
          version: ["--version"],
          auth: [],
          install: ["npm", "install", "-g", "opencode-ai@latest"],
          update: ["npm", "install", "-g", "opencode-ai@latest"],
          checkUpdate: ["npm", "view", "opencode-ai", "version"],
          quota: [],
        },
      },
      stepcode: {
        enabled: false,
        commands: { version: ["--version"], auth: [], install: [], update: [], checkUpdate: [], quota: [] },
      },
      cursor: {
        name: "My Cursor",
        executable: "my-cursor",
        model: "cursor-model",
        color: "#111111",
        enabled: true,
        custom: {
          id: "cursor",
          name: "My Cursor",
          executable: "my-cursor",
          args: ["--foo"],
          promptMode: "arg",
          outputFormat: "text",
          color: "#111111",
        },
      },
      doubao: { enabled: true },
      trae: { enabled: true },
      antigravity: { enabled: true },
    },
  }))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)
  const snapshot = await client.request("tools/call", { name: "team_snapshot", arguments: {} })
  const providers = snapshot.structuredContent.config.providers

  assert.deepEqual(providers.opencode.commands.install, ["npm", "install", "-g", "@opencode/cli@latest"])
  assert.deepEqual(providers.opencode.commands.checkUpdate, ["npm", "view", "@opencode/cli", "version"])
  assert.equal(providers.opencode.executable, "opencode")
  assert.equal(providers.opencode.installUrl, "https://opencode.ai/docs/")
  assert.equal(providers.opencode.homepageUrl, "https://opencode.ai/")
  assert.equal(providers.opencode.model, "my-model", "user model preference must be preserved")
  assert.equal(providers.opencode.enabled, true)

  assert.equal(providers.stepcode.commands.install[0], "powershell")
  assert.deepEqual(providers.stepcode.commands.update, ["step", "update"])
  assert.equal(providers.stepcode.enabled, false, "user enabled preference must be preserved")

  assert.ok(providers.cursor, "custom provider using a removed builtin id must survive")
  assert.equal(providers.cursor.custom?.executable, "my-cursor")
  assert.equal(providers.cursor.model, "cursor-model")

  assert.ok(providers.doubao, "restored built-in doubao must be written back")
  assert.deepEqual(providers.doubao.commands.install.slice(0, 6), ["npm", "install", "-g", "@bytedance/doubao-cli@latest", "--registry=https://registry.npmjs.org/"])
  assert.equal(providers.trae, undefined, "trae must be dropped from config")
  assert.ok(providers.antigravity, "restored antigravity must be written back")
  assert.equal(providers.antigravity.enabled, true)
  assert.equal(providers.antigravity.commands.update[0], "agy")
})

// ---- D2: 安装后即时健康（竞态 + PATH 刷新） ----

test("post-install probe bypasses a stale in-flight probe and reports the new version", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-install-race-"))
  const versionFile = path.join(temp, "version.txt")
  await writeFile(versionFile, "1.0.0")
  const readScript = "const fs=require('fs');const v=fs.readFileSync(process.argv[1],'utf8');setTimeout(()=>console.log(v),700)"
  const writeScript = "require('fs').writeFileSync(process.argv[1],'2.0.0')"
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
        providers: {
          ...disabledCore(),
          racecli: {
            name: "Race CLI",
            executable: process.execPath,
            enabled: true,
            model: "",
            color: "#123456",
            commands: {
              version: [process.execPath, "-e", readScript, versionFile],
              auth: [],
              install: [process.execPath, "-e", writeScript, versionFile],
              update: [process.execPath, "-e", writeScript, versionFile],
              checkUpdate: [],
            },
          },
        },
      },
    },
  })
  // Start a slow probe that captured 1.0.0, then install without waiting.
  const probePromise = client.request("tools/call", {
    name: "team_provider_probe",
    arguments: { providerId: "racecli", checkUpdate: false },
  })
  await new Promise((resolve) => setTimeout(resolve, 120))
  const started = await client.request("tools/call", {
    name: "team_provider_install",
    arguments: { providerId: "racecli" },
  })
  assert.equal(started.isError, undefined, JSON.stringify(started))
  const job = await waitForInstallJob(client, "racecli", 30000, true)
  await probePromise
  assert.equal(job.status, "succeeded", JSON.stringify(job))
  assert.equal(job.health?.installed, true)
  assert.equal(job.health?.version, "2.0.0", "post-install health must not reuse the stale probe")
})

test("refreshes PATH after install so a newly installed launcher is detected immediately", { skip: process.platform !== "win32" }, async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-path-refresh-"))
  const binDir = path.join(temp, "bin")
  await mkdir(binDir, { recursive: true })
  const shimPath = path.join(binDir, "latecli.cmd")
  const scriptPath = path.join(binDir, "latecli.js")
  const shimText = [
    "@ECHO off",
    "SETLOCAL",
    "SET \"dp0=%~dp0\"",
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ") ELSE (",
    '  SET "_prog=node"',
    "  SET PATHEXT=%PATHEXT:;.JS;=;%",
    ")",
    'endLocal & "%_prog%"  "%dp0%\\latecli.js" %*',
  ].join("\r\n")
  const installerScript = [
    "import fs from 'node:fs'",
    `fs.writeFileSync(${JSON.stringify(shimPath)}, ${JSON.stringify(shimText)})`,
    `fs.writeFileSync(${JSON.stringify(scriptPath)}, 'console.log("9.9.9")')`,
  ].join("\n")
  // Config normalization caps each command token at 300 chars, so run a script
  // file instead of an inline -e payload.
  const installerPath = path.join(temp, "installer.mjs")
  await writeFile(installerPath, installerScript)
  const client = createClient(temp, { CLI_TEAM_EXTRA_PATH: binDir })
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
          latecli: {
            name: "Late CLI",
            executable: "latecli",
            enabled: true,
            model: "",
            color: "#123456",
            commands: {
              version: ["--version"],
              auth: [],
              install: [process.execPath, installerPath],
              update: [process.execPath, installerPath],
              checkUpdate: [],
            },
          },
        },
      },
    },
  })
  const before = await client.request("tools/call", {
    name: "team_provider_probe",
    arguments: { providerId: "latecli", checkUpdate: false },
  })
  assert.equal(before.structuredContent.health.installed, false)
  await client.request("tools/call", { name: "team_provider_install", arguments: { providerId: "latecli" } })
  const job = await waitForInstallJob(client, "latecli", 30000, true)
  assert.equal(job.status, "succeeded", JSON.stringify(job))
  assert.equal(job.health?.installed, true, "newly installed launcher should be found after PATH refresh")
  assert.equal(job.health?.version, "9.9.9")
})

// ---- D3: winget App Execution Alias ----

test("detects winget through its App Execution Alias", async (t) => {
  if (process.platform !== "win32") return t.skip("Windows only")
  const aliasPath = path.join(process.env.LOCALAPPDATA ?? "", "Microsoft", "WindowsApps", "winget.exe")
  let present = false
  try { await stat(aliasPath); present = true } catch { try { await lstat(aliasPath); present = true } catch { present = false } }
  if (!present) return t.skip("winget App Execution Alias not present")
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-winget-"))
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
        providers: {
          ...disabledCore(),
          wingetprobe: {
            name: "Winget Probe",
            executable: "winget",
            enabled: true,
            model: "",
            color: "#123456",
            commands: { version: ["--version"], auth: [], install: [], update: [], checkUpdate: [] },
          },
        },
      },
    },
  })
  const probe = await client.request("tools/call", {
    name: "team_provider_probe",
    arguments: { providerId: "wingetprobe", checkUpdate: false },
  })
  assert.equal(probe.isError, undefined, JSON.stringify(probe))
  const health = probe.structuredContent.health
  assert.equal(health.installed, true, JSON.stringify(health))
  assert.match(health.version ?? "", /\d+\.\d+/)
})

// ---- D4: PowerShell UTF-8 输出 ----

test("keeps PowerShell output readable as UTF-8", { skip: process.platform !== "win32" }, async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-utf8-"))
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
        providers: {
          ...disabledCore(),
          pscli: {
            name: "PS CLI",
            executable: process.execPath,
            enabled: true,
            model: "",
            color: "#123456",
            commands: {
              version: ["--version"],
              auth: [],
              install: ["powershell", "-NoProfile", "-NonInteractive", "-Command", "Write-Output '中文日志 OK'; exit 0"],
              update: ["powershell", "-NoProfile", "-NonInteractive", "-Command", "Write-Output '中文日志 OK'; exit 0"],
              checkUpdate: [],
            },
          },
        },
      },
    },
  })
  await client.request("tools/call", { name: "team_provider_install", arguments: { providerId: "pscli" } })
  const job = await waitForInstallJob(client, "pscli")
  assert.equal(job.status, "succeeded", JSON.stringify(job))
  const log = job.lines.map((line) => line.text).join("\n")
  assert.match(log, /中文日志 OK/, log)
})

// ---- #11: checkUpdate 渠道标注与不误报 ----

test("labels update-check source and does not report a false update for a newer local install", { skip: process.platform !== "win32" }, async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-update-source-"))
  const shimDir = path.join(temp, "bin")
  await mkdir(shimDir, { recursive: true })
  const latestFile = path.join(temp, "latest.txt")
  await writeFile(latestFile, "1.0.0")
  const shimText = [
    "@ECHO off",
    "SETLOCAL",
    "SET \"dp0=%~dp0\"",
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ") ELSE (",
    '  SET "_prog=node"',
    "  SET PATHEXT=%PATHEXT:;.JS;=;%",
    ")",
    'endLocal & "%_prog%"  "%dp0%\\npm-cli.cjs" %*',
  ].join("\r\n")
  await writeFile(path.join(shimDir, "npm.cmd"), shimText)
  // `npm view <pkg> version` ignores its arguments and prints the latest file.
  await writeFile(path.join(shimDir, "npm-cli.cjs"), [
    "const fs = require('fs')",
    "const args = process.argv.slice(2)",
    `if (args[0] === 'view') { process.stdout.write(fs.readFileSync(${JSON.stringify(latestFile)}, 'utf8').trim() + '\\n'); process.exit(0) }`,
    "process.exit(1)",
  ].join("\n"))
  const client = createClient(temp, { PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ""}` })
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
          chancli: {
            name: "Channel CLI",
            executable: process.execPath,
            enabled: true,
            model: "",
            color: "#123456",
            commands: {
              version: [process.execPath, "-e", "console.log('2.0.0')"],
              auth: [],
              install: ["winget", "install", "--id", "Example.Cli", "--exact"],
              update: ["winget", "upgrade", "--id", "Example.Cli", "--exact"],
              checkUpdate: ["npm", "view", "@fake/pkg", "version"],
            },
          },
        },
      },
    },
  })
  const current = await client.request("tools/call", {
    name: "team_provider_probe",
    arguments: { providerId: "chancli", checkUpdate: true },
  })
  const currentHealth = current.structuredContent.health
  assert.equal(currentHealth.installed, true, JSON.stringify(currentHealth))
  assert.equal(currentHealth.update.status, "current", JSON.stringify(currentHealth.update))
  assert.equal(currentHealth.update.source, "npm registry")
  assert.equal(currentHealth.update.channelMismatch, true)

  await writeFile(latestFile, "3.0.0")
  const available = await client.request("tools/call", {
    name: "team_provider_probe",
    arguments: { providerId: "chancli", checkUpdate: true },
  })
  const availableHealth = available.structuredContent.health
  assert.equal(availableHealth.update.status, "available", JSON.stringify(availableHealth.update))
  assert.equal(availableHealth.update.latest, "3.0.0")
})