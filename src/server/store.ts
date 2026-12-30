/**
 * Store facade: preserves the public Store API while delegating to the
 * Layer 2 Core modules (`core/{event-bus,config-store,session-store,
 * task-persistence,dir-watcher}.ts`).
 */
import { readdir, stat, unlink } from "node:fs/promises"
import path from "node:path"
import type { ProviderHealth, TaskEvent, TeamConfig, TeamRun, TeamTask, ThreadTurnRecord } from "../shared/types.js"
import { estimateTokens, parseContextWindowTokens } from "../shared/team-context.js"
import type { TaskUsageSummary } from "../shared/usage.js"
import { isPidAlive } from "./concurrency-guard.js"
import { ArchiveStore, ConfigStore, EventBus, foldThreadTurns as foldThreadTurnList, SessionStore, ThreadStore } from "./core/index.js"
import type { ArchivedTaskMeta, ArchiveListOptions, FoldThreadOptions, ThreadTurnInput } from "./core/index.js"
import { mtimeOf, tasksDirSignature } from "./core/task-persistence.js"
import { ensureServerDirs, serverPaths, type ServerPaths } from "./paths.js"
import { isThisProcess, processStartTime } from "./process-identity.js"
import {
  appendAuditJsonlRotating,
  AUDIT_LOG_MAX_BYTES,
  AUDIT_LOG_TAIL_BYTES,
  readAuditJsonlTail,
} from "./store-audit.js"
import {
  isTerminalStatus,
  MAX_STORED_RESULT_BYTES,
  normalizeRun,
  type PersistedTask,
} from "./store-codec.js"
import { boundEvent, MAX_EVENTS } from "./store-task-log.js"
import { StoreWriterLock, writerLockFileFor } from "./store-writer-lock.js"
import { atomicWriteJson, ev, formatError, isRecord, nowIso, readJsonFile } from "./util.js"

export { MAX_RESIDENT_TASKS, MAX_RESIDENT_TASKS as RESIDENT_TASK_LIMIT, type TasksIndex, type TasksIndexEntry } from "./core/session-store.js"
export type { PersistedTask, PublicTask, PublicTaskOptions } from "./store-codec.js"
export { COMPACT_PROMPT_CHARS, COMPACT_RESULT_CHARS, isTerminalStatus, MAX_STORED_RESULT_BYTES, publicTask } from "./store-codec.js"
export { appendAuditJsonlRotating, AUDIT_LOG_MAX_BYTES, AUDIT_LOG_TAIL_BYTES, auditArchivePath, readAuditJsonlTail } from "./store-audit.js"
export { boundEvent, MAX_EVENTS, TASK_LOG_TAIL_BYTES, WATCHDOG_SIGNAL_LOG_MAX_BYTES, DEFER_SIGNAL_MIN_INTERVAL_MS } from "./store-task-log.js"
const REFRESH_DEBOUNCE_MS = 250
type RunWithDeletedIds = TeamRun & { deletedIds?: string[] }

function normalizeStoredRun(raw: unknown): TeamRun | null {
  const run = normalizeRun(raw)
  if (!run) return null
  if (isRecord(raw) && Array.isArray(raw.deletedIds)) {
    ;(run as RunWithDeletedIds).deletedIds = raw.deletedIds.filter((id): id is string => typeof id === "string")
  }
  return run
}

export class Store {
  readonly paths: ServerPaths
  readonly epoch = `${process.pid}:${processStartTime()}`
  readonly bus = new EventBus()
  readonly cS: ConfigStore
  readonly session: SessionStore
  readonly threadStore: ThreadStore
  readonly archiveStore: ArchiveStore
  private archiveChain: Promise<unknown> = Promise.resolve()
  private readonly checkpointNotified = new Set<string>()
  runs: TeamRun[] = []
  health: Record<string, ProviderHealth> = {}
  private writerLock: StoreWriterLock
  private loaded = false
  private rS = 0
  private rP: Promise<void> | null = null
  private rA = 0
  private aQ: Promise<void> = Promise.resolve()

