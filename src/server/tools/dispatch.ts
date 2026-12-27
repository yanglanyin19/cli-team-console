import type {
  CrossSessionSlots,
  DelegateInput,
  DelegateTaskInput,
  SnapshotPerf,
  TakeoverRelaySnapshot,
  TeamSnapshot,
  TeamTask,
} from "../../shared/types.js"
import { buildSnapshotAssets } from "../assets.js"
import { buildSnapshotAvatarsWithPocket } from "../avatars.js"
import { computeApprovalBatchDigest } from "../approval-policy.js"
import { collectPendingSeed } from "../task-approvals.js"
import { buildTeamMeetingPlan } from "../conductor.js"
import { featureFlags } from "../features.js"
import { recordMetric } from "../metrics.js"
import { saveSnapshotCache } from "../snapshot-cache.js"
import { serverIdentity } from "../process-identity.js"
import { skillCatalogEntries } from "../skills.js"
import { buildTakeoverRelay, validateTakeoverTarget } from "../task-recovery.js"
import type { DelegateResult, RequestContext } from "../tasks.js"
import { taskSummary } from "../tasks.js"
import { buildFlowDiagnostics } from "../../shared/flow-projection.js"
import { listPlaybooks, buildPlaybookDelegateInput } from "../../shared/playbooks.js"
import { publicTask } from "../store.js"
import { assertId, assertPlainText, isRecord, isValidId, oneLine, truncateBytes } from "../util.js"
import {
  asPath,
  assertKeys,
  fail,
  integerArray,
  isStandaloneContext,
  mergeUniquePaths,
  ok,
  optionalExecutionMode,
  optionalString,
  recentWorkspaceRoots,
  resolveDelegateContext,
  stringArray,
  taskStatusSummary,
  workspaceRootsFromContext,
  type ToolCallResult,
  type ToolDependencies,
} from "./shared.js"

export type Args = Record<string, unknown>
type Deps = ToolDependencies
type Validator = (value: unknown, label: string) => unknown

export const V = {
  str: (max: number, req = false, trim = false): Validator => (v, l) =>
    v === undefined && !req ? undefined : trim ? assertPlainText(v, l, max).trim() : assertPlainText(v, l, max),
  id: (req = false): Validator => (v, l) => (v === undefined && !req ? undefined : assertId(v, l)),
  bool: (): Validator => (v, l) => {
    if (v !== undefined && typeof v !== "boolean") throw new Error(`${l} 必须是布尔值`)
    return v
  },
  flag: (): Validator => (v) => v === true,
  num: (min: number, max: number, def: number | undefined, int = true): Validator => (v, l) => {
    if (v === undefined) return def
    const n = Number(v)
    if (!(int ? Number.isInteger(n) : Number.isFinite(n)) || n < min || n > max) throw new Error(`${l} 须在 ${min}..${max} 之间`)
    return n
  },
  enum: (allowed: readonly string[], req = false): Validator => (v, l) => {
    if (v === undefined && !req) return undefined
    if (typeof v !== "string" || !allowed.includes(v)) throw new Error(`${l} 只能是 ${allowed.join("、")}`)
    return v
  },
  arr: (maxItems: number, ids = false): Validator => (v, l) => {
    if (v === undefined) return undefined
    return stringArray(v, l, maxItems).map((s) => (ids ? assertId(s, l) : s))
  },
  rec: (req = false): Validator => (v, l) => {
    if (v === undefined) return req ? undefined as never : undefined
    if (!isRecord(v)) throw new Error(`${l} 必须是对象`)
    return v
  },
}

export function parseParams(args: Args, spec: Record<string, Validator>, label = ""): Record<string, any> {
  assertKeys(args, Object.keys(spec), label)
  const out: Record<string, unknown> = {}
  for (const [k, fn] of Object.entries(spec)) {
    const val = fn(args[k], label ? `${label}.${k}` : k)
    if (val !== undefined) out[k] = val
  }
  return out
}

const { str: vs, num: vn, enum: ve, arr: va, id: vi, bool: vb, flag: vf } = V

