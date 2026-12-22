import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { installSessionNonce } from "./helpers/session.mjs"
import { gzipSync } from "node:zlib"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

const CORE_PROVIDER_IDS = ["claude", "codex", "codebuddy", "qwen", "doubao", "kimi", "stepcode", "opencode", "antigravity", "qoder"]
const OPTIONAL_PROVIDER_IDS = ["minimax", "mimo", "aider", "copilot", "goose", "droid", "cline"]
const REMOVED_PROVIDER_IDS = ["gemini", "iflow", "crush", "amp", "cursor", "continue", "trae"]

function disabledCore(exclude = []) {
  return Object.fromEntries(CORE_PROVIDER_IDS.filter(id => !exclude.includes(id)).map(id => [id, { enabled: false }]))
}

async function waitForInstallJob(client, providerId, timeout = 20000) {
  const started = Date.now()
  let job
  while (Date.now() - started < timeout) {
    const snapshot = await client.request("tools/call", { name: "team_snapshot", arguments: {} })
    job = snapshot.structuredContent.installJobs?.find(item => item.providerId === providerId)
    if (job && job.status !== "running") return job
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`install job did not finish: ${JSON.stringify(job)}`)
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
  if (process.platform !== "win32") {
    const shimPath = path.join(binDir, name)
    await writeFile(shimPath, `#!/usr/bin/env node\n${scriptBody}\n`, "utf8")
    await chmod(shimPath, 0o755)
    return
  }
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
  child.stderr.on("data", chunk => { stderr += chunk.toString() })
  child.stdout.on("data", chunk => {
    buffer += chunk.toString()
    let index
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      const message = JSON.parse(line)
      if (message.id === undefined || !pending.has(message.id)) continue
      const entry = pending.get(message.id)
      pending.delete(message.id)
      clearTimeout(entry.timer)
      if (message.error) entry.reject(new Error(message.error.message))
      else entry.resolve(message.result)
    }
  })
  function rawRequest(method, params = {}, timeout = 15000) {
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

test("delegates a task to a custom CLI and records a normalized session", async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-integration-"))
  const client = createClient(temp)
  t.after(async () => {
    client.child.stdin.end()
    client.child.kill()
    await rm(temp, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
  })

  await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "integration", version: "1.0.0" },
  })
  client.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)

  const disabled = disabledCore()
  const configured = await client.request("tools/call", {
    name: "team_config_set",
    arguments: {
      patch: {
        providers: {
          ...disabled,
          fake: {
            name: "Fake CLI",
            executable: process.execPath,
            enabled: true,
            model: "",
            color: "#123456",
            custom: {
              name: "Fake CLI",
              executable: process.execPath,
              args: [path.join(root, "tests/fixtures/fake-cli.mjs")],
              promptMode: "arg",
              outputFormat: "ndjson",
              color: "#123456",
            },
          },
        },
      },
    },
  })
  assert.equal(configured.isError, undefined, JSON.stringify(configured))

  const delegated = await client.request("tools/call", {
    name: "team_delegate",
    arguments: {
      title: "Fixture run",
      tasks: [{ providerId: "fake", title: "Fixture task", prompt: "hello fixture", mode: "read", skillIds: ["implement-feature"] }],
    },
    _meta: { "com.qoder/request-context-v1": { cwd: root, additionalDirectories: [] } },
  })
  assert.equal(delegated.isError, undefined, JSON.stringify(delegated))
  const taskId = delegated.structuredContent.tasks[0].id

  const waited = await client.request("tools/call", {
    name: "team_wait",
    arguments: { taskIds: [taskId], timeoutMs: 10000, waitFor: "all" },
  }, 15000)
  assert.equal(waited.isError, undefined, JSON.stringify(waited))
  assert.equal(waited.structuredContent.timedOut, false)
  assert.equal(waited.structuredContent.tasks[0].status, "succeeded")
  assert.match(waited.structuredContent.tasks[0].result, /Fixture task completed/)

  const detail = await client.request("tools/call", { name: "team_task_detail", arguments: { taskId } })
  assert.equal(detail.isError, undefined, JSON.stringify(detail))
  assert.equal(detail.structuredContent.task.providerSessionId, "fake-session-1")
  assert.deepEqual(detail.structuredContent.task.injectedSkills, ["implement-feature"])
  assert.ok(detail.structuredContent.task.events.some(event => event.type === "result"))
  assert.ok(detail.structuredContent.task.events.some(event => event.text.includes("技能注入")))

  const probe = await client.request("tools/call", {
    name: "team_provider_probe",
    arguments: { providerId: "fake", checkUpdate: false },
  })
  assert.equal(probe.isError, undefined, JSON.stringify(probe))
  assert.equal(probe.structuredContent.health.quota.kind, "local_usage")
  assert.equal(probe.structuredContent.health.quota.local.total, 1)
  assert.equal(probe.structuredContent.health.quota.local.succeeded, 1)
})