  constructor(paths: ServerPaths = serverPaths()) {
    this.paths = paths
    this.writerLock = new StoreWriterLock(writerLockFileFor(paths))
    this.cS = new ConfigStore({
      configFile: paths.config,
      assertWritable: () => this.assertWritable(),
    })
    this.session = new SessionStore({
      paths,
      bus: this.bus,
      assertWritable: () => this.assertWritable(),
      isReadOnly: () => this.writerLock.readOnlyMode,
      readOnlyReason: () => this.writerLock.readOnlyReason,
    })
    this.threadStore = new ThreadStore({
      threadsDir: paths.threads || path.join(paths.data, "threads"),
      assertWritable: () => this.assertWritable(),
    })
    this.archiveStore = new ArchiveStore(paths.data)
  }

  /** Compatibility accessor for diagnostics/tests inspecting loaded file stamps. */
  get taskStamps(): Map<string, number> { return this.session.taskStamps }
  private get rM(): boolean { return this.writerLock.readOnlyMode }
  private set rM(value: boolean) { this.writerLock.readOnlyMode = value }
  private get rW(): string | undefined { return this.writerLock.readOnlyReason }
  private set rW(value: string | undefined) { this.writerLock.readOnlyReason = value }
  private get hWL(): boolean { return this.writerLock.holdsWriterLock }
  private set hWL(value: boolean) { this.writerLock.holdsWriterLock = value }

  private async aWL(): Promise<void> { await this.writerLock.acquire() }
  isReadOnly(): boolean { return this.writerLock.readOnlyMode }
  markReadOnly(reason: string): void { this.writerLock.markReadOnly(reason) }
  isLoaded(): boolean { return this.loaded }
  readOnlyReasonText(): string | undefined { return this.rW }
  assertWritable(): void {
    if (this.rM) {
      throw new Error(`当前实例处于只读降级状态，禁止写入${this.rW ? `：${this.rW}` : ""}`)
    }
  }

  get revision(): number { return this.bus.revision }
  onRevision(listener: (revision: number) => void): () => void { return this.bus.subscribe(listener) }
  hasPendingEvent(): boolean { return this.session.ensureDirWatcher().hasPendingEvent() }
  bumpRevision(): void { this.bus.increment() }
  taskRevision(id: string): number { return this.session.taskRevision(id) }
  frozenPublicTask(task: TeamTask, eventLimit: number, compact: boolean): Readonly<TeamTask> {
    return this.session.frozenPublicTask(task, eventLimit, compact)
  }
  getResidentTaskCount(): number { return this.session.getResidentTaskCount() }
  getTaskReloadCount(): number { return this.session.getTaskReloadCount() }
  getTaskScanCount(): number { return this.session.getTaskScanCount() }
  getTasksIndexRebuildCount(): number { return this.session.getTasksIndexRebuildCount() }
  getTasksIndexHitCount(): number { return this.session.getTasksIndexHitCount() }

  close(): void { this.session.close() }
  shutdown(): void { this.close() }
  async releaseWriterLock(): Promise<void> {
    this.close()
    await this.writerLock.release()
  }

  protected async loadTasks(): Promise<void> { return this.session.loadTasks() }

  async init(): Promise<void> {
    if (this.loaded) return
    await ensureServerDirs(this.paths)
    this.session.ensureDirWatcher()
    const { exists, stamp: configStampAtRead, migrated } = await this.cS.load()
    this.config = this.cS.config
    // Acquire writer lock after config load, before recovering interrupted tasks.
    await this.aWL()
    const [rawRuns, rawHealth] = await Promise.all([
      readJsonFile<unknown>(this.paths.runs),
      readJsonFile<unknown>(this.paths.health),
    ])
    this.runs = Array.isArray(rawRuns) ? rawRuns.map(normalizeStoredRun).filter((run): run is TeamRun => !!run) : []
    this.health = isRecord(rawHealth) ? (rawHealth as Record<string, ProviderHealth>) : {}
    let healthPruned = false
    for (const key of Object.keys(this.health)) {
      if (!this.config.providers[key]) { delete this.health[key]; healthPruned = true }
    }
    if (healthPruned && !this.rM) await atomicWriteJson(this.paths.health, this.health)
    if (this.rM) await this.archiveStore.loadManifest()
    else await this.archiveStore.recoverPendingIntent()
    await Promise.all([
      this.loadTasks(),
      this.rM ? Promise.resolve() : this.cA(),
    ])
    this.session.tasksDirStamp = await tasksDirSignature(this.paths.tasks)
    this.session.lastFullDirScanAt = Date.now()
    // A read-only instance must never recover tasks owned by another process.
    if (!this.rM) {
      await this.rT()
      if (migrated || !exists) await this.cS.persist()
      else this.cS.markStamp(configStampAtRead)
    } else {
      this.cS.markStamp(configStampAtRead)
    }
    this.rS = await mtimeOf(this.paths.runs)
    if (!this.rM) this.rA = Date.now()
    this.loaded = true
  }

