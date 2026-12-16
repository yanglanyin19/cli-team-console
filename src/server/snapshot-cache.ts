/**
 * 0.21.0 first-screen disk snapshot cache.
 *
 * After a snapshot is built, a compact copy (last 100 tasks, last 20 events
 * each) is persisted atomically to <data>/snapshot-cache.json. On the next
 * start the server can hand this cached snapshot to the UI immediately while
 * the store finishes loading and health/model probes refresh in background.
 * Cache read failures are silent and fall back to the full snapshot path.
 */
import { readFile, stat } from "node:fs/promises"
import path from "node:path"
import type { TeamSnapshot } from "../shared/types.js"
import { isRecord, nowIso, readJsonFile } from "./util.js"

export interface CachedSnapshot {
  version: 1
  savedAt: string
  revision: number
  snapshot: TeamSnapshot
}

const saveTimers = new Map<string, NodeJS.Timeout>()
const saveQueues = new Map<string, Promise<void>>()
const pendingSnapshots = new Map<string, TeamSnapshot>()

export function snapshotCacheFile(paths: { data: string }): string {
  return path.join(paths.data, "snapshot-cache.json")
}

function compactSnapshot(snapshot: TeamSnapshot): TeamSnapshot {
  const tasks = (snapshot.tasks ?? []).slice(-100).map((task) => ({
    ...task,
    events: (task.events ?? []).slice(-20),
  }))
  const { _perf: _dropPerf, currentSessionId: _dropSession, ...rest } = snapshot
  void _dropPerf
  void _dropSession
  return { ...rest, tasks } as TeamSnapshot
}

/** Persist a snapshot copy (debounced). Failures never throw. */
export function saveSnapshotCache(paths: { data: string }, snapshot: TeamSnapshot, immediate = false): void {
  const file = snapshotCacheFile(paths)
  pendingSnapshots.set(file, snapshot)
  if (immediate) {
    for (const timer of [saveTimers.get(file)]) if (timer) clearTimeout(timer)
    saveTimers.delete(file)
    void flushSnapshotCache(paths)
    return
  }
  if (saveTimers.has(file)) return
  const timer = setTimeout(() => {
    saveTimers.delete(file)
    void flushSnapshotCache(paths)
  }, 350)
  timer.unref?.()
  saveTimers.set(file, timer)
}

export async function flushSnapshotCache(paths: { data: string }): Promise<void> {
  const file = snapshotCacheFile(paths)
  const snapshot = pendingSnapshots.get(file)
  if (!snapshot) return
  pendingSnapshots.delete(file)
  const payload: CachedSnapshot = {
    version: 1,
    savedAt: nowIso(),
    revision: snapshot.revision,
    snapshot: compactSnapshot(snapshot),
  }
  const previous = saveQueues.get(file) ?? Promise.resolve()
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      const { atomicWriteJson } = await import("./util.js")
      await atomicWriteJson(file, payload)
    })
    .catch(() => undefined)
  saveQueues.set(file, next)
  await next
}

export async function loadSnapshotCache(paths: { data: string }): Promise<CachedSnapshot | null> {  const file = snapshotCacheFile(paths)
  try {
    const info = await stat(file)
    if (!info.isFile() || info.size > 16 * 1024 * 1024) return null
  } catch {
    return null
  }
  const raw = await readJsonFile<unknown>(file)
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.snapshot)) return null
  const snapshot = raw.snapshot as unknown as TeamSnapshot
  if (!isRecord(snapshot) || !isRecord(snapshot.config) || !Array.isArray(snapshot.tasks)) return null
  if (typeof snapshot.revision !== "number") return null
  return {
    version: 1,
    savedAt: typeof raw.savedAt === "string" ? raw.savedAt : nowIso(),
    revision: snapshot.revision,
    snapshot,
  }
}

/** Synchronous best-effort flush for crash/exit; not exercised on hot path. */
export async function readSnapshotCacheText(paths: { data: string }): Promise<string | null> {
  try {
    return await readFile(snapshotCacheFile(paths), "utf8")
  } catch {
    return null
  }
}

/** Remove the persisted first-screen snapshot (used when snapshotDiskCache is off). */
export function clearSnapshotCache(paths: { data: string }): void {
  const file = snapshotCacheFile(paths)
  pendingSnapshots.delete(file)
  const timer = saveTimers.get(file)
  if (timer) clearTimeout(timer)
  saveTimers.delete(file)
  void import("node:fs/promises").then(({ unlink }) => unlink(file)).catch(() => undefined)
}