test("detects a CLI approval prompt and writes the user decision back to stdin", async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-approval-"))
  const client = createClient(temp)
  t.after(async () => {
    client.child.stdin.end()
    client.child.kill()
    await rm(temp, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
  })
  await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "integration", version: "1.0.0" },
  })
  client.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)
  const disabled = disabledCore()
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: {
      patch: {
        providers: {
          ...disabled,
          approvalprobe: {
            name: "Approval Probe",
            executable: process.execPath,
            enabled: true,
            model: "",
            color: "#123456",
            custom: {
              name: "Approval Probe",
              executable: process.execPath,
              args: [path.join(root, "tests/fixtures/approval-cli.mjs")],
              promptMode: "arg",
              outputFormat: "ndjson",
              keepStdinOpen: true,
              color: "#123456",
            },
          },
        },
      },
    },
  })
  const delegated = await client.request("tools/call", {
    name: "team_delegate",
    arguments: {
      title: "Approval run",
      tasks: [{ providerId: "approvalprobe", title: "Approval task", prompt: "request approval", mode: "read", cwd: temp }],
    },
    _meta: { "com.qoder/request-context-v1": { cwd: temp, additionalDirectories: [] } },
  })
  assert.equal(delegated.isError, undefined, JSON.stringify(delegated))
  const taskId = delegated.structuredContent.tasks[0].id

  let pending
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const snapshot = await client.request("tools/call", { name: "team_snapshot", arguments: {} })
    pending = snapshot.structuredContent.tasks.find(task => task.id === taskId)
    if (pending?.status === "waiting_approval") break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.equal(pending?.status, "waiting_approval", JSON.stringify(pending))
  assert.equal(pending.approval?.status, "pending")
  assert.match(pending.approval?.question ?? "", /Allow Bash/)
  assert.equal(pending.approval?.command, "npm test")

  const uiRes = await client.request("resources/read", { uri: "ui://cli-team-console/dashboard.html" })
  const nonce = /<meta\s+name="cli-team-nonce"\s+content="([^"]+)"/i.exec(uiRes?.contents?.[0]?.text ?? "")?.[1]
  assert.ok(nonce)

  const approved = await client.request("tools/call", {
    name: "team_approve",
    arguments: { taskId, decision: "allow", command: "npm test -- --runInBand" },
    _meta: { sessionNonce: nonce },
  })
  assert.equal(approved.isError, undefined, JSON.stringify(approved))
  // The CLI may finish immediately after stdin is written, so the returned
  // snapshot can already be succeeded; never downgrade a terminal task.
  assert.ok(
    ["running", "succeeded"].includes(approved.structuredContent.task.status),
    JSON.stringify(approved.structuredContent.task),
  )
  assert.equal(approved.structuredContent.task.approval.status, "approved")
  assert.equal(approved.structuredContent.task.approval.decision, "allow")

  const waited = await client.request("tools/call", {
    name: "team_wait",
    arguments: { taskIds: [taskId], timeoutMs: 10000, waitFor: "all" },
  }, 15000)
  assert.equal(waited.isError, undefined, JSON.stringify(waited))
  assert.equal(waited.structuredContent.tasks[0].status, "succeeded")
  assert.equal(waited.structuredContent.tasks[0].approval.status, "approved")
  assert.equal(waited.structuredContent.tasks[0].approval.decision, "allow")
  assert.match(waited.structuredContent.tasks[0].result, /APPROVAL:npm test -- --runInBand/)
})

