/**
 * Phase 2 B4: pooled `opencode serve` daemon manager.
 *
 * Keeps at most one warm `opencode serve` process per workspace (keyed by the
 * normalized absolute cwd) so repeated dispatches into the same workspace can
 * reuse a single long-lived server instead of paying a cold headless bootstrap
 * every time. The daemon always binds `127.0.0.1` on an OS-assigned free port —
 * never `0.0.0.0` — and never exposes or logs credentials.
 *
 * Failure policy: `acquire()` never throws a fatal error. When a spawn or the
 * post-spawn health probe fails it resolves to a result carrying a
 * `fallbackReason`, which lets the caller deterministically fall back to
 * `--standalone` / a normal headless run instead of crashing.
 *
 * This is a self-contained module; wiring it into the dispatch path is done by
 * later phases. It has no side effects beyond the (opt-in) idle reaper and the
 * process-exit safety hook.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import http from "node:http"
import net from "node:net"
import { pathKey } from "./util.js"

export interface OpenCodeDaemonSpawnContext {
  /** Normalized working directory the daemon serves. */
  cwd: string
  /** Free loopback port the daemon must listen on. */
  port: number
}

/**
 * Builds the daemon child process. Injectable so unit tests can substitute a
 * local mock HTTP server without spawning a real `opencode` binary.
 */
export type OpenCodeDaemonSpawnFn = (
  executable: string,
  args: string[],
  context: OpenCodeDaemonSpawnContext,
) => ChildProcess

export interface OpenCodeDaemonPoolOptions {
  /** Executable to launch (`opencode` by default). */
  executable?: string
  /** Idle slots are reaped after this long without a lease. Default 5 min. */
  idleTimeoutMs?: number
  /** Max time to wait for the post-spawn health probe. Default 8s. */
  startupTimeoutMs?: number
  /** Max live daemon slots; LRU-evicts idle slots before exceeding it. Default 2. */
  maxDaemons?: number
  /** Injectable spawn (defaults to node:child_process.spawn). */
  spawnFn?: OpenCodeDaemonSpawnFn
}

export interface OpenCodeDaemonLease {
  /** Base URL (`http://127.0.0.1:<port>`); empty when unavailable. */
  url: string
  /** True when an already-warm daemon was reused without a fresh spawn. */
  reused: boolean
  /** Set when no daemon is available; caller should fall back deterministically. */
  fallbackReason?: string
}

interface DaemonSlot {
  key: string
  cwd: string
  port: number
  url: string
  child: ChildProcess
  exited: boolean
  inUse: number
  lastUsedAt: number
  idleTimer: NodeJS.Timeout | null
}

type EnsureResult = { slot: DaemonSlot; reused: boolean } | { fallbackReason: string }

const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000
const DEFAULT_STARTUP_TIMEOUT_MS = 8_000
const DEFAULT_MAX_DAEMONS = 2
const HEALTH_POLL_INTERVAL_MS = 100
const KILL_GRACE_MS = 4_000

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  const raw = typeof value === "number" && Number.isFinite(value) ? value : fallback
  return Math.max(min, Math.min(raw, max))
}

/**
 * Ref'd delay that wakes early when `child` exits or errors. Keeping the timer
 * ref'd prevents event-loop drain during mock child exit(1) + ECONNREFUSED.
 */
function delay(ms: number, child?: ChildProcess): Promise<void> {
  if (child && (child.exitCode !== null || child.signalCode !== null)) {
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (child) {
        child.removeListener("exit", finish)
        child.removeListener("error", finish)
      }
      resolve()
    }
    const timer = setTimeout(finish, ms)
    if (child) {
      child.once("exit", finish)
      child.once("error", finish)
    }
  })
}

/** Ask the OS for a currently-free loopback port (never 0.0.0.0). */
function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      server.close(() => {
        if (port > 0) resolve(port)
        else reject(new Error("no free loopback port"))
      })
    })
  })
}

/**
 * One lightweight HTTP probe. Any HTTP response (even 404) proves the server is
 * listening and speaking HTTP; a transport error / timeout counts as down.
 */
function probeHealth(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value: boolean): void => {
      if (settled) return
      settled = true
      resolve(value)
    }
    let req: http.ClientRequest
    try {
      req = http.get(
        { host: "127.0.0.1", port, path: "/", timeout: Math.max(50, timeoutMs) },
        (res) => {
          res.resume()
          finish(true)
        },
      )
    } catch {
      finish(false)
      return
    }
    req.once("timeout", () => {
      req.destroy()
      finish(false)
    })
    req.once("error", () => finish(false))
  })
}

const defaultSpawn: OpenCodeDaemonSpawnFn = (executable, args, context) =>
  spawn(executable, args, {
    cwd: context.cwd,
    windowsHide: true,
    detached: process.platform !== "win32",
    stdio: ["ignore", "ignore", "ignore"],
    env: process.env,
  })

