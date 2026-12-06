/**
 * Cross-process meeting lease.
 *
 * One Server process at a time may host a meeting for a given data directory.
 * The lease is a single file inside the meetings directory; acquiring it is an
 * atomic exclusive create, never a read-then-write.
 *
 * This phase deliberately has no per-write fencing token on meeting writes: the
 * single-writer guarantee comes from the TTL window plus the holder identity.
 * The lease record does carry a token that this process remembers after a
 * successful acquire, and renewal / attach / release only act on a lease whose
 * token matches it, so a stale or foreign file is never touched. No credential
 * is ever read here.
 */
import { spawnSync } from "node:child_process"
import { open, readFile, rename, stat, unlink } from "node:fs/promises"
import path from "node:path"
import { freezeDataDirInfo, serverPaths } from "./paths.js"
import { isThisProcess, processStartTime } from "./process-identity.js"
import { atomicWriteJson, ensureDir, isRecord, nowIso, randomId } from "./util.js"

export const LEASE_TTL_MS = 15_000
export const LEASE_HEARTBEAT_MS = 5_000
/** `process.uptime()` and the OS start time may differ by a few hundred ms. */
const START_TIME_TOLERANCE_MS = 10_000

/**
 * A takeover (moving an expired lease aside and creating our own) must be
 * serialized across processes, otherwise two takers of the same expired lease
 * can both succeed: A renames L, creates LA; B still holds the old L it read,
 * renames LA and creates LB. The lock is a sibling exclusive-create file.
 */
const TAKEOVER_LOCK_SUFFIX = ".takeover.lock"
const TAKEOVER_RECLAIM_LOCK_SUFFIX = ".reclaim"
const TAKEOVER_LOCK_ATTEMPTS = 40
const TAKEOVER_LOCK_BASE_MS = 5
const TAKEOVER_LOCK_MAX_MS = 50
const TAKEOVER_RECLAIM_ATTEMPTS = 20
const TAKEOVER_RECLAIM_BASE_MS = 2
const TAKEOVER_RECLAIM_MAX_MS = 20
/**
 * A take-over lock is a file that may be left behind by a crash between
 * `open(..., "wx")` and `unlink`. It is reclaimable when its recorded owner is
 * gone, when it has been held longer than the TTL, or — when it carries no
 * readable metadata at all — when it is older than the grace period. The grace
 * period protects another process that won `wx` an instant ago and has not
 * written its metadata yet.
 */
export const TAKEOVER_LOCK_TTL_MS = 10_000
export const TAKEOVER_LOCK_GRACE_MS = 2_000

/** Metadata written into the take-over lock immediately after `wx` succeeds. */
interface TakeoverLockRecord {
  pid: number
  pidStartTime: string
  acquiredAt: string
  token: string
}

/**
 * Token of the lease this process most recently acquired. `renewLease`,
 * `attachMeetingToLease` and `releaseLease` must match it, so a stale or
 * foreign lease file is never renewed, mutated or deleted by this process.
 */
let lastAcquiredToken: string | null = null

export interface LeaseRecord {
  pid: number
  /** Distinguishes PID reuse; a bare PID is never enough. */
  pidStartTime: string
  ttlMs: number
  heartbeatAt: string
  acquiredAt: string
  /** Data directory of the holder, reported in refusal messages. */
  dataDir: string
  meetingId?: string
  token: string
}

export type LeaseHolderState = "alive" | "dead" | "unknown"

export type AcquireResult =
  | { ok: true; lease: LeaseRecord; tookOver?: LeaseRecord }
  | { ok: false; holder: LeaseRecord | null }

export function leaseFile(): string {
  // `serverPaths()` is built on the process-wide frozen data dir, so the lease
  // always guards the meetings directory this process really writes to.
  return path.join(serverPaths().meetings, ".lease.json")
}

function normalizeLease(raw: unknown): LeaseRecord | null {
  if (!isRecord(raw)) return null
  if (typeof raw.pid !== "number" || !Number.isInteger(raw.pid) || raw.pid <= 0) return null
  if (typeof raw.pidStartTime !== "string") return null
  return {
    pid: raw.pid,
    pidStartTime: raw.pidStartTime,
    ttlMs: typeof raw.ttlMs === "number" && Number.isFinite(raw.ttlMs) && raw.ttlMs > 0 ? raw.ttlMs : LEASE_TTL_MS,
    heartbeatAt: typeof raw.heartbeatAt === "string" ? raw.heartbeatAt : "",
    acquiredAt: typeof raw.acquiredAt === "string" ? raw.acquiredAt : "",
    dataDir: typeof raw.dataDir === "string" ? raw.dataDir : "",
    meetingId: typeof raw.meetingId === "string" ? raw.meetingId : undefined,
    token: typeof raw.token === "string" ? raw.token : "",
  }
}

