// B-2 — deterministic, scriptable-filesystem tests for expired-lease takeover.
//
// These tests do NOT race the real filesystem and do NOT write to `dist/`.
// Each test bundles `src/server/meeting-lease.ts` into a mkdtemp directory with
// esbuild, and an esbuild plugin swaps `node:fs/promises` for an in-memory fake
// whose `open` / `readFile` / `rename` / `unlink` / `writeFile` / `mkdir` are
// fully controlled by the test. That lets us force one exact interleaving
// instead of hoping a race happens to land.
//
// On the unfixed code both `acquireLease` callers read the same expired lease
// and both rename + create their own, so both report success. The assertions
// below therefore fail before the fix and pass after it.
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

const LEASE_TTL_MS = 15_000
/** Must match src/server/meeting-lease.ts. */
const TAKEOVER_LOCK_TTL_MS = 10_000
const TAKEOVER_LOCK_GRACE_MS = 2_000

// --------------------------------------------------------------------------
// In-memory `node:fs/promises` fake, injected into the bundle.
//
// It is ordinary JS (no template literals / no `${}`) so it can live inside a
// template string here without escaping surprises. The controller API is hung
// off `globalThis.__FAKE_FS__` so the test can drive it after importing the
// bundle.
// --------------------------------------------------------------------------
const FAKE_FS_SOURCE = String.raw`
const files = new Map()
const mtimes = new Map()
const pendingReads = []
const renameGates = []
const openGates = []
const readHooks = []
let delayReadCount = 0

function fsError(code, syscall, target) {
  const err = new Error(code + ": " + syscall + " '" + target + "'")
  err.code = code
  err.syscall = syscall
  err.path = target
  return err
}

function asText(data) {
  return typeof data === "string" ? data : String(data)
}

function stamp(file, when) {
  mtimes.set(file, when === undefined ? Date.now() : when)
}

export async function mkdir(dir, options) {
  return undefined
}

export async function readFile(file, encoding) {
  if (readHooks.length > 0) {
    const idx = readHooks.findIndex((h) => h.suffix.startsWith("=") ? file === h.suffix.slice(1) : file.includes(h.suffix))
    if (idx >= 0) {
      const hook = readHooks.splice(idx, 1)[0]
      await hook.fn(file)
    }
  }
  const captured = files.has(file) ? files.get(file) : undefined
  if (delayReadCount > 0) {
    delayReadCount -= 1
    return await new Promise(function (resolve, reject) {
      pendingReads.push({ file: file, captured: captured, resolve: resolve, reject: reject })
    })
  }
  if (captured === undefined) throw fsError("ENOENT", "open", file)
  return captured
}

export async function rename(from, to) {
  if (renameGates.length > 0) {
    const idx = renameGates.findIndex((g) => !g.suffix || (g.suffix.startsWith("=") ? from === g.suffix.slice(1) : from.includes(g.suffix)))
    if (idx >= 0) {
      const gate = renameGates.splice(idx, 1)[0]
      if (gate.onEnter) gate.onEnter(from, to)
      await gate.promise
    }
  }
  if (!files.has(from)) throw fsError("ENOENT", "rename", from)
  const content = files.get(from)
  const when = mtimes.has(from) ? mtimes.get(from) : Date.now()
  files.delete(from)
  mtimes.delete(from)
  files.set(to, content)
  mtimes.set(to, when)
}

export async function unlink(file) {
  if (!files.has(file)) throw fsError("ENOENT", "unlink", file)
  files.delete(file)
  mtimes.delete(file)
}

export async function writeFile(file, data, options) {
  files.set(file, asText(data))
  stamp(file)
  return undefined
}

/** Minimal stat: the lease only reads mtimeMs to age an unparseable lock. */
export async function stat(file) {
  if (!files.has(file)) throw fsError("ENOENT", "stat", file)
  const mtimeMs = mtimes.has(file) ? mtimes.get(file) : Date.now()
  return {
    mtimeMs: mtimeMs,
    isFile: function () { return true },
    isDirectory: function () { return false },
  }
}

export async function open(file, flags) {
  if (flags === "wx") {
    if (openGates.length > 0) {
      const idx = openGates.findIndex((g) => !g.suffix || (g.suffix.startsWith("=") ? file === g.suffix.slice(1) : file.includes(g.suffix)))
      if (idx >= 0) {
        const gate = openGates.splice(idx, 1)[0]
        if (gate.onEnter) gate.onEnter(file)
        await gate.promise
      }
    }
    if (files.has(file)) throw fsError("EEXIST", "open", file)
    files.set(file, "")
    stamp(file)
    return {
      path: file,
      writeFile: async function (data) { files.set(file, asText(data)); stamp(file) },
      close: async function () {},
    }
  }
  if (!files.has(file)) throw fsError("ENOENT", "open", file)
  return {
    path: file,
    writeFile: async function (data) { files.set(file, asText(data)); stamp(file) },
    close: async function () {},
  }
}

function reset() {
  files.clear()
  mtimes.clear()
  pendingReads.length = 0
  renameGates.length = 0
  openGates.length = 0
  readHooks.length = 0
  delayReadCount = 0
}
function seed(file, content, mtimeMs) { files.set(file, content); stamp(file, mtimeMs) }
function setContent(file, content) {
  files.set(file, content)
  if (!mtimes.has(file)) stamp(file)
}
function getContent(file) { return files.get(file) }
function getMtime(file) { return mtimes.get(file) }
function hasFile(file) { return files.has(file) }
function keys() { return Array.from(files.keys()) }
function delayNextReads(n) { delayReadCount = n }
function pendingReadCount() { return pendingReads.length }
function resolvePendingReads() {
  const batch = pendingReads.splice(0, pendingReads.length)
  for (const entry of batch) {
    if (entry.captured === undefined) entry.reject(fsError("ENOENT", "open", entry.file))
    else entry.resolve(entry.captured)
  }
}
function gateRename(suffix, onEnter) {
  let release
  const promise = new Promise(function (resolve) { release = resolve })
  const gate = { suffix: suffix || "", onEnter: onEnter, promise: promise, release: release }
  renameGates.push(gate)
  return gate
}
function gateOpen(suffix, onEnter) {
  let release
  const promise = new Promise(function (resolve) { release = resolve })
  const gate = { suffix: suffix || "", onEnter: onEnter, promise: promise, release: release }
  openGates.push(gate)
  return gate
}
function hookNextRead(suffix, fn) {
  readHooks.push({ suffix: suffix || "", fn: fn })
}

globalThis.__FAKE_FS__ = {
  reset: reset,
  seed: seed,
  set: setContent,
  get: getContent,
  mtime: getMtime,
  has: hasFile,
  keys: keys,
  delayNextReads: delayNextReads,
  pendingReads: pendingReadCount,
  resolvePendingReads: resolvePendingReads,
  gateRename: gateRename,
  gateOpen: gateOpen,
  hookNextRead: hookNextRead,
}
`

