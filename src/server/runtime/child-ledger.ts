/**
 * Bidirectional parent/child ownership ledger (M1).
 *
 * Persists spawned child CLI processes to `<data>/runtime/children.json` so a
 * restarted server can clean up children whose *owner* server died (and never
 * touch live-owner children or PID-reused targets). Rollback env:
 * `CLI_TEAM_CHILD_LEDGER=0` disables all reads/writes/sweeps.
 */
import { mkdir, readFile, rename, writeFile, chmod } from "node:fs/promises"
import path from "node:path"
import { dataDir } from "../paths.js"
import { listWindowsProcesses, type WindowsProcessRow } from "../process.js"
import { resolveProcessStartTime, sameProcessStartTime } from "../process-identity.js"
import { isRecord } from "../util.js"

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

export class ChildLedger {
  private readonly entries = new Map<number, ChildLedgerEntry>()
  private readonly explicitDataDir?: string
  private readonly debounceMs: number
  private timer: NodeJS.Timeout | null = null
  private writeChain: Promise<void> = Promise.resolve()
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

  async load(): Promise<ChildLedgerEntry[]> {
    if (!childLedgerEnabled()) {
      this.entries.clear()
      this.loaded = true
      return []
    }
    try {
      const text = await readFile(this.filePath(), "utf8")
      const raw: unknown = JSON.parse(text)
      const list = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.children) ? raw.children : []
      const diskEntries = new Map<number, ChildLedgerEntry>()
      for (const item of list) {
        if (!isRecord(item)) continue
        const pid = Number(item.pid)
        const ownerPid = Number(item.ownerPid)
        if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ownerPid) || ownerPid <= 0) continue
        const entry: ChildLedgerEntry = {
          pid,
          exePath: typeof item.exePath === "string" ? item.exePath : "",
          startedAtIso: typeof item.startedAtIso === "string" ? item.startedAtIso : "",
          ownerPid,
          ownerStartToken: typeof item.ownerStartToken === "string" ? item.ownerStartToken : "",
          ...(typeof item.providerId === "string" ? { providerId: item.providerId } : {}),
          ...(typeof item.taskId === "string" ? { taskId: item.taskId } : {}),
        }
        diskEntries.set(pid, entry)
      }
      for (const [pid, entry] of diskEntries) {
        if (!this.entries.has(pid)) this.entries.set(pid, entry)
      }
    } catch {
      // ENOENT or corrupt JSON: start empty without throwing.
    }
    this.loaded = true
    return this.list()
  }

  register(entry: ChildLedgerEntry): void {
    if (!childLedgerEnabled()) return
    if (!Number.isInteger(entry?.pid) || entry.pid <= 0) return
    if (entry.pid === process.pid) return
    this.entries.set(entry.pid, {
      pid: entry.pid,
      exePath: typeof entry.exePath === "string" ? entry.exePath : "",
      startedAtIso: typeof entry.startedAtIso === "string" ? entry.startedAtIso : "",
      ownerPid: Number.isInteger(entry.ownerPid) && entry.ownerPid > 0 ? entry.ownerPid : process.pid,
      ownerStartToken: typeof entry.ownerStartToken === "string" ? entry.ownerStartToken : "",
      ...(entry.providerId ? { providerId: entry.providerId } : {}),
      ...(entry.taskId ? { taskId: entry.taskId } : {}),
    })
    this.loaded = true
    this.scheduleWrite()
  }

  unregister(pid: number): void {
    if (!childLedgerEnabled()) return
    if (this.entries.delete(pid)) this.scheduleWrite()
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
    const payload = `${JSON.stringify({ version: 1, children: this.list() })}\n`
    const file = this.filePath()
    const next = this.writeChain.catch(() => undefined).then(async () => {
      await mkdir(path.dirname(file), { recursive: true })
      const tmp = `${file}.${process.pid}.tmp`
      await writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 })
      await rename(tmp, file)
      await chmod(file, 0o600).catch(() => undefined)
    })
    this.writeChain = next.catch(() => undefined)
    return next
  }

  /**
   * Sweep entries whose owning server is confirmed dead OR whose owner start
   * token changed (PID reuse). Kills ONLY when target exists, pid is not
   * self/excluded, and BOTH startedAtIso (±2s) and exePath match the live row.
   */
  async sweepDeadOwnerChildren(options: ChildLedgerSweepOptions = {}): Promise<number[]> {
    if (!childLedgerEnabled()) return []
    if (!this.loaded) await this.load()
    const excludeSet = new Set<number>((options.excludePids ?? []).filter((n) => Number.isInteger(n)))
    excludeSet.add(process.pid)
    const listProcesses =
      options.listProcesses ??
      (async (): Promise<ChildLedgerProcessRow[]> => await listWindowsProcesses())
    const killPid = options.killPid ?? defaultKillPid
    const isOwnerAlive = options.isOwnerAlive ?? defaultOwnerAlive
    const resolveOwnerStart = options.resolveOwnerStartTime ?? resolveProcessStartTime

    const rows = await listProcesses().catch(() => [] as ChildLedgerProcessRow[])
    const byPid = new Map<number, ChildLedgerProcessRow>()
    for (const row of rows) {
      if (row && Number.isInteger(row.pid) && row.pid > 0) byPid.set(row.pid, row)
    }

    const killed: number[] = []
    let dirty = false
    for (const entry of this.list()) {
      if (entry.pid === process.pid || excludeSet.has(entry.pid)) continue
      if (!Number.isInteger(entry.ownerPid) || entry.ownerPid <= 0) {
        this.entries.delete(entry.pid)
        dirty = true
        continue
      }

      const ownerAlive = await Promise.resolve()
        .then(() => isOwnerAlive(entry.ownerPid))
        .then((v) => v === true)
        .catch(() => true)
      let tokenMismatch = false
      if (entry.ownerStartToken && ownerAlive) {
        const resolved = await Promise.resolve()
          .then(() => resolveOwnerStart(entry.ownerPid))
          .catch(() => null)
        if (typeof resolved === "string" && resolved.trim()) {
          tokenMismatch = !sameProcessStartTime(resolved, entry.ownerStartToken, START_TOLERANCE_MS)
        }
      }
      if (ownerAlive && !tokenMismatch) continue

      // Owner dead or PID reused. Never kill on missing/invalid identity fields.
      const startValid = typeof entry.startedAtIso === "string" && Number.isFinite(Date.parse(entry.startedAtIso))
      const exeValid = typeof entry.exePath === "string" && entry.exePath.trim().length > 0
      const target = excludeSet.has(entry.pid) || entry.pid === process.pid ? undefined : byPid.get(entry.pid)
      if (target && startValid && exeValid && matchesStartedAt(entry.startedAtIso, target) && matchesExePath(entry.exePath, target)) {
        const ok = await Promise.resolve(killPid(entry.pid)).catch(() => false)
        if (ok) killed.push(entry.pid)
      }
      // Remove stale ledger record (target gone, PID reused, or identity unverifiable).
      this.entries.delete(entry.pid)
      dirty = true
    }
    if (dirty) await this.flush()
    return killed
  }
}

/** Process-wide default singleton (lazy dataDir resolution on first IO). */
export const sharedChildLedger = new ChildLedger()
