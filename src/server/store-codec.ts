import type {
  ParamDegradation,
  PermissionDenial,
  TaskApproval,
  TaskEvent,
  TaskModelSnapshot,
  TeamRun,
  TeamTask,
  WatchdogPrompt,
  WorktreeMergeState,
} from "../shared/types.js"
import { normalizeCliInvocationError } from "../shared/cli-error.js"
import { normalizeTaskUsage } from "../shared/usage.js"
import { normalizeMemberSnapshot } from "../shared/team-members.js"
import {
  normalizeAttempt,
  normalizeDependsOn,
  normalizeExecutionMode,
} from "../shared/task-dag.js"
import { isRecord, nowIso, truncateBytes } from "./util.js"

/**
 * 任务 JSON 的纯数据编解码/归一化层。
 * 这里只做磁盘格式 <-> 内存结构的转换，不触碰 Store 状态或文件句柄，
 * 因此可以被 store.ts 与测试独立加载。
 */

const MAX_TASK_RESULT_BYTES = 64 * 1024
export const MAX_STORED_RESULT_BYTES = 512 * 1024
/** Compact projection bounds for snapshot payloads. */
export const COMPACT_PROMPT_CHARS = 200
export const COMPACT_RESULT_CHARS = 1000

export type PersistedTask = Omit<TeamTask, "events"> & { events?: TaskEvent[] }

