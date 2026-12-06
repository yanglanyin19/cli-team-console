// B-1 — persistence races inside a single MeetingManager.
//
// These cases bundle the REAL server modules into a mkdtemp directory (never
// `dist/`) and drive a real MeetingManager in this process. The persist()
// method is wrapped so a note can be added exactly between "write started" and
// "write finished", which is the window that used to mark a stale disk image as
// the persisted revision.
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

// The data directory must be fixed before the bundled paths module is imported:
// paths.ts freezes the first resolution for the lifetime of the process.
const dataDir = await mkdtemp(path.join(os.tmpdir(), "cli-team-persist-race-"))
process.env.CLI_TEAM_DATA_DIR = dataDir
delete process.env.CLI_TEAM_MEETING_CROSS_PROCESS

const meetingsDir = path.join(dataDir, "meetings")
const bundlePath = path.join(dataDir, "persist-race-bundle.mjs")

async function loadBundle() {
  const { build } = await import("esbuild")
  await build({
    stdin: {
      contents:
        'export { MeetingManager } from "./src/server/meetings.ts"\n' +
        'export { Store } from "./src/server/store.ts"\n' +
        'export { HealthService } from "./src/server/health.ts"\n' +
        'export * as paths from "./src/server/paths.ts"\n',
      resolveDir: root,
      sourcefile: "persist-race-entry.ts",
      loader: "ts",
    },
    outfile: bundlePath,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
  })
  return import(pathToFileURL(bundlePath).href)
}

const mod = await loadBundle()
const { MeetingManager, Store, HealthService } = mod

async function resetMeetingsDir() {
  await rm(meetingsDir, { recursive: true, force: true })
  await mkdir(meetingsDir, { recursive: true })
}

async function makeManager() {
  const store = new Store()
  await store.init()
  const health = new HealthService(store)
  return { store, manager: new MeetingManager(store, health, meetingsDir) }
}

function seedMeeting(id, overrides = {}) {
  return {
    id,
    topic: `race ${id}`,
    participants: [{ providerId: "m_alpha", providerName: "m_alpha" }],
    summarizerProviderId: "m_alpha",
    rounds: 1,
    status: "running",
    createdAt: new Date().toISOString(),
    utterances: [],
    revision: 1,
    ...overrides,
  }
}

async function writeMeeting(record) {
  await writeFile(
    path.join(meetingsDir, `${record.id}.json`),
    `${JSON.stringify(record, null, 2)}\n`,
    "utf8",
  )
}

async function readMeeting(id) {
  return JSON.parse(await readFile(path.join(meetingsDir, `${id}.json`), "utf8"))
}

function setCrossProcess(enabled) {
  process.env.CLI_TEAM_MEETING_CROSS_PROCESS = enabled ? "1" : "0"
}

// ---------------------------------------------------------------------------
// B1 — a note added while a write is in flight survives the next refresh
// ---------------------------------------------------------------------------

for (const crossProcess of [true, false]) {
  test(`B1: a note added while a write is in flight survives the next refresh (crossProcess=${crossProcess})`, async () => {
    setCrossProcess(crossProcess)
    await resetMeetingsDir()
    const id = `meeting_b1_${crossProcess ? "on" : "off"}`
    await writeMeeting(seedMeeting(id))

    const { manager } = await makeManager()
    await manager.init()
    const target = manager.get(id)
    assert.ok(target, "B1 前置条件: init() 必须加载种子会议")

    // Wrap persist: start the real write, then synchronously add a note before
    // awaiting the write. This is exactly the late-note window.
    const originalPersist = manager.persist.bind(manager)
    let injected = false
    manager.persist = (meeting) => {
      const pending = originalPersist(meeting)
      if (meeting.id === id && !injected) {
        injected = true
        manager.addMeetingNote(meeting, "B1 late note")
      }
      return pending
    }

    await manager.persist(target)
    assert.equal(injected, true, "B1 前置条件: 必须在写盘进行中注入 note")

    const before = {
      memoryRevision: target.revision,
      persistedRevision: manager.persistedRevisions.get(id),
      diskRevision: (await readMeeting(id)).revision,
      noteVisible: (target.notes ?? []).some((note) => note.includes("B1 late note")),
    }
    assert.equal(before.noteVisible, true, `B1 前置条件: 内存应可见注入 note，实际 ${JSON.stringify(target.notes)}`)
    assert.ok(before.memoryRevision > before.diskRevision, "B1 前置条件: 内存 revision 必须领先磁盘")
    assert.equal(
      before.persistedRevision,
      before.diskRevision,
      `B1: 写盘完成时 persisted 必须记录磁盘上的快照 revision ${before.diskRevision}，实际 ${before.persistedRevision}`,
    )

    // Force a re-read even when the switch is off (mtime can be unchanged).
    manager.stamps.set(`${id}.json`, 0)
    await manager.refreshFromDisk()

    const after = manager.get(id)
    assert.ok(after, "B1: 刷新后会议必须仍然存在")
    assert.equal(
      (after.notes ?? []).some((note) => note.includes("B1 late note")),
      true,
      `B1: 刷新不得丢掉写盘期间新增的 note（crossProcess=${crossProcess}），实际 notes=${JSON.stringify(after.notes)}`,
    )
    assert.ok(
      after.revision >= before.memoryRevision,
      `B1: 刷新不得回退 revision，期望 >= ${before.memoryRevision}，实际 ${after.revision}`,
    )

    // A final flush must bring disk up to the in-memory snapshot.
    await manager.persist(after)
    const disk = await readMeeting(id)
    assert.equal(disk.revision, after.revision, `B1: 最终磁盘 revision 必须等于内存，期望 ${after.revision}，实际 ${disk.revision}`)
    assert.deepEqual(
      (disk.notes ?? []).filter((note) => note.includes("B1 late note")),
      (after.notes ?? []).filter((note) => note.includes("B1 late note")),
      "B1: 最终磁盘与内存的 note 必须一致",
    )
  })
}

