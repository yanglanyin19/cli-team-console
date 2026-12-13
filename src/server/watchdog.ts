import { spawn, type ChildProcess } from "node:child_process"
import { featureEnabled } from "./features.js"
import { cleanupWslTask } from "./process.js"

export interface ProcessOutcome {
  code: number | null
  signal: NodeJS.Signals | null
  spawnError?: string
  timedOut?: boolean
  cleanupError?: string
}

export interface WatchdogClock {
  now: () => number
  setTimer: (callback: () => void, ms: number) => unknown
  clearTimer: (handle: unknown) => void
}

export interface WatchdogOptions {
  idleTimeoutMs?: number
  platform?: NodeJS.Platform
  clock?: WatchdogClock
  kill?: (pid: number, platform: NodeJS.Platform) => Promise<string | undefined>
  /** WSL inner-process sweep before the host tree kill; injectable for unit tests. */
  wslCleanup?: (child: ChildProcess) => Promise<void>
  /**
   * While this returns true the idle timer never fires: a headless CLI that is
   * blocked waiting for a stdin approval (or a long silent tool call surfaced
   * as a pending approval) has no output by design. The timer keeps re-arming,
   * so the hard kill path stays armed once the block clears.
   */
  isPaused?: () => boolean
}

export interface ProcessWatchdog {
  touch: () => void
  wait: (closed: Promise<ProcessOutcome>) => Promise<ProcessOutcome>
  snapshot: () => Promise<number[]>
  stop: () => void
}

