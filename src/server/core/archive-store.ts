/**
 * Reversible session archive storage (M2, Layer 2 Core).
 *
 * Layout under `<data>/archive/`:
 *   - `intent.json`             crash-recovery journal (atomic, 0o600)
 *   - `manifest.json`           archived task metadata index (atomic, 0o600)
 *   - `tasks/<taskId>.json`     full archived task body (atomic, 0o600)
 *
 * Red line: `<data>/audit/approvals.jsonl` is never read for mutation, rewritten
 * or deleted by archive operations. Thread JSONL files are also retained.
 */
import { readFileSync } from "node:fs"
import { access, chmod, mkdir, readFile, rm, unlink } from "node:fs/promises"
import path from "node:path"
import type { TeamRun, TeamTask } from "../../shared/types.js"
import { atomicWriteText, isRecord, nowIso } from "../util.js"
import { normalizeTask } from "../store-codec.js"

export interface ArchivedTaskMeta {
  id: string
  runId: string
  sessionId?: string
  providerId: string
  providerName: string
  title: string
  cwd: string
  status: string
  createdAt: string
  finishedAt?: string
  archivedAt: string
  threadId?: string
}

export interface ArchiveManifest {
  version: 1
  entries: ArchivedTaskMeta[]
}

export interface ArchiveIntent {
  action: "archive" | "unarchive"
  taskId: string
  /** Absolute active task file path; defaults to `<data>/tasks/<taskId>.json`. */
  taskFile?: string
  startedAt?: string
}

export interface ArchiveListOptions {
  limit?: number
  offset?: number
}

export type RunWithDeletedIds = TeamRun & { deletedIds?: string[] }

async function writeJsonPrivate(file: string, value: unknown): Promise<void> {
  await atomicWriteText(file, `${JSON.stringify(value, null, 2)}\n`)
  await chmod(file, 0o600).catch(() => undefined)
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}

async function readJsonSafe(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as unknown
  } catch {
    return null
  }
}

function parseMeta(raw: unknown): ArchivedTaskMeta | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.runId !== "string") return null
  if (typeof raw.title !== "string" || typeof raw.cwd !== "string" || typeof raw.status !== "string") return null
  return {
    id: raw.id,
    runId: raw.runId,
    ...(typeof raw.sessionId === "string" ? { sessionId: raw.sessionId } : {}),
    providerId: typeof raw.providerId === "string" ? raw.providerId : "",
    providerName: typeof raw.providerName === "string" ? raw.providerName : "",
    title: raw.title,
    cwd: raw.cwd,
    status: raw.status,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : nowIso(),
    ...(typeof raw.finishedAt === "string" ? { finishedAt: raw.finishedAt } : {}),
    archivedAt: typeof raw.archivedAt === "string" ? raw.archivedAt : nowIso(),
    ...(typeof raw.threadId === "string" ? { threadId: raw.threadId } : {}),
  }
}

function sortMetas(metas: Iterable<ArchivedTaskMeta>): ArchivedTaskMeta[] {
  return [...metas].sort((a, b) =>
    b.archivedAt.localeCompare(a.archivedAt) || b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id),
  )
}

function buildMeta(task: TeamTask, archivedAt = nowIso()): ArchivedTaskMeta {
  return parseMeta({
    id: task.id,
    runId: task.runId,
    ...(task.sessionId ? { sessionId: task.sessionId } : {}),
    providerId: task.providerId,
    providerName: task.providerName,
    title: task.title,
    cwd: task.cwd,
    status: task.status,
    createdAt: task.createdAt,
    ...(task.finishedAt ? { finishedAt: task.finishedAt } : {}),
    archivedAt,
    ...(task.threadId ? { threadId: task.threadId } : {}),
  }) as ArchivedTaskMeta
}

function normalizeArchivedTask(raw: unknown): TeamTask | null {
  const task = normalizeTask(raw)
  if (!task || !isRecord(raw)) return task
  if (typeof raw.threadId === "string") task.threadId = raw.threadId
  if (raw.origin === "delegate" || raw.origin === "chat") task.origin = raw.origin
  if (typeof raw.resultTruncated === "boolean") task.resultTruncated = raw.resultTruncated
  return task
}

export class ArchiveStore {
  readonly dataDir: string
  readonly archiveDir: string
  readonly tasksDir: string
  readonly manifestFile: string
  readonly intentFile: string
  private metaById: Map<string, ArchivedTaskMeta> | null = null

