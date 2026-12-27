/**
 * Thread/task-scoped ACP cross-turn hot pool (Stage 2.1):
 * per-provider <= 2, global <= 4 idle entries, 5min unref'd idle TTL, LRU idle eviction
 * with killTree(800), and strict taskId + baselineKey + isAlive() reuse.
 * approvedCache is kept strictly per taskId and never shared across tasks.
 */

export interface AcpPoolRunnerLike {
  isAlive(): boolean
  pid?(): number | undefined
  killTree?(graceMs?: number): Promise<unknown> | unknown
  close?(): Promise<unknown> | unknown
}

export interface AcpHotPoolEntry {
  providerId: string
  taskId?: string
  baselineKey: string
  runner: AcpPoolRunnerLike
  sessionId: string
  sessionInfo?: unknown
  generation: number
  approvedCache: Set<string>
  lastUsedAt: number
  modelKey?: string
  /** Internal bookkeeping; callers must not mutate. */
  idle?: boolean
}

export interface AcpHotPoolOptions {
  perProviderLimit?: number
  maxPerProvider?: number
  globalLimit?: number
  maxGlobal?: number
  idleTtlMs?: number
  now?: () => number
}

const DEFAULT_IDLE_TTL_MS = 5 * 60_000
const APPROVED_OWNER = Symbol("acpHotPoolApprovedOwner")

type TaggedCacheSet = Set<string> & { [APPROVED_OWNER]?: string }

function closeEntry(entry: AcpHotPoolEntry): void {
  try {
    const work = entry.runner.close?.()
    if (work && typeof (work as Promise<unknown>).catch === "function") void (work as Promise<unknown>).catch(() => undefined)
  } catch { /* best effort */ }
}

function killEntryTree(entry: AcpHotPoolEntry, graceMs = 800): Promise<void> {
  const work = entry.runner.killTree ? (() => { try { return entry.runner.killTree!(graceMs) } catch { return undefined } })() : undefined
  closeEntry(entry)
  return Promise.resolve(work).then(() => undefined, () => undefined)
}

export class AcpHotPool {
  private readonly perProviderLimit: number
  private readonly globalLimit: number
  private readonly idleTtlMs: number
  private readonly now: () => number
  private readonly idle = new Map<AcpPoolRunnerLike, AcpHotPoolEntry>()
  private readonly leased = new Map<AcpPoolRunnerLike, AcpHotPoolEntry>()
  private readonly timers = new Map<AcpPoolRunnerLike, NodeJS.Timeout>()

  constructor(options: AcpHotPoolOptions = {}) {
    this.perProviderLimit = Math.max(1, options.perProviderLimit ?? options.maxPerProvider ?? 2)
    this.globalLimit = Math.max(1, options.globalLimit ?? options.maxGlobal ?? 4)
    this.idleTtlMs = Math.max(1_000, options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS)
    this.now = options.now ?? (() => Date.now())
  }

  private clearTimer(runner: AcpPoolRunnerLike): void {
    const timer = this.timers.get(runner)
    if (timer) clearTimeout(timer)
    this.timers.delete(runner)
  }

  private scheduleIdle(entry: AcpHotPoolEntry): void {
    this.clearTimer(entry.runner)
    const timer = setTimeout(() => {
      this.timers.delete(entry.runner)
      const current = this.idle.get(entry.runner)
      if (!current || current !== entry) return
      if (this.now() - entry.lastUsedAt >= this.idleTtlMs) {
        void this.evictIdle(entry)
      } else {
        this.scheduleIdle(entry)
      }
    }, this.idleTtlMs)
    timer.unref()
    this.timers.set(entry.runner, timer)
  }

  /** Strict reuse predicate; also exported for unit verification. */
  static canReuse(entry: Pick<AcpHotPoolEntry, "taskId" | "baselineKey" | "runner">, task: { id: string }, nextBaselineKey: string): boolean {
    return (
      typeof entry.taskId === "string" &&
      entry.taskId === task.id &&
      entry.baselineKey === nextBaselineKey &&
      entry.runner.isAlive()
    )
  }

  acquire(
    taskOrProvider: { id?: string; taskId?: string; providerId?: string; baselineKey?: string } | string,
    taskOrBaseline?: { id: string } | string,
    baselineOrProvider?: string,
  ): AcpHotPoolEntry | undefined {
    let taskId: string
    let baselineKey: string
    let providerId: string | undefined
    if (typeof taskOrProvider === "string") {
      if (typeof taskOrBaseline === "string") {
        taskId = taskOrProvider
        baselineKey = taskOrBaseline
        providerId = baselineOrProvider
      } else {
        providerId = taskOrProvider
        taskId = taskOrBaseline?.id ?? ""
        baselineKey = baselineOrProvider ?? ""
      }
    } else if (taskOrBaseline === undefined && taskOrProvider.baselineKey !== undefined) {
      taskId = taskOrProvider.taskId ?? taskOrProvider.id ?? ""
      baselineKey = taskOrProvider.baselineKey
      providerId = taskOrProvider.providerId
    } else {
      taskId = taskOrProvider.id ?? taskOrProvider.taskId ?? ""
      baselineKey = typeof taskOrBaseline === "string" ? taskOrBaseline : ""
      providerId = taskOrProvider.providerId ?? (typeof baselineOrProvider === "string" ? baselineOrProvider : undefined)
    }
    const now = this.now()
    for (const [runner, entry] of [...this.idle]) {
      if (now - entry.lastUsedAt >= this.idleTtlMs || !runner.isAlive()) {
        this.idle.delete(runner)
        entry.idle = false
        this.clearTimer(runner)
        entry.approvedCache.clear()
        closeEntry(entry)
        continue
      }
      if (!AcpHotPool.canReuse(entry, { id: taskId }, baselineKey)) continue
      if (providerId !== undefined && entry.providerId !== providerId) continue
      this.idle.delete(runner)
      this.clearTimer(runner)
      entry.idle = false
      entry.lastUsedAt = now
      this.ensureTaskCache(entry, taskId)
      this.leased.set(runner, entry)
      return entry
    }
    return undefined
  }