export const stripUndef = <T extends Record<string, unknown>>(o: T): T => {
  for (const k in o) if (o[k] === undefined) delete o[k]
  return o
}

const idArray = (value: unknown, label: string, maxItems: number): string[] => {
  const arr = stringArray(value, label, maxItems)
  for (const id of arr) if (!isValidId(id)) throw new Error(`${label} 含无效 id: ${id}`)
  return arr
}

const activeTask = (t: TeamTask): boolean => t.status === "queued" || t.status === "running" || t.status === "waiting_approval"

function isSameSessionTask(task: TeamTask, currentSessionId?: string): boolean {
  const taskSession = typeof task.sessionId === "string" ? task.sessionId.trim() : ""
  const callerSession = typeof currentSessionId === "string" ? currentSessionId.trim() : ""
  return callerSession ? taskSession === callerSession : !taskSession
}

function withBatchDigest(task: TeamTask, batchDigest: string): TeamTask {
  let next = task
  if (task.approval?.status === "pending") next = { ...next, approval: { ...task.approval, batchDigest } }
  if (task.pendingApprovals?.length) {
    next = { ...next, pendingApprovals: task.pendingApprovals.map((item) => (item.status === "pending" ? { ...item, batchDigest } : item)) }
  }
  return next
}

function computeCrossSessionSlots(tasks: readonly TeamTask[], currentSessionId?: string): CrossSessionSlots {
  const byStatus: Record<string, number> = {}
  const sessions = new Set<string>()
  let total = 0
  let active = 0
  for (const task of tasks) {
    if (isSameSessionTask(task, currentSessionId)) continue
    total += 1
    byStatus[task.status] = (byStatus[task.status] ?? 0) + 1
    if (activeTask(task)) active += 1
    const sid = typeof task.sessionId === "string" ? task.sessionId.trim() : ""
    sessions.add(sid || "__sessionless__")
  }
  return { total, active, sessionCount: sessions.size, byStatus }
}

const mkPerf = (refreshMs: number, snapshotMs: number, taskCount: number): SnapshotPerf => {
  const r = Number(refreshMs.toFixed(2))
  return { refreshMs: r, snapshotMs: Number(snapshotMs.toFixed(2)), totalMs: Number((refreshMs + snapshotMs).toFixed(2)), taskCount }
}

