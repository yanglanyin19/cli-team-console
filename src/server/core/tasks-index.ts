/**
 * `<data>/tasks-index.json` v2 schema, validation, write-through cache and atomic
 * persistence (Layer 2 Core). v2 carries per-file mtime/size stamps so unchanged
 * terminal task bodies can be skipped on startup and projected as stubs.
 */
import { readFileSync, renameSync, statSync, writeFileSync, chmodSync, mkdirSync, unlinkSync } from "node:fs"
import { chmod } from "node:fs/promises"
import path from "node:path"
import type { TeamTask } from "../../shared/types.js"
import { isTerminalStatus } from "../store-codec.js"
import { atomicWriteText, formatError, isRecord } from "../util.js"

export function indexV2Enabled(): boolean {
  return process.env.CLI_TEAM_INDEX_V2 !== "0"
}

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
  fileMtimeMs: number
  fileSize: number
  origin?: "delegate" | "chat"
  resumeMode?: "native" | "context" | "none"
  error?: string
  resultTruncated?: boolean
  order?: number
  ownerPid?: number
  ownerStartTime?: string
}

export interface TasksIndex {
  version: 2
  dirMtimeMs: number
  entries: TasksIndexEntry[]
}

export type LiveFileStat = { mtimeMs: number; size: number }

export function tasksIndexPath(dataDir: string): string {
  return path.join(dataDir, "tasks-index.json")
}

export function buildTasksIndexEntry(
  task: TeamTask,
  taskRevision: number,
  fileMtimeMs: number | LiveFileStat = 0,
  fileSize = 0,
): TasksIndexEntry {
  const mtime = typeof fileMtimeMs === "object" ? fileMtimeMs.mtimeMs : fileMtimeMs
  const size = typeof fileMtimeMs === "object" ? fileMtimeMs.size : fileSize
  const extra = task as TeamTask & { resultTruncated?: boolean }
  return {
    id: task.id,
    runId: task.runId,
    ...(task.sessionId ? { sessionId: task.sessionId } : {}),
    providerId: task.providerId,
    providerName: task.providerName,
    title: task.title,
    mode: task.mode,
    model: task.model,
    status: task.status,
    createdAt: task.createdAt,
    ...(task.startedAt ? { startedAt: task.startedAt } : {}),
    ...(task.finishedAt ? { finishedAt: task.finishedAt } : {}),
    cwd: task.cwd,
    attempt: task.attempt,
    executionMode: task.executionMode,
    dependsOn: [...task.dependsOn],
    taskRevision,
    eventCount: task.events.length,
    lastSeq: task.events.at(-1)?.seq ?? 0,
    fileMtimeMs: mtime,
    fileSize: size,
    ...(task.origin ? { origin: task.origin } : {}),
    ...(task.resumeMode ? { resumeMode: task.resumeMode } : {}),
    ...(task.error ? { error: task.error } : {}),
    ...(extra.resultTruncated ? { resultTruncated: true } : {}),
    ...(task.order !== undefined ? { order: task.order } : {}),
    ...(task.ownerPid !== undefined ? { ownerPid: task.ownerPid } : {}),
    ...(task.ownerStartTime ? { ownerStartTime: task.ownerStartTime } : {}),
  }
}

/** Project an index stub into a lightweight TeamTask without reading task JSON. */
export function projectTaskFromIndexEntry(entry: TasksIndexEntry): TeamTask {
  const terminal = isTerminalStatus(entry.status as TeamTask["status"])
  const task: TeamTask = {
    id: entry.id,
    runId: entry.runId,
    ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
    providerId: entry.providerId,
    providerName: entry.providerName,
    title: entry.title,
    prompt: "",
    mode: entry.mode === "edit" ? "edit" : "read",
    model: entry.model,
    status: entry.status as TeamTask["status"],
    createdAt: entry.createdAt,
    ...(entry.startedAt ? { startedAt: entry.startedAt } : {}),
    ...(entry.finishedAt ? { finishedAt: entry.finishedAt } : {}),
    cwd: entry.cwd,
    resumeMode: entry.resumeMode ?? "none",
    skillIds: [],
    injectedSkills: [],
    events: [],
    progress: { phase: terminal ? "done" : entry.status === "queued" ? "queued" : "working", label: "" },
    dependsOn: [...entry.dependsOn],
    executionMode: (entry.executionMode || "standalone") as TeamTask["executionMode"],
    attempt: entry.attempt || 1,
    ...(entry.origin ? { origin: entry.origin } : {}),
    ...(entry.error ? { error: entry.error } : {}),
    ...(entry.resultTruncated ? { resultTruncated: true } : {}),
    ...(entry.order !== undefined ? { order: entry.order } : {}),
    ...(entry.ownerPid !== undefined ? { ownerPid: entry.ownerPid } : {}),
    ...(entry.ownerStartTime ? { ownerStartTime: entry.ownerStartTime } : {}),
  }
  return task
}

function lookupLiveStat(liveFileStats: Map<string, LiveFileStat>, id: string): LiveFileStat | undefined {
  return liveFileStats.get(`${id}.json`) ?? liveFileStats.get(id)
}

