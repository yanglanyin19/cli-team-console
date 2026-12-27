/**
 * Per-task append-only JSONL log buffers, bounded tail reading and rotation
 * (0.22.0 extraction from store.ts).
 *
 * Log lines are coalesced per task and flushed on the first of 80ms / 32 items
 * / 64KB. Detail views read at most 256KB from the tail instead of parsing a
 * multi-megabyte log synchronously. Watchdog signal logs rotate at 4MB.
 */
import { appendFile, mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises"
import { appendFileSync, mkdirSync } from "node:fs"
import path from "node:path"
import type { TaskEvent } from "../shared/types.js"
import { normalizeCliInvocationError } from "../shared/cli-error.js"
import type { ServerPaths } from "./paths.js"
import { formatError, isRecord, truncateBytes } from "./util.js"

export const MAX_EVENTS = 2000
export const MAX_EVENT_BYTES = 64 * 1024
export const LOG_ROTATE_BYTES = 16 * 1024 * 1024
export const MAX_LOG_ROTATIONS = 4
export const LOG_FLUSH_INTERVAL_MS = 80
export const LOG_FLUSH_MAX_ITEMS = 32
export const LOG_FLUSH_MAX_BYTES = 64 * 1024
/** Detail/task-log tail reads are capped at 256KB (V16). */
export const TASK_LOG_TAIL_BYTES = 256 * 1024
/** Single JSONL line cap; oversized or binary-NUL lines are skipped (OOM guard). */
export const MAX_LOG_LINE_BYTES = 256 * 1024
/** watchdog-signals.jsonl rotates once it would exceed 4MB (V18). */
export const WATCHDOG_SIGNAL_LOG_MAX_BYTES = 4 * 1024 * 1024
/** Defer signals are sampled to at most one write per 5 seconds (V28). */
export const DEFER_SIGNAL_MIN_INTERVAL_MS = 5000

function sanitizeEventData(data: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!data) return undefined
  try {
    const text = JSON.stringify(data)
    if (Buffer.byteLength(text, "utf8") <= MAX_EVENT_BYTES - 1024) return data
    return {
      truncated: true,
      preview: truncateBytes(text, MAX_EVENT_BYTES - 2048),
    }
  } catch {
    return { truncated: true, preview: "[unserializable event data]" }
  }
}

export function boundEvent(event: TaskEvent): TaskEvent {
  return {
    ...event,
    text: truncateBytes(typeof event.text === "string" ? event.text : String(event.text ?? ""), MAX_EVENT_BYTES),
    data: sanitizeEventData(event.data),
    cliError: normalizeCliInvocationError(event.cliError),
  }
}

/** Yield only bounded, non-binary lines without ever slicing an oversized line. */
function* safeLogLines(text: string): Generator<string> {
  let start = 0
  while (start < text.length) {
    const nl = text.indexOf("\n", start)
    const end = nl === -1 ? text.length : nl
    const lineEnd = end > start && text.charCodeAt(end - 1) === 13 ? end - 1 : end
    // Character count <= byte cap bounds the slice before checking UTF-8 bytes.
    if (lineEnd > start && lineEnd - start <= MAX_LOG_LINE_BYTES) {
      const line = text.slice(start, lineEnd)
      if (!/\0{2,}/.test(line) && Buffer.byteLength(line, "utf8") <= MAX_LOG_LINE_BYTES) yield line
    }
    if (nl === -1) break
    start = nl + 1
  }
}

export function parseLogEvents(text: string): TaskEvent[] {
  const events: TaskEvent[] = []
  for (const line of safeLogLines(text)) {
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line)
      if (isRecord(parsed) && typeof parsed.seq === "number" && typeof parsed.text === "string") {
        events.push(boundEvent(parsed as unknown as TaskEvent))
      }
    } catch {
      // A torn line at the log tail is expected after a crash; skip it.
    }
  }
  return events
}