  constructor(input: string | { dataDir: string }) {
    this.dataDir = typeof input === "string" ? input : input.dataDir
    this.archiveDir = path.join(this.dataDir, "archive")
    this.tasksDir = path.join(this.archiveDir, "tasks")
    this.manifestFile = path.join(this.archiveDir, "manifest.json")
    this.intentFile = path.join(this.archiveDir, "intent.json")
  }

  private activeTaskFile(taskId: string): string {
    return path.join(this.dataDir, "tasks", `${taskId}.json`)
  }

  private archiveTaskPath(taskId: string): string {
    return path.join(this.tasksDir, `${taskId}.json`)
  }

  private applyManifestList(list: ArchivedTaskMeta[]): void {
    this.metaById = new Map(list.map((meta) => [meta.id, meta]))
  }

  private ensureLoadedSync(): Map<string, ArchivedTaskMeta> {
    if (this.metaById) return this.metaById
    let list: ArchivedTaskMeta[] = []
    try {
      const parsed = JSON.parse(readFileSync(this.manifestFile, "utf8")) as unknown
      const rawEntries = Array.isArray(parsed) ? parsed : isRecord(parsed) && Array.isArray(parsed.entries) ? parsed.entries : []
      for (const item of rawEntries) {
        const meta = parseMeta(item)
        if (meta) list.push(meta)
      }
    } catch {
      list = []
    }
    this.metaById = new Map(list.map((meta) => [meta.id, meta]))
    return this.metaById
  }

