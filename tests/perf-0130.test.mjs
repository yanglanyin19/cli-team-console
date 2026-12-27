/**
 * PERF-0130 regression tests: batched log appends, cached task listing,
 * debounced disk refresh, compact snapshot projection, cat asset resources,
 * parsed .cmd shim caching and the non-blocking startup handshake.
 *
 * Server modules are bundled on the fly with esbuild so the tests exercise the
 * TypeScript sources directly instead of the minified dist bundle.
 */
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, describe, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

let tmpRoot
let storeModule
let assetsModule
let processModule

function serverPathsFor(dataDir) {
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
    tmp: path.join(dataDir, "tmp"),
  }
}

let taskSeq = 0

function makeTask(overrides = {}) {
  taskSeq += 1
  const at = new Date(2026, 0, 1, 0, 0, taskSeq).toISOString()
  return {
    id: overrides.id ?? `task-${String(taskSeq).padStart(3, "0")}`,
    runId: "run-1",
    providerId: "qoder",
    providerName: "Qoder",
    title: `task ${taskSeq}`,
    prompt: "prompt",
    mode: "read",
    model: "model",
    status: "succeeded",
    createdAt: at,
    cwd: root,
    resumeMode: "none",
    skillIds: [],
    injectedSkills: [],
    events: [],
    progress: { phase: "queued", label: "" },
    dependsOn: [],
    executionMode: "standalone",
    attempt: 1,
    ...overrides,
  }
}

async function delay(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

async function lineCount(file) {
  try {
    const text = await readFile(file, "utf8")
    return text.split("\n").filter(Boolean).length
  } catch {
    return 0
  }
}

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), "perf-0130-"))
  const outDir = path.join(tmpRoot, "modules")
  await mkdir(outDir, { recursive: true })
  const { build } = await import("esbuild")
  await build({
    entryPoints: [
      path.join(root, "src/server/store.ts"),
      path.join(root, "src/server/assets.ts"),
      path.join(root, "src/server/process.ts"),
    ],
    outdir: outDir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    logLevel: "silent",
  })
  storeModule = await import(pathToFileURL(path.join(outDir, "store.mjs")).href)
  assetsModule = await import(pathToFileURL(path.join(outDir, "assets.mjs")).href)
  processModule = await import(pathToFileURL(path.join(outDir, "process.mjs")).href)
})

after(async () => {
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
})

describe("publicTask compact projection", () => {
  test("compact bounds prompt at 200 chars and result at 1000 chars", () => {
    const task = makeTask({ prompt: "p".repeat(500), result: "r".repeat(5000) })
    const compact = storeModule.publicTask(task, 80, true)
    assert.equal(compact.prompt.length, 200)
    assert.equal(compact.promptTruncated, true)
    assert.equal(compact.result.length, 1000)
    assert.equal(compact.resultTruncated, true)
    // The source task is never mutated.
    assert.equal(task.prompt.length, 500)
    assert.equal(task.result.length, 5000)
  })

  test("non-compact keeps the full prompt and the 64KB result bound", () => {
    const short = makeTask({ prompt: "p".repeat(500), result: "r".repeat(5000) })
    const full = storeModule.publicTask(short, 80)
    assert.equal(full.prompt, short.prompt)
    assert.equal(full.result.length, 5000)
    assert.equal(full.promptTruncated, undefined)
    assert.equal(full.resultTruncated, undefined)

    const huge = makeTask({ result: "x".repeat(200 * 1024) })
    const bounded = storeModule.publicTask(huge, 80)
    assert.ok(bounded.result.length <= 64 * 1024)
    assert.ok(bounded.result.length > 1000)
  })

  test("short prompt and result are not flagged", () => {
    const task = makeTask({ prompt: "short", result: "ok" })
    const compact = storeModule.publicTask(task, 80, true)
    assert.equal(compact.promptTruncated, undefined)
    assert.equal(compact.resultTruncated, undefined)
  })

  test("accepts boolean and options-object call styles", () => {
    const task = makeTask({ prompt: "p".repeat(500), result: "r".repeat(5000) })
    const fromObject = storeModule.publicTask(task, 80, { compact: true })
    assert.equal(fromObject.prompt.length, 200)
    assert.equal(fromObject.promptTruncated, true)
    assert.equal(fromObject.result.length, 1000)
    assert.equal(fromObject.resultTruncated, true)

    const fromEmptyObject = storeModule.publicTask(task, 80, {})
    assert.equal(fromEmptyObject.prompt, task.prompt)
    assert.equal(fromEmptyObject.result, task.result)
    assert.equal(fromEmptyObject.promptTruncated, undefined)
  })
})

