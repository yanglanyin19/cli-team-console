/**
 * Task session state, LRU resident cache, tasks-index and disk reconciliation
 * (Layer 2 Core). Disk writes are delegated to `TaskPersistor`.
 */
import { readFileSync } from "node:fs"
import { readdir } from "node:fs/promises"
import path from "node:path"
import type { TaskEvent, TeamTask } from "../../shared/types.js"
import type { TaskUsageSummary } from "../../shared/usage.js"
import type { ServerPaths } from "../paths.js"
import { isTerminalStatus, MAX_STORED_RESULT_BYTES, normalizeTask, publicTask } from "../store-codec.js"
import { boundEvent, MAX_EVENTS, TASK_LOG_TAIL_BYTES } from "../store-task-log.js"
import { atomicWriteText, formatError, isRecord, nowIso, readJsonFile, truncateBytes } from "../util.js"
import { DirWatcher } from "./dir-watcher.js"
import { EventBus } from "./event-bus.js"
import { MAX_RESIDENT_TASKS, mtimeOf, TaskPersistor, tasksDirSignature } from "./task-persistence.js"

export { MAX_RESIDENT_TASKS }

export interface TasksIndexEntry {
  id: string
  runId: string
  sessionId?: string
  providerId: string
  providerName: string
  title: string
  mode: string
  model: string
  status: string
  createdAt: string
  startedAt?: string
  finishedAt?: string
  cwd: string
  attempt: number
  executionMode: string
  dependsOn: string[]
  taskRevision: number
  eventCount: number
  lastSeq: number
}
export interface TasksIndex {
  version: 1
  dirMtimeMs: number
  entries: TasksIndexEntry[]
}
interface FrozenFragment {
  rev: number
  eventLimit: number
  compact: boolean
  usage: TeamTask["usage"]
  summary: Readonly<TeamTask>
}
export interface SessionStoreOptions {
  paths: ServerPaths
  bus: EventBus
  assertWritable: () => void
  isReadOnly: () => boolean
  readOnlyReason: () => string | undefined
}
const REFRESH_DEBOUNCE_MS = 250
const DIR_WATCH_FALLBACK_MS = 2500
function buildTasksIndexEntry(task: TeamTask, taskRevision: number): TasksIndexEntry {
  return {
    id: task.id, runId: task.runId,
    ...(task.sessionId ? { sessionId: task.sessionId } : {}),
    providerId: task.providerId, providerName: task.providerName,
    title: task.title, mode: task.mode, model: task.model, status: task.status,
    createdAt: task.createdAt,
    ...(task.startedAt ? { startedAt: task.startedAt } : {}),
    ...(task.finishedAt ? { finishedAt: task.finishedAt } : {}),
    cwd: task.cwd, attempt: task.attempt, executionMode: task.executionMode,
    dependsOn: task.dependsOn, taskRevision,
    eventCount: task.events.length, lastSeq: task.events.at(-1)?.seq ?? 0,
  }
}

export class SessionStore {
  readonly paths: ServerPaths
  readonly bus: EventBus
  readonly persistor: TaskPersistor
  readonly tasks = new Map<string, TeamTask>()
  readonly taskStamps = new Map<string, number>()
  private readonly cw: () => void
  private eI = new Set<string>()
  private loadedLogs = new Set<string>()
  private lC: TeamTask[] | null = null
  private watcher: DirWatcher | null = null
  private rP: Promise<void> | null = null
  private rA = 0
  tasksDirStamp = ""
  lastFullDirScanAt = 0
  tSC = 0
  tRC = 0
  tIRC = 0
  tIHC = 0
  private rM = new Map<string, number>()
  private fM = new Map<string, FrozenFragment>()

  constructor(options: SessionStoreOptions) {
    this.paths = options.paths
    this.bus = options.bus
    this.cw = options.assertWritable
    this.persistor = new TaskPersistor({
      paths: options.paths,
      assertWritable: options.assertWritable,
      isReadOnly: options.isReadOnly,
      readOnlyReason: options.readOnlyReason,
      dirWatcher: () => this.watcher,
      getTask: (id) => this.tasks.get(id),
      onTaskStamp: (entry, stamp) => { this.taskStamps.set(entry, stamp) },
      onTasksDirStamp: (stamp) => { this.tasksDirStamp = stamp },
    })
  }

