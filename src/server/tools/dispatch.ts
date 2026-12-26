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
import { assertId, assertPlainText, isRecord, isValidId, oneLine, truncateBytes } from "../util.js"
import {
  asPath,
  assertKeys,
  fail,
  integerArray,
  isStandaloneContext,
  ok,
  optionalExecutionMode,
  optionalString,
  resolveDelegateContext,
  stringArray,
  taskStatusSummary,
  workspaceRootsFromContext,
  type ToolCallResult,
  type ToolDependencies,
} from "./shared.js"

function isSameSessionTask(task: TeamTask, currentSessionId?: string): boolean {
  const taskSession = typeof task.sessionId === "string" ? task.sessionId.trim() : ""
  const callerSession = typeof currentSessionId === "string" ? currentSessionId.trim() : ""
  if (!callerSession) return !taskSession
  return taskSession === callerSession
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
    if (task.status === "queued" || task.status === "running" || task.status === "waiting_approval") {
      active += 1
    }
    const sid = typeof task.sessionId === "string" ? task.sessionId.trim() : ""
    sessions.add(sid || "__sessionless__")
  }
  return { total, active, sessionCount: sessions.size, byStatus }
}

async function buildSnapshot(
  deps: ToolDependencies,
  eventLimit = 80,
  currentSessionId?: string,
  refreshMs = 0,
  workspaceRoots?: string[],
  deltaOptions?: { sinceRevision?: number; incremental?: boolean; includeCrossSession?: boolean; standaloneMode?: boolean },
): Promise<TeamSnapshot> {
  const started = performance.now()
  const allRecentTasks = deps.store.listTasks().slice(-100)
  const includeCrossSession = deltaOptions?.includeCrossSession === true
  const crossSessionSlots = computeCrossSessionSlots(allRecentTasks, currentSessionId)
  const visibleTasks = includeCrossSession
    ? allRecentTasks
    : allRecentTasks.filter((task) => isSameSessionTask(task, currentSessionId))
  const incremental = deltaOptions?.incremental === true &&
    typeof deltaOptions?.sinceRevision === "number" &&
    deltaOptions.sinceRevision > 0 &&
    deltaOptions.sinceRevision < deps.store.revision
  const order = visibleTasks.map((task) => task.id)
  const pendingSeed = collectPendingSeed(deps.store)
  const selectedTasks = incremental
    ? visibleTasks.filter((task) =>
        deps.store.taskRevision(task.id) > (deltaOptions?.sinceRevision ?? 0) ||
        (pendingSeed.length > 0 && task.status === "waiting_approval"),
      )
    : visibleTasks
  const taskList: TeamTask[] = selectedTasks.map((task) => {
    const projected = deps.store.frozenPublicTask(task, eventLimit, true) as TeamTask
    if (includeCrossSession && !isSameSessionTask(task, currentSessionId)) {
      return { ...projected, hostIsolated: true }
    }
    return projected
  })
  // 为当前所有 waiting_approval 任务的待审请求统一注入同源 batchDigest，确保 UI 批量确认与后端校验完全一致。
  // 增量分支同步包含全部 waiting_approval 任务，避免未变更的待审任务在客户端保留旧摘要。
  // 注意：冻结片段（terminal 任务）不可原地改写，待审任务是非终态不会被缓存；
  // 这里仍用浅拷贝替换，避免对任何可能被冻结的对象赋值。
  if (pendingSeed.length > 0) {
    const batchDigest = computeApprovalBatchDigest(pendingSeed)
    for (let index = 0; index < taskList.length; index += 1) {
      const current = taskList[index]
      if (current.status !== "waiting_approval") continue
      let next = current
      if (current.approval && current.approval.status === "pending") {
        next = { ...next, approval: { ...current.approval, batchDigest } }
      }
      if (current.pendingApprovals?.length) {
        next = {
          ...next,
          pendingApprovals: current.pendingApprovals.map((item) =>
            item.status === "pending" ? { ...item, batchDigest } : item,
          ),
        }
      }
      if (next !== current) taskList[index] = next
    }
  }
  const [skillCatalog, snapshotAssets, snapshotAvatars] = await Promise.all([
    skillCatalogEntries(deps.store.config),
    buildSnapshotAssets(deps.store, false),
    buildSnapshotAvatarsWithPocket(deps.store),
  ])
  const snapshot = {
    revision: deps.store.revision,
    epoch: deps.store.epoch,
    currentSessionId,
    config: deps.store.config,
    runs: deps.store.runs.slice(-50),
    tasks: taskList,
    health: deps.store.health,
    installJobs: deps.health.listInstallJobs(40),
    // Read-only shadow compare: both projections are derived from the same
    // task facts, the differences are reported and never written back.
    flowDiagnostics: buildFlowDiagnostics(
      visibleTasks,
      deps.store.runs.slice(-50).flatMap((run) => run.taskIds),
    ),
    ...(deltaOptions?.standaloneMode ? { standaloneMode: true } : {}),
    crossSessionSlots,
    scheduler: deps.tasks.schedulerInfo(),
    skillCatalog,
    ...(workspaceRoots?.length ? { workspaceRoots } : {}),
    assets: {
      ...snapshotAssets,
      avatars: snapshotAvatars,
    },
    features: featureFlags(),
    // Always present: process identity is a read-only diagnostic and is not
    // gated by any feature switch.
    serverIdentity: serverIdentity(),
  }
  const snapshotMs = Number((performance.now() - started).toFixed(2))
  const perf: SnapshotPerf = {
    refreshMs: Number(refreshMs.toFixed(2)),
    snapshotMs,
    totalMs: Number((refreshMs + snapshotMs).toFixed(2)),
    taskCount: taskList.length,
  }
  const result: TeamSnapshot = incremental
    ? {
        ...snapshot,
        delta: {
          incremental: true,
          baseRevision: deltaOptions?.sinceRevision ?? 0,
          revision: deps.store.revision,
          order,
          changedTaskIds: taskList.map((task) => task.id),
          full: false,
        },
        _perf: perf,
      }
    : { ...snapshot, _perf: perf }
  if (!incremental) {
    saveSnapshotCache(deps.store.paths, result)
  }
  recordMetric(deps.store.paths, "snapshot", {
    refreshMs: perf.refreshMs,
    snapshotMs: perf.snapshotMs,
    totalMs: perf.totalMs,
    taskCount: perf.taskCount,
    revision: deps.store.revision,
    incremental: incremental ? 1 : 0,
  })
  return result
}

