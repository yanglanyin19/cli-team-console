/**
 * Conductor Shell & Multi-CLI Team Meeting orchestrator (v0.25.0).
 *
 * Pure bridge layer — zero built-in LLM inference. The user selects one
 * installed CLI as the Conductor Shell ("借壳主控") to coordinate multiple
 * Worker CLIs in parallel or roundtable discussions via isolated tasks.
 */
import { PROVIDER_CATALOG } from "../shared/providers.js"
import type { DelegateInput, ProviderHealth, TeamConfig } from "../shared/types.js"

const CATALOG_ORDER: string[] = PROVIDER_CATALOG.map((entry) => entry.id)

export type MeetingMode = "parallel" | "roundtable"

export const MAX_MEETING_WORKERS = 8

export interface WorkerParamOverride {
  model?: string
  reasoningEffort?: string
  contextWindow?: string
}

export type WorkerProviderSpec = string | ({ providerId: string } & WorkerParamOverride)

export interface TeamMeetingRequest {
  topic: string
  conductorProviderId?: string
  workerProviderIds: WorkerProviderSpec[]
  /** Optional per-provider param overrides; missing fields inherit settings-page defaults. */
  workerOverrides?: Record<string, WorkerParamOverride>
  mode?: MeetingMode
  cwd?: string
  readOnly?: boolean
}

export interface TeamMeetingPlan {
  title: string
  mode: MeetingMode
  conductorProviderId: string
  workerProviderIds: string[]
  delegateInput: DelegateInput
}

function providerRank(id: string, health?: Record<string, ProviderHealth>): number {
  const installed = health?.[id]?.installed === true ? 0 : 1000
  const idx = CATALOG_ORDER.indexOf(id)
  return installed + (idx >= 0 ? idx : 500)
}

/**
 * Resolve the effective Conductor Shell provider id from config + health.
 * - An explicitly requested id that is missing or disabled fails closed.
 * - When omitted, prefer saved config, then enabled+installed providers in
 *   catalog order, then the first enabled provider.
 */
export function resolveConductorProviderId(
  config: TeamConfig,
  requested?: string,
  health?: Record<string, ProviderHealth>,
): string {
  const providers = config.providers ?? {}
  if (requested !== undefined) {
    const explicit = requested.trim()
    if (explicit) {
      const target = providers[explicit]
      if (!target || !target.enabled) {
        throw new Error(`指定的主控 CLI 不可用或未启用：${explicit}`)
      }
      return explicit
    }
  }
  const saved = config.conductorProviderId?.trim()
  if (saved && providers[saved]?.enabled) return saved
  const enabled = Object.values(providers)
    .filter((p) => p.enabled)
    .sort((a, b) => providerRank(a.id, health) - providerRank(b.id, health) || a.name.localeCompare(b.name))
  return enabled[0]?.id ?? ""
}

/**
 * Build a deterministic, isolated DelegateInput for a multi-CLI team meeting.
 * - `parallel`: every Worker CLI responds independently in parallel, followed by a
 *   Conductor synthesis task that depends on all worker outputs.
 * - `roundtable`: Worker CLIs take turns sequentially (`dependsOnIndexes` includes
 *   every preceding worker so downstream sees all prior summaries), ending with
 *   the Conductor CLI synthesizing the final decision.
 */
