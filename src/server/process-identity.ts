/**
 * Identity of this Server process.
 *
 * Every path reported here is resolved through `paths.ts` so a caller can
 * compare two processes without re-deriving anything. The module is read-only:
 * it never touches disk, never mutates state and never reads credentials.
 */
import type { ServerIdentity } from "../shared/types.js"
import { freezeDataDirInfo, pluginRoot, serverPaths } from "./paths.js"

/**
 * Rounded once at module load, so every reader in this process sees the same
 * values even if `process.uptime()` is queried later.
 */
const STARTED_AT = new Date().toISOString()

/**
 * Process start time derived from the uptime, rounded once. A bare PID is not
 * enough: Windows and Linux both recycle PIDs, so a lease or a meeting origin
 * must be able to tell "same process" from "same number, new process".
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
    meetingsDir: serverPaths().meetings,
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
