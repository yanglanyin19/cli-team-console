/**
 * Single-flight 30s unref'd asynchronous orphan reaper (Stage 2.1).
 * Whitelists every active runtime child pid, ACP hot pool pid, and their known
 * descendant pids. Tracks previously observed roots that have since exited
 * (lost roots) so sweeps run against real dead/disconnected roots rather than
 * passing an empty rootPids array or abusing the live whitelist as roots.
 */
import type { ChildProcess } from "node:child_process"
import type { AcpHotPool } from "./acp-pool.js"

export interface OrphanLostRoot {
  pid: number
  since: number
}

export interface OrphanReaperOptions {
  intervalMs?: number
  acpPool?: Pick<AcpHotPool, "activePids">
  getActiveChildren?: () => Iterable<ChildProcess | { pid?: number; exitCode?: number | null; signalCode?: string | null } | undefined>
  getActivePids?: () => Iterable<number | undefined>
  getWhitelistPids?: () => Iterable<number>
  getKnownDescendants?: (rootPid: number) => Iterable<number>
  sweep?: (whitelistPids: ReadonlySet<number>, lostRoots: readonly OrphanLostRoot[]) => Promise<unknown> | unknown
  onError?: (error: unknown) => void
  now?: () => number
}

const LOST_ROOT_TTL_MS = 5 * 60_000
const LOST_ROOT_MAX = 32

export class OrphanReaper {
  private readonly intervalMs: number
  private readonly options: OrphanReaperOptions
  private timer: NodeJS.Timeout | null = null
  private inFlight: Promise<void> | null = null
  private readonly seenRoots = new Map<number, number>()
  private readonly lostRoots = new Map<number, { since: number; lostAt: number }>()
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

  private collect(): { whitelist: Set<number>; roots: Set<number> } {
    const whitelist = new Set<number>()
    const rootSet = new Set<number>()
    for (const child of this.options.getActiveChildren?.() ?? []) {
      if (!child || typeof child.pid !== "number" || child.pid <= 0) continue
      if (child.exitCode !== null && child.exitCode !== undefined) continue
      if (child.signalCode !== null && child.signalCode !== undefined) continue
      whitelist.add(child.pid)
      rootSet.add(child.pid)
    }
    for (const pid of this.options.acpPool?.activePids() ?? []) {
      if (Number.isInteger(pid) && pid > 0) { whitelist.add(pid); rootSet.add(pid) }
    }
    for (const pid of this.options.getActivePids?.() ?? []) {
      if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) { whitelist.add(pid); rootSet.add(pid) }
    }
    for (const pid of this.options.getWhitelistPids?.() ?? []) {
      if (Number.isInteger(pid) && pid > 0) whitelist.add(pid)
    }
    for (const root of rootSet) {
      for (const pid of this.options.getKnownDescendants?.(root) ?? []) {
        if (Number.isInteger(pid) && pid > 0) whitelist.add(pid)
      }
    }
    whitelist.add(process.pid)
    return { whitelist, roots: rootSet }
  }

  whitelistPids(): Set<number> {
    return this.collect().whitelist
  }

  private observeLostRoots(roots: ReadonlySet<number>, whitelist: ReadonlySet<number>, now: number): OrphanLostRoot[] {
    for (const root of roots) {
      if (!this.seenRoots.has(root)) this.seenRoots.set(root, now)
      this.lostRoots.delete(root)
    }
    for (const [pid, since] of this.seenRoots) {
      if (roots.has(pid)) continue
      this.seenRoots.delete(pid)
      if (!whitelist.has(pid)) this.lostRoots.set(pid, { since, lostAt: now })
    }
    for (const [pid, item] of this.lostRoots) {
      if (now - item.lostAt > LOST_ROOT_TTL_MS) this.lostRoots.delete(pid)
    }
    while (this.lostRoots.size > LOST_ROOT_MAX) {
      const oldest = this.lostRoots.keys().next().value
      if (typeof oldest !== "number") break
      this.lostRoots.delete(oldest)
    }
    return [...this.lostRoots].map(([pid, item]) => ({ pid, since: item.since }))
  }

  runOnce(): Promise<void> {
    if (this.inFlight) return this.inFlight
    const work = Promise.resolve()
      .then(async () => {
        const now = this.options.now?.() ?? Date.now()
        const { whitelist, roots } = this.collect()
        const lostRoots = this.observeLostRoots(roots, whitelist, now)
        this.lastRunAt = now
        this.runCount += 1
        await this.options.sweep?.(whitelist, lostRoots)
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
