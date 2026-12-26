import { readFileSync } from "node:fs"
import { stat } from "node:fs/promises"
import { spawn, type ChildProcess } from "node:child_process"
import type { WatchdogConfig, WatchdogLivenessSignals, WatchdogMode, WatchdogSignalSnapshot } from "../shared/types.js"
import { isLinuxProcStatDead } from "./concurrency-guard.js"
import { featureEnabled } from "./features.js"
import { cleanupWslTask } from "./process.js"

export interface ProcessOutcome {
  code: number | null
  signal: NodeJS.Signals | null
  spawnError?: string
  timedOut?: boolean
  cleanupError?: string
  /** 看门狗用户确认终止或自动模式/硬上限终止。 */
  watchdogTerminated?: boolean
  /** 终止原因：user（用户确认）/ auto（旧 auto 模式或硬上限）。 */
  watchdogReason?: "user" | "auto"
}

export interface WatchdogClock {
  now: () => number
  setTimer: (callback: () => void, ms: number) => unknown
  clearTimer: (handle: unknown) => void
}

export interface WatchdogSettings {
  mode: WatchdogMode
  idleTimeoutMs: number
  autoKillAfterMs: number
  acpIdleTimeoutMs: number
  multiSignalMode: "off" | "shadow" | "enforce"
}

export interface WatchdogSignalFiles {
  logFile?: string
  taskFile?: string
}

export interface WatchdogOptions {
  idleTimeoutMs?: number
  /** 默认 notify（只提示、不自动杀）；auto 仅在显式开启时生效。 */
  mode?: WatchdogMode
  /** 自动硬上限（累计无输出达到该值才自动终止）；0/缺省关闭。 */
  autoKillAfterMs?: number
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
  /** 到达阈值只提示不终止时调用（写入任务提示与信号快照）。 */
  onNotice?: (snapshot: WatchdogSignalSnapshot, meta: { idleTimeoutMs: number; autoKillAfterMs: number; mode: WatchdogMode }) => void | Promise<void>
  /** 提示已发出后输出恢复（touch）时调用，用于清除残留提示，避免误杀正常输出的 CLI。 */
  onActivity?: () => void | Promise<void>
  /** 每次看门狗判定都调用（信号快照日志）。 */
  onSignal?: (snapshot: WatchdogSignalSnapshot, meta: { decision: "notify" | "defer" | "kill"; idleTimeoutMs: number; autoKillAfterMs: number; mode: WatchdogMode }) => void | Promise<void>
  /** 信号快照关联的日志/任务文件，用于 mtime 变化信号。 */
  files?: () => WatchdogSignalFiles
  /** 子进程列表采集（默认 Windows 走 CIM / POSIX 走 pgrep，失败回退 [pid]）。 */
  listChildren?: (pid: number) => Promise<number[]>
  /** CPU 采样（毫秒），默认取宿主进程增量；测试可注入。 */
  cpuUsageMs?: () => number
  /** 是否采样多信号影子判活（优先于 multiSignalMode）。 */
  shadowMultiSignal?: boolean
  /** 显式多信号判活模式（off / shadow / enforce，默认 shadow）。 */
  multiSignalMode?: "off" | "shadow" | "enforce"
}

export interface ProcessWatchdog {
  touch: (bytes?: number) => void
  wait: (closed: Promise<ProcessOutcome>) => Promise<ProcessOutcome>
  snapshot: () => Promise<number[]>
  stop: () => void
  /** 用户选择“继续等待”：重置空闲基线并清除提示。 */
  continueWaiting: () => void
  /** 用户选择“延长”：延长阈值并重置空闲基线。 */
  extend: (ms: number) => void
  /** 用户选择“终止”：立即清理进程树并以 timedOut+watchdogTerminated 结束。 */
  terminate: () => Promise<void>
  /** 当前判定是否处于待用户决定状态。 */
  noticePending: () => boolean
}

