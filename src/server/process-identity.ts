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

const DARWIN_MONTHS: Record<string, number> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
}

const DARWIN_LSTART_RE = /^(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/

/**
 * Pure parser for macOS `ps -o lstart= -p <pid>` output (run with LC_ALL=C).
 * Format example: `Mon Dec 21 20:53:16 2026` or `Mon Dec  1 08:05:09 2026`.
 * Interpreted in local time (matching `ps` output) and returned as ISO UTC.
 */
export function parseDarwinPsLstart(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null
  const match = DARWIN_LSTART_RE.exec(raw.trim())
  if (!match) return null
  const month = DARWIN_MONTHS[match[1]]
  if (month === undefined) return null
  const day = Number(match[2])
  const hour = Number(match[3])
  const minute = Number(match[4])
  const second = Number(match[5])
  const year = Number(match[6])
  if (year < 1970 || year > 9999) return null
  if (day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null
  const date = new Date(year, month, day, hour, minute, second)
  // Reject calendar rollovers such as Feb 31.
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute ||
    date.getSeconds() !== second
  ) {
    return null
  }
  return date.toISOString()
}

function runExecutable(
  file: string,
  args: string[],
  timeoutMs = 3000,
  env?: NodeJS.ProcessEnv,
): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(
        file,
        args,
        { timeout: timeoutMs, windowsHide: true, encoding: "utf8", ...(env ? { env } : {}) },
        (error, stdout) => {
          if (error) {
            resolve(null)
            return
          }
          const text = String(stdout ?? "").trim()
          resolve(text || null)
        },
      )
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
  if (process.platform === "darwin") {
    const raw = await runExecutable(
      "ps",
      ["-o", "lstart=", "-p", String(pid)],
      3000,
      { ...process.env, LC_ALL: "C" },
    )
    return parseDarwinPsLstart(raw)
  }
  return null
}

export interface ParentWatchdogOptions {
  ppid: number
  intervalMs?: number
  onParentExited: () => void | Promise<void>
  isPidAlive?: (pid: number) => boolean | Promise<boolean>
  resolveStartTime?: (pid: number) => Promise<string | null>
}

/**
 * Locked Decision D1 parent liveness watchdog:
 * - `kill(pid, 0)` liveness every `intervalMs` (default 2000ms); fires only after
 *   2 consecutive ESRCH. EPERM and transient/null errors fail open (never exit).
 * - One-shot async startup `startTime` sanity check (fires onParentExited on PID
 *   reuse) plus one-shot recheck ONLY on ESRCH->alive or clock jump; steady-state
 *   ticks themselves stay kill(0)-only with ZERO PowerShell probes.
 */
export function startParentWatchdog(options: ParentWatchdogOptions): { stop: () => void } {
  const ppid = options.ppid
  const intervalMs = Math.max(10, Math.trunc(options.intervalMs ?? 2000))
  let stopped = false
  let ticking = false
  let esrchStreak = 0
  let fired = false
  let prevState: "alive" | "esrch" | "error" | undefined
  let initialParentStartIso: string | null = null
  let lastWallAt = Date.now()
  let lastMonoAt = performance.now()

  const stop = (): void => {
    if (stopped) return
    stopped = true
    clearInterval(timer)
  }

  const triggerParentExit = async (): Promise<void> => {
    if (fired) return
    fired = true
    stop()
    try {
      await options.onParentExited()
    } catch {
      // Callback failure must never leave timer running.
    }
  }

  const isAliveCheck = async (pid: number): Promise<"alive" | "esrch" | "error"> => {
    try {
      if (options.isPidAlive) {
        const ok = await options.isPidAlive(pid)
        return ok === false ? "esrch" : "alive"
      }
      process.kill(pid, 0)
      return "alive"
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code === "ESRCH") return "esrch"
      // EPERM and any transient/unknown error are fail-open.
      return code === "EPERM" ? "alive" : "error"
    }
  }

  const resolveStart = options.resolveStartTime ?? resolveProcessStartTime
  const recheckStartTime = async (): Promise<void> => {
    try {
      const startIso = await resolveStart(ppid)
      if (stopped || fired || typeof startIso !== "string" || !initialParentStartIso) return
      if (!sameProcessStartTime(startIso, initialParentStartIso)) {
        process.stderr.write(
          `cli-team-console: parent watchdog exiting: ppid ${ppid} start token changed (possible PID reuse after resume/ESRCH transition).\n`,
        )
        await triggerParentExit()
      }
    } catch {
      // Transient lookup failure must never kill on speculation.
    } finally {
      lastWallAt = Date.now()
      lastMonoAt = performance.now()
    }
  }

  // One-shot startup sanity check of parent start token; steady state stays kill(0)-only
  // and only re-resolves startTime on ESRCH->alive transition or wall/monotonic clock jump.
  void Promise.resolve()
    .then(() => (Number.isInteger(ppid) && ppid > 0 ? resolveStart(ppid) : null))
    .then(async (startIso) => {
      if (stopped || fired || typeof startIso !== "string") return
      initialParentStartIso = startIso
      const parentStartMs = Date.parse(startIso)
      if (!Number.isFinite(parentStartMs)) return
      const childStartMs = Date.parse(PID_START_TIME)
      if (Number.isFinite(childStartMs) && parentStartMs > childStartMs + 5000) {
        process.stderr.write(
          `cli-team-console: parent watchdog exiting: ppid ${ppid} start time ${startIso} is after child start time (${new Date(childStartMs).toISOString()}); possible PID reuse.\n`,
        )
        await triggerParentExit()
      }
    })
    .catch(() => undefined)

  const tick = async (): Promise<void> => {
    if (stopped || ticking || fired) return
    if (!Number.isInteger(ppid) || ppid <= 0) return
    ticking = true
    const wallNow = Date.now()
    const monoNow = performance.now()
    const wallDelta = wallNow - lastWallAt
    const monoDelta = monoNow - lastMonoAt
    lastWallAt = wallNow
    lastMonoAt = monoNow
    const clockJump = Math.abs(wallDelta - monoDelta) > 30_000 || wallDelta > Math.max(intervalMs * 5, 30_000)
    try {
      const state = await isAliveCheck(ppid)
      const previous = prevState
      prevState = state
      if (stopped || fired) return
      if (state === "esrch") {
        esrchStreak += 1
        if (esrchStreak >= 2) {
          await triggerParentExit()
          return
        }
      } else {
        // Alive, EPERM, or transient error breaks consecutive-ESRCH streak.
        esrchStreak = 0
      }
      if ((previous === "esrch" && state === "alive") || clockJump) {
        await recheckStartTime()
      }
    } finally {
      ticking = false
    }
  }

  const timer = setInterval(() => {
    void tick()
  }, intervalMs)
  timer.unref?.()
  return { stop }
}