describe("Store log batching and listing cache", () => {
  let store

  before(async () => {
    const dataDir = path.join(tmpRoot, "store-basic")
    store = new storeModule.Store(serverPathsFor(dataDir))
    await store.init()
  })

  after(async () => {
    await store?.releaseWriterLock()
  })

  test("listTasks caches the sorted array and invalidates on writes", async () => {
    const first = store.listTasks()
    assert.equal(store.listTasks(), first)

    const task = makeTask()
    store.addTask(task)
    const afterAdd = store.listTasks()
    assert.notEqual(afterAdd, first)

    await store.updateTask(task.id, (current) => {
      current.title = "renamed"
    })
    assert.notEqual(store.listTasks(), afterAdd)
    assert.equal(store.listTasks().find((item) => item.id === task.id).title, "renamed")
  })

  test("appendLog buffers, flushes on the 80ms timer and on flushTask", async () => {
    const task = makeTask({ events: [] })
    store.addTask(task)
    const logFile = path.join(store.paths.logs, `${task.id}.jsonl`)

    store.appendEvent(task.id, { type: "raw", role: "system", text: "one" })
    await delay(5)
    assert.equal(await lineCount(logFile), 0, "line must stay buffered before the timer")

    await delay(150)
    assert.equal(await lineCount(logFile), 1, "the 80ms timer flushes the buffer")

    store.appendEvent(task.id, { type: "raw", role: "system", text: "two" })
    await store.flushTask(task.id)
    assert.equal(await lineCount(logFile), 2)
  })

  test("32 buffered items force an immediate flush", async () => {
    const task = makeTask({ events: [] })
    store.addTask(task)
    const logFile = path.join(store.paths.logs, `${task.id}.jsonl`)

    for (let index = 0; index < 32; index += 1) {
      store.appendEvent(task.id, { type: "raw", role: "system", text: `item ${index}` })
    }
    await delay(20)
    assert.equal(await lineCount(logFile), 32, "32 items flush without waiting for the timer")
  })

  test("flushAll drains every per-task buffer", async () => {
    const taskA = makeTask({ events: [] })
    const taskB = makeTask({ events: [] })
    store.addTask(taskA)
    store.addTask(taskB)
    store.appendEvent(taskA.id, { type: "raw", role: "system", text: "a1" })
    store.appendEvent(taskB.id, { type: "raw", role: "system", text: "b1" })

    await store.flushAll()
    assert.equal(await lineCount(path.join(store.paths.logs, `${taskA.id}.jsonl`)), 1)
    assert.equal(await lineCount(path.join(store.paths.logs, `${taskB.id}.jsonl`)), 1)
  })
})