/** Kill a child and its descendants (async). */
function killChildTree(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve()
  }
  const pid = child.pid
  if (!pid) {
    try {
      child.kill("SIGKILL")
    } catch {
      // already gone
    }
    return Promise.resolve()
  }
  if (process.platform === "win32") {
    return new Promise<void>((resolve) => {
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        resolve()
      }
      let killer: ChildProcess
      try {
        killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" })
      } catch {
        try {
          child.kill("SIGKILL")
        } catch {
          // ignore
        }
        finish()
        return
      }
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL")
        } catch {
          // ignore
        }
        finish()
      }, KILL_GRACE_MS)
      timer.unref?.()
      killer.once("error", () => {
        try {
          child.kill("SIGKILL")
        } catch {
          // ignore
        }
        finish()
      })
      killer.once("close", () => finish())
    })
  }
  try {
    process.kill(-pid, "SIGKILL")
  } catch {
    try {
      child.kill("SIGKILL")
    } catch {
      // ignore
    }
  }
  return Promise.resolve()
}

/** Best-effort synchronous process-tree kill for the process-exit safety net. */
function killChildTreeSync(child: ChildProcess): void {
  const pid = child.pid
  if (!pid) {
    try {
      child.kill("SIGKILL")
    } catch {
      // ignore
    }
    return
  }
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 2000,
      })
    } catch {
      try {
        child.kill("SIGKILL")
      } catch {
        // ignore
      }
    }
    return
  }
  try {
    process.kill(-pid, "SIGKILL")
  } catch {
    try {
      child.kill("SIGKILL")
    } catch {
      // ignore
    }
  }
}

export class OpenCodeDaemonPool {
  private readonly executable: string
  private readonly idleTimeoutMs: number
  private readonly startupTimeoutMs: number
  private readonly maxDaemons: number
  private readonly spawnFn: OpenCodeDaemonSpawnFn
  private readonly slots = new Map<string, DaemonSlot>()
  private readonly startingSlots = new Map<string, Promise<EnsureResult>>()
  private closed = false
  private readonly exitHook: () => void

  constructor(options: OpenCodeDaemonPoolOptions = {}) {
    this.executable = options.executable?.trim() || "opencode"
    this.idleTimeoutMs = clamp(options.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS, 50, 60 * 60_000)
    this.startupTimeoutMs = clamp(options.startupTimeoutMs, DEFAULT_STARTUP_TIMEOUT_MS, 100, 60_000)
    this.maxDaemons = Math.max(1, Math.floor(options.maxDaemons ?? DEFAULT_MAX_DAEMONS))
    this.spawnFn = options.spawnFn ?? defaultSpawn
    this.exitHook = () => {
      this.closed = true
      this.killAllSync()
    }
    process.once("exit", this.exitHook)
  }

  /**
   * Acquire a daemon for `cwd`. Reuses a warm slot when possible, otherwise
   * spawns and health-probes a fresh `opencode serve`. Returns `null` only when
   * the pool is already closed; spawn/health failures return a lease carrying a
   * `fallbackReason`.
   */
  async acquire(cwd: string): Promise<OpenCodeDaemonLease | null> {
    if (this.closed) return null
    const key = pathKey(cwd)
    const result = await this.ensureSlot(key, cwd)
    if ("fallbackReason" in result) {
      return { url: "", reused: false, fallbackReason: result.fallbackReason }
    }
    const slot = result.slot
    if (this.closed || slot.exited || this.slots.get(key) !== slot) {
      return { url: "", reused: false, fallbackReason: "daemon pool closed" }
    }
    this.touch(slot)
    slot.inUse += 1
    return { url: slot.url, reused: result.reused }
  }

  /** Drop one lease; the idle reaper reaps the slot once no leases remain. */
  release(cwd: string): void {
    const slot = this.slots.get(pathKey(cwd))
    if (!slot) return
    if (slot.inUse > 0) slot.inUse -= 1
    if (slot.inUse > 0) return
    slot.lastUsedAt = Date.now()
    this.scheduleIdle(slot)
  }

  /** Force-remove a slot for `cwd` (e.g. a corrupted daemon). */
  async dispose(cwd: string): Promise<void> {
    const slot = this.slots.get(pathKey(cwd))
    if (!slot) return
    await this.disposeSlot(slot)
  }

  /** Mark closed, stop the reaper and kill every daemon process tree. */
  async shutdown(): Promise<void> {
    this.closed = true
    process.removeListener("exit", this.exitHook)
    const slots = [...this.slots.values()]
    this.slots.clear()
    await Promise.all(
      slots.map((slot) => {
        if (slot.idleTimer) {
          clearTimeout(slot.idleTimer)
          slot.idleTimer = null
        }
        return killChildTree(slot.child)
      }),
    )
  }

  /** Test/debug snapshot of the current pool. */
  stats(): { size: number; keys: string[] } {
    return { size: this.slots.size, keys: [...this.slots.keys()] }
  }

  // ---- internals ---------------------------------------------------------

