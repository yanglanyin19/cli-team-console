/**
 * Bidirectional parent/child ownership ledger (M1).
 *
 * Persists spawned child CLI processes to `<data>/runtime/children.json` so a
 * restarted server can clean up children whose *owner* server died (and never
 * touch live-owner children or PID-reused targets). Rollback env:
 * `CLI_TEAM_CHILD_LEDGER=0` disables all reads/writes/sweeps.
 */
import { mkdir, open, readFile, rename, rm, stat, writeFile, chmod } from "node:fs/promises"
import path from "node:path"
import { dataDir } from "../paths.js"
import { listProcesses } from "../process.js"
import { resolveProcessStartTime, sameProcessStartTime } from "../process-identity.js"
import { isRecord, randomId } from "../util.js"

export interface ChildLedgerEntry {
  pid: number
  exePath: string
  startedAtIso: string
  ownerPid: number
  ownerStartToken: string
  providerId?: string
  taskId?: string
}

export interface ChildLedgerProcessRow {
  pid: number
  startedAt?: number | string
  startedAtIso?: string
  exePath?: string
  executablePath?: string
  executable?: string
  name?: string
}

export interface ChildLedgerOptions {
  dataDir?: string
  debounceMs?: number
}

export interface ChildLedgerSweepOptions {
  excludePids?: number[]
  listProcesses?: () => Promise<ChildLedgerProcessRow[]>
  killPid?: (pid: number) => Promise<boolean> | boolean
  isOwnerAlive?: (pid: number) => boolean | Promise<boolean>
  resolveOwnerStartTime?: (pid: number) => Promise<string | null>
}

const START_TOLERANCE_MS = 2000
const LOCK_STALE_MS = 30_000
const LOCK_TIMEOUT_MS = 15_000

/** Cross-instance in-process write queue keyed by normalized ledger file path. */
const fileWriteChains = new Map<string, Promise<void>>()

function enqueueFileWrite<T>(file: string, work: () => Promise<T>): Promise<T> {
  const key = normalizePathForCompare(file)
  const previous = fileWriteChains.get(key) ?? Promise.resolve()
  const next = previous.then(work, work)
  const tail = next.then(() => undefined, () => undefined)
  fileWriteChains.set(key, tail)
  void tail.then(() => {
    if (fileWriteChains.get(key) === tail) fileWriteChains.delete(key)
  })
  return next
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Exclusive cross-process lock via `open(lock, "wx")` with stale-lock recovery. */
async function withCrossProcessFileLock<T>(file: string, work: () => Promise<T>): Promise<T> {
  const lockFile = `${file}.lock`
  await mkdir(path.dirname(lockFile), { recursive: true })
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  let handle: Awaited<ReturnType<typeof open>> | undefined
  const token = `${process.pid}:${Date.now()}:${randomId()}`
  while (!handle) {
    let candidate: Awaited<ReturnType<typeof open>> | undefined
    try {
      candidate = await open(lockFile, "wx", 0o600)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code !== "EEXIST") throw error
      let stale = false
      try {
        const info = await stat(lockFile)
        stale = Date.now() - info.mtimeMs > LOCK_STALE_MS
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException | null)?.code === "ENOENT") continue
      }
      if (stale) {
        // Move the stale lock aside atomically before deleting: a concurrent
        // process that already replaced lockFile must never have its new lock removed.
        const staleTmp = `${lockFile}.${process.pid}.${randomId()}.stale`
        try {
          await rename(lockFile, staleTmp)
          await rm(staleTmp, { force: true }).catch(() => undefined)
          continue
        } catch {
          // Lost the stale-lock race or rename failed; back off and retry.
        }
      }
      if (Date.now() >= deadline) throw new Error(`Timed out acquiring child ledger lock: ${lockFile}`)
      await sleep(15 + Math.floor(Math.random() * 15))
      continue
    }

    try {
      await candidate.writeFile(token, "utf8")
      // Re-read before entering the critical section: if a stale reclaimer moved
      // our lock away and someone else owns lockFile now, do not enter.
      const owned = await readFile(lockFile, "utf8").then((text) => text === token, () => false)
      if (owned) {
        handle = candidate
        break
      }
      await candidate.close().catch(() => undefined)
      if (Date.now() >= deadline) throw new Error(`Timed out acquiring child ledger lock: ${lockFile}`)
      await sleep(15 + Math.floor(Math.random() * 15))
    } catch (writeError) {
      await candidate.close().catch(() => undefined)
      try {
        if ((await readFile(lockFile, "utf8")) === token) {
          await rm(lockFile, { force: true }).catch(() => undefined)
        }
      } catch {
        // Never delete a lock owned by someone else during cleanup.
      }
      throw writeError
    }
  }
  try {
    return await work()
  } finally {
    await handle.close().catch(() => undefined)
    try {
      const held = await readFile(lockFile, "utf8")
      if (held === token) await rm(lockFile, { force: true }).catch(() => undefined)
    } catch {
      // Lock already removed or unreadable; never delete another owner's lock.
    }
  }
}