/** Read-only: returns null when there is no readable lease. */
export async function readLease(): Promise<LeaseRecord | null> {
  try {
    return normalizeLease(JSON.parse(await readFile(leaseFile(), "utf8")))
  } catch {
    return null
  }
}

export function isLeaseExpired(lease: LeaseRecord, now = Date.now()): boolean {
  const beat = Date.parse(lease.heartbeatAt)
  if (!Number.isFinite(beat)) return true
  return now - beat > lease.ttlMs
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** Start time of another process; undefined when it cannot be read. */
function readForeignStartTime(pid: number): number | undefined {
  if (process.platform !== "win32") return undefined
  const command =
    `$ErrorActionPreference='SilentlyContinue'; $p = Get-Process -Id ${pid}; ` +
    "if ($p) { $p.StartTime.ToString('yyyy-MM-ddTHH:mm:ss.fffK') }"
  try {
    const result = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", command], {
      encoding: "utf8",
      timeout: 5_000,
      windowsHide: true,
    })
    if (result.error || result.status !== 0) return undefined
    const text = (result.stdout ?? "").trim()
    if (!text) return undefined
    const parsed = Date.parse(text)
    return Number.isFinite(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * Holder identity check: alive, dead, or unknown. An unreadable start time is
 * reported as `unknown` and treated as a match by every caller — fail-closed,
 * because wrongly declaring a live holder dead would open a second writer.
 */
export function leaseHolderState(lease: LeaseRecord): LeaseHolderState {
  if (isThisProcess(lease.pid, lease.pidStartTime)) return "alive"
  if (!isProcessAlive(lease.pid)) return "dead"
  const started = readForeignStartTime(lease.pid)
  if (started === undefined) return "unknown"
  const expected = Date.parse(lease.pidStartTime)
  if (!Number.isFinite(expected)) return "unknown"
  return Math.abs(started - expected) <= START_TIME_TOLERANCE_MS ? "alive" : "dead"
}

/**
 * Liveness of a lease: not expired, holder process alive, start time matching.
 * TTL expiry alone is sufficient to declare a lease dead, which is what makes a
 * crashed holder recoverable.
 */
export function isLeaseLive(lease: LeaseRecord | null | undefined, now = Date.now()): boolean {
  if (!lease) return false
  if (isLeaseExpired(lease, now)) return false
  return leaseHolderState(lease) !== "dead"
}

/**
 * Whether another process must be refused.
 *
 * Inside the TTL window a lease always blocks, even when the holder process is
 * already gone: that window is exactly the time a dying holder may still be
 * flushing a write, so releasing early could produce two writers. Only an
 * expired lease can be taken over.
 */
export function leaseBlocksOthers(lease: LeaseRecord | null | undefined, now = Date.now()): boolean {
  if (!lease) return false
  return !isLeaseExpired(lease, now)
}

function buildRecord(meetingId?: string): LeaseRecord {
  const at = nowIso()
  return {
    pid: process.pid,
    pidStartTime: processStartTime(),
    ttlMs: LEASE_TTL_MS,
    heartbeatAt: at,
    acquiredAt: at,
    dataDir: freezeDataDirInfo().dir,
    ...(meetingId ? { meetingId } : {}),
    token: randomId("lease"),
  }
}

async function tryCreateExclusive(file: string, record: LeaseRecord): Promise<boolean> {
  let handle
  try {
    handle = await open(file, "wx")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
    throw error
  }
  try {
    await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, "utf8")
  } finally {
    await handle.close()
  }
  return true
}

let heartbeat: NodeJS.Timeout | null = null

function stopHeartbeat(): void {
  if (heartbeat) {
    clearInterval(heartbeat)
    heartbeat = null
  }
}

function startHeartbeat(): void {
  stopHeartbeat()
  heartbeat = setInterval(() => {
    void renewLease()
      .then((renewed) => {
        if (!renewed) stopHeartbeat()
      })
      .catch(() => undefined)
  }, LEASE_HEARTBEAT_MS)
  heartbeat.unref()
}

/**
 * Atomically take the lease. The no-lease path is a bare exclusive create. When
 * a lease already exists it is judged; an expired one is taken over only while
 * holding a cross-process takeover lock, and only after the lease is re-read
 * and confirmed unchanged from what the caller saw, so two takers (or a taker
 * racing a heartbeat renewal) can never both win.
 */
export async function acquireLease(meetingId?: string): Promise<AcquireResult> {
  const file = leaseFile()
  await ensureDir(path.dirname(file))
  const record = buildRecord(meetingId)

  // Fast path: no lease file yet — an exclusive create needs no takeover lock.
  if (await tryCreateExclusive(file, record)) {
    lastAcquiredToken = record.token
    startHeartbeat()
    return { ok: true, lease: record }
  }

  const observed = await readLease()
  if (leaseBlocksOthers(observed)) return { ok: false, holder: observed }

  const outcome = await takeoverExpiredLease(file, `${file}${TAKEOVER_LOCK_SUFFIX}`, observed, record)
  if (outcome.kind === "acquired") {
    lastAcquiredToken = record.token
    startHeartbeat()
    return { ok: true, lease: record, tookOver: outcome.tookOver }
  }
  return { ok: false, holder: outcome.holder }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function parseTakeoverLock(raw: string): TakeoverLockRecord | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return null
  if (typeof parsed.pidStartTime !== "string") return null
  if (typeof parsed.acquiredAt !== "string") return null
  if (typeof parsed.token !== "string") return null
  return {
    pid: parsed.pid,
    pidStartTime: parsed.pidStartTime,
    acquiredAt: parsed.acquiredAt,
    token: parsed.token,
  }
}

/**
 * Whether the recorded lock owner is provably gone. Mirrors `leaseHolderState`
 * for a lock record: a live PID with an unreadable start time is treated as
 * alive (fail-closed), so a running holder is never stolen from.
 */
function takeoverLockOwnerIsDead(record: TakeoverLockRecord): boolean {
  if (isThisProcess(record.pid, record.pidStartTime)) return false
  if (!isProcessAlive(record.pid)) return true
  const started = readForeignStartTime(record.pid)
  if (started === undefined) return false
  const expected = Date.parse(record.pidStartTime)
  if (!Number.isFinite(expected)) return false
  return Math.abs(started - expected) > START_TIME_TOLERANCE_MS
}

function isTakeoverLockStale(raw: string, mtimeMs: number, now = Date.now()): boolean {
  const record = parseTakeoverLock(raw)
  if (record) {
    if (takeoverLockOwnerIsDead(record)) return true
    const acquiredAt = Date.parse(record.acquiredAt)
    if (Number.isFinite(acquiredAt) && now - acquiredAt > TAKEOVER_LOCK_TTL_MS) return true
    return false
  }
  // No usable metadata: only age can tell a crashed creator from one that has
  // just won `wx` and is about to write its record.
  return now - mtimeMs > TAKEOVER_LOCK_GRACE_MS
}

/** Verify the take-over lock on disk still carries our token and is not stale. */
async function verifyTakeoverLockOwned(lock: string, token: string): Promise<boolean> {
  try {
    const raw = await readFile(lock, "utf8")
    const record = parseTakeoverLock(raw)
    if (!record || record.token !== token) return false
    const { mtimeMs } = await stat(lock)
    return !isTakeoverLockStale(raw, mtimeMs)
  } catch {
    return false
  }
}

/**
 * Reclaim a stale `.reclaim` meta-lock itself, using atomic rename + byte-for-byte
 * verification so two reclaimers racing on a crashed `.reclaim` lock do not
 * delete a live one.
 */
async function reclaimStaleReclaimLock(reclaimLock: string): Promise<boolean> {
  let raw: string
  let mtimeMs: number
  try {
    raw = await readFile(reclaimLock, "utf8")
    mtimeMs = (await stat(reclaimLock)).mtimeMs
  } catch {
    return false
  }
  if (!isTakeoverLockStale(raw, mtimeMs)) return false
  const aside = `${reclaimLock}.stale.${process.pid}.${randomId("reclaim")}`
  try {
    await rename(reclaimLock, aside)
  } catch {
    return false
  }
  let moved: string | null = null
  try {
    moved = await readFile(aside, "utf8")
  } catch {
    moved = null
  }
  if (moved !== raw) {
    try {
      await readFile(reclaimLock)
    } catch {
      await rename(aside, reclaimLock).catch(() => undefined)
    }
    return false
  }
  await unlink(aside).catch(() => undefined)
  return true
}

/** Acquire the short-lived `.reclaim` mutex that serializes stale-lock inspection/unlink. */
async function acquireReclaimLock(reclaimLock: string): Promise<string | null> {
  const token = randomId("reclaim")
  const deadline = Date.now() + TAKEOVER_LOCK_GRACE_MS - 500
  let delay = TAKEOVER_RECLAIM_BASE_MS
  for (let attempt = 0; attempt < TAKEOVER_RECLAIM_ATTEMPTS; attempt += 1) {
    if (await tryCreateTakeoverLock(reclaimLock, token)) return token
    if (await reclaimStaleReclaimLock(reclaimLock)) continue
    if (Date.now() >= deadline) break
    await sleep(delay)
    delay = Math.min(delay * 2, TAKEOVER_RECLAIM_MAX_MS)
  }
  return null
}

/** Release the `.reclaim` mutex only when it still carries our token. */
async function releaseReclaimLock(reclaimLock: string, token: string): Promise<void> {
  try {
    const raw = await readFile(reclaimLock, "utf8")
    const record = parseTakeoverLock(raw)
    if (!record || record.token !== token) return
    await unlink(reclaimLock)
  } catch {
    // Missing or unreadable: nothing of ours is left to release.
  }
}

/**
 * Reclaim a stale take-over lock and immediately create our own replacement
 * under `.reclaim` serialization. Never touches `lock` when it is fresh/live,
 * and never leaves an unprotected gap between reclaiming the stale lock and
 * creating our own `token` lock.
 */
async function reclaimAndAcquireTakeoverLock(lock: string, token: string): Promise<boolean> {
  const reclaimLock = `${lock}${TAKEOVER_RECLAIM_LOCK_SUFFIX}`
  const reclaimToken = await acquireReclaimLock(reclaimLock)
  if (!reclaimToken) return false
  try {
    let raw: string
    let mtimeMs: number
    try {
      raw = await readFile(lock, "utf8")
      mtimeMs = (await stat(lock)).mtimeMs
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return await tryCreateTakeoverLock(lock, token)
      }
      return false
    }
    if (!isTakeoverLockStale(raw, mtimeMs)) return false

    const aside = `${lock}.stale.${process.pid}.${randomId("lock")}`
    try {
      await rename(lock, aside)
    } catch {
      return false
    }
    let moved: string | null = null
    try {
      moved = await readFile(aside, "utf8")
    } catch {
      moved = null
    }
    if (moved !== raw) {
      try {
        await readFile(lock)
      } catch {
        await rename(aside, lock).catch(() => undefined)
      }
      return false
    }
    await unlink(aside).catch(() => undefined)
    return await tryCreateTakeoverLock(lock, token)
  } finally {
    await releaseReclaimLock(reclaimLock, reclaimToken)
  }
}