  /** Sweep orphaned Antigravity session settings older than 24h on startup. */
  private async cA(): Promise<void> {
    let entries: string[] = []
    try { entries = await readdir(this.paths.tmp) } catch { return }
    const cutoff = Date.now() - 24 * 60 * 60 * 1000
    for (const name of entries) {
      if (!/^agy-settings-.*\.json$/.test(name)) continue
      const file = path.join(this.paths.tmp, name)
      try {
        if ((await stat(file)).mtimeMs < cutoff) await unlink(file).catch(() => undefined)
      } catch { /* ignore single-file sweep failures */ }
    }
  }

  private async rT(): Promise<void> {
    const recoveredIds: string[] = []
    // Only inspect active tasks: never hydrate terminal Index v2 stubs here.
    for (const id of this.session.activeTaskIdsForRecovery()) {
      const task = this.getTask(id)
      if (!task || !["running", "queued", "waiting_approval"].includes(task.status)) continue
      if (
        typeof task.ownerPid === "number" && typeof task.ownerStartTime === "string" &&
        !isThisProcess(task.ownerPid, task.ownerStartTime) && isPidAlive(task.ownerPid)
      ) continue
      const at = nowIso()
      task.status = "interrupted"
      task.finishedAt = at
      task.error = "MCP Server 重启，任务已中断（不会自动恢复）"
      task.progress = { phase: "done", label: "已中断" }
      const event = boundEvent({
        seq: (task.events.at(-1)?.seq ?? 0) + 1,
        at, type: "error", role: "system", text: task.error,
        data: { recoveredOnStartup: true },
      })
      task.events = [...task.events, event].slice(-MAX_EVENTS)
      await this.session.appendLog(task.id, event)
      await this.session.persistor.persistNow(task.id)
      recoveredIds.push(task.id)
    }
    if (recoveredIds.length) {
      this.rR()
      await this.sR()
      this.session.setTaskRevisions(recoveredIds, this.bus.increment())
    }
  }

  /** Accepts `refreshFromDisk(true)` or `refreshFromDisk({ force: true })`. */
  async refreshFromDisk(options?: boolean | { force?: boolean }): Promise<void> {
    if (!this.loaded) return
    this.session.ensureDirWatcher()
    if (this.rP) return this.rP
    const force = typeof options === "boolean" ? options : options?.force === true
    if (!force && Date.now() - this.rA < REFRESH_DEBOUNCE_MS) return
    this.rP = this.dR().finally(() => {
      this.rA = Date.now()
      this.rP = null
    })
    return this.rP
  }

