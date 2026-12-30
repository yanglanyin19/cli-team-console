/**
 * Task session state, LRU resident cache, tasks-index and disk reconciliation
 * (Layer 2 Core). Disk writes are delegated to `TaskPersistor`.
 */
import { readFileSync, statSync } from "node:fs"
import { readdir, stat } from "node:fs/promises"
import path from "node:path"
import type { TaskEvent, TeamTask } from "../../shared/types.js"
import type { TaskUsageSummary } from "../../shared/usage.js"
import type { ServerPaths } from "../paths.js"
import { isTerminalStatus, MAX_STORED_RESULT_BYTES, normalizeTask } from "../store-codec.js"
import { boundEvent, MAX_EVENTS, TASK_LOG_TAIL_BYTES } from "../store-task-log.js"
import { nowIso, readJsonFile, truncateBytes } from "../util.js"
import { DirWatcher } from "./dir-watcher.js"
import { EventBus } from "./event-bus.js"
import { FrozenFragmentCache } from "./frozen-fragment.js"
import { buildTasksIndexEntry, indexV2Enabled, isTasksIndexV2Valid, loadTasksIndex, projectTaskFromIndexEntry } from "./tasks-index.js"
import type { LiveFileStat, TasksIndexEntry } from "./tasks-index.js"
import { MAX_RESIDENT_TASKS, mtimeOf, TaskPersistor, tasksDirSignature } from "./task-persistence.js"

export { MAX_RESIDENT_TASKS }
export type { TasksIndex, TasksIndexEntry } from "./tasks-index.js"

export interface SessionStoreOptions {
  paths: ServerPaths; bus: EventBus; assertWritable: () => void
  isReadOnly: () => boolean; readOnlyReason: () => string | undefined
}
const REFRESH_DEBOUNCE_MS = 250
const DIR_WATCH_FALLBACK_MS = 2500

function boundTailEvents(events: TaskEvent[]): TaskEvent[] {
  const tail = events.length > MAX_EVENTS ? events.slice(-MAX_EVENTS) : events
  return tail.map(boundEvent)
}

/** Normalize once and bound events in a single pass on the retained tail (no double map/bound pass). */
const ACTIVE_STATUSES = new Set(["running", "queued", "waiting_approval"])

function normalizeLoadedTask(raw: unknown): TeamTask | undefined {
  const task = normalizeTask(raw)
  if (!task) return undefined
  task.events = boundTailEvents(task.events)
  if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>
    if (typeof rec.threadId === "string") task.threadId = rec.threadId
    if (rec.origin === "delegate" || rec.origin === "chat") task.origin = rec.origin
    if (typeof rec.resultTruncated === "boolean") task.resultTruncated = rec.resultTruncated
  }
  return task
}

export class SessionStore {
  readonly paths: ServerPaths
  readonly bus: EventBus
  readonly persistor: TaskPersistor
  readonly tasks = new Map<string, TeamTask>()
  readonly indexedStubs = new Map<string, TasksIndexEntry>()
  readonly taskStamps = new Map<string, number>()
  private readonly cw: () => void
  private eI = new Set<string>()
  private loadedLogs = new Set<string>()
  private lC: TeamTask[] | null = null
  private watcher: DirWatcher | null = null
  private rP: Promise<void> | null = null
  private rA = 0
  tasksDirStamp = ""; lastFullDirScanAt = 0
  tSC = 0; tRC = 0; tIRC = 0; tIHC = 0
  private rM = new Map<string, number>()
  private readonly fM = new FrozenFragmentCache()

  constructor(options: SessionStoreOptions) {
    this.paths = options.paths; this.bus = options.bus; this.cw = options.assertWritable
    this.persistor = new TaskPersistor({
      paths: options.paths, assertWritable: options.assertWritable, isReadOnly: options.isReadOnly,
      readOnlyReason: options.readOnlyReason, dirWatcher: () => this.watcher,
      getTask: (id) => this.tasks.get(id),
      onTaskStamp: (entry, stamp) => { this.taskStamps.set(entry, stamp) },
      onTasksDirStamp: (stamp) => { this.tasksDirStamp = stamp },
      getTaskRevision: (id) => this.rM.get(id) ?? 0,
    })
  }

