/**
 * Single-flight 30s unref'd asynchronous orphan reaper (Stage 2.1).
 * Whitelists every active runtime child pid, ACP hot pool pid, and their known
 * descendant pids. Never runs process probes on hot liveness paths.
 */
import type { ChildProcess } from "node:child_process"
import type { AcpHotPool } from "./acp-pool.js"

export interface OrphanReaperOptions {
  intervalMs?: number
  acpPool?: Pick<AcpHotPool, "activePids">
  getActiveChildren?: () => Iterable<ChildProcess | { pid?: number; exitCode?: number | null; signalCode?: string | null } | undefined>
  getActivePids?: () => Iterable<number | undefined>
  getWhitelistPids?: () => Iterable<number>
  getKnownDescendants?: (rootPid: number) => Iterable<number>
  sweep?: (whitelistPids: ReadonlySet<number>) => Promise<unknown> | unknown
  onError?: (error: unknown) => void
  now?: () => number
}

export class OrphanReaper {
  private readonly intervalMs: number
  private readonly options: OrphanReaperOptions
  private timer: NodeJS.Timeout | null = null
  private inFlight: Promise<void> | null = null
  lastRunAt = 0
  runCount = 0

  constructor(options: OrphanReaperOptions = {}) {
    this.options = options
    this.intervalMs = Math.max(1_000, options.intervalMs ?? 30_000)
  }

  isRunning(): boolean {
    return this.timer !== null
  }

  isBusy(): boolean {
    return this.inFlight !== null
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.runOnce().catch((error) => this.options.onError?.(error))
    }, this.intervalMs)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  whitelistPids(): Set<number> {
    const whitelist = new Set<number>()
    const roots: number[] = []
    for (const child of this.options.getActiveChildren?.() ?? []) {
      if (!child || typeof child.pid !== "number" || child.pid <= 0) continue
      if (child.exitCode !== null && child.exitCode !== undefined) continue
      if (child.signalCode !== null && child.signalCode !== undefined) continue
      whitelist.add(child.pid)
      roots.push(child.pid)
    }
    for (const pid of this.options.acpPool?.activePids() ?? []) {
      if (Number.isInteger(pid) && pid > 0) { whitelist.add(pid); roots.push(pid) }
    }
    for (const pid of this.options.getActivePids?.() ?? []) {
      if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) { whitelist.add(pid); roots.push(pid) }
    }
    for (const pid of this.options.getWhitelistPids?.() ?? []) {
      if (Number.isInteger(pid) && pid > 0) whitelist.add(pid)
    }
    for (const root of roots) {
      for (const pid of this.options.getKnownDescendants?.(root) ?? []) {
        if (Number.isInteger(pid) && pid > 0) whitelist.add(pid)
      }
    }
    whitelist.add(process.pid)
    return whitelist
  }

  runOnce(): Promise<void> {
    if (this.inFlight) return this.inFlight
    const work = Promise.resolve()
      .then(async () => {
        const whitelist = this.whitelistPids()
        this.lastRunAt = this.options.now?.() ?? Date.now()
        this.runCount += 1
        await this.options.sweep?.(whitelist)
      })
      .finally(() => {
        this.inFlight = null
      })
    this.inFlight = work
    return work
  }
}

export function createOrphanReaper(options: OrphanReaperOptions = {}): OrphanReaper {
  return new OrphanReaper(options)
}
