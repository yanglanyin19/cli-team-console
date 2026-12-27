import { buildTeamMeetingPlan, type WorkerParamOverride, type WorkerProviderSpec } from "../conductor.js"
import type { RequestContext } from "../tasks.js"
import { taskSummary } from "../tasks.js"
import { assertPlainText, isRecord } from "../util.js"
import {
  asPath,
  assertKeys,
  ok,
  resolveDelegateContext,
  stringArray,
  type ToolCallResult,
  type ToolDependencies,
} from "./shared.js"

type Args = Record<string, unknown>
type Deps = ToolDependencies

const OVERRIDE_KEYS = ["model", "reasoningEffort", "contextWindow"]

function parseOverride(value: unknown, label: string): WorkerParamOverride {
  if (!isRecord(value)) throw new Error(`${label} 必须是对象`)
  assertKeys(value, OVERRIDE_KEYS, label)
  const out: WorkerParamOverride = {}
  for (const key of OVERRIDE_KEYS) {
    const raw = value[key]
    if (raw === undefined) continue
    const limit = key === "model" ? 200 : key === "reasoningEffort" ? 80 : 40
    const trimmed = assertPlainText(raw, `${label}.${key}`, limit).trim()
    if (trimmed) out[key as keyof WorkerParamOverride] = trimmed
  }
  return out
}

export async function handleTeamMeetingStart(args: Args, context: RequestContext, deps: Deps): Promise<ToolCallResult> {
  if (process.env.CLI_TEAM_TASK_ID) throw new Error("禁止在子任务进程内递归拉起团队会议")
  assertKeys(args, ["topic", "conductorProviderId", "workerProviderIds", "workerOverrides", "mode", "cwd", "readOnly"], "team_conductor_meeting")
  const topic = assertPlainText(args.topic, "team_conductor_meeting.topic", 4000)
  const conductorProviderId = args.conductorProviderId === undefined
    ? undefined
    : assertPlainText(args.conductorProviderId, "team_conductor_meeting.conductorProviderId", 80)
  if (args.workerProviderIds !== undefined && !Array.isArray(args.workerProviderIds)) {
    throw new Error("team_conductor_meeting.workerProviderIds 必须是数组")
  }
  const rawWorkers = (args.workerProviderIds ?? []) as unknown[]
  if (rawWorkers.length > 8) throw new Error("team_conductor_meeting.workerProviderIds 最多 8 项")
  const workerProviderIds: WorkerProviderSpec[] = rawWorkers.map((item, index) => {
    if (typeof item === "string") return stringArray([item], `team_conductor_meeting.workerProviderIds[${index}]`, 1)[0]
    if (!isRecord(item)) throw new Error("workerProviderIds 项只能是字符串或对象")
    assertKeys(item, ["providerId", ...OVERRIDE_KEYS], `workerProviderIds[${index}]`)
    const providerId = assertPlainText(item.providerId, `workerProviderIds[${index}].providerId`, 80).trim()
    const { providerId: _providerId, ...overrideFields } = item
    return { providerId, ...parseOverride(overrideFields, `workerProviderIds[${index}]`) }
  })
  let workerOverrides: Record<string, WorkerParamOverride> | undefined
  if (args.workerOverrides !== undefined) {
    if (!isRecord(args.workerOverrides)) throw new Error("team_conductor_meeting.workerOverrides 必须是对象")
    workerOverrides = {}
    for (const [providerId, value] of Object.entries(args.workerOverrides)) {
      const id = assertPlainText(providerId, "workerOverrides 键", 80).trim()
      if (!id) throw new Error("workerOverrides 键不能为空")
      workerOverrides[id] = parseOverride(value, `workerOverrides.${id}`)
    }
  }
  if (args.mode !== undefined && (typeof args.mode !== "string" || !["parallel", "roundtable"].includes(args.mode))) {
    throw new Error("team_conductor_meeting.mode 只能是 parallel、roundtable")
  }
  const mode = args.mode as "parallel" | "roundtable" | undefined
  const cwd = asPath(args.cwd, "team_conductor_meeting.cwd")
  if (args.readOnly !== undefined && typeof args.readOnly !== "boolean") {
    throw new Error("team_conductor_meeting.readOnly 必须是布尔值")
  }
  const readOnly = args.readOnly as boolean | undefined
  if (workerProviderIds.length === 0) throw new Error("workerProviderIds 至少 1 个参会 CLI")
  const plan = buildTeamMeetingPlan(deps.store.config, {
    topic, conductorProviderId, workerProviderIds, workerOverrides,
    mode, cwd, readOnly: readOnly ?? true,
  }, deps.store.health)
  const result = await deps.tasks.delegate(plan.delegateInput, resolveDelegateContext(context, plan.delegateInput.tasks))
  return ok(`已拉起团队会议（${plan.mode === "roundtable" ? "圆桌" : "并行会诊"}，主控 ${plan.conductorProviderId}，${result.tasks.length} 任务）`, {
    meeting: { title: plan.title, mode: plan.mode, conductorProviderId: plan.conductorProviderId, workerProviderIds: plan.workerProviderIds },
    run: result.run,
    tasks: result.tasks.map((task) => taskSummary(task)),
  })
}
