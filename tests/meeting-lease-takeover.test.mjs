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
const leaseSource = path.join(root, "src/server/meeting-lease.ts")

const LEASE_TTL_MS = 15_000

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
const pendingReads = []
const renameGates = []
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

export async function mkdir(dir, options) {
  return undefined
}

export async function readFile(file, encoding) {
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
    const gate = renameGates.shift()
    await gate.promise
  }
  if (!files.has(from)) throw fsError("ENOENT", "rename", from)
  const content = files.get(from)
  files.delete(from)
  files.set(to, content)
}

export async function unlink(file) {
  if (!files.has(file)) throw fsError("ENOENT", "unlink", file)
  files.delete(file)
}

export async function writeFile(file, data, options) {
  files.set(file, asText(data))
  return undefined
}

export async function open(file, flags) {
  if (flags === "wx") {
    if (files.has(file)) throw fsError("EEXIST", "open", file)
    files.set(file, "")
    return {
      path: file,
      writeFile: async function (data) { files.set(file, asText(data)) },
      close: async function () {},
    }
  }
  if (!files.has(file)) throw fsError("ENOENT", "open", file)
  return {
    path: file,
    writeFile: async function (data) { files.set(file, asText(data)) },
    close: async function () {},
  }
}

function reset() {
  files.clear()
  pendingReads.length = 0
  renameGates.length = 0
  delayReadCount = 0
}
function seed(file, content) { files.set(file, content) }
function setContent(file, content) { files.set(file, content) }
function getContent(file) { return files.get(file) }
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
function gateRename() {
  let release
  const promise = new Promise(function (resolve) { release = resolve })
  const gate = { promise: promise, release: release }
  renameGates.push(gate)
  return gate
}

globalThis.__FAKE_FS__ = {
  reset: reset,
  seed: seed,
  set: setContent,
  get: getContent,
  has: hasFile,
  keys: keys,
  delayNextReads: delayNextReads,
  pendingReads: pendingReadCount,
  resolvePendingReads: resolvePendingReads,
  gateRename: gateRename,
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
    entryPoints: [leaseSource],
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
  return { lease: mod, fake }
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
