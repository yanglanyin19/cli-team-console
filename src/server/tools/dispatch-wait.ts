import type { RequestContext } from "../tasks.js"
import { taskSummary } from "../tasks.js"
import { isTerminal } from "../task-scheduler.js"
import { assertId, isRecord, oneLine } from "../util.js"
import {
  assertKeys,
  ok,
  stringArray,
  taskStatusSummary,
  type ToolCallResult,
  type ToolDependencies,
} from "./shared.js"

type Args = Record<string, unknown>
type Deps = ToolDependencies

export async function handleTeamWait(args: Args, context: RequestContext, deps: Deps): Promise<ToolCallResult> {
  assertKeys(args, ["taskIds", "runId", "timeoutMs", "waitFor", "sinceSeq"], "team_wait")
  const taskIds = args.taskIds === undefined ? undefined : stringArray(args.taskIds, "team_wait.taskIds", 12)
  const runId = args.runId === undefined ? undefined : assertId(args.runId, "team_wait.runId")
  const rawTimeout = args.timeoutMs
  const timeoutMs = rawTimeout === undefined ? 60_000 : Number(rawTimeout)
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > Infinity) {
    throw new Error("team_wait.timeoutMs 须在 0..Infinity 之间")
  }
  if (args.waitFor !== undefined && (typeof args.waitFor !== "string" || !["all", "any"].includes(args.waitFor))) {
    throw new Error("team_wait.waitFor 只能是 all、any")
  }
  const waitFor = (args.waitFor as "all" | "any" | undefined) ?? "all"
  if (args.sinceSeq !== undefined && !isRecord(args.sinceSeq)) throw new Error("team_wait.sinceSeq 必须是对象")
  const rawSinceSeq = args.sinceSeq as Record<string, unknown> | undefined
  if (taskIds) for (const id of taskIds) assertId(id, "taskIds[]")
  if (!taskIds?.length && runId && !deps.store.getRun(runId)) throw new Error(`run 不存在: ${runId}`)
  const sinceSeq: Record<string, number> = {}
  for (const [key, value] of Object.entries(rawSinceSeq ?? {})) {
    if (typeof value === "number" && Number.isFinite(value)) sinceSeq[key] = value
  }
  const onProgress = (context as RequestContext & { onProgress?: (update: { progress: number; total: number; message: string }) => void }).onProgress
  let lastProgressSig = ""
  const emitProgress = (force = false): void => {
    if (!onProgress) return
    try {
      const watchedIds = taskIds?.length
        ? taskIds
        : runId
          ? (typeof deps.store.tasksForRun === "function" ? deps.store.tasksForRun(runId).map((task) => task.id) : deps.store.getRun(runId)?.taskIds ?? [])
          : deps.store.listTasks().slice(-1).map((task) => task.id)
      const current = watchedIds
        .map((id) => deps.store.getTask(id))
        .filter((task): task is NonNullable<typeof task> => !!task)
      if (!current.length) return
      const signature = current.map((task) => `${task.id}:${task.status}:${task.events.at(-1)?.seq ?? 0}`).join("|")
      if (!force && signature === lastProgressSig) return
      lastProgressSig = signature
      const done = current.filter((task) => isTerminal(task.status)).length
      const detail = current.map((task) => `${task.id}=${task.status}#${task.events.at(-1)?.seq ?? 0}`).join(", ")
      onProgress({
        progress: done,
        total: current.length,
        message: `team_wait 进度 ${done}/${current.length}：${detail}`.slice(0, 300),
      })
    } catch {
      // Progress reporting must never affect the wait itself.
    }
  }

  let unsubscribeProgress: (() => void) | undefined
  let progressTimer: ReturnType<typeof setInterval> | undefined
  if (onProgress) {
    emitProgress(true)
    if (typeof deps.store.onRevision === "function") unsubscribeProgress = deps.store.onRevision(() => emitProgress())
    progressTimer = setInterval(() => emitProgress(), 500)
    progressTimer.unref?.()
  }
  let waited: Awaited<ReturnType<Deps["tasks"]["wait"]>>
  try {
    waited = await deps.tasks.wait(taskIds, runId, timeoutMs, waitFor, context.signal)
  } finally {
    unsubscribeProgress?.()
    if (progressTimer) clearInterval(progressTimer)
  }
  emitProgress()
  const tasks = waited.tasks.map((task) => ({ ...taskSummary(task), events: task.events.filter((event) => event.seq > (sinceSeq[task.id] ?? 0)).slice(-200) }))
  const approvalLines = waited.tasks.flatMap((task) => {
    if (task.status !== "waiting_approval") return []
    const queue = task.pendingApprovals?.length ? task.pendingApprovals : task.approval ? [task.approval] : []
    return queue.filter((item) => item.status === "pending").slice(0, 4)
      .map((item) => `  [待审 ${item.id} | ${item.riskLevel ?? "high_risk"}${item.escalatedToUser ? " | 已升级" : ""}] ${item.command ? `cmd=${oneLine(item.command, 120)} ` : ""}${oneLine(item.question, 160)}`)
  })
  const text = [
    waited.cancelled ? `等待已取消（${waited.waitedMs}ms）`
      : waited.waitingApproval ? `等待宿主审批（${waited.waitedMs}ms）：请调用 team_host_review_approval 一审（低危 allow / 偏离 deny / 高危 escalate）`
        : `${waited.timedOut ? "等待超时" : "等待完成"}（${waited.waitedMs}ms）`,
    ...waited.tasks.map(taskStatusSummary),
    ...approvalLines,
  ].join("\n")
  return ok(text, { timedOut: waited.timedOut, cancelled: waited.cancelled === true, waitingApproval: waited.waitingApproval === true, waitedMs: waited.waitedMs, tasks })
}