  ensureDirWatcher(): DirWatcher {
    if (!this.watcher) {
      this.watcher = new DirWatcher({ dir: this.paths.tasks, pollIntervalMs: DIR_WATCH_FALLBACK_MS })
    }
    return this.watcher
  }

  close(): void { this.watcher?.close() }

  allTaskIds(): string[] { return [...this.tasks.keys(), ...this.eI] }
  getResidentTaskCount(): number { return this.tasks.size }
  getTaskReloadCount(): number { return this.tRC }
  getTaskScanCount(): number { return this.tSC }
  getTasksIndexRebuildCount(): number { return this.tIRC }
  getTasksIndexHitCount(): number { return this.tIHC }
  taskRevision(id: string): number { return this.rM.get(id) ?? 0 }
  setTaskRevisions(ids: Iterable<string>, revision: number): void {
    for (const id of ids) this.rM.set(id, revision)
  }
  appendLog(id: string, event: TaskEvent): Promise<void> { return this.persistor.taskLog.appendEvent(id, event) }
  appendWatchdogSignal(record: Record<string, unknown>): Promise<void> {
    return this.persistor.appendWatchdogSignal(record)
  }

  private tT(id: string): void {
    this.rM.set(id, this.bus.increment())
  }

  private tR(id: string): void {
    const task = this.tasks.get(id)
    if (!task) return
    this.tasks.delete(id)
    this.tasks.set(id, task)
  }

  frozenPublicTask(task: TeamTask, eventLimit: number, compact: boolean): Readonly<TeamTask> {
    const rev = this.rM.get(task.id) ?? 0
    const cached = this.fM.get(task.id)
    if (
      cached && cached.rev === rev && cached.eventLimit === eventLimit &&
      cached.compact === compact && cached.usage === task.usage
    ) return cached.summary
    const summary = publicTask(task, eventLimit, { compact })
    if (!isTerminalStatus(task.status)) {
      this.fM.delete(task.id)
      return summary
    }
    Object.freeze(summary)
    this.fM.set(task.id, { rev, eventLimit, compact, usage: task.usage, summary })
    return summary
  }

  /** Hard-bounded hot cache: evict least-recently-used inactive tasks first. */
  private eR(): void {
    if (this.tasks.size <= MAX_RESIDENT_TASKS) return
    const pinned = (task: TeamTask): number => (task.status === "running" || task.status === "waiting_approval" ? 1 : 0)
    const entries = [...this.tasks.entries()].sort((a, b) => pinned(a[1]) - pinned(b[1]))
    let evicted = false
    for (const [id, task] of entries) {
      if (this.tasks.size <= MAX_RESIDENT_TASKS) break
      if (this.persistor.dirtyTaskIds.has(id)) this.persistor.persistSnapshotSync(id, task)
      this.tasks.delete(id)
      this.eI.add(id)
      this.loadedLogs.delete(id)
      this.fM.delete(id)
      if (!this.persistor.inflightPersistIds.has(id)) this.persistor.persistQueues.delete(id)
      this.persistor.pruneDeferSignalsForTask(id)
      evicted = true
    }
    if (evicted) this.lC = null
  }

  private hT(id: string): TeamTask | undefined {
    try {
      const task = normalizeTask(JSON.parse(readFileSync(path.join(this.paths.tasks, `${id}.json`), "utf8")))
      if (!task) { this.eI.delete(id); return undefined }
      task.events = task.events.map(boundEvent).slice(-MAX_EVENTS)
      this.eI.delete(id)
      this.tasks.set(id, task)
      this.tR(id)
      this.lC = null
      this.eR()
      return this.tasks.get(id) ?? task
    } catch {
      this.eI.delete(id)
      return undefined
    }
  }

  private tIF(): string { return path.join(this.paths.data, "tasks-index.json") }

