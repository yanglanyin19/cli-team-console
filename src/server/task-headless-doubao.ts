/**
 * Doubao stderr internal-noise folding and headless output normalization helpers.
 */
import { ev, isRecord } from "./util.js"

const DOUBAO_NOISE_EVENT_RE = /^(?:im_request_|im_stream_|im_task_|cli_task_|cli_device_ready|cli_input_skills_loaded|cli_runtime_update_|sandbox_prepared)/

export function classifyDoubaoInternalNoise(line: string): { isNoise: boolean; eventName?: string } {
  const match = /^\[cli-chat\]\s*(\{.+\})\s*$/.exec(line.trim())
  if (!match) return { isNoise: false }
  try {
    const parsed = JSON.parse(match[1]) as unknown
    if (!isRecord(parsed)) return { isNoise: false }
    const level = typeof parsed.level === "string" ? parsed.level.toLowerCase() : ""
    const eventName = typeof parsed.eventName === "string" ? parsed.eventName : ""
    if (level === "info" && DOUBAO_NOISE_EVENT_RE.test(eventName)) {
      return { isNoise: true, eventName }
    }
  } catch {
    // Non-JSON lines are preserved verbatim.
  }
  return { isNoise: false }
}

/** Folds consecutive Doubao info-level noise lines into a single summary raw event. */
export class DoubaoNoiseFolder {
  private count = 0
  private lastEventName = ""

  absorb(line: string): boolean {
    const noise = classifyDoubaoInternalNoise(line)
    if (!noise.isNoise) return false
    this.count += 1
    this.lastEventName = noise.eventName ?? this.lastEventName
    return true
  }

  flush(): { type: "raw"; role: "system"; text: string; data?: Record<string, unknown> } | undefined {
    if (this.count <= 0) return undefined
    const count = this.count
    const lastEventName = this.lastEventName
    this.count = 0
    this.lastEventName = ""
    return ev("raw", "system", `[豆包内部状态已折叠 ${count} 条${lastEventName ? `，最近: ${lastEventName}` : ""}]`, {
      stream: "stderr",
      internalNoise: true,
      noiseGroup: "doubao_im",
      collapsedCount: count,
      ...(lastEventName ? { lastEventName } : {}),
    })
  }
}

export function isStructuredJsonLine(rawLine: string): boolean {
  const trimmed = rawLine.trim()
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false
  try {
    return isRecord(JSON.parse(trimmed) as unknown)
  } catch {
    return false
  }
}
