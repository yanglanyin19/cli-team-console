/**
 * Phase 2 B (0.24.0) narrow performance/correctness tests.
 *
 * Covers:
 *  - compact single-line task JSON writes (and legacy pretty JSON read compat);
 *  - `<data>/tasks-index.json` generation, fast-path hit, dirty-directory
 *    rebuild and corrupt-file fallback;
 *  - per-task frozen wire fragment cache: same revision reuses the object
 *    reference, a revision bump invalidates it;
 *  - `team_snapshot` compact text summary stays < 200 bytes;
 *  - the opencode adapter emits `--server <url>` when a daemon lease is passed.
 */
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, describe, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build, stop } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
let tmpRoot
let mod
let opencodeModule

function pathsFor(dataDir) {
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
    auditDir: path.join(dataDir, "audit"),
    approvalAudit: path.join(dataDir, "audit", "approvals.jsonl"),
    mergeAudit: path.join(dataDir, "audit", "merges.jsonl"),
    writerLock: path.join(dataDir, "writer.lock.json"),
    tmp: path.join(dataDir, "tmp"),
  }
}

function makeTask(id, overrides = {}) {
  const at = overrides.createdAt ?? "2026-12-21T00:00:00.000Z"
  return {
    id,
    runId: "run-1",
    providerId: "qoder",
    providerName: "Qoder CLI",
    title: `Task ${id}`,
    prompt: "hello world",
    mode: "read",
    model: "",
    status: "succeeded",
    createdAt: at,
    cwd: root,
    resumeMode: "none",
    skillIds: [],
    injectedSkills: [],
    events: [],
    dependsOn: [],
    executionMode: "standalone",
    attempt: 1,
    progress: { phase: "done", label: "完成" },
    ...overrides,
  }
}

async function newStore(name) {
  const dataDir = path.join(tmpRoot, `${name}-data`)
  const store = new mod.Store(pathsFor(dataDir))
  await store.init()
  return { store, dataDir, paths: pathsFor(dataDir) }
}

before(async () => {
  const { build: esbuildBuild } = await import("esbuild")
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), "ctc-perf-p2b-"))
  const outfile = path.join(tmpRoot, "bundle.mjs")
  await esbuildBuild({
    stdin: {
      contents: [
        `export { Store } from ${JSON.stringify(path.join(root, "src/server/store.ts"))};`,
        `export { TaskManager } from ${JSON.stringify(path.join(root, "src/server/tasks.ts"))};`,
        `export { HealthService } from ${JSON.stringify(path.join(root, "src/server/health.ts"))};`,
        `export { callTool } from ${JSON.stringify(path.join(root, "src/server/tools.ts"))};`,
      ].join("\n"),
      resolveDir: root,
      loader: "ts",
    },
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    logLevel: "silent",
  })
  mod = await import(pathToFileURL(outfile).href)

  const adapterOut = path.join(tmpRoot, "opencode-adapter.mjs")
  await esbuildBuild({
    entryPoints: [path.join(root, "src/providers/opencode/index.ts")],
    outfile: adapterOut,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    logLevel: "silent",
  })
  opencodeModule = await import(pathToFileURL(adapterOut).href)
})

after(async () => {
  await stop()
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 }).catch(() => undefined)
})

describe("compact single-line JSON + legacy read compat", () => {
  test("new writes are compact single-line; legacy pretty JSON still reads back", async () => {
    const dataDir = path.join(tmpRoot, "compact-data")
    const tasksDir = path.join(dataDir, "tasks")
    await mkdir(tasksDir, { recursive: true })
    // Legacy formatted JSON (2-space indent) written directly to disk.
    const legacy = makeTask("legacy-fmt")
    await writeFile(path.join(tasksDir, "legacy-fmt.json"), `${JSON.stringify(legacy, null, 2)}\n`, "utf8")

    const store = new mod.Store(pathsFor(dataDir))
    await store.init()
    try {
      // Legacy formatted file must still parse into a usable task.
      const readBack = store.getTask("legacy-fmt")
      assert.ok(readBack && readBack.id === "legacy-fmt", "legacy pretty JSON must be read back")

      store.addTask(makeTask("compact-1"))
      await store.flushAll()
      const raw = await readFile(path.join(tasksDir, "compact-1.json"), "utf8")
      const bodyLines = raw.replace(/\r\n/g, "\n").trimEnd().split("\n")
      assert.equal(bodyLines.length, 1, `compact JSON must be a single line, got ${bodyLines.length}`)
      assert.equal(raw.includes("\n  "), false, "compact JSON must not contain indented lines")
      const parsed = JSON.parse(raw)
      assert.equal(parsed.id, "compact-1")
    } finally {
      await store.releaseWriterLock()
    }
  })
})