async function buildSnapshot(
  deps: Deps,
  eventLimit = 80,
  currentSessionId?: string,
  refreshMs = 0,
  workspaceRoots?: string[],
  deltaOptions?: { sinceRevision?: number; incremental?: boolean; includeCrossSession?: boolean; standaloneMode?: boolean },
): Promise<TeamSnapshot> {
  const started = performance.now()
  const allRecent = deps.store.listTasks().slice(-100)
  const includeCross = deltaOptions?.includeCrossSession === true
  const crossSessionSlots = computeCrossSessionSlots(allRecent, currentSessionId)
  const visible = includeCross ? allRecent : allRecent.filter((task) => isSameSessionTask(task, currentSessionId))
  const sinceRev = deltaOptions?.sinceRevision
  const incremental = deltaOptions?.incremental === true && typeof sinceRev === "number" && sinceRev > 0 && sinceRev < deps.store.revision
  const order = visible.map((task) => task.id)
  const pendingSeed = collectPendingSeed(deps.store)
  const selected = incremental ? visible.filter((task) => deps.store.taskRevision(task.id) > (sinceRev ?? 0) || (pendingSeed.length > 0 && task.status === "waiting_approval")) : visible
  const batchDigest = pendingSeed.length > 0 ? computeApprovalBatchDigest(pendingSeed) : ""
  const taskList: TeamTask[] = selected.map((task) => {
    const projected = deps.store.frozenPublicTask(task, eventLimit, true) as TeamTask
    const withDigest = batchDigest && projected.status === "waiting_approval" ? withBatchDigest(projected, batchDigest) : projected
    return includeCross && !isSameSessionTask(task, currentSessionId) ? { ...withDigest, hostIsolated: true } : withDigest
  })
  const [skillCatalog, snapshotAssets, snapshotAvatars] = await Promise.all([
    skillCatalogEntries(deps.store.config),
    buildSnapshotAssets(deps.store, false),
    buildSnapshotAvatarsWithPocket(deps.store),
  ])
  const runs = deps.store.runs.slice(-50)
  const perf = mkPerf(refreshMs, performance.now() - started, taskList.length)
  const mergedRoots = mergeUniquePaths(
    workspaceRoots ?? [],
    recentWorkspaceRoots(deps.store.listTasks(), deps.store.paths.data),
  )
  const base = {
    revision: deps.store.revision,
    epoch: deps.store.epoch,
    currentSessionId,
    config: deps.store.config,
    runs,
    tasks: taskList,
    health: deps.store.health,
    installJobs: deps.health.listInstallJobs(40),
    flowDiagnostics: buildFlowDiagnostics(visible, runs.flatMap((run) => run.taskIds)),
    ...(deltaOptions?.standaloneMode ? { standaloneMode: true } : {}),
    crossSessionSlots,
    scheduler: deps.tasks.schedulerInfo(),
    skillCatalog,
    ...(mergedRoots.length ? { workspaceRoots: mergedRoots } : {}),
    assets: { ...snapshotAssets, avatars: snapshotAvatars },
    features: featureFlags(),
    serverIdentity: serverIdentity(),
    _perf: perf,
  }
  const result: TeamSnapshot = incremental
    ? { ...base, delta: { incremental: true, baseRevision: sinceRev ?? 0, revision: deps.store.revision, order, changedTaskIds: taskList.map((t) => t.id), full: false } }
    : base
  if (!incremental) saveSnapshotCache(deps.store.paths, result)
  recordMetric(deps.store.paths, "snapshot", { ...perf, revision: deps.store.revision, incremental: incremental ? 1 : 0 })
  return result
}

const snapshotText = (snapshot: TeamSnapshot): string =>
  `团队快照 revision=${snapshot.revision}, tasks=${snapshot.tasks.length}, active=${snapshot.tasks.filter(activeTask).length}, runs=${snapshot.runs.length}`

export async function openSnapshot(deps: Deps, label: string, context?: RequestContext): Promise<ToolCallResult> {
  const snapshot = await buildSnapshot(deps, 80, context?.sessionId, 0, workspaceRootsFromContext(context), { standaloneMode: isStandaloneContext(context) })
  return ok(`${label}。${snapshotText(snapshot)}`, { ...snapshot, view: label })
}

const reqT = (max: number): Validator => (v, l) => {
  const s = assertPlainText(v, l, max).trim()
  if (!s) throw new Error(`${l} 不能为空`)
  return s
}

function parseDelegateTask(raw: unknown, index: number): DelegateTaskInput {
  const prefix = `tasks[${index}]`
  if (!isRecord(raw)) throw new Error(`${prefix} 必须是对象`)
  const a = parseParams(raw, {
    providerId: reqT(80), title: reqT(1000), prompt: reqT(200 * 1024), mode: ve(["read", "edit"]), model: vs(200),
    skillIds: (v, l) => idArray(v, l, 16),
    skillPaths: (v, l) => stringArray(v, l, 16).map((s, i) => asPath(s, `${l}[${i}]`)),
    cwd: (v, l) => asPath(v, l), worktree: vb(), executionMode: (v, l) => optionalExecutionMode(v, l),
    dependsOnIndexes: (v, l) => integerArray(v, l, 12), dependsOnTaskIds: (v, l) => idArray(v, l, 12),
    scopePaths: (v, l) => stringArray(v, l, 32).map((s, i) => assertPlainText(s, `${l}[${i}]`, 512).trim()).filter(Boolean),
    reasoningEffort: vs(64, false, true), contextWindow: vs(64, false, true),
    memberId: (v, l) => {
      if (v === undefined) return undefined
      const s = assertPlainText(v, l, 80).trim() || undefined
      if (s !== undefined && !isValidId(s)) throw new Error(`${l} 含无效 id: ${s}`)
      return s
    },
    origin: ve(["delegate", "chat"]),
  }, prefix)
  const scopePaths = (a.scopePaths as string[] | undefined) ?? []
  return {
    providerId: a.providerId as string,
    title: (a.title as string).slice(0, 200),
    prompt: a.prompt as string,
    mode: a.mode as DelegateTaskInput["mode"],
    model: a.model as string | undefined,
    skillIds: (a.skillIds as string[]) ?? [],
    skillPaths: (a.skillPaths as string[]) ?? [],
    cwd: a.cwd as string | undefined,
    worktree: a.worktree as boolean | undefined,
    executionMode: a.executionMode as DelegateInput["executionMode"],
    dependsOnIndexes: (a.dependsOnIndexes as number[]) ?? [],
    dependsOnTaskIds: (a.dependsOnTaskIds as string[]) ?? [],
    memberId: a.memberId as string | undefined,
    ...stripUndef({
      scopePaths: scopePaths.length ? scopePaths : undefined,
      reasoningEffort: (a.reasoningEffort as string) || undefined,
      contextWindow: (a.contextWindow as string) || undefined,
      origin: a.origin as DelegateTaskInput["origin"],
    }),
  }
}