test("syncs config and tasks across separate plugin server processes", async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-cross-process-"))
  const script = path.join(temp, "cross-echo.mjs")
  await writeFile(script, [
    'const args = process.argv.slice(2)',
    'process.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: "CROSS:" + args.join(" ") }) + "\\n")',
  ].join("\n"))
  const agentClient = createClient(temp)
  const uiClient = createClient(temp)
  t.after(async () => {
    uiClient.child.stdin.end()
    agentClient.child.stdin.end()
    uiClient.child.kill()
    agentClient.child.kill()
    await rm(temp, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
  })
  await agentClient.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "integration", version: "1.0.0" },
  })
  agentClient.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)
  const disabled = disabledCore()
  await agentClient.request("tools/call", {
    name: "team_config_set",
    arguments: {
      patch: {
        providers: {
          ...disabled,
          cross: {
            name: "Cross CLI",
            executable: process.execPath,
            enabled: true,
            model: "model-from-ui",
            reasoningEffort: "high",
            contextWindow: "1m",
            color: "#123456",
            custom: {
              name: "Cross CLI",
              executable: process.execPath,
              args: [script],
              promptMode: "arg",
              outputFormat: "ndjson",
              modelFlag: "--model",
              color: "#123456",
            },
          },
        },
      },
    },
  })

  await uiClient.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "integration", version: "1.0.0" },
  })
  uiClient.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)

  const delegated = await agentClient.request("tools/call", {
    name: "team_delegate",
    arguments: {
      title: "Cross process",
      tasks: [{ providerId: "cross", title: "Cross task", prompt: "cross", mode: "read", model: "request-model", cwd: temp }],
    },
    _meta: {
      "com.qoder/request-context-v1": { cwd: temp, additionalDirectories: [] },
      "com.qoder/turnContext": { sessionId: "session-cross" },
    },
  })
  assert.equal(delegated.isError, undefined, JSON.stringify(delegated))
  const taskId = delegated.structuredContent.tasks[0].id
  // An explicit per-task model wins over the saved provider model (0.11.1).
  assert.equal(delegated.structuredContent.tasks[0].model, "request-model")
  assert.equal(delegated.structuredContent.tasks[0].reasoningEffort, "high")
  assert.equal(delegated.structuredContent.tasks[0].contextWindow, "1m")
  assert.equal(delegated.structuredContent.tasks[0].sessionId, "session-cross")

  const waited = await agentClient.request("tools/call", {
    name: "team_wait",
    arguments: { taskIds: [taskId], timeoutMs: 10000, waitFor: "all" },
    _meta: { "com.qoder/turnContext": { sessionId: "session-cross" } },
  }, 15000)
  assert.equal(waited.isError, undefined, JSON.stringify(waited))
  assert.equal(waited.structuredContent.tasks[0].status, "succeeded")
  assert.match(waited.structuredContent.tasks[0].result, /--model request-model/)

  const uiBlocked = await uiClient.request("tools/call", {
    name: "team_delegate",
    arguments: {
      title: "ReadOnly blocked",
      tasks: [{ providerId: "cross", title: "Blocked", prompt: "blocked", mode: "read", cwd: temp }],
    },
    _meta: {
      "com.qoder/request-context-v1": { cwd: temp, additionalDirectories: [] },
      "com.qoder/turnContext": { sessionId: "session-cross" },
    },
  })
  assert.equal(uiBlocked.isError, true)
  assert.match(uiBlocked.content?.[0]?.text ?? "", /只读模式/)

  const snapshot = await uiClient.request("tools/call", {
    name: "team_snapshot",
    arguments: {},
    _meta: { "com.qoder/turnContext": { sessionId: "session-cross" } },
  })
  assert.equal(snapshot.isError, undefined, JSON.stringify(snapshot))
  assert.equal(snapshot.structuredContent.scheduler.readOnlyMode, true)
  assert.equal(snapshot.structuredContent.config.providers.cross.model, "model-from-ui")
  const external = snapshot.structuredContent.tasks.find(task => task.id === taskId)
  assert.ok(external, "UI server should see the task created by the agent server")
  assert.equal(external.status, "succeeded")
  assert.equal(external.sessionId, "session-cross")
})

test("rejects an unsupported built-in model instead of silently falling back", async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-unsupported-model-"))
  const claudeDir = path.join(temp, "claude")
  await mkdir(claudeDir, { recursive: true })
  await writeFile(path.join(claudeDir, "settings.json"), JSON.stringify({ model: "known-model" }))
  const client = createClient(temp, { CLAUDE_CONFIG_DIR: claudeDir })
  t.after(async () => {
    client.child.stdin.end()
    client.child.kill()
    await rm(temp, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
  })
  await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "integration", version: "1.0.0" },
  })
  client.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)
  const disabled = disabledCore(["claude"])
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: {
      patch: {
        providers: {
          ...disabled,
          claude: { enabled: true, model: "definitely-unsupported-model" },
        },
      },
    },
  })
  const discovery = await client.request("tools/call", {
    name: "team_provider_models",
    arguments: { providerId: "claude" },
  })
  assert.ok(discovery.structuredContent.provider.models.some(model => model.id === "known-model"), JSON.stringify(discovery.structuredContent.provider))
  const delegated = await client.request("tools/call", {
    name: "team_delegate",
    arguments: {
      title: "Unsupported model",
      tasks: [{ providerId: "claude", title: "Unsupported", prompt: "test", mode: "read", model: "", cwd: temp }],
    },
    _meta: { "com.qoder/request-context-v1": { cwd: temp, additionalDirectories: [] } },
  })
  assert.equal(delegated.isError, true, JSON.stringify(delegated))
  assert.match(JSON.stringify(delegated), /不会静默改用其他模型/)
})