  private ensureTaskCache(entry: AcpHotPoolEntry, taskId: string): void {
    const cache = entry.approvedCache as TaggedCacheSet
    if (!(cache instanceof Set) || cache[APPROVED_OWNER] !== undefined && cache[APPROVED_OWNER] !== taskId) {
      entry.approvedCache = new Set<string>()
    }
    ;(entry.approvedCache as TaggedCacheSet)[APPROVED_OWNER] = taskId
  }

  /** Mark a runner borrowed outside pool.acquire (e.g. legacy runtime.warmAcp) as leased so TTL cannot kill it. */
  markLeased(runner: AcpPoolRunnerLike, entry?: AcpHotPoolEntry): void {
    this.clearTimer(runner)
    if (entry) {
      this.idle.delete(runner)
      entry.idle = false
      this.leased.set(runner, entry)
    }
  }

  /** Detach pool bookkeeping for a runner without killing it (caller owns close). */
  forget(runner: AcpPoolRunnerLike): void {
    this.clearTimer(runner)
    this.idle.delete(runner)
    const leased = this.leased.get(runner)
    leased && (leased.idle = false)
    this.leased.delete(runner)
  }

  release(entryOrRunner: AcpHotPoolEntry | AcpPoolRunnerLike | undefined | null, extra?: Partial<AcpHotPoolEntry>): void {
    if (!entryOrRunner) return
    const runner: AcpPoolRunnerLike = "runner" in entryOrRunner ? entryOrRunner.runner : entryOrRunner
    let entry = "runner" in entryOrRunner ? entryOrRunner : this.leased.get(runner) ?? this.idle.get(runner)
    if (!entry && extra) entry = { ...extra, runner } as AcpHotPoolEntry
    if (!entry) return
    this.leased.delete(runner)
    if (entry.taskId === undefined || !entry.runner.isAlive()) {
      void this.evictIdle(entry)
      return
    }
    this.ensureTaskCache(entry, entry.taskId)
    entry.lastUsedAt = this.now()
    entry.idle = true
    this.idle.set(runner, entry)
    this.enforceCapacity()
    if (this.idle.get(runner) === entry) this.scheduleIdle(entry)
  }

  private enforceCapacity(): void {
    while (this.idle.size > this.globalLimit) {
      const oldest = this.oldestIdleEntry()
      if (!oldest) break
      this.evictIdle(oldest)
    }
    const byProvider = new Map<string, AcpHotPoolEntry[]>()
    for (const entry of this.idle.values()) {
      const list = byProvider.get(entry.providerId) ?? []
      list.push(entry)
      byProvider.set(entry.providerId, list)
    }
    for (const list of byProvider.values()) {
      if (list.length <= this.perProviderLimit) continue
      list.sort((a, b) => a.lastUsedAt - b.lastUsedAt)
      for (const victim of list.slice(0, list.length - this.perProviderLimit)) {
        this.evictIdle(victim)
      }
    }
  }

  private oldestIdleEntry(): AcpHotPoolEntry | undefined {
    let oldest: AcpHotPoolEntry | undefined
    for (const entry of this.idle.values()) {
      if (!oldest || entry.lastUsedAt < oldest.lastUsedAt) oldest = entry
    }
    return oldest
  }

  private evictIdle(entry: AcpHotPoolEntry): Promise<void> {
    this.clearTimer(entry.runner)
    this.idle.delete(entry.runner)
    this.leased.delete(entry.runner)
    entry.idle = false
    entry.approvedCache.clear()
    return killEntryTree(entry, 800)
  }

  evictForTask(taskId: string): Promise<number> {
    const targets = new Set<AcpHotPoolEntry>()
    for (const entry of this.idle.values()) if (entry.taskId === taskId) targets.add(entry)
    for (const entry of this.leased.values()) if (entry.taskId === taskId) targets.add(entry)
    return Promise.all([...targets].map((entry) => this.evictIdle(entry))).then(() => targets.size)
  }

  async closeAll(timeoutMs = 1_200): Promise<void> {
    const targets = new Set<AcpHotPoolEntry>([...this.idle.values(), ...this.leased.values()])
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.idle.clear()
    this.leased.clear()
    const kills = [...targets].map((entry) => {
      entry.idle = false
      entry.approvedCache.clear()
      return killEntryTree(entry, 800)
    })
    if (!targets.size) return
    const work = Promise.allSettled(kills).then(() => undefined)
    const ms = Math.max(50, timeoutMs)
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms)
      timer.unref?.()
      work.then(() => { clearTimeout(timer); resolve() }, () => { clearTimeout(timer); resolve() })
    })
  }

  activePids(): number[] {
    const pids = new Set<number>()
    for (const entry of [...this.idle.values(), ...this.leased.values()]) {
      if (!entry.runner.isAlive()) continue
      const pid = entry.runner.pid?.()
      if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) pids.add(pid)
    }
    return [...pids]
  }

  idleCount(providerId?: string): number {
    let count = 0
    for (const entry of this.idle.values()) {
      if (providerId === undefined || entry.providerId === providerId) count += 1
    }
    return count
  }
}

/** Shared process-wide hot pool used by task-acp and TaskManager lifecycle hooks. */
export const acpHotPool = new AcpHotPool()