function tick() {
  return new Promise((resolve) => setImmediate(resolve))
}

async function waitFor(predicate, label, maxTicks = 5000) {
  for (let index = 0; index < maxTicks; index += 1) {
    if (predicate()) return
    await tick()
  }
  throw new Error(`waitFor timed out: ${label}`)
}

/** Bundle `meeting-lease.ts` into `temp` (never `dist/`) with the fake fs. */
async function loadLeaseWithFakeFs(temp) {
  const { build } = await import("esbuild")
  const outfile = path.join(temp, "lease-bundle.mjs")
  const plugin = {
    name: "fake-fs",
    setup(builder) {
      builder.onResolve({ filter: /^node:fs\/promises$/ }, () => ({
        path: "fake-fs",
        namespace: "fake-fs",
      }))
      builder.onLoad({ filter: /.*/, namespace: "fake-fs" }, () => ({
        contents: FAKE_FS_SOURCE,
        loader: "js",
      }))
    },
  }
  await build({
    // The entry re-exports the real process identity so B2f can seed a lock
    // this very process owns: both modules share one bundle, hence one instance.
    stdin: {
      contents:
        'export * from "./src/server/meeting-lease.ts"\n' +
        'export { processStartTime } from "./src/server/process-identity.ts"\n',
      resolveDir: root,
      sourcefile: "lease-entry.ts",
      loader: "ts",
    },
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    plugins: [plugin],
  })
  const mod = await import(pathToFileURL(outfile).href)
  const fake = globalThis.__FAKE_FS__
  assert.ok(fake, "fake fs controller was not installed by the bundle")
  return { lease: mod, processStartTime: mod.processStartTime, fake }
}

