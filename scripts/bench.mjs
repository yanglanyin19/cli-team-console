#!/usr/bin/env node
/**
 * Snapshot/startup benchmark for the MCP server.
 *
 * Seeds a temporary data directory with many tasks (each with a ~20KB jsonl
 * log, a long prompt and a long result), then drives the built `dist/server.mjs`
 * over stdio JSON-RPC and reports:
 *
 *   initialize              cold handshake latency
 *   firstSnapshot           first team_snapshot (loads logs, builds everything)
 *   warmSnapshot            in-memory team_snapshot median
 *   sinceRevision           unchanged short-circuit median
 *   distBytes               every file under dist/ (main artifacts, assets, build.json)
 *
 * Usage:
 *   node scripts/bench.mjs [--quick] [--evict] [--tasks=N] [--max-dist-bytes=N] [iterations] [output.json]
 */
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const dist = path.join(root, "dist")
const DIST_FILES = ["server.mjs", "app.js", "app.css", "app.html"]
const DIST_REQUIRED = [...DIST_FILES, "build.json", "assets/icons/entry-dark.svg", "assets/icons/entry-light.svg"]

function parseArgs(argv) {
  const options = { quick: false, evict: false, tasks: null, maxDistBytes: null, iterations: 7, output: "" }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--quick") options.quick = true
    else if (arg === "--evict") options.evict = true
    else if (arg.startsWith("--tasks=")) {
      const raw = arg.slice("--tasks=".length)
      const value = raw.trim() === "" ? NaN : Number(raw)
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`invalid --tasks value: ${raw}`)
      options.tasks = value
    } else if (arg === "--tasks") {
      const next = argv[index + 1]
      const value = next === undefined ? NaN : Number(next)
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`invalid --tasks value: ${String(next)}`)
      options.tasks = value
      index += 1
    } else if (arg.startsWith("--max-dist-bytes=")) {
      const raw = arg.slice("--max-dist-bytes=".length)
      options.maxDistBytes = raw.trim() === "" ? NaN : Number(raw)
    } else if (arg === "--max-dist-bytes") {
      const next = argv[index + 1]
      options.maxDistBytes = next === undefined ? NaN : Number(next)
      if (next !== undefined) index += 1
    } else if (/^[1-9]\d*$/.test(arg)) {
      const value = Number(arg)
      if (!Number.isSafeInteger(value)) throw new Error(`invalid iterations value: ${arg}`)
      options.iterations = value
    } else if (/\.json$/i.test(arg)) options.output = path.resolve(root, arg)
    else throw new Error(`unknown argument: ${arg}`)
  }
  return options
}

/** Only a positive integer is accepted; 0 is not a valid way to disable the limit. */
function validateMaxDistBytes(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`--max-dist-bytes must be a positive integer byte count, got ${String(value)}`)
  }
  return value
}

function median(values) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

function round(value) {
  return Math.round(value * 100) / 100
}

async function walkFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) files.push(...await walkFiles(full))
    else if (entry.isFile()) files.push(full)
  }
  return files
}

async function distBytes(dir = dist) {
  let files
  try {
    files = await walkFiles(dir)
  } catch (error) {
    throw new Error(`missing ${path.relative(root, dir) || dir} directory; run npm run build first`, { cause: error })
  }
  const sizes = {}
  let total = 0
  for (const file of files) {
    const relative = path.relative(dir, file).split(path.sep).join("/")
    const info = await stat(file)
    sizes[relative] = info.size
    total += info.size
  }
  for (const name of DIST_REQUIRED) {
    const size = sizes[name]
    if (size === undefined) throw new Error(`missing dist/${name}; run npm run build first`)
    if (size === 0) throw new Error(`empty dist/${name} (0 bytes); rebuild dist`)
  }
  for (const [name, size] of Object.entries(sizes)) {
    if (name.startsWith("assets/") && size === 0) throw new Error(`empty dist/${name} (0 bytes); rebuild dist`)
  }
  return { total, sizes, fileCount: files.length }
}

function eventLine(seq, index) {
  return `${JSON.stringify({
    seq,
    at: "2026-01-01T00:00:00.000Z",
    type: index % 5 === 0 ? "message" : "raw",
    role: index % 5 === 0 ? "assistant" : "system",
    text: `bench event ${index} ${"x".repeat(120)}`,
    data: { bench: true, index },
  })}\n`
}