// ---------------------------------------------------------------------------
// B1b — two overlapping writes must leave the newest snapshot on disk
// ---------------------------------------------------------------------------

test("B1b: two overlapping writes to the same meeting leave the newest snapshot on disk", async () => {
  setCrossProcess(true)
  await resetMeetingsDir()
  const id = "meeting_b1b"
  await writeMeeting(seedMeeting(id))

  const { manager } = await makeManager()
  await manager.init()
  const meeting = manager.get(id)
  assert.ok(meeting, "B1b 前置条件: init() 必须加载种子会议")

  // The first snapshot is deliberately large so an unserialized second write
  // can slip in and be overwritten by the older image. The second snapshot is
  // small, which makes the wrong final state obvious.
  meeting.revision = 2
  meeting.notes = [`first ${"x".repeat(4 * 1024 * 1024)}`]
  const first = manager.persist(meeting)

  meeting.revision = 3
  meeting.notes = ["second snapshot"]
  const second = manager.persist(meeting)

  await Promise.all([first, second])

  const disk = await readMeeting(id)
  assert.equal(disk.revision, 3, `B1b: 磁盘必须保留最新快照 revision 3，实际 ${disk.revision}`)
  assert.deepEqual(disk.notes, ["second snapshot"], `B1b: 磁盘必须保留最新快照的 note，实际 ${JSON.stringify(disk.notes)}`)
})

// ---------------------------------------------------------------------------
// B1c — a transient missing file must not delete a dirty or active record
// ---------------------------------------------------------------------------

test("B1c: a transient missing file does not delete a dirty or active local record", async () => {
  setCrossProcess(true)
  await resetMeetingsDir()
  const dirtyId = "meeting_b1c_dirty"
  const activeId = "meeting_b1c_active"
  const cleanId = "meeting_b1c_clean"
  await writeMeeting(seedMeeting(dirtyId))
  await writeMeeting(seedMeeting(activeId, { status: "stopping" }))
  await writeMeeting(seedMeeting(cleanId, { status: "finished" }))

  const { manager } = await makeManager()
  await manager.init()

  const dirty = manager.get(dirtyId)
  assert.ok(dirty, "B1c 前置条件: dirty 会议必须加载")
  manager.addMeetingNote(dirty, "dirty note")
  assert.notEqual(
    dirty.revision,
    manager.persistedRevisions.get(dirtyId),
    "B1c 前置条件: dirty 会议的 revision 必须领先 persisted",
  )

  // The active record has no local runtime yet; `stopping` alone is active.
  manager.runtimes.set(activeId, { stopRequested: false })

  await rm(path.join(meetingsDir, `${dirtyId}.json`))
  await rm(path.join(meetingsDir, `${activeId}.json`))
  await rm(path.join(meetingsDir, `${cleanId}.json`))
  manager.stamps.set(`${dirtyId}.json`, 0)
  manager.stamps.set(`${activeId}.json`, 0)
  manager.stamps.set(`${cleanId}.json`, 0)

  await manager.refreshFromDisk()

  assert.ok(manager.get(dirtyId), "B1c: 文件瞬时缺失不得删除 dirty 记录")
  assert.equal(
    (manager.get(dirtyId).notes ?? []).some((note) => note.includes("dirty note")),
    true,
    "B1c: dirty 记录未被删除时必须保留未落盘 note",
  )
  assert.ok(manager.get(activeId), "B1c: 文件瞬时缺失不得删除 active（stopping/runtime）记录")
  assert.equal(manager.get(cleanId), undefined, "B1c: 非 dirty、非 active 的记录仍应因文件消失而移除（保留 A-T1c 行为）")
})
