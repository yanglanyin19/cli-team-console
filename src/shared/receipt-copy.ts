/**
 * Pure plain-Chinese copy dictionary for the conversation/task receipt bar.
 *
 * Keeps technical protocol enums (`resumeMode`, `degradedParams`,
 * `capabilityVerified`, `protocolDrift`) out of first-layer visible text;
 * raw keys belong only inside collapsed `<details>` or `title` attributes.
 */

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
  hasWorktree?: boolean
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
    ? input.hasWorktree
      ? "隔离副本（不改原目录）"
      : "可能改动原目录"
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
  } else if (input.mode === "edit" && input.hasWorktree) {
    nextAction = "可在「查看改动」中审查差异后再决定是否合并。"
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
