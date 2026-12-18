/**
 * Pure, DOM-free Token HUD text formatter (D1/D2).
 *
 * Split out from the UI so both the browser bundle and node tests share one
 * implementation of the truthful three-state contract:
 * - verified: terminal summary, normal text.
 * - partial: live / not-yet-terminal, labelled 实时/未终态.
 * - unreported (or no usage): 未上报, never an estimate.
 *
 * Only reported numbers are formatted; nothing here estimates tokens.
 */

export interface UsageHudInput {
  status: "verified" | "partial" | "unreported"
  input: number
  cacheRead: number
  cacheCreation: number
  output: number
  reasoning?: number
  cacheHitRate?: number | null
}

function compact(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0"
  if (value >= 1_000_000) {
    const n = value / 1_000_000
    return `${Number.isInteger(n) ? n : n.toFixed(1)}M`
  }
  if (value >= 1000) {
    const n = value / 1000
    return `${Number.isInteger(n) ? n : n.toFixed(1)}K`
  }
  return String(Math.round(value))
}

/** Render the HUD line for a task's usage (or undefined legacy task). */
export function tokenHudText(usage: UsageHudInput | undefined): string {
  if (!usage || usage.status === "unreported") return "Tokens 未上报"
  const partial = usage.status === "partial"
  const rate = usage.cacheHitRate
  const hit = typeof rate === "number" && Number.isFinite(rate) ? `命中 ${Math.round(rate * 100)}%` : "命中 —"
  const inputTotal = usage.input + usage.cacheCreation
  const parts = [
    `缓存读 ${compact(usage.cacheRead)}(${hit})`,
    `输入 ${compact(inputTotal)}(新 ${compact(usage.input)}/写 ${compact(usage.cacheCreation)})`,
    `输出 ${compact(usage.output)}`,
  ]
  if (typeof usage.reasoning === "number" && usage.reasoning > 0) parts.push(`推理 ${compact(usage.reasoning)}`)
  parts.push(partial ? "实时/未终态" : "verified")
  return `Tokens ${parts.join(" · ")}`
}