  private async ensureSlot(key: string, cwd: string): Promise<EnsureResult> {
    const existing = this.slots.get(key)
    if (existing && !existing.exited) {
      const healthy = await probeHealth(existing.port, Math.min(1000, this.startupTimeoutMs))
      if (healthy && !this.closed && !existing.exited && this.slots.get(key) === existing) {
        return { slot: existing, reused: true }
      }
      // Never kill a busy daemon on a transient health-probe timeout; fall back
      // to headless instead and leave the in-flight lease untouched.
      if (existing.inUse > 0) {
        return {
          fallbackReason: "opencode daemon 忙碌中且探针无响应，避免误杀在跑任务，回退普通 headless",
        }
      }
      // Stale or dead idle warm slot: drop it before spawning a replacement.
      await this.disposeSlot(existing)
    }
    const pending = this.startingSlots.get(key)
    if (pending) return await pending
    const startPromise = this.spawnSlot(key, cwd).finally(() => {
      if (this.startingSlots.get(key) === startPromise) this.startingSlots.delete(key)
    })
    this.startingSlots.set(key, startPromise)
    return await startPromise
  }

  private async spawnSlot(key: string, cwd: string): Promise<EnsureResult> {
    if (this.closed) return { fallbackReason: "daemon pool closed" }
    if (this.slots.size >= this.maxDaemons) {
      if (!this.evictIdleLru()) {
        return { fallbackReason: `daemon pool at capacity (maxDaemons=${this.maxDaemons})` }
      }
    }
    let port: number
    try {
      port = await pickFreePort()
    } catch {
      return { fallbackReason: "无法分配本地空闲端口" }
    }
    const args = ["serve", "--hostname", "127.0.0.1", "--port", String(port)]
    let child: ChildProcess
    try {
      child = this.spawnFn(this.executable, args, { cwd, port })
    } catch {
      return { fallbackReason: "无法启动 opencode serve 子进程" }
    }
    const slot: DaemonSlot = {
      key,
      cwd,
      port,
      url: `http://127.0.0.1:${port}`,
      child,
      exited: child.exitCode !== null || child.signalCode !== null,
      inUse: 0,
      lastUsedAt: Date.now(),
      idleTimer: null,
    }
    const onExit = (): void => {
      slot.exited = true
      if (slot.idleTimer) {
        clearTimeout(slot.idleTimer)
        slot.idleTimer = null
      }
      if (this.slots.get(key) === slot) this.slots.delete(key)
    }
    child.once("exit", onExit)
    child.once("error", onExit)
    // Drain any piped output so the child is never back-pressured; never log it
    // (daemon output could contain session data, and we must never echo creds).
    child.stdout?.resume?.()
    child.stderr?.resume?.()

    const healthy = await this.waitHealthy(slot)
    if (!healthy) {
      if (!slot.exited && child.exitCode === null && child.signalCode === null) {
        await killChildTree(child)
      }
      return {
        fallbackReason: slot.exited ? "opencode daemon 启动后立即退出" : "opencode daemon 健康探针超时",
      }
    }
    if (this.closed) {
      await killChildTree(child)
      return { fallbackReason: "daemon pool closed" }
    }
    this.slots.set(key, slot)
    return { slot, reused: false }
  }

  private async waitHealthy(slot: DaemonSlot): Promise<boolean> {
    const deadline = Date.now() + this.startupTimeoutMs
    while (Date.now() < deadline) {
      if (slot.exited || slot.child.exitCode !== null || slot.child.signalCode !== null || this.closed) return false
      const remaining = deadline - Date.now()
      if (await probeHealth(slot.port, Math.min(500, Math.max(50, remaining)))) return true
      if (slot.exited || slot.child.exitCode !== null || slot.child.signalCode !== null || this.closed) return false
      await delay(Math.min(HEALTH_POLL_INTERVAL_MS, Math.max(10, deadline - Date.now())), slot.child)
    }
    return false
  }

  /** Evict the least-recently-used slot that currently has no leases. */
  private evictIdleLru(): boolean {
    let candidate: DaemonSlot | null = null
    for (const slot of this.slots.values()) {
      if (slot.inUse > 0 || slot.exited) continue
      if (!candidate || slot.lastUsedAt < candidate.lastUsedAt) candidate = slot
    }
    if (!candidate) return false
    void this.disposeSlot(candidate)
    return true
  }

  private touch(slot: DaemonSlot): void {
    slot.lastUsedAt = Date.now()
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = null
    }
  }

  private scheduleIdle(slot: DaemonSlot): void {
    if (this.closed) return
    if (slot.idleTimer) clearTimeout(slot.idleTimer)
    const timer = setTimeout(() => {
      slot.idleTimer = null
      if (this.slots.get(slot.key) !== slot) return
      if (slot.inUse > 0) return
      void this.disposeSlot(slot)
    }, this.idleTimeoutMs)
    // Required: the idle TTL reaper must never keep the process alive.
    timer.unref?.()
    slot.idleTimer = timer
  }

  private disposeSlot(slot: DaemonSlot): Promise<void> {
    if (this.slots.get(slot.key) === slot) this.slots.delete(slot.key)
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = null
    }
    slot.exited = true
    return killChildTree(slot.child)
  }

  private killAllSync(): void {
    for (const slot of this.slots.values()) {
      if (slot.idleTimer) {
        clearTimeout(slot.idleTimer)
        slot.idleTimer = null
      }
      killChildTreeSync(slot.child)
    }
    this.slots.clear()
  }
}
