/** Store revision counter and exception-isolated listener broadcast (Layer 2 Core). */
export type RevisionListener = (revision: number) => void

export class EventBus {
  revision = 1
  private readonly listeners = new Set<RevisionListener>()

  subscribe(listener: RevisionListener): () => void {
    this.listeners.add(listener)
    return () => this.u(listener)
  }

  u(listener: RevisionListener): void {
    this.listeners.delete(listener)
  }

  lC(): number {
    return this.listeners.size
  }

  /** Broadcast the current revision; a throwing subscriber never affects the others. */
  p(): void {
    if (this.listeners.size === 0) return
    for (const listener of [...this.listeners]) {
      try {
        listener(this.revision)
      } catch {
        // Subscriber errors must never break store writes.
      }
    }
  }

  increment(): number {
    this.revision += 1
    this.p()
    return this.revision
  }

  sR(revision: number): void {
    this.revision = revision
  }
}