test("adds and removes optional CLI providers without touching core providers", async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-provider-catalog-"))
  const client = createClient(temp)
  t.after(async () => {
    client.child.stdin.end()
    client.child.kill()
    await rm(temp, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
  })
  await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "integration", version: "1.0.0" },
  })
  client.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)
  const initial = await client.request("tools/call", { name: "team_snapshot", arguments: {} })
  const initialIds = Object.keys(initial.structuredContent.config.providers)
  // 0.11.0: the default config is exactly the core catalog (doubao/antigravity included).
  assert.deepEqual(initialIds.sort(), [...CORE_PROVIDER_IDS].sort())
  for (const removedId of REMOVED_PROVIDER_IDS) {
    assert.equal(initialIds.includes(removedId), false, `${removedId} must not be in the catalog`)
  }

  // Removed built-ins cannot be re-added through the optional catalog.
  for (const removedId of ["iflow", "crush", "amp"]) {
    const addRemoved = await client.request("tools/call", { name: "team_provider_add", arguments: { providerId: removedId } })
    assert.equal(addRemoved.isError, true, `${removedId} must not be addable: ${JSON.stringify(addRemoved)}`)
  }

  const added = await client.request("tools/call", { name: "team_provider_add", arguments: { providerId: "minimax" } })
  assert.equal(added.isError, undefined, JSON.stringify(added))
  assert.equal(added.structuredContent.provider.id, "minimax")
  const snapshot = await client.request("tools/call", { name: "team_snapshot", arguments: {} })
  assert.ok(snapshot.structuredContent.config.providers.minimax)

  const removed = await client.request("tools/call", { name: "team_provider_remove", arguments: { providerId: "minimax" } })
  assert.equal(removed.isError, undefined, JSON.stringify(removed))
  const after = await client.request("tools/call", { name: "team_snapshot", arguments: {} })
  assert.equal(after.structuredContent.config.providers.minimax, undefined)

  const coreRemove = await client.request("tools/call", { name: "team_provider_remove", arguments: { providerId: "claude" } })
  assert.equal(coreRemove.isError, true)
})

test("migrates away removed providers from config and health on startup", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-migration-"))
  await writeFile(path.join(temp, "config.json"), JSON.stringify({
    version: 1,
    providers: {
      gemini: { enabled: true },
      doubao: { enabled: true, name: "豆包 CLI", executable: "doubao" },
      trae: { enabled: true, name: "TRAE CLI", executable: "traecli" },
      claude: { enabled: false },
    },
  }))
  await writeFile(path.join(temp, "health.json"), JSON.stringify({
    gemini: { providerId: "gemini", installed: true, auth: "unknown" },
    doubao: { providerId: "doubao", installed: true, auth: "unknown" },
    claude: { providerId: "claude", installed: false, auth: "unsupported" },
  }))
  const client = createClient(temp)
  t.after(async () => {
    client.child.stdin.end()
    client.child.kill()
    await rm(temp, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
  })
  await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "integration", version: "1.0.0" },
  })
  client.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)
  const snapshot = await client.request("tools/call", { name: "team_snapshot", arguments: {} })
  const providers = snapshot.structuredContent.config.providers
  assert.equal(providers.gemini, undefined, "gemini must be dropped from config")
  // 0.11.0: doubao/antigravity are restored and enabled by default; trae is dropped.
  assert.equal(providers.trae, undefined, "trae must be dropped from config")
  for (const restoredId of ["doubao", "antigravity"]) {
    assert.ok(providers[restoredId], `${restoredId} must be written back`)
    assert.equal(providers[restoredId].enabled, true)
  }
  assert.deepEqual(providers.doubao.commands.install.slice(-1), ["--registry=https://registry.npmjs.org/"])
  assert.equal(providers.claude.enabled, false, "existing provider settings must be preserved")
  const health = snapshot.structuredContent.health
  assert.equal(health.gemini, undefined, "gemini health entry must be pruned")
  assert.ok(health.doubao, "doubao health entry is kept because the provider is restored")
})

