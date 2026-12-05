import { spawn } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-qwen-"))
const child = spawn(process.execPath, [path.join(root, "dist/server.mjs")], {
  env: { ...process.env, CLI_TEAM_DATA_DIR: temp },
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
function request(method, params = {}, timeout = 15000) {
  const id = ++sequence
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out: ${stderr.slice(-1200)}`)) }, timeout)
    pending.set(id, { resolve, reject, timer })
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
  })
}

try {
  await request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "qwen-smoke", version: "1.0.0" } })
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)
  const delegated = await request("tools/call", {
    name: "team_delegate",
    arguments: {
      title: "Qwen read-only smoke",
      tasks: [{
        providerId: "qwen",
        title: "最小只读联调",
        prompt: "Reply with exactly QWEN_OK. Do not use tools, read files, or modify anything.",
        mode: "read",
      }],
    },
    _meta: { "com.qoder/request-context-v1": { cwd: root, additionalDirectories: [] } },
  })
  if (delegated.isError) throw new Error(JSON.stringify(delegated))
  const taskId = delegated.structuredContent.tasks[0].id
  const waited = await request("tools/call", { name: "team_wait", arguments: { taskIds: [taskId], timeoutMs: 60000, waitFor: "all" } }, 70000)
  const task = waited.structuredContent.tasks[0]
  console.log(JSON.stringify({ status: task.status, result: task.result, error: task.error, providerSessionId: task.providerSessionId, timedOut: waited.structuredContent.timedOut }, null, 2))
  if (waited.structuredContent.timedOut || task.status !== "succeeded" || !/QWEN_OK/.test(task.result ?? "")) process.exitCode = 1
} finally {
  child.stdin.end()
  child.kill()
  await rm(temp, { recursive: true, force: true })
}
