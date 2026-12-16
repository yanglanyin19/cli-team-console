import type {
  ApprovalActor,
  ApprovalAuditRecord,
  ApprovalDecision,
  TaskApproval,
  TeamTask,
} from "../shared/types.js"
import type { AcpPermissionOption } from "./acp-runner.js"
import {
  assertApprovalAuthority,
  classifyApprovalRequest,
  computeApprovalBatchDigest,
  type ApprovalClassification,
} from "./approval-policy.js"
import { isTerminalStatus, type Store } from "./store.js"
import {
  clamp,
  isTerminal,
  type ApproveOptions,
  type PendingApprovalEntry,
  type TaskRuntime,
} from "./task-scheduler.js"
import { formatError, isRecord, nowIso, randomId } from "./util.js"

export function detectApprovalPrompt(
  line: string,
): { question: string; command?: string; allowInput: string; denyInput: string } | null {
  const plain = line.replace(/\x1b\[[0-9;]*m/g, " ").replace(/\s+/g, " ").trim()
  if (plain.length < 12 || plain.length > 1200) return null
  if (!/(?:permission|approval|approve|authorize|authorization|allow|permit|confirm)/i.test(plain)) return null
  const yesNo = /(?:\(y\/n\)|\[y\/n\]|\byes\/no\b|\by\/n\b)/i.test(plain)
  const question = /\?/.test(plain) || /press enter|continue\?/i.test(plain)
  if (!yesNo && !question) return null
  if (!yesNo && !/(?:tool|command|file|write|edit|bash|execute|access|modify|proceed|continue)/i.test(plain)) return null
  const command =
    /\bBash\s*\(([^)]+)\)/i.exec(plain)?.[1]?.trim() ||
    /\b(?:command|cmd)\s*[:=]\s*([^\n?]+)/i.exec(plain)?.[1]?.trim()
  return {
    question: clamp(plain, 800),
    command: command ? clamp(command, 2000) : undefined,
    allowInput: yesNo ? "y\n" : "\n",
    denyInput: "n\n",
  }
}

export function toPublicApproval(entry: PendingApprovalEntry): TaskApproval {
  return {
    id: entry.id,
    question: entry.question,
    command: entry.command,
    status: entry.status,
    requestedAt: entry.requestedAt,
    resolvedAt: entry.resolvedAt,
    decision: entry.decision,
    riskLevel: entry.riskLevel,
    riskReasons: entry.riskReasons,
    ...(entry.hostAssessment ? { hostAssessment: entry.hostAssessment } : {}),
    ...(entry.actor ? { actor: entry.actor } : {}),
    ...(entry.escalatedToUser ? { escalatedToUser: true } : {}),
    ...(entry.batchDigest ? { batchDigest: entry.batchDigest } : {}),
  }
}

/** 将多槽队列同步到持久化任务记录；队列非空保持 waiting_approval，清空后恢复 running。 */
export async function syncTaskApprovals(
  store: Store,
  taskId: string,
  runtime: TaskRuntime,
  lastResolved?: TaskApproval,
  workingLabel?: string,
): Promise<void> {
  const queue = runtime.pendingApprovals.map((entry) => toPublicApproval(entry))
  await store.updateTask(
    taskId,
    (current) => {
      if (queue.length > 0) {
        current.pendingApprovals = queue
        current.approval = queue[0]
        if (!isTerminalStatus(current.status)) {
          current.status = "waiting_approval"
          const suffix = queue.length > 1 ? `（队列 ${queue.length} 项）` : ""
          current.progress = {
            phase: "reviewing",
            label: `${queue[0].escalatedToUser ? "等待用户审批" : "等待授权"}${suffix}`,
          }
        }
        return
      }
      current.pendingApprovals = undefined
      if (lastResolved) current.approval = lastResolved
      if (current.status === "waiting_approval") {
        current.status = "running"
        current.progress = { phase: "working", label: workingLabel ?? "执行中" }
      }
    },
    true,
  )
}

function buildAuditRecord(input: {
  taskId: string
  entry: PendingApprovalEntry
  classification: ApprovalClassification
  actor: ApprovalActor
  action: ApprovalDecision | "escalate"
  note?: string
  hostAssessment?: string
  batchDigest?: string
  blockedByGuard?: boolean
}): ApprovalAuditRecord {
  return {
    id: randomId("audit"),
    at: nowIso(),
    taskId: input.taskId,
    approvalId: input.entry.id,
    actor: input.actor,
    action: input.action,
    riskLevel: input.classification.riskLevel,
    reasons: [...input.classification.reasons],
    ...(input.entry.command ? { command: input.entry.command } : {}),
    question: input.entry.question,
    ...(input.hostAssessment ? { hostAssessment: clamp(input.hostAssessment, 1000) } : {}),
    ...(input.note ? { note: clamp(input.note, 500) } : {}),
    ...(input.batchDigest ? { batchDigest: input.batchDigest } : {}),
    ...(input.blockedByGuard ? { blockedByGuard: true } : {}),
  }
}

