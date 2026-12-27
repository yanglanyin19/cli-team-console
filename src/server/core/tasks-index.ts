/**
 * `<data>/tasks-index.json` schema, validation, atomic write and rebuild helpers
 * (Layer 2 Core). Pure validation is separated from IO for direct unit testing.
 */
import path from "node:path"
import type { TeamTask } from "../../shared/types.js"
import { atomicWriteText, formatError, isRecord, readJsonFile } from "../util.js"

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

export function tasksIndexPath(dataDir: string): string {
  return path.join(dataDir, "tasks-index.json")
}

export function buildTasksIndexEntry(task: TeamTask, taskRevision: number): TasksIndexEntry {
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

/** Pure check: index payload matches version, dirMtimeMs and exact live `.json` filename set. */
export function isTasksIndexPayloadValid(
  raw: unknown,
  jsonEntries: readonly string[],
  dirMtimeMs: number,
): boolean {
  if (!isRecord(raw) || raw.version !== 1 || raw.dirMtimeMs !== dirMtimeMs) return false
  if (!Array.isArray(raw.entries) || raw.entries.length !== jsonEntries.length) return false
  const indexedFiles = new Set<string>()
  for (const entry of raw.entries) {
    if (!isRecord(entry) || typeof entry.id !== "string") return false
    indexedFiles.add(`${entry.id}.json`)
  }
  return indexedFiles.size === jsonEntries.length && jsonEntries.every((name) => indexedFiles.has(name))
}

/** Validate `<data>/tasks-index.json` against the live `tasks/` filename set. */
export async function isTasksIndexValid(
  dataDir: string,
  jsonEntries: readonly string[],
  dirMtimeMs: number,
): Promise<boolean> {
  return isTasksIndexPayloadValid(await readJsonFile<unknown>(tasksIndexPath(dataDir)), jsonEntries, dirMtimeMs)
}

export async function writeTasksIndex(
  dataDir: string,
  dirMtimeMs: number,
  entries: readonly TasksIndexEntry[],
): Promise<void> {
  const index: TasksIndex = { version: 1, dirMtimeMs, entries: [...entries] }
  try {
    await atomicWriteText(tasksIndexPath(dataDir), `${JSON.stringify(index)}\n`)
  } catch (error) {
    process.stderr.write(`cli-team-console: cannot write tasks-index: ${formatError(error)}\n`)
  }
}

/** Rebuild `tasks-index.json` from scanned entries, stamping them with the startup epoch revision. */
export async function rebuildTasksIndex(
  dataDir: string,
  dirMtimeMs: number,
  entries: Iterable<TasksIndexEntry>,
  taskRevision: number,
): Promise<void> {
  const writeEntries = [...entries].map((entry) => ({ ...entry, taskRevision }))
  await writeTasksIndex(dataDir, dirMtimeMs, writeEntries)
}
