import assert from "node:assert/strict"
import fs from "node:fs"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build, stop } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
let tmpRoot
const mods = {}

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
    prompt: "hello",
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

async function bundleMod(name, entry) {
  const outfile = path.join(tmpRoot, `${name}.mjs`)
  await build({
    entryPoints: [path.join(root, entry)],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    packages: "external",
  })
  return import(pathToFileURL(outfile).href)
}

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), "cli-team-v023-store-"))
  mods.store = await bundleMod("store", "src/server/store.ts")
  mods.processIdentity = await bundleMod("process-identity", "src/server/process-identity.ts")
  mods.paths = await bundleMod("paths", "src/server/paths.ts")
  mods.tasks = await bundleMod("tasks", "src/server/tasks.ts")
  mods.features = await bundleMod("features", "src/shared/features.ts")
  mods.bench = await import(pathToFileURL(path.join(root, "scripts/bench.mjs")).href)
})

after(async () => {
  await stop()
  await rm(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }).catch(() => undefined)
})

// ---- F06: >200 task listCache fast path -----------------------------------

test("F06: listTasks keeps listCache warm when >200 tasks exist (evictedIds path)", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpRoot, "f06-cache-"))
  t.after(() => rm(dataDir, { recursive: true, force: true }).catch(() => undefined))
  const paths = pathsFor(dataDir)
  const store = new mods.store.Store(paths)
  await store.init()
  try {
    const total = 230
    for (let i = 0; i < total; i += 1) {
      const id = `t-${String(i).padStart(3, "0")}`
      const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString()
      const task = makeTask(id, { createdAt })
      await writeFile(path.join(paths.tasks, `${id}.json`), JSON.stringify(task), "utf8")
    }
    const reloaded = new mods.store.Store(paths)
    await reloaded.init()
    try {
      assert.equal(reloaded.getResidentTaskCount(), 200)
      const first = reloaded.listTasks()
      assert.equal(first.length, total)

      // Unchanged second call must return the cached array reference with no extra disk reads.
      const origReadFileSync = fs.readFileSync
      let taskReads = 0
      fs.readFileSync = (...args) => {
        if (typeof args[0] === "string" && args[0].includes(`${path.sep}tasks${path.sep}`)) {
          taskReads += 1
        }
        return origReadFileSync.apply(fs, args)
      }
      try {
        const second = reloaded.listTasks()
        assert.equal(second, first, "listTasks must reuse listCache even with evictedIds > 0")
        assert.equal(taskReads, 0, "cached listTasks must not re-read evicted task files")
      } finally {
        fs.readFileSync = origReadFileSync
      }
    } finally {
      await reloaded.releaseWriterLock()
    }
  } finally {
    await store.releaseWriterLock()
  }
})

// ---- F06: flushAllSync no-op for settled tasks ----------------------------

test("F06: flushAllSync does not rewrite settled old tasks to .crash2.tmp", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpRoot, "f06-flush-"))
  t.after(() => rm(dataDir, { recursive: true, force: true }).catch(() => undefined))
  const paths = pathsFor(dataDir)
  const store = new mods.store.Store(paths)
  await store.init()
  try {
    const task = makeTask("settled-1")
    store.addTask(task)
    await store.flushAll()
    const file = path.join(paths.tasks, "settled-1.json")
    const beforeStat = await stat(file)

    // Small pause so any accidental rewrite would change mtime.
    await new Promise((r) => setTimeout(r, 40))

    let crash2Writes = 0
    const origRenameSync = fs.renameSync
    fs.renameSync = (from, to) => {
      if (typeof from === "string" && from.includes(".crash2.tmp")) crash2Writes += 1
      return origRenameSync.call(fs, from, to)
    }
    try {
      store.flushAllSync()
    } finally {
      fs.renameSync = origRenameSync
    }
    assert.equal(crash2Writes, 0, "settled task must not be rewritten to .crash2.tmp")
    const afterStat = await stat(file)
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs, "settled task file must stay untouched")
  } finally {
    await store.releaseWriterLock()
  }
})

// ---- D6: 4MB rotation + 256KB tail read + fail-closed ---------------------