export function childLedgerEnabled(): boolean {
  return process.env.CLI_TEAM_CHILD_LEDGER !== "0"
}

function defaultOwnerAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "EPERM"
  }
}

async function defaultKillPid(pid: number): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false
  if (process.platform === "win32") {
    try {
      const { spawn } = await import("node:child_process")
      return await new Promise<boolean>((resolve) => {
        const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
          shell: false,
          windowsHide: true,
          stdio: "ignore",
        })
        killer.on("error", () => resolve(false))
        killer.on("close", (code) => resolve(code === 0 || !defaultOwnerAlive(pid)))
      })
    } catch {
      return false
    }
  }
  try {
    process.kill(pid, "SIGKILL")
    return true
  } catch {
    return !defaultOwnerAlive(pid)
  }
}

function normalizePathForCompare(value: string): string {
  const cleaned = value.trim().replace(/^"|"$/g, "")
  return process.platform === "win32" ? path.resolve(cleaned).toLowerCase() : path.resolve(cleaned)
}

function matchesExePath(entryPath: string, row: ChildLedgerProcessRow): boolean {
  const rowPath = [row.exePath, row.executablePath, row.executable, row.name].find(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  )
  if (!rowPath) return false
  if (normalizePathForCompare(entryPath) === normalizePathForCompare(rowPath)) return true
  const baseOf = (v: string): string => path.basename(v.trim().replace(/^"|"$/g, "")).toLowerCase()
  return baseOf(entryPath) === baseOf(rowPath) && baseOf(entryPath).length > 0
}

function matchesStartedAt(expectedIso: string, row: ChildLedgerProcessRow): boolean {
  const expectedMs = Date.parse(expectedIso)
  if (!Number.isFinite(expectedMs)) return false
  const raw = row.startedAt !== undefined ? row.startedAt : row.startedAtIso
  const rowMs = typeof raw === "number" ? raw : typeof raw === "string" ? Date.parse(raw) : NaN
  if (!Number.isFinite(rowMs) || rowMs <= 0) return false
  return Math.abs(rowMs - expectedMs) <= START_TOLERANCE_MS
}

function parseDiskEntries(raw: unknown): Map<number, ChildLedgerEntry> {
  const list = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.children) ? raw.children : []
  const diskEntries = new Map<number, ChildLedgerEntry>()
  for (const item of list) {
    if (!isRecord(item)) continue
    const pid = Number(item.pid)
    const ownerPid = Number(item.ownerPid)
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ownerPid) || ownerPid <= 0) continue
    diskEntries.set(pid, {
      pid,
      exePath: typeof item.exePath === "string" ? item.exePath : "",
      startedAtIso: typeof item.startedAtIso === "string" ? item.startedAtIso : "",
      ownerPid,
      ownerStartToken: typeof item.ownerStartToken === "string" ? item.ownerStartToken : "",
      ...(typeof item.providerId === "string" ? { providerId: item.providerId } : {}),
      ...(typeof item.taskId === "string" ? { taskId: item.taskId } : {}),
    })
  }
  return diskEntries
}

export class ChildLedger {
  private readonly entries = new Map<number, ChildLedgerEntry>()
  /** Local modifications not yet persisted by a completed flush(). */
  private readonly pendingEntries = new Map<number, ChildLedgerEntry>()
  /** Explicitly removed PIDs that must not be resurrected from disk on flush. */
  private readonly removedPids = new Set<number>()
  private readonly explicitDataDir?: string
  private readonly debounceMs: number
  private timer: NodeJS.Timeout | null = null
  private opChain: Promise<unknown> = Promise.resolve()
  private loaded = false

  constructor(options: ChildLedgerOptions | string = {}) {
    const opts = typeof options === "string" ? { dataDir: options } : options
    this.explicitDataDir = opts.dataDir
    this.debounceMs = Math.max(10, opts.debounceMs ?? 200)
  }

  private filePath(): string {
    return path.join(this.explicitDataDir ?? dataDir(), "runtime", "children.json")
  }

  list(): ChildLedgerEntry[] {
    return [...this.entries.values()]
  }

