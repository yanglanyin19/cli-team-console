import type { TeamTask } from "../shared/types.js"
import { killProcessTree } from "./process.js"
import { isTerminal } from "./task-scheduler.js"
import type { Store } from "./store.js"
import type { TaskRuntime } from "./task-scheduler.js"

/**
 * 看门狗"只提示不自动杀"的用户决定：继续等待 / 延长 / 终止。
 * 独立成模块，避免 tasks.ts 超出 1200 行硬预算。
 */
export async function decideTaskWatchdog(
  store: Store,
  taskId: string,
  runtime: TaskRuntime,
  action: "continue" | "extend" | "terminate",
  extendMs = 300_000,
): Promise<TeamTask> {
  const task = store.getTask(taskId)
  if (!task) throw new Error(`任务不存在: ${taskId}`)
  if (isTerminal(task.status)) throw new Error(`任务已结束，无待决看门狗提示: ${task.status}`)
  const watchdog = runtime.watchdog
  if (!task.watchdogPrompt && !watchdog?.noticePending()) {
    throw new Error("当前任务没有待决的看门狗提示（可能已恢复输出或已处理）")
  }
  const ms = Math.min(60 * 60_000, Math.max(1_000, Math.trunc(Number.isFinite(extendMs) ? extendMs : 300_000)))
  if (action === "terminate") {
    const promptId = task.watchdogPrompt?.id
    await store.updateTask(taskId, (current) => { current.watchdogPrompt = undefined }, true)
    store.appendEvent(taskId, {
      type: "status",
      role: "system",
      text: "看门狗：用户确认终止；已保留完整日志与现场（不承诺 checkpoint/resume）。",
      data: { kind: "watchdog_user_terminate", promptId },
    })
    if (watchdog) await watchdog.terminate()
    else if (runtime.child) await killProcessTree(runtime.child, 6000)
    return (store.getTask(taskId) ?? task) as TeamTask
  }
  if (action === "continue") watchdog?.continueWaiting()
  else watchdog?.extend(ms)
  await store.updateTask(taskId, (current) => { current.watchdogPrompt = undefined }, true)
  store.appendEvent(taskId, {
    type: "status",
    role: "system",
    text: action === "continue"
      ? "看门狗：用户选择继续等待，已重置空闲计时。"
      : `看门狗：用户选择延长 ${Math.round(ms / 1000)} 秒并重置空闲计时。`,
    data: { kind: "watchdog_decision", action, extendMs: action === "extend" ? ms : undefined },
  })
  return (store.getTask(taskId) ?? task) as TeamTask
}