  private async dR(): Promise<void> {
    let changed = await this.cS.refresh()
    this.config = this.cS.config
    const runsStamp = await mtimeOf(this.paths.runs)
    if (runsStamp > this.rS) {
      const rawRuns = await readJsonFile<unknown>(this.paths.runs)
      if (Array.isArray(rawRuns)) {
        const merged = new Map(this.runs.map((run) => [run.id, run]))
        for (const run of rawRuns.map(normalizeStoredRun).filter((item): item is TeamRun => !!item)) merged.set(run.id, run)
        this.runs = [...merged.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        this.rS = runsStamp
        changed = true
      }
    }
    const canIdleSkip = !this.rM && this.hWL && !!this.session.ensureDirWatcher()
    await this.session.refreshTasks(changed, canIdleSkip)
  }

  get config(): TeamConfig { return this.cS.config }
  set config(value: TeamConfig) { this.cS.config = value }
  getConfig(): TeamConfig { return this.cS.getConfig() }
  async setConfig(next: TeamConfig): Promise<TeamConfig> {
    this.assertWritable()
    this.bus.increment()
    return this.cS.setConfig(next)
  }
  async patchConfig(patch: unknown): Promise<TeamConfig> {
    this.assertWritable()
    this.bus.increment()
    return this.cS.patchConfig(patch)
  }

  listTasks(): TeamTask[] { return this.session.listTasks() }
  getTask(id: string): TeamTask | undefined { return this.session.getTask(id) }
  addTask(task: TeamTask): void { this.session.addTask(task) }
  async updateTask(id: string, mutator: (task: TeamTask) => void, immediate = false): Promise<TeamTask | undefined> {
    return this.session.updateTask(id, mutator, immediate)
  }
  updateTaskUsageDebounced(id: string, usage: TaskUsageSummary): void {
    this.session.updateTaskUsageDebounced(id, usage)
    this.checkContextCheckpoint(id)
  }

  /** Append one turn to `<data>/threads/<threadId>.jsonl` (writer-fenced, 0o600). */
  async appendThreadTurn(turn: ThreadTurnInput): Promise<ThreadTurnRecord> {
    this.assertWritable()
    const record = await this.threadStore.appendThreadTurn(turn, () => this.assertWritable())
    if (record.kind === "checkpoint" && record.taskId) {
      const taskId = record.taskId
      for (const key of [...this.checkpointNotified]) if (key.startsWith(`${taskId}:`)) this.checkpointNotified.delete(key)
      const current = this.session.getTask(taskId)
      if (current?.checkpointDue) {
        await this.updateTask(taskId, (task) => { task.checkpointDue = undefined }, false).catch(() => undefined)
      }
    }
    return record
  }

  /** Read thread turns tolerantly; never rewrites/truncates files (safe in read-only mode). */
  async readThreadTurns(threadId: string, options?: number | { limit?: number }): Promise<ThreadTurnRecord[]> { return this.threadStore.readThreadTurns(threadId, options) }

  foldThreadTurns(turns: readonly ThreadTurnRecord[], options?: FoldThreadOptions): ThreadTurnRecord[]
  foldThreadTurns(threadId: string, options?: FoldThreadOptions): Promise<ThreadTurnRecord[]>
  foldThreadTurns(
    target: readonly ThreadTurnRecord[] | string,
    options?: FoldThreadOptions,
  ): ThreadTurnRecord[] | Promise<ThreadTurnRecord[]> {
    if (Array.isArray(target)) return foldThreadTurnList(target, options)
    return this.threadStore.foldThreadTurns(String(target), { ...options, assertWritable: () => this.assertWritable() })
  }

  /**
   * 80% context-watermark check (same warn threshold as computeContextBudgetBar, OD-01).
   * Zero implicit LLM: records `task.checkpointDue` and emits `thread_checkpoint_due` once per attempt.
   */
  checkContextCheckpoint(
    taskId: string,
    context?: { used?: number; size?: number; tokens?: number; threadTokens?: number; threadText?: string; maxTokens?: number },
  ): { ratio: number; tokens: number; maxTokens: number } | undefined {
    if (this.isReadOnly()) return undefined
    const task = this.session.getTask(taskId)
    if (!task) return undefined
    const providerWindow = this.config.providers[task.providerId]?.contextWindow
    const pos = (value: unknown): number | undefined =>
      typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
    const maxTokens = pos(context?.maxTokens) ?? pos(context?.size) ?? pos(task.modelSnapshot?.contextMax) ??
      parseContextWindowTokens(task.contextWindow) ?? parseContextWindowTokens(providerWindow)
    if (!maxTokens) return undefined
    const usage = task.usage
    const usageTokens = usage && usage.status !== "unreported"
      ? usage.input + usage.cacheRead + usage.cacheCreation + usage.output
      : undefined
    const directTokens = (typeof context?.tokens === "number" && Number.isFinite(context.tokens) && context.tokens >= 0)
      ? context.tokens
      : (typeof context?.used === "number" && Number.isFinite(context.used) && context.used >= 0 ? context.used : undefined)
    const tokens = directTokens ?? usageTokens ?? (typeof context?.threadTokens === "number" ? context.threadTokens : (typeof context?.threadText === "string" ? estimateTokens(context.threadText) : undefined))
    if (tokens === undefined || tokens < 0) return undefined
    const ratio = tokens / maxTokens
    if (ratio < 0.8) return undefined
    const due = { ratio, tokens, maxTokens }
    task.checkpointDue = due
    void this.updateTask(taskId, (current) => { current.checkpointDue = due }).catch(() => undefined)
    const key = `${taskId}:${task.attempt ?? 1}`
    if (!this.checkpointNotified.has(key)) {
      this.checkpointNotified.add(key)
      this.appendEvent(taskId, ev("status", "system", "上下文水位达到 80%，可点击生成检查点摘要", {
        kind: "thread_checkpoint_due",
        ratio,
        tokens,
        maxTokens,
      }))
    }
    return due
  }
  appendEvent(taskId: string, event: Omit<TaskEvent, "seq" | "at"> & { at?: string }): TaskEvent | undefined { return this.session.appendEvent(taskId, event) }
  ensureTaskLogLoaded(taskId: string): Promise<TeamTask | undefined> { return this.session.ensureTaskLogLoaded(taskId) }
  async flushTask(id: string): Promise<void> { await this.session.flushTask(id) }
  async flushAll(): Promise<void> { await this.session.flushAll() }

  // --- M2 reversible session archive (never touches audit/approvals.jsonl or thread JSONL) ---
  getArchivedTaskMeta(taskId: string): ArchivedTaskMeta | undefined { return this.archiveStore.getMeta(taskId) }
  listArchivedSessions(options: ArchiveListOptions = {}): ArchivedTaskMeta[] { return this.archiveStore.listMeta(options) }
  archivedSessionCount(): number { return this.archiveStore.count() }

  private assertArchiveEnabled(): void {
    if (process.env.CLI_TEAM_SESSION_ARCHIVE === "0") throw new Error("会话归档已禁用（CLI_TEAM_SESSION_ARCHIVE=0）")
  }

  private serializeArchive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.archiveChain.then(work, work)
    this.archiveChain = next.then(() => undefined, () => undefined)
    return next
  }

