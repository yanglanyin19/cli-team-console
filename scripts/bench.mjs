#!/usr/bin/env node
/**
 * Snapshot/startup benchmark for the MCP server.
 *
 * Seeds a temporary data directory with many tasks (each with a ~20KB jsonl
 * log, a long prompt and a long result), then drives the built `dist/server.mjs`
 * over stdio JSON-RPC and reports:
 *
 *   initialize              cold handshake latency (multi-sample)
 *   initHandle              in-process request handling latency (meta.handleMs, or in-process ping round-trip fallback)
 *   nodeSpawnBaseline       bare `node -e ""` process spawn baseline
 *   coldFirstSnapshot       first team_snapshot without tasks-index.json
 *   indexedFirstSnapshot    first team_snapshot after restart with tasks-index.json
 *   warmSnapshot            in-memory team_snapshot latency
 *   sinceRevision           unchanged short-circuit latency
 *   distBytes               every file under dist/ (main artifacts, assets, build.json)
 *
 * Usage:
 *   node scripts/bench.mjs [--quick] [--evict] [--tasks=N] [--samples=N] [--max-dist-bytes=N] [iterations] [output.json]
 */
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const dist = path.join(root, "dist")
const serverPath = path.join(dist, "server.mjs")
const DIST_FILES = ["server.mjs", "app.js", "app.css", "app.html"]
const DIST_REQUIRED = [...DIST_FILES, "build.json", "assets/icons/entry-dark.svg", "assets/icons/entry-light.svg"]
const INITIALIZE_PARAMS = {
  protocolVersion: "2025-11-25",
  capabilities: {},
  clientInfo: { name: "bench", version: "0" },
}

function parseArgs(argv) {
  const options = { quick: false, evict: false, tasks: null, samples: null, maxDistBytes: null, iterations: 7, output: "" }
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
    } else if (arg.startsWith("--samples=")) {
      const raw = arg.slice("--samples=".length)
      const value = raw.trim() === "" ? NaN : Number(raw)
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`invalid --samples value: ${raw}`)
      options.samples = value
    } else if (arg === "--samples") {
      const next = argv[index + 1]
      const value = next === undefined ? NaN : Number(next)
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`invalid --samples value: ${String(next)}`)
      options.samples = value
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

/** Nearest-rank percentile over a 0..100 scale. Pure; empty input returns 0. */
function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return 0
  const sorted = values
    .filter((value) => typeof value === "number" && Number.isFinite(value))
    .sort((a, b) => a - b)
  if (sorted.length === 0) return 0
  const numericP = Number(p)
  const clamped = Number.isFinite(numericP) ? Math.min(100, Math.max(0, numericP)) : 0
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((clamped / 100) * sorted.length) - 1))
  return sorted[index]
}

function round(value) {
  return Math.round(value * 100) / 100
}

