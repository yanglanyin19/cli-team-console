/**
 * Terminal frozen wire-fragment cache (Layer 2 Core). Terminal task projections
 * are shallow-frozen and reused until task revision or usage reference changes;
 * non-terminal projections are never cached and evict stale entries on sight.
 */
import type { TeamTask } from "../../shared/types.js"
import { isTerminalStatus, publicTask } from "../store-codec.js"

export interface FrozenFragment {
  rev: number
  eventLimit: number
  compact: boolean
  usage: TeamTask["usage"]
  summary: Readonly<TeamTask>
}

export class FrozenFragmentCache {
  private readonly entries = new Map<string, FrozenFragment>()

  get size(): number { return this.entries.size }

  get(task: TeamTask, eventLimit: number, compact: boolean, rev: number): Readonly<TeamTask> {
    const cached = this.entries.get(task.id)
    if (
      cached && cached.rev === rev && cached.eventLimit === eventLimit &&
      cached.compact === compact && cached.usage === task.usage
    ) return cached.summary
    const summary = publicTask(task, eventLimit, { compact })
    if (!isTerminalStatus(task.status)) {
      this.entries.delete(task.id)
      return summary
    }
    Object.freeze(summary)
    this.entries.set(task.id, { rev, eventLimit, compact, usage: task.usage, summary })
    return summary
  }

  delete(taskId: string): boolean { return this.entries.delete(taskId) }

  clear(): void { this.entries.clear() }
}
