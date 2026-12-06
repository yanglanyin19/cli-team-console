/**
 * Pure governance read model + ADR export shared by the server, the UI and the
 * tests. Everything here is read-only: it projects facts already recorded on a
 * meeting and never writes tasks, config or ownership.
 */
import type {
  FeatureFlags,
  Meeting,
  MeetingChairDecisionStatus,
  MeetingDecisionStatus,
  MeetingDissentRecord,
  MeetingFinalDecision,
  MeetingSummaryStatus,
  MeetingUtterance,
} from "./types.js"

export const DECISION_STATUS_LABEL: Record<MeetingDecisionStatus, string> = {
  decided: "已形成结论",
  partial_quorum: "部分达标（低于法定人数）",
  insufficient_quorum: "无有效发言",
  unavailable: "裁决不可用",
  human_override: "人工覆写",
}

export const DECISION_STATUS_TONE: Record<MeetingDecisionStatus, "ok" | "warn" | "failed" | "muted"> = {
  decided: "ok",
  partial_quorum: "warn",
  insufficient_quorum: "failed",
  unavailable: "failed",
  human_override: "muted",
}

export const HUMAN_REVIEW_LABEL: Record<"approved" | "override", string> = {
  approved: "人工已确认",
  override: "人工已覆写",
}

/** 总结阶段状态中文文案。 */
export const SUMMARY_STATUS_LABEL: Record<MeetingSummaryStatus, string> = {
  ok: "正常",
  degraded: "降级",
  failed: "失败",
  skipped: "已跳过",
}

/** 主席终裁阶段状态中文文案。 */
export const CHAIR_DECISION_STATUS_LABEL: Record<MeetingChairDecisionStatus, string> = {
  ok: "正常",
  failed: "失败",
  skipped: "已跳过",
  not_configured: "未配置主席",
}

export interface GovernanceQuorumView {
  /** Minimum number of valid ordinary speakers required. */
  required: number
  /** Participants with at least one valid ordinary (non-chair) utterance. */
  valid: number
  met: boolean
  text: string
}

export interface GovernanceDissentView {
  providerId: string
  providerName: string
  reason: string
  cliError?: MeetingDissentRecord["cliError"]
}

export interface GovernanceFinalView {
  adoptedPoints: string[]
  rejectedDissents: Array<{ providerId?: string; point: string; reason: string }>
  openRisks: string[]
  requiresHumanApproval: boolean
}

export interface GovernanceView {
  /** True when the meeting carries any governance record at all. */
  hasGovernance: boolean
  chairProviderId?: string
  chairName?: string
  decisionStatus?: MeetingDecisionStatus
  decisionLabel: string
  decisionTone: string
  quorum?: GovernanceQuorumView
  dissent: GovernanceDissentView[]
  final?: GovernanceFinalView
  humanReview?: { action: "approved" | "override"; label: string; note?: string; at: string }
  /** Whether the human confirm / override entry may be offered. */
  reviewable: boolean
  reviewBlockedReason?: string
  /** 总结阶段结果状态（旧记录可能缺省）。 */
  summaryStatus?: MeetingSummaryStatus
  /** 总结阶段可读状态文案。 */
  summaryStatusLabel: string
  /** 主席终裁阶段结果状态（旧记录可能缺省）。 */
  chairDecisionStatus?: MeetingChairDecisionStatus
  /** 主席终裁阶段可读状态文案。 */
  chairDecisionStatusLabel: string
}

function orderedIds(meeting: Meeting): string[] {
  const snapshot = meeting.orderSnapshot
  if (snapshot?.orderedParticipantIds.length) return [...snapshot.orderedParticipantIds]
  return meeting.participants.map((participant) => participant.providerId)
}

/** Same rule as the server: a valid speaker has one done ordinary utterance. */
export function validSpeakers(meeting: Meeting): string[] {
  const spoken = new Set<string>()
  for (const utterance of meeting.utterances as MeetingUtterance[]) {
    if (utterance.status !== "done" || !utterance.text.trim()) continue
    if (utterance.phase && utterance.phase !== "round") continue
    spoken.add(utterance.providerId)
  }
  return orderedIds(meeting).filter((id) => spoken.has(id))
}