describe("Store refreshFromDisk debounce", () => {
  test("repeated polls within 250ms are coalesced unless forced", async (t) => {
    const dataDir = await mkdtemp(path.join(tmpRoot, "store-refresh-"))
    const store = new storeModule.Store(serverPathsFor(dataDir))
    await store.init()
    t.after(() => store.releaseWriterLock())
    await store.refreshFromDisk(true)

    const before = store.getConfig().maxParallel
    const next = before === 7 ? 6 : 7
    await writeFile(store.paths.config, JSON.stringify({ maxParallel: next, providers: {} }))
    // Push the mtime clearly past the last observed stamp.
    await utimes(store.paths.config, new Date(), new Date(Date.now() + 5000))

    await store.refreshFromDisk()
    assert.equal(store.getConfig().maxParallel, before, "refresh inside the debounce window is skipped")

    await store.refreshFromDisk(true)
    assert.equal(store.getConfig().maxParallel, next, "forced refresh reloads the config")
  })

  test("accepts { force: true } as a forced refresh", async (t) => {
    const dataDir = await mkdtemp(path.join(tmpRoot, "store-refresh-opt-"))
    const store = new storeModule.Store(serverPathsFor(dataDir))
    await store.init()
    t.after(() => store.releaseWriterLock())
    await store.refreshFromDisk({ force: true })

    const before = store.getConfig().maxParallel
    const next = before === 7 ? 6 : 7
    await writeFile(store.paths.config, JSON.stringify({ maxParallel: next, providers: {} }))
    await utimes(store.paths.config, new Date(), new Date(Date.now() + 5000))

    await store.refreshFromDisk({})
    assert.equal(store.getConfig().maxParallel, before, "an empty options object is a plain refresh")

    await store.refreshFromDisk({ force: true })
    assert.equal(store.getConfig().maxParallel, next, "options.force bypasses the debounce")
  })
})

describe("cat asset resources", () => {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  )

  test("URI helpers round-trip and reject traversal", () => {
    const { CAT_ASSET_RESOURCE_PREFIX, catAssetResourceUri, parseCatAssetResourceUri } = assetsModule
    assert.equal(CAT_ASSET_RESOURCE_PREFIX, "cli-team://asset/cat/")
    const uri = catAssetResourceUri("qoder:cli")
    assert.equal(uri, "cli-team://asset/cat/qoder%3Acli")
    assert.equal(parseCatAssetResourceUri(uri), "qoder:cli")
    assert.equal(parseCatAssetResourceUri("cli-team://asset/cat/../secret"), null)
    assert.equal(parseCatAssetResourceUri("cli-team://asset/cat/"), null)
    assert.equal(parseCatAssetResourceUri("cli-team://asset/avatar/x"), null)
  })

  test("readCatAssetResource returns bytes and enforces the data boundary", async (t) => {
    const store = new storeModule.Store(serverPathsFor(path.join(tmpRoot, "assets-store")))
    await store.init()
    t.after(() => store.releaseWriterLock())
    await mkdir(store.paths.assets, { recursive: true })
    await writeFile(path.join(store.paths.assets, "cat.png"), png)

    store.config.appearance.catAssets.qoder = "assets/cat.png"
    const resource = await assetsModule.readCatAssetResource(store, "qoder")
    assert.ok(resource)
    assert.equal(resource.mime, "image/png")
    assert.ok(resource.bytes.equals(png))
    assert.ok(resource.dataUrl.startsWith("data:image/png;base64,"))

    // Cached second read returns the same bytes.
    const again = await assetsModule.readCatAssetResource(store, "qoder")
    assert.ok(again.bytes.equals(png))

    store.config.appearance.catAssets.evil = path.join(tmpRoot, "outside.png")
    assert.equal(await assetsModule.readCatAssetResource(store, "evil"), null)

    store.config.appearance.catAssets.traversal = "../../outside.png"
    assert.equal(await assetsModule.readCatAssetResource(store, "traversal"), null)

    store.config.appearance.catAssets.missing = "assets/missing.png"
    assert.equal(await assetsModule.readCatAssetResource(store, "missing"), null)
  })

  test("buildSnapshotAssets only inlines data when explicitly asked", async (t) => {
    const store = new storeModule.Store(serverPathsFor(path.join(tmpRoot, "assets-inline")))
    await store.init()
    t.after(() => store.releaseWriterLock())
    await mkdir(store.paths.assets, { recursive: true })
    await writeFile(path.join(store.paths.assets, "cat.png"), png)
    store.config.appearance.catAssets.qoder = "assets/cat.png"

    const lazy = await assetsModule.buildSnapshotAssets(store)
    assert.deepEqual(lazy.cats, {})

    const inline = await assetsModule.buildSnapshotAssets(store, true)
    assert.ok(inline.cats.qoder.startsWith("data:image/png;base64,"))
  })
})

