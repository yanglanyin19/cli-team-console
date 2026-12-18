/**
 * 0.14.0 Step 2A：并发守卫纯函数、Store 进程归属写锁与并发配置单元测试。
 * 通过 esbuild 即时打包 TypeScript 源码，不依赖 dist 产物。
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, describe, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

let tmpRoot
let guard
let storeModule
let configModule
let pathsModule

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), "cli-team-concurrency-guard-"))
  const outDir = path.join(tmpRoot, "modules")
  await mkdir(outDir, { recursive: true })
  const { build } = await import("esbuild")
  // 让 esbuild 只在内存中生成产物，再由 Node 写入临时目录。
  const bundle = await build({
    entryPoints: [
      path.join(root, "src/server/concurrency-guard.ts"),
      path.join(root, "src/server/store.ts"),
      path.join(root, "src/server/config.ts"),
      path.join(root, "src/server/paths.ts"),
    ],
    outdir: outDir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    write: false,
    logLevel: "silent",
  })
  for (const file of bundle.outputFiles) await writeFile(file.path, file.contents)
  guard = await import(pathToFileURL(path.join(outDir, "concurrency-guard.mjs")).href)
  storeModule = await import(pathToFileURL(path.join(outDir, "store.mjs")).href)
  configModule = await import(pathToFileURL(path.join(outDir, "config.mjs")).href)
  pathsModule = await import(pathToFileURL(path.join(outDir, "paths.mjs")).href)
})

after(async () => {
  if (tmpRoot) {
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }).catch(() => undefined)
  }
})

/** 故意省略 writerLock，覆盖旧 mock paths 的兼容回退。 */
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

async function makeDataDir(name) {
  const dir = path.join(tmpRoot, name)
  await mkdir(path.join(dir, "tasks"), { recursive: true })
  await mkdir(path.join(dir, "logs"), { recursive: true })
  await mkdir(path.join(dir, "tmp"), { recursive: true })
  return dir
}

function makeTask(overrides = {}) {
  return {
    id: "task-1",
    runId: "run-1",
    providerId: "qoder",
    providerName: "Qoder",
    title: "orphan",
    prompt: "prompt",
    mode: "read",
    model: "model",
    status: "running",
    createdAt: new Date().toISOString(),
    cwd: root,
    dependsOn: [],
    executionMode: "parallel",
    attempt: 1,
    progress: { phase: "queued", label: "" },
    events: [],
    ...overrides,
  }
}

async function writeTask(dir, task) {
  await writeFile(path.join(dir, "tasks", `${task.id}.json`), `${JSON.stringify(task, null, 2)}\n`)
}

async function readTask(dir, id) {
  return JSON.parse(await readFile(path.join(dir, "tasks", `${id}.json`), "utf8"))
}

async function writeLock(dir, record) {
  await writeFile(path.join(dir, "writer.lock.json"), `${JSON.stringify(record, null, 2)}\n`)
}

async function readLock(dir) {
  return JSON.parse(await readFile(path.join(dir, "writer.lock.json"), "utf8"))
}

/**
 * Spawn a real, live foreign process and report its OS start time in the same
 * shape process-identity produces (`Date.now() - process.uptime() * 1000`).
 * The 0.22.0 writer lock compares (pid, pidStartTime), so a lock owned by
 * "another process" must belong to a different live PID with a matching start.
 */
function spawnForeignProcess() {
  const script = [
    "process.stdout.write(JSON.stringify({",
    "  pid: process.pid,",
    "  pidStartTime: new Date(Date.now() - process.uptime() * 1000).toISOString(),",
    "}) + '\\n')",
    "setInterval(() => {}, 1000)",
  ].join("\n")
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    })
    let buffer = ""
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill() } catch { /* ignore */ }
      reject(new Error("foreign process did not report identity in time"))
    }, 10_000)
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk) => {
      if (settled) return
      buffer += chunk
      const newline = buffer.indexOf("\n")
      if (newline < 0) return
      settled = true
      clearTimeout(timer)
      try {
        const identity = JSON.parse(buffer.slice(0, newline))
        resolve({ child, pid: identity.pid, pidStartTime: identity.pidStartTime })
      } catch (error) {
        try { child.kill() } catch { /* ignore */ }
        reject(error)
      }
    })
    child.once("error", (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
  })
}

async function stopForeignProcess(child) {
  if (!child || child.exitCode !== null) return
  const exited = new Promise((resolve) => child.once("close", resolve))
  try { child.kill() } catch { /* ignore */ }
  let timer
  await Promise.race([exited, new Promise((resolve) => { timer = setTimeout(resolve, 3000); timer.unref?.() })])
  clearTimeout(timer)
  if (child.exitCode === null) {
    try { child.kill("SIGKILL") } catch { /* ignore */ }
  }
}