const LONG_PROMPT = `Benchmark prompt.\n${"prompt body ".repeat(320)}`
const LONG_RESULT = `Benchmark result.\n${"result body ".repeat(420)}`

async function seedData(dataDir, taskCount) {
  const tasksDir = path.join(dataDir, "tasks")
  const logsDir = path.join(dataDir, "logs")
  await mkdir(tasksDir, { recursive: true })
  await mkdir(logsDir, { recursive: true })
  const started = Date.now() - taskCount * 1000
  for (let index = 0; index < taskCount; index += 1) {
    const id = `bench-${String(index).padStart(4, "0")}`
    const createdAt = new Date(started + index * 1000).toISOString()
    const task = {
      id,
      runId: "bench-run",
      providerId: "qoder",
      providerName: "Bench Provider",
      title: `Bench task ${index}`,
      prompt: LONG_PROMPT,
      mode: "read",
      model: "bench-model",
      status: "succeeded",
      createdAt,
      startedAt: createdAt,
      finishedAt: createdAt,
      cwd: root,
      result: LONG_RESULT,
      progress: { phase: "done", label: "完成" },
      events: Array.from({ length: 8 }, (_item, eventIndex) => ({
        seq: eventIndex + 1,
        at: createdAt,
        type: "raw",
        role: "system",
        text: `seed event ${eventIndex}`,
      })),
    }
    await writeFile(path.join(tasksDir, `${id}.json`), `${JSON.stringify(task)}\n`)
    // ~20KB of jsonl history per task.
    let log = ""
    let seq = task.events.length + 1
    for (let lineIndex = 0; Buffer.byteLength(log, "utf8") < 20 * 1024; lineIndex += 1) {
      log += eventLine(seq, lineIndex)
      seq += 1
    }
    await writeFile(path.join(logsDir, `${id}.jsonl`), log)
  }
}