describe("parseCmdShim", { skip: process.platform !== "win32" }, () => {
  test("parses quoted and unquoted %~dp0 script paths without cmd.exe", async () => {
    const dir = path.join(tmpRoot, "shim-scripts")
    await mkdir(path.join(dir, "lib"), { recursive: true })
    await writeFile(path.join(dir, "lib", "cli.js"), "#!/usr/bin/env node\nconsole.log('ok')\n")
    const shim = path.join(dir, "tool.cmd")
    await writeFile(shim, '@echo off\r\nnode "%~dp0\\lib\\cli.js" %*\r\n')

    const parsed = await processModule.parseCmdShim(shim)
    assert.equal(parsed.file.toLowerCase(), process.execPath.toLowerCase())
    assert.deepEqual(parsed.prefixArgs, [path.join(dir, "lib", "cli.js")])

    const unquotedShim = path.join(dir, "unquoted.cmd")
    await writeFile(unquotedShim, "@echo off\r\nnode %~dp0\\lib\\cli.js %*\r\n")
    const unquoted = await processModule.parseCmdShim(unquotedShim)
    assert.deepEqual(unquoted.prefixArgs, [path.join(dir, "lib", "cli.js")])
  })

  test("parses unquoted %~dp0 native executables", async () => {
    const dir = path.join(tmpRoot, "shim-native")
    await mkdir(path.join(dir, "bin"), { recursive: true })
    const exe = path.join(dir, "bin", "tool.exe")
    await writeFile(exe, "MZ")
    const shim = path.join(dir, "native.cmd")
    await writeFile(shim, "@echo off\r\n%~dp0\\bin\\tool.exe %*\r\n")

    const parsed = await processModule.parseCmdShim(shim)
    assert.equal(parsed.file, exe)
    assert.deepEqual(parsed.prefixArgs, [])
  })

  test("caches by path and mtime:size and re-parses after a change", async () => {
    const dir = path.join(tmpRoot, "shim-cache")
    await mkdir(path.join(dir, "lib"), { recursive: true })
    await writeFile(path.join(dir, "lib", "a.js"), "#!/usr/bin/env node\n")
    await writeFile(path.join(dir, "lib", "b.js"), "#!/usr/bin/env node\n")
    const shim = path.join(dir, "cached.cmd")
    await writeFile(shim, '@echo off\r\nnode "%~dp0\\lib\\a.js" %*\r\n')
    // Pin an exact, ms-precision mtime so the cache stamp is restorable.
    const fixed = new Date(1_800_000_000_000)
    await utimes(shim, fixed, fixed)

    const before = await stat(shim)
    assert.equal(before.mtimeMs, fixed.getTime())
    const first = await processModule.parseCmdShim(shim)
    assert.deepEqual(first.prefixArgs, [path.join(dir, "lib", "a.js")])

    // Swap the target while restoring the exact mtime: a cache hit returns a.js.
    await writeFile(shim, '@echo off\r\nnode "%~dp0\\lib\\b.js" %*\r\n')
    await utimes(shim, fixed, fixed)
    const restored = await stat(shim)
    assert.equal(restored.mtimeMs, before.mtimeMs, "mtime must be restorable for this test")
    assert.equal(restored.size, before.size)
    const cached = await processModule.parseCmdShim(shim)
    assert.deepEqual(cached.prefixArgs, [path.join(dir, "lib", "a.js")], "unchanged shim uses the cache")

    // A real mtime change invalidates the entry.
    await utimes(shim, new Date(), new Date(Date.now() + 2000))
    const reparsed = await processModule.parseCmdShim(shim)
    assert.deepEqual(reparsed.prefixArgs, [path.join(dir, "lib", "b.js")])
  })
})