/** Exclusive create + immediate metadata write, still inside the `wx` window. */
async function tryCreateTakeoverLock(lock: string, token: string): Promise<boolean> {
  let handle
  try {
    handle = await open(lock, "wx")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
    throw error
  }
  const record: TakeoverLockRecord = {
    pid: process.pid,
    pidStartTime: processStartTime(),
    acquiredAt: nowIso(),
    token,
  }
  try {
    await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, "utf8")
  } catch (error) {
    await handle.close().catch(() => undefined)
    // We created this file exclusively, so removing our own half-written lock
    // cannot delete anyone else's.
    await unlink(lock).catch(() => undefined)
    throw error
  }
  await handle.close()
  return true
}

/**
 * Bounded, backed-off acquisition of the take-over lock; never spins forever.
 * Returns the token this process wrote into the lock, or null when it could not
 * be acquired. Stale locks are reclaimed and immediately replaced under the
 * `.reclaim` mutex so no third process can slip into an unlocked gap.
 */
async function acquireTakeoverLock(lock: string): Promise<string | null> {
  const token = randomId("lock")
  // A lock with no readable metadata is only protected for the grace period,
  // so waiting longer than that would turn a lock we just declined to steal
  // into one we reclaim on a later attempt. Stop short of the grace window; a
  // metadata lock's critical section is far shorter than this.
  const deadline = Date.now() + TAKEOVER_LOCK_GRACE_MS - 500
  let delay = TAKEOVER_LOCK_BASE_MS
  for (let attempt = 0; attempt < TAKEOVER_LOCK_ATTEMPTS; attempt += 1) {
    if (await tryCreateTakeoverLock(lock, token)) return token
    if (await reclaimAndAcquireTakeoverLock(lock, token)) return token
    if (Date.now() >= deadline) break
    await sleep(delay)
    delay = Math.min(delay * 2, TAKEOVER_LOCK_MAX_MS)
  }
  return null
}