export function isTerminalMeeting(meeting: Meeting): boolean {
  return meeting.status === "finished" || meeting.status === "stopped" || meeting.status === "failed"
}

function participantName(meeting: Meeting, providerId: string): string {
  return meeting.participants.find((participant) => participant.providerId === providerId)?.providerName ?? providerId
}

/**
 * Read-only projection of everything the governance panel shows. Works for
 * legacy meetings without any governance field (`hasGovernance: false`).
 */
export function governanceView(meeting: Meeting, flags?: FeatureFlags): GovernanceView {
  const chairId = meeting.chairProviderId
  const decisionStatus = meeting.decisionStatus
  const final = meeting.finalDecision
  const dissentRecords = meeting.dissentRecords ?? []
  const hasGovernance = !!chairId || !!decisionStatus || !!final || dissentRecords.length > 0 || !!meeting.humanReview

  let quorum: GovernanceQuorumView | undefined
  if (meeting.quorumConfig || decisionStatus) {
    const required = meeting.quorumConfig?.minValidSpeakers ?? 1
    const valid = validSpeakers(meeting).length
    const met = valid >= required
    quorum = {
      required,
      valid,
      met,
      text: met
        ? `法定人数达标：有效发言 ${valid} / 需要 ${required}`
        : `法定人数未达标：有效发言 ${valid} / 需要 ${required}`,
    }
  }

  const dissent: GovernanceDissentView[] = dissentRecords.map((record) => ({
    providerId: record.providerId,
    providerName: record.providerName ?? participantName(meeting, record.providerId),
    reason: record.reason,
    cliError: record.cliError,
  }))

  const finalView: GovernanceFinalView | undefined = final
    ? {
        adoptedPoints: [...final.adoptedPoints],
        rejectedDissents: final.rejectedDissents.map((item) => ({
          providerId: item.providerId,
          point: item.point,
          reason: item.reason,
        })),
        openRisks: [...final.openRisks],
        requiresHumanApproval: final.requiresHumanApproval,
      }
    : undefined

  let reviewable = false
  let reviewBlockedReason: string | undefined
  if (!hasGovernance) {
    reviewBlockedReason = "该会议没有治理裁决记录"
  } else if (flags && flags.chairGovernance === false) {
    reviewBlockedReason = "主席治理开关已关闭：历史治理字段只读展示"
  } else if (!isTerminalMeeting(meeting)) {
    reviewBlockedReason = "会议结束后才能确认或覆写裁决"
  } else {
    reviewable = true
  }

  const summaryStatus = meeting.summaryStatus
  const summaryStatusLabel = summaryStatus
    ? (SUMMARY_STATUS_LABEL[summaryStatus] ?? "未记录")
    : "未记录"
  const chairDecisionStatus = meeting.chairDecisionStatus
  const chairDecisionStatusLabel = chairDecisionStatus
    ? (CHAIR_DECISION_STATUS_LABEL[chairDecisionStatus] ?? "未记录")
    : "未记录"

  return {
    hasGovernance,
    chairProviderId: chairId,
    chairName: chairId ? participantName(meeting, chairId) : undefined,
    decisionStatus,
    decisionLabel: decisionStatus ? DECISION_STATUS_LABEL[decisionStatus] : "未记录裁决状态",
    decisionTone: decisionStatus ? DECISION_STATUS_TONE[decisionStatus] : "muted",
    quorum,
    dissent,
    final: finalView,
    humanReview: meeting.humanReview
      ? {
          action: meeting.humanReview.action,
          label: HUMAN_REVIEW_LABEL[meeting.humanReview.action],
          note: meeting.humanReview.note,
          at: meeting.humanReview.at,
        }
      : undefined,
    reviewable,
    reviewBlockedReason,
    summaryStatus,
    summaryStatusLabel,
    chairDecisionStatus,
    chairDecisionStatusLabel,
  }
}

function bulletList(items: readonly string[], empty: string): string[] {
  if (!items.length) return [`- ${empty}`]
  return items.map((item) => `- ${item}`)
}