test("every built-in CLI exposes one-click install and update commands", async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-install-catalog-"))
  const client = createClient(temp)
  t.after(async () => {
    client.child.stdin.end()
    client.child.kill()
    await rm(temp, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
  })
  await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "integration", version: "1.0.0" },
  })
  client.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)
  for (const providerId of OPTIONAL_PROVIDER_IDS) {
    const added = await client.request("tools/call", { name: "team_provider_add", arguments: { providerId } })
    assert.equal(added.isError, undefined, JSON.stringify(added))
  }
  const snapshot = await client.request("tools/call", { name: "team_snapshot", arguments: {} })
  for (const providerId of [...CORE_PROVIDER_IDS, ...OPTIONAL_PROVIDER_IDS]) {
    const provider = snapshot.structuredContent.config.providers[providerId]
    assert.ok(provider, `missing provider ${providerId}`)
    assert.ok(provider.commands.install?.length > 0, `${providerId} is missing a one-click install command`)
    assert.ok(provider.commands.update?.length > 0, `${providerId} is missing an update command`)
  }
})

test("streams one-click install output through snapshot install jobs", async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-install-stream-"))
  const client = createClient(temp)
  t.after(async () => {
    client.child.stdin.end()
    client.child.kill()
    await rm(temp, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
  })
  await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "integration", version: "1.0.0" },
  })
  client.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)
  const script = [
    "console.log('install step 1')",
    "setTimeout(() => { console.log('install step 2'); process.exit(0) }, 200)",
  ].join("; ")
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: {
      patch: {
        providers: {
          ...disabledCore(),
          installprobe: {
            name: "Install Probe",
            executable: process.execPath,
            enabled: true,
            commands: {
              version: ["--version"],
              auth: [],
              install: ["-e", script],
              update: ["-e", script],
              checkUpdate: [],
            },
          },
        },
      },
    },
  })
  const started = await client.request("tools/call", {
    name: "team_provider_install",
    arguments: { providerId: "installprobe" },
  })
  assert.equal(started.isError, undefined, JSON.stringify(started))
  assert.equal(started.structuredContent.job.status, "running")
  assert.match(started.structuredContent.job.command, /-e/)
  const job = await waitForInstallJob(client, "installprobe")
  assert.equal(job.status, "succeeded", JSON.stringify(job))
  assert.equal(job.exitCode, 0)
  assert.ok(job.lines.some(line => line.text.includes("install step 1")), JSON.stringify(job.lines))
  assert.ok(job.lines.some(line => line.text.includes("install step 2")), JSON.stringify(job.lines))
  assert.ok(job.finishedAt)
})

test("records one-click install failures with a readable error", async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-install-failure-"))
  const client = createClient(temp)
  t.after(async () => {
    client.child.stdin.end()
    client.child.kill()
    await rm(temp, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
  })
  await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "integration", version: "1.0.0" },
  })
  client.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: {
      patch: {
        providers: {
          ...disabledCore(),
          failprobe: {
            name: "Install Failure",
            executable: process.execPath,
            enabled: true,
            commands: {
              version: ["--version"],
              auth: [],
              install: ["-e", "console.error('install boom'); process.exit(1)"],
              update: ["-e", "console.error('update boom'); process.exit(1)"],
              checkUpdate: [],
            },
          },
        },
      },
    },
  })
  const started = await client.request("tools/call", {
    name: "team_provider_install",
    arguments: { providerId: "failprobe" },
  })
  assert.equal(started.isError, undefined, JSON.stringify(started))
  const job = await waitForInstallJob(client, "failprobe")
  assert.equal(job.status, "failed", JSON.stringify(job))
  assert.equal(job.exitCode, 1)
  assert.match(job.error ?? "", /退出码 1/)
  assert.ok(job.lines.some(line => line.text.includes("install boom")), JSON.stringify(job.lines))
  assert.match(job.command, /install boom/)
})