/** Read at most `maxBytes` (hard-capped) from the end of a file, skipping garbage lines. */
export async function readTaskLogTail(file: string, maxBytes = TASK_LOG_TAIL_BYTES): Promise<string> {
  const limit = Math.max(1, Math.min(maxBytes, MAX_LOG_LINE_BYTES * 4))
  try {
    const info = await stat(file)
    if (info.size <= 0) return ""
    if (info.size <= limit) {
      return [...safeLogLines(await readFile(file, "utf8"))].join("\n")
    }
    const handle = await open(file, "r")
    try {
      const buffer = Buffer.alloc(limit)
      const { bytesRead } = await handle.read(buffer, 0, limit, info.size - limit)
      // Drop the leading partial line: its beginning (possibly a huge line) is absent.
      const firstNewline = buffer.subarray(0, bytesRead).indexOf(10)
      const start = firstNewline === -1 ? bytesRead : firstNewline + 1
      return [...safeLogLines(buffer.toString("utf8", start, bytesRead))].join("\n")
    } finally {
      await handle.close()
    }
  } catch {
    return ""
  }
}

export interface TaskLogHooks {
  assertWritable: () => void
  isReadOnly: () => boolean
  readOnlyReason: () => string | undefined
}

/** Owns per-task log buffers, flush queues, sizes, rotation and bounded reads. */
export class TaskLogManager {
  private lQ = new Map<string, Promise<void>>()
  private lS = new Map<string, number>()
  private b = new Map<string, { lines: string[]; bytes: number; timer?: NodeJS.Timeout }>()

  constructor(
    private readonly paths: ServerPaths,
    private readonly hooks: TaskLogHooks,
  ) {}

  appendEvent(id: string, event: TaskEvent): Promise<void> {
    return this.eLL(id, `${JSON.stringify(event)}\n`)
  }

  /**
   * Coalesce append-only log lines per task. Flushes on the first of: 80ms
   * (timer), 32 items, or 64KB. Buffered lines keep their order because every
   * flush is chained onto the same per-task queue.
   */
  eLL(id: string, line: string): Promise<void> {
    this.hooks.assertWritable()
    const bytes = Buffer.byteLength(line, "utf8")
    let buffer = this.b.get(id)
    if (!buffer) {
      buffer = { lines: [], bytes: 0 }
      this.b.set(id, buffer)
    }
    buffer.lines.push(line)
    buffer.bytes += bytes
    if (buffer.lines.length >= LOG_FLUSH_MAX_ITEMS || buffer.bytes >= LOG_FLUSH_MAX_BYTES) {
      return this.flush(id)
    }
    if (!buffer.timer) {
      buffer.timer = setTimeout(() => {
        if (buffer) buffer.timer = undefined
        void this.flush(id)
      }, LOG_FLUSH_INTERVAL_MS)
      buffer.timer.unref()
    }
    return Promise.resolve()
  }

