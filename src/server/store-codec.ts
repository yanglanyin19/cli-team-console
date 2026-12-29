import type {
  ExecutionReceipt,
  ParamDegradation,
  PermissionDenial,
  TaskApproval,
  TaskEvent,
  TaskModelSnapshot,
  TeamRun,
  TeamTask,
  WatchdogPrompt,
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

const s = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)
const n = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined)
const strArr = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined)
const one = <T extends string>(v: unknown, a: readonly T[]): T | undefined => (a.includes(v as T) ? (v as T) : undefined)
const stripU = <T extends Record<string, unknown>>(o: T): T => {
  for (const k in o) if (o[k] === undefined) delete o[k]
  return o
}

export function normalizeTask(raw: unknown): TeamTask | null {
  if (!isRecord(raw)) return null
  if (typeof raw.id !== "string" || typeof raw.runId !== "string" || typeof raw.providerId !== "string") return null
  if (typeof raw.title !== "string" || typeof raw.prompt !== "string" || typeof raw.cwd !== "string") return null
  const allowed = ["queued", "running", "waiting_approval", "succeeded", "failed", "cancelled", "interrupted", "blocked_by_upstream"] as const
  const events = Array.isArray(raw.events)
    ? raw.events.filter(isRecord).map((item) => ({
        seq: n(item.seq) ?? 0,
        at: s(item.at) ?? nowIso(),
        type: (s(item.type) ?? "raw") as TaskEvent["type"],
        role: s(item.role) as TaskEvent["role"] | undefined,
        text: s(item.text) ?? "",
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
    sessionId: raw.sessionId ? s(raw.sessionId)?.slice(0, 200) || undefined : undefined,
    providerId: raw.providerId,
    providerName: s(raw.providerName) ?? raw.providerId,
    title: s(raw.title) ?? "",
    prompt: s(raw.prompt) ?? "",
    mode: raw.mode === "edit" ? "edit" : "read",
    model: s(raw.model) ?? "",
    reasoningEffort: s(raw.reasoningEffort),
    contextWindow: s(raw.contextWindow),
    status: one(raw.status, allowed) ?? "interrupted",
    createdAt: s(raw.createdAt) ?? nowIso(),
    startedAt: s(raw.startedAt),
    finishedAt: s(raw.finishedAt),
    cwd: raw.cwd,
    providerSessionId: s(raw.providerSessionId),
    driftedSessionId: s(raw.driftedSessionId),
    resumeMode: raw.resumeMode === "native" || raw.resumeMode === "context" ? raw.resumeMode : "none",
    skillIds: strArr(raw.skillIds) ?? [],
    injectedSkills: strArr(raw.injectedSkills) ?? [],
    events,
    approval: normalizeApproval(raw.approval),
    pendingApprovals: Array.isArray(raw.pendingApprovals)
      ? raw.pendingApprovals.map(normalizeApproval).filter((item): item is TaskApproval => item !== undefined)
      : undefined,
    degradedParams: normalizeDegradedParams(raw.degradedParams),
    result: s(raw.result),
    error: s(raw.error),
    exitCode: n(raw.exitCode),
    progress: { phase, label: s(progress.label) ?? "" },
    // Legacy records have no dependency data: empty deps, standalone, first attempt.
    dependsOn: normalizeDependsOn(raw.dependsOn),
    order: n(raw.order) !== undefined && Number.isInteger(raw.order) ? (raw.order as number) : undefined,
    executionMode: normalizeExecutionMode(raw.executionMode),
    attempt: normalizeAttempt(raw.attempt),
    blockedByUpstream: Array.isArray(raw.blockedByUpstream) ? normalizeDependsOn(raw.blockedByUpstream) : undefined,
    permissionDenials: normalizePermissionDenials(raw.permissionDenials),
    memberSnapshot: normalizeMemberSnapshot(raw.memberSnapshot),
  }
  for (const key of ["ownerPid", "ownerStartTime", "instanceNumber"] as const) {
    if (typeof raw[key] === (key === "ownerStartTime" ? "string" : "number")) (task as unknown as Record<string, unknown>)[key] = raw[key]
  }
  for (const key of ["scopePaths", "modifiedFiles", "crossModifiedFiles"] as const) {
    const arr = strArr(raw[key])
    if (arr) task[key] = arr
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
    const snapshot: TaskModelSnapshot = stripU({
      model: String(ms.model),
      billing: one(ms.billing, ["free", "paid", "unknown"] as const),
      billingSource: s(ms.billingSource),
      contextMax: typeof ms.contextMax === "number" && Number.isFinite(ms.contextMax) ? ms.contextMax : undefined,
      contextSource: one(ms.contextSource, ["user", "config", "unknown"] as const),
      source: s(ms.source),
      frozenAt: s(ms.frozenAt),
    }) as TaskModelSnapshot
    task.modelSnapshot = snapshot
  }
  // S2-3：旧任务没有 usage 字段时保持 undefined，不强填假零。
  const usage = normalizeTaskUsage(raw.usage)
  if (usage) task.usage = usage
  const receipt = normalizeExecutionReceipt(raw.executionReceipt)
  if (receipt) task.executionReceipt = receipt
  return task
}

/** 0.29.0 P1-2: 持久化白名单严格归一化 ExecutionReceipt，避免重启/驱逐重载丢证据。 */
export function normalizeExecutionReceipt(raw: unknown): ExecutionReceipt | undefined {
  if (!isRecord(raw)) return undefined
  const transport = one(raw.transport, ["headless", "acp"] as const)
  const resumeMode = one(raw.resumeMode, ["native", "context", "none"] as const)
  if (!transport || !resumeMode) return undefined
  const degradedReasons = strArr(raw.degradedReasons)
  return stripU({
    requestedModel: s(raw.requestedModel),
    effectiveModel: s(raw.effectiveModel),
    transport,
    resumeMode,
    sessionDrifted: typeof raw.sessionDrifted === "boolean" ? raw.sessionDrifted : undefined,
    expectedSessionId: s(raw.expectedSessionId),
    actualSessionId: s(raw.actualSessionId),
    fallbackReason: s(raw.fallbackReason),
    degradedReasons: degradedReasons?.length ? degradedReasons : undefined,
    updatedAt: s(raw.updatedAt) ?? nowIso(),
  }) as ExecutionReceipt
}

export function normalizePermissionDenials(raw: unknown): PermissionDenial[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const denials: PermissionDenial[] = []
  for (const item of raw) {
    if (!isRecord(item) || typeof item.action !== "string" || !item.action.trim()) continue
    denials.push({
      kind: "permission_denied",
      action: item.action,
      displayName: s(item.displayName),
      tool: s(item.tool),
      target: s(item.target),
      suggestedRule: s(item.suggestedRule),
      source: item.source === "stderr" ? "stderr" : "result",
      at: s(item.at) ?? nowIso(),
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
      to: s(item.to) ?? "",
      reason: s(item.reason) ?? "",
    })
  }
  return list.length ? list : undefined
}

export function normalizeApproval(raw: unknown): TaskApproval | undefined {
  if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.question !== "string") return undefined
  const status = one(raw.status, ["approved", "denied"] as const) ?? "pending"
  const riskReasons = strArr(raw.riskReasons)?.filter((x) => x.length > 0)
  return {
    ...stripU({
      riskLevel: one(raw.riskLevel, ["low_risk", "high_risk"] as const),
      riskReasons: riskReasons?.length ? riskReasons : undefined,
      hostAssessment: s(raw.hostAssessment) || undefined,
      actor: one(raw.actor, ["host", "user"] as const),
      escalatedToUser: raw.escalatedToUser === true ? true : undefined,
      batchDigest: s(raw.batchDigest) || undefined,
    }),
    id: raw.id,
    question: raw.question,
    command: s(raw.command)?.slice(0, 4000),
    status,
    requestedAt: s(raw.requestedAt) ?? nowIso(),
    resolvedAt: s(raw.resolvedAt),
    decision: one(raw.decision, ["allow", "deny"] as const),
  } as TaskApproval
}

export function normalizeRun(raw: unknown): TeamRun | null {
  if (!isRecord(raw) || typeof raw.id !== "string") return null
  return {
    id: raw.id,
    title: s(raw.title) ?? raw.id,
    createdAt: s(raw.createdAt) ?? nowIso(),
    taskIds: strArr(raw.taskIds) ?? [],
    status: one(raw.status, ["running", "completed", "failed", "cancelled"] as const) ?? "running",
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
