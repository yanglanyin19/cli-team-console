/**
 * 24ms event frame coalescer for high-frequency CLI/ACP output.
 *
 * Only message/raw frames are merged. Terminal, error, result, approval and
 * cancel frames flush the buffer and are appended immediately, so they can
 * never be delayed or reordered behind a batch. The buffer is bounded by both
 * event count and text size to keep memory/backpressure predictable.
 */
import type { Store } from "./store.js"

export type CoalescedEvent = Parameters<Store["appendEvent"]>[1]

const DEFAULT_WINDOW_MS = 24
const MAX_BUFFERED_EVENTS = 128
const MAX_BUFFERED_CHARS = 64 * 1024

function isImmediate(event: CoalescedEvent): boolean {
  if (event.type === "status" || event.type === "error" || event.type === "result") return true
  const kind = typeof event.data?.kind === "string" ? event.data.kind : ""
  return /approval|cancel|terminal|permission|denied|exit/i.test(kind)
}

function mergeable(previous: CoalescedEvent, next: CoalescedEvent): boolean {
  if (previous.type !== next.type || previous.role !== next.role) return false
  if (previous.type !== "message" && previous.type !== "raw") return false
  const previousStream = previous.data?.stream
  const nextStream = next.data?.stream
  if (previousStream !== nextStream) return false
  const previousKind = previous.data?.kind
  const nextKind = next.data?.kind
  return previousKind === nextKind
}

function mergedText(previous: CoalescedEvent, next: CoalescedEvent): string {
  if (previous.type === "raw" && !previous.text.endsWith("\n")) return `${previous.text}\n${next.text}`
  return previous.text + next.text
}

export class TaskEventCoalescer {
  private buffer: CoalescedEvent[] = []
  private chars = 0
  private timer: NodeJS.Timeout | undefined
  private closed = false

  constructor(
    private readonly append: (event: CoalescedEvent) => void,
    private readonly windowMs = DEFAULT_WINDOW_MS,
  ) {}

  push(event: CoalescedEvent): void {
    if (this.closed) {
      this.append(event)
      return
    }
    if (isImmediate(event)) {
      this.flush()
      this.append(event)
      return
    }
    const last = this.buffer.at(-1)
    if (last && mergeable(last, event)) {
      last.text = mergedText(last, event)
      this.chars += event.text.length
    } else {
      this.buffer.push({ ...event, data: event.data ? { ...event.data } : undefined })
      this.chars += event.text.length
    }
    if (this.buffer.length >= MAX_BUFFERED_EVENTS || this.chars >= MAX_BUFFERED_CHARS) {
      this.flush()
      return
    }
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined
        this.flush()
      }, this.windowMs)
      this.timer.unref?.()
    }
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    const pending = this.buffer
    this.buffer = []
    this.chars = 0
    for (const event of pending) this.append(event)
  }

  /** Final flush; later pushes are appended directly (never dropped). */
  close(): void {
    this.closed = true
    this.flush()
  }
}

/** Feature-gated sink: disabled keeps the legacy immediate append path. */
export function createTaskEventSink(
  append: (event: CoalescedEvent) => void,
  enabled: boolean,
): Pick<TaskEventCoalescer, "push" | "close"> {
  if (!enabled) return { push: append, close: () => undefined }
  return new TaskEventCoalescer(append)
}