/** Remove the take-over lock under `.reclaim` serialization only when it still carries our token. */
async function releaseTakeoverLock(lock: string, token: string): Promise<void> {
  const reclaimLock = `${lock}${TAKEOVER_RECLAIM_LOCK_SUFFIX}`
  const reclaimToken = await acquireReclaimLock(reclaimLock)
  if (!reclaimToken) return
  try {
    const raw = await readFile(lock, "utf8")
    const record = parseTakeoverLock(raw)
    if (!record || record.token !== token) return
    await unlink(lock)
  } catch {
    // Missing or unreadable: nothing of ours is left to release.
  } finally {
    await releaseReclaimLock(reclaimLock, reclaimToken)
  }
}

/** The sibling lock guarding every mutation of the lease file. */
function takeoverLockFile(): string {
  return `${leaseFile()}${TAKEOVER_LOCK_SUFFIX}`
}

type TakeoverOutcome =
  | { kind: "acquired"; tookOver: LeaseRecord | undefined }
  | { kind: "refused"; holder: LeaseRecord | null }

/**
 * Take over the expired lease at `file` while holding `lock`.
 *
 * Inside the lock the lease is re-read and checked against what the caller saw
 * outside it: it must still be expired, and its token and heartbeatAt must be
 * byte-for-byte the same. A renewal or another taker therefore forces a refusal
 * instead of a rename that would move a file the caller never inspected.
 */
