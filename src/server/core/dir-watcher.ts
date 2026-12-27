/**
 * Lightweight external-change watcher for a store directory.
 *
 * `fs.watch` gives low-latency notification, debounced and verified against a
 * composite `stat` signature (mtimeMs + ctimeMs + size); a slow unref'd poll
 * reconciles missed events and re-attaches the watcher after ENOENT/error.
 * Set `CLI_TEAM_STORE_WATCH=poll` to disable `fs.watch` entirely.
 */
import { watch, type FSWatcher } from "node:fs"
import { stat } from "node:fs/promises"
import path from "node:path"

export interface DirWatcherOptions {
  dir: string
  /** Low-frequency reconciliation interval, default 3000ms. */
  pollIntervalMs?: number
  /** fs.watch burst debounce, default 60ms. */
  debounceMs?: number
}

export class DirWatcher {
  readonly dir: string
  readonly pollIntervalMs: number
  readonly debounceMs: number
  private readonly pO: boolean
  private watcher: FSWatcher | null = null
  private pT: ReturnType<typeof setInterval> | null = null
  private dT: ReturnType<typeof setTimeout> | null = null
  private stamp = ""
  private dirty = false
  private pE = false
  private sA = 0
  private closed = false

  constructor(dirOrOptions: string | DirWatcherOptions, extra: Omit<DirWatcherOptions, "dir"> = {}) {
    const options = typeof dirOrOptions === "string" ? { dir: dirOrOptions, ...extra } : dirOrOptions
    this.dir = path.resolve(options.dir)
    this.pollIntervalMs = Math.max(100, options.pollIntervalMs ?? 3000)
    this.debounceMs = Math.max(0, options.debounceMs ?? 60)
    this.pO = (process.env.CLI_TEAM_STORE_WATCH ?? "").trim().toLowerCase() === "poll"
    void this.initialize()
  }

  /** Composite directory signature; empty string when the directory is absent. */
  async cS(): Promise<string> {
    try {
      const info = await stat(this.dir)
      return `${info.mtimeMs}:${info.ctimeMs}:${info.size}`
    } catch {
      return ""
    }
  }

  isWatching(): boolean {
    return !this.closed && !this.pO && this.watcher !== null
  }

  /** Synchronous O(1) memory-only check; never touches stat(). */
  hasPendingEvent(): boolean {
    return this.dirty || this.pE
  }

  /** Mark a write performed by this instance so the matching event is ignored. */
  markSelfWrite(): void {
    this.sA = Date.now()
    if (this.dirty) return
    void this.cS()
      .then((stamp) => { this.stamp = stamp })
      .catch(() => undefined)
  }

  /** Return the dirty flag, optionally forcing an immediate stat reconciliation. */
  async isDirty(forceReconcile = false): Promise<boolean> {
    if (forceReconcile) await this.sync()
    return this.dirty
  }

  /** Reconcile, consume and clear the dirty flag. */
  async consumeDirty(): Promise<boolean> {
    await this.sync()
    const wasDirty = this.dirty
    this.dirty = false
    this.stamp = await this.cS()
    return wasDirty
  }

  close(): void {
    this.closed = true
    this.dW()
    if (this.pT) {
      clearInterval(this.pT)
      this.pT = null
    }
  }

  private async initialize(): Promise<void> {
    this.stamp = await this.cS()
    if (this.closed) return
    this.pT = setInterval(() => {
      if (this.closed) {
        this.close()
        return
      }
      if (!this.pO && !this.watcher) this.aW()
      void this.sync()
    }, this.pollIntervalMs)
    this.pT.unref()
    if (!this.pO) this.aW()
  }

  private aW(): void {
    if (this.pO || this.closed || this.watcher) return
    try {
      const watcher = watch(this.dir, { persistent: false })
      watcher.on("change", () => this.oE())
      watcher.on("rename", () => this.oE())
      watcher.on("error", () => {
        // ENOENT / handle error: degrade to poll until the directory recovers.
        this.dW()
      })
      this.watcher = watcher
    } catch {
      this.watcher = null
    }
  }

  private dW(): void {
    const watcher = this.watcher
    this.watcher = null
    if (this.dT) {
      clearTimeout(this.dT)
      this.dT = null
    }
    try {
      watcher?.close()
    } catch {
      // Already closed by the runtime.
    }
  }

  private oE(): void {
    if (this.closed) return
    this.pE = true
    if (this.dT) return
    this.dT = setTimeout(() => {
      this.dT = null
      void this.sync()
    }, this.debounceMs)
    this.dT.unref()
  }

  private async sync(): Promise<void> {
    if (this.closed) return
    const stamp = await this.cS()
    if (stamp === this.stamp) {
      this.pE = false
      return
    }
    const previous = this.stamp
    this.stamp = stamp
    if (previous === "") {
      this.pE = false
      return
    }
    if (this.sA > 0 && Date.now() - this.sA < Math.max(this.debounceMs * 2, 120)) {
      // First post-self-write signature change is our own write; clear the guard.
      this.sA = 0
      this.pE = false
      return
    }
    this.sA = 0
    this.pE = false
    this.dirty = true
  }
}