describe("concurrency-guard 纯函数", () => {
  test("isPidAlive：活进程 true，不存在 PID 与非正整数 false", () => {
    assert.equal(guard.isPidAlive(process.pid), true)
    assert.equal(guard.isPidAlive(999999999), false)
    assert.equal(guard.isPidAlive(0), false)
    assert.equal(guard.isPidAlive(-1), false)
  })

  test("detectScopeOverlaps：识别同路径与前缀重叠，统一 Windows/POSIX 分隔符", () => {
    const overlaps = guard.detectScopeOverlaps([
      { id: "a", title: "A", mode: "edit", scopePaths: ["./src/server/"] },
      { id: "b", title: "B", mode: "edit", scopePaths: ["src/server\\tasks.ts"] },
      { id: "c", title: "C", mode: "read", scopePaths: ["src/server"] },
      { id: "d", title: "D", mode: "edit", scopePaths: [] },
      { id: "e", title: "E", mode: "edit", scopePaths: ["docs/README.md"] },
      { id: "f", title: "F", mode: "edit", scopePaths: ["DOCS/readme.md"] },
    ])
    assert.equal(overlaps.length, 2)
    const ab = overlaps.find((o) => o.taskAId === "a" && o.taskBId === "b")
    assert.ok(ab)
    assert.deepEqual(ab.overlappingPaths, ["src/server/tasks.ts"])
    const ef = overlaps.find((o) => o.taskAId === "e" && o.taskBId === "f")
    assert.ok(ef)
    assert.deepEqual(ef.overlappingPaths, ["docs/readme.md"])
    assert.equal(
      overlaps.some((o) => [o.taskAId, o.taskBId].some((id) => id === "c" || id === "d")),
      false,
    )
  })

  test("detectCrossModifiedFiles：提取兄弟任务交叉文件并排除自身", () => {
    const hits = guard.detectCrossModifiedFiles("self", ["src/server/store.ts", "src/SERVER/paths.ts"], [
      { id: "self", title: "self", modifiedFiles: ["src/server/store.ts"] },
      { id: "p1", title: "P1", modifiedFiles: ["src/server\\store.ts", "docs/README.md"] },
      { id: "p2", title: "P2", modifiedFiles: ["./src/server/paths.ts"] },
      { id: "p3", title: "P3", modifiedFiles: [] },
      { id: "p4", title: "P4" },
    ])
    assert.equal(hits.length, 2)
    assert.deepEqual(hits[0], { peerTaskId: "p1", peerTitle: "P1", files: ["src/server/store.ts"] })
    assert.deepEqual(hits[1], { peerTaskId: "p2", peerTitle: "P2", files: ["src/server/paths.ts"] })
  })
})