  /** Serialize all async ledger operations (load/flush/sweep) on one chain. */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.opChain.then(work, work)
    this.opChain = next.then(() => undefined, () => undefined)
    return next
  }

  private async readDiskEntries(): Promise<Map<number, ChildLedgerEntry>> {
    try {
      const text = await readFile(this.filePath(), "utf8")
      return parseDiskEntries(JSON.parse(text))
    } catch {
      return new Map()
    }
  }

  /** Merge base (disk) records with local pending writes and removal tombstones. */
  private mergeLocal(base: Map<number, ChildLedgerEntry>): Map<number, ChildLedgerEntry> {
    const merged = new Map(base)
    for (const [pid, entry] of this.pendingEntries) merged.set(pid, entry)
    for (const pid of this.removedPids) merged.delete(pid)
    return merged
  }

  private replaceEntries(next: Map<number, ChildLedgerEntry>): void {
    this.entries.clear()
    for (const [pid, entry] of next) this.entries.set(pid, entry)
  }

  private dropEntry(pid: number): void {
    this.entries.delete(pid)
    this.pendingEntries.delete(pid)
    this.removedPids.add(pid)
  }

  async load(): Promise<ChildLedgerEntry[]> {
    return this.enqueue(() => this.doLoad())
  }

  private async doLoad(): Promise<ChildLedgerEntry[]> {
    if (!childLedgerEnabled()) {
      this.replaceEntries(new Map())
      this.pendingEntries.clear()
      this.removedPids.clear()
      this.loaded = true
      return []
    }
    const disk = await this.readDiskEntries()
    this.replaceEntries(this.mergeLocal(disk))
    this.loaded = true
    return this.list()
  }

  register(entry: ChildLedgerEntry): void {
    if (!childLedgerEnabled()) return
    if (!Number.isInteger(entry?.pid) || entry.pid <= 0) return
    if (entry.pid === process.pid) return
    const clean: ChildLedgerEntry = {
      pid: entry.pid,
      exePath: typeof entry.exePath === "string" ? entry.exePath : "",
      startedAtIso: typeof entry.startedAtIso === "string" ? entry.startedAtIso : "",
      ownerPid: Number.isInteger(entry.ownerPid) && entry.ownerPid > 0 ? entry.ownerPid : process.pid,
      ownerStartToken: typeof entry.ownerStartToken === "string" ? entry.ownerStartToken : "",
      ...(entry.providerId ? { providerId: entry.providerId } : {}),
      ...(entry.taskId ? { taskId: entry.taskId } : {}),
    }
    // Never set loaded=true here: sweep/load must still read prior crash-orphan rows.
    this.entries.set(clean.pid, clean)
    this.pendingEntries.set(clean.pid, clean)
    this.removedPids.delete(clean.pid)
    this.scheduleWrite()
  }

  unregister(pid: number): void {
    if (!childLedgerEnabled()) return
    if (!Number.isInteger(pid) || pid <= 0) return
    this.dropEntry(pid)
    this.scheduleWrite()
  }

  private scheduleWrite(): void {
    if (!childLedgerEnabled()) return
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush().catch(() => undefined)
    }, this.debounceMs)
    this.timer.unref?.()
  }

  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (!childLedgerEnabled()) return
    return this.enqueue(() => this.doFlush())
  }

  private async doFlush(): Promise<void> {
    if (!childLedgerEnabled()) return
    const file = this.filePath()
    await enqueueFileWrite(file, () => withCrossProcessFileLock(file, async () => {
      // Read-merge-write under both locks: concurrent flushes from other
      // instances or processes never overwrite each other's entries.
      const disk = await this.readDiskEntries()
      const merged = this.mergeLocal(disk)
      const pendingSnapshot = new Map(this.pendingEntries)
      const removedSnapshot = new Set(this.removedPids)
      const payload = `${JSON.stringify({ version: 1, children: [...merged.values()] })}\n`
      const tmp = `${file}.${process.pid}.${Date.now()}.${randomId()}.tmp`
      await mkdir(path.dirname(file), { recursive: true })
      try {
        await writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 })
        for (let attempt = 0; ; attempt += 1) {
          try {
            await rename(tmp, file)
            break
          } catch (error) {
            const code = (error as NodeJS.ErrnoException | null)?.code
            if (attempt >= 2 || (code !== "EPERM" && code !== "EBUSY" && code !== "EEXIST")) throw error
            await sleep(25 * (attempt + 1))
          }
        }
        if (process.platform === "win32") await chmod(file, 0o600).catch(() => undefined)
        else await chmod(file, 0o600)
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => undefined)
        throw error
      }

      for (const [pid, entry] of pendingSnapshot) {
        // Keep entries re-registered concurrently with newer object identity.
        if (this.pendingEntries.get(pid) === entry) this.pendingEntries.delete(pid)
      }
      for (const pid of removedSnapshot) {
        if (!this.pendingEntries.has(pid)) this.removedPids.delete(pid)
      }
      this.replaceEntries(this.mergeLocal(merged))
      this.loaded = true
    }))
  }

  /**
   * Sweep entries whose owning server is confirmed dead OR whose owner start
   * token changed (PID reuse). Kills ONLY when target exists, pid is not
   * self/excluded, and BOTH startedAtIso (±2s) and exePath match the live row.
   */
  async sweepDeadOwnerChildren(options: ChildLedgerSweepOptions = {}): Promise<number[]> {
    return this.enqueue(() => this.doSweep(options))
  }

  private async doSweep(options: ChildLedgerSweepOptions): Promise<number[]> {
    if (!childLedgerEnabled()) return []
    if (!this.loaded) await this.doLoad()
    const excludeSet = new Set<number>((options.excludePids ?? []).filter((n) => Number.isInteger(n)))
    excludeSet.add(process.pid)
    const listProcesses = options.listProcesses ?? defaultListChildProcesses
    const killPid = options.killPid ?? defaultKillPid
    const isOwnerAlive = options.isOwnerAlive ?? defaultOwnerAlive
    const resolveOwnerStart = options.resolveOwnerStartTime ?? resolveProcessStartTime
    const ownerTokenCache = new Map<number, Promise<string | null>>()
    // Lazy process table: zero CIM/ps subprocess when ledger has no dead-owner candidates.
    let byPidPromise: Promise<Map<number, ChildLedgerProcessRow>> | undefined
    const getByPid = (): Promise<Map<number, ChildLedgerProcessRow>> => {
      if (!byPidPromise) {
        byPidPromise = listProcesses()
          .catch(() => [] as ChildLedgerProcessRow[])
          .then((rows) => {
            const byPid = new Map<number, ChildLedgerProcessRow>()
            for (const row of rows) {
              if (row && Number.isInteger(row.pid) && row.pid > 0) byPid.set(row.pid, row)
            }
            return byPid
          })
      }
      return byPidPromise
    }

    const killed: number[] = []
    let dirty = false
    for (const entry of this.list()) {
      if (entry.pid === process.pid || excludeSet.has(entry.pid)) continue
      if (!Number.isInteger(entry.ownerPid) || entry.ownerPid <= 0) {
        this.dropEntry(entry.pid)
        dirty = true
        continue
      }

      const ownerAlive = await Promise.resolve()
        .then(() => isOwnerAlive(entry.ownerPid))
        .then((v) => v === true)
        .catch(() => true)
      let tokenMismatch = false
      if (entry.ownerStartToken && ownerAlive) {
        let pendingToken = ownerTokenCache.get(entry.ownerPid)
        if (!pendingToken) {
          pendingToken = Promise.resolve()
            .then(() => resolveOwnerStart(entry.ownerPid))
            .catch(() => null)
          ownerTokenCache.set(entry.ownerPid, pendingToken)
        }
        const resolved = await pendingToken
        if (typeof resolved === "string" && resolved.trim()) {
          tokenMismatch = !sameProcessStartTime(resolved, entry.ownerStartToken, START_TOLERANCE_MS)
        }
      }
      if (ownerAlive && !tokenMismatch) continue

      // Owner dead or PID reused. Never kill on missing/invalid identity fields.
      const startValid = typeof entry.startedAtIso === "string" && Number.isFinite(Date.parse(entry.startedAtIso))
      const exeValid = typeof entry.exePath === "string" && entry.exePath.trim().length > 0
      const target = excludeSet.has(entry.pid) || entry.pid === process.pid ? undefined : (await getByPid()).get(entry.pid)
      if (target && startValid && exeValid && matchesStartedAt(entry.startedAtIso, target) && matchesExePath(entry.exePath, target)) {
        const ok = await Promise.resolve(killPid(entry.pid)).catch(() => false)
        if (ok) killed.push(entry.pid)
      }
      // Remove stale ledger record (target gone, PID reused, or identity unverifiable).
      this.dropEntry(entry.pid)
      dirty = true
    }
    if (dirty) await this.doFlush().catch(() => undefined)
    return killed
  }
}

async function defaultListChildProcesses(): Promise<ChildLedgerProcessRow[]> {
  return await listProcesses({ fresh: true })
}

/** Process-wide default singleton (lazy dataDir resolution on first IO). */
export const sharedChildLedger = new ChildLedger()