test("falls back to the saved provider model when delegate model is empty", async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-model-fallback-"))
  const script = path.join(temp, "model-echo.mjs")
  await writeFile(script, [
    "const args = process.argv.slice(2)",
    'process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "model-session-1" }) + "\\n")',
    'process.stdout.write(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "ARGS:" + args.join(" ") }] } }) + "\\n")',
    'process.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: "ARGS:" + args.join(" "), session_id: "model-session-1" }) + "\\n")',
  ].join("\n"))
  const client = createClient(temp)
  t.after(async () => {
    client.child.stdin.end()
    client.child.kill()
    await rm(temp, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
  })
  await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "integration", version: "1.0.0" },
  })
  client.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)
  const disabled = disabledCore()
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: {
      patch: {
        providers: {
          ...disabled,
          modelprobe: {
            name: "Model Probe",
            executable: process.execPath,
            enabled: true,
            model: "custom-local:deepseek-flash",
            color: "#123456",
            custom: {
              name: "Model Probe",
              executable: process.execPath,
              args: [script],
              promptMode: "arg",
              outputFormat: "ndjson",
              modelFlag: "--model",
              color: "#123456",
            },
          },
        },
      },
    },
  })
  const delegated = await client.request("tools/call", {
    name: "team_delegate",
    arguments: {
      title: "Model fallback",
      tasks: [{ providerId: "modelprobe", title: "Model fallback", prompt: "echo args", mode: "read", model: "", cwd: temp }],
    },
    _meta: { "com.qoder/request-context-v1": { cwd: temp, additionalDirectories: [] } },
  })
  assert.equal(delegated.isError, undefined, JSON.stringify(delegated))
  const taskId = delegated.structuredContent.tasks[0].id
  assert.equal(delegated.structuredContent.tasks[0].model, "custom-local:deepseek-flash")
  const waited = await client.request("tools/call", {
    name: "team_wait",
    arguments: { taskIds: [taskId], timeoutMs: 10000, waitFor: "all" },
  }, 15000)
  assert.equal(waited.isError, undefined, JSON.stringify(waited))
  assert.equal(waited.structuredContent.tasks[0].status, "succeeded")
  assert.equal(waited.structuredContent.tasks[0].model, "custom-local:deepseek-flash")
  assert.match(waited.structuredContent.tasks[0].result, /--model custom-local:deepseek-flash/)
})

test("discovers models from CLI config files without exposing credentials", async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-models-"))
  const claudeDir = path.join(temp, "claude")
  const codexDir = path.join(temp, "codex")
  await mkdir(claudeDir, { recursive: true })
  await mkdir(codexDir, { recursive: true })
  await writeFile(path.join(claudeDir, "settings.json"), JSON.stringify({
    model: "sonnet",
    env: {
      ANTHROPIC_MODEL: "gateway-main",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "gateway-opus",
      ANTHROPIC_AUTH_TOKEN: "sk-test-secret-never-return",
    },
  }))
  await writeFile(path.join(codexDir, "config.toml"), 'model = "gpt-test"\nmodel_catalog_json = "models.json"\n')
  await writeFile(path.join(codexDir, "models.json"), JSON.stringify({ models: [{ id: "gpt-catalog", name: "Catalog Model" }] }))
  const client = createClient(temp, { CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: codexDir })
  t.after(async () => {
    client.child.stdin.end()
    client.child.kill()
    await rm(temp, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
  })
  await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "integration", version: "1.0.0" },
  })
  client.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)

  const claude = await client.request("tools/call", {
    name: "team_provider_models",
    arguments: { providerId: "claude" },
  })
  assert.equal(claude.isError, undefined, JSON.stringify(claude))
  const claudeIds = claude.structuredContent.provider.models.map(model => model.id)
  assert.ok(claudeIds.includes("gateway-main"))
  assert.ok(claudeIds.includes("gateway-opus"))
  assert.ok(claudeIds.includes("sonnet"))
  assert.ok(claudeIds.includes("claude-sonnet-5-5"))
  assert.equal(JSON.stringify(claude).includes("sk-test-secret-never-return"), false)

  const codex = await client.request("tools/call", {
    name: "team_provider_models",
    arguments: { providerId: "codex" },
  })
  assert.equal(codex.isError, undefined, JSON.stringify(codex))
  const codexIds = codex.structuredContent.provider.models.map(model => model.id)
  assert.ok(codexIds.includes("gpt-catalog"))
  assert.ok(codexIds.includes("gpt-test"))
  assert.ok(codexIds.includes("gpt-5-codex"))
})

test("executes npm install/update commands through the Windows shim resolver", async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-npm-install-"))
  const client = createClient(temp)
  t.after(async () => {
    client.child.stdin.end()
    client.child.kill()
    await rm(temp, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
  })
  await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "integration", version: "1.0.0" },
  })
  client.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)
  const disabled = disabledCore()
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: {
      patch: {
        providers: {
          ...disabled,
          npmprobe: {
            name: "NPM Shim Probe",
            executable: "npm",
            enabled: true,
            commands: {
              version: ["--version"],
              auth: [],
              install: ["npm", "--version"],
              update: ["npm", "--version"],
              checkUpdate: [],
            },
          },
        },
      },
    },
  })
  const installed = await client.request("tools/call", {
    name: "team_provider_install",
    arguments: { providerId: "npmprobe" },
  }, 30000)
  assert.equal(installed.isError, undefined, JSON.stringify(installed))
  assert.equal(installed.structuredContent.job.status, "running")
  const job = await waitForInstallJob(client, "npmprobe")
  assert.equal(job.status, "succeeded", JSON.stringify(job))
  assert.equal(job.exitCode, 0, JSON.stringify(job))
  assert.match(job.lines.map(line => line.text).join("\n"), /\d+\.\d+\.\d+/)
})