/**
 * 审批放行/拒绝统一入口：严格“先独立落盘审计 → 硬拦截鉴权 → 再写回 stdin/ACP”。
 */
export async function approveTask(
  store: Store,
  runtimeFor: (taskId: string) => TaskRuntime,
  taskId: string,
  decision: ApprovalDecision,
  optionsOrNote?: string | ApproveOptions,
  legacyCommand?: string,
): Promise<TeamTask> {
  if (decision !== "allow" && decision !== "deny") throw new Error("decision 只能是 allow 或 deny")
  const opts: ApproveOptions =
    typeof optionsOrNote === "string"
      ? { actor: "user", note: optionsOrNote, command: legacyCommand }
      : isRecord(optionsOrNote)
        ? (optionsOrNote as ApproveOptions)
        : { actor: "user", command: legacyCommand }
  const actor: ApprovalActor = opts.actor === "host" ? "host" : "user"
  const command = opts.command
  const note = opts.note
  const task = store.getTask(taskId)
  if (!task) throw new Error(`任务不存在: ${taskId}`)
  const runtime = runtimeFor(taskId)
  const targetIndex = opts.approvalId
    ? runtime.pendingApprovals.findIndex((item) => item.id === opts.approvalId)
    : 0
  if (task.status !== "waiting_approval" || targetIndex < 0 || !runtime.pendingApprovals[targetIndex]) {
    throw new Error(opts.approvalId ? `未找到等待中的授权请求: ${opts.approvalId}` : "该任务当前没有等待中的授权请求")
  }
  const entry = runtime.pendingApprovals[targetIndex]
  const effectiveCommand = decision === "allow" && command?.trim() ? command.trim() : entry.command
  const classification = classifyApprovalRequest({
    question: entry.question,
    command: effectiveCommand,
    tool: entry.tool,
    target: entry.target,
    taskCwd: task.cwd,
    worktreePath: task.worktreePath,
    channel: entry.channel,
  })

  try {
    assertApprovalAuthority({ actor, decision, classification })
  } catch (guardError) {
    const blockedRecord = buildAuditRecord({
      taskId,
      entry: { ...entry, command: effectiveCommand },
      classification,
      actor,
      action: decision,
      note,
      hostAssessment: opts.hostAssessment ?? classification.summaryZh,
      batchDigest: opts.batchDigest,
      blockedByGuard: true,
    })
    await store.appendApprovalAudit(blockedRecord as unknown as Record<string, unknown>).catch(() => undefined)
    store.appendEvent(taskId, {
      type: "status",
      role: "system",
      text: `高危栅栏已拦截宿主放行：${formatError(guardError)}`,
      data: {
        kind: "approval_blocked_by_guard",
        approvalId: entry.id,
        actor,
        riskLevel: classification.riskLevel,
        reasons: classification.reasons,
      },
    })
    throw guardError
  }

  const hostAssessment = opts.hostAssessment?.trim() || entry.hostAssessment || classification.summaryZh
  if (entry.channel === "acp") {
    if (!runtime.acp || entry.acpRequestId === undefined) {
      throw new Error("ACP 会话未保持等待中的权限请求")
    }
  } else {
    const stdin = runtime.child?.stdin
    if (!stdin || stdin.destroyed || !stdin.writable) {
      throw new Error("CLI 没有保持可写的标准输入，无法从插件回传授权；请在 CLI 原终端完成确认。")
    }
  }

  const auditRecord = buildAuditRecord({
    taskId,
    entry: { ...entry, command: effectiveCommand },
    classification,
    actor,
    action: decision,
    note,
    hostAssessment,
    batchDigest: opts.batchDigest,
  })
  await store.appendApprovalAudit(auditRecord as unknown as Record<string, unknown>)

  if (entry.channel === "acp" && runtime.acp && entry.acpRequestId !== undefined) {
    runtime.acp.runner.respondPermission(entry.acpRequestId, decision, entry.acpOptions ?? [], entry.acpGeneration)
    if (decision === "allow" && effectiveCommand) {
      runtime.warmAcp?.approvedCache.add(effectiveCommand)
    }
  } else if (runtime.child?.stdin) {
    const edited = command?.trim()
    runtime.child.stdin.write(
      decision === "allow" && edited ? `${edited}\n` : decision === "allow" ? (entry.allowInput ?? "y\n") : (entry.denyInput ?? "n\n"),
      "utf8",
    )
  }

  runtime.pendingApprovals.splice(targetIndex, 1)
  const at = nowIso()
  const resolved: TaskApproval = {
    ...toPublicApproval(entry),
    command: effectiveCommand,
    status: decision === "allow" ? "approved" : "denied",
    decision,
    resolvedAt: at,
    actor,
    hostAssessment,
    riskLevel: classification.riskLevel,
    riskReasons: classification.reasons,
    ...(opts.batchDigest ? { batchDigest: opts.batchDigest } : {}),
  }
  await syncTaskApprovals(
    store,
    taskId,
    runtime,
    resolved,
    decision === "allow" ? "授权通过，继续执行" : "已拒绝授权",
  )
  const actorLabel = actor === "host" ? "宿主代理" : "用户"
  store.appendEvent(taskId, {
    type: "status",
    role: "system",
    text:
      decision === "allow"
        ? `${actorLabel}允许了一次 CLI 授权请求（${classification.riskLevel}）`
        : `${actorLabel}拒绝了 CLI 授权请求（${classification.riskLevel}）`,
    data: {
      kind: "approval_resolved",
      approvalId: entry.id,
      approvalDecision: decision,
      decision,
      actor,
      riskLevel: classification.riskLevel,
      hostAssessment,
      note: note ? clamp(note, 500) : undefined,
      ...(opts.batchDigest ? { batchDigest: opts.batchDigest } : {}),
    },
  })
  return store.getTask(taskId) as TeamTask
}

