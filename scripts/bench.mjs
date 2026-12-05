import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const runs = Number(process.argv[2] ?? 5)
const output = process.argv[3] ? path.resolve(process.argv[3]) : ""
const serverPath = process.argv[4] ? path.resolve(process.argv[4]) : path.join(root, "dist/server.mjs")

async function versionOf() {
  try {
    const build = JSON.parse(await readFile(path.join(path.dirname(serverPath), "build.json"), "utf8"))
    if (build.version) return build.version
  } catch {}
  return JSON.parse(await readFile(path.join(root, "package.json"), "utf8")).version
}

async function measureOnce() {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-bench-"))
  const started = performance.now()
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, CLI_TEAM_DATA_DIR: temp },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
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
      else entry.resolve({ result: message.result, bytes: Buffer.byteLength(line) })
    }
  })
  function request(method, params = {}, timeout = 30000) {
    const id = ++sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`${method} timeout: ${stderr.slice(-800)}`))
      }, timeout)
      pending.set(id, { resolve, reject, timer })
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    })
  }
  try {
    await request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "bench", version: "1.0" },
    })
    const initMs = performance.now() - started
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)
    const snapshotStart = performance.now()
    const snapshot = await request("tools/call", { name: "team_snapshot", arguments: {} })
    return {
      initMs,
      snapshotMs: performance.now() - snapshotStart,
      snapshotBytes: snapshot.bytes,
    }
  } finally {
    child.stdin.end()
    child.kill()
    await rm(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}

const samples = []
for (let index = 0; index < runs; index += 1) samples.push(await measureOnce())
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
const report = {
  version: await versionOf(),
  runs,
  serverPath,
  initMs: samples.map((item) => Math.round(item.initMs)),
  initMedianMs: Math.round(median(samples.map((item) => item.initMs))),
  snapshotMs: samples.map((item) => Math.round(item.snapshotMs)),
  snapshotMedianMs: Math.round(median(samples.map((item) => item.snapshotMs))),
  snapshotBytesMedian: Math.round(median(samples.map((item) => item.snapshotBytes))),
  distBytes: (await stat(serverPath)).size,
}
const zipPath = path.join(root, "cli-team-console.zip")
try { report.zipBytes = (await stat(zipPath)).size } catch {}
console.log(JSON.stringify(report, null, 2))
if (output) await writeFile(output, `${JSON.stringify(report, null, 2)}\n`)