const realClock: WatchdogClock = {
  now: () => Date.now(),
  setTimer: (callback, ms) => setTimeout(callback, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export function watchdogIdleTimeoutMs(): number {
  const raw = Number(process.env.CLI_TEAM_WATCHDOG_IDLE_MS)
  return Number.isFinite(raw) && raw > 0 ? Math.max(50, Math.trunc(raw)) : 120_000
}

export function windowsTaskkillArgs(pid: number): string[] {
  return ["/PID", String(pid), "/T", "/F"]
}

async function defaultKill(pid: number, platform: NodeJS.Platform): Promise<string | undefined> {
  if (!pid) return undefined
  if (platform !== "win32") {
    try {
      process.kill(-pid, "SIGKILL")
      return undefined
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH" ? undefined : String(error)
    }
  }
  return await new Promise((resolve) => {
    const child = spawn("taskkill", windowsTaskkillArgs(pid), {
      shell: false,
      windowsHide: true,
      stdio: "ignore",
    })
    child.once("error", (error) => resolve(String(error)))
    child.once("close", (code) => resolve(code === 0 ? undefined : `taskkill exit ${code ?? "null"}`))
  })
}

/** Windows process-tree cleanup is injectable so unit tests never kill real processes. */
export async function cleanupProcessGroup(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  kill: (pid: number, platform: NodeJS.Platform) => Promise<string | undefined> = defaultKill,
): Promise<string | undefined> {
  return await kill(pid, platform)
}

export function isPidAlive(pid: number): boolean {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Headless-process watchdog. The child pid is used for cleanup: POSIX kills the
 * negative pid (detached process group) while Windows runs `taskkill /PID /T /F`
 * because headless children are spawned with `detached:false` there. Abnormal
 * exit is handled on `exit` (before `close` reaps the parent) so Windows
 * taskkill /T can still enumerate the tree.
 */
export function createProcessWatchdog(child: ChildProcess, options: WatchdogOptions = {}): ProcessWatchdog {
  const clock = options.clock ?? realClock
  const platform = options.platform ?? process.platform
  const idleTimeoutMs = options.idleTimeoutMs ?? watchdogIdleTimeoutMs()
  const groupPid = child.pid ?? 0
  let lastOutputAt = clock.now()
  let timer: unknown
  let stopped = false
  let onIdle: (() => void) | undefined
  let exitCleanup: Promise<string | undefined> | undefined

  // Default production path: wsl.exe hides its distro children from taskkill,
  // so sweep the marked inner processes first; a custom kill owns its policy.
  const cleanup = async (): Promise<string | undefined> => {
    if (!groupPid) return undefined
    if (options.kill) return await options.kill(groupPid, platform)
    if (platform === "win32") await (options.wslCleanup ?? cleanupWslTask)(child)
    return await cleanupProcessGroup(groupPid, platform)
  }
  child.once?.("exit", (code, signal) => {
    if (code !== 0 || signal) exitCleanup = cleanup()
  })

  const clear = (): void => {
    if (timer !== undefined) clock.clearTimer(timer)
    timer = undefined
  }
  const arm = (): void => {
    clear()
    if (!stopped) timer = clock.setTimer(() => onIdle?.(), idleTimeoutMs)
  }

  return {
    touch: () => {
      lastOutputAt = clock.now()
      arm()
    },
    snapshot: async () => groupPid ? [groupPid] : [],
    stop: () => {
      stopped = true
      clear()
    },
    wait: async (closed) => {
      let resolveTimeout!: (outcome: ProcessOutcome) => void
      let didTimeout = false
      const timeout = new Promise<ProcessOutcome>((resolve) => { resolveTimeout = resolve })
      onIdle = () => {
        if (options.isPaused?.()) {
          // Reset the idle baseline while blocked so the full window starts
          // again once the approval resolves; never kill a waiting task.
          lastOutputAt = clock.now()
          arm()
          return
        }
        if (clock.now() - lastOutputAt < idleTimeoutMs) {
          arm()
          return
        }
        didTimeout = true
        clear()
        void (async () => {
          const cleanupError = await cleanup()
          stopped = true
          let fallbackTimer: unknown
          const fallback = new Promise<ProcessOutcome>((done) => {
            fallbackTimer = clock.setTimer(() => done({ code: null, signal: "SIGKILL" }), 2_000)
            void closed.then(() => {
              clock.clearTimer(fallbackTimer)
              done({ code: null, signal: "SIGKILL" })
            })
          })
          const result = await fallback
          resolveTimeout({ ...result, timedOut: true, cleanupError })
        })()
      }
      arm()
      try {
        const outcome = await Promise.race([closed, timeout])
        if (didTimeout) return await timeout
        if (outcome.code !== 0 || outcome.signal) {
          const cleanupError = await (exitCleanup ?? cleanup())
          return { ...outcome, cleanupError }
        }
        return outcome
      } finally {
        stopped = true
        clear()
      }
    },
  }
}

/** Owns the child close/error promise so tasks.ts stays below its line budget. */
export function waitForProcess(child: ChildProcess, watchdog?: ProcessWatchdog): Promise<ProcessOutcome> {
  const closed = new Promise<ProcessOutcome>((resolve) => {
    let settled = false
    child.on("error", (error) => {
      if (settled) return
      settled = true
      resolve({ code: null, signal: null, spawnError: String(error) })
    })
    child.on("close", (code, signal) => {
      if (settled) return
      settled = true
      resolve({ code, signal })
    })
  })
  return watchdog ? watchdog.wait(closed) : closed
}

export function formatProcessFailure(
  providerId: string,
  outcome: ProcessOutcome,
  parserError?: string,
): string {
  const legacy = outcome.spawnError ||
    parserError ||
    (outcome.code !== 0 ? `CLI 退出码 ${outcome.code ?? "null"}${outcome.signal ? `，信号 ${outcome.signal}` : ""}` : "")
  if (!featureEnabled("taskWatchdog")) return legacy
  if (outcome.timedOut) return "CLI 长时无输出，已由看门狗终止进程组；已保留半截输出。"
  if (providerId === "doubao" && outcome.code === 3221225786) {
    return "doubao 进程崩溃（0xC000013A / 3221225786）；可由用户原地重试或换人接盘，插件不会自动重试、换模型或批准。"
  }
  return legacy
}