/** Pure v2 validation: version, exact file set, and per-file mtimeMs + size. */
export function isTasksIndexV2Valid(
  raw: unknown,
  liveFileStats: Map<string, LiveFileStat>,
): boolean {
  if (!isRecord(raw) || raw.version !== 2 || !Array.isArray(raw.entries)) return false
  if (raw.entries.length !== liveFileStats.size) return false
  const seenIds = new Set<string>()
  for (const entry of raw.entries) {
    if (!isRecord(entry) || typeof entry.id !== "string" || !entry.id) return false
    if (seenIds.has(entry.id)) return false
    seenIds.add(entry.id)
    if (typeof entry.fileMtimeMs !== "number" || !Number.isFinite(entry.fileMtimeMs)) return false
    if (typeof entry.fileSize !== "number" || !Number.isFinite(entry.fileSize)) return false
    const live = lookupLiveStat(liveFileStats, entry.id)
    if (!live || live.mtimeMs !== entry.fileMtimeMs || live.size !== entry.fileSize) return false
  }
  return true
}

export const isTasksIndexPayloadValid = isTasksIndexV2Valid

/** Synchronous load of `<data>/tasks-index.json`; null on missing/corrupt/wrong version. */
export function loadTasksIndex(dataDir: string): TasksIndex | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(tasksIndexPath(dataDir), "utf8"))
    if (!isRecord(parsed) || parsed.version !== 2 || !Array.isArray(parsed.entries)) return null
    for (const entry of parsed.entries) {
      if (!isRecord(entry) || typeof entry.id !== "string") return null
    }
    return parsed as unknown as TasksIndex
  } catch {
    return null
  }
}

export async function writeTasksIndex(
  dataDir: string,
  entries: readonly TasksIndexEntry[],
  dirMtimeMs = 0,
): Promise<void> {
  const index: TasksIndex = { version: 2, dirMtimeMs, entries: [...entries] }
  const file = tasksIndexPath(dataDir)
  try {
    await atomicWriteText(file, `${JSON.stringify(index)}\n`)
    await chmod(file, 0o600).catch(() => undefined)
  } catch (error) {
    process.stderr.write(`cli-team-console: cannot write tasks-index: ${formatError(error)}\n`)
  }
}

function writeTasksIndexSync(dataDir: string, entries: readonly TasksIndexEntry[], dirMtimeMs: number): void {
  const file = tasksIndexPath(dataDir)
  const tmp = `${file}.${process.pid}.index.tmp`
  const index: TasksIndex = { version: 2, dirMtimeMs, entries: [...entries] }
  try {
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(tmp, `${JSON.stringify(index)}\n`, { encoding: "utf8", mode: 0o600 })
    renameSync(tmp, file)
    chmodSync(file, 0o600)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* ignore */ }
    process.stderr.write(`cli-team-console: cannot sync write tasks-index: ${formatError(error)}\n`)
  }
}

/** Backward-compatible rebuild helper (stamps all entries with one revision). */
export async function rebuildTasksIndex(
  dataDir: string,
  dirMtimeMs: number,
  entries: Iterable<TasksIndexEntry>,
  taskRevision = 0,
): Promise<void> {
  const writeEntries = [...entries].map((entry) => ({ ...entry, taskRevision }))
  await writeTasksIndex(dataDir, writeEntries, dirMtimeMs)
}

/** Legacy boolean wrapper retained for callers of the old index API. */
export async function isTasksIndexValid(
  dataDir: string,
  ..._legacy: unknown[]
): Promise<boolean> {
  return loadTasksIndex(dataDir) !== null
}

/** In-memory v2 index mirror with debounced atomic write-through. */
export class TasksIndexCache {
  private readonly byId = new Map<string, TasksIndexEntry>()
  private timer: NodeJS.Timeout | null = null
  private chain: Promise<void> = Promise.resolve()
  private dirMtimeMs = 0
  private dirty = false

  constructor(private readonly dataDir: string) {}

  get size(): number { return this.byId.size }
  get(id: string): TasksIndexEntry | undefined { return this.byId.get(id) }
  entries(): TasksIndexEntry[] { return [...this.byId.values()] }

  replaceAll(entries: Iterable<TasksIndexEntry>, dirMtimeMs = 0): void {
    this.byId.clear()
    for (const entry of entries) this.byId.set(entry.id, entry)
    this.dirMtimeMs = dirMtimeMs
  }

  setEntry(entry: TasksIndexEntry): void {
    this.byId.set(entry.id, entry)
    this.dirty = true
  }

  upsert(task: TeamTask, mtimeMs: number, size: number, taskRevision = 0): void {
    this.byId.set(task.id, buildTasksIndexEntry(task, taskRevision, mtimeMs, size))
    this.dirty = true
  }

  remove(id: string): boolean {
    const removed = this.byId.delete(id)
    if (removed) this.dirty = true
    return removed
  }

  syncRevision(id: string, taskRevision: number): void {
    const entry = this.byId.get(id)
    if (entry) entry.taskRevision = taskRevision
  }

  private currentDirMtimeMs(): number {
    try { return statSync(path.join(this.dataDir, "tasks")).mtimeMs } catch { return this.dirMtimeMs }
  }

  scheduleWrite(delayMs = 120): void {
    if (!indexV2Enabled()) return
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush()
    }, delayMs)
    this.timer.unref?.()
  }

  async flush(force = false): Promise<void> {
    if (!indexV2Enabled()) return
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    const run = this.chain.then(async () => {
      if (!this.dirty && !force) return
      this.dirty = false
      const snapshot = this.entries()
      await writeTasksIndex(this.dataDir, snapshot, this.currentDirMtimeMs())
    })
    this.chain = run.catch(() => undefined)
    await run
  }

  flushSync(): void {
    if (!indexV2Enabled() || !this.dirty) return
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.dirty = false
    writeTasksIndexSync(this.dataDir, this.entries(), this.currentDirMtimeMs())
  }

  close(): void {
    try { this.flushSync() } catch { /* best effort */ }
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }
}
