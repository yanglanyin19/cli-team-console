/**
 * Lightweight Thread/Turn JSONL bridge (0.27.0 Stage 1.2, Layer 2 Core).
 *
 * Stored under `<data>/threads/<threadId>.jsonl` — deliberately outside
 * `<data>/tasks/` so the task DirWatcher never scans thread files. Every write
 * is fenced by `assertWritable()` and written with mode 0o600. Reads tolerate a
 * truncated trailing JSON line and NEVER rewrite or truncate disk files.
 */
import { randomUUID } from "node:crypto"
import { appendFile, chmod, mkdir, readFile, stat } from "node:fs/promises"
import path from "node:path"
import type { ThreadTurnKind, ThreadTurnRecord } from "../../shared/types.js"
import { atomicWriteText } from "../util.js"

export const THREAD_MAX_BYTES = 256 * 1024
export const THREAD_KEEP_TURNS = 16
export const TOOL_OUTPUT_COLLAPSE_CHARS = 400
const THREAD_ID_RE = /^[A-Za-z0-9._-]{1,128}$/
const TURN_KINDS: readonly ThreadTurnKind[] = ["message", "tool_collapsed", "provider_switch", "checkpoint"]
const ROLES: readonly ThreadTurnRecord["role"][] = ["user", "assistant", "system"]

export type ThreadTurnInput = Omit<ThreadTurnRecord, "turnId" | "timestamp"> &
  Partial<Pick<ThreadTurnRecord, "turnId" | "timestamp">>

export interface FoldThreadOptions {
  keepLast?: number
  maxTurns?: number
  maxChars?: number
  maxToolChars?: number
  assertWritable?: () => void
}

export interface ThreadStoreOptions {
  threadsDir?: string
  threads?: string
  dir?: string
  dataDir?: string
  data?: string
  paths?: { threads?: string; data?: string }
  assertWritable?: () => void
}

export function validateThreadId(threadId: string): string {
  if (typeof threadId !== "string" || !THREAD_ID_RE.test(threadId) || threadId === "." || threadId === "..") {
    throw new Error(`无效的 threadId（仅允许 [A-Za-z0-9._-]，1..128 字符）: ${String(threadId).slice(0, 80)}`)
  }
  return threadId
}

export function threadTurnsFilePath(threadsDir: string, threadId: string): string {
  validateThreadId(threadId)
  const root = path.resolve(threadsDir)
  const file = path.resolve(root, `${threadId}.jsonl`)
  if (path.dirname(file) !== root) throw new Error(`thread 路径越界: ${threadId}`)
  return file
}

/**
 * Collapse oversized tool output while keeping head + tail excerpts plus the
 * original UTF-8 byte count and line count. Result never exceeds `maxChars`.
 */
export function collapseLongToolOutput(text: string, maxChars = TOOL_OUTPUT_COLLAPSE_CHARS): string {
  const source = typeof text === "string" ? text : String(text ?? "")
  const limit = Math.trunc(maxChars)
  if (limit <= 0) return ""
  if (source.length <= limit) return source
  const bytes = Buffer.byteLength(source, "utf8")
  const lines = source ? source.split(/\r?\n/).length : 0
  const marker = `\n…[已折叠工具输出 tool_collapsed: ${bytes} 字节(bytes) / ${lines} 行(lines)]…\n`
  if (marker.length >= limit) return source.slice(0, limit)
  const remaining = limit - marker.length
  const head = Math.ceil(remaining / 2)
  const tail = remaining - head
  return `${source.slice(0, head)}${marker}${tail > 0 ? source.slice(-tail) : ""}`.slice(0, limit)
}

/** Pure fold: collapse oversized content of early turns, keep last N turns verbatim. */
export function foldThreadTurns(turns: readonly ThreadTurnRecord[], options?: FoldThreadOptions): ThreadTurnRecord[] {
  const keep = Math.max(0, Math.trunc(options?.keepLast ?? options?.maxTurns ?? THREAD_KEEP_TURNS))
  const maxChars = Math.max(32, Math.trunc(options?.maxChars ?? options?.maxToolChars ?? TOOL_OUTPUT_COLLAPSE_CHARS))
  const splitAt = keep === 0 ? turns.length : Math.max(0, turns.length - keep)
  const older = turns.slice(0, splitAt).map((turn) =>
    turn.content.length > maxChars
      ? { ...turn, content: collapseLongToolOutput(turn.content, maxChars), kind: "tool_collapsed" as const }
      : { ...turn })
  const recent = turns.slice(splitAt).map((turn) => ({ ...turn }))
  return [...older, ...recent]
}

