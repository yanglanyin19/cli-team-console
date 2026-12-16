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