  private async updateRunTombstone(runId: string, taskId: string, archived: boolean): Promise<void> {
    const run = this.getRun(runId) as RunWithDeletedIds | undefined
    if (!run) return
    const prev = Array.isArray(run.deletedIds) ? run.deletedIds : []
    const next = archived ? [...new Set([...prev, taskId])] : prev.filter((id) => id !== taskId)
    if (next.length === prev.length && next.every((id, i) => id === prev[i])) return
    run.deletedIds = next
    await atomicWriteJson(this.paths.runs, this.runs)
    this.rS = await mtimeOf(this.paths.runs)
    this.bus.increment()
  }

  async archiveSession(taskId: string): Promise<ArchivedTaskMeta> {
    this.assertArchiveEnabled()
    this.assertWritable()
    return this.serializeArchive(async () => {
      const existingMeta = this.archiveStore.getMeta(taskId)
      const task = this.getTask(taskId)
      if (!task) {
        if (existingMeta) return existingMeta
        throw new Error(`任务不存在: ${taskId}`)
      }
      if (["running", "queued", "waiting_approval"].includes(task.status)) {
        throw new Error(`任务处于活跃状态（${task.status}），禁止归档`)
      }
      await this.session.flushTask(taskId)
      const taskFile = path.join(this.paths.tasks, `${taskId}.json`)
      await this.archiveStore.writeIntent({ action: "archive", taskId, taskFile })
      try {
        const meta = await this.archiveStore.archiveTaskFile(task, taskFile)
        await this.updateRunTombstone(task.runId, taskId, true)
        this.session.removeTaskForArchive(taskId)
        await this.archiveStore.clearIntent()
        return meta
      } catch (error) {
        await this.archiveStore.recoverPendingIntent().catch(() => undefined)
        throw error
      }
    })
  }