  /** Validate `<data>/tasks-index.json` against the live `tasks/` filename set. */
  private async rI(jsonEntries: string[], dirMtimeMs: number): Promise<boolean> {
    const raw = await readJsonFile<unknown>(this.tIF())
    if (!isRecord(raw) || raw.version !== 1 || raw.dirMtimeMs !== dirMtimeMs) return false
    if (!Array.isArray(raw.entries) || raw.entries.length !== jsonEntries.length) return false
    const indexedFiles = new Set<string>()
    for (const entry of raw.entries) {
      if (!isRecord(entry) || typeof entry.id !== "string") return false
      indexedFiles.add(`${entry.id}.json`)
    }
    return indexedFiles.size === jsonEntries.length && jsonEntries.every((name) => indexedFiles.has(name))
  }

  private async wI(dirMtimeMs: number, entries: TasksIndexEntry[]): Promise<void> {
    const index: TasksIndex = { version: 1, dirMtimeMs, entries }
    try {
      await atomicWriteText(this.tIF(), `${JSON.stringify(index)}\n`)
    } catch (error) {
      process.stderr.write(`cli-team-console: cannot write tasks-index: ${formatError(error)}\n`)
    }
  }

  async loadTasks(): Promise<void> {
    let entries: string[] = []
    try { entries = await readdir(this.paths.tasks) } catch { return }
    this.lC = null
    const jsonEntries = entries.filter((entry) => entry.endsWith(".json"))
    const dirMtimeMs = await mtimeOf(this.paths.tasks)
    const indexHit = await this.rI(jsonEntries, dirMtimeMs)
    const entryById = new Map<string, TasksIndexEntry>()
    for (let index = 0; index < jsonEntries.length; index += 128) {
      const batch = await Promise.all(
        jsonEntries.slice(index, index + 128).map(async (entry) => {
          const file = path.join(this.paths.tasks, entry)
          const [raw, stamp] = await Promise.all([readJsonFile<unknown>(file), mtimeOf(file)])
          return { entry, raw, stamp }
        }),
      )
      for (const { entry, raw, stamp } of batch) {
        this.taskStamps.set(entry, stamp)
        const task = normalizeTask(raw)
        if (!task) continue
        task.events = task.events.map(boundEvent).slice(-MAX_EVENTS)
        this.tasks.set(task.id, task)
        this.tR(task.id)
        this.rM.set(task.id, this.bus.revision)
        entryById.set(task.id, buildTasksIndexEntry(task, 0))
        this.eR()
      }
    }
    // Align all task revisions with the bumped epoch revision on startup.
    const revision = this.bus.increment()
    for (const id of new Set([...this.tasks.keys(), ...this.eI])) {
      this.rM.set(id, revision)
    }
    this.lC = null
    if (indexHit) {
      this.tIHC += 1
    } else {
      const writeEntries = [...entryById.values()]
      for (const entry of writeEntries) entry.taskRevision = revision
      await this.wI(dirMtimeMs, writeEntries)
      this.tIRC += 1
    }
  }

  /** Accepts `refreshFromDisk(true)` or `refreshFromDisk({ force: true })`. */
  async refreshFromDisk(options?: boolean | { force?: boolean }): Promise<void> {
    if (this.rP) return this.rP
    const force = typeof options === "boolean" ? options : options?.force === true
    if (!force && Date.now() - this.rA < REFRESH_DEBOUNCE_MS) return
    this.rP = this.refreshTasks(false, false).finally(() => {
      this.rA = Date.now()
      this.rP = null
    })
    return this.rP
  }

