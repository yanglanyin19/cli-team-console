/**
 * Pure plain-Chinese copy dictionary for the conversation/task receipt bar.
 *
 * Keeps technical protocol enums (`resumeMode`, `degradedParams`,
 * `capabilityVerified`, `protocolDrift`) out of first-layer visible text;
 * raw keys belong only inside collapsed `<details>` or `title` attributes.
 */

import type { DeliveryVerdict, ExecutionReceipt } from "./types.js"

export type { DeliveryVerdict }

export type ReceiptResumeMode = "native" | "context" | "none"
export type ReceiptCapabilityVerified = "captured" | "documented" | "unverified"

export interface ReceiptDriftHint {
  status: "aligned" | "drift" | "unverified"
  capabilityVerified?: ReceiptCapabilityVerified
  fixtureAnchor?: string
  detectedVersion?: string
  detail?: string
}

export interface ReceiptCopyInput {
  resumeMode?: ReceiptResumeMode
  mode?: "read" | "edit"
  acpWarmActive?: boolean
  degradedCount?: number
  redactionCount?: number
  truncated?: boolean
  capabilityVerified?: ReceiptCapabilityVerified
  integration?: "verified" | "documented" | "unverified" | "deprecated"
  protocolDrift?: ReceiptDriftHint
  status?: string
  hostOwnedInStandalone?: boolean
}

export interface ReceiptCopy {
  headline: string
  touchesOriginalDir: string
  nextAction: string
  badges: string[]
}

const RESUME_HEADLINE: Record<ReceiptResumeMode, string> = {
  native: "沿用原生会话继续",
  context: "带摘要接力继续",
  none: "开启全新会话",
}

const DRIFT_STATUS_LABEL: Record<ReceiptDriftHint["status"], string> = {
  aligned: "与基线版本一致",
  drift: "检测到版本偏移",
  unverified: "尚未核验协议基线",
}

const VERIFIED_LABEL: Record<ReceiptCapabilityVerified, string> = {
  captured: "实机抓包基线",
  documented: "文档约定",
  unverified: "未实机核验",
}

/** Pure mapping from task/provider/health facts to plain-Chinese receipt copy. */
export function buildReceiptCopy(input: ReceiptCopyInput): ReceiptCopy {
  const resumeMode: ReceiptResumeMode = input.resumeMode ?? "none"
  const headline = input.acpWarmActive ? "热会话直接复用" : RESUME_HEADLINE[resumeMode]

  const touchesOriginalDir = input.mode === "edit"
    ? "可能改动原目录"
    : "只读（不改原目录）"

  const badges: string[] = []
  if ((input.degradedCount ?? 0) > 0) badges.push(`已调整 ${input.degradedCount} 项参数`)
  if ((input.redactionCount ?? 0) > 0) badges.push(`已脱敏 ${input.redactionCount} 处`)
  if (input.truncated) badges.push("内容已截断")
  if (input.capabilityVerified === "unverified" || input.integration === "unverified") {
    badges.push("实验性/未核验 CLI")
  } else if (input.integration === "deprecated") {
    badges.push("已停服")
  }
  if (input.protocolDrift?.status === "drift") badges.push("版本有偏移")

  let nextAction: string
  if (input.hostOwnedInStandalone) {
    nextAction = "此任务归原宿主管理，请回原窗口操作。"
  } else if (input.status === "cancelled") {
    nextAction = "任务已取消，可点击「再试一次」或「换个 CLI」继续。"
  } else if (input.status === "failed" || input.status === "interrupted") {
    nextAction = "任务已中断，现场已保留；可重试或换个 CLI 接手。"
  } else if (input.protocolDrift?.status === "drift") {
    nextAction = "当前 CLI 版本与基线不同，如遇异常请展开详情核对版本。"
  } else if (input.mode === "edit") {
    nextAction = "当前为直接可写模式，建议完成后核对目录变更。"
  } else {
    nextAction = "可直接继续追问，或展开详情查看回执参数。"
  }

  return { headline, touchesOriginalDir, nextAction, badges }
}