  ensureDirWatcher(): DirWatcher {
    if (!this.watcher) this.watcher = new DirWatcher({ dir: this.paths.tasks, pollIntervalMs: DIR_WATCH_FALLBACK_MS })
    return this.watcher
  }
  close(): void { this.persistor.indexCache.close(); this.watcher?.close() }
  allTaskIds(): string[] { return [...new Set([...this.tasks.keys(), ...this.indexedStubs.keys(), ...this.eI])] }

  /** Active task IDs only, without hydrating terminal indexed stubs or mutating LRU (used by rT). */
  activeTaskIdsForRecovery(): string[] {
    const ids = new Set<string>()
    for (const [id, task] of this.tasks) if (ACTIVE_STATUSES.has(task.status)) ids.add(id)
    for (const [id, entry] of this.indexedStubs) if (ACTIVE_STATUSES.has(entry.status)) ids.add(id)
    for (const id of [...this.eI]) {
      if (this.indexedStubs.has(id)) continue
      const cached = this.persistor.indexCache.get(id)
      if (cached) { if (ACTIVE_STATUSES.has(cached.status)) ids.add(id); continue }
      try {
        const raw = JSON.parse(readFileSync(path.join(this.paths.tasks, `${id}.json`), "utf8")) as { status?: string }
        if (raw && typeof raw.status === "string" && ACTIVE_STATUSES.has(raw.status)) ids.add(id)
      } catch { this.eI.delete(id) }
    }
    return [...ids]
  }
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
  appendWatchdogSignal(record: Record<string, unknown>): Promise<void> { return this.persistor.appendWatchdogSignal(record) }

  private tT(id: string): void {
    const rev = this.bus.increment(); this.rM.set(id, rev); this.persistor.indexCache.syncRevision(id, rev)
  }
  private tO(id: string): TeamTask | undefined {
    return this.tasks.get(id) ?? (this.eI.has(id) || this.indexedStubs.has(id) ? this.hT(id) : undefined)
  }
  private tR(id: string): void {
    const task = this.tasks.get(id); if (!task) return; this.tasks.delete(id); this.tasks.set(id, task)
  }

