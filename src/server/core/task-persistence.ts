/**
 * Task disk persistence and signal-log writer (Layer 2 Core helper).
 * Owns debounced/serialized writes, crash sync flush, and watchdog signal
 * sampling; `SessionStore` owns the in-memory task state and LRU policy.
 */
import { mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { stat } from "node:fs/promises"
import path from "node:path"
import type { TeamTask } from "../../shared/types.js"
import type { ServerPaths } from "../paths.js"
import { isTerminalStatus, type PersistedTask } from "../store-codec.js"
import {
  appendJsonlRotating,
  DEFER_SIGNAL_MIN_INTERVAL_MS,
  TaskLogManager,
  WATCHDOG_SIGNAL_LOG_MAX_BYTES,
} from "../store-task-log.js"
import { atomicWriteText, formatError } from "../util.js"
import { indexV2Enabled, TasksIndexCache } from "./tasks-index.js"
/** In-memory hot cache bound; least-recently-used tasks are reloaded from disk on demand (V15). */
export const MAX_RESIDENT_TASKS = 200

export async function mtimeOf(file: string): Promise<number> {
  try { return (await stat(file)).mtimeMs } catch { return 0 }
}

/** Composite tasks-directory signature; catches pinned-mtime create/delete via ctime/size. */
export async function tasksDirSignature(dir: string): Promise<string> {
  try {
    const info = await stat(dir)
    return `${info.mtimeMs}:${info.ctimeMs}:${info.size}`
  } catch { return "" }
}

function snapshotOf(task: TeamTask): PersistedTask {
  return { ...task, events: task.events.slice(-50) }
}

function writeSnapshotSync(file: string, task: TeamTask): void {
  writeFileSync(file, `${JSON.stringify(snapshotOf(task))}\n`, { encoding: "utf8", mode: 0o600 })
}

export interface TaskPersistorOptions {
  paths: ServerPaths
  assertWritable: () => void
  isReadOnly: () => boolean
  readOnlyReason: () => string | undefined
  dirWatcher: () => { markSelfWrite(): void } | null
  getTask: (id: string) => TeamTask | undefined
  onTaskStamp: (entry: string, stamp: number) => void
  onTasksDirStamp: (stamp: string) => void
  getTaskRevision?: (id: string) => number
}

export class TaskPersistor {
  readonly taskLog: TaskLogManager
  readonly indexCache: TasksIndexCache
  readonly persistTimers = new Map<string, NodeJS.Timeout>()
  readonly persistQueues = new Map<string, Promise<void>>()
  readonly dirtyTaskIds = new Set<string>()
  readonly inflightPersistIds = new Set<string>()
  private readonly mWq = new Map<string, Promise<void>>()
  private readonly sS = new Map<string, number>()
  private readonly dA = new Map<string, number>()

  constructor(private readonly options: TaskPersistorOptions) {
    this.indexCache = new TasksIndexCache(options.paths.data)
    this.taskLog = new TaskLogManager(options.paths, {
      assertWritable: () => options.assertWritable(),
      isReadOnly: () => options.isReadOnly(),
      readOnlyReason: () => options.readOnlyReason(),
    })
  }

  private get paths(): ServerPaths { return this.options.paths }

  schedulePersist(id: string, immediate = false): void {
    this.options.assertWritable()
    this.dirtyTaskIds.add(id)
    if (immediate) {
      const existing = this.persistTimers.get(id)
      if (existing) clearTimeout(existing)
      this.persistTimers.delete(id)
      void this.persistNow(id)
      return
    }
    if (this.persistTimers.has(id)) return
    const timer = setTimeout(() => { this.persistTimers.delete(id); void this.persistNow(id) }, 200)
    timer.unref()
    this.persistTimers.set(id, timer)
  }

  /** Synchronous snapshot write used before LRU eviction. */
  persistSnapshotSync(id: string, task: TeamTask): void {
    const file = path.join(this.paths.tasks, `${id}.json`)
    const tmp = `${file}.${process.pid}.evict.tmp`
    try {
      mkdirSync(path.dirname(file), { recursive: true })
      this.options.dirWatcher()?.markSelfWrite()
      writeSnapshotSync(tmp, task)
      renameSync(tmp, file)
      this.options.dirWatcher()?.markSelfWrite()
      const info = statSync(file)
      this.options.onTaskStamp(`${id}.json`, info.mtimeMs)
      if (indexV2Enabled()) {
        this.indexCache.upsert(task, info.mtimeMs, info.size, this.options.getTaskRevision?.(id) ?? 0)
        this.indexCache.scheduleWrite()
      }
      const timer = this.persistTimers.get(id)
      if (timer) clearTimeout(timer)
      this.persistTimers.delete(id)
      this.dirtyTaskIds.delete(id)
    } catch (error) {
      try { unlinkSync(tmp) } catch { /* ignore */ }
      process.stderr.write(`cli-team-console: cannot preserve evicted task ${id}: ${formatError(error)}\n`)
    }
  }

  async persistNow(id: string): Promise<void> {
    if (this.options.isReadOnly()) {
      process.stderr.write(`cli-team-console: refused to persist task ${id} in read-only mode: ${this.options.readOnlyReason() || "read-only"}\n`)
      return
    }
    const task = this.options.getTask(id)
    if (!task) return
    const file = path.join(this.paths.tasks, `${id}.json`)
    const previous = this.persistQueues.get(id) ?? Promise.resolve()
    this.inflightPersistIds.add(id)
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        this.options.dirWatcher()?.markSelfWrite()
        await atomicWriteText(file, `${JSON.stringify(snapshotOf(task))}\n`)
        this.options.dirWatcher()?.markSelfWrite()
        // Stamp + index update must stay inside the serialized write chain so an
        // overlapping queued write can never be paired with a stale stat.
        const info = await stat(file).catch(() => null)
        const stamp = info?.mtimeMs ?? (await mtimeOf(file))
        this.options.onTaskStamp(`${id}.json`, stamp)
        if (info && indexV2Enabled()) {
          this.indexCache.upsert(task, info.mtimeMs, info.size, this.options.getTaskRevision?.(id) ?? 0)
          this.indexCache.scheduleWrite()
        }
        this.options.onTasksDirStamp(await tasksDirSignature(this.paths.tasks))
      })
      .catch((error) => {
        process.stderr.write(`cli-team-console: cannot persist task ${id}: ${formatError(error)}\n`)
      })
    this.persistQueues.set(id, next)
    try {
      await next
      if (!this.persistTimers.has(id)) this.dirtyTaskIds.delete(id)
    } finally {
      if (this.persistQueues.get(id) === next) {
        this.persistQueues.delete(id)
        this.inflightPersistIds.delete(id)
      }
      if (isTerminalStatus(task.status)) this.pruneDeferSignalsForTask(id)
    }
  }

  async flushTask(id: string): Promise<void> {
    await this.persistQueues.get(id)?.catch(() => undefined)
    await this.taskLog.flushTask(id)
  }

  async flushAll(): Promise<void> {
    for (const [id, timer] of [...this.persistTimers.entries()]) {
      clearTimeout(timer)
      this.persistTimers.delete(id)
      await this.persistNow(id)
    }
    await this.taskLog.flushAll()
    await Promise.all([...this.persistQueues.values()].map((promise) => promise.catch(() => undefined)))
    await this.indexCache.flush()
  }

  /** Crash flush: synchronously write dirty tasks and log buffers on exit/fatal error. */
  flushAllSync(): void {
    if (this.options.isReadOnly()) return
    try {
      this.taskLog.flushAllSync()
      const flushed = new Set<string>()
      for (const id of [...this.dirtyTaskIds]) {
        const timer = this.persistTimers.get(id)
        if (timer) clearTimeout(timer)
        this.persistTimers.delete(id)
        const task = this.options.getTask(id)
        if (!task) continue
        const file = path.join(this.paths.tasks, `${id}.json`)
        const tmp = `${file}.${process.pid}.crash.tmp`
        try {
          mkdirSync(path.dirname(file), { recursive: true })
          this.options.dirWatcher()?.markSelfWrite()
          writeSnapshotSync(tmp, task)
          renameSync(tmp, file)
          this.options.dirWatcher()?.markSelfWrite()
          this.dirtyTaskIds.delete(id)
          flushed.add(id)
        } catch (error) {
          try { unlinkSync(tmp) } catch { /* ignore */ }
          process.stderr.write(`cli-team-console: crash flush task ${id} failed: ${formatError(error)}\n`)
        }
      }
      // Only rewrite genuinely in-flight async writes, never stable old tasks.
      for (const id of [...this.inflightPersistIds]) {
        if (flushed.has(id)) continue
        if (!this.dirtyTaskIds.has(id) && !this.persistTimers.has(id) && !this.persistQueues.has(id)) continue
        const task = this.options.getTask(id)
        if (!task) continue
        const file = path.join(this.paths.tasks, `${id}.json`)
        const tmp = `${file}.${process.pid}.crash2.tmp`
        try {
          mkdirSync(path.dirname(file), { recursive: true })
          this.options.dirWatcher()?.markSelfWrite()
          writeSnapshotSync(tmp, task)
          renameSync(tmp, file)
          this.options.dirWatcher()?.markSelfWrite()
        } catch (error) {
          try { unlinkSync(tmp) } catch { /* ignore */ }
          process.stderr.write(`cli-team-console: crash flush inflight task ${id} failed: ${formatError(error)}\n`)
        }
      }
      if (indexV2Enabled()) {
        for (const id of [...flushed]) {
          const task = this.options.getTask(id)
          if (!task) continue
          try {
            const info = statSync(path.join(this.paths.tasks, `${id}.json`))
            this.indexCache.upsert(task, info.mtimeMs, info.size, this.options.getTaskRevision?.(id) ?? 0)
          } catch { /* stat best effort */ }
        }
        this.indexCache.flushSync()
      }
    } catch (error) {
      process.stderr.write(`cli-team-console: crash flush failed: ${formatError(error)}\n`)
    }
  }

  pruneDeferSignalsForTask(id: string): void {
    const prefix = `${id}|`
    for (const key of this.dA.keys()) {
      if (key.startsWith(prefix)) this.dA.delete(key)
    }
  }

  /** Sampled watchdog signal log (defer signals >= 5s per task/kind/source). */
  async appendWatchdogSignal(record: Record<string, unknown>): Promise<void> {
    this.options.assertWritable()
    if (record.decision === "defer") {
      const key = [
        typeof record.taskId === "string" ? record.taskId : "",
        typeof record.kind === "string" ? record.kind : "",
        typeof record.source === "string" ? record.source : "",
      ].join("|")
      const now = Date.now()
      const last = this.dA.get(key) ?? Number.NEGATIVE_INFINITY
      if (now - last < DEFER_SIGNAL_MIN_INTERVAL_MS) return
      if (this.dA.size >= MAX_RESIDENT_TASKS) {
        const cutoff = now - DEFER_SIGNAL_MIN_INTERVAL_MS * 2
        for (const [entryKey, ts] of this.dA) {
          if (ts < cutoff) this.dA.delete(entryKey)
        }
      }
      this.dA.set(key, now)
    }
    await appendJsonlRotating(path.join(this.paths.logs, "watchdog-signals.jsonl"), `${JSON.stringify(record)}\n`, {
      maxBytes: WATCHDOG_SIGNAL_LOG_MAX_BYTES,
      queues: this.mWq,
      sizes: this.sS,
      onError: (error) => {
        process.stderr.write(`cli-team-console: cannot append watchdog signal: ${formatError(error)}\n`)
      },
    })
  }
}