/** Per-test workspace: fresh temp dir + bundle with a fake fs + data dir env. */
async function setup(t) {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-b2-"))
  const savedDir = process.env.CLI_TEAM_DATA_DIR
  process.env.CLI_TEAM_DATA_DIR = temp
  t.after(async () => {
    if (savedDir === undefined) delete process.env.CLI_TEAM_DATA_DIR
    else process.env.CLI_TEAM_DATA_DIR = savedDir
    await rm(temp, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
  })
  const loaded = await loadLeaseWithFakeFs(temp)
  // The lease path is derived by the module itself (frozen data dir), so the
  // test and the code agree on the exact key without re-deriving separators.
  const leasePath = loaded.lease.leaseFile()
  loaded.fake.reset()
  return { temp, leasePath, ...loaded }
}

function expiredLeaseJson(dataDir) {
  const heartbeatAt = new Date(Date.now() - 10 * LEASE_TTL_MS).toISOString()
  return `${JSON.stringify({
    pid: 987654,
    pidStartTime: "2000-01-01T00:00:00.000Z",
    ttlMs: LEASE_TTL_MS,
    heartbeatAt,
    acquiredAt: heartbeatAt,
    dataDir,
    token: "L",
  }, null, 2)}\n`
}

/** Sibling lock the takeover path creates next to `.lease.json`. */
function takeoverLockPath(leasePath) {
  return `${leasePath}.takeover.lock`
}

/** Metadata record of a take-over lock, as the fixed implementation writes it. */
function takeoverLockJson({ pid, pidStartTime, acquiredAt, token }) {
  return `${JSON.stringify({ pid, pidStartTime, acquiredAt, token }, null, 2)}\n`
}

/** A lease owned by another (alive-looking) process, as a completed takeover leaves it. */
function foreignLeaseJson(dataDir, token) {
  const now = new Date().toISOString()
  return `${JSON.stringify({
    pid: 987654,
    pidStartTime: "2000-01-01T00:00:00.000Z",
    ttlMs: LEASE_TTL_MS,
    heartbeatAt: now,
    acquiredAt: now,
    dataDir,
    token,
  }, null, 2)}\n`
}

// --------------------------------------------------------------------------
// B2 — two takers of the same expired lease cannot both win
// --------------------------------------------------------------------------
test("B2: two takers of the same expired lease cannot both win", { timeout: 30000 }, async (t) => {
  const { temp, leasePath, lease, fake } = await setup(t)
  const expired = expiredLeaseJson(temp)
  fake.seed(leasePath, expired)

  // Hold every rename until the test releases it in order. The first rename
  // belongs to P1, the second (unfixed code) belongs to P2.
  const gate1 = fake.gateRename()
  const gate2 = fake.gateRename()

  // The first two reads (P1 then P2) are paused so we release both only after
  // both have captured the same expired lease L.
  fake.delayNextReads(2)

  const p1 = lease.acquireLease()
  const p2 = lease.acquireLease()
  t.after(() => lease.stopLeaseHeartbeat())

  await waitFor(() => fake.pendingReads() === 2, "both takers read the expired lease")

  // Now let both reads complete with the captured expired L.
  fake.resolvePendingReads()

  // P1 renamed/created first; releasing gate1 lets it finish and settle.
  gate1.release()
  const r1 = await p1

  // Only then allow the second rename (P2 in the unfixed code), which at this
  // point operates on P1's freshly created lease.
  gate2.release()
  const r2 = await p2

  const results = [r1, r2]
  const wins = results.filter((result) => result.ok === true)
  const losses = results.filter((result) => result.ok === false)

  assert.equal(
    wins.length,
    1,
    `B2: exactly one taker may win the takeover, expected 1, got ${wins.length}; ` +
      `r1=${JSON.stringify(r1.ok ? { token: r1.lease.token } : r1.holder)} ` +
      `r2=${JSON.stringify(r2.ok ? { token: r2.lease.token } : r2.holder)}`,
  )
  assert.equal(losses.length, 1, `B2: exactly one taker must be refused, got ${losses.length}`)

  const files = fake.keys()
  assert.ok(fake.has(leasePath), `B2: the lease file must still exist, files=${JSON.stringify(files)}`)
  assert.equal(
    files.filter((key) => key !== leasePath).length,
    0,
    `B2: no stale/lock leftovers may remain, files=${JSON.stringify(files)}`,
  )
  const onDisk = JSON.parse(fake.get(leasePath))
  const winner = wins[0]
  assert.equal(
    onDisk.token,
    winner.lease.token,
    `B2: the surviving lease must belong to the winner, disk=${onDisk.token} winner=${winner.lease.token}`,
  )
})

// --------------------------------------------------------------------------
// B2b — a takeover that races with a heartbeat renewal is refused
// --------------------------------------------------------------------------
test("B2b: a takeover that races with a heartbeat renewal is refused", { timeout: 30000 }, async (t) => {
  const { temp, leasePath, lease, fake } = await setup(t)
  fake.seed(leasePath, expiredLeaseJson(temp))

  // Pause the first (only) read: it captures the expired L, but we resolve it
  // only after the on-disk lease has been renewed underneath the taker.
  fake.delayNextReads(1)

  const p1 = lease.acquireLease()
  t.after(() => lease.stopLeaseHeartbeat())

  await waitFor(() => fake.pendingReads() === 1, "the taker read the expired lease")

  // A concurrent holder renewed the lease: same token, fresh heartbeat.
  const renewed = `${JSON.stringify({
    pid: 987654,
    pidStartTime: "2000-01-01T00:00:00.000Z",
    ttlMs: LEASE_TTL_MS,
    heartbeatAt: new Date().toISOString(),
    acquiredAt: new Date(Date.now() - 10 * LEASE_TTL_MS).toISOString(),
    dataDir: temp,
    token: "L",
  }, null, 2)}\n`
  fake.set(leasePath, renewed)

  // The taker proceeds believing it saw the expired copy L.
  fake.resolvePendingReads()
  const result = await p1

  assert.equal(
    result.ok,
    false,
    `B2b: a takeover racing a renewal must be refused, got ok=${result.ok}` +
      (result.ok ? ` token=${result.lease.token}` : ""),
  )

  const after = fake.keys()
  assert.ok(fake.has(leasePath), `B2b: the renewed lease must not be removed, files=${JSON.stringify(after)}`)
  assert.equal(
    fake.get(leasePath),
    renewed,
    "B2b: the renewed lease content must be untouched",
  )
  assert.equal(
    after.filter((key) => key !== leasePath).length,
    0,
    `B2b: no stale/lock leftovers may remain, files=${JSON.stringify(after)}`,
  )
  const parsed = JSON.parse(fake.get(leasePath))
  assert.equal(parsed.token, "L", `B2b: the surviving lease must still be the renewed one, token=${parsed.token}`)
})

// --------------------------------------------------------------------------
// B2c — a crash between open() and unlink() leaves an empty lock behind; once
// it is older than the grace period it must be reclaimed instead of blocking
// every future takeover forever.
// --------------------------------------------------------------------------
test("B2c: a crash left empty take-over lock is reclaimed after the grace period", { timeout: 30000 }, async (t) => {
  const { temp, leasePath, lease, fake } = await setup(t)
  const lockPath = takeoverLockPath(leasePath)
  fake.seed(leasePath, expiredLeaseJson(temp))
  // Written by a process that died after `open(..., "wx")` but before writing
  // its metadata; its mtime is already well past the grace period.
  fake.seed(lockPath, "", Date.now() - TAKEOVER_LOCK_GRACE_MS - 5000)

  const result = await lease.acquireLease()
  t.after(() => lease.stopLeaseHeartbeat())

  assert.equal(
    result.ok,
    true,
    `B2c: an aged empty lock must be reclaimed so the expired lease can be taken over, got ok=${result.ok}` +
      (result.ok ? "" : ` holder=${JSON.stringify(result.holder)}`),
  )
  assert.equal(
    fake.has(lockPath),
    false,
    `B2c: the reclaimed take-over lock must not remain, files=${JSON.stringify(fake.keys())}`,
  )
  const onDisk = JSON.parse(fake.get(leasePath))
  assert.equal(onDisk.token, result.lease.token, `B2c: the surviving lease must be ours, disk=${onDisk.token}`)
})

// --------------------------------------------------------------------------
// B2d — a lock that was just created (empty, mtime now) may belong to another
// process that won `wx` and has not written metadata yet: never steal it.
// --------------------------------------------------------------------------
test("B2d: a fresh empty take-over lock is not stolen", { timeout: 30000 }, async (t) => {
  const { temp, leasePath, lease, fake } = await setup(t)
  const lockPath = takeoverLockPath(leasePath)
  fake.seed(leasePath, expiredLeaseJson(temp))
  fake.seed(lockPath, "", Date.now())

  const result = await lease.acquireLease()
  t.after(() => lease.stopLeaseHeartbeat())

  assert.equal(
    result.ok,
    false,
    `B2d: a fresh empty lock must be respected while it is inside the grace period, got ok=${result.ok}`,
  )
  assert.equal(
    fake.has(lockPath),
    true,
    `B2d: the fresh lock must still exist, files=${JSON.stringify(fake.keys())}`,
  )
  assert.equal(fake.get(lockPath), "", "B2d: the fresh lock content must be untouched")
  assert.equal(JSON.parse(fake.get(leasePath)).token, "L", "B2d: the expired lease must be left in place")
})

// --------------------------------------------------------------------------
// B2e — a lock whose recorded owner is a dead PID is reclaimed immediately.
// --------------------------------------------------------------------------
test("B2e: a lock owned by a dead pid is reclaimed immediately", { timeout: 30000 }, async (t) => {
  const { temp, leasePath, lease, fake } = await setup(t)
  const lockPath = takeoverLockPath(leasePath)
  fake.seed(leasePath, expiredLeaseJson(temp))
  fake.seed(lockPath, takeoverLockJson({
    pid: 999999,
    pidStartTime: "2000-01-01T00:00:00.000Z",
    acquiredAt: new Date(Date.now() - 60_000).toISOString(),
    token: "lock_dead_owner",
  }))

  const result = await lease.acquireLease()
  t.after(() => lease.stopLeaseHeartbeat())

  assert.equal(
    result.ok,
    true,
    `B2e: a lock whose owner is dead must be reclaimed, got ok=${result.ok}` +
      (result.ok ? "" : ` holder=${JSON.stringify(result.holder)}`),
  )
  assert.equal(
    fake.has(lockPath),
    false,
    `B2e: the reclaimed lock must be gone, files=${JSON.stringify(fake.keys())}`,
  )
  const onDisk = JSON.parse(fake.get(leasePath))
  assert.equal(onDisk.token, result.lease.token, `B2e: the surviving lease must be ours, disk=${onDisk.token}`)
})

// --------------------------------------------------------------------------
// B2f — a fresh lock owned by this very live process must not be stolen,
// even though the lease it guards is already expired. (Beyond TTL a lock is
// treated as abandoned; see B2f2.)
// --------------------------------------------------------------------------
test("B2f: a fresh lock owned by a live process is not stolen", { timeout: 30000 }, async (t) => {
  const { temp, leasePath, lease, fake, processStartTime } = await setup(t)
  const lockPath = takeoverLockPath(leasePath)
  fake.seed(leasePath, expiredLeaseJson(temp))
  const lockContent = takeoverLockJson({
    pid: process.pid,
    pidStartTime: processStartTime(),
    acquiredAt: new Date().toISOString(),
    token: "lock_live_owner",
  })
  fake.seed(lockPath, lockContent)

  const result = await lease.acquireLease()
  t.after(() => lease.stopLeaseHeartbeat())

  assert.equal(
    result.ok,
    false,
    `B2f: a live owner's lock must not be stolen, got ok=${result.ok}` +
      (result.ok ? ` token=${result.lease.token}` : ""),
  )
  assert.equal(fake.has(lockPath), true, `B2f: the live lock must still exist, files=${JSON.stringify(fake.keys())}`)
  assert.equal(fake.get(lockPath), lockContent, "B2f: the live lock content must be byte-for-byte untouched")
})

// --------------------------------------------------------------------------
// B2g — a heartbeat renewal that waits for the take-over lock must re-read the
// lease under the lock; if a takeover landed meanwhile, it must refuse instead
// of writing its stale image over the new owner's lease.
// --------------------------------------------------------------------------
test("B2g: renew cannot clobber a lease taken over while it waits for the lock", { timeout: 30000 }, async (t) => {
  const { temp, leasePath, lease, fake } = await setup(t)
  const lockPath = takeoverLockPath(leasePath)

  const first = await lease.acquireLease()
  assert.equal(first.ok, true, `B2g 前置条件: the initial acquire must succeed, got ok=${first.ok}`)
  lease.stopLeaseHeartbeat()
  t.after(() => lease.stopLeaseHeartbeat())

  const takenOver = foreignLeaseJson(temp, "T_TAKER")

  // The renewal is held at the take-over lock. The fixed code waits in
  // open(lock, "wx"); the unfixed code never opens a lock and is held on its
  // first lease read instead. In both cases the takeover lands first.
  const gate = fake.gateOpen()
  fake.delayNextReads(1)
  const renewal = lease.renewLease()

  await tick()
  await tick()
  fake.set(leasePath, takenOver)
  gate.release()

  await waitFor(() => fake.pendingReads() === 1, "the renewal paused on its lease read")
  fake.resolvePendingReads()

  const renewed = await renewal
  assert.equal(
    renewed,
    false,
    "B2g: a renewal that sees a taken-over lease must refuse instead of writing its stale heartbeat",
  )
  assert.equal(
    fake.get(leasePath),
    takenOver,
    "B2g: the takeover's lease must not be overwritten by the old holder's heartbeat",
  )
  assert.equal(
    fake.has(lockPath),
    false,
    `B2g: the take-over lock must be released by its token, files=${JSON.stringify(fake.keys())}`,
  )
})

// --------------------------------------------------------------------------
// B2h — a release that waits for the take-over lock must not delete a lease
// that another process took over while it waited.
// --------------------------------------------------------------------------
test("B2h: release does not delete a lease that was taken over", { timeout: 30000 }, async (t) => {
  const { temp, leasePath, lease, fake } = await setup(t)
  const lockPath = takeoverLockPath(leasePath)

  const first = await lease.acquireLease()
  assert.equal(first.ok, true, `B2h 前置条件: the initial acquire must succeed, got ok=${first.ok}`)
  lease.stopLeaseHeartbeat()
  t.after(() => lease.stopLeaseHeartbeat())

  const takenOver = foreignLeaseJson(temp, "T_TAKER")

  const gate = fake.gateOpen()
  fake.delayNextReads(1)
  const releasing = lease.releaseLease()

  await tick()
  await tick()
  fake.set(leasePath, takenOver)
  gate.release()

  await waitFor(() => fake.pendingReads() === 1, "the release paused on its lease read")
  fake.resolvePendingReads()

  await releasing
  assert.equal(
    fake.has(leasePath),
    true,
    `B2h: a release must not delete a lease another process took over, files=${JSON.stringify(fake.keys())}`,
  )
  assert.equal(
    fake.get(leasePath),
    takenOver,
    "B2h: the takeover's lease content must be untouched by the release",
  )
  assert.equal(
    fake.has(lockPath),
    false,
    `B2h: the take-over lock must be released by its token, files=${JSON.stringify(fake.keys())}`,
  )
})

// --------------------------------------------------------------------------
// B2f2 — TTL boundary: an aged lock beyond TAKEOVER_LOCK_TTL_MS is reclaimable
// even when its PID is still alive, whereas one just inside TTL is respected.
// --------------------------------------------------------------------------
test("B2f2: takeover lock TTL boundary respects fresh live locks and reclaims expired ones", { timeout: 30000 }, async (t) => {
  const { temp, leasePath, lease, fake, processStartTime } = await setup(t)
  const lockPath = takeoverLockPath(leasePath)
  fake.seed(leasePath, expiredLeaseJson(temp))
  const staleLiveLock = takeoverLockJson({
    pid: process.pid,
    pidStartTime: processStartTime(),
    acquiredAt: new Date(Date.now() - TAKEOVER_LOCK_TTL_MS - 1000).toISOString(),
    token: "lock_aged_live_owner",
  })
  fake.seed(lockPath, staleLiveLock)

  const result = await lease.acquireLease()
  t.after(() => lease.stopLeaseHeartbeat())

  assert.equal(result.ok, true, "B2f2: lock past TTL must be reclaimable")
  assert.equal(fake.has(lockPath), false, "B2f2: reclaimed lock must be cleaned up")
  assert.equal(JSON.parse(fake.get(leasePath)).token, result.lease.token)
})

// --------------------------------------------------------------------------
// B2i — three-process stale-lock reclaim interleaving: P1 and P2 both inspect
// the same stale empty lock; P1 reclaims it and enters the critical section
// holding L1. P2 must never rename P1's L1 out from under P1 to open a window
// where P3 can acquire L3 and also take over the expired lease.
// --------------------------------------------------------------------------
test("B2i: three-process stale-lock reclaim cannot produce two simultaneous takeovers", { timeout: 30000 }, async (t) => {
  const { temp, leasePath, lease, fake } = await setup(t)
  const lockPath = takeoverLockPath(leasePath)
  fake.seed(leasePath, expiredLeaseJson(temp))
  // Crash-left empty stale lock past the grace period.
  fake.seed(lockPath, "", Date.now() - TAKEOVER_LOCK_GRACE_MS - 5000)

  // Step 1: hold both P1 and P2 on their readFile(lock) inside reclaim so both
  // inspect the same stale empty lock A before anyone moves it.
  let releaseBothReads
  const bothReadsGate = new Promise((resolve) => { releaseBothReads = resolve })
  let pausedLockReads = 0
  let bothPausedResolve
  const bothPaused = new Promise((resolve) => { bothPausedResolve = resolve })
  fake.hookNextRead(".takeover.lock", async () => {
    pausedLockReads += 1
    if (pausedLockReads === 2) bothPausedResolve()
    await bothReadsGate
  })
  fake.hookNextRead(".takeover.lock", async () => {
    pausedLockReads += 1
    if (pausedLockReads === 2) bothPausedResolve()
    await bothReadsGate
  })

  // Gate the 1st `.takeover.lock` rename (let P1 pass immediately) and the 2nd
  // `.takeover.lock` rename (hold P2 until P1 has created L1 and entered the
  // critical section, so P2 is guaranteed to move P1's L1 aside!).
  const lockRename1 = fake.gateRename(".takeover.lock")
  lockRename1.release()
  const lockRename2 = fake.gateRename(".takeover.lock")

  // Hold P1 inside the critical section's exact `.lease.json` rename.
  let p1InsideResolve
  const p1Inside = new Promise((resolve) => { p1InsideResolve = resolve })
  const p1LeaseRenameGate = fake.gateRename(`=${leasePath}`, () => {
    p1InsideResolve()
  })

  // Hold P2 on its `.stale.` read after it moves P1's L1 aside (in unfixed code).
  let releaseSecondAsideRead
  const secondAsideReadGate = new Promise((resolve) => { releaseSecondAsideRead = resolve })
  let secondAsidePausedResolve
  const secondAsidePaused = new Promise((resolve) => { secondAsidePausedResolve = resolve })
  let asideReadSeq = 0
  const asideHook = async () => {
    asideReadSeq += 1
    if (asideReadSeq === 2) {
      secondAsidePausedResolve()
      await secondAsideReadGate
    }
  }
  fake.hookNextRead(".stale.", asideHook)
  fake.hookNextRead(".stale.", asideHook)

  const p1 = lease.acquireLease("meeting_p1")
  const p2 = lease.acquireLease("meeting_p2")
  t.after(() => lease.stopLeaseHeartbeat())

  await Promise.race([bothPaused, new Promise((resolve) => setTimeout(resolve, 60))])
  releaseBothReads()

  // Wait for P1 to create L1 and reach the critical-section rename on `.lease.json`.
  await p1Inside

  // Now release P2's rename of `.takeover.lock` (moving P1's L1 aside in unfixed code)
  // and wait until P2 pauses at `readFile(aside)`.
  lockRename2.release()
  await Promise.race([secondAsidePaused, new Promise((resolve) => setTimeout(resolve, 40))])

  // Start P3 while P1 is paused inside its critical section (and in unfixed
  // code P2 just moved L1 aside and paused at aside read).
  const p3 = lease.acquireLease("meeting_p3")
  for (let i = 0; i < 60; i += 1) await tick()

  releaseSecondAsideRead()
  p1LeaseRenameGate.release()

  const results = await Promise.all([p1, p2, p3])
  const wins = results.filter((r) => r.ok === true)
  assert.equal(
    wins.length,
    1,
    `B2i: at most one of P1/P2/P3 may win takeover, got ${wins.length}: ${JSON.stringify(results)}`,
  )
  const onDisk = JSON.parse(fake.get(leasePath))
  assert.equal(onDisk.token, wins[0].lease.token, "B2i: disk lease must belong to the sole winner")
  assert.equal(
    fake.keys().filter((k) => k !== leasePath).length,
    0,
    `B2i: no lock leftovers may remain, files=${JSON.stringify(fake.keys())}`,
  )
})

// --------------------------------------------------------------------------
// B2j — releaseTakeoverLock must not unlink a lock replaced after its read.
// --------------------------------------------------------------------------
test("B2j: release does not unlink a takeover lock replaced after read", { timeout: 30000 }, async (t) => {
  const { temp, leasePath, lease, fake, processStartTime } = await setup(t)
  const lockPath = takeoverLockPath(leasePath)
  fake.seed(leasePath, expiredLeaseJson(temp))

  const foreignLock = takeoverLockJson({
    pid: process.pid,
    pidStartTime: processStartTime(),
    acquiredAt: new Date().toISOString(),
    token: "foreign_replacement_lock",
  })

  // Hold P1 inside `.lease.json` rename, then intercept the release read on
  // `.lease.json.takeover.lock` so that *before* readFile returns P1's token,
  // we inject `foreignLock` right after captured content was taken —Wait: in
  // FAKE_FS_SOURCE, `hookNextRead` runs BEFORE `captured` is read! So use
  // `delayNextReads(1)` during release instead, which captures P1's lock first,
  // lets us swap `lockPath` to `foreignLock`, and then resolves P1's read!
  let p1InsideResolve
  const p1Inside = new Promise((resolve) => { p1InsideResolve = resolve })
  const renameGate = fake.gateRename(`=${leasePath}`, () => { p1InsideResolve() })
  const p = lease.acquireLease("m_release_race")
  t.after(() => lease.stopLeaseHeartbeat())

  await p1Inside
  // Delay the next readFile (which in unfixed code is releaseTakeoverLock's
  // read of `.takeover.lock`, and in fixed code is verify/release's read).
  // Use hookNextRead to confirm whether release even reads without reclaim lock;
  // better yet, delay 1 read inside release after P1 writes `.lease.json`:
  fake.delayNextReads(1)
  renameGate.release()
  // Note: `readLease()` in takeoverExpiredLease happens BEFORE renameGate, so
  // the next read after renameGate is inside releaseTakeoverLock (or post-create verify)!
  // Wait until that read pauses, swap in foreignLock if it was `.takeover.lock`,
  // and resolve.
  await waitFor(() => fake.pendingReads() >= 1, "release/post-create read paused")
  fake.set(lockPath, foreignLock)
  fake.resolvePendingReads()

  await p
  assert.equal(fake.has(lockPath), true, "B2j: foreign replacement lock must not be unlinked")
  assert.equal(JSON.parse(fake.get(lockPath)).token, "foreign_replacement_lock")
})
