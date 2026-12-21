import { spawn } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-smoke-"))
const child = spawn(process.execPath, [path.join(root, "dist/server.mjs")], {
  env: { ...process.env, CLI_TEAM_DATA_DIR: temp },
  stdio: ["pipe", "pipe", "pipe"],
})
let buffer = ""
let stderr = ""
const pending = new Map()
child.stderr.on("data", chunk => { stderr += chunk.toString() })
child.stdout.on("data", chunk => {
  buffer += chunk.toString()
  let index
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    let message
    try { message = JSON.parse(line) } catch { continue }
    if (message.id !== undefined && pending.has(message.id)) {
      const { resolve, reject, timer } = pending.get(message.id)
      clearTimeout(timer)
      pending.delete(message.id)
      if (message.error) reject(new Error(message.error.message))
      else resolve(message.result)
    }
  }
})
let sequence = 0
function request(method, params = {}, timeout = 10000) {
  const id = ++sequence
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`${method} timed out. stderr: ${stderr.slice(-1000)}`))
    }, timeout)
    pending.set(id, { resolve, reject, timer })
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
  })
}
function assert(condition, message) { if (!condition) throw new Error(message) }

try {
  const initialized = await request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
    clientInfo: { name: "cli-team-smoke", version: "1.0.0" },
  })
  assert(initialized.serverInfo?.name === "cli-team-console", "unexpected serverInfo")
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)

  const listed = await request("tools/list")
  const names = new Set(listed.tools.map(tool => tool.name))
  for (const name of ["team_snapshot", "team_delegate", "team_wait", "team_settings", "open_team_global", "open_team_thread", "team_provider_install", "team_provider_update", "team_provider_check_updates"]) {
    assert(names.has(name), `missing tool: ${name}`)
  }
  for (const name of names) {
    assert(!name.startsWith("team_meeting_"), `removed meeting tool still registered: ${name}`)
  }
  const settings = listed.tools.find(tool => tool.name === "team_settings")
  assert(settings?._meta?.["qoder/ui"]?.entrypoints?.[0]?.type === "settings", "settings entrypoint missing")

  const resources = await request("resources/list")
  assert(resources.resources.some(resource => resource.mimeType === "text/html;profile=mcp-app"), "UI resource missing")
  const dashboard = await request("resources/read", { uri: "ui://cli-team-console/dashboard.html" })
  const html = dashboard.contents[0]
  assert(html.mimeType === "text/html;profile=mcp-app", "wrong UI MIME type")
  assert(html.text.includes("CLI 团队控制台"), "UI HTML not injected")
  assert(html._meta?.["qoder/ui"]?.preferredDisplayMode === "fullscreen", "fullscreen preference missing")

  const snapshot = await request("tools/call", { name: "team_snapshot", arguments: {} })
  assert(!snapshot.isError, "team_snapshot returned an error")
  assert(snapshot.structuredContent?.config?.maxParallel === 3, "default config missing")
  const providerIds = Object.keys(snapshot.structuredContent?.config?.providers ?? {})
  const core = ["claude", "codex", "codebuddy", "qwen", "doubao", "kimi", "stepcode", "opencode", "antigravity", "qoder"]
  assert(core.every(id => providerIds.includes(id)), "core providers missing")
  // 0.11.0: trae was dropped again after the user confirmed it is unusable.
  assert(!providerIds.includes("trae"), "trae must not be in the default catalog")
  const removed = ["gemini", "iflow", "crush", "amp", "cursor", "continue", "trae"]
  assert(removed.every(id => !providerIds.includes(id)), "removed CLIs must not be in the default catalog")
  assert(snapshot.structuredContent?.installJobs?.length === 0, "install jobs should start empty")
  assert(!("meetings" in (snapshot.structuredContent ?? {})), "snapshot must not contain meetings")
  assert(!("activeMeetingId" in (snapshot.structuredContent ?? {})), "snapshot must not contain activeMeetingId")
  assert(typeof snapshot.structuredContent?._perf?.totalMs === "number", "snapshot must include _perf timings")
  console.log("MCP smoke passed")
} finally {
  child.stdin.end()
  child.kill()
  if (child.exitCode === null && child.signalCode === null) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 3000)
      timer.unref?.()
      child.once("close", () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