test("D6: audit logs rotate at 4MB retaining .1.jsonl, read 256KB tail, and fail closed", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpRoot, "d6-audit-"))
  t.after(() => rm(dataDir, { recursive: true, force: true }).catch(() => undefined))
  const paths = pathsFor(dataDir)
  assert.equal(mods.store.AUDIT_LOG_MAX_BYTES, 4 * 1024 * 1024)
  assert.equal(mods.store.AUDIT_LOG_TAIL_BYTES, 256 * 1024)
  assert.equal(mods.store.auditArchivePath(paths.approvalAudit), path.join(paths.auditDir, "approvals.1.jsonl"))
  assert.equal(mods.store.auditArchivePath(paths.mergeAudit), path.join(paths.auditDir, "merges.1.jsonl"))

  const store = new mods.store.Store(paths)
  await store.init()
  try {
    // Write a ~4MB-10B approvals.jsonl, then append one more record to trigger rotation.
    const approvalArchive = path.join(paths.auditDir, "approvals.1.jsonl")
    const seedLine = `${JSON.stringify({ seq: 0, pad: "a".repeat(200) })}\n`
    const repeats = Math.floor((4 * 1024 * 1024 - 10) / Buffer.byteLength(seedLine, "utf8"))
    await writeFile(paths.approvalAudit, seedLine.repeat(repeats), "utf8")
    await store.appendApprovalAudit({ seq: 1, taskId: "t-rot", decision: "allow" })
    const archInfo = await stat(approvalArchive)
    assert.ok(archInfo.size > 3 * 1024 * 1024, "archive .1.jsonl must retain rotated content")
    const curRecords = await store.listApprovalAudits()
    assert.deepEqual(curRecords.map((r) => r.seq), [1])

    // Merge audit rotation + 256KB tail read check.
    const mergeArchive = path.join(paths.auditDir, "merges.1.jsonl")
    await writeFile(paths.mergeAudit, seedLine.repeat(repeats), "utf8")
    await store.appendMergeAudit({ seq: 42, action: "merge_apply_start" })
    assert.ok((await stat(mergeArchive)).size > 3 * 1024 * 1024)
    assert.deepEqual((await store.listMergeAudits()).map((r) => r.seq), [42])

    // Tail read >256KB drops head and keeps valid tail JSON lines.
    const bigAudit = path.join(dataDir, "big.jsonl")
    const head = `${JSON.stringify({ marker: "HEAD_SENTINEL", pad: "x".repeat(100) })}\n`
    const filler = `${JSON.stringify({ marker: "MID", pad: "m".repeat(120) })}\n`.repeat(2200)
    const tail = `${JSON.stringify({ marker: "TAIL_SENTINEL" })}\n`
    await writeFile(bigAudit, head + filler + tail, "utf8")
    const tailText = await mods.store.readAuditJsonlTail(bigAudit)
    assert.ok(Buffer.byteLength(tailText, "utf8") <= 256 * 1024)
    assert.equal(tailText.includes("HEAD_SENTINEL"), false)
    assert.ok(tailText.includes("TAIL_SENTINEL"))

    // Fail-closed: directory target must reject on both approval and merge audits.
    const badStore = new mods.store.Store({ ...paths, approvalAudit: dataDir, mergeAudit: dataDir })
    await assert.rejects(() => badStore.appendApprovalAudit({ seq: 99 }))
    await assert.rejects(() => badStore.appendMergeAudit({ seq: 99 }))

    // Fail-closed: direct appendAuditJsonlRotating throws if rename fails (e.g. target is non-empty dir).
    const blockedTarget = path.join(dataDir, "blocked.jsonl")
    const blockedArchive = path.join(dataDir, "blocked.1.jsonl")
    await writeFile(blockedTarget, "x".repeat(100), "utf8")
    await fs.promises.mkdir(blockedArchive, { recursive: true })
    await assert.rejects(() => mods.store.appendAuditJsonlRotating(blockedTarget, '{"ok":true}\n', 50))
  } finally {
    await store.releaseWriterLock()
  }
})

// ---- F08: darwin start-time parser ----------------------------------------

test("F08: parseDarwinPsLstart parses valid macOS ps output and rejects invalid inputs", () => {
  const parsed = mods.processIdentity.parseDarwinPsLstart("Mon Dec 21 20:53:16 2026")
  assert.ok(parsed && !Number.isNaN(Date.parse(parsed)))
  const expectedLocal = new Date(2026, 11, 21, 20, 53, 16).toISOString()
  assert.equal(parsed, expectedLocal)

  // Single-digit day with extra space (typical `ps -o lstart=` output).
  const singleDay = mods.processIdentity.parseDarwinPsLstart("  Tue Dec  1 08:05:09 2026\n")
  assert.equal(singleDay, new Date(2026, 11, 1, 8, 5, 9).toISOString())

  // Invalid values must safely return null.
  assert.equal(mods.processIdentity.parseDarwinPsLstart(""), null)
  assert.equal(mods.processIdentity.parseDarwinPsLstart(null), null)
  assert.equal(mods.processIdentity.parseDarwinPsLstart("not a date"), null)
  assert.equal(mods.processIdentity.parseDarwinPsLstart("Mon Feb 31 12:00:00 2026"), null)
  assert.equal(mods.processIdentity.parseDarwinPsLstart("Mon Dec 21 25:00:00 2026"), null)
})