export function normalizeTask(raw: unknown): TeamTask | null {
  if (!isRecord(raw)) return null
  if (typeof raw.id !== "string" || typeof raw.runId !== "string" || typeof raw.providerId !== "string") return null
  if (typeof raw.title !== "string" || typeof raw.prompt !== "string" || typeof raw.cwd !== "string") return null
  const status = raw.status
  const allowed = new Set(["queued", "running", "waiting_approval", "succeeded", "failed", "cancelled", "interrupted", "blocked_by_upstream"])
  const events = Array.isArray(raw.events)
    ? raw.events.filter(isRecord).map((item) => ({
        seq: typeof item.seq === "number" ? item.seq : 0,
        at: typeof item.at === "string" ? item.at : nowIso(),
        type: (typeof item.type === "string" ? item.type : "raw") as TaskEvent["type"],
        role: typeof item.role === "string" ? (item.role as TaskEvent["role"]) : undefined,
        text: typeof item.text === "string" ? item.text : "",
        data: isRecord(item.data) ? item.data : undefined,
        cliError: normalizeCliInvocationError(item.cliError),
      }))
    : []
  const progress = isRecord(raw.progress) ? raw.progress : {}
  const phase = ["queued", "starting", "working", "reviewing", "finishing", "done"].includes(String(progress.phase))
    ? (progress.phase as TeamTask["progress"]["phase"])
    : "queued"
  const task: TeamTask = {
    id: raw.id,
    runId: raw.runId,
    sessionId: typeof raw.sessionId === "string" && raw.sessionId ? raw.sessionId.slice(0, 200) : undefined,
    providerId: raw.providerId,
    providerName: typeof raw.providerName === "string" ? raw.providerName : raw.providerId,
    title: typeof raw.title === "string" ? raw.title : "",
    prompt: typeof raw.prompt === "string" ? raw.prompt : "",
    mode: raw.mode === "edit" ? "edit" : "read",
    model: typeof raw.model === "string" ? raw.model : "",
    reasoningEffort: typeof raw.reasoningEffort === "string" ? raw.reasoningEffort : undefined,
    contextWindow: typeof raw.contextWindow === "string" ? raw.contextWindow : undefined,
    status: allowed.has(String(status)) ? (status as TeamTask["status"]) : "interrupted",
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : nowIso(),
    startedAt: typeof raw.startedAt === "string" ? raw.startedAt : undefined,
    finishedAt: typeof raw.finishedAt === "string" ? raw.finishedAt : undefined,
    cwd: raw.cwd,
    worktreePath: typeof raw.worktreePath === "string" ? raw.worktreePath : undefined,
    branch: typeof raw.branch === "string" ? raw.branch : undefined,
    providerSessionId: typeof raw.providerSessionId === "string" ? raw.providerSessionId : undefined,
    resumeMode: raw.resumeMode === "native" || raw.resumeMode === "context" ? raw.resumeMode : "none",
    skillIds: Array.isArray(raw.skillIds) ? raw.skillIds.filter((id): id is string => typeof id === "string") : [],
    injectedSkills: Array.isArray(raw.injectedSkills)
      ? raw.injectedSkills.filter((id): id is string => typeof id === "string")
      : [],
    events,
    approval: normalizeApproval(raw.approval),
    pendingApprovals: Array.isArray(raw.pendingApprovals)
      ? raw.pendingApprovals.map(normalizeApproval).filter((item): item is TaskApproval => item !== undefined)
      : undefined,
    degradedParams: normalizeDegradedParams(raw.degradedParams),
    result: typeof raw.result === "string" ? raw.result : undefined,
    error: typeof raw.error === "string" ? raw.error : undefined,
    exitCode: typeof raw.exitCode === "number" ? raw.exitCode : undefined,
    progress: {
      phase,
      label: typeof progress.label === "string" ? progress.label : "",
    },
    // Legacy records have no dependency data: empty deps, standalone, first attempt.
    dependsOn: normalizeDependsOn(raw.dependsOn),
    order: typeof raw.order === "number" && Number.isInteger(raw.order) ? raw.order : undefined,
    executionMode: normalizeExecutionMode(raw.executionMode),
    attempt: normalizeAttempt(raw.attempt),
    blockedByUpstream: Array.isArray(raw.blockedByUpstream)
      ? normalizeDependsOn(raw.blockedByUpstream)
      : undefined,
    permissionDenials: normalizePermissionDenials(raw.permissionDenials),
    // Frozen member facts of the dispatch; later member edits never rewrite them.
    memberSnapshot: normalizeMemberSnapshot(raw.memberSnapshot),
  }
  // 0.14.0：兼容保留尚未进入共享类型的归属/作用域字段。
  if (typeof raw.ownerPid === "number") task.ownerPid = raw.ownerPid
  if (typeof raw.ownerStartTime === "string") task.ownerStartTime = raw.ownerStartTime
  if (typeof raw.instanceNumber === "number") task.instanceNumber = raw.instanceNumber
  const strings = (value: unknown): string[] | undefined =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined
  const scopePaths = strings(raw.scopePaths)
  const modifiedFiles = strings(raw.modifiedFiles)
  const crossModifiedFiles = strings(raw.crossModifiedFiles)
  if (scopePaths) task.scopePaths = scopePaths
  if (modifiedFiles) task.modifiedFiles = modifiedFiles
  if (crossModifiedFiles) task.crossModifiedFiles = crossModifiedFiles
  if (isRecord(raw.mergeState) && (raw.mergeState.status === "merged" || raw.mergeState.status === "reverted")) {
    task.mergeState = raw.mergeState as unknown as WorktreeMergeState
  }
  // 0.21.0：看门狗提示、终止标记与模型元数据快照；旧 task JSON 缺省时保持未设置。
  // 只有“仍在等待决定”的任务才允许带提示：取消/中断/失败/已完成的任务即使旧
  // JSON 里残留 watchdogPrompt 也要丢弃，否则重启后旧按钮会误杀进程。
  const pendingStatuses: TeamTask["status"][] = ["running", "waiting_approval"]
  if (isRecord(raw.watchdogPrompt) && typeof raw.watchdogPrompt.id === "string" && pendingStatuses.includes(task.status)) {
    const prompt = raw.watchdogPrompt
    if (
      typeof prompt.requestedAt === "string" &&
      typeof prompt.idleMs === "number" &&
      typeof prompt.idleTimeoutMs === "number" &&
      isRecord(prompt.snapshot)
    ) {
      task.watchdogPrompt = prompt as unknown as WatchdogPrompt
    }
  }
  if (raw.watchdogTerminated === true) task.watchdogTerminated = true
  if (isRecord(raw.modelSnapshot) && typeof raw.modelSnapshot.model === "string") {
    const ms = raw.modelSnapshot
    const billing = ms.billing === "free" || ms.billing === "paid" || ms.billing === "unknown" ? ms.billing : undefined
    const contextSource = ms.contextSource === "user" || ms.contextSource === "config" || ms.contextSource === "unknown" ? ms.contextSource : undefined
    const snapshot: TaskModelSnapshot = {
      model: String(ms.model),
      ...(billing ? { billing } : {}),
      ...(typeof ms.billingSource === "string" ? { billingSource: ms.billingSource } : {}),
      ...(typeof ms.contextMax === "number" && Number.isFinite(ms.contextMax) ? { contextMax: ms.contextMax } : {}),
      ...(contextSource ? { contextSource } : {}),
      ...(typeof ms.source === "string" ? { source: ms.source } : {}),
      ...(typeof ms.frozenAt === "string" ? { frozenAt: ms.frozenAt } : {}),
    }
    task.modelSnapshot = snapshot
  }
  // S2-3：旧任务没有 usage 字段时保持 undefined，不强填假零。
  const usage = normalizeTaskUsage(raw.usage)
  if (usage) task.usage = usage
  return task
}

export function normalizePermissionDenials(raw: unknown): PermissionDenial[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const denials: PermissionDenial[] = []
  for (const item of raw) {
    if (!isRecord(item) || typeof item.action !== "string" || !item.action.trim()) continue
    denials.push({
      kind: "permission_denied",
      action: item.action,
      displayName: typeof item.displayName === "string" ? item.displayName : undefined,
      tool: typeof item.tool === "string" ? item.tool : undefined,
      target: typeof item.target === "string" ? item.target : undefined,
      suggestedRule: typeof item.suggestedRule === "string" ? item.suggestedRule : undefined,
      source: item.source === "stderr" ? "stderr" : "result",
      at: typeof item.at === "string" ? item.at : nowIso(),
    })
  }
  return denials.length ? denials : undefined
}

