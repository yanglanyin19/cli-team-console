/**
 * Single-writer lock for the shared data directory (0.22.0).
 *
 * The lock is a tiny JSON record `{pid, pidStartTime, startedAt}`. Ownership is
 * decided by PID *and* process start time so a recycled PID can never pin the
 * store in permanent read-only mode. Stale or reused locks are taken over with
 * an atomic rename + exclusive-create sequence.
 */
import { createHash } from "node:crypto"
import { mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises"
import net from "node:net"
import os from "node:os"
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

/** Stable per-dataDir exclusive endpoint for the named-pipe/socket writer lock. */
function pipePathFor(lockFile: string): string {
  const resolved = path.resolve(path.dirname(lockFile))
  const normalized = process.platform === "win32" ? resolved.toLowerCase() : resolved
  const hash = createHash("sha256").update(normalized).digest("hex").slice(0, 24)
  return process.platform === "win32"
    ? `\\\\.\\pipe\\cli-team-lock-${hash}`
    : path.join(os.tmpdir(), `cli-team-lock-${hash}.sock`)
}

export class StoreWriterLock {
  readOnlyMode = false
  readOnlyReason?: string
  holdsWriterLock = false
  private readonly pid: () => number
  private readonly pS: () => string
  private readonly isPidAlive: (pid: number) => boolean
  private readonly iS: (pid: unknown, pidStartTime: unknown) => boolean
  private readonly ps: (pid: number) => Promise<string | null>
  private pp: net.Server | null = null
  private pSx = new Set<net.Socket>()
  private pO = false
  private readonly startedAt = nowIso()

  constructor(
    readonly lockFile: string,
    deps: StoreWriterLockDeps = {},
  ) {
    this.pid = deps.pid ?? (() => process.pid)
    this.pS = deps.pidStartTime ?? defaultProcessStartTime
    this.isPidAlive = deps.isPidAlive ?? defaultIsPidAlive
    this.iS = deps.isThisProcess ?? isThisProcess
    this.ps = deps.resolveProcessStartTime ?? defaultResolveProcessStartTime
  }

  markReadOnly(reason: string): void {
    this.readOnlyMode = true
    this.readOnlyReason = reason
    this.holdsWriterLock = false
    if (this.pO) {
      this.pO = false
      const pipePath = pipePathFor(this.lockFile)
      if (process.platform !== "win32") void unlink(pipePath).catch(() => undefined)
      this.cP()
    }
  }

  private sR(): WriterLockRecord {
    return { pid: this.pid(), pidStartTime: this.pS(), startedAt: nowIso() }
  }

  /** True only when the recorded owner is alive AND its start time still matches. */
  async iAO(record: WriterLockRecord | null): Promise<WriterLockResolution> {
    if (!validRecord(record)) return { readOnly: false }
    const pid = record.pid
    const recordedStart = record.pidStartTime
    if (this.iS(pid, recordedStart)) return { readOnly: false, holderPid: pid }
    if (!this.isPidAlive(pid)) return { readOnly: false }
    const actualStart = await this.ps(pid)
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

  private async rR(): Promise<{ raw: string; record: WriterLockRecord | null } | null> {
    try {
      const raw = await readFile(this.lockFile, "utf8")
      return { raw, record: parseLockRecord(raw) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
      return null
    }
  }

  private async tC(): Promise<boolean> {
    let handle
    try {
      await mkdir(path.dirname(this.lockFile), { recursive: true }).catch(() => undefined)
      handle = await open(this.lockFile, "wx", 0o600)
      await handle.writeFile(`${JSON.stringify(this.sR(), null, 2)}\n`, "utf8")
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
      throw error
    } finally {
      await handle?.close().catch(() => undefined)
    }
  }

  private async tS(staleRaw: string): Promise<boolean> {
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
      created = await this.tC()
    } finally {
      await unlink(tombstone).catch(() => undefined)
    }
    return created
  }

  private lB(): boolean {
    return (process.env.CLI_TEAM_LOCK_BACKEND ?? "").trim().toLowerCase() === "legacy"
  }

  private dS(): void {
    for (const socket of this.pSx) socket.destroy()
    this.pSx.clear()
  }

  private cP(): void {
    const server = this.pp
    this.pp = null
    if (!server) return
    this.dS()
    try { server.close() } catch { /* ignore */ }
  }

  private bP(pipePath: string): Promise<{ status: "bound" | "busy" | "env-error" | "retry"; server?: net.Server }> {
    return new Promise((resolve) => {
      const server = net.createServer((socket) => {
        this.pSx.add(socket)
        socket.on("close", () => this.pSx.delete(socket))
        socket.on("error", () => undefined)
        socket.end(`${JSON.stringify({ pid: this.pid(), startedAt: this.startedAt })}\n`)
      })
      let settled = false
      const finish = (status: "bound" | "busy" | "env-error" | "retry") => {
        if (settled) return
        settled = true
        resolve({ status, server: status === "bound" ? server : undefined })
      }
      server.once("error", (error: NodeJS.ErrnoException) => {
        const code = error.code ?? ""
        if (code === "EADDRINUSE") finish("busy")
        else if (["EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP", "EINVAL", "ENOSYS"].includes(code)) finish("env-error")
        else finish("retry")
      })
      server.listen(pipePath, () => {
        server.unref()
        finish("bound")
      })
    })
  }

  private pP(pipePath: string): Promise<{ pid?: number; stale: boolean }> {
    return new Promise((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (result: { pid?: number; stale: boolean }) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        resolve(result)
      }
      const socket = net.createConnection(pipePath)
      timer = setTimeout(() => {
        socket.destroy()
        finish({ stale: false })
      }, 250)
      timer.unref()
      let buffer = ""
      socket.setEncoding("utf8")
      socket.on("data", (chunk: string) => {
        buffer += chunk
        if (!buffer.includes("\n") && buffer.length < 512) return
        let pid: number | undefined
        try {
          const parsed: unknown = JSON.parse(buffer.trim().split("\n")[0] ?? "")
          if (isRecord(parsed) && typeof parsed.pid === "number") pid = parsed.pid
        } catch { /* diagnostic payload only */ }
        socket.destroy()
        finish({ pid, stale: false })
      })
      socket.on("error", (error: NodeJS.ErrnoException) => {
        const code = error.code ?? ""
        const stale = process.platform !== "win32" && (code === "ECONNREFUSED" || code === "ENOENT")
        finish({ stale })
      })
      socket.on("close", () => finish({ stale: false }))
    })
  }

  /** Returns null only when the pipe backend is unavailable in this environment. */
  private async aP(): Promise<WriterLockResolution | null> {
    const pipePath = pipePathFor(this.lockFile)
    let staleRecoveries = 0
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const bind = await this.bP(pipePath)
      if (bind.status === "bound" && bind.server) {
        this.pp = bind.server
        // Respect a live legacy writer holding writer.lock.json without a pipe.
        const current = await this.rR()
        if (current?.record) {
          const active = await this.iAO(current.record)
          if (active.readOnly) {
            this.cP()
            this.readOnlyMode = true
            this.readOnlyReason = active.reason
            this.holdsWriterLock = false
            return active
          }
        }
        await writeFile(this.lockFile, `${JSON.stringify(this.sR(), null, 2)}\n`, { mode: 0o600 }).catch(() => undefined)
        this.pO = true
        this.holdsWriterLock = true
        this.readOnlyMode = false
        this.readOnlyReason = undefined
        return { readOnly: false }
      }
      if (bind.status === "env-error") return null
      if (bind.status === "busy") {
        const probe = await this.pP(pipePath)
        if (probe.stale && process.platform !== "win32" && staleRecoveries < 3) {
          staleRecoveries += 1
          await unlink(pipePath).catch(() => undefined)
          continue
        }
        const reason = probe.pid
          ? `检测到另一活跃写入进程（PID=${probe.pid}），当前实例降级为只读模式，不抢写或误杀在跑任务`
          : "检测到另一活跃写入进程（独占管道锁），当前实例降级为只读模式，不抢写或误杀在跑任务"
        this.readOnlyMode = true
        this.readOnlyReason = reason
        this.holdsWriterLock = false
        return { readOnly: true, reason, holderPid: probe.pid }
      }
    }
    return null
  }

  /** Acquire ownership or mark this instance read-only. Must run before recovery. */
  async acquire(): Promise<WriterLockResolution> {
    await mkdir(path.dirname(this.lockFile), { recursive: true }).catch(() => undefined)
    if (!this.lB()) {
      const pipeResult = await this.aP()
      if (pipeResult) return pipeResult
    }
    return this.aL()
  }

  private async aL(): Promise<WriterLockResolution> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const current = await this.rR()
      if (current) {
        const active = await this.iAO(current.record)
        if (active.readOnly) {
          this.readOnlyMode = true
          this.readOnlyReason = active.reason
          this.holdsWriterLock = false
          return active
        }
        if (current.record && validRecord(current.record) && this.iS(current.record.pid, current.record.pidStartTime)) {
          // Our own process already owns it (e.g. re-acquire): refresh timestamp.
          if (await this.tS(current.raw)) {
            this.holdsWriterLock = true
            this.readOnlyMode = false
            this.readOnlyReason = undefined
            return { readOnly: false }
          }
          continue
        }
        if (await this.tS(current.raw)) {
          this.holdsWriterLock = true
          this.readOnlyMode = false
          this.readOnlyReason = undefined
          return { readOnly: false }
        }
        continue
      }
      if (await this.tC()) {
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
    if (this.pO) {
      this.pO = false
      const pipePath = pipePathFor(this.lockFile)
      // POSIX: unlink before close so a rival cannot bind the stale path.
      if (process.platform !== "win32") await unlink(pipePath).catch(() => undefined)
      await new Promise<void>((resolve) => {
        const server = this.pp
        this.pp = null
        if (!server) {
          resolve()
          return
        }
        this.dS()
        server.close(() => resolve())
      })
    }
    if (!this.holdsWriterLock) return
    const current = await this.rR()
    if (!current || !current.record || this.iS(current.record.pid, current.record.pidStartTime)) {
      await unlink(this.lockFile).catch(() => undefined)
    }
    this.holdsWriterLock = false
  }
}