  async unarchiveSession(taskId: string): Promise<TeamTask> {
    this.assertArchiveEnabled()
    this.assertWritable()
    return this.serializeArchive(async () => {
      const meta = this.archiveStore.getMeta(taskId)
      if (!meta) {
        const existing = this.getTask(taskId)
        if (existing) return existing
        throw new Error(`归档任务不存在: ${taskId}`)
      }
      const destFile = path.join(this.paths.tasks, `${taskId}.json`)
      await this.archiveStore.writeIntent({ action: "unarchive", taskId, taskFile: destFile })
      try {
        const task = await this.archiveStore.unarchiveTaskFile(taskId, destFile)
        await this.updateRunTombstone(task.runId || meta.runId, taskId, false)
        this.session.restoreTaskFromArchive(task)
        await this.archiveStore.clearIntent()
        return task
      } catch (error) {
        await this.archiveStore.recoverPendingIntent().catch(() => undefined)
        throw error
      }
    })
  }
  flushAllSync(): void { this.session.flushAllSync() }
  appendWatchdogSignal(record: Record<string, unknown>): Promise<void> { return this.session.appendWatchdogSignal(record) }

  addRun(run: TeamRun): void {
    this.assertWritable()
    this.runs.push(run)
    this.bus.increment()
    void this.sR()
  }
  getRun(id: string): TeamRun | undefined { return this.runs.find((run) => run.id === id) }
  tasksForRun(runId: string): TeamTask[] { return this.listTasks().filter((task) => task.runId === runId) }
  uR(id: string, mutator: (run: TeamRun) => void): void {
    this.assertWritable()
    const run = this.getRun(id)
    if (!run) return
    mutator(run)
    this.bus.increment()
    void this.sR()
  }
  recomputeRunStatus(runId: string): void {
    const tasks = this.tasksForRun(runId)
    if (!tasks.length) return
    let status: TeamRun["status"] = "completed"
    if (tasks.some((task) => ["running", "queued", "waiting_approval"].includes(task.status))) status = "running"
    else if (tasks.some((task) => ["failed", "interrupted", "blocked_by_upstream"].includes(task.status))) status = "failed"
    else if (tasks.every((task) => task.status === "cancelled")) status = "cancelled"
    this.uR(runId, (run) => { run.status = status })
  }
  private rR(): void {
    for (const run of this.runs) {
      const tasks = this.tasksForRun(run.id)
      if (!tasks.length) continue
      if (tasks.some((task) => task.status === "running" || task.status === "queued")) run.status = "running"
      else if (tasks.some((task) => ["failed", "interrupted", "blocked_by_upstream"].includes(task.status))) run.status = "failed"
      else if (tasks.every((task) => task.status === "cancelled")) run.status = "cancelled"
      else run.status = "completed"
    }
  }
  private async sR(): Promise<void> {
    try {
      await atomicWriteJson(this.paths.runs, this.runs)
      this.rS = await mtimeOf(this.paths.runs)
    } catch (error) {
      process.stderr.write(`cli-team-console: cannot persist runs: ${formatError(error)}\n`)
    }
  }

  sH(health: Record<string, ProviderHealth>): void {
    this.health = health
    this.bus.increment()
    void atomicWriteJson(this.paths.health, health).catch((error) => {
      process.stderr.write(`cli-team-console: cannot persist health: ${formatError(error)}\n`)
    })
  }
  updateHealth(providerId: string, health: ProviderHealth): ProviderHealth {
    this.health[providerId] = health
    this.bus.increment()
    void atomicWriteJson(this.paths.health, this.health).catch((error) => {
      process.stderr.write(`cli-team-console: cannot persist health: ${formatError(error)}\n`)
    })
    return health
  }

  private aF(): string {
    return this.paths.approvalAudit || path.join(this.paths.data, "audit", "approvals.jsonl")
  }
  /** Serialized, awaited audit writes: a failed audit must reject to the caller. */
  async appendApprovalAudit(record: Record<string, unknown>): Promise<void> {
    const line = `${JSON.stringify(record)}\n`
    const write = this.aQ.then(() =>
      appendAuditJsonlRotating(this.aF(), line, AUDIT_LOG_MAX_BYTES))
    this.aQ = write.catch(() => undefined)
    await write
  }
  async listApprovalAudits(limit = 200): Promise<Array<Record<string, unknown>>> {
    if (limit <= 0) return []
    let text: string
    try { text = await readAuditJsonlTail(this.aF(), AUDIT_LOG_TAIL_BYTES) } catch { return [] }
    const records: Array<Record<string, unknown>> = []
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const parsed: unknown = JSON.parse(line)
        if (isRecord(parsed)) records.push(parsed)
      } catch { /* ignore truncated trailing lines */ }
    }
    return records.slice(-limit)
  }
}