function createClient(child) {
  let buffer = ""
  let nextId = 1
  const pending = new Map()
  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk) => {
    buffer += chunk
    let newlineIndex = buffer.indexOf("\n")
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex)
      buffer = buffer.slice(newlineIndex + 1)
      newlineIndex = buffer.indexOf("\n")
      if (!line.trim()) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      const waiter = pending.get(message.id)
      if (!waiter) continue
      pending.delete(message.id)
      waiter(message)
    }
  })
  return {
    request(method, params) {
      const id = nextId++
      const started = performance.now()
      return new Promise((resolve, reject) => {
        pending.set(id, (message) => {
          if (message.error) reject(new Error(`${method} failed: ${message.error.message}`))
          else resolve({ result: message.result, ms: performance.now() - started })
        })
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
      })
    },
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  options.maxDistBytes = options.maxDistBytes === null ? 0 : validateMaxDistBytes(options.maxDistBytes)
  const taskCount = options.tasks ?? (options.evict ? 250 : options.quick ? 15 : 100)
  const iterations = Math.max(1, options.quick ? Math.min(options.iterations, 3) : options.iterations)

  const serverPath = path.join(dist, "server.mjs")
  const serverInfo = await stat(serverPath).catch(() => null)
  if (!serverInfo || !serverInfo.isFile()) throw new Error(`missing ${path.relative(root, serverPath)}; run npm run build first`)
  if (serverInfo.size === 0) throw new Error(`empty ${path.relative(root, serverPath)}; run npm run build first`)

  const dataDir = await mkdtemp(path.join(os.tmpdir(), "cli-team-bench-"))
  await seedData(dataDir, taskCount)

  const child = spawn(process.execPath, [serverPath], {
    cwd: root,
    env: {
      ...process.env,
      CLI_TEAM_DATA_DIR: dataDir,
      CLI_TEAM_PLUGIN_ROOT: root,
      NO_COLOR: "1",
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  })
  const stderr = []
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", (chunk) => stderr.push(chunk))

  let exitCode = 0
  try {
    const client = createClient(child)
    const initialize = await client.request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "bench", version: "0" },
    })
    const initializedAt = performance.now()
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)

    const first = await client.request("tools/call", { name: "team_snapshot", arguments: {} })
    const firstSnapshotMs = first.ms
    const revision = first.result?.structuredContent?.revision ?? 0

    const warm = []
    for (let index = 0; index < iterations; index += 1) {
      const response = await client.request("tools/call", { name: "team_snapshot", arguments: {} })
      warm.push(response.ms)
    }
    const since = []
    for (let index = 0; index < iterations; index += 1) {
      const response = await client.request("tools/call", {
        name: "team_snapshot",
        arguments: { sinceRevision: revision },
      })
      since.push(response.ms)
    }

    const bytes = await distBytes()
    let entryParseBytes = bytes.sizes["server.mjs"] ?? 0
    try {
      const serverText = await readFile(path.join(dist, "server.mjs"), "utf8")
      const seen = new Set(["server.mjs"])
      for (const m of serverText.matchAll(/from\s*["']\.\/([^"']+\.m?js)["']/g)) {
        const dep = m[1]
        if (!seen.has(dep) && Number.isFinite(bytes.sizes[dep])) {
          seen.add(dep)
          entryParseBytes += bytes.sizes[dep]
        }
      }
    } catch {
      // keep server.mjs size only
    }
    const summary = {
      _perf: true,
      quick: options.quick,
      evictTier: taskCount > 200,
      taskCount,
      iterations,
      initializeMs: round(initialize.ms),
      initializeP95Ms: round(initialize.ms),
      entryParseBytes,
      firstSnapshotMs: round(firstSnapshotMs),
      warmSnapshotMedianMs: round(median(warm)),
      sinceRevisionMedianMs: round(median(since)),
      sinceRevisionSamples: since.map(round),
      distBytes: bytes.total,
      distFiles: bytes.sizes,
      distFileCount: bytes.fileCount,
      maxDistBytes: options.maxDistBytes || 0,
      initializedAtMs: round(initializedAt),
      serverVersion: initialize.result?.serverInfo?.version ?? "unknown",
    }

    console.log(`bench: tasks=${taskCount} quick=${options.quick} iterations=${iterations}`)
    console.log(`  initialize          ${summary.initializeMs.toFixed(2)} ms (entryParse=${summary.entryParseBytes}B)`)
    console.log(`  first snapshot      ${summary.firstSnapshotMs.toFixed(2)} ms`)
    console.log(`  warm snapshot       ${summary.warmSnapshotMedianMs.toFixed(2)} ms (median)`)
    console.log(`  sinceRevision       ${summary.sinceRevisionMedianMs.toFixed(2)} ms (median)`)
    const assetsBytes = Object.entries(bytes.sizes)
      .filter(([name]) => name.startsWith("assets/"))
      .reduce((sum, [, size]) => sum + size, 0)
    console.log(`  dist bytes          ${bytes.total} (${DIST_FILES.map((name) => `${name}=${bytes.sizes[name]}`).join(", ")}, assets=${assetsBytes}, files=${bytes.fileCount})`)
    console.log(JSON.stringify(summary))

    if (options.output) {
      await mkdir(path.dirname(options.output), { recursive: true })
      await writeFile(options.output, `${JSON.stringify(summary, null, 2)}\n`)
      console.log(`bench: wrote ${path.relative(root, options.output)}`)
    }
    if (options.maxDistBytes && bytes.total > options.maxDistBytes) {
      console.error(`bench: dist bytes ${bytes.total} exceed --max-dist-bytes=${options.maxDistBytes}`)
      exitCode = 1
    }
  } finally {
    child.stdin.end()
    const killTimer = setTimeout(() => child.kill("SIGKILL"), 5000)
    killTimer.unref()
    await new Promise((resolve) => child.once("close", resolve))
    clearTimeout(killTimer)
    await rm(dataDir, { recursive: true, force: true }).catch(() => undefined)
    if (exitCode !== 0 && stderr.length) console.error(stderr.join(""))
  }
  process.exitCode = exitCode
}

const isMain = typeof import.meta.main === "boolean"
  ? import.meta.main
  : Boolean(process.argv[1]) && path.basename(process.argv[1]) === path.basename(fileURLToPath(import.meta.url))
if (isMain) {
  main().catch((error) => {
    console.error(`bench failed: ${error?.stack ?? error}`)
    process.exitCode = 1
  })
}

export { distBytes, parseArgs, validateMaxDistBytes }