/** 根据会议记录事实判断主席原始终裁正文状态文案（纯函数、只读）。 */
function chairFinalTextStatus(meeting: Meeting, hasChairFinalText: boolean): string {
  if (!hasChairFinalText) return "未记录"
  const warnings = meeting.parseWarnings ?? []
  const isTruncated = warnings.some((warning) => warning.includes("截断"))
  const isFiltered = warnings.some((warning) => warning.includes("过滤"))
  if (isTruncated && isFiltered) return "已截断且已清洗"
  if (isTruncated) return "已截断"
  if (isFiltered) return "已清洗"
  return "未截断"
}

/**
 * ADR (Architecture Decision Record) Markdown for one meeting.
 * Pure and read-only: the same meeting facts always produce the same document.
 */
export function buildMeetingAdr(meeting: Meeting, generatedAt = new Date().toISOString()): string {
  const view = governanceView(meeting)
  const order = orderedIds(meeting)
  const hasChairFinalText =
    typeof meeting.chairFinalText === "string" && meeting.chairFinalText.trim().length > 0
  const lines: string[] = [
    `# ADR：${meeting.topic}`,
    "",
    `- 会议 ID：${meeting.id}`,
    `- 状态：${meeting.status}`,
    `- 创建时间：${meeting.createdAt}`,
    `- 结束时间：${meeting.finishedAt ?? "（未结束）"}`,
    `- 参与者：${meeting.participants.map((item) => item.providerName).join("、") || "（无）"}`,
    `- 发言顺序：${order.map((id) => participantName(meeting, id)).join(" → ") || "（无）"}`,
    `- 主席：${view.chairName ?? "（未设主席）"}`,
    `- 轮次：${meeting.rounds}`,
    `- 导出时间：${generatedAt}`,
    "",
    "## 决策状态",
    "",
    `- ${view.decisionLabel}${view.decisionStatus ? `（${view.decisionStatus}）` : ""}`,
    view.quorum ? `- ${view.quorum.text}` : "- 未记录法定人数",
    `- 总结状态：${view.summaryStatusLabel}`,
    `- 主席状态：${view.chairDecisionStatusLabel}`,
    "",
    "## 采纳要点",
    "",
    ...bulletList(view.final?.adoptedPoints ?? [], "（无采纳要点）"),
    "",
    "## 未采纳异议",
    "",
    ...(view.final?.rejectedDissents.length
      ? view.final.rejectedDissents.map((item) =>
          `- ${item.point ? `${item.point}：` : ""}${item.reason}${item.providerId ? `（提出方：${participantName(meeting, item.providerId)}）` : ""}`,
        )
      : ["- （无未采纳异议）"]),
    "",
    "## 残余风险",
    "",
    ...bulletList(view.final?.openRisks ?? [], "（无残余风险）"),
    "",
    "## 缺席与异议记录",
    "",
    ...(view.dissent.length
      ? view.dissent.map((item) => `- ${item.providerName}（${item.providerId}）：${item.reason}`)
      : ["- （无缺席记录）"]),
    "",
    "## 人工确认",
    "",
    view.humanReview
      ? `- ${view.humanReview.label}（${view.humanReview.at}）${view.humanReview.note ? `：${view.humanReview.note}` : ""}`
      : `- 未人工确认${view.final?.requiresHumanApproval ? "（该裁决要求人工确认）" : ""}`,
    "",
    "## 会议纪要",
    "",
    meeting.summary?.text?.trim() || "（本次会议未生成结论）",
    "",
    "## 主席原始终裁",
    "",
    hasChairFinalText ? meeting.chairFinalText! : "- （未记录主席原始终裁正文）",
    "",
    `- 原文状态：${chairFinalTextStatus(meeting, hasChairFinalText)}`,
    "",
    "---",
    "",
    "本 ADR 由会议治理记录只读导出：不含任何任务归属、配置或代码写入。",
    "",
  ]
  return lines.join("\n")
}

/** Compact governance line used by list views and history entries. */
export function governanceSummaryLine(meeting: Meeting): string {
  const view = governanceView(meeting)
  if (!view.hasGovernance) return ""
  const parts = [view.decisionLabel]
  if (view.quorum) parts.push(`有效发言 ${view.quorum.valid}/${view.quorum.required}`)
  if (view.humanReview) parts.push(view.humanReview.label)
  parts.push(`总结：${view.summaryStatusLabel}`)
  parts.push(`主席：${view.chairDecisionStatusLabel}`)
  return parts.join(" · ")
}

export type { MeetingFinalDecision }