  flush(id: string): Promise<void> {
    const buffer = this.b.get(id)
    if (this.hooks.isReadOnly()) {
      if (buffer?.timer) clearTimeout(buffer.timer)
      this.b.delete(id)
      if (buffer?.lines.length) {
        process.stderr.write(
          `cli-team-console: refused to append log for ${id} in read-only mode: ${this.hooks.readOnlyReason() || "read-only"}\n`,
        )
      }
      return Promise.resolve()
    }
    if (!buffer || !buffer.lines.length) {
      return this.lQ.get(id)?.catch(() => undefined) ?? Promise.resolve()
    }
    if (buffer.timer) {
      clearTimeout(buffer.timer)
      buffer.timer = undefined
    }
    this.b.delete(id)
    const payload = buffer.lines.join("")
    const bytes = buffer.bytes
    const previous = this.lQ.get(id) ?? Promise.resolve()
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        const file = path.join(this.paths.logs, `${id}.jsonl`)
        let size = this.lS.get(id) ?? 0
        if (size + bytes > LOG_ROTATE_BYTES) {
          await this.rot(id)
          size = 0
        }
        await appendFile(file, payload, { encoding: "utf8", mode: 0o600 })
        this.lS.set(id, size + bytes)
      })
      .catch((error) => {
        process.stderr.write(`cli-team-console: cannot append log for ${id}: ${formatError(error)}\n`)
      })
    this.lQ.set(id, next)
    return next
  }

  private async rot(id: string): Promise<void> {
    const base = path.join(this.paths.logs, `${id}.jsonl`)
    await unlink(`${base}.${MAX_LOG_ROTATIONS}`).catch(() => undefined)
    for (let index = MAX_LOG_ROTATIONS - 1; index >= 1; index -= 1) {
      await rename(`${base}.${index}`, `${base}.${index + 1}`).catch(() => undefined)
    }
    await rename(base, `${base}.1`).catch(() => undefined)
  }

  async flushTask(id: string): Promise<void> {
    await this.flush(id).catch(() => undefined)
    await this.lQ.get(id)?.catch(() => undefined)
  }

  async flushAll(): Promise<void> {
    await Promise.all([...this.b.keys()].map((id) => this.flush(id).catch(() => undefined)))
    await Promise.all([...this.lQ.values()].map((promise) => promise.catch(() => undefined)))
  }

  /** Synchronous crash flush for buffered log lines; no-op in read-only mode. */
  flushAllSync(): void {
    if (this.hooks.isReadOnly()) return
    try {
      for (const [id, buffer] of [...this.b.entries()]) {
        if (buffer.timer) clearTimeout(buffer.timer)
        if (!buffer.lines.length) continue
        const file = path.join(this.paths.logs, `${id}.jsonl`)
        try {
          mkdirSync(path.dirname(file), { recursive: true })
          appendFileSync(file, buffer.lines.join(""), { encoding: "utf8", mode: 0o600 })
          this.lS.set(id, (this.lS.get(id) ?? 0) + buffer.bytes)
        } catch (error) {
          process.stderr.write(`cli-team-console: crash flush log ${id} failed: ${formatError(error)}\n`)
        }
        this.b.delete(id)
      }
    } catch (error) {
      process.stderr.write(`cli-team-console: crash flush logs failed: ${formatError(error)}\n`)
    }
  }

  /**
   * Bounded tail read for a task log. Returns the last parsed events (up to
   * `maxEvents`) and records the current file size for rotation accounting.
   */
  async readTail(taskId: string, maxBytes = TASK_LOG_TAIL_BYTES, maxEvents = 300): Promise<TaskEvent[]> {
    const logFile = path.join(this.paths.logs, `${taskId}.jsonl`)
    try {
      const info = await stat(logFile)
      this.lS.set(taskId, info.size)
      if (info.size <= 0) return []
      const text = await readTaskLogTail(logFile, maxBytes)
      return parseLogEvents(text).slice(-maxEvents)
    } catch {
      this.lS.set(taskId, 0)
      return []
    }
  }
}

export interface RotatingAppendOptions {
  maxBytes: number
  queues: Map<string, Promise<void>>
  sizes?: Map<string, number>
  onError?: (error: unknown) => void
}

/**
 * Append one JSONL line to a rotating file. The previous file is kept as
 * `<file>.1` when the append would push it over `maxBytes`.
 */
export async function appendJsonlRotating(file: string, line: string, options: RotatingAppendOptions): Promise<void> {
  const previous = options.queues.get(file) ?? Promise.resolve()
  const write = previous
    .catch(() => undefined)
    .then(async () => {
      await mkdir(path.dirname(file), { recursive: true })
      const incoming = Buffer.byteLength(line, "utf8")
      let currentSize = 0
      try {
        currentSize = (await stat(file)).size
      } catch {
        currentSize = options.sizes?.get(file) ?? 0
      }
      if (currentSize > 0 && currentSize + incoming > options.maxBytes) {
        const backup = `${file}.1`
        await unlink(backup).catch(() => undefined)
        await rename(file, backup).catch(() => undefined)
        currentSize = 0
      }
      await appendFile(file, line, { encoding: "utf8", mode: 0o600 })
      options.sizes?.set(file, currentSize + incoming)
    })
  const guard = write.catch((error) => {
    options.onError?.(error)
  })
  options.queues.set(file, guard)
  await write.catch(() => undefined)
}