describe("Store 进程归属写锁", () => {
  test("serverPaths(): writerLock 指向 data/writer.lock.json", () => {
    const paths = pathsModule.serverPaths()
    assert.equal(paths.writerLock, path.join(pathsModule.dataDir(), "writer.lock.json"))
  })

  test("他进程活跃锁：实例只读降级，不覆写锁、不回收在跑任务", { timeout: 30_000 }, async () => {
    const dir = await makeDataDir("foreign-lock")
    await writeTask(dir, makeTask({ id: "orphan-1" }))
    const foreign = await spawnForeignProcess()
    try {
      await writeLock(dir, { pid: foreign.pid, pidStartTime: foreign.pidStartTime, startedAt: foreign.pidStartTime })

      const store = new storeModule.Store(serverPathsFor(dir))
      await store.init()

      assert.equal(store.isReadOnly(), true)
      assert.match(store.readOnlyReasonText(), /只读/)
      assert.throws(() => store.assertWritable(), /只读/)
      assert.equal(store.getTask("orphan-1").status, "running")
      assert.equal((await readTask(dir, "orphan-1")).status, "running")
      assert.equal((await readLock(dir)).pid, foreign.pid)
      assert.equal((await readLock(dir)).pidStartTime, foreign.pidStartTime)
      // 只读实例不释放不属于自己的锁。
      await store.releaseWriterLock()
      assert.equal((await readLock(dir)).pid, foreign.pid)
      assert.equal((await readLock(dir)).pidStartTime, foreign.pidStartTime)
    } finally {
      await stopForeignProcess(foreign.child)
    }
  })

  test("同 PID 但 pidStartTime 不一致（PID 复用）：旧前提已废止，0.22.0 接管旧锁并回收孤儿任务", async () => {
    const dir = await makeDataDir("recycled-pid")
    await writeTask(dir, makeTask({ id: "orphan-recycled" }))
    const staleStart = "2000-01-01T00:00:00.000Z"
    // 旧用例把「pid=当前进程 + 任意 pidStartTime」当作他进程活跃锁；
    // 0.22.0 (V13) 起同 PID 不同启动时间代表 PID 已被复用，锁属于陈旧锁。
    await writeLock(dir, { pid: process.pid, pidStartTime: staleStart, startedAt: staleStart })

    const store = new storeModule.Store(serverPathsFor(dir))
    try {
      await store.init()
      assert.equal(store.isReadOnly(), false, "recycled PID lock must be taken over")
      assert.equal(store.getTask("orphan-recycled").status, "interrupted")
      await store.flushAll()
      assert.equal((await readTask(dir, "orphan-recycled")).status, "interrupted")
      const lock = await readLock(dir)
      assert.equal(lock.pid, process.pid)
      assert.equal(typeof lock.pidStartTime, "string")
      assert.notEqual(lock.pidStartTime, staleStart)
    } finally {
      await store.releaseWriterLock()
    }
  })

  test("死 PID 锁：正常接管、回收孤儿任务并释放自身锁", async () => {
    const dir = await makeDataDir("dead-lock")
    await writeTask(dir, makeTask({ id: "orphan-2" }))
    await writeLock(dir, { pid: 999999999, pidStartTime: "2000-01-01T00:00:00.000Z", startedAt: "2000-01-01T00:00:00.000Z" })

    const store = new storeModule.Store(serverPathsFor(dir))
    await store.init()
    assert.equal(store.isReadOnly(), false)
    assert.equal(store.getTask("orphan-2").status, "interrupted")
    await store.flushAll()
    assert.equal((await readTask(dir, "orphan-2")).status, "interrupted")
    const lock = await readLock(dir)
    assert.equal(lock.pid, process.pid)
    assert.equal(typeof lock.pidStartTime, "string")
    await store.releaseWriterLock()
    await assert.rejects(readLock(dir), { code: "ENOENT" })
  })

  test("无锁：接管并回收孤儿任务，归属字段在归一化中保留", async () => {
    const dir = await makeDataDir("no-lock")
    const foreignStart = "2000-01-01T00:00:00.000Z"
    await writeTask(dir, makeTask({
      id: "foreign-owned",
      ownerPid: process.pid,
      ownerStartTime: foreignStart,
      instanceNumber: 7,
      scopePaths: ["src/server/"],
      modifiedFiles: ["src/server/store.ts"],
      crossModifiedFiles: ["src/server/config.ts"],
    }))
    const store = new storeModule.Store(serverPathsFor(dir))
    await store.init()

    assert.equal(store.isReadOnly(), false)
    const task = store.getTask("foreign-owned")
    // owner 仍存活：即使处于写实例，也绝不误杀他进程任务。
    assert.equal(task.status, "running")
    assert.equal(task.ownerStartTime, foreignStart)
    assert.equal(task.instanceNumber, 7)
    assert.deepEqual(task.scopePaths, ["src/server/"])
    assert.deepEqual(task.modifiedFiles, ["src/server/store.ts"])
    assert.deepEqual(task.crossModifiedFiles, ["src/server/config.ts"])
    await store.flushAll()
    assert.equal((await readTask(dir, "foreign-owned")).status, "running")
    await store.releaseWriterLock()
  })

  test("无归属字段的无锁孤儿任务被正常回收", async () => {
    const dir = await makeDataDir("plain-orphan")
    await writeTask(dir, makeTask({ id: "plain-1" }))
    const store = new storeModule.Store(serverPathsFor(dir))
    await store.init()
    assert.equal(store.isReadOnly(), false)
    assert.equal(store.getTask("plain-1").status, "interrupted")
    await store.flushAll()
    assert.equal((await readTask(dir, "plain-1")).status, "interrupted")
    await store.releaseWriterLock()
  })
})

describe("并发配置", () => {
  test("normalizeConfig / applyConfigPatch 支持 maxParallel 至 32 与 maxParallelPerProvider 1..16", () => {
    const base = configModule.defaultConfig()
    assert.equal(base.maxParallelPerProvider, 2)

    const normalized = configModule.normalizeConfig({ maxParallel: 99, maxParallelPerProvider: 99 })
    assert.equal(normalized.maxParallel, configModule.MAX_GLOBAL_PARALLEL)
    assert.equal(normalized.maxParallelPerProvider, configModule.MAX_PER_PROVIDER_PARALLEL)
    assert.equal(configModule.normalizeConfig(null).maxParallelPerProvider, 2)
    assert.equal(configModule.normalizeConfig({ maxParallelPerProvider: 0 }).maxParallelPerProvider, 1)

    const patched = configModule.applyConfigPatch(base, { maxParallel: 32, maxParallelPerProvider: 16 })
    assert.equal(patched.maxParallel, 32)
    assert.equal(patched.maxParallelPerProvider, 16)
    assert.throws(() => configModule.applyConfigPatch(base, { maxParallelPerProvider: 17 }))
    assert.throws(() => configModule.applyConfigPatch(base, { maxParallelPerProvider: "3" }))
  })
})