  async loadManifest(): Promise<ArchiveManifest> {
    const raw = await readJsonSafe(this.manifestFile)
    const rawEntries = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.entries) ? raw.entries : []
    const list: ArchivedTaskMeta[] = []
    for (const item of rawEntries) {
      const meta = parseMeta(item)
      if (meta) list.push(meta)
    }
    this.applyManifestList(list)
    return { version: 1, entries: sortMetas(this.metaById!.values()) }
  }

  private async persistManifest(): Promise<void> {
    const cache = this.ensureLoadedSync()
    await writeJsonPrivate(this.manifestFile, { version: 1, entries: sortMetas(cache.values()) })
  }

  getMeta(taskId: string): ArchivedTaskMeta | undefined {
    return this.ensureLoadedSync().get(taskId)
  }

  listMeta(options: ArchiveListOptions = {}): ArchivedTaskMeta[] {
    const all = sortMetas(this.ensureLoadedSync().values())
    const offset = Math.max(0, Math.floor(options.offset ?? 0))
    const limit = options.limit === undefined ? undefined : Math.max(0, Math.min(200, Math.floor(options.limit)))
    return limit === undefined ? all.slice(offset) : all.slice(offset, offset + limit)
  }

  count(): number {
    return this.ensureLoadedSync().size
  }

  async writeIntent(intent: ArchiveIntent): Promise<void> {
    if ((intent.action !== "archive" && intent.action !== "unarchive") || !intent.taskId) {
      throw new Error("非法归档事务 intent")
    }
    await writeJsonPrivate(this.intentFile, { ...intent, startedAt: intent.startedAt ?? nowIso() })
  }

  async clearIntent(): Promise<void> {
    await rm(this.intentFile, { force: true })
  }

  async readIntent(): Promise<ArchiveIntent | null> {
    const raw = await readJsonSafe(this.intentFile)
    if (!isRecord(raw)) return null
    if (raw.action !== "archive" && raw.action !== "unarchive") return null
    if (typeof raw.taskId !== "string" || !raw.taskId) return null
    return {
      action: raw.action,
      taskId: raw.taskId,
      ...(typeof raw.taskFile === "string" ? { taskFile: raw.taskFile } : {}),
      ...(typeof raw.startedAt === "string" ? { startedAt: raw.startedAt } : {}),
    }
  }

  async archiveTaskFile(task: TeamTask, srcTaskFile: string): Promise<ArchivedTaskMeta> {
    if (!task?.id || task.id !== task.id.trim()) throw new Error("非法任务 ID")
    await mkdir(this.tasksDir, { recursive: true })
    await writeJsonPrivate(this.archiveTaskPath(task.id), task)
    const cache = this.ensureLoadedSync()
    const meta = buildMeta(task)
    cache.set(task.id, meta)
    await this.persistManifest()
    await unlink(srcTaskFile).catch((error: NodeJS.ErrnoException) => {
      if (error?.code !== "ENOENT") throw error
    })
    return meta
  }

  async unarchiveTaskFile(taskId: string, destTaskFile: string): Promise<TeamTask> {
    const archivePath = this.archiveTaskPath(taskId)
    const raw = await readJsonSafe(archivePath)
    const task = normalizeArchivedTask(raw)
    if (!task) throw new Error(`归档任务不存在或已损坏: ${taskId}`)
    await writeJsonPrivate(destTaskFile, raw)
    const cache = this.ensureLoadedSync()
    cache.delete(taskId)
    await this.persistManifest()
    await unlink(archivePath).catch(() => undefined)
    return task
  }

  /** Update `deletedIds` tombstones in runs.json during crash recovery. */
  private async reconcileRunTombstone(taskId: string, runId: string | undefined, archived: boolean): Promise<void> {
    const runsFile = path.join(this.dataDir, "runs.json")
    const rawRuns = await readJsonSafe(runsFile)
    if (!Array.isArray(rawRuns)) return
    let changed = false
    for (const item of rawRuns) {
      if (!isRecord(item) || typeof item.id !== "string") continue
      const taskIds = Array.isArray(item.taskIds) ? item.taskIds : []
      if (runId && item.id !== runId) continue
      if (!runId && !taskIds.includes(taskId)) continue
      const prev = Array.isArray(item.deletedIds) ? item.deletedIds.filter((id): id is string => typeof id === "string") : []
      const next = archived ? [...new Set([...prev, taskId])] : prev.filter((id) => id !== taskId)
      if (next.length !== prev.length || next.some((id, index) => id !== prev[index])) {
        item.deletedIds = next
        changed = true
      }
    }
    if (changed) await writeJsonPrivate(runsFile, rawRuns)
  }

  /**
   * Startup recovery for an interrupted archive/unarchive (writer instance only).
   * Guarantees a task is never simultaneously live + archived (nor lost from both),
   * reconciles `runs.json` tombstones with the surviving location and clears intent.
   */
  async recoverPendingIntent(): Promise<boolean> {
    await this.loadManifest()
    if (!(await fileExists(this.intentFile))) return false
    const intent = await this.readIntent()
    if (!intent) {
      // Unparseable journal cannot be replayed; keep legacy cleanup behavior.
      await this.clearIntent()
      return true
    }
    try {
      const activeFile = intent.taskFile ?? this.activeTaskFile(intent.taskId)
      const archiveFile = this.archiveTaskPath(intent.taskId)
      const activeExists = await fileExists(activeFile)
      const archiveExists = await fileExists(archiveFile)
      const cache = this.ensureLoadedSync()

      const priorRunId = cache.get(intent.taskId)?.runId
      if (intent.action === "archive") {
        if (!activeExists && archiveExists) {
          // Active removed: finish metadata + tombstone so archive is consistent.
          const raw = await readJsonSafe(archiveFile)
          const task = isRecord(raw) ? normalizeArchivedTask(raw) : null
          const meta = cache.get(intent.taskId) ?? (task ? buildMeta(task) : null)
          if (meta && !cache.has(intent.taskId)) {
            cache.set(intent.taskId, meta)
            await this.persistManifest()
          }
          await this.reconcileRunTombstone(intent.taskId, meta?.runId, true)
        } else {
          // Active still present (or nothing archived): roll back partial copy.
          cache.delete(intent.taskId)
          await this.persistManifest()
          await rm(archiveFile, { force: true })
          await this.reconcileRunTombstone(intent.taskId, priorRunId, false)
        }
      } else if (activeExists) {
        // Restored copy landed: finish removing archive metadata + copy + tombstone.
        const meta = cache.get(intent.taskId)
        cache.delete(intent.taskId)
        await this.persistManifest()
        await rm(archiveFile, { force: true })
        await this.reconcileRunTombstone(intent.taskId, meta?.runId, false)
      } else if (archiveExists) {
        // Restore never landed: roll back to archived state.
        const task = normalizeArchivedTask(await readJsonSafe(archiveFile))
        if (task && !cache.has(intent.taskId)) {
          cache.set(intent.taskId, buildMeta(task))
          await this.persistManifest()
        }
        await this.reconcileRunTombstone(intent.taskId, cache.get(intent.taskId)?.runId, true)
      }
      // Only clear the journal after every idempotent recovery step succeeded.
      await this.clearIntent()
      return true
    } catch (error) {
      // Keep intent.json on disk so the next startup can retry recovery.
      process.stderr.write(`cli-team-console: archive intent recovery failed, keeping intent.json for retry: ${(error as Error)?.message ?? String(error)}\n`)
      throw error
    }
  }
}