async function seedServerData(dataDir, taskCount) {
  const tasksDir = path.join(dataDir, "tasks")
  const logsDir = path.join(dataDir, "logs")
  await mkdir(tasksDir, { recursive: true })
  await mkdir(logsDir, { recursive: true })
  for (let index = 0; index < taskCount; index += 1) {
    const id = `mcp-${String(index).padStart(4, "0")}`
    const at = new Date(2026, 0, 1, 0, 0, index).toISOString()
    const task = {
      id,
      runId: "run-mcp",
      providerId: "qoder",
      providerName: "Qoder",
      title: `mcp task ${index}`,
      prompt: "p".repeat(400),
      mode: "read",
      model: "model",
      status: "succeeded",
      createdAt: at,
      startedAt: at,
      finishedAt: at,
      cwd: root,
      result: "r".repeat(200),
      progress: { phase: "done", label: "done" },
      events: [{ seq: 1, at, type: "raw", role: "system", text: "seed" }],
    }
    await writeFile(path.join(tasksDir, `${id}.json`), JSON.stringify(task))
    await writeFile(
      path.join(logsDir, `${id}.jsonl`),
      `${JSON.stringify({ seq: 1, at, type: "raw", role: "system", text: "seed" })}\n`,
    )
  }
}

function createRpcClient(child) {
  let buffer = ""
  let nextId = 1
  const pending = new Map()
  const arrivals = []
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
      arrivals.push({ id: message.id, at: performance.now() })
      const waiter = pending.get(message.id)
      if (!waiter) continue
      pending.delete(message.id)
      waiter(message)
    }
  })
  return {
    arrivals,
    send(method, params) {
      const id = nextId++
      const started = performance.now()
      const promise = new Promise((resolve, reject) => {
        pending.set(id, (message) => {
          if (message.error) reject(new Error(`${method} failed: ${message.error.message}`))
          else resolve({ id, result: message.result, ms: performance.now() - started })
        })
      })
      return { id, line: `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, promise }
    },
  }
}

describe("startup handshake over stdio", () => {
  test("initialize answers without waiting for background work and handles a same-chunk tools/call", { timeout: 30000 }, async () => {
    const dataDir = path.join(tmpRoot, "mcp-data")
    await seedServerData(dataDir, 120)
    const serverPath = path.join(root, "dist", "server.mjs")
    await stat(serverPath).catch(() => {
      const built = spawnSync(process.execPath, [path.join(root, "scripts", "build.mjs")], {
        cwd: root,
        stdio: "ignore",
      })
      assert.equal(built.status, 0, "dist build failed")
    })

    const child = spawn(process.execPath, [serverPath], {
      cwd: root,
      env: { ...process.env, CLI_TEAM_DATA_DIR: dataDir, CLI_TEAM_PLUGIN_ROOT: root, NO_COLOR: "1" },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    })
    const client = createRpcClient(child)
    try {
      const ping = client.send("ping", {})
      const initialize = client.send("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "perf-0130", version: "0" },
      })
      const snapshot = client.send("tools/call", { name: "team_snapshot", arguments: {} })
      // One chunk: all three requests must be parsed and dispatched in order.
      const wroteAt = performance.now()
      child.stdin.write(ping.line + initialize.line + snapshot.line)

      const [pingResult, initResult, snapshotResult] = await Promise.all([
        ping.promise,
        initialize.promise,
        snapshot.promise,
      ])
      assert.deepEqual(pingResult.result, {})
      assert.equal(initResult.result.serverInfo.name, "cli-team-console")

      const tasks = snapshotResult.result.structuredContent.tasks
      assert.ok(Array.isArray(tasks))
      assert.equal(tasks.length, 100, "snapshot caps the task list at 100")
      assert.equal(typeof snapshotResult.result.structuredContent.revision, "number")

      // ping is answered while initialize's disk init is still pending.
      const pingArrival = client.arrivals.find((item) => item.id === ping.id)
      const initArrival = client.arrivals.find((item) => item.id === initialize.id)
      assert.ok(pingArrival.at <= initArrival.at, "ping must not wait behind initialize")
      assert.ok(
        initArrival.at - wroteAt < 2500,
        `initialize took ${Math.round(initArrival.at - wroteAt)}ms; it must not wait for the 1.5s health probe`,
      )
    } finally {
      child.stdin.end()
      const killTimer = setTimeout(() => child.kill("SIGKILL"), 5000)
      killTimer.unref()
      await new Promise((resolve) => child.once("close", resolve))
      clearTimeout(killTimer)
    }
  })
})