function extractHandleMs(initializeResult) {
  const meta = initializeResult && typeof initializeResult === "object" ? initializeResult._meta : undefined
  const value = meta && typeof meta === "object" ? meta.handleMs : undefined
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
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
  const rejectPending = (error) => {
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
    pending.clear()
  }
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
      clearTimeout(waiter.timer)
      if (message.error) waiter.reject(new Error(`${waiter.method} failed: ${message.error.message}`))
      else waiter.resolve({ result: message.result, ms: performance.now() - waiter.started })
    }
  })
  child.once("error", rejectPending)
  child.once("close", (code, signal) => {
    rejectPending(new Error(`server closed before response (code=${code}, signal=${signal})`))
  })
  return {
    request(method, params, timeoutMs = 120000) {
      const id = nextId++
      const started = performance.now()
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`${method} timed out after ${timeoutMs}ms`))
        }, timeoutMs)
        pending.set(id, { method, started, resolve, reject, timer })
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
      })
    },
    notify(method, params) {
      if (!child.stdin.writable) return
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`)
    },
  }
}

function startServer(dataDir) {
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
  child.stdin.on("error", () => undefined)
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", (chunk) => stderr.push(chunk))
  return { child, client: createClient(child), stderr }
}

async function closeServer(child) {
  if (!child || child.pid === undefined) return
  const closed = new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve()
    else child.once("close", resolve)
  })
  try {
    child.stdin.end()
  } catch {
    // already closed
  }
  const killTimer = setTimeout(() => {
    try {
      child.kill("SIGKILL")
    } catch {
      // already gone
    }
  }, 5000)
  if (typeof killTimer.unref === "function") killTimer.unref()
  await closed
  clearTimeout(killTimer)
}

function timeBareNodeSpawn() {
  return new Promise((resolve, reject) => {
    const started = performance.now()
    const child = spawn(process.execPath, ["-e", ""], {
      cwd: root,
      stdio: "ignore",
      windowsHide: true,
    })
    child.once("error", reject)
    child.once("close", () => resolve(performance.now() - started))
  })
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  options.maxDistBytes = options.maxDistBytes === null ? 0 : validateMaxDistBytes(options.maxDistBytes)
  const taskCount = options.tasks ?? (options.evict ? 250 : options.quick ? 15 : 100)
  const iterations = Math.max(1, options.quick ? Math.min(options.iterations, 3) : options.iterations)
  const sampleCount = options.samples ?? (options.quick ? 3 : 21)

  const serverInfo = await stat(serverPath).catch(() => null)
  if (!serverInfo || !serverInfo.isFile()) throw new Error(`missing ${path.relative(root, serverPath)}; run npm run build first`)
  if (serverInfo.size === 0) throw new Error(`empty ${path.relative(root, serverPath)}; run npm run build first`)

  const dataDir = await mkdtemp(path.join(os.tmpdir(), "cli-team-bench-"))
  const tasksIndexPath = path.join(dataDir, "tasks-index.json")
  const snapshotCachePath = path.join(dataDir, "snapshot-cache.json")
  let exitCode = 0
  let lastStderr = ""
  try {
    await seedData(dataDir, taskCount)

    const initializeSamples = []
    const initHandleSamples = []
    const initHandleMethods = new Set()
    const nodeSpawnBaselines = []
    const coldFirstSnapshots = []
    const indexedFirstSnapshots = []
    const warmSamples = []
    const sinceSamples = []
    let firstSnapshotMs = 0
    let initializedAt = 0
    let serverVersion = "unknown"

    for (let sampleIndex = 0; sampleIndex < sampleCount; sampleIndex += 1) {
      // Cold run: remove both persisted index and snapshot cache so the first
      // snapshot genuinely rebuilds through Index v2 (never tryCachedSnapshot).
      await rm(tasksIndexPath, { force: true })
      await rm(snapshotCachePath, { force: true })
      const cold = startServer(dataDir)
      try {
        const initialize = await cold.client.request("initialize", INITIALIZE_PARAMS)
        const initializedAtMs = performance.now()
        cold.client.notify("notifications/initialized", {})
        const metaHandleMs = extractHandleMs(initialize.result)
        let handleMs
        let handleMethod
        if (metaHandleMs !== null) {
          handleMs = metaHandleMs
          handleMethod = "meta.handleMs"
        } else {
          // Fallback: in-process ping round-trip (not store handleMs).
          const ping = await cold.client.request("ping", {})
          handleMs = ping.ms
          handleMethod = "ping"
        }
        initHandleMethods.add(handleMethod)
        initHandleSamples.push(handleMs)
        initializeSamples.push(initialize.ms)

        const first = await cold.client.request("tools/call", { name: "team_snapshot", arguments: {} })
        if (first.result?.structuredContent?.cached === true) {
          throw new Error(`cold sample ${sampleIndex} unexpectedly hit snapshot cache (cached=true)`)
        }
        coldFirstSnapshots.push(first.ms)
        if (sampleIndex === 0) {
          firstSnapshotMs = first.ms
          initializedAt = initializedAtMs
          serverVersion = initialize.result?.serverInfo?.version ?? "unknown"
        }
        const revision = first.result?.structuredContent?.revision ?? 0

        for (let index = 0; index < iterations; index += 1) {
          const response = await cold.client.request("tools/call", { name: "team_snapshot", arguments: {} })
          warmSamples.push(response.ms)
        }
        for (let index = 0; index < iterations; index += 1) {
          const response = await cold.client.request("tools/call", {
            name: "team_snapshot",
            arguments: { sinceRevision: revision },
          })
          sinceSamples.push(response.ms)
        }
      } finally {
        await closeServer(cold.child)
        const coldStderr = cold.stderr.join("")
        if (coldStderr) lastStderr = coldStderr
      }

      const indexInfo = await stat(tasksIndexPath).catch(() => null)
      if (!indexInfo || !indexInfo.isFile() || indexInfo.size === 0) {
        throw new Error("cold run did not generate a non-empty tasks-index.json; cannot measure indexed first snapshot")
      }

      // Indexed restart: keep tasks-index.json but drop snapshot-cache.json so
      // tryCachedSnapshot cannot short-circuit the Index v2 first-snapshot read.
      await rm(snapshotCachePath, { force: true })
      const indexed = startServer(dataDir)
      try {
        await indexed.client.request("initialize", INITIALIZE_PARAMS)
        indexed.client.notify("notifications/initialized", {})
        const firstIndexed = await indexed.client.request("tools/call", { name: "team_snapshot", arguments: {} })
        if (firstIndexed.result?.structuredContent?.cached === true) {
          throw new Error(`indexed sample ${sampleIndex} unexpectedly hit snapshot cache (cached=true)`)
        }
        indexedFirstSnapshots.push(firstIndexed.ms)
      } finally {
        await closeServer(indexed.child)
        const indexedStderr = indexed.stderr.join("")
        if (indexedStderr) lastStderr = indexedStderr
      }
    }

    for (let index = 0; index < sampleCount; index += 1) {
      nodeSpawnBaselines.push(await timeBareNodeSpawn())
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
    const initHandleMethod = initHandleMethods.size === 1
      ? [...initHandleMethods][0]
      : [...initHandleMethods].sort().join("+")
    const summary = {
      _perf: true,
      quick: options.quick,
      evictTier: taskCount > 200,
      taskCount,
      iterations,
      sampleCount,
      initializeMs: round(median(initializeSamples)),
      initializeP95Ms: round(percentile(initializeSamples, 95)),
      initHandleMethod,
      initHandleP50Ms: round(percentile(initHandleSamples, 50)),
      initHandleP95Ms: round(percentile(initHandleSamples, 95)),
      nodeSpawnBaselineP50Ms: round(percentile(nodeSpawnBaselines, 50)),
      nodeSpawnBaselineP95Ms: round(percentile(nodeSpawnBaselines, 95)),
      entryParseBytes,
      firstSnapshotMs: round(firstSnapshotMs),
      coldFirstSnapshotP50Ms: round(percentile(coldFirstSnapshots, 50)),
      coldFirstSnapshotP95Ms: round(percentile(coldFirstSnapshots, 95)),
      indexedFirstSnapshotP50Ms: round(percentile(indexedFirstSnapshots, 50)),
      indexedFirstSnapshotP95Ms: round(percentile(indexedFirstSnapshots, 95)),
      warmSnapshotMedianMs: round(median(warmSamples)),
      warmSnapshotP50Ms: round(percentile(warmSamples, 50)),
      warmSnapshotP95Ms: round(percentile(warmSamples, 95)),
      sinceRevisionMedianMs: round(median(sinceSamples)),
      sinceRevisionP50Ms: round(percentile(sinceSamples, 50)),
      sinceRevisionP95Ms: round(percentile(sinceSamples, 95)),
      sinceRevisionSamples: sinceSamples.map(round),
      distBytes: bytes.total,
      distFiles: bytes.sizes,
      distFileCount: bytes.fileCount,
      maxDistBytes: options.maxDistBytes || 0,
      initializedAtMs: round(initializedAt),
      serverVersion,
    }

    console.log(`bench: tasks=${taskCount} quick=${options.quick} iterations=${iterations} samples=${sampleCount}`)
    console.log(`  initialize          ${summary.initializeMs.toFixed(2)} ms (p95=${summary.initializeP95Ms.toFixed(2)}, handle ${summary.initHandleMethod}: p50=${summary.initHandleP50Ms.toFixed(2)} p95=${summary.initHandleP95Ms.toFixed(2)}, entryParse=${summary.entryParseBytes}B)`)
    console.log(`  node spawn baseline ${summary.nodeSpawnBaselineP50Ms.toFixed(2)} ms (p50), ${summary.nodeSpawnBaselineP95Ms.toFixed(2)} ms (p95)`)
    console.log(`  first snapshot      cold p50=${summary.coldFirstSnapshotP50Ms.toFixed(2)} p95=${summary.coldFirstSnapshotP95Ms.toFixed(2)}; indexed p50=${summary.indexedFirstSnapshotP50Ms.toFixed(2)} p95=${summary.indexedFirstSnapshotP95Ms.toFixed(2)}`)
    console.log(`  warm snapshot       ${summary.warmSnapshotMedianMs.toFixed(2)} ms (median, p50=${summary.warmSnapshotP50Ms.toFixed(2)}, p95=${summary.warmSnapshotP95Ms.toFixed(2)})`)
    console.log(`  sinceRevision       ${summary.sinceRevisionMedianMs.toFixed(2)} ms (median, p50=${summary.sinceRevisionP50Ms.toFixed(2)}, p95=${summary.sinceRevisionP95Ms.toFixed(2)})`)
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
    await rm(dataDir, { recursive: true, force: true }).catch(() => undefined)
    if (exitCode !== 0 && lastStderr) console.error(lastStderr)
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

export { distBytes, parseArgs, validateMaxDistBytes, percentile }