/** Human + technical detail lines meant strictly for collapsed `<details>`. */
export function buildReceiptDetailLines(input: ReceiptCopyInput & {
  degradedParams?: ReadonlyArray<{ field: string; from: string; to: string; reason?: string }>
}): string[] {
  const lines: string[] = [
    `resumeMode: ${input.acpWarmActive ? "acp_warm" : (input.resumeMode ?? "none")}`,
  ]
  if (input.degradedParams && input.degradedParams.length > 0) {
    for (const p of input.degradedParams) {
      lines.push(`degradedParams: ${p.field} ${p.from} -> ${p.to || "omitted"}${p.reason ? ` (${p.reason})` : ""}`)
    }
  } else {
    lines.push("degradedParams: 0")
  }
  lines.push(`redactionCount: ${input.redactionCount ?? 0}`)
  lines.push(`truncated: ${input.truncated ? "true" : "false"}`)
  if (input.capabilityVerified) {
    lines.push(`capabilityVerified: ${input.capabilityVerified}（${VERIFIED_LABEL[input.capabilityVerified]}）`)
  }
  if (input.protocolDrift) {
    const d = input.protocolDrift
    const parts = [
      `status=${d.status}（${DRIFT_STATUS_LABEL[d.status]}）`,
      d.fixtureAnchor ? `anchor=${d.fixtureAnchor}` : "",
      d.detectedVersion ? `detected=${d.detectedVersion}` : "",
      d.detail ? d.detail : "",
    ].filter(Boolean)
    lines.push(`protocolDrift: ${parts.join(" · ")}`)
  }
  return lines
}

export interface DeliveryVerdictResult {
  verdict: DeliveryVerdict
  label: string
  reason: string
  observedOk: boolean
}

/** Minimal structural task facts needed by computeDeliveryVerdict (satisfied by TeamTask). */
export interface DeliveryVerdictTaskInput {
  status: string
  result?: string
  error?: string
  exitCode?: number
  driftedSessionId?: string
  permissionDenials?: ReadonlyArray<{ kind?: string }>
  events?: ReadonlyArray<{ data?: Record<string, unknown> }>
  executionReceipt?: Partial<Pick<ExecutionReceipt, "sessionDrifted" | "failureAttribution">>
}

const TERMINAL_FAILURE_STATUSES = new Set([
  "failed",
  "cancelled",
  "interrupted",
  "timed_out",
  "blocked_by_upstream",
])

/**
 * Pure delivery verdict derived from observed runtime evidence only.
 * Never upgrades self-reported success text over exit/denial/drift facts,
 * and never triggers an implicit LLM call.
 */
export function computeDeliveryVerdict(
  task: DeliveryVerdictTaskInput | null | undefined,
): DeliveryVerdictResult | null {
  if (!task) return null
  const status = task.status

  if (TERMINAL_FAILURE_STATUSES.has(status)) {
    const detail = task.error?.trim()
    const exitPart = typeof task.exitCode === "number" ? `，退出码 ${task.exitCode}` : ""
    return {
      verdict: "FAIL",
      label: "FAIL",
      reason: `任务终态为 ${status}${exitPart}${detail ? `：${detail}` : ""}，未形成成功交付`,
      observedOk: false,
    }
  }

  if (status !== "succeeded") {
    return null
  }

  const uncertainReasons: string[] = []
  if (!task.result || !task.result.trim()) {
    uncertainReasons.push("状态为成功但结果正文为空或仅含空白")
  }

  const hasDenialEvent = (task.events ?? []).some((event) => event.data?.kind === "permission_denied")
  const hasDenialRecord = (task.permissionDenials ?? []).some((d) => !d.kind || d.kind === "permission_denied")
  if (hasDenialEvent || hasDenialRecord) {
    uncertainReasons.push("执行过程或结果中确认存在权限拒绝（permission_denied）")
  }

  if (task.executionReceipt?.sessionDrifted || Boolean(task.driftedSessionId?.trim())) {
    uncertainReasons.push("检测到会话 ID 漂移（sessionDrifted / driftedSessionId）")
  }

  const attribution = task.executionReceipt?.failureAttribution
  if (attribution) {
    uncertainReasons.push(`执行回执记录了失败归因（${attribution}）`)
  }

  if (uncertainReasons.length > 0) {
    return {
      verdict: "UNCERTAIN",
      label: "UNCERTAIN",
      reason: uncertainReasons.join("；"),
      observedOk: false,
    }
  }

  return {
    verdict: "DONE",
    label: "DONE",
    reason: "已观察到终态成功与非空结果，无拒绝或漂移信号",
    observedOk: true,
  }
}
