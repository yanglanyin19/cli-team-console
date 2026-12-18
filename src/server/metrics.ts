/**
 * Lightweight local telemetry for 0.21.0 acceptance:
 * startup phases, first-screen snapshot, dispatch→first-output and watchdog
 * decisions are appended as JSON lines to <data>/logs/metrics.jsonl.
 * Recording is best-effort: it never throws and never blocks callers.
 */
import { appendFile, mkdir, rename, stat, unlink } from "node:fs/promises"
import path from "node:path"
import { nowIso } from "./util.js"

const MAX_METRICS_BYTES = 4 * 1024 * 1024
const queues = new Map<string, Promise<void>>()

export interface MetricsTarget {
  data: string
  logs: string
}

export function metricsFile(paths: MetricsTarget): string {
  return path.join(paths.logs, "metrics.jsonl")
}

export interface DispatchStageMetrics {
  taskId: string
  providerId: string
  validateMs: number
  modelCheckMs: number
  skillsMs: number
  worktreeMs: number
  spawnMs: number
  firstParsedEventMs: number
  /** Time from the task's createdAt timestamp to the observed child spawn. */
  createdAtToSpawnMs?: number
  totalMs?: number
}

function roundMs(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : 0
}

/** Append one dispatch_stages metric line with all pipeline sub-stage timings. */
export function recordDispatchStages(paths: MetricsTarget, stages: DispatchStageMetrics): void {
  recordMetric(paths, "dispatch_stages", {
    taskId: stages.taskId,
    providerId: stages.providerId,
    validateMs: roundMs(stages.validateMs),
    modelCheckMs: roundMs(stages.modelCheckMs),
    skillsMs: roundMs(stages.skillsMs),
    worktreeMs: roundMs(stages.worktreeMs),
    spawnMs: roundMs(stages.spawnMs),
    firstParsedEventMs: roundMs(stages.firstParsedEventMs),
    ...(stages.createdAtToSpawnMs !== undefined ? { createdAtToSpawnMs: roundMs(stages.createdAtToSpawnMs) } : {}),
    ...(stages.totalMs !== undefined ? { totalMs: roundMs(stages.totalMs) } : {}),
  })
}

export function recordMetric(paths: MetricsTarget, name: string, data: Record<string, unknown> = {}): void {
  try {
    const file = metricsFile(paths)
    const line = `${JSON.stringify({ at: nowIso(), name, ...data })}\n`
    const previous = queues.get(file) ?? Promise.resolve()
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        await mkdir(path.dirname(file), { recursive: true })
        try {
          const info = await stat(file)
          if (info.size > MAX_METRICS_BYTES) {
            const rotated = `${file}.1`
            await unlink(rotated).catch(() => undefined)
            await rename(file, rotated).catch(() => undefined)
          }
        } catch {
          // first write
        }
        await appendFile(file, line, { encoding: "utf8", mode: 0o600 })
      })
      .catch(() => undefined)
    queues.set(file, next)
  } catch {
    // telemetry must never break task execution
  }
}

/** Flush pending telemetry writes (used by tests / graceful shutdown). */
export async function flushMetrics(): Promise<void> {
  await Promise.all([...queues.values()].map((promise) => promise.catch(() => undefined)))
}