function snapshotText(snapshot: TeamSnapshot): string {
  // Structured content already carries the full snapshot; the text channel only
  // needs a compact human-readable summary (< 200 bytes) so MCP token/serialization
  // cost stays low. Detail is fetched via team_task_detail or the console.
  let active = 0
  for (const task of snapshot.tasks) {
    if (task.status === "queued" || task.status === "running" || task.status === "waiting_approval") active += 1
  }
  return `团队快照 revision=${snapshot.revision}, tasks=${snapshot.tasks.length}, active=${active}, runs=${snapshot.runs.length}`
}

export async function openSnapshot(deps: ToolDependencies, label: string, context?: RequestContext): Promise<ToolCallResult> {
  const snapshot = await buildSnapshot(
    deps,
    80,
    context?.sessionId,
    0,
    workspaceRootsFromContext(context),
    { standaloneMode: isStandaloneContext(context) },
  )
  return ok(`${label}。${snapshotText(snapshot)}`, { ...snapshot, view: label })
}

function parseDelegateTask(raw: unknown, index: number): DelegateTaskInput {
  if (!isRecord(raw)) throw new Error(`tasks[${index}] 必须是对象`)
  assertKeys(
    raw,
    [
      "providerId",
      "memberId",
      "title",
      "prompt",
      "mode",
      "model",
      "skillIds",
      "skillPaths",
      "cwd",
      "worktree",
      "executionMode",
      "dependsOnIndexes",
      "dependsOnTaskIds",
      "scopePaths",
      "reasoningEffort",
      "contextWindow",
      "origin",
    ],
    `tasks[${index}]`,
  )
  const providerId = assertPlainText(raw.providerId, `tasks[${index}].providerId`, 80).trim()
  if (!providerId) throw new Error(`tasks[${index}].providerId 不能为空`)
  const memberId = raw.memberId === undefined
    ? undefined
    : assertPlainText(raw.memberId, `tasks[${index}].memberId`, 80).trim() || undefined
  if (memberId !== undefined && !isValidId(memberId)) throw new Error(`tasks[${index}].memberId 含无效 id: ${memberId}`)
  const title = assertPlainText(raw.title, `tasks[${index}].title`, 1000).trim()
  if (!title) throw new Error(`tasks[${index}].title 不能为空`)
  const prompt = assertPlainText(raw.prompt, `tasks[${index}].prompt`, 200 * 1024).trim()
  if (!prompt) throw new Error(`tasks[${index}].prompt 不能为空`)
  const mode = raw.mode === undefined ? undefined : raw.mode
  if (mode !== undefined && mode !== "read" && mode !== "edit") throw new Error(`tasks[${index}].mode 只能是 read 或 edit`)
  const model = optionalString(raw.model, `tasks[${index}].model`, 200)
  const skillIds = stringArray(raw.skillIds, `tasks[${index}].skillIds`, 16)
  for (const id of skillIds) {
    if (!isValidId(id)) throw new Error(`tasks[${index}].skillIds 含无效 id: ${id}`)
  }
  const skillPaths = stringArray(raw.skillPaths, `tasks[${index}].skillPaths`, 16).map((item, pathIndex) =>
    asPath(item, `tasks[${index}].skillPaths[${pathIndex}]`) as string,
  )
  const cwd = asPath(raw.cwd, `tasks[${index}].cwd`)
  if (raw.worktree !== undefined && typeof raw.worktree !== "boolean") throw new Error(`tasks[${index}].worktree 必须是布尔值`)
  const executionMode = optionalExecutionMode(raw.executionMode, `tasks[${index}].executionMode`)
  const dependsOnIndexes = integerArray(raw.dependsOnIndexes, `tasks[${index}].dependsOnIndexes`, 12)
  const dependsOnTaskIds = stringArray(raw.dependsOnTaskIds, `tasks[${index}].dependsOnTaskIds`, 12)
  for (const id of dependsOnTaskIds) {
    if (!isValidId(id)) throw new Error(`tasks[${index}].dependsOnTaskIds 含无效 id: ${id}`)
  }
  const scopePaths = stringArray(raw.scopePaths, `tasks[${index}].scopePaths`, 32)
    .map((item, pathIndex) => assertPlainText(item, `tasks[${index}].scopePaths[${pathIndex}]`, 512).trim())
    .filter(Boolean)
  const reasoningEffort = optionalString(raw.reasoningEffort, `tasks[${index}].reasoningEffort`, 64)?.trim() || undefined
  const contextWindow = optionalString(raw.contextWindow, `tasks[${index}].contextWindow`, 64)?.trim() || undefined
  const origin = raw.origin
  if (origin !== undefined && origin !== "delegate" && origin !== "chat") {
    throw new Error(`tasks[${index}].origin 只能是 delegate 或 chat`)
  }
  return {
    providerId,
    title: title.slice(0, 200),
    prompt,
    mode: mode as DelegateTaskInput["mode"],
    model,
    skillIds,
    skillPaths,
    cwd,
    worktree: raw.worktree as boolean | undefined,
    executionMode,
    dependsOnIndexes,
    dependsOnTaskIds,
    memberId,
    ...(scopePaths.length ? { scopePaths } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(origin ? { origin } : {}),
  }
}

function delegatedText(result: DelegateResult): string {
  const withDeps = result.tasks.filter((task) => task.dependsOn.length)
  return [
    `已创建 run ${result.run.id}（${result.run.title}），排队 ${result.tasks.length} 个任务；并发上限由配置决定。`,
    ...result.tasks.map(taskStatusSummary),
    withDeps.length ? `依赖：${withDeps.map((task) => `${task.id} ← ${task.dependsOn.join(", ")}`).join("；")}` : "",
    "写任务默认在插件数据目录创建独立 worktree，不自动提交或合并；请用 team_wait 等待真实结果。",
    "技能注入模式会在任务启动后写入任务事件与 injectedSkills。",
  ].filter(Boolean).join("\n")
}

async function handleTeamSnapshot(
  args: Record<string, unknown>,
  context: RequestContext,
  deps: ToolDependencies,
  refreshMs: number,
): Promise<ToolCallResult> {
  const name = "team_snapshot"
  assertKeys(args, ["refreshHealth", "sessionId", "includeCrossSession", "sinceRevision", "sinceEpoch", "incremental", "eventLimit"], name)
  if (args.refreshHealth !== undefined && typeof args.refreshHealth !== "boolean") throw new Error("refreshHealth 必须是布尔值")
  if (args.includeCrossSession !== undefined && typeof args.includeCrossSession !== "boolean") throw new Error("includeCrossSession 必须是布尔值")
  if (args.incremental !== undefined && typeof args.incremental !== "boolean") throw new Error("incremental 必须是布尔值")
  const requestedSession = args.sessionId === undefined ? undefined : assertPlainText(args.sessionId, "sessionId", 200).trim()
  let sinceRevision: number | undefined
  if (args.sinceRevision !== undefined) {
    const num = Number(args.sinceRevision)
    if (!Number.isInteger(num) || num < 0) throw new Error("sinceRevision 必须是非负整数")
    sinceRevision = num
  }
  const eventLimit = args.eventLimit === undefined ? 80 : Number(args.eventLimit)
  if (!Number.isInteger(eventLimit) || eventLimit < 1 || eventLimit > 200) {
    throw new Error("eventLimit 必须是 1..200 的整数")
  }
  // unchanged 必须同时匹配 revision 与本进程 epoch：新进程 revision 又从 1 起，
  // 只看 revision 会把重启后的新任务当成“无变化”而过滤掉。
  const sinceEpoch = args.sinceEpoch === undefined ? undefined : assertPlainText(args.sinceEpoch, "sinceEpoch", 120).trim()
  const sameEpoch = sinceEpoch === undefined || sinceEpoch === deps.store.epoch
  if (sinceRevision !== undefined && !args.refreshHealth && sameEpoch && deps.store.revision === sinceRevision) {
    return ok(`团队快照无变化（revision=${deps.store.revision}）。`, {
      unchanged: true,
      revision: deps.store.revision,
      epoch: deps.store.epoch,
      _perf: {
        refreshMs: Number(refreshMs.toFixed(2)),
        snapshotMs: 0,
        totalMs: Number(refreshMs.toFixed(2)),
        taskCount: deps.store.listTasks().length,
      },
    })
  }
  if (args.refreshHealth) {
    const enabled = Object.values(deps.store.config.providers).filter((provider) => provider.enabled).map((provider) => provider.id)
    await deps.health.probeMany(enabled, { checkUpdate: false, signal: context.signal })
  }
  const snapshot = await buildSnapshot(
    deps,
    eventLimit,
    requestedSession || context.sessionId,
    refreshMs,
    workspaceRootsFromContext(context),
    {
      sinceRevision,
      incremental: args.incremental === true,
      includeCrossSession: args.includeCrossSession === true,
      standaloneMode: isStandaloneContext(context),
    },
  )
  const perf = snapshot._perf
  recordMetric(deps.store.paths, "team_snapshot_served", {
    sinceRevision: sinceRevision ?? null,
    revision: snapshot.revision,
    taskCount: snapshot.tasks.length,
    incremental: isRecord(snapshot.delta) ? 1 : 0,
    totalMs: perf?.totalMs ?? null,
    refreshMs: perf?.refreshMs ?? null,
    snapshotMs: perf?.snapshotMs ?? null,
  })
  return ok(snapshotText(snapshot), { ...snapshot })
}

async function handleTeamTaskDetail(
  args: Record<string, unknown>,
  context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_task_detail"
  assertKeys(args, ["taskId", "eventLimit", "eventOffset", "resultOffset", "resultLimit", "fullResult", "takeoverPreview", "takeoverProviderId"], name)
  const taskId = assertId(args.taskId, "taskId")
  const eventLimit = args.eventLimit === undefined ? 200 : Number(args.eventLimit)
  if (!Number.isInteger(eventLimit) || eventLimit < 1 || eventLimit > 2000) throw new Error("eventLimit 必须是 1..2000 的整数")
  const eventOffset = args.eventOffset === undefined ? undefined : Number(args.eventOffset)
  if (eventOffset !== undefined && (!Number.isInteger(eventOffset) || eventOffset < 0)) throw new Error("eventOffset 必须是非负整数")
  const resultOffset = args.resultOffset === undefined ? undefined : Number(args.resultOffset)
  if (resultOffset !== undefined && (!Number.isInteger(resultOffset) || resultOffset < 0)) throw new Error("resultOffset 必须是非负整数")
  const resultLimit = args.resultLimit === undefined ? undefined : Number(args.resultLimit)
  if (resultLimit !== undefined && (!Number.isInteger(resultLimit) || resultLimit < 1024 || resultLimit > 524288)) {
    throw new Error("resultLimit 必须是 1024..524288 的整数")
  }
  const fullResult = args.fullResult === true
  const takeoverPreview = args.takeoverPreview === true
  const takeoverProviderId = args.takeoverProviderId === undefined
    ? undefined
    : assertPlainText(args.takeoverProviderId, "takeoverProviderId", 80).trim()
  const page = await deps.tasks.detailPage(taskId, { eventLimit, eventOffset, resultOffset, resultLimit, fullResult })
  if (!page) return fail(`任务不存在: ${taskId}`)
  let { task } = page
  const { truncation } = page
  if (task.status === "waiting_approval") {
    const pendingSeed = collectPendingSeed(deps.store)
    if (pendingSeed.length > 0) {
      const batchDigest = computeApprovalBatchDigest(pendingSeed)
      task = {
        ...task,
        ...(task.approval?.status === "pending" ? { approval: { ...task.approval, batchDigest } } : {}),
        ...(task.pendingApprovals?.length
          ? {
              pendingApprovals: task.pendingApprovals.map((item) =>
                item.status === "pending" ? { ...item, batchDigest } : item,
              ),
            }
          : {}),
      }
    }
  }
  const run = deps.store.getRun(task.runId) ?? null
  const tail = task.events.slice(-6).map((event) => `[${event.type}] ${truncateBytes(event.text, 800)}`).join("\n")
  const pendingNote = task.pendingApprovals?.length
    ? `\n待审队列(${task.pendingApprovals.length})：${task.pendingApprovals.map((a) => `${a.id}[${a.riskLevel ?? "low"}] ${oneLine(a.question, 160)}`).join("；")}`
    : ""
  const truncNote = truncation.hasMoreResult || truncation.hasMoreEvents
    ? `\n分页元数据：result ${truncation.resultReturnedBytes}/${truncation.resultTotalBytes}B (offset=${truncation.resultOffset}, hasMore=${truncation.hasMoreResult})；events ${truncation.eventsReturned}/${truncation.eventsTotal} (offset=${truncation.eventOffset}, hasMore=${truncation.hasMoreEvents})`
    : ""
  const explicitSlice = fullResult || resultOffset !== undefined || resultLimit !== undefined
  const header = explicitSlice
    ? `- ${task.id} | ${task.providerName} | ${task.status} | ${task.title}${task.result ? `\n结果: ${task.result}` : ""}${task.error ? `\n错误: ${truncateBytes(task.error, 800)}` : ""}`
    : taskStatusSummary(task)
  let takeoverRelay: TakeoverRelaySnapshot | undefined
  let takeoverCheck: { canTakeover: boolean; reason?: string } | undefined
  if (takeoverPreview) {
    const rawTask = deps.store.getTask(taskId) ?? task
    const built = buildTakeoverRelay(rawTask, deps.store.listTasks())
    takeoverRelay = { taskId: rawTask.id, ...built, createdAt: new Date().toISOString() }
    if (takeoverProviderId) {
      takeoverCheck = validateTakeoverTarget(deps.store, rawTask, takeoverProviderId as TeamTask["providerId"])
    }
  }
  const previewNote = takeoverRelay
    ? `\n接盘预览：included=${takeoverRelay.includedTaskIds.length}, redactions=${takeoverRelay.redactionCount}, truncated=${takeoverRelay.truncated}, digest=${takeoverRelay.contextDigest.slice(0, 12)}`
    : ""
  return ok(`${header}${pendingNote}${tail ? `\n最近事件：\n${tail}` : ""}${truncNote}${previewNote}`, {
    task,
    run,
    truncation,
    ...(takeoverRelay ? { takeoverRelay } : {}),
    ...(takeoverCheck ? { takeoverCheck } : {}),
  })
}

async function handleTeamWait(
  args: Record<string, unknown>,
  context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_wait"
  assertKeys(args, ["taskIds", "runId", "timeoutMs", "waitFor", "sinceSeq"], name)
  const taskIds = args.taskIds === undefined ? undefined : stringArray(args.taskIds, "taskIds", 12).map((id) => assertId(id, "taskIds[]"))
  const runId = args.runId === undefined ? undefined : assertId(args.runId, "runId")
  if (!taskIds?.length && runId && !deps.store.getRun(runId)) throw new Error(`run 不存在: ${runId}`)
  const timeoutMs = args.timeoutMs === undefined ? 60_000 : Number(args.timeoutMs)
  if (!Number.isFinite(timeoutMs)) throw new Error("timeoutMs 必须是数字")
  const waitFor = args.waitFor === undefined ? "all" : args.waitFor
  if (waitFor !== "all" && waitFor !== "any") throw new Error("waitFor 只能是 all 或 any")
  let sinceSeq: Record<string, number> = {}
  if (args.sinceSeq !== undefined) {
    if (!isRecord(args.sinceSeq)) throw new Error("sinceSeq 必须是对象")
    for (const [key, value] of Object.entries(args.sinceSeq)) {
      if (typeof value === "number" && Number.isFinite(value)) sinceSeq[key] = value
    }
  }
  const waited = await deps.tasks.wait(taskIds, runId, timeoutMs, waitFor, context.signal)
  const tasks = waited.tasks.map((task) => {
    const since = sinceSeq[task.id] ?? 0
    const events = task.events.filter((event) => event.seq > since).slice(-200)
    return { ...taskSummary(task), events }
  })
  const approvalLines = waited.tasks.flatMap((task) => {
    if (task.status !== "waiting_approval") return []
    const queue = task.pendingApprovals?.length ? task.pendingApprovals : task.approval ? [task.approval] : []
    return queue
      .filter((item) => item.status === "pending")
      .slice(0, 4)
      .map(
        (item) =>
          `  [待审 ${item.id} | ${item.riskLevel ?? "high_risk"}${item.escalatedToUser ? " | 已升级用户" : ""}] ${item.command ? `cmd=${oneLine(item.command, 120)} ` : ""}${oneLine(item.question, 160)}`,
      )
  })
  const text = [
    waited.cancelled
      ? `等待已取消（${waited.waitedMs}ms）`
      : waited.waitingApproval
        ? `等待宿主审批（${waited.waitedMs}ms）：请立即调用 team_host_review_approval 一审（低危 allow / 偏离 deny / 高危 escalate）`
        : waited.timedOut
          ? `等待超时（${waited.waitedMs}ms）`
          : `等待完成（${waited.waitedMs}ms）`,
    ...waited.tasks.map(taskStatusSummary),
    ...approvalLines,
  ].join("\n")
  return ok(text, {
    timedOut: waited.timedOut,
    cancelled: waited.cancelled === true,
    waitingApproval: waited.waitingApproval === true,
    waitedMs: waited.waitedMs,
    tasks,
  })
}

function assertWindowsWslIsolation(
  cfg: ToolDependencies["store"]["config"],
  tasks: ReadonlyArray<{ providerId?: string; memberId?: string; cwd?: string }>,
  contextCwd?: string,
): void {
  if (process.platform !== "win32") return
  for (const item of tasks) {
    const pid = item.memberId ? cfg.members?.[item.memberId]?.providerId : item.providerId
    if (!pid || pid === "auto") continue
    const p = cfg.providers[pid]
    if (!p) continue
    const exec = p.custom?.executable?.trim() || p.executable
    const isWslCli = exec.startsWith("/")
    const rawCwd = (item.cwd ?? contextCwd ?? "").trim()
    if (!isWslCli && rawCwd.startsWith("/")) {
      throw new Error(`Windows CLI（${p.name}）与 WSL 已彻底隔离，不接受 Linux 路径 ${rawCwd}；请改用 WSL CLI 或传入 Windows 目录`)
    }
    if (isWslCli && rawCwd && !rawCwd.startsWith("/")) {
      throw new Error(`WSL CLI（${p.name}）与 Windows 已彻底隔离，不接受 Windows 路径 ${rawCwd}；请改用 Windows CLI 或传入 WSL 发行版路径`)
    }
    if (isWslCli && rawCwd.startsWith("/mnt/")) {
      throw new Error(`WSL CLI（${p.name}）拒绝使用 /mnt 跨文件系统路径 ${rawCwd}；请传入发行版本地路径`)
    }
  }
}

async function handleTeamDelegate(
  args: Record<string, unknown>,
  context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_delegate"
  assertKeys(args, ["title", "tasks", "executionMode"], name)
  if (!Array.isArray(args.tasks)) throw new Error("tasks 必须是数组")
  const requestTitle = args.title === undefined ? undefined : assertPlainText(args.title, "title", 1000)
  const executionMode = optionalExecutionMode(args.executionMode, "executionMode")
  const tasks = args.tasks.map(parseDelegateTask)
  assertWindowsWslIsolation(deps.store.config, tasks, context.cwd)
  const delegateContext = resolveDelegateContext(context, tasks)
  const result = await deps.tasks.delegate(
    { title: requestTitle, executionMode, tasks: tasks as DelegateInput["tasks"] },
    delegateContext,
  )
  const structuredTasks = result.tasks.map((task) => taskSummary(task))
  return ok(delegatedText(result), {
    run: result.run,
    tasks: structuredTasks,
  })
}

async function handleTeamMeetingStart(
  args: Record<string, unknown>,
  context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_conductor_meeting"
  if (process.env.CLI_TEAM_TASK_ID) {
    throw new Error("禁止在子任务进程内递归拉起团队会议")
  }
  assertKeys(args, ["topic", "conductorProviderId", "workerProviderIds", "mode", "cwd", "readOnly"], name)
  const topic = assertPlainText(args.topic, "topic", 4000)
  const workerProviderIds = stringArray(args.workerProviderIds, "workerProviderIds", 8)
  if (workerProviderIds.length === 0) throw new Error("workerProviderIds 至少需要 1 个参会 CLI")
  const conductorProviderId = optionalString(args.conductorProviderId, "conductorProviderId", 80)
  if (args.mode !== undefined && args.mode !== "parallel" && args.mode !== "roundtable") {
    throw new Error("mode 只能是 parallel 或 roundtable")
  }
  const mode = args.mode
  const cwd = asPath(args.cwd, "cwd")
  if (args.readOnly !== undefined && typeof args.readOnly !== "boolean") {
    throw new Error("readOnly 必须是布尔值")
  }
  const readOnly = args.readOnly === undefined ? true : args.readOnly
  const plan = buildTeamMeetingPlan(
    deps.store.config,
    {
      topic,
      conductorProviderId,
      workerProviderIds,
      mode,
      cwd,
      readOnly,
    },
    deps.store.health,
  )
  assertWindowsWslIsolation(deps.store.config, plan.delegateInput.tasks, context.cwd)
  // 禁止无意识混合宿主与 WSL CLI：若同一批任务包含 Windows 与 WSL CLI 则 fail-closed 拒绝。
  if (process.platform === "win32") {
    let hasWin = false
    let hasWsl = false
    for (const item of plan.delegateInput.tasks) {
      const p = deps.store.config.providers[item.providerId]
      const exec = p ? (p.custom?.executable?.trim() || p.executable) : ""
      if (exec.startsWith("/")) hasWsl = true
      else hasWin = true
    }
    if (hasWin && hasWsl) {
      throw new Error("同一场团队会议禁止混合 Windows 与 WSL CLI，请分开拉起")
    }
  }
  const delegateContext = resolveDelegateContext(context, plan.delegateInput.tasks)
  const result = await deps.tasks.delegate(plan.delegateInput, delegateContext)
  const structuredTasks = result.tasks.map((task) => taskSummary(task))
  return ok(
    `已拉起团队会议（${plan.mode === "roundtable" ? "圆桌接力" : "并行会诊"}，主控壳：${plan.conductorProviderId}，共 ${structuredTasks.length} 个任务）`,
    {
      meeting: {
        title: plan.title,
        mode: plan.mode,
        conductorProviderId: plan.conductorProviderId,
        workerProviderIds: plan.workerProviderIds,
      },
      run: result.run,
      tasks: structuredTasks,
    },
  )
}

async function handleTeamSend(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_send"
  assertKeys(args, ["taskId", "prompt", "model", "reasoningEffort", "contextWindow", "skillIds", "mode"], name)
  const taskId = assertId(args.taskId, "taskId")
  const prompt = assertPlainText(args.prompt, "prompt", 200 * 1024)
  const model = optionalString(args.model, "model", 200)
  const reasoningEffort = optionalString(args.reasoningEffort, "reasoningEffort", 64)
  const contextWindow = optionalString(args.contextWindow, "contextWindow", 64)
  const skillIds = args.skillIds === undefined ? undefined : stringArray(args.skillIds, "skillIds", 16)
  if (skillIds) {
    for (const id of skillIds) {
      if (!isValidId(id)) throw new Error(`skillIds 含无效 id: ${id}`)
    }
  }
  const mode = args.mode
  if (mode !== undefined && mode !== "read" && mode !== "edit") throw new Error("mode 只能是 read 或 edit")
  const task = await deps.tasks.send(taskId, prompt, _context, {
    ...(model !== undefined ? { model } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(skillIds !== undefined ? { skillIds } : {}),
    ...(mode !== undefined ? { mode } : {}),
  })
  return ok(`已追加指令并重新排队：\n${taskStatusSummary(task)}`, { task: taskSummary(task) })
}

async function handleTeamWatchdogDecision(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_watchdog_decision"
  assertKeys(args, ["taskId", "action", "extendMs"], name)
  const taskId = assertId(args.taskId, "taskId")
  const action = args.action
  if (action !== "continue" && action !== "extend" && action !== "terminate") throw new Error("action 只能是 continue、extend 或 terminate")
  const extendMs = args.extendMs === undefined ? 300_000 : Number(args.extendMs)
  if (!Number.isFinite(extendMs) || extendMs < 1000 || extendMs > 3_600_000) throw new Error("extendMs 必须是 1000..3600000 的整数")
  const task = await deps.tasks.decideWatchdog(taskId, action, extendMs)
  return ok(`看门狗决定已应用：${action}`, { task: taskSummary(task) })
}

async function handleTeamTaskRetry(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_task_retry"
  assertKeys(args, ["taskId", "reason"], name)
  const taskId = assertId(args.taskId, "taskId")
  const reason = optionalString(args.reason, "reason", 500)
  const task = await deps.tasks.retry(taskId, reason)
  return ok(`已原地重试并重新排队：\n${taskStatusSummary(task)}`, { task: taskSummary(task) })
}

async function handleTeamTaskTakeover(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_task_takeover"
  assertKeys(args, ["taskId", "providerId", "reason", "contextDigest"], name)
  const taskId = assertId(args.taskId, "taskId")
  const providerId = assertPlainText(args.providerId, "providerId", 80).trim() as TeamTask["providerId"]
  const reason = optionalString(args.reason, "reason", 500)
  if (args.contextDigest !== undefined) {
    const expectedDigest = assertPlainText(args.contextDigest, "contextDigest", 128).trim()
    const targetTask = deps.store.getTask(taskId)
    if (!targetTask) throw new Error(`任务不存在: ${taskId}`)
    const fresh = buildTakeoverRelay(targetTask, deps.store.listTasks())
    if (!expectedDigest || expectedDigest !== fresh.contextDigest) {
      throw new Error("接盘上下文摘要不匹配（TOCTOU），请重新预览后再确认接盘")
    }
  }
  const result = await deps.tasks.takeover(taskId, providerId, reason)
  return ok(`已换人接盘并重新排队：\n${taskStatusSummary(result.task)}`, {
    task: taskSummary(result.task),
    context: result.context,
  })
}

async function handleTeamCancel(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_cancel"
  assertKeys(args, ["taskId", "reason"], name)
  const taskId = assertId(args.taskId, "taskId")
  const reason = args.reason === undefined ? "用户取消" : assertPlainText(args.reason, "reason", 1000)
  const task = await deps.tasks.cancel(taskId, reason)
  return ok(`已请求取消：\n${taskStatusSummary(task)}`, { task: taskSummary(task) })
}

async function handleTeamPlaybookList(
  args: Record<string, unknown>,
  _context: RequestContext,
  _deps: ToolDependencies,
): Promise<ToolCallResult> {
  assertKeys(args, [], "team_playbook_list")
  const { listPlaybooks } = await import("../../shared/playbooks.js")
  const playbooks = listPlaybooks()
  return ok(
    `内置 Playbooks（共 ${playbooks.length} 套）：${playbooks.map((p) => `${p.id}（${p.title}）`).join("、")}`,
    { playbooks },
  )
}

async function handleTeamPlaybookRun(
  args: Record<string, unknown>,
  context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_playbook_run"
  assertKeys(args, ["playbookId", "prompt", "cwd", "providerIds", "title"], name)
  const playbookId = assertPlainText(args.playbookId, "playbookId", 80).trim()
  const prompt = assertPlainText(args.prompt, "prompt", 40_000)
  const cwd = optionalString(args.cwd, "cwd", 2048)
  const title = optionalString(args.title, "title", 120)
  const requestedIds = Array.isArray(args.providerIds)
    ? args.providerIds.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim())
    : []
  const enabledIds = Object.values(deps.store.config.providers)
    .filter((provider) => provider.enabled)
    .map((provider) => provider.id)
  const providerIds = requestedIds.length ? requestedIds : enabledIds
  const { buildPlaybookDelegateInput } = await import("../../shared/playbooks.js")
  const delegateInput = buildPlaybookDelegateInput(playbookId, { prompt, cwd, providerIds, title })
  const delegateContext = resolveDelegateContext(context, delegateInput.tasks)
  const delegated = await deps.tasks.delegate(delegateInput, delegateContext)
  return ok(
    `已按模板 ${playbookId} 派发 ${delegated.tasks.length} 个任务（run=${delegated.run.id}）。`,
    { playbookId, run: delegated.run, tasks: delegated.tasks.map((item) => taskSummary(item)) },
  )
}

export async function dispatchTool(
  name: string,
  args: Record<string, unknown>,
  context: RequestContext,
  deps: ToolDependencies,
  refreshMs: number,
): Promise<ToolCallResult | undefined> {
  switch (name) {
    case "team_snapshot":
      return await handleTeamSnapshot(args, context, deps, refreshMs)
    case "team_task_detail":
      return await handleTeamTaskDetail(args, context, deps)
    case "team_wait":
      return await handleTeamWait(args, context, deps)
    case "team_delegate":
      return await handleTeamDelegate(args, context, deps)
    case "team_conductor_meeting":
      return await handleTeamMeetingStart(args, context, deps)
    case "team_send":
      return await handleTeamSend(args, context, deps)
    case "team_watchdog_decision":
      return await handleTeamWatchdogDecision(args, context, deps)
    case "team_task_retry":
      return await handleTeamTaskRetry(args, context, deps)
    case "team_task_takeover":
      return await handleTeamTaskTakeover(args, context, deps)
    case "team_cancel":
      return await handleTeamCancel(args, context, deps)
    case "team_playbook_list":
      return await handleTeamPlaybookList(args, context, deps)
    case "team_playbook_run":
      return await handleTeamPlaybookRun(args, context, deps)
    default:
      return undefined
  }
}