  frozenPublicTask(task: TeamTask, eventLimit: number, compact: boolean): Readonly<TeamTask> {
    return this.fM.get(task, eventLimit, compact, this.rM.get(task.id) ?? 0)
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
      const task = normalizeLoadedTask(JSON.parse(readFileSync(path.join(this.paths.tasks, `${id}.json`), "utf8")))
      if (!task) { this.eI.delete(id); this.indexedStubs.delete(id); return undefined }
      this.eI.delete(id)
      this.indexedStubs.delete(id)
      this.tasks.set(id, task)
      this.tR(id)
      this.lC = null
      this.eR()
      return this.tasks.get(id) ?? task
    } catch { this.eI.delete(id); this.indexedStubs.delete(id); return undefined }
  }

  private async statLiveFiles(jsonEntries: string[]): Promise<Map<string, LiveFileStat>> {
    const live = new Map<string, LiveFileStat>()
    for (let i = 0; i < jsonEntries.length; i += 128) {
      const batch = await Promise.all(jsonEntries.slice(i, i + 128).map(async (entry) => {
        try { const s = await stat(path.join(this.paths.tasks, entry)); return { entry, mtimeMs: s.mtimeMs, size: s.size } }
        catch { return null }
      }))
      for (const item of batch) if (item) live.set(item.entry, { mtimeMs: item.mtimeMs, size: item.size })
    }
    return live
  }

  async loadTasks(): Promise<void> {
    let entries: string[] = []
    try { entries = await readdir(this.paths.tasks) } catch { entries = [] }
    this.tasks.clear(); this.indexedStubs.clear(); this.eI.clear(); this.taskStamps.clear()
    const jsonEntries = entries.filter((entry) => entry.endsWith(".json")).sort()
    const dirMtimeMs = await mtimeOf(this.paths.tasks)
    let indexHit = false
    const liveStats = await this.statLiveFiles(jsonEntries)
    if (indexV2Enabled()) {
      const index = loadTasksIndex(this.paths.data)
      if (index && isTasksIndexV2Valid(index, liveStats)) {
        indexHit = true
        this.tIHC += 1
        const active = index.entries.filter((entry) => ACTIVE_STATUSES.has(entry.status))
        for (const entry of index.entries) {
          const fileEntry = `${entry.id}.json`
          this.taskStamps.set(fileEntry, liveStats.get(fileEntry)?.mtimeMs ?? entry.fileMtimeMs)
          if (!ACTIVE_STATUSES.has(entry.status)) this.indexedStubs.set(entry.id, entry)
        }
        for (let i = 0; i < active.length; i += 32) {
          await Promise.all(active.slice(i, i + 32).map(async (entry) => {
            const raw = await readJsonFile<unknown>(path.join(this.paths.tasks, `${entry.id}.json`))
            const task = normalizeLoadedTask(raw)
            if (!task) return
            this.tasks.set(task.id, task)
            this.tR(task.id)
            this.eR()
          }))
        }
        this.persistor.indexCache.replaceAll(index.entries, dirMtimeMs)
      }
    }
    if (!indexHit) {
      const rebuilt: TasksIndexEntry[] = []
      for (let index = 0; index < jsonEntries.length; index += 128) {
        const batch = await Promise.all(
          jsonEntries.slice(index, index + 128).map(async (entry) => {
            const file = path.join(this.paths.tasks, entry)
            return { entry, raw: await readJsonFile<unknown>(file), stat: liveStats.get(entry) }
          }),
        )
        for (const { entry, raw, stat: info } of batch) {
          const stamp = info?.mtimeMs ?? 0
          this.taskStamps.set(entry, stamp)
          const task = normalizeLoadedTask(raw)
          if (!task) continue
          this.tasks.set(task.id, task)
          this.tR(task.id)
          this.eR()
          rebuilt.push(buildTasksIndexEntry(task, 0, info ?? { mtimeMs: stamp, size: 0 }))
        }
      }
      this.persistor.indexCache.replaceAll(rebuilt, dirMtimeMs)
    }
    const revision = this.bus.increment()
    for (const id of this.allTaskIds()) this.rM.set(id, revision)
    for (const entry of this.persistor.indexCache.entries()) entry.taskRevision = revision
    if (!indexHit && indexV2Enabled()) {
      await this.persistor.indexCache.flush(true)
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
    const [dirStamp, watcherDirty] = await Promise.all([tasksDirSignature(this.paths.tasks), watcher.consumeDirty()])
    if (canIdleSkip && !watcherDirty && dirStamp !== "" && dirStamp === this.tasksDirStamp && now - this.lastFullDirScanAt < DIR_WATCH_FALLBACK_MS) {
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

    let indexChanged = false
    for (const entry of [...this.taskStamps.keys()]) {
      if (liveEntrySet.has(entry)) continue
      this.taskStamps.delete(entry)
      const id = entry.slice(0, -".json".length)
      if (!inflightPersistIds.has(id) && !persistTimers.has(id) && !dirtyTaskIds.has(id)) {
        const removed = this.tasks.has(id) || this.indexedStubs.has(id) || this.eI.has(id)
        this.tasks.delete(id); this.indexedStubs.delete(id); this.eI.delete(id)
        if (this.persistor.indexCache.remove(id)) indexChanged = true
        if (removed) {
          this.fM.delete(id)
          changedTaskIds.add(id)
          changed = true
        }
      }
    }
    const changedFiles: Array<{ entry: string; file: string; stamp: number }> = []
    for (let index = 0; index < jsonEntries.length; index += 24) {
      const stamps = await Promise.all(jsonEntries.slice(index, index + 24).map(async (entry) => {
        const file = path.join(this.paths.tasks, entry)
        return { entry, file, stamp: await mtimeOf(file) }
      }))
      for (const item of stamps) {
        if (item.stamp > (this.taskStamps.get(item.entry) ?? 0)) changedFiles.push(item)
      }
    }
    for (let index = 0; index < changedFiles.length; index += 12) {
      const loaded = await Promise.all(changedFiles.slice(index, index + 12).map(async ({ entry, file, stamp }) => {
        this.taskStamps.set(entry, stamp); this.tRC += 1
        return normalizeLoadedTask(await readJsonFile<unknown>(file))
      }))
      for (const external of loaded) {
        if (!external) continue
        const local = this.tasks.get(external.id)
        this.indexedStubs.delete(external.id)
        const fileStat = (() => { try { return statSync(path.join(this.paths.tasks, `${external.id}.json`)) } catch { return null } })()
        if (fileStat) {
          this.persistor.indexCache.upsert(external, fileStat.mtimeMs, fileStat.size, this.rM.get(external.id) ?? 0)
          indexChanged = true
        }
        if (!local) {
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
    if (indexChanged) this.persistor.indexCache.scheduleWrite()
    if (changed) { this.lC = null; this.setTaskRevisions(changedTaskIds, this.bus.increment()) }
  }

  listTasks(): TeamTask[] {
    if (this.lC) return this.lC
    const byId = new Map<string, TeamTask>()
    for (const task of this.tasks.values()) byId.set(task.id, task)
    for (const [id, entry] of this.indexedStubs) {
      if (!byId.has(id)) byId.set(id, projectTaskFromIndexEntry(entry))
    }
    if (this.eI.size) {
      for (const id of [...this.eI]) {
        if (byId.has(id) || this.indexedStubs.has(id)) continue
        try {
          const task = normalizeLoadedTask(JSON.parse(readFileSync(path.join(this.paths.tasks, `${id}.json`), "utf8")))
          if (!task) { this.eI.delete(id); continue }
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
    return this.tO(id)
  }

  removeTaskForArchive(id: string): void {
    this.cw()
    const timer = this.persistor.persistTimers.get(id)
    if (timer) clearTimeout(timer)
    this.persistor.persistTimers.delete(id); this.persistor.dirtyTaskIds.delete(id)
    this.tasks.delete(id); this.indexedStubs.delete(id); this.eI.delete(id)
    this.loadedLogs.delete(id); this.fM.delete(id); this.rM.delete(id)
    this.taskStamps.delete(`${id}.json`)
    this.lC = null
    this.persistor.indexCache.remove(id)
    this.persistor.indexCache.scheduleWrite()
    this.bus.increment()
  }

  restoreTaskFromArchive(task: TeamTask): void {
    this.cw()
    this.indexedStubs.delete(task.id); this.eI.delete(task.id)
    this.tasks.set(task.id, task); this.tR(task.id)
    this.tT(task.id)
    try {
      const info = statSync(path.join(this.paths.tasks, `${task.id}.json`))
      this.taskStamps.set(`${task.id}.json`, info.mtimeMs)
      this.persistor.indexCache.upsert(task, info.mtimeMs, info.size, this.rM.get(task.id) ?? 0)
    } catch { /* index stays updated on next persist */ }
    this.persistor.indexCache.scheduleWrite()
  }

  addTask(task: TeamTask): void {
    this.cw()
    this.loadedLogs.add(task.id)
    this.eI.delete(task.id)
    this.indexedStubs.delete(task.id)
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
    const task = this.tO(id)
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
    const task = this.tO(id)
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
    const task = this.tO(taskId)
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