export async function hostReviewApproval(
  store: Store,
  runtimeFor: (taskId: string) => TaskRuntime,
  input: {
    taskId: string
    approvalId?: string
    action: "allow" | "deny" | "escalate"
    hostAssessment: string
    note?: string
  },
): Promise<TeamTask> {
  if (input.action === "allow" || input.action === "deny") {
    return await approveTask(store, runtimeFor, input.taskId, input.action, {
      actor: "host",
      approvalId: input.approvalId,
      hostAssessment: input.hostAssessment,
      note: input.note,
    })
  }
  if (input.action !== "escalate") throw new Error("action 只能是 allow、deny 或 escalate")
  const task = store.getTask(input.taskId)
  if (!task) throw new Error(`任务不存在: ${input.taskId}`)
  const runtime = runtimeFor(input.taskId)
  const targetIndex = input.approvalId
    ? runtime.pendingApprovals.findIndex((item) => item.id === input.approvalId)
    : 0
  if (task.status !== "waiting_approval" || targetIndex < 0 || !runtime.pendingApprovals[targetIndex]) {
    throw new Error("该任务当前没有等待中的授权请求")
  }
  const entry = runtime.pendingApprovals[targetIndex]
  const assessment = clamp(input.hostAssessment.trim() || entry.classification.summaryZh, 1000)
  const auditRecord = buildAuditRecord({
    taskId: input.taskId,
    entry,
    classification: entry.classification,
    actor: "host",
    action: "escalate",
    hostAssessment: assessment,
    note: input.note,
  })
  await store.appendApprovalAudit(auditRecord as unknown as Record<string, unknown>)
  entry.hostAssessment = assessment
  entry.escalatedToUser = true
  entry.actor = "host"
  await syncTaskApprovals(store, input.taskId, runtime)
  store.appendEvent(input.taskId, {
    type: "status",
    role: "system",
    text: `宿主已升级至用户审批：${assessment}`,
    data: {
      kind: "approval_escalated",
      approvalId: entry.id,
      actor: "host",
      riskLevel: entry.classification.riskLevel,
      hostAssessment: assessment,
    },
  })
  return store.getTask(input.taskId) as TeamTask
}

/**
 * 汇总当前所有 waiting_approval 任务的待审请求种子（与快照下发 batchDigest 的口径一致）。
 * 批量审批允许传入“全量摘要”，因此这里必须覆盖全部任务而不是某个子集。
 */
export function collectPendingSeed(
  store: Store,
): Array<{ taskId: string; approvalId: string; command?: string; question: string }> {
  const seed: Array<{ taskId: string; approvalId: string; command?: string; question: string }> = []
  for (const task of store.listTasks()) {
    if (task.status !== "waiting_approval") continue
    const queue = task.pendingApprovals?.length ? task.pendingApprovals : task.approval ? [task.approval] : []
    for (const approval of queue) {
      if (approval.status !== "pending") continue
      seed.push({
        taskId: task.id,
        approvalId: approval.id,
        command: approval.command,
        question: approval.question,
      })
    }
  }
  return seed
}