async function takeoverExpiredLease(
  file: string,
  lock: string,
  observed: LeaseRecord | null,
  record: LeaseRecord,
): Promise<TakeoverOutcome> {
  const lockToken = await acquireTakeoverLock(lock)
  if (!lockToken) {
    return { kind: "refused", holder: await readLease() }
  }
  try {
    let rawLease: string | null = null
    try {
      rawLease = await readFile(file, "utf8")
    } catch {
      rawLease = null
    }
    let current: LeaseRecord | null = null
    if (rawLease !== null) {
      try {
        current = normalizeLease(JSON.parse(rawLease))
      } catch {
        current = null
      }
    }
    if (current) {
      // ① Still expired? ② Same token? ③ Same heartbeat (no renewal slipped in)?
      if (leaseBlocksOthers(current)) return { kind: "refused", holder: current }
      if (observed) {
        if (current.token !== observed.token) return { kind: "refused", holder: current }
        if (current.heartbeatAt !== observed.heartbeatAt) return { kind: "refused", holder: current }
      }
    }
    if (!(await verifyTakeoverLockOwned(lock, lockToken))) {
      return { kind: "refused", holder: await readLease() }
    }
    // Validated: move the stale lease aside (atomic), confirm bytes match what
    // we inspected, and re-verify we still own the takeover lock before unlink.
    const stale = `${file}.${process.pid}.${Date.now()}.stale`
    if (rawLease !== null) {
      let movedLease = false
      try {
        await rename(file, stale)
        movedLease = true
      } catch {
        movedLease = false
      }
      if (movedLease) {
        let movedContent: string | null = null
        try {
          movedContent = await readFile(stale, "utf8")
        } catch {
          movedContent = null
        }
        if (movedContent !== rawLease || !(await verifyTakeoverLockOwned(lock, lockToken))) {
          try {
            await readFile(file)
          } catch {
            await rename(stale, file).catch(() => undefined)
          }
          return { kind: "refused", holder: await readLease() }
        }
        await unlink(stale).catch(() => undefined)
      }
    }
    if (!(await verifyTakeoverLockOwned(lock, lockToken))) {
      return { kind: "refused", holder: await readLease() }
    }
    if (await tryCreateExclusive(file, record)) {
      if (await verifyTakeoverLockOwned(lock, lockToken)) {
        return { kind: "acquired", tookOver: current ?? observed ?? undefined }
      }
      // Our lock expired/disappeared during creation; withdraw our lease only
      // if it is still ours on disk.
      const rollbackAside = `${file}.rollback.${process.pid}.${randomId("lease")}`
      try {
        await rename(file, rollbackAside)
        const rollbackRaw = await readFile(rollbackAside, "utf8")
        const rollbackRecord = normalizeLease(JSON.parse(rollbackRaw))
        if (rollbackRecord?.token === record.token) {
          await unlink(rollbackAside).catch(() => undefined)
        } else {
          try {
            await readFile(file)
          } catch {
            await rename(rollbackAside, file).catch(() => undefined)
          }
        }
      } catch {
        // Already replaced or absent.
      }
      return { kind: "refused", holder: await readLease() }
    }
    return { kind: "refused", holder: await readLease() }
  } finally {
    await releaseTakeoverLock(lock, lockToken)
  }
}

