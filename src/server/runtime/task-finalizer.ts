/**
 * Layer 4 Runtime task terminal finalizers (cancelled / interrupted / failed).
 * Shared by TaskExecutor and ACP/headless runners; preserves exact Store update
 * semantics, run-status recomputation and forced flush.
 */
import type { TeamTask } from "../../shared/types.js"
import type { Store } from "../store.js"
import { isTerminalStatus } from "../store-codec.js"
import type { TaskRuntime } from "../task-scheduler.js"
import { ev, nowIso, truncateBytes } from "../util.js"

export async function finalizeCancelled(
  store: Store,
  task: TeamTask,
  runtime: TaskRuntime,
  reason: string | undefined,
  exitCode?: number | null,
): Promise<void> {
  if (isTerminalStatus(task.status) && task.status !== "running") return
  store.appendEvent(task.id, ev("status", "system", `任务已取消：${reason ?? runtime.cancelReason ?? ""}`))
  await store.updateTask(
    task.id,
    (current) => {
      current.status = "cancelled"
      current.finishedAt = nowIso()
      current.error = reason ?? runtime.cancelReason ?? "任务已取消"
      current.exitCode = exitCode ?? current.exitCode
      current.progress = { phase: "done", label: "已取消" }
      current.watchdogPrompt = undefined; current.pendingApprovals = undefined
      if (task.usage) current.usage = task.usage
    },
    true,
  )
  store.recomputeRunStatus(task.runId)
  await store.flushTask(task.id)
}

export async function finalizeInterrupted(store: Store, task: TeamTask, runtime: TaskRuntime): Promise<void> {
  if (isTerminalStatus(task.status)) return
  const reason = runtime.interruptReason ?? "MCP Server 已停止，任务中断（不会自动恢复）"
  store.appendEvent(task.id, ev("error", "system", reason, { serverStopped: true }))
  await store.updateTask(
    task.id,
    (current) => {
      current.status = "interrupted"
      current.finishedAt = nowIso()
      current.error = reason
      current.progress = { phase: "done", label: "已中断" }
      current.watchdogPrompt = undefined; current.pendingApprovals = undefined
      if (task.usage) current.usage = task.usage
    },
    true,
  )
  store.recomputeRunStatus(task.runId)
  await store.flushTask(task.id)
}

export async function failTask(store: Store, task: TeamTask, message: string): Promise<void> {
  if (isTerminalStatus(task.status)) return
  store.appendEvent(task.id, ev("error", "system", truncateBytes(message, 8000)))
  await store.updateTask(
    task.id,
    (current) => {
      current.status = "failed"
      current.finishedAt = nowIso()
      current.error = truncateBytes(message, 8000)
      current.progress = { phase: "done", label: "失败" }
      current.watchdogPrompt = undefined; current.pendingApprovals = undefined
      if (task.usage) current.usage = task.usage
    },
    true,
  )
  store.recomputeRunStatus(task.runId)
  await store.flushTask(task.id)
}
