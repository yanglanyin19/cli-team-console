/**
 * Single-writer lock for the shared data directory (0.22.0).
 *
 * The lock is a tiny JSON record `{pid, pidStartTime, startedAt}`. Ownership is
 * decided by PID *and* process start time so a recycled PID can never pin the
 * store in permanent read-only mode. Stale or reused locks are taken over with
 * an atomic rename + exclusive-create sequence.
 */
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises"
import path from "node:path"
import { isPidAlive as defaultIsPidAlive } from "./concurrency-guard.js"
import {
  isThisProcess,
  processStartTime as defaultProcessStartTime,
  resolveProcessStartTime as defaultResolveProcessStartTime,
  sameProcessStartTime,
} from "./process-identity.js"
import { isRecord, nowIso } from "./util.js"
import type { ServerPaths } from "./paths.js"

export interface WriterLockRecord {
  pid?: unknown
  pidStartTime?: unknown
  startedAt?: unknown
}

export interface WriterLockResolution {
  readOnly: boolean
  reason?: string
  holderPid?: number
}

export interface StoreWriterLockDeps {
  pid?: () => number
  pidStartTime?: () => string
  isPidAlive?: (pid: number) => boolean
  isThisProcess?: (pid: unknown, pidStartTime: unknown) => boolean
  resolveProcessStartTime?: (pid: number) => Promise<string | null>
}

/** Resolve the writer lock path, keeping compatibility with legacy mock paths. */
export function writerLockFileFor(paths: Pick<ServerPaths, "data" | "writerLock">): string {
  return paths.writerLock || path.join(paths.data, "writer.lock.json")
}

function parseLockRecord(text: string | null): WriterLockRecord | null {
  if (!text) return null
  try {
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed) ? (parsed as WriterLockRecord) : null
  } catch {
    return null
  }
}

function validRecord(record: WriterLockRecord | null): record is { pid: number; pidStartTime: string; startedAt?: unknown } {
  return !!record && typeof record.pid === "number" && Number.isInteger(record.pid) && record.pid > 0 && typeof record.pidStartTime === "string" && record.pidStartTime.length > 0
}

export class StoreWriterLock {
  readOnlyMode = false
  readOnlyReason?: string
  holdsWriterLock = false
  private readonly pid: () => number
  private readonly pidStartTime: () => string
  private readonly isPidAlive: (pid: number) => boolean
  private readonly isThisProcess: (pid: unknown, pidStartTime: unknown) => boolean
  private readonly resolveProcessStartTime: (pid: number) => Promise<string | null>

  constructor(
    readonly lockFile: string,
    deps: StoreWriterLockDeps = {},
  ) {
    this.pid = deps.pid ?? (() => process.pid)
    this.pidStartTime = deps.pidStartTime ?? defaultProcessStartTime
    this.isPidAlive = deps.isPidAlive ?? defaultIsPidAlive
    this.isThisProcess = deps.isThisProcess ?? isThisProcess
    this.resolveProcessStartTime = deps.resolveProcessStartTime ?? defaultResolveProcessStartTime
  }

  markReadOnly(reason: string): void {
    this.readOnlyMode = true
    this.readOnlyReason = reason
    this.holdsWriterLock = false
  }

  private selfRecord(): WriterLockRecord {
    return { pid: this.pid(), pidStartTime: this.pidStartTime(), startedAt: nowIso() }
  }

  /** True only when the recorded owner is alive AND its start time still matches. */
  async isActiveOwner(record: WriterLockRecord | null): Promise<WriterLockResolution> {
    if (!validRecord(record)) return { readOnly: false }
    const pid = record.pid
    const recordedStart = record.pidStartTime
    if (this.isThisProcess(pid, recordedStart)) return { readOnly: false, holderPid: pid }
    if (!this.isPidAlive(pid)) return { readOnly: false }
    const actualStart = await this.resolveProcessStartTime(pid)
    if (!actualStart) {
      // Conservatively treat an unverifiable live PID as the owner.
      return {
        readOnly: true,
        holderPid: pid,
        reason: `检测到另一活跃写入进程（PID=${pid}），当前实例降级为只读模式，不抢写或误杀在跑任务`,
      }
    }
    if (sameProcessStartTime(actualStart, recordedStart)) {
      return {
        readOnly: true,
        holderPid: pid,
        reason: `检测到另一活跃写入进程（PID=${pid}），当前实例降级为只读模式，不抢写或误杀在跑任务`,
      }
    }
    // Same PID, different process start time: PID was recycled, lock is stale.
    return { readOnly: false }
  }