function delegatedText(result: DelegateResult): string {
  const withDeps = result.tasks.filter((task) => task.dependsOn.length)
  return [
    `已创建 run ${result.run.id}（${result.run.title}），排队 ${result.tasks.length} 个任务；并发上限由配置决定。`,
    ...result.tasks.map(taskStatusSummary),
    withDeps.length ? `依赖：${withDeps.map((task) => `${task.id} ← ${task.dependsOn.join(", ")}`).join("；")}` : "",
    "同目录写任务串行；不自动建/合 worktree；用 team_wait 等真实结果。",
  ].filter(Boolean).join("\n")
}

async function handleTeamSnapshot(args: Args, context: RequestContext, deps: Deps, refreshMs: number): Promise<ToolCallResult> {
  const a = parseParams(args, {
    refreshHealth: vb(), sessionId: vs(200, false, true), includeCrossSession: vb(), sinceRevision: vn(0, Infinity, undefined),
    sinceEpoch: vs(120, false, true), incremental: vb(), eventLimit: vn(1, 200, 80),
  }, "team_snapshot")
  const { sessionId, sinceRevision, eventLimit } = a as { sessionId?: string; sinceRevision?: number; eventLimit: number }
  if (sinceRevision !== undefined && !a.refreshHealth && (a.sinceEpoch === undefined || a.sinceEpoch === deps.store.epoch) && deps.store.revision === sinceRevision) {
    return ok(`团队快照无变化（revision=${deps.store.revision}）。`, {
      unchanged: true, revision: deps.store.revision, epoch: deps.store.epoch,
      _perf: mkPerf(refreshMs, 0, deps.store.listTasks().length),
    })
  }
  if (a.refreshHealth) {
    const enabled = Object.values(deps.store.config.providers).filter((provider) => provider.enabled).map((provider) => provider.id)
    await deps.health.probeMany(enabled, { checkUpdate: false, signal: context.signal })
  }
  const snapshot = await buildSnapshot(deps, eventLimit, sessionId || context.sessionId, refreshMs, workspaceRootsFromContext(context), {
    sinceRevision, incremental: a.incremental === true, includeCrossSession: a.includeCrossSession === true, standaloneMode: isStandaloneContext(context),
  })
  const perf = snapshot._perf
  recordMetric(deps.store.paths, "team_snapshot_served", {
    sinceRevision: sinceRevision ?? null, revision: snapshot.revision, taskCount: snapshot.tasks.length,
    incremental: isRecord(snapshot.delta) ? 1 : 0, totalMs: perf?.totalMs ?? null, refreshMs: perf?.refreshMs ?? null, snapshotMs: perf?.snapshotMs ?? null,
  })
  return ok(snapshotText(snapshot), { ...snapshot })
}