/**
 * Run a lease mutation under the same take-over lock acquisitions use. The
 * token check and the write/delete therefore happen in one critical section: a
 * takeover cannot land between them. When the lock cannot be acquired the
 * mutation fails closed instead of acting on the file.
 */
async function withLeaseMutationLock<T>(fallback: T, work: (lock: string, token: string) => Promise<T>): Promise<T> {
  const lock = takeoverLockFile()
  const token = await acquireTakeoverLock(lock)
  if (!token) return fallback
  try {
    return await work(lock, token)
  } finally {
    await releaseTakeoverLock(lock, token)
  }
}

/** Refresh heartbeatAt while this process still owns an unexpired lease. */
export async function renewLease(): Promise<boolean> {
  return withLeaseMutationLock(false, async (lock, token) => {
    const current = await readLease()
    if (!current) return false
    if (!isThisProcess(current.pid, current.pidStartTime)) return false
    if (!lastAcquiredToken || current.token !== lastAcquiredToken) return false
    if (isLeaseExpired(current)) return false
    if (!(await verifyTakeoverLockOwned(lock, token))) return false
    try {
      await atomicWriteJson(leaseFile(), { ...current, heartbeatAt: nowIso() })
      return true
    } catch {
      return false
    }
  })
}

/** Attach the meeting id to a lease this process still owns. */
export async function attachMeetingToLease(meetingId: string): Promise<void> {
  await withLeaseMutationLock<void>(undefined, async (lock, token) => {
    const current = await readLease()
    if (!current || !isThisProcess(current.pid, current.pidStartTime)) return
    if (!lastAcquiredToken || current.token !== lastAcquiredToken) return
    if (!(await verifyTakeoverLockOwned(lock, token))) return
    try {
      await atomicWriteJson(leaseFile(), { ...current, meetingId })
    } catch {
      // The heartbeat keeps the lease alive; a missing meetingId is cosmetic.
    }
  })
}

/** Release a lease this process owns. Never removes another process's lease. */
export async function releaseLease(): Promise<void> {
  stopHeartbeat()
  await withLeaseMutationLock<void>(undefined, async (lock, token) => {
    const file = leaseFile()
    const current = await readLease()
    if (!current || !isThisProcess(current.pid, current.pidStartTime)) return
    if (!lastAcquiredToken || current.token !== lastAcquiredToken) return
    if (!(await verifyTakeoverLockOwned(lock, token))) return
    const aside = `${file}.release.${process.pid}.${randomId("lease")}`
    try {
      await rename(file, aside)
    } catch {
      return
    }
    try {
      const moved = normalizeLease(JSON.parse(await readFile(aside, "utf8")))
      if (moved && isThisProcess(moved.pid, moved.pidStartTime) && moved.token === lastAcquiredToken) {
        await unlink(aside).catch(() => undefined)
        lastAcquiredToken = null
        return
      }
    } catch {
      // Put back below if unreadable/mismatched.
    }
    try {
      await readFile(file)
    } catch {
      await rename(aside, file).catch(() => undefined)
    }
  })
}

export function stopLeaseHeartbeat(): void {
  stopHeartbeat()
}

/**
 * Make sure the heartbeat is running for a lease this process already owns.
 * Used when a second call finds its own lease still valid: the lease must keep
 * being renewed even though no new acquisition happened.
 */
export function ensureLeaseHeartbeat(): void {
  startHeartbeat()
}