test("executes extensionless node entry points from Windows shims", { skip: process.platform !== "win32" && "Windows .cmd shim test" }, async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-extensionless-shim-"))
  const shimDir = path.join(temp, "shim")
  const binDir = path.join(shimDir, "node_modules", "pkg", "bin")
  await mkdir(binDir, { recursive: true })
  await writeFile(
    path.join(binDir, "tool"),
    "#!/usr/bin/env node\nconsole.log('EXTENSIONLESS_SHIM_OK')\n",
  )
  const shimText = [
    "@ECHO off",
    "GOTO start",
    ":find_dp0",
    "SET dp0=%~dp0",
    "EXIT /b",
    ":start",
    "SETLOCAL",
    "CALL :find_dp0",
    "",
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ") ELSE (",
    '  SET "_prog=node"',
    "  SET PATHEXT=%PATHEXT:;.JS;=;%",
    ")",
    "",
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\pkg\\bin\\tool" %*',
  ].join("\r\n")
  const shimPath = path.join(shimDir, "tool.cmd")
  await writeFile(shimPath, shimText)
  const client = createClient(temp)
  t.after(async () => {
    client.child.stdin.end()
    client.child.kill()
    await rm(temp, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
  })
  await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "integration", version: "1.0.0" },
  })
  client.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)
  const disabled = disabledCore()
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: {
      patch: {
        providers: {
          ...disabled,
          extensionless: {
            name: "Extensionless Shim",
            executable: shimPath,
            enabled: true,
            commands: { version: ["--version"], auth: [], install: ["--version"], update: ["--version"], checkUpdate: [] },
          },
        },
      },
    },
  })
  const installed = await client.request("tools/call", {
    name: "team_provider_install",
    arguments: { providerId: "extensionless" },
  }, 30000)
  assert.equal(installed.isError, undefined, JSON.stringify(installed))
  assert.equal(installed.structuredContent.job.status, "running")
  const job = await waitForInstallJob(client, "extensionless")
  assert.equal(job.status, "succeeded", JSON.stringify(job))
  assert.equal(job.exitCode, 0, JSON.stringify(job))
  assert.match(job.lines.map(line => line.text).join("\n"), /EXTENSIONLESS_SHIM_OK/)
})