async function handleTeamTaskDetail(args: Args, _context: RequestContext, deps: Deps): Promise<ToolCallResult> {
  const a = parseParams(args, {
    taskId: vi(true), eventLimit: vn(1, 2000, 200), eventOffset: vn(0, Infinity, undefined), resultOffset: vn(0, Infinity, undefined),
    resultLimit: vn(1024, 524288, undefined), fullResult: vf(), takeoverPreview: vf(), takeoverProviderId: vs(80, false, true),
  }, "team_task_detail")
  const taskId = a.taskId as string
  const page = await deps.tasks.detailPage(taskId, {
    eventLimit: a.eventLimit as number, eventOffset: a.eventOffset as number | undefined, resultOffset: a.resultOffset as number | undefined,
    resultLimit: a.resultLimit as number | undefined, fullResult: a.fullResult as boolean,
  })
  if (!page) return fail(`任务不存在: ${taskId}`)
  let { task } = page
  const { truncation } = page
  if (task.status === "waiting_approval") {
    const pendingSeed = collectPendingSeed(deps.store)
    if (pendingSeed.length > 0) task = withBatchDigest(task, computeApprovalBatchDigest(pendingSeed))
  }
  const run = deps.store.getRun(task.runId) ?? null
  const tail = task.events.slice(-6).map((event) => `[${event.type}] ${truncateBytes(event.text, 800)}`).join("\n")
  const pendingNote = task.pendingApprovals?.length
    ? `\n待审(${task.pendingApprovals.length})：${task.pendingApprovals.map((x) => `${x.id}[${x.riskLevel ?? "low"}] ${oneLine(x.question, 160)}`).join("；")}`
    : ""
  const truncNote = truncation.hasMoreResult || truncation.hasMoreEvents
    ? `\n分页：result ${truncation.resultReturnedBytes}/${truncation.resultTotalBytes}B (offset=${truncation.resultOffset}, hasMore=${truncation.hasMoreResult})；events ${truncation.eventsReturned}/${truncation.eventsTotal} (offset=${truncation.eventOffset}, hasMore=${truncation.hasMoreEvents})`
    : ""
  const header = a.fullResult || a.resultOffset !== undefined || a.resultLimit !== undefined
    ? `- ${task.id} | ${task.providerName} | ${task.status} | ${task.title}${task.result ? `\n结果: ${task.result}` : ""}${task.error ? `\n错误: ${truncateBytes(task.error, 800)}` : ""}`
    : taskStatusSummary(task)
  let takeoverRelay: TakeoverRelaySnapshot | undefined
  let takeoverCheck: { canTakeover: boolean; reason?: string } | undefined
  if (a.takeoverPreview) {
    const rawTask = deps.store.getTask(taskId) ?? task
    const built = buildTakeoverRelay(rawTask, deps.store.listTasks())
    takeoverRelay = { taskId: rawTask.id, ...built, createdAt: new Date().toISOString() }
    if (a.takeoverProviderId) takeoverCheck = validateTakeoverTarget(deps.store, rawTask, a.takeoverProviderId as TeamTask["providerId"])
  }
  const previewNote = takeoverRelay
    ? `\n接盘预览：included=${takeoverRelay.includedTaskIds.length}, redactions=${takeoverRelay.redactionCount}, truncated=${takeoverRelay.truncated}, digest=${takeoverRelay.contextDigest.slice(0, 12)}`
    : ""
  return ok(`${header}${pendingNote}${tail ? `\n最近事件：\n${tail}` : ""}${truncNote}${previewNote}`, {
    task, run, truncation, ...stripUndef({ takeoverRelay, takeoverCheck }),
  })
}