  private async readRaw(): Promise<{ raw: string; record: WriterLockRecord | null } | null> {
    try {
      const raw = await readFile(this.lockFile, "utf8")
      return { raw, record: parseLockRecord(raw) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
      return null
    }
  }

  private async tryExclusiveCreate(): Promise<boolean> {
    let handle
    try {
      await mkdir(path.dirname(this.lockFile), { recursive: true }).catch(() => undefined)
      handle = await open(this.lockFile, "wx", 0o600)
      await handle.writeFile(`${JSON.stringify(this.selfRecord(), null, 2)}\n`, "utf8")
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
      throw error
    } finally {
      await handle?.close().catch(() => undefined)
    }
  }

  private async takeoverStale(staleRaw: string): Promise<boolean> {
    const tombstone = `${this.lockFile}.stale.${this.pid()}.${Date.now()}.${Math.random().toString(16).slice(2)}`
    try {
      await rename(this.lockFile, tombstone)
    } catch {
      return false
    }
    // If a rival replaced the lock between our read and the rename, the
    // tombstone holds a different (still valid) record: put it back untouched.
    const movedRaw = await readFile(tombstone, "utf8").catch(() => null)
    if (movedRaw !== staleRaw) {
      await rename(tombstone, this.lockFile).catch(() => undefined)
      return false
    }
    let created = false
    try {
      created = await this.tryExclusiveCreate()
    } finally {
      await unlink(tombstone).catch(() => undefined)
    }
    return created
  }

  /** Acquire ownership or mark this instance read-only. Must run before recovery. */
  async acquire(): Promise<WriterLockResolution> {
    await mkdir(path.dirname(this.lockFile), { recursive: true }).catch(() => undefined)
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const current = await this.readRaw()
      if (current) {
        const active = await this.isActiveOwner(current.record)
        if (active.readOnly) {
          this.readOnlyMode = true
          this.readOnlyReason = active.reason
          this.holdsWriterLock = false
          return active
        }
        if (current.record && validRecord(current.record) && this.isThisProcess(current.record.pid, current.record.pidStartTime)) {
          // Our own process already owns it (e.g. re-acquire): refresh timestamp.
          if (await this.takeoverStale(current.raw)) {
            this.holdsWriterLock = true
            this.readOnlyMode = false
            this.readOnlyReason = undefined
            return { readOnly: false }
          }
          continue
        }
        if (await this.takeoverStale(current.raw)) {
          this.holdsWriterLock = true
          this.readOnlyMode = false
          this.readOnlyReason = undefined
          return { readOnly: false }
        }
        continue
      }
      if (await this.tryExclusiveCreate()) {
        this.holdsWriterLock = true
        this.readOnlyMode = false
        this.readOnlyReason = undefined
        return { readOnly: false }
      }
    }
    this.readOnlyMode = true
    this.readOnlyReason = "写锁接管竞争失败，当前实例降级为只读模式，不抢写或误杀在跑任务"
    this.holdsWriterLock = false
    return { readOnly: true, reason: this.readOnlyReason }
  }

  /** Release only when the disk lock still belongs to this process. */
  async release(): Promise<void> {
    if (!this.holdsWriterLock) return
    const current = await this.readRaw()
    if (!current || !current.record || this.isThisProcess(current.record.pid, current.record.pidStartTime)) {
      await unlink(this.lockFile).catch(() => undefined)
    }
    this.holdsWriterLock = false
  }
}