const toJsonl = (turns: readonly ThreadTurnRecord[]): string =>
  turns.length ? `${turns.map((turn) => JSON.stringify(turn)).join("\n")}\n` : ""
const utf8Bytes = (value: string): number => Buffer.byteLength(value, "utf8")

function compactTurnsToLimit(turns: ThreadTurnRecord[], maxBytes: number): ThreadTurnRecord[] {
  const folded = foldThreadTurns(turns, { keepLast: THREAD_KEEP_TURNS })
  if (utf8Bytes(toJsonl(folded)) <= maxBytes) return folded
  const splitAt = Math.max(0, folded.length - THREAD_KEEP_TURNS)
  const older = folded.slice(0, splitAt)
  const recent = folded.slice(splitAt)
  const last = turns.at(-1)
  const threadId = last?.threadId ?? "unknown"
  const summary: ThreadTurnRecord = {
    turnId: `fold-${randomUUID().slice(0, 12)}`,
    threadId,
    ...(last?.taskId ? { taskId: last.taskId } : {}),
    role: "system",
    kind: "tool_collapsed",
    content: `早期 ${older.length} 轮已折叠：${older.slice(0, 24).map((t) => `${t.role}: ${collapseLongToolOutput(t.content, 80)}`).join(" | ")}`,
    timestamp: older.at(-1)?.timestamp ?? new Date().toISOString(),
  }
  let out = older.length ? [summary, ...recent] : recent
  // Pathological case: even recent-16 verbatim exceeds 256KB. Drop oldest overflow
  // turns (never touching the newest turn) until the hard cap is respected.
  while (out.length > 1 && utf8Bytes(toJsonl(out)) > maxBytes) out = out.slice(1)
  if (out.length === 1 && utf8Bytes(toJsonl(out)) > maxBytes) {
    const only = out[0]!
    let lo = 0
    let hi = only.content.length
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      const candidate = { ...only, content: only.content.slice(0, mid) }
      if (utf8Bytes(toJsonl([candidate])) > maxBytes) hi = mid - 1
      else lo = mid
    }
    out = [{ ...only, content: only.content.slice(0, lo) }]
  }
  return out
}

function parseTurnLine(line: string): ThreadTurnRecord | undefined {
  if (!line.trim()) return undefined
  try {
    const raw: unknown = JSON.parse(line)
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
    const item = raw as Record<string, unknown>
    if (typeof item.turnId !== "string" || typeof item.threadId !== "string") return undefined
    if (typeof item.content !== "string" || typeof item.timestamp !== "string") return undefined
    if (typeof item.role !== "string" || !ROLES.includes(item.role as ThreadTurnRecord["role"])) return undefined
    const kind = typeof item.kind === "string" && TURN_KINDS.includes(item.kind as ThreadTurnKind)
      ? (item.kind as ThreadTurnKind)
      : undefined
    return {
      turnId: item.turnId,
      threadId: item.threadId,
      ...(typeof item.taskId === "string" ? { taskId: item.taskId } : {}),
      role: item.role as ThreadTurnRecord["role"],
      ...(typeof item.providerId === "string" ? { providerId: item.providerId } : {}),
      ...(typeof item.model === "string" ? { model: item.model } : {}),
      content: item.content,
      ...(kind ? { kind } : {}),
      timestamp: item.timestamp,
    }
  } catch {
    return undefined
  }
}

export class ThreadStore {
  readonly threadsDir: string
  private readonly assertWritable?: () => void
  private readonly queues = new Map<string, Promise<unknown>>()

  constructor(options: ThreadStoreOptions | string, assertWritable?: () => void) {
    if (typeof options === "string") {
      this.threadsDir = path.resolve(options)
      this.assertWritable = assertWritable
      return
    }
    const dataDir = options.dataDir ?? options.data ?? options.paths?.data
    const dir = options.threadsDir ?? options.threads ?? options.dir ?? options.paths?.threads ??
      (dataDir ? path.join(dataDir, "threads") : undefined)
    this.threadsDir = path.resolve(dir ?? path.join(process.cwd(), "threads"))
    this.assertWritable = options.assertWritable
  }

  threadFilePath(threadId: string): string {
    return threadTurnsFilePath(this.threadsDir, threadId)
  }

  private assertCanWrite(extra?: () => void): void {
    this.assertWritable?.()
    extra?.()
  }

  private async enforcePrivateMode(file: string): Promise<void> {
    await chmod(file, 0o600).catch(() => {})
  }

