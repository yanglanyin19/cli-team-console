/**
 * Identity of this Server process.
 *
 * Every path reported here is resolved through `paths.ts` so a caller can
 * compare two processes without re-deriving anything. The module is read-only:
 * it never touches disk, never mutates state and never reads credentials.
 */
import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import type { ServerIdentity } from "../shared/types.js"
import { freezeDataDirInfo, pluginRoot } from "./paths.js"

/**
 * Rounded once at module load, so every reader in this process sees the same
 * values even if `process.uptime()` is queried later.
 */
const STARTED_AT = new Date().toISOString()

/**
 * Process start time derived from the uptime, rounded once. A bare PID is not
 * enough: Windows and Linux both recycle PIDs, so callers comparing server
 * identities must be able to tell "same process" from "same number, new process".
 */
const PID_START_TIME = new Date(Date.now() - process.uptime() * 1000).toISOString()

/** Most recent request-level sessionId seen by this process, when any. */
let lastSessionId: string | undefined

/** Called by the MCP bootstrap whenever a request carries a sessionId. */
export function recordSessionId(sessionId: string | undefined): void {
  if (typeof sessionId === "string" && sessionId.trim()) lastSessionId = sessionId
}

export function serverIdentity(): ServerIdentity {
  // Frozen once per process: a `~/.qoder-cn` appearing at runtime can never make
  // this process report a directory other than the one it actually writes to.
  const info = freezeDataDirInfo()
  const identity: ServerIdentity = {
    pid: process.pid,
    pidStartTime: PID_START_TIME,
    startedAt: STARTED_AT,
    pluginRoot: pluginRoot(),
    dataDir: info.dir,
    dataDirSource: info.source,
  }
  if (lastSessionId) identity.sessionId = lastSessionId
  return identity
}

/** True when `origin`/`identity` describes this very process (PID + start time). */
export function isThisProcess(pid: unknown, pidStartTime: unknown): boolean {
  return pid === process.pid && pidStartTime === PID_START_TIME
}

/** ISO start time of this process; exported for the lease writer. */
export function processStartTime(): string {
  return PID_START_TIME
}

/** Two ISO start timestamps describe the same process when within tolerance. */
export function sameProcessStartTime(a: unknown, b: unknown, toleranceMs = 2000): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false
  const left = Date.parse(a)
  const right = Date.parse(b)
  if (!Number.isFinite(left) || !Number.isFinite(right)) return a === b
  return Math.abs(left - right) <= toleranceMs
}

function runExecutable(file: string, args: string[], timeoutMs = 3000): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { timeout: timeoutMs, windowsHide: true, encoding: "utf8" }, (error, stdout) => {
        if (error) {
          resolve(null)
          return
        }
        const text = String(stdout ?? "").trim()
        resolve(text || null)
      })
    } catch {
      resolve(null)
    }
  })
}

/**
 * Resolve the actual start time of another live PID so a recycled PID can be
 * told apart from the process that wrote a lock. Returns null when the OS
 * lookup is unavailable (callers must treat that conservatively).
 */
export async function resolveProcessStartTime(pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null
  if (pid === process.pid) return PID_START_TIME
  if (process.platform === "win32") {
    const raw = await runExecutable("powershell", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`,
    ])
    if (!raw) return null
    const ms = Date.parse(raw)
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null
  }
  if (process.platform === "linux") {
    try {
      const [stat, procStat] = await Promise.all([
        readFile(`/proc/${pid}/stat`, "utf8"),
        readFile("/proc/stat", "utf8"),
      ])
      const closeParen = stat.lastIndexOf(")")
      if (closeParen < 0) return null
      const fields = stat.slice(closeParen + 2).trim().split(/\s+/)
      const startTicks = Number(fields[19])
      const btimeMatch = /^btime\s+(\d+)/m.exec(procStat)
      const btime = btimeMatch ? Number(btimeMatch[1]) : NaN
      if (!Number.isFinite(startTicks) || !Number.isFinite(btime)) return null
      // Linux USER_HZ is 100 on essentially all supported kernels.
      return new Date(btime * 1000 + (startTicks / 100) * 1000).toISOString()
    } catch {
      return null
    }
  }
  return null
}