// ---- D5: paths.ts legacy ~/.qoder-cn fallback warning ---------------------

test("D5: resolveDataDirInfo warns when falling back to legacy ~/.qoder-cn", () => {
  const warnings = []
  const fakeHome = path.join(os.tmpdir(), "fake-home-v023")
  const legacy = mods.paths.resolveDataDirInfo({
    env: {},
    home: fakeHome,
    exists: (candidate) => candidate === path.join(fakeHome, ".qoder-cn"),
    warn: (msg) => warnings.push(msg),
  })
  assert.equal(legacy.source, "qoder_home")
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /\.qoder-cn/)
  assert.match(warnings[0], /CLI_TEAM_DATA_DIR/)

  // Explicit CLI_TEAM_DATA_DIR suppresses fallback warning.
  const explicitWarnings = []
  const explicitDir = path.join(os.tmpdir(), "explicit-v023")
  const explicit = mods.paths.resolveDataDirInfo({
    env: { CLI_TEAM_DATA_DIR: explicitDir },
    home: fakeHome,
    exists: () => true,
    warn: (msg) => explicitWarnings.push(msg),
  })
  assert.equal(explicit.source, "env_cli_team")
  assert.equal(explicitWarnings.length, 0)
})

// ---- F12: dead code removed + tasks.ts shutdown single ACP close ----------

test("F12: dead chunk code removed from ui.ts/standalone.ts and tasks.ts stays <= 800 lines", async () => {
  const uiSrc = await readFile(path.join(root, "src/server/ui.ts"), "utf8")
  const standaloneSrc = await readFile(path.join(root, "src/server/standalone.ts"), "utf8")
  const tasksSrc = await readFile(path.join(root, "src/server/tasks.ts"), "utf8")
  assert.equal(uiSrc.includes("chunkBodies"), false)
  assert.equal(uiSrc.includes("UI_CHUNK_RE"), false)
  assert.equal(standaloneSrc.includes("UI_CHUNK_PATH_RE"), false)
  const taskLines = (tasksSrc.replace(/\r\n/g, "\n").match(/\n/g) || []).length
  assert.ok(taskLines <= 800, `tasks.ts lines ${taskLines} must be <= 800`)
})

test("F12: TaskManager.shutdown closes each active ACP runner only once", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpRoot, "f12-shutdown-"))
  t.after(() => rm(dataDir, { recursive: true, force: true }).catch(() => undefined))
  const paths = pathsFor(dataDir)
  const store = new mods.store.Store(paths)
  await store.init()
  try {
    const task = makeTask("acp-1", { status: "running" })
    store.addTask(task)
    const manager = new mods.tasks.TaskManager(store, {})
    let cancelCalls = 0
    let closeCalls = 0
    const runtime = manager.runtimeFor("acp-1")
    runtime.acp = {
      sessionId: "sess-1",
      runner: {
        cancel: async () => { cancelCalls += 1 },
        close: async () => { closeCalls += 1 },
      },
    }
    await manager.shutdown()
    assert.equal(cancelCalls, 1)
    assert.equal(closeCalls, 1, "active ACP runner must be closed exactly once during shutdown")
  } finally {
    await store.releaseWriterLock()
  }
})

// ---- D1/D3/P1: features & bench -------------------------------------------

test("D1/D3/D2: watchdog multi-signal mode resolver and user-facing switch subset", () => {
  assert.equal(mods.features.DEFAULT_FEATURE_FLAGS.mergeWorktreeReview, false)
  assert.ok(mods.features.USER_FACING_SWITCH_NAMES.length <= 5)
  assert.ok(mods.features.USER_FACING_SWITCH_NAMES.includes("mergeWorktreeReview"))
  assert.equal(mods.features.resolveWatchdogMultiSignalMode({ modeEnv: "off", shadow: true, enforce: true }), "off")
  assert.equal(mods.features.resolveWatchdogMultiSignalMode({ modeEnv: "shadow", shadow: false, enforce: false }), "shadow")
  assert.equal(mods.features.resolveWatchdogMultiSignalMode({ modeEnv: "enforce", shadow: false, enforce: false }), "enforce")
  assert.equal(mods.features.resolveWatchdogMultiSignalMode({ shadow: true, enforce: false }), "shadow")
  assert.equal(mods.features.resolveWatchdogMultiSignalMode({ shadow: true, enforce: true }), "enforce")
  assert.equal(mods.features.resolveWatchdogMultiSignalMode({ shadow: false, enforce: false }), "off")

  assert.equal(mods.bench.parseArgs(["--evict"]).evict, true)
  assert.equal(mods.bench.parseArgs(["--tasks=250"]).tasks, 250)
  assert.equal(mods.bench.parseArgs(["--tasks", "250"]).tasks, 250)
})
