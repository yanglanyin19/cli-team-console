import type { TaskEvent } from "../shared/types.js"

/**
 * Cheap, stable fingerprint of one rendered event row.
 *
 * Server events are append-only, so identity (seq) plus shape (type/role/at)
 * plus payload size is enough to decide whether an already rendered row may
 * stay frozen in the DOM.
 */
export function eventSignature(e: TaskEvent): string {
  const text = e.text ?? ""
  const tail = text.length > 0 ? text.charCodeAt(text.length - 1) : 0
  const err = e.cliError ? `${e.cliError.category}:${e.cliError.code ?? ""}` : ""
  return `${e.seq}|${e.type}|${e.role ?? ""}|${e.at}|${text.length}|${tail}|${err}`
}

export interface StreamPlan {
  /** Leading rendered rows that stay untouched (frozen DOM). */
  keep: number
  /** Trailing rendered rows that must be removed. */
  drop: number
  /** Rows that must be rendered and appended. */
  append: number
}

/**
 * Plan an incremental repaint of the conversation stream.
 *
 * The frozen prefix is never touched: only the diverging tail is removed and
 * re-rendered, so a 500-event conversation with one new event renders exactly
 * one row instead of rebuilding all of them.
 */
export function planStreamUpdate(prev: readonly string[], next: readonly string[]): StreamPlan {
  const limit = Math.min(prev.length, next.length)
  let keep = 0
  while (keep < limit && prev[keep] === next[keep]) keep += 1
  return { keep, drop: prev.length - keep, append: next.length - keep }
}