export function buildTeamMeetingPlan(
  config: TeamConfig,
  req: TeamMeetingRequest,
  health?: Record<string, ProviderHealth>,
): TeamMeetingPlan {
  const topic = req.topic.trim()
  if (!topic) throw new Error("请填写团队会议议题（topic 不能为空）")
  if (req.mode !== undefined && req.mode !== "parallel" && req.mode !== "roundtable") {
    throw new Error(`不支持的会议模式：${String(req.mode)}（仅支持 parallel 或 roundtable）`)
  }
  const mode: MeetingMode = req.mode ?? "parallel"
  const providers = config.providers ?? {}

  const conductorId = resolveConductorProviderId(config, req.conductorProviderId, health)
  if (!conductorId) {
    throw new Error("当前没有可用的主控 CLI，请先在设置中启用至少一个 CLI")
  }

  if (!Array.isArray(req.workerProviderIds)) {
    throw new Error("workerProviderIds 必须是数组")
  }
  const cleanField = (value: unknown, label: string, max: number): string | undefined => {
    if (value === undefined) return undefined
    if (typeof value !== "string") throw new Error(`${label} 必须是字符串`)
    const trimmed = value.trim()
    if (!trimmed) return undefined
    if (trimmed.length > max) throw new Error(`${label} 长度不能超过 ${max}`)
    return trimmed
  }
  const cleanOverride = (raw: unknown, label: string): WorkerParamOverride => {
    if (raw === undefined) return {}
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${label} 必须是对象`)
    const record = raw as Record<string, unknown>
    for (const key of Object.keys(record)) {
      if (!["providerId", "model", "reasoningEffort", "contextWindow"].includes(key)) throw new Error(`${label} 不支持字段 ${key}`)
    }
    const model = cleanField(record.model, `${label}.model`, 200)
    const reasoningEffort = cleanField(record.reasoningEffort, `${label}.reasoningEffort`, 80)
    const contextWindow = cleanField(record.contextWindow, `${label}.contextWindow`, 40)
    return {
      ...(model !== undefined ? { model } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    }
  }
  const overridesMap = req.workerOverrides ?? {}
  if (!overridesMap || typeof overridesMap !== "object" || Array.isArray(overridesMap)) {
    throw new Error("workerOverrides 必须是对象")
  }
  const uniqueWorkers: string[] = []
  const overrideByWorker = new Map<string, WorkerParamOverride>()
  for (const rawSpec of req.workerProviderIds) {
    const inline = typeof rawSpec === "string" ? {} : cleanOverride(rawSpec, "workerProviderIds[]")
    const rawId = typeof rawSpec === "string" ? rawSpec : rawSpec?.providerId
    if (typeof rawId !== "string") throw new Error("workerProviderIds 只能包含字符串 ID 或含 providerId 的对象")
    const id = rawId.trim()
    if (!id) throw new Error("workerProviderIds 包含空的 CLI ID")
    if (!providers[id]?.enabled) {
      throw new Error(`指定的参会 CLI 不存在或未启用：${id}`)
    }
    if (!uniqueWorkers.includes(id)) uniqueWorkers.push(id)
    const merged = { ...cleanOverride(overridesMap[id], `workerOverrides.${id}`), ...overrideByWorker.get(id), ...inline }
    overrideByWorker.set(id, merged)
  }
  for (const key of Object.keys(overridesMap)) cleanOverride(overridesMap[key], `workerOverrides.${key}`)
  if (uniqueWorkers.length === 0) {
    throw new Error("请至少选择 1 个已启用的参会 CLI")
  }
  if (uniqueWorkers.length > MAX_MEETING_WORKERS) {
    throw new Error(`单次团队会议最多支持 ${MAX_MEETING_WORKERS} 个参会 CLI`)
  }

  const conductorName = providers[conductorId]?.name ?? conductorId
  const workerNames = uniqueWorkers.map((id) => providers[id]?.name ?? id)
  const title = `团队会议（${mode === "roundtable" ? "圆桌接力" : "并行会诊"}）：${topic.slice(0, 60)}`
  const cwd = req.cwd?.trim() || undefined
  const readOnly = req.readOnly !== false
  const tasks: DelegateInput["tasks"] = []
  const workerIndexes = uniqueWorkers.map((_, i) => i)

  uniqueWorkers.forEach((providerId, index) => {
    const name = providers[providerId]?.name ?? providerId
    const override = overrideByWorker.get(providerId) ?? {}
    const dependsOnIndexes = mode === "roundtable" && index > 0 ? Array.from({ length: index }, (_, prev) => prev) : undefined
    const prompt = [
      `团队会议发言（主持：${conductorName}，${mode === "roundtable" ? "圆桌接力" : "并行会诊"}）。成员：${workerNames.join("、")}。你是 ${name}。`,
      dependsOnIndexes ? "参考前面参会者只读摘要（若某成员标注【成员缺席】，请知悉其缺席原因并继续补位）补充差异、风险与更优方案，避免套话。" : "直接给出独立方案、核心依据与风险，简洁具体。",
      "",
      `议题：${topic}`,
    ].join("\n")

    tasks.push({
      title: `${name} · 会议发言`,
      prompt,
      providerId,
      cwd,
      mode: readOnly ? "read" : "edit",
      ...(override.model !== undefined ? { model: override.model } : {}),
      ...(override.reasoningEffort !== undefined ? { reasoningEffort: override.reasoningEffort } : {}),
      ...(override.contextWindow !== undefined ? { contextWindow: override.contextWindow } : {}),
      ...(dependsOnIndexes ? { dependsOnIndexes } : {}),
    })
  })

  // Append Conductor synthesis task whenever there are 2+ participants or conductor isn't the sole worker.
  if (uniqueWorkers.length >= 2 || (uniqueWorkers.length === 1 && uniqueWorkers[0] !== conductorId)) {
    const synthPrompt = [
      `你是会议主控（借壳：${conductorName}）。参会：${workerNames.join("、")}。`,
      "汇总各 CLI 只读摘要，指出分歧并给出最终可执行结论与下一步清单。",
      "",
      `原始议题：${topic}`,
    ].join("\n")
    tasks.push({
      title: `${conductorName} · 主控汇总拍板`,
      prompt: synthPrompt,
      providerId: conductorId,
      cwd,
      mode: "read",
      dependsOnIndexes: [...workerIndexes],
    })
  }

  return {
    title,
    mode,
    conductorProviderId: conductorId,
    workerProviderIds: uniqueWorkers,
    delegateInput: {
      title,
      executionMode: mode === "roundtable" ? "serial" : "parallel",
      tasks,
    },
  }
}