async function handleTeamWait(args: Args, context: RequestContext, deps: Deps): Promise<ToolCallResult> {
  const a = parseParams(args, {
    taskIds: va(12), runId: vi(), timeoutMs: vn(0, Infinity, 60_000, false), waitFor: ve(["all", "any"]), sinceSeq: V.rec(),
  }, "team_wait")
  const taskIds = a.taskIds as string[] | undefined
  const runId = a.runId as string | undefined
  if (taskIds) for (const id of taskIds) assertId(id, "taskIds[]")
  if (!taskIds?.length && runId && !deps.store.getRun(runId)) throw new Error(`run 不存在: ${runId}`)
  const sinceSeq: Record<string, number> = {}
  for (const [key, value] of Object.entries((a.sinceSeq as Record<string, unknown>) ?? {})) {
    if (typeof value === "number" && Number.isFinite(value)) sinceSeq[key] = value
  }
  const waited = await deps.tasks.wait(taskIds, runId, a.timeoutMs as number, ((a.waitFor as "all" | "any") ?? "all"), context.signal)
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

async function handleTeamDelegate(args: Args, context: RequestContext, deps: Deps): Promise<ToolCallResult> {
  const a = parseParams(args, {
    title: vs(1000), executionMode: (v, l) => optionalExecutionMode(v, l),
    tasks: (v, l) => { if (!Array.isArray(v)) throw new Error(`${l} 必须是数组`); return v },
  }, "team_delegate")
  const tasks = (a.tasks as unknown[]).map(parseDelegateTask)
  const result = await deps.tasks.delegate({ title: a.title as string | undefined, executionMode: a.executionMode as DelegateInput["executionMode"], tasks: tasks as DelegateInput["tasks"] }, resolveDelegateContext(context, tasks))
  return ok(delegatedText(result), { run: result.run, tasks: result.tasks.map((task) => taskSummary(task)) })
}

async function handleTeamMeetingStart(args: Args, context: RequestContext, deps: Deps): Promise<ToolCallResult> {
  if (process.env.CLI_TEAM_TASK_ID) throw new Error("禁止在子任务进程内递归拉起团队会议")
  const a = parseParams(args, {
    topic: vs(4000, true), conductorProviderId: vs(80), workerProviderIds: va(8),
    mode: ve(["parallel", "roundtable"]), cwd: (v, l) => asPath(v, l), readOnly: vb(),
  }, "team_conductor_meeting")
  const workerProviderIds = a.workerProviderIds as string[]
  if (workerProviderIds.length === 0) throw new Error("workerProviderIds 至少 1 个参会 CLI")
  const plan = buildTeamMeetingPlan(deps.store.config, {
    topic: a.topic as string, conductorProviderId: a.conductorProviderId as string | undefined, workerProviderIds,
    mode: a.mode as "parallel" | "roundtable" | undefined, cwd: a.cwd as string | undefined, readOnly: (a.readOnly as boolean | undefined) ?? true,
  }, deps.store.health)
  const result = await deps.tasks.delegate(plan.delegateInput, resolveDelegateContext(context, plan.delegateInput.tasks))
  return ok(`已拉起团队会议（${plan.mode === "roundtable" ? "圆桌" : "并行会诊"}，主控 ${plan.conductorProviderId}，${result.tasks.length} 任务）`, {
    meeting: { title: plan.title, mode: plan.mode, conductorProviderId: plan.conductorProviderId, workerProviderIds: plan.workerProviderIds },
    run: result.run,
    tasks: result.tasks.map((task) => taskSummary(task)),
  })
}

const taskOk = (text: string, task: TeamTask): ToolCallResult => ok(`${text}\n${taskStatusSummary(task)}`, { task: taskSummary(task) })

async function handleTeamSend(args: Args, context: RequestContext, deps: Deps): Promise<ToolCallResult> {
  const a = parseParams(args, {
    taskId: vi(true), prompt: vs(200 * 1024, true), model: vs(200), reasoningEffort: vs(64), contextWindow: vs(64), skillIds: va(16), mode: ve(["read", "edit"]),
  }, "team_send")
  const skillIds = a.skillIds as string[] | undefined
  if (skillIds) for (const id of skillIds) if (!isValidId(id)) throw new Error(`skillIds 含无效 id: ${id}`)
  const task = await deps.tasks.send(a.taskId as string, a.prompt as string, context, stripUndef({
    model: a.model, reasoningEffort: a.reasoningEffort, contextWindow: a.contextWindow, skillIds, mode: a.mode,
  }))
  return taskOk("已追加指令并重新排队：", task)
}

async function handleTeamWatchdogDecision(args: Args, _context: RequestContext, deps: Deps): Promise<ToolCallResult> {
  const a = parseParams(args, { taskId: vi(true), action: ve(["continue", "extend", "terminate"], true), extendMs: vn(1000, 3_600_000, 300_000) }, "team_watchdog_decision")
  const task = await deps.tasks.decideWatchdog(a.taskId as string, a.action as "continue" | "extend" | "terminate", a.extendMs as number)
  return ok(`看门狗决定已应用：${a.action}`, { task: taskSummary(task) })
}

async function handleTeamTaskRetry(args: Args, _context: RequestContext, deps: Deps): Promise<ToolCallResult> {
  const a = parseParams(args, { taskId: vi(true), reason: vs(500) }, "team_task_retry")
  return taskOk("已原地重试并重新排队：", await deps.tasks.retry(a.taskId as string, a.reason as string | undefined))
}

async function handleTeamTaskTakeover(args: Args, _context: RequestContext, deps: Deps): Promise<ToolCallResult> {
  const a = parseParams(args, { taskId: vi(true), providerId: vs(80, true, true), reason: vs(500), contextDigest: vs(128, false, true) }, "team_task_takeover")
  const taskId = a.taskId as string
  if (a.contextDigest !== undefined) {
    const targetTask = deps.store.getTask(taskId)
    if (!targetTask) throw new Error(`任务不存在: ${taskId}`)
    const fresh = buildTakeoverRelay(targetTask, deps.store.listTasks())
    if (!a.contextDigest || a.contextDigest !== fresh.contextDigest) throw new Error("接盘上下文摘要不匹配（TOCTOU），请重新预览")
  }
  const result = await deps.tasks.takeover(taskId, a.providerId as TeamTask["providerId"], a.reason as string | undefined)
  return ok(`已换人接盘并重新排队：\n${taskStatusSummary(result.task)}`, { task: taskSummary(result.task), context: result.context })
}

async function handleTeamCancel(args: Args, _context: RequestContext, deps: Deps): Promise<ToolCallResult> {
  const a = parseParams(args, { taskId: vi(true), reason: vs(1000) }, "team_cancel")
  return taskOk("已请求取消：", await deps.tasks.cancel(a.taskId as string, (a.reason as string | undefined) ?? "用户取消"))
}

async function handleTeamApprove(args: Args, _context: RequestContext, deps: Deps): Promise<ToolCallResult> {
  const a = parseParams(args, {
    taskId: vi(true), approvalId: vi(), decision: ve(["allow", "deny"], true), note: vs(1000), command: vs(4000),
  }, "team_approve")
  const task = await deps.tasks.approve(a.taskId as string, a.decision as "allow" | "deny", {
    actor: "user", approvalId: a.approvalId as string | undefined, note: a.note as string | undefined, command: a.command as string | undefined,
  })
  return ok(`已回传授权决定：${a.decision}\n${taskStatusSummary(task)}`, { task: publicTask(task, 80) })
}

async function handleTeamApproveBatch(args: Args, _context: RequestContext, deps: Deps): Promise<ToolCallResult> {
  const a = parseParams(args, { decision: ve(["allow", "deny"], true), batchDigest: vs(64, true, true), items: (v) => v, note: vs(1000) }, "team_approve_batch")
  const batchDigest = a.batchDigest as string
  if (!batchDigest) throw new Error("batchDigest 不能为空")
  const rawItems = a.items as unknown[]
  if (!Array.isArray(rawItems) || !rawItems.length || rawItems.length > 32) throw new Error("items 须为 1..32 项")
  const items = rawItems.map((rawItem, index) => {
    const label = `items[${index}]`
    if (!isRecord(rawItem)) throw new Error(`${label} 必须是对象`)
    assertKeys(rawItem, ["taskId", "approvalId", "command"], label)
    const command = vs(4000)(rawItem.command, `${label}.command`) as string | undefined
    return stripUndef({ taskId: assertId(rawItem.taskId, `${label}.taskId`), approvalId: assertId(rawItem.approvalId, `${label}.approvalId`), command: command || undefined })
  })
  const updated = await deps.tasks.approveBatch({ items, decision: a.decision as "allow" | "deny", batchDigest, note: a.note as string | undefined })
  return ok(`已完成批量审批（${a.decision}，${updated.length} 项，${batchDigest}）`, { batchDigest, tasks: updated.map((task) => publicTask(task, 80)) })
}

async function handleTeamHostReviewApproval(args: Args, _context: RequestContext, deps: Deps): Promise<ToolCallResult> {
  const a = parseParams(args, {
    taskId: vi(true), approvalId: vi(), action: ve(["allow", "deny", "escalate"], true), hostAssessment: vs(1000, true, true), note: vs(1000),
  }, "team_host_review_approval")
  if (!a.hostAssessment) throw new Error("hostAssessment 不能为空")
  const task = await deps.tasks.hostReviewApproval({
    taskId: a.taskId as string, approvalId: a.approvalId as string | undefined, action: a.action as "allow" | "deny" | "escalate",
    hostAssessment: a.hostAssessment as string, note: a.note as string | undefined,
  })
  return ok(`宿主一审完成（${a.action}）：\n${taskStatusSummary(task)}`, { task: publicTask(task, 80) })
}

type Dispatcher = (args: Args, context: RequestContext, deps: Deps, refreshMs: number) => Promise<ToolCallResult>

const DISPATCHERS: Record<string, Dispatcher> = {
  team_approve: handleTeamApprove,
  team_approve_batch: handleTeamApproveBatch,
  team_host_review_approval: handleTeamHostReviewApproval,
  team_snapshot: handleTeamSnapshot,
  team_task_detail: handleTeamTaskDetail,
  team_wait: handleTeamWait,
  team_delegate: handleTeamDelegate,
  team_conductor_meeting: handleTeamMeetingStart,
  team_send: handleTeamSend,
  team_watchdog_decision: handleTeamWatchdogDecision,
  team_task_retry: handleTeamTaskRetry,
  team_task_takeover: handleTeamTaskTakeover,
  team_cancel: handleTeamCancel,
  team_playbook_list: async (args) => {
    assertKeys(args, [], "team_playbook_list")
    const playbooks = listPlaybooks()
    return ok(`内置 Playbooks（${playbooks.length}）：${playbooks.map((p) => `${p.id}（${p.title}）`).join("、")}`, { playbooks })
  },
  team_playbook_run: async (args, context, deps) => {
    const a = parseParams(args, { playbookId: vs(80, true, true), prompt: vs(40_000, true), cwd: vs(2048), providerIds: (v) => v, title: vs(120) }, "team_playbook_run")
    const requestedIds = Array.isArray(a.providerIds) ? a.providerIds.filter((i): i is string => typeof i === "string" && i.trim().length > 0).map((i) => i.trim()) : []
    const enabledIds = Object.values(deps.store.config.providers).filter((p) => p.enabled).map((p) => p.id)
    const input = buildPlaybookDelegateInput(a.playbookId as string, {
      prompt: a.prompt as string, cwd: a.cwd as string | undefined, providerIds: requestedIds.length ? requestedIds : enabledIds, title: a.title as string | undefined,
    })
    const delegated = await deps.tasks.delegate(input, resolveDelegateContext(context, input.tasks))
    return ok(`已按模板 ${a.playbookId} 派发 ${delegated.tasks.length} 个任务（run=${delegated.run.id}）。`, { playbookId: a.playbookId, run: delegated.run, tasks: delegated.tasks.map((item) => taskSummary(item)) })
  },
}

export async function dispatchTool(name: string, args: Args, context: RequestContext, deps: Deps, refreshMs: number): Promise<ToolCallResult | undefined> {
  const handler = DISPATCHERS[name]
  return handler ? handler(args, context, deps, refreshMs) : undefined
}