export async function approveBatch(  store: Store,
  runtimeFor: (taskId: string) => TaskRuntime,
  input: {
    items: Array<{ taskId: string; approvalId: string; command?: string }>
    decision: ApprovalDecision
    batchDigest: string
    note?: string
  },
): Promise<TeamTask[]> {
  if (input.decision !== "allow" && input.decision !== "deny") throw new Error("decision 只能是 allow 或 deny")
  if (!input.items.length) throw new Error("批量审批 items 不能为空")
  const resolvedEntries: Array<{ taskId: string; approvalId: string; command?: string; question: string }> = []
  for (const item of input.items) {
    const task = store.getTask(item.taskId)
    if (!task || task.status !== "waiting_approval") {
      throw new Error(`任务当前不在等待审批状态：${item.taskId}`)
    }
    const runtime = runtimeFor(item.taskId)
    const entry = runtime.pendingApprovals.find((candidate) => candidate.id === item.approvalId)
    if (!entry) throw new Error(`待审请求不存在或已失效：${item.taskId}/${item.approvalId}`)
    resolvedEntries.push({
      taskId: item.taskId,
      approvalId: item.approvalId,
      command: entry.command,
      question: entry.question,
    })
  }
  const actualDigest = computeApprovalBatchDigest(resolvedEntries)
  if (actualDigest !== input.batchDigest) {
    // 快照下发的 batchDigest 覆盖“当前全部待审请求”；当 UI 只批量处理其中一部分
    // （例如只处理当前会话内的任务）时，请求子集的摘要必然与全量摘要不同。
    // 接受“全量摘要”同样合法，避免多任务同时待审批时批量放行必报错。
    const fullDigest = computeApprovalBatchDigest(collectPendingSeed(store))
    if (input.batchDigest !== fullDigest) {
      throw new Error(`审批批次摘要不匹配（预期 ${actualDigest}，收到 ${input.batchDigest}），可能已有新增或变更，请刷新后确认`)
    }
  }
  const updated: TeamTask[] = []
  for (const item of input.items) {
    updated.push(
      await approveTask(store, runtimeFor, item.taskId, input.decision, {
        actor: "user",
        approvalId: item.approvalId,
        command: item.command,
        note: input.note,
        batchDigest: input.batchDigest,
      }),
    )
  }
  return updated
}

export function enqueueApproval(
  store: Store,
  taskId: string,
  runtime: TaskRuntime,
  spec: {
    channel: "acp" | "stdin"
    question: string
    command?: string
    tool?: string
    target?: string
    allowInput?: string
    denyInput?: string
    acpRequestId?: string | number
    acpOptions?: AcpPermissionOption[]
    acpGeneration?: number
    suggestedAllowRule?: string
    acpEventData?: Record<string, unknown>
  },
): PendingApprovalEntry | null {
  const task = store.getTask(taskId)
  if (!task || isTerminal(task.status)) return null
  if (
    spec.channel === "acp" &&
    spec.acpRequestId !== undefined &&
    runtime.pendingApprovals.some((item) => item.acpRequestId === spec.acpRequestId)
  ) {
    return null
  }
  if (
    spec.channel === "stdin" &&
    runtime.pendingApprovals.some((item) => item.channel === "stdin" && item.question === spec.question)
  ) {
    return null
  }
  const classification = classifyApprovalRequest({
    question: spec.question,
    command: spec.command,
    tool: spec.tool,
    target: spec.target,
    taskCwd: task.cwd,
    worktreePath: task.worktreePath,
    channel: spec.channel,
  })
  const entry: PendingApprovalEntry = {
    id: randomId("approval"),
    question: spec.question,
    command: spec.command,
    status: "pending",
    requestedAt: nowIso(),
    channel: spec.channel,
    allowInput: spec.allowInput,
    denyInput: spec.denyInput,
    acpRequestId: spec.acpRequestId,
    acpOptions: spec.acpOptions,
    acpGeneration: spec.acpGeneration,
    classification,
    riskLevel: classification.riskLevel,
    riskReasons: [...classification.reasons],
    tool: spec.tool,
    target: spec.target,
  }
  runtime.pendingApprovals.push(entry)
  void syncTaskApprovals(store, taskId, runtime)
  const publicApproval = toPublicApproval(entry)
  store.appendEvent(taskId, {
    type: "status",
    role: "system",
    text:
      spec.suggestedAllowRule
        ? `CLI 请求授权（${classification.riskLevel}）：${spec.question}（可在全局 allow 中加入 ${spec.suggestedAllowRule} 以减少弹窗）`
        : `CLI 请求授权（${classification.riskLevel}）：${spec.question}`,
    data: {
      ...spec.acpEventData,
      approval: publicApproval,
      riskLevel: classification.riskLevel,
      riskReasons: classification.reasons,
    },
  })
  return entry
}

export function requestApproval(
  store: Store,
  taskId: string,
  runtime: TaskRuntime,
  detected: { question: string; command?: string; allowInput: string; denyInput: string },
): void {
  enqueueApproval(store, taskId, runtime, {
    channel: "stdin",
    question: detected.question,
    command: detected.command,
    allowInput: detected.allowInput,
    denyInput: detected.denyInput,
  })
}