  private async readFromDisk(threadId: string): Promise<ThreadTurnRecord[]> {
    const file = this.threadFilePath(threadId)
    let raw: string
    try {
      raw = await readFile(file, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw error
    }
    const records: ThreadTurnRecord[] = []
    for (const line of raw.split("\n")) {
      // Any malformed line (notably a half-written trailing JSON fragment) is
      // silently skipped in memory. Read-only paths NEVER touch the file on disk.
      const parsed = parseTurnLine(line.replace(/\r$/, ""))
      if (parsed) records.push(parsed)
    }
    return records
  }

  async appendThreadTurn(turn: ThreadTurnInput, assertWritable?: () => void): Promise<ThreadTurnRecord> {
    this.assertCanWrite(assertWritable)
    const key = turn && typeof turn === "object" ? String(turn.threadId) : ""
    return this.enqueue(key, () => this.appendInternal(turn, assertWritable))
  }

  private async appendInternal(input: ThreadTurnInput, extra?: () => void): Promise<ThreadTurnRecord> {
    this.assertCanWrite(extra)
    if (!input || typeof input !== "object") throw new Error("thread turn 必须是对象")
    validateThreadId(input.threadId)
    if (typeof input.role !== "string" || !ROLES.includes(input.role)) throw new Error(`无效 thread role: ${String(input.role)}`)
    if (typeof input.content !== "string") throw new Error("thread turn content 必须是字符串")
    if (input.kind !== undefined && !TURN_KINDS.includes(input.kind)) throw new Error(`无效 thread turn kind: ${String(input.kind)}`)
    const turn: ThreadTurnRecord = {
      turnId: input.turnId ? String(input.turnId) : randomUUID(),
      threadId: input.threadId,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      role: input.role,
      ...(input.providerId ? { providerId: input.providerId } : {}),
      ...(input.model ? { model: input.model } : {}),
      content: input.content,
      ...(input.kind ? { kind: input.kind } : {}),
      timestamp: input.timestamp || new Date().toISOString(),
    }
    const line = `${JSON.stringify(turn)}\n`
    await mkdir(this.threadsDir, { recursive: true, mode: 0o700 })
    const file = this.threadFilePath(turn.threadId)
    await appendFile(file, line, { encoding: "utf8", mode: 0o600 })
    await this.enforcePrivateMode(file)
    const size = (await stat(file)).size
    if (size > THREAD_MAX_BYTES) {
      this.assertCanWrite(extra)
      const records = await this.readFromDisk(turn.threadId)
      const compacted = compactTurnsToLimit(records, THREAD_MAX_BYTES)
      await atomicWriteText(file, toJsonl(compacted))
      await this.enforcePrivateMode(file)
    }
    return turn
  }

  async readThreadTurns(threadId: string, options?: number | { limit?: number }): Promise<ThreadTurnRecord[]> {
    const records = await this.readFromDisk(threadId)
    const rawLimit = typeof options === "number" ? options : options?.limit
    if (rawLimit === undefined || !Number.isFinite(rawLimit)) return records
    const limit = Math.max(0, Math.trunc(rawLimit))
    return limit === 0 ? [] : records.slice(-limit)
  }

  foldThreadTurns(turns: readonly ThreadTurnRecord[], options?: FoldThreadOptions): ThreadTurnRecord[]
  foldThreadTurns(threadId: string, options?: FoldThreadOptions): Promise<ThreadTurnRecord[]>
  foldThreadTurns(
    target: readonly ThreadTurnRecord[] | string,
    options?: FoldThreadOptions,
  ): ThreadTurnRecord[] | Promise<ThreadTurnRecord[]> {
    if (Array.isArray(target)) return foldThreadTurns(target, options)
    return this.foldOnDisk(String(target), options)
  }

  private async foldOnDisk(threadId: string, options?: FoldThreadOptions): Promise<ThreadTurnRecord[]> {
    this.assertCanWrite(options?.assertWritable)
    return this.enqueue(threadId, async () => {
      this.assertCanWrite(options?.assertWritable)
      const records = await this.readFromDisk(threadId)
      const folded = compactTurnsToLimit(records, THREAD_MAX_BYTES)
      const file = this.threadFilePath(threadId)
      await atomicWriteText(file, toJsonl(folded))
      await this.enforcePrivateMode(file)
      return folded
    })
  }

  private enqueue<T>(threadId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(threadId) ?? Promise.resolve()
    const next = previous.then(work, work)
    this.queues.set(threadId, next.then(() => {}, () => {}))
    return next
  }
}