describe("tasks-index.json generation / hit / rebuild / corrupt fallback", () => {
  test("builds index, hits a valid index, rebuilds on a dirty dir, and recovers from corruption", async () => {
    const dataDir = path.join(tmpRoot, "idx-data")
    const tasksDir = path.join(dataDir, "tasks")
    await mkdir(tasksDir, { recursive: true })
    const indexPath = path.join(dataDir, "tasks-index.json")
    for (let i = 0; i < 3; i += 1) {
      await writeFile(path.join(tasksDir, `idx-${i}.json`), JSON.stringify(makeTask(`idx-${i}`)), "utf8")
    }

    // 1) Generation (missing index -> rebuild + write).
    const storeA = new mod.Store(pathsFor(dataDir))
    await storeA.init()
    const indexA = JSON.parse(await readFile(indexPath, "utf8"))
    assert.equal(indexA.version, 2)
    assert.equal(typeof indexA.dirMtimeMs, "number")
    assert.equal(indexA.entries.length, 3, "index must contain every task file")
    assert.equal(storeA.getTasksIndexRebuildCount(), 1, "first init builds the index")
    assert.equal(storeA.getTasksIndexHitCount(), 0)
    const entry = indexA.entries.find((item) => item.id === "idx-0")
    assert.ok(entry, "entry for idx-0 exists")
    assert.ok(JSON.stringify(entry).length < 520, `single entry must stay < 520B with Index v2 stamps: ${JSON.stringify(entry)}`)
    for (const field of ["runId", "providerId", "providerName", "title", "mode", "model", "status", "createdAt", "cwd", "attempt", "executionMode", "dependsOn", "taskRevision", "eventCount", "lastSeq", "fileMtimeMs", "fileSize"]) {
      assert.ok(field in entry, `entry must include ${field}`)
    }
    await storeA.releaseWriterLock()
    const stampBefore = (await stat(indexPath)).mtimeMs

    // 2) Hit (unchanged dir -> no rebuild, index file not rewritten).
    await new Promise((resolve) => setTimeout(resolve, 30))
    const storeB = new mod.Store(pathsFor(dataDir))
    await storeB.init()
    try {
      assert.equal(storeB.getTasksIndexHitCount(), 1, "valid index is a hit on re-init")
      assert.equal(storeB.getTasksIndexRebuildCount(), 0, "hit must not rebuild")
      const stampAfter = (await stat(indexPath)).mtimeMs
      assert.equal(stampAfter, stampBefore, "index file must not be rewritten on a hit")
    } finally {
      await storeB.releaseWriterLock()
    }

    // 3) Dirty directory (add a task file -> mtime + count change -> rebuild).
    await writeFile(path.join(tasksDir, "idx-3.json"), JSON.stringify(makeTask("idx-3")), "utf8")
    const storeC = new mod.Store(pathsFor(dataDir))
    await storeC.init()
    try {
      assert.equal(storeC.getTasksIndexRebuildCount(), 1, "dirty dir must rebuild the index")
      const indexC = JSON.parse(await readFile(indexPath, "utf8"))
      assert.equal(indexC.entries.length, 4, "rebuilt index reflects the new file")
    } finally {
      await storeC.releaseWriterLock()
    }

    // 4) Corruption fallback (invalid JSON -> full scan + atomic rebuild, no throw).
    await writeFile(indexPath, "{ this is not valid json", "utf8")
    const storeD = new mod.Store(pathsFor(dataDir))
    await storeD.init()
    try {
      assert.equal(storeD.getTasksIndexRebuildCount(), 1, "corrupt index falls back and rebuilds")
      const indexD = JSON.parse(await readFile(indexPath, "utf8"))
      assert.equal(indexD.version, 2, "rebuilt index is valid again")
      assert.equal(indexD.entries.length, 4)
    } finally {
      await storeD.releaseWriterLock()
    }
  })
})