export function normalizeDegradedParams(raw: unknown): ParamDegradation[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const list: ParamDegradation[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    if (item.field !== "reasoningEffort" && item.field !== "contextWindow") continue
    if (typeof item.from !== "string" || !item.from) continue
    list.push({
      field: item.field,
      from: item.from,
      to: typeof item.to === "string" ? item.to : "",
      reason: typeof item.reason === "string" ? item.reason : "",
    })
  }
  return list.length ? list : undefined
}

export function normalizeApproval(raw: unknown): TaskApproval | undefined {
  if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.question !== "string") return undefined
  const status = raw.status === "approved" || raw.status === "denied" ? raw.status : "pending"
  const decision = raw.decision === "allow" || raw.decision === "deny" ? raw.decision : undefined
  const riskLevel = raw.riskLevel === "low_risk" || raw.riskLevel === "high_risk" ? raw.riskLevel : undefined
  const actor = raw.actor === "host" || raw.actor === "user" ? raw.actor : undefined
  const riskReasons = Array.isArray(raw.riskReasons)
    ? raw.riskReasons.filter((item): item is string => typeof item === "string" && item.length > 0)
    : undefined
  return {
    id: raw.id,
    question: raw.question,
    command: typeof raw.command === "string" ? raw.command.slice(0, 4000) : undefined,
    status,
    requestedAt: typeof raw.requestedAt === "string" ? raw.requestedAt : nowIso(),
    resolvedAt: typeof raw.resolvedAt === "string" ? raw.resolvedAt : undefined,
    decision,
    ...(riskLevel ? { riskLevel } : {}),
    ...(riskReasons?.length ? { riskReasons } : {}),
    ...(typeof raw.hostAssessment === "string" && raw.hostAssessment ? { hostAssessment: raw.hostAssessment } : {}),
    ...(actor ? { actor } : {}),
    ...(raw.escalatedToUser === true ? { escalatedToUser: true } : {}),
    ...(typeof raw.batchDigest === "string" && raw.batchDigest ? { batchDigest: raw.batchDigest } : {}),
  }
}

export function normalizeRun(raw: unknown): TeamRun | null {
  if (!isRecord(raw)) return null
  if (typeof raw.id !== "string") return null
  const status = ["running", "completed", "failed", "cancelled"].includes(String(raw.status))
    ? (raw.status as TeamRun["status"])
    : "running"
  return {
    id: raw.id,
    title: typeof raw.title === "string" ? raw.title : raw.id,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : nowIso(),
    taskIds: Array.isArray(raw.taskIds) ? raw.taskIds.filter((id): id is string => typeof id === "string") : [],
    status,
    executionMode: normalizeExecutionMode(raw.executionMode),
  }
}

export function isTerminalStatus(status: TeamTask["status"]): boolean {
  return (
    status === "succeeded" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted" ||
    status === "blocked_by_upstream"
  )
}

export type PublicTask = TeamTask

/** Third argument of `publicTask`: a bare boolean or `{ compact?: boolean }`. */
export type PublicTaskOptions = boolean | { compact?: boolean }

export function resolveCompact(options?: PublicTaskOptions): boolean {
  if (typeof options === "boolean") return options
  return options?.compact === true
}

/**
 * Outbound task projection. `compact` bounds the prompt/result to snapshot
 * budgets and marks the truncated fields; the default keeps the full prompt
 * and the usual 64KB result bound.
 */
export function publicTask(task: TeamTask, eventLimit = 80, options?: PublicTaskOptions): PublicTask {
  const compact = resolveCompact(options)
  const events = task.events.slice(-Math.max(0, eventLimit))
  if (!compact) {
    const rawResult = task.result
    const resultExceeded = Boolean(rawResult && Buffer.byteLength(rawResult, "utf8") > MAX_TASK_RESULT_BYTES)
    return {
      ...task,
      result: rawResult ? truncateBytes(rawResult, MAX_TASK_RESULT_BYTES) : rawResult,
      ...(resultExceeded ? { resultTruncated: true } : {}),
      events,
    }
  }
  const projected: PublicTask = { ...task, events }
  if (task.prompt.length > COMPACT_PROMPT_CHARS) {
    projected.prompt = task.prompt.slice(0, COMPACT_PROMPT_CHARS)
    projected.promptTruncated = true
  }
  if (task.result && task.result.length > COMPACT_RESULT_CHARS) {
    projected.result = task.result.slice(0, COMPACT_RESULT_CHARS)
    projected.resultTruncated = true
  }
  return projected
}