const realClock: WatchdogClock = {
  now: () => Date.now(),
  setTimer: (callback, ms) => setTimeout(callback, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export const DEFAULT_WATCHDOG_IDLE_MS = 120_000
export const DEFAULT_WATCHDOG_AUTO_KILL_MS = 0
export const DEFAULT_ACP_IDLE_MS = 300_000
/** V28 service-side floors: UI/current thresholds are second-granularity. */
export const MIN_WATCHDOG_IDLE_MS = 1000
export const MIN_ACP_IDLE_MS = 5000
/** V28: defer signal snapshots are sampled to at most one write per 5 seconds. */
export const DEFER_SIGNAL_MIN_INTERVAL_MS = 5000

function positiveIntOr(raw: unknown, fallback: number): number {
  const num = typeof raw === "number" ? raw : Number(raw)
  return Number.isFinite(num) && num > 0 ? Math.max(50, Math.trunc(num)) : fallback
}

function clampTimeout(raw: unknown, fallback: number, min: number): number {
  const num = typeof raw === "number" ? raw : Number(raw)
  if (!Number.isFinite(num) || num <= 0) return fallback
  return Math.min(24 * 60 * 60_000, Math.max(min, Math.trunc(num)))
}

/** Clamp the effective watchdog thresholds (also exported for config tests). */
export function clampWatchdogSettings(input: WatchdogSettings): WatchdogSettings {
  const idleTimeoutMs = clampTimeout(input.idleTimeoutMs, DEFAULT_WATCHDOG_IDLE_MS, MIN_WATCHDOG_IDLE_MS)
  const acpIdleTimeoutMs = clampTimeout(input.acpIdleTimeoutMs, DEFAULT_ACP_IDLE_MS, MIN_ACP_IDLE_MS)
  const rawAuto = Number.isFinite(input.autoKillAfterMs) && input.autoKillAfterMs > 0
    ? Math.trunc(input.autoKillAfterMs)
    : 0
  const autoKillAfterMs = rawAuto > 0 && rawAuto <= idleTimeoutMs ? 0 : rawAuto
  const multiSignalMode = input.multiSignalMode === "off" || input.multiSignalMode === "enforce" ? input.multiSignalMode : "shadow"
  return { mode: input.mode === "auto" ? "auto" : "notify", idleTimeoutMs, autoKillAfterMs, acpIdleTimeoutMs, multiSignalMode }
}

/** 旧版环境变量兼容：CLI_TEAM_WATCHDOG_IDLE_MS（未设置时 120s，最小 1000ms）。 */
export function watchdogIdleTimeoutMs(): number {
  const raw = Number(process.env.CLI_TEAM_WATCHDOG_IDLE_MS)
  return Number.isFinite(raw) && raw > 0 ? Math.max(MIN_WATCHDOG_IDLE_MS, Math.trunc(raw)) : DEFAULT_WATCHDOG_IDLE_MS
}

/**
 * 解析看门狗生效配置：环境变量优先，其次 TeamConfig.watchdog，缺省为
 * notify-only + 120s 提示阈值 + 自动硬上限关闭 + ACP 5 分钟 idle。
 */
export function resolveWatchdogSettings(config?: WatchdogConfig, env: NodeJS.ProcessEnv = process.env): WatchdogSettings {
  const baseMode: WatchdogMode = config?.mode === "auto" ? "auto" : "notify"
  const baseMultiSignalMode = config?.multiSignalMode === "off" || config?.multiSignalMode === "enforce"
    ? config.multiSignalMode
    : "shadow"
  const baseIdle = clampTimeout(config?.idleTimeoutMs, DEFAULT_WATCHDOG_IDLE_MS, MIN_WATCHDOG_IDLE_MS)
  const configAuto = typeof config?.autoKillAfterMs === "number" && config.autoKillAfterMs > 0
    ? Math.trunc(config.autoKillAfterMs)
    : DEFAULT_WATCHDOG_AUTO_KILL_MS
  const baseAcp = clampTimeout(config?.acpIdleTimeoutMs, DEFAULT_ACP_IDLE_MS, MIN_ACP_IDLE_MS)

  const envMode = (env.CLI_TEAM_WATCHDOG_MODE ?? "").trim().toLowerCase()
  const mode: WatchdogMode = envMode === "auto" ? "auto" : envMode === "notify" ? "notify" : baseMode
  const envIdle = Number(env.CLI_TEAM_WATCHDOG_IDLE_MS)
  const idleTimeoutMs = env.CLI_TEAM_WATCHDOG_IDLE_MS !== undefined && Number.isFinite(envIdle) && envIdle > 0
    ? clampTimeout(envIdle, DEFAULT_WATCHDOG_IDLE_MS, MIN_WATCHDOG_IDLE_MS)
    : baseIdle
  const envAuto = Number(env.CLI_TEAM_WATCHDOG_AUTO_KILL_MS)
  const rawAuto = env.CLI_TEAM_WATCHDOG_AUTO_KILL_MS !== undefined && Number.isFinite(envAuto)
    ? (envAuto > 0 ? Math.trunc(envAuto) : 0)
    : configAuto
  const envAcp = Number(env.CLI_TEAM_ACP_IDLE_TIMEOUT_MS)
  const acpIdleTimeoutMs = env.CLI_TEAM_ACP_IDLE_TIMEOUT_MS !== undefined && Number.isFinite(envAcp) && envAcp > 0
    ? clampTimeout(envAcp, DEFAULT_ACP_IDLE_MS, MIN_ACP_IDLE_MS)
    : baseAcp
  const autoKillAfterMs = rawAuto > 0 && rawAuto <= idleTimeoutMs ? 0 : rawAuto
  return { mode, idleTimeoutMs, autoKillAfterMs, acpIdleTimeoutMs, multiSignalMode: baseMultiSignalMode }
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
  } catch {
    return false
  }
  if (process.platform === "linux") {
    // 容器或父进程未及时回收时，僵尸（Z）/死亡（X）态仍会让 kill(pid, 0) 返回成功。
    try {
      if (isLinuxProcStatDead(readFileSync(`/proc/${pid}/stat`, "utf8"))) return false
    } catch {
      return false
    }
  }
  return true
}

/** Best-effort child process tree enumeration for signal snapshots. */
async function defaultListChildren(pid: number): Promise<number[]> {
  // Fast default: the direct child pid is always known. Deep process-tree
  // enumeration via CIM is slow (1-2s on Windows) and is kept injectable via
  // options.listChildren for callers that need it; signal capture stays fast.
  return pid ? [Math.trunc(pid)] : []
}

/**
 * 多信号影子判活：进程存活本身永远不是活跃的充分条件；
 * 只有输出增量 / CPU 增量 / 文件 mtime / 子进程集合变化才算“仍在工作”。
 */
export function evaluateLivenessSignals(input: {
  alive: boolean
  outputChanged: boolean
  cpuMsDelta: number
  logMtimeChanged: boolean
  taskFileMtimeChanged: boolean
  childSetChanged: boolean
  outputBytes: number
  childCount: number
}): WatchdogLivenessSignals {
  const reasons: string[] = []
  if (input.outputChanged) reasons.push("output_delta")
  if (input.cpuMsDelta > 2) reasons.push("cpu_delta")
  if (input.logMtimeChanged) reasons.push("log_mtime")
  if (input.taskFileMtimeChanged) reasons.push("task_mtime")
  if (input.childSetChanged) reasons.push("child_set")
  return {
    alive: input.alive,
    outputBytes: input.outputBytes,
    outputChanged: input.outputChanged,
    cpuMsDelta: input.cpuMsDelta,
    childCount: input.childCount,
    childSetChanged: input.childSetChanged,
    logMtimeChanged: input.logMtimeChanged,
    taskFileMtimeChanged: input.taskFileMtimeChanged,
    shadowActive: reasons.length > 0,
    shadowReasons: reasons,
  }
}

async function mtimeMs(file?: string): Promise<number | undefined> {
  if (!file) return undefined
  try {
    return (await stat(file)).mtimeMs
  } catch {
    return undefined
  }
}

/**
 * Headless-process watchdog.
 *
 * Default mode is notify-only: reaching the idle threshold (120s by default,
 * configurable) records a multi-signal snapshot and notifies the console so
 * the user can choose 继续等待 / 延长 / 终止. It never kills a silent process
 * by itself unless:
 *   - mode === "auto" (explicit legacy opt-in), or
 *   - autoKillAfterMs > 0 and idle has accumulated past that hard cap.
 * POSIX cleans up the negative pid process group; Windows runs
 * `taskkill /PID /T /F` after an optional WSL inner sweep.
 */
export function createProcessWatchdog(child: ChildProcess, options: WatchdogOptions = {}): ProcessWatchdog {
  const clock = options.clock ?? realClock
  const platform = options.platform ?? process.platform
  const idleTimeoutMs = positiveIntOr(options.idleTimeoutMs ?? watchdogIdleTimeoutMs(), DEFAULT_WATCHDOG_IDLE_MS)
  const mode: WatchdogMode = options.mode ?? "notify"
  const multiSignalMode = options.multiSignalMode === "off" || options.multiSignalMode === "enforce"
    ? options.multiSignalMode
    : "shadow"
  const rawAutoKill = options.autoKillAfterMs !== undefined && options.autoKillAfterMs > 0
    ? Math.trunc(options.autoKillAfterMs)
    : 0
  const autoKillAfterMs = rawAutoKill > 0 && rawAutoKill <= idleTimeoutMs ? 0 : rawAutoKill
  const groupPid = child.pid ?? 0
  let lastOutputAt = clock.now()
  let extraIdleMs = 0
  let timer: unknown
  let stopped = false
  let noticeActive = false
  let manualTerminate = false
  let userKillRequested = false
  let userOutcome: ProcessOutcome | null = null
  let onIdle: (() => void) | undefined
  let resolveTimeoutFn: ((outcome: ProcessOutcome) => void) | null = null
  let exitCleanup: Promise<string | undefined> | undefined
  let outputBytes = 0
  let lastSignalOutputBytes = 0
  let lastCpuSample = options.cpuUsageMs ? options.cpuUsageMs() : processCpuMs()
  let lastChildSet: number[] = groupPid ? [groupPid] : []
  let lastLogMtime: number | undefined
  let lastTaskMtime: number | undefined
  let terminating = false
  let lastCheckAt = 0
  let lastDeferSignalAt = Number.NEGATIVE_INFINITY
  let waiterClosed: Promise<ProcessOutcome> | undefined

  const emitSignal = async (
    snapshot: WatchdogSignalSnapshot,
    meta: { decision: "notify" | "defer" | "kill"; idleTimeoutMs: number; autoKillAfterMs: number; mode: WatchdogMode },
  ): Promise<void> => {
    if (meta.decision === "defer") {
      const now = clock.now()
      if (now - lastDeferSignalAt < DEFER_SIGNAL_MIN_INTERVAL_MS) return
      lastDeferSignalAt = now
    }
    await options.onSignal?.(snapshot, meta)
  }

  const shadowEnabled = options.shadowMultiSignal ?? multiSignalMode !== "off"

  function processCpuMs(): number {
    const usage = process.cpuUsage()
    return (usage.user + usage.system) / 1000
  }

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
  const effectiveIdleMs = (): number => idleTimeoutMs + extraIdleMs
  const arm = (): void => {
    clear()
    if (stopped) return
    // 只要发生过一次判定，就以“最近一次判定”为锚点重新计时，避免旧
    // lastOutputAt 让 remaining 恒为 1ms（notify 与 enforce-defer 都一样）。
    const anchor = Math.max(lastOutputAt, lastCheckAt)
    const remaining = Math.max(1, anchor + effectiveIdleMs() - clock.now())
    timer = clock.setTimer(() => {
      timer = undefined
      if (!stopped) onIdle?.()
    }, remaining)
  }

  const collectChildren = async (): Promise<number[]> => {
    try {
      const list = options.listChildren ? await options.listChildren(groupPid) : await defaultListChildren(groupPid)
      const normalized = [...new Set((list.length ? list : [groupPid]).map((n) => Math.trunc(n)).filter((n) => n > 0))].slice(0, 64)
      return normalized.length ? normalized : groupPid ? [groupPid] : []
    } catch {
      return groupPid ? [groupPid] : []
    }
  }

  const captureSignal = async (now: number): Promise<WatchdogSignalSnapshot> => {
    const files = options.files?.() ?? {}
    const [childPids, logMtime, taskMtime] = await Promise.all([
      collectChildren(),
      mtimeMs(files.logFile),
      mtimeMs(files.taskFile),
    ])
    const cpuNow = options.cpuUsageMs ? options.cpuUsageMs() : processCpuMs()
    // 仅当调用方提供了子进程级/注入采样器时才用于 cpu_delta 判活；默认 processCpuMs()
    // 属于宿主 Node 进程代理，记录为观测值 cpuMs 而不应触发 shadowActive 误报。
    const cpuDelta = options.cpuUsageMs ? Math.max(0, cpuNow - lastCpuSample) : 0
    const childSetChanged = childPids.join(",") !== lastChildSet.join(",")
    const logMtimeChanged = logMtime !== undefined && lastLogMtime !== undefined && logMtime !== lastLogMtime
    const taskMtimeChanged = taskMtime !== undefined && lastTaskMtime !== undefined && taskMtime !== lastTaskMtime
    const outputChanged = outputBytes > lastSignalOutputBytes
    const alive = groupPid ? isPidAlive(groupPid) : false
    const signals: WatchdogLivenessSignals = shadowEnabled
      ? evaluateLivenessSignals({
          alive,
          outputChanged,
          cpuMsDelta: Number(cpuDelta.toFixed(2)),
          logMtimeChanged,
          taskFileMtimeChanged: taskMtimeChanged,
          childSetChanged,
          outputBytes,
          childCount: childPids.length,
        })
      : {
          alive,
          outputBytes,
          outputChanged: false,
          cpuMsDelta: 0,
          childCount: childPids.length,
          childSetChanged: false,
          logMtimeChanged: false,
          taskFileMtimeChanged: false,
          shadowActive: false,
          shadowReasons: [],
        }
    const snapshot: WatchdogSignalSnapshot = {
      capturedAt: new Date(now).toISOString(),
      lastOutputAt: new Date(lastOutputAt).toISOString(),
      idleMs: Math.max(0, now - lastOutputAt),
      childPid: groupPid,
      childPids,
      alive,
      cpuMs: Number(cpuNow.toFixed(2)),
      outputBytes,
      ...(files.logFile ? { logFile: files.logFile } : {}),
      ...(logMtime !== undefined ? { logMtimeMs: Math.round(logMtime) } : {}),
      ...(files.taskFile ? { taskFile: files.taskFile } : {}),
      ...(taskMtime !== undefined ? { taskFileMtimeMs: Math.round(taskMtime) } : {}),
      signals,
    }
    // 更新基线，供下一次判定对比增量。
    lastSignalOutputBytes = outputBytes
    lastCpuSample = cpuNow
    lastLogMtime = logMtime ?? lastLogMtime
    lastTaskMtime = taskMtime ?? lastTaskMtime
    lastChildSet = childPids
    return snapshot
  }

  const killNow = async (reason: "user" | "auto"): Promise<ProcessOutcome> => {
    if (terminating) {
      return { code: null, signal: "SIGKILL", timedOut: true, watchdogTerminated: true, watchdogReason: reason }
    }
    terminating = true
    stopped = true
    clear()
    const cleanupError = await cleanup()
    let fallbackTimer: unknown
    const fallback = new Promise<ProcessOutcome>((done) => {
      let settled = false
      const finish = (outcome: ProcessOutcome): void => {
        if (settled) return
        settled = true
        clock.clearTimer(fallbackTimer)
        done(outcome)
      }
      fallbackTimer = clock.setTimer(() => finish({ code: null, signal: "SIGKILL" }), 2_000)
      void waiterClosed?.then(() => finish({ code: null, signal: "SIGKILL" }))
    })
    const result = await fallback
    return { ...result, timedOut: true, cleanupError, watchdogTerminated: !cleanupError, watchdogReason: reason }
  }

  return {
    touch: (bytes = 0) => {
      outputBytes += Math.max(0, bytes)
      // 活动输出更新时推进信号基线，避免启动期历史输出在随后静默窗口内被误报为新增量。
      lastSignalOutputBytes = outputBytes
      lastOutputAt = clock.now()
      const wasNotifying = noticeActive
      noticeActive = false
      extraIdleMs = 0
      // 输出恢复说明进程仍在工作：清掉残留提示，避免用户对着旧提示点“终止”误杀。
      if (wasNotifying) void options.onActivity?.()
      arm()
    },
    snapshot: async () => (groupPid ? [groupPid] : []),
    stop: () => {
      stopped = true
      clear()
    },
    noticePending: () => noticeActive,
    continueWaiting: () => {
      noticeActive = false
      lastOutputAt = clock.now()
      arm()
    },
    extend: (ms: number) => {
      const add = Number.isFinite(ms) && ms > 0 ? Math.min(24 * 60 * 60_000, Math.trunc(ms)) : 0
      extraIdleMs = Math.min(24 * 60 * 60_000, extraIdleMs + add)
      lastOutputAt = clock.now()
      noticeActive = false
      arm()
    },
    terminate: async () => {
      manualTerminate = true
      userKillRequested = true
      noticeActive = false
      const outcome = await killNow("user")
      userOutcome = outcome
      resolveTimeoutFn?.(outcome)
      resolveTimeoutFn = null
    },
    wait: async (closed) => {
      waiterClosed = closed
      let resolveTimeout!: (outcome: ProcessOutcome) => void
      let didTimeout = false
      let closedOutcome: ProcessOutcome | null = null
      void closed.then((outcome) => { closedOutcome = outcome })
      const timeout = new Promise<ProcessOutcome>((resolve) => {
        resolveTimeout = resolve
        resolveTimeoutFn = resolve
      })
      onIdle = () => {
        if (stopped) return
        if (options.isPaused?.()) {
          lastOutputAt = clock.now()
          arm()
          return
        }
        const now = clock.now()
        if (now - lastOutputAt < effectiveIdleMs()) {
          arm()
          return
        }
        lastCheckAt = now
        void (async () => {
          const idleMs = now - lastOutputAt
          const snapshot = await captureSignal(now)
          if (stopped || closedOutcome) return
          const metaBase = { idleTimeoutMs: effectiveIdleMs(), autoKillAfterMs, mode }
          const hardCapReached = autoKillAfterMs > 0 && idleMs >= autoKillAfterMs
          const autoKill = mode === "auto" || hardCapReached
          if (autoKill) {
            const enforce = multiSignalMode === "enforce"
            if (enforce && snapshot.signals.shadowActive) {
              await emitSignal(snapshot, { ...metaBase, decision: "defer" })
              // 多信号影子判活为真：进程仍在工作，推迟到下一个完整空闲窗口再判。
              // 计时锚点用 lastCheckAt（arm 已改为取两者较大值），否则 remaining 恒为
              // 1ms 形成重布防忙循环；idle 仍从 lastOutputAt 累计，硬上限不会丢失。
              arm()
              return
            }
            await emitSignal(snapshot, { ...metaBase, decision: "kill" })
            didTimeout = true
            clear()
            noticeActive = false
            const outcome = await killNow("auto")
            resolveTimeout(outcome)
            return
          }
          if (!noticeActive) {
            noticeActive = true
            await emitSignal(snapshot, { ...metaBase, decision: "notify" })
            await options.onNotice?.(snapshot, metaBase)
          } else {
            await emitSignal(snapshot, { ...metaBase, decision: "defer" })
          }
          if (!stopped) arm()
        })()
      }
      arm()
      if (manualTerminate) {
        stopped = true
        return userOutcome ?? (await timeout)
      }
      try {
        const outcome = await Promise.race([closed, timeout])
        if (didTimeout || userKillRequested) return await timeout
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
  if (outcome.timedOut) {
    if (outcome.cleanupError) {
      return `看门狗：尝试终止进程组失败（可能存在残留进程，请手工检查：${outcome.cleanupError}）；已保留日志与现场。`
    }
    if (outcome.watchdogReason === "user") {
      return "看门狗：用户确认终止进程组；已保留完整日志与现场。插件不承诺 checkpoint/resume：仅当 CLI 自身支持原生 resume 时续接，否则请换 CLI 或重开任务。"
    }
    return "CLI 长时无输出，已由看门狗自动终止进程组（自动模式或硬上限）；已保留半截输出与现场。"
  }
  if (providerId === "doubao" && outcome.code === 3221225786) {
    return "doubao 进程崩溃（0xC000013A / 3221225786）；可由用户原地重试或换人接盘，插件不会自动重试、换模型或批准。"
  }
  return legacy
}