test("prefers realtime CLI model lists while keeping custom and fallback models", async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-vendor-models-"))
  const home = path.join(temp, "home")
  const binDir = path.join(temp, "bin")
  const codebuddyDir = path.join(home, ".codebuddy")
  const storageDir = path.join(codebuddyDir, "local_storage")
  const opencodeCacheDir = path.join(home, ".cache", "opencode")
  const qwenDir = path.join(home, ".qwen")
  await Promise.all([
    mkdir(storageDir, { recursive: true }),
    mkdir(opencodeCacheDir, { recursive: true }),
    mkdir(qwenDir, { recursive: true }),
  ])
  await makeShim(binDir, "codebuddy", [
    "process.stdout.write('  --model <model>  Model. Currently supported: (hy4std, glm-5.4)' + String.fromCharCode(10))",
  ].join("\n"))
  await makeShim(binDir, "opencode", [
    "process.stdout.write('opencode/big-pickle' + String.fromCharCode(10))",
  ].join("\n"))
  await writeFile(path.join(codebuddyDir, "models.json"), JSON.stringify({
    models: [{ id: "my-local-model", name: "My Local Model", vendor: "user", apiKey: "sk-user-secret-never-return" }],
  }))
  const cachePayload = {
    models: [
      { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", vendor: "f" },
      { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", vendor: "v" },
    ],
    agents: [{ name: "cli", models: ["hy4std", "glm-5.4"] }],
    authentication: { token: "oauth-secret-never-return" },
  }
  await writeFile(
    path.join(storageDir, "entry_vendor.info"),
    gzipSync(Buffer.from(JSON.stringify(cachePayload))).toString("base64"),
  )
  await writeFile(
    path.join(storageDir, "entry_direct.info"),
    JSON.stringify({ data: { models: [{ id: "hy4flash", name: "Hy4 Flash" }] } }),
  )
  await writeFile(path.join(opencodeCacheDir, "models.json"), JSON.stringify({
    anthropic: { models: { "claude-sonnet-5-5": { name: "Claude Sonnet 5.5" } } },
    openai: { models: [{ id: "gpt-5", name: "GPT-5" }] },
  }))
  await writeFile(path.join(qwenDir, "model-registry.json"), JSON.stringify({
    models: [{ id: "qwen3-coder-plus", name: "Qwen3 Coder Plus" }],
  }))

  const client = createClient(temp, {
    USERPROFILE: home,
    HOME: home,
    QWEN_CODE_HOME: qwenDir,
    OPENCODE_CONFIG_DIR: path.join(home, ".config", "opencode"),
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
  })
  t.after(async () => {
    client.child.stdin.end()
    client.child.kill()
    await rm(temp, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
  })
  await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "integration", version: "1.0.0" },
  })
  client.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)

  const codebuddy = await client.request("tools/call", {
    name: "team_provider_models",
    arguments: { providerId: "codebuddy" },
  })
  assert.equal(codebuddy.isError, undefined, JSON.stringify(codebuddy))
  const codebuddyModels = codebuddy.structuredContent.provider.models
  for (const id of ["custom-local:my-local-model", "hy4std", "glm-5.4"]) {
    assert.ok(codebuddyModels.some(model => model.id === id), `missing CodeBuddy model ${id}`)
  }
  // Realtime --help output wins; stale local_storage cache entries are not merged.
  for (const id of ["deepseek-v4-pro", "claude-sonnet-5-5", "hy4flash"]) {
    assert.equal(codebuddyModels.some(model => model.id === id), false, `stale CodeBuddy cache leaked: ${id}`)
  }
  assert.equal(codebuddyModels.find(model => model.id === "custom-local:my-local-model").origin, "user")
  assert.equal(JSON.stringify(codebuddy).includes("sk-user-secret-never-return"), false)
  assert.equal(JSON.stringify(codebuddy).includes("oauth-secret-never-return"), false)

  const opencode = await client.request("tools/call", {
    name: "team_provider_models",
    arguments: { providerId: "opencode" },
  })
  const opencodeIds = opencode.structuredContent.provider.models.map(model => model.id)
  assert.ok(opencodeIds.includes("opencode/big-pickle"))
  assert.equal(opencodeIds.includes("anthropic/claude-sonnet-5-5"), false, "stale snapshot must not leak into OpenCode list")
  assert.equal(opencodeIds.includes("openai/gpt-5"), false)

  const qwen = await client.request("tools/call", {
    name: "team_provider_models",
    arguments: { providerId: "qwen" },
  })
  assert.ok(qwen.structuredContent.provider.models.some(model => model.id === "qwen3-coder-plus" && model.origin === "vendor"))

})

test("parses official quota percentages for visualization", async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-quota-"))
  const client = createClient(temp)
  t.after(async () => {
    client.child.stdin.end()
    client.child.kill()
    await rm(temp, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
  })
  await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "integration", version: "1.0.0" },
  })
  client.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)
  const disabled = disabledCore()
  await client.request("tools/call", {
    name: "team_config_set",
    arguments: {
      patch: {
        providers: {
          ...disabled,
          quota: {
            name: "Quota CLI",
            executable: process.execPath,
            enabled: true,
            commands: { install: ["-e", "console.log('installed')"], quota: ["-e", "console.log('remaining 37%')"] },
          },
        },
      },
    },
  })
  const probe = await client.request("tools/call", {
    name: "team_provider_probe",
    arguments: { providerId: "quota", checkUpdate: false },
  })
  assert.equal(probe.isError, undefined, JSON.stringify(probe))
  assert.equal(probe.structuredContent.health.quota.kind, "official")
  assert.equal(probe.structuredContent.health.quota.remainingPercent, 37)
  assert.equal(probe.structuredContent.health.quota.usedPercent, 63)

  const installed = await client.request("tools/call", {
    name: "team_provider_install",
    arguments: { providerId: "quota" },
  })
  assert.equal(installed.isError, undefined, JSON.stringify(installed))
  assert.equal(installed.structuredContent.job.status, "running")
  const job = await waitForInstallJob(client, "quota")
  assert.equal(job.status, "succeeded", JSON.stringify(job))
  assert.equal(job.exitCode, 0)
  assert.match(job.lines.map(line => line.text).join("\n"), /installed/)
})