  /** Reconcile task files with disk; `externalChanged` covers config/runs edits. */
  async refreshTasks(externalChanged: boolean, canIdleSkip: boolean): Promise<void> {
    const watcher = this.ensureDirWatcher()
    const now = Date.now()
    // Single-writer + live fs.watch + no pending event: skip stat(tasks)/readdir
    // entirely. A timed full-signature recheck every DIR_WATCH_FALLBACK_MS
    // still reconciles missed events; poll mode never takes this path.
    if (
      canIdleSkip && watcher.isWatching() && !watcher.hasPendingEvent() &&
      now - this.lastFullDirScanAt < DIR_WATCH_FALLBACK_MS
    ) {
      if (externalChanged) { this.lC = null; this.bus.increment() }
      return
    }
    const [dirStamp, watcherDirty] = await Promise.all([
      tasksDirSignature(this.paths.tasks), watcher.consumeDirty(),
    ])
    if (
      canIdleSkip && !watcherDirty && dirStamp !== "" &&
      dirStamp === this.tasksDirStamp && now - this.lastFullDirScanAt < DIR_WATCH_FALLBACK_MS
    ) {
      if (externalChanged) { this.lC = null; this.bus.increment() }
      return
    }
    this.tasksDirStamp = dirStamp
    this.lastFullDirScanAt = Date.now()
    this.tSC += 1
    let entries: string[] = []
    try { entries = await readdir(this.paths.tasks) } catch { entries = [] }
    const jsonEntries = entries.filter((entry) => entry.endsWith(".json"))
    const liveEntrySet = new Set(jsonEntries)
    let changed = externalChanged
    const changedTaskIds = new Set<string>()
    const { persistTimers, dirtyTaskIds, inflightPersistIds } = this.persistor

    for (const entry of [...this.taskStamps.keys()]) {
      if (liveEntrySet.has(entry)) continue
      this.taskStamps.delete(entry)
      const id = entry.slice(0, -".json".length)
      if (!inflightPersistIds.has(id) && !persistTimers.has(id) && !dirtyTaskIds.has(id)) {
        if (this.tasks.delete(id) || this.eI.delete(id)) {
          this.fM.delete(id)
          changedTaskIds.add(id)
          changed = true
        }
      }
    }
    const changedFiles: Array<{ entry: string; file: string; stamp: number }> = []
    for (let index = 0; index < jsonEntries.length; index += 24) {
      const stamps = await Promise.all(
        jsonEntries.slice(index, index + 24).map(async (entry) => {
          const file = path.join(this.paths.tasks, entry)
          return { entry, file, stamp: await mtimeOf(file) }
        }),
      )
      for (const item of stamps) {
        if (item.stamp > (this.taskStamps.get(item.entry) ?? 0)) changedFiles.push(item)
      }
    }
    for (let index = 0; index < changedFiles.length; index += 12) {
      const loaded = await Promise.all(
        changedFiles.slice(index, index + 12).map(async ({ entry, file, stamp }) => {
          this.taskStamps.set(entry, stamp)
          this.tRC += 1
          return normalizeTask(await readJsonFile<unknown>(file))
        }),
      )
      for (const external of loaded) {
        if (!external) continue
        const local = this.tasks.get(external.id)
        if (!local) {
          external.events = external.events.map(boundEvent).slice(-MAX_EVENTS)
          this.eI.delete(external.id)
          this.tasks.set(external.id, external)
          this.tR(external.id)
          this.eR()
          changedTaskIds.add(external.id)
          changed = true
          continue
        }
        const localSeq = local.events.at(-1)?.seq ?? 0
        const externalSeq = external.events.at(-1)?.seq ?? 0
        if (externalSeq < localSeq) continue
        if (externalSeq === localSeq && !isTerminalStatus(local.status)) continue
        const chosen = externalSeq >= localSeq ? external : local
        const bySeq = new Map<number, TaskEvent>()
        for (const event of local.events) bySeq.set(event.seq, event)
        for (const event of external.events) bySeq.set(event.seq, event)
        this.tasks.set(external.id, {
          ...chosen,
          approval: external.approval ?? local.approval,
          events: [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-MAX_EVENTS),
        })
        this.tR(external.id)
        this.eR()
        changedTaskIds.add(external.id)
        changed = true
      }
    }
    if (changed) {
      this.lC = null
      this.setTaskRevisions(changedTaskIds, this.bus.increment())
    }
  }

