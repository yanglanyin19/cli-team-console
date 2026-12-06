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
import { open, readFile, rename, unlink } from "node:fs/promises"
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
const TAKEOVER_LOCK_ATTEMPTS = 40
const TAKEOVER_LOCK_BASE_MS = 5
const TAKEOVER_LOCK_MAX_MS = 50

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

async function tryCreateLockFile(lock: string): Promise<boolean> {
  let handle
  try {
    handle = await open(lock, "wx")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
    throw error
  }
  await handle.close()
  return true
}

/** Bounded, backed-off acquisition of the takeover lock; never spins forever. */
async function acquireTakeoverLock(lock: string): Promise<boolean> {
  let delay = TAKEOVER_LOCK_BASE_MS
  for (let attempt = 0; attempt < TAKEOVER_LOCK_ATTEMPTS; attempt += 1) {
    if (await tryCreateLockFile(lock)) return true
    await sleep(delay)
    delay = Math.min(delay * 2, TAKEOVER_LOCK_MAX_MS)
  }
  return false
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
  if (!(await acquireTakeoverLock(lock))) {
    return { kind: "refused", holder: await readLease() }
  }
  try {
    const current = await readLease()
    if (current) {
      // ① Still expired? ② Same token? ③ Same heartbeat (no renewal slipped in)?
      if (leaseBlocksOthers(current)) return { kind: "refused", holder: current }
      if (observed) {
        if (current.token !== observed.token) return { kind: "refused", holder: current }
        if (current.heartbeatAt !== observed.heartbeatAt) return { kind: "refused", holder: current }
      }
    }
    // Validated: move the stale lease aside (atomic) before creating ours.
    const stale = `${file}.${process.pid}.${Date.now()}.stale`
    try {
      await rename(file, stale)
    } catch {
      // It vanished or another writer moved it; the exclusive create decides.
    }
    await unlink(stale).catch(() => undefined)
    if (await tryCreateExclusive(file, record)) {
      return { kind: "acquired", tookOver: current ?? observed ?? undefined }
    }
    return { kind: "refused", holder: await readLease() }
  } finally {
    await unlink(lock).catch(() => undefined)
  }
}

/** Refresh heartbeatAt while this process still owns an unexpired lease. */
export async function renewLease(): Promise<boolean> {
  const current = await readLease()
  if (!current) return false
  if (!isThisProcess(current.pid, current.pidStartTime)) return false
  if (!lastAcquiredToken || current.token !== lastAcquiredToken) return false
  if (isLeaseExpired(current)) return false
  try {
    await atomicWriteJson(leaseFile(), { ...current, heartbeatAt: nowIso() })
    return true
  } catch {
    return false
  }
}

/** Attach the meeting id to a lease this process still owns. */
export async function attachMeetingToLease(meetingId: string): Promise<void> {
  const current = await readLease()
  if (!current || !isThisProcess(current.pid, current.pidStartTime)) return
  if (!lastAcquiredToken || current.token !== lastAcquiredToken) return
  try {
    await atomicWriteJson(leaseFile(), { ...current, meetingId })
  } catch {
    // The heartbeat keeps the lease alive; a missing meetingId is cosmetic.
  }
}

/** Release a lease this process owns. Never removes another process's lease. */
export async function releaseLease(): Promise<void> {
  stopHeartbeat()
  const current = await readLease()
  if (!current || !isThisProcess(current.pid, current.pidStartTime)) return
  if (!lastAcquiredToken || current.token !== lastAcquiredToken) return
  await unlink(leaseFile()).catch(() => undefined)
  lastAcquiredToken = null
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