describe("per-task frozen wire fragment cache", () => {
  test("reuses the frozen object for an unchanged revision and invalidates on change", async () => {
    const { store } = await newStore("frozen")
    try {
      store.addTask(makeTask("term-1"))
      store.addTask(makeTask("run-1", { status: "running" }))
      const terminal = store.getTask("term-1")
      const first = store.frozenPublicTask(terminal, 80, true)
      const second = store.frozenPublicTask(store.getTask("term-1"), 80, true)
      assert.equal(first, second, "unchanged revision must return the same cached object reference")
      assert.equal(Object.isFrozen(first), true, "cached terminal fragment must be frozen")

      const before = store.taskRevision("term-1")
      await store.updateTask("term-1", (task) => {
        task.title = "renamed-title"
      })
      assert.notEqual(store.taskRevision("term-1"), before, "updateTask bumps revision")
      const changed = store.frozenPublicTask(store.getTask("term-1"), 80, true)
      assert.notEqual(changed, first, "changed revision must invalidate the cache")
      assert.equal(changed.title, "renamed-title", "fresh fragment reflects the new title")

      const running = store.getTask("run-1")
      const r1 = store.frozenPublicTask(running, 80, true)
      const r2 = store.frozenPublicTask(store.getTask("run-1"), 80, true)
      assert.notEqual(r1, r2, "non-terminal tasks are not cached (fresh projection each call)")
      assert.equal(Object.isFrozen(r1), false, "non-terminal projection is not frozen")
    } finally {
      await store.releaseWriterLock()
    }
  })
})

describe("team_snapshot compact text summary", () => {
  test("snapshotText stays < 200 bytes", async () => {
    const dataDir = path.join(tmpRoot, "snap-data")
    const store = new mod.Store(pathsFor(dataDir))
    await store.init()
    try {
      store.addTask(makeTask("snap-1", { status: "running" }))
      store.addTask(makeTask("snap-2", { status: "succeeded" }))
      const health = new mod.HealthService(store)
      const manager = new mod.TaskManager(store, health)
      const result = await mod.callTool(
        "team_snapshot",
        {},
        { cwd: root, additionalDirectories: [root] },
        { store, tasks: manager, health },
      )
      const text = result.content[0].text
      const bytes = Buffer.byteLength(text, "utf8")
      assert.ok(bytes < 200, `snapshotText must stay < 200 bytes, got ${bytes}: ${text}`)
      assert.match(text, /团队快照 revision=\d+, tasks=2, active=1, runs=0/)
      assert.equal(result.structuredContent.tasks.length, 2, "structured content still carries tasks")
    } finally {
      await store.releaseWriterLock()
    }
  })
})

describe("opencode adapter daemon pool wiring", () => {
  const baseProvider = { executable: "opencode", opencodeStandalone: false }
  const baseInput = {
    prompt: "hi",
    mode: "read",
    model: "",
    addDirs: [],
    pluginDirs: [],
  }

  test("passes --server <url> when a daemon lease url is provided", () => {
    const invocation = opencodeModule.buildOpenCode({
      ...baseInput,
      provider: baseProvider,
      opencodeServerUrl: "http://127.0.0.1:4321",
    })
    const idx = invocation.args.indexOf("--server")
    assert.ok(idx >= 0, `expected --server in ${JSON.stringify(invocation.args)}`)
    assert.equal(invocation.args[idx + 1], "http://127.0.0.1:4321")
    assert.equal(invocation.args.includes("--standalone"), false, "must not pass --standalone when using --server")
  })

  test("standalone mode ignores the lease url and keeps --standalone", () => {
    const invocation = opencodeModule.buildOpenCode({
      ...baseInput,
      provider: { executable: "opencode", opencodeStandalone: true },
      opencodeServerUrl: "http://127.0.0.1:4321",
    })
    assert.ok(invocation.args.includes("--standalone"), "standalone wins over a lease url")
    assert.equal(invocation.args.includes("--server"), false)
  })

  test("no lease url and non-standalone emits neither flag", () => {
    const invocation = opencodeModule.buildOpenCode({ ...baseInput, provider: baseProvider })
    assert.equal(invocation.args.includes("--server"), false)
    assert.equal(invocation.args.includes("--standalone"), false)
  })
})