  listTasks(): TeamTask[] {
    if (this.lC) return this.lC
    const byId = new Map<string, TeamTask>()
    for (const task of this.tasks.values()) byId.set(task.id, task)
    if (this.eI.size) {
      for (const id of [...this.eI]) {
        if (byId.has(id)) continue
        try {
          const task = normalizeTask(JSON.parse(readFileSync(path.join(this.paths.tasks, `${id}.json`), "utf8")))
          if (!task) { this.eI.delete(id); continue }
          task.events = task.events.map(boundEvent).slice(-MAX_EVENTS)
          byId.set(id, task)
        } catch { this.eI.delete(id) }
      }
    }
    this.lC = [...byId.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    return this.lC
  }

  getTask(id: string): TeamTask | undefined {
    const existing = this.tasks.get(id)
    if (existing) { this.tR(id); return existing }
    return this.eI.has(id) ? this.hT(id) : undefined
  }

  addTask(task: TeamTask): void {
    this.cw()
    this.loadedLogs.add(task.id)
    this.eI.delete(task.id)
    this.tasks.set(task.id, task)
    this.tR(task.id)
    this.lC = null
    this.tT(task.id)
    this.persistor.schedulePersist(task.id)
    for (const event of task.events) void this.appendLog(task.id, event)
    this.eR()
  }

  async updateTask(id: string, mutator: (task: TeamTask) => void, immediate = false): Promise<TeamTask | undefined> {
    this.cw()
    const task = this.tasks.get(id) ?? (this.eI.has(id) ? this.hT(id) : undefined)
    if (!task) return undefined
    mutator(task)
    this.tR(id)
    this.lC = null
    this.tT(id)
    this.persistor.schedulePersist(id, immediate)
    if (immediate) await this.flushTask(id)
    return task
  }

  /** Intermediate usage: update memory immediately, debounce disk, no revision bump. */
  updateTaskUsageDebounced(id: string, usage: TaskUsageSummary): void {
    this.cw()
    const task = this.tasks.get(id) ?? (this.eI.has(id) ? this.hT(id) : undefined)
    if (!task) return
    task.usage = usage
    this.tR(id)
    this.lC = null
    this.persistor.dirtyTaskIds.add(id)
    const existing = this.persistor.persistTimers.get(id)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.persistor.persistTimers.delete(id)
      void this.persistor.persistNow(id)
    }, 200)
    timer.unref()
    this.persistor.persistTimers.set(id, timer)
  }

  appendEvent(taskId: string, event: Omit<TaskEvent, "seq" | "at"> & { at?: string }): TaskEvent | undefined {
    this.cw()
    const task = this.tasks.get(taskId) ?? (this.eI.has(taskId) ? this.hT(taskId) : undefined)
    if (!task) return undefined
    const full = boundEvent({
      seq: (task.events.at(-1)?.seq ?? 0) + 1,
      at: event.at ?? nowIso(),
      type: event.type, role: event.role, text: event.text,
      data: event.data, cliError: event.cliError,
    })
    task.events.push(full)
    if (task.events.length > MAX_EVENTS) task.events.splice(0, task.events.length - MAX_EVENTS)
    this.tT(taskId)
    this.persistor.schedulePersist(taskId)
    void this.appendLog(taskId, full)
    if (event.type === "result" && event.text) {
      task.result = truncateBytes(event.text, MAX_STORED_RESULT_BYTES)
      if (Buffer.byteLength(event.text, "utf8") > MAX_STORED_RESULT_BYTES) task.resultTruncated = true
    }
    if (event.type === "error" && event.text && !task.error) task.error = truncateBytes(event.text, 8000)
    return full
  }

  async ensureTaskLogLoaded(taskId: string): Promise<TeamTask | undefined> {
    const task = this.getTask(taskId)
    if (!task || this.loadedLogs.has(taskId)) return task
    this.loadedLogs.add(taskId)
    const logged = await this.persistor.taskLog.readTail(task.id, TASK_LOG_TAIL_BYTES, 300)
    if (logged.length) {
      const bySeq = new Map<number, TaskEvent>()
      for (const event of task.events) bySeq.set(event.seq, event)
      for (const event of logged) bySeq.set(event.seq, event)
      task.events = [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-MAX_EVENTS)
    }
    return task
  }

  async flushTask(id: string): Promise<void> { await this.persistor.flushTask(id) }
  async flushAll(): Promise<void> { await this.persistor.flushAll() }
  flushAllSync(): void { this.persistor.flushAllSync() }
}
