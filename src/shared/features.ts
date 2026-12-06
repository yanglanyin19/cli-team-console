/**
 * Orthogonal runtime switches shared by the server, the UI and the tests.
 *
 * Every switch is independent: disabling one only degrades the read or
 * assembly path it owns. None of them ever opens a second write path, and the
 * single task/meeting write path stays the only writer.
 */
import type { FeatureFlags } from "./types.js"

export type FeatureSwitchName = keyof FeatureFlags

export interface FeatureSwitchDescriptor {
  name: FeatureSwitchName
  /** Environment variable that turns the switch off. */
  env: string
  label: string
  description: string
  defaultEnabled: boolean
  /** Declared for a later phase; no read or write path consumes it yet. */
  reserved?: boolean
}

export const FEATURE_SWITCHES: readonly FeatureSwitchDescriptor[] = [
  {
    name: "avatarCustomUpload",
    env: "CLI_TEAM_AVATAR_CUSTOM_UPLOAD",
    label: "自定义头像",
    description: "关闭后隐藏并拒绝自定义头像上传，CLI 一律回退内置动物形象。",
    defaultEnabled: true,
  },
  {
    name: "adapterStructuredErrors",
    env: "CLI_TEAM_ADAPTER_STRUCTURED_ERRORS",
    label: "结构化 CLI 错误",
    description: "关闭后仅退回基础错误文本抽取与展示；仍禁止静默换模型与自动重试。",
    defaultEnabled: true,
  },
  {
    name: "meetingOrder",
    env: "CLI_TEAM_MEETING_ORDER",
    label: "会议顺序表",
    description: "关闭后前端隐藏重排控件，服务端回退确定性 providerId 目录序；历史会议读取与权责隔离守卫不变。",
    defaultEnabled: true,
  },
  {
    name: "chairGovernance",
    env: "CLI_TEAM_MEETING_CHAIR_GOVERNANCE",
    label: "主席治理",
    description: "关闭后跳过主席开场与最终裁决，退化为普通顺序讨论；历史治理字段只读展示。",
    defaultEnabled: true,
  },
  {
    name: "flowDataSource",
    env: "CLI_TEAM_FLOW_DATA_SOURCE",
    label: "流程 DAG 读投影",
    description: "关闭后流程视图切回旧的状态读投影；单一事实写路径与增量字段不受影响。",
    defaultEnabled: true,
  },
  {
    name: "flowCanvas",
    env: "CLI_TEAM_FLOW_CANVAS",
    label: "流程画布",
    description: "关闭后流程视图退回静态分层泳道：缩放、平移、键盘导航与增量渲染全部停用；读投影与写路径不受影响。",
    defaultEnabled: true,
  },
  {
    name: "memberView",
    env: "CLI_TEAM_MEMBER_VIEW",
    label: "团队成员视图",
    description: "关闭后 UI 回退 Provider 基础视图，任务派发不装配成员 brief 与协作上下文。",
    defaultEnabled: true,
  },
  {
    name: "meetingCrossProcess",
    env: "CLI_TEAM_MEETING_CROSS_PROCESS",
    label: "跨进程会议一致性",
    description: "关闭后回退单进程会议锁与现有磁盘刷新；只读诊断（进程身份、来源、会议诊断）不受影响。",
    defaultEnabled: true,
  },
  {
    name: "meetingAdjudicationParsing",
    env: "CLI_TEAM_MEETING_ADJUDICATION_PARSING",
    label: "主席终裁解析",
    description: "关闭后保留当前严格降级策略，仅展示主席原始正文，不写结构化裁决。",
    defaultEnabled: true,
  },
  {
    name: "antigravityScopedHeadless",
    env: "CLI_TEAM_AGY_SCOPED_HEADLESS",
    label: "Antigravity 受控 headless",
    description: "关闭后不生成会话级 --settings（仍保留 --mode/--effort/--add-dir）；解析与 soft-deny 诊断不受开关门控。",
    defaultEnabled: true,
  },
  {
    name: "antigravityAcpTransport",
    env: "CLI_TEAM_AGY_ACP_TRANSPORT",
    label: "Antigravity ACP 通道",
    description: "关闭时任务全部走 Phase 1 headless；开启为 Phase 2 灰度预留，当前不发生作用。",
    defaultEnabled: false,
  },
]

const SWITCH_BY_NAME = new Map(FEATURE_SWITCHES.map((entry) => [entry.name, entry]))

export function featureSwitch(name: FeatureSwitchName): FeatureSwitchDescriptor {
  const descriptor = SWITCH_BY_NAME.get(name)
  if (!descriptor) throw new Error(`未知开关: ${name}`)
  return descriptor
}

/** Only an explicit off value disables a switch; anything else keeps it on. */
export function switchEnabled(raw: string | undefined, fallback = true): boolean {
  if (raw === undefined) return fallback
  const value = raw.trim().toLowerCase()
  if (!value) return fallback
  return !(value === "0" || value === "false" || value === "off")
}

export const DEFAULT_FEATURE_FLAGS: FeatureFlags = Object.fromEntries(
  FEATURE_SWITCHES.map((entry) => [entry.name, entry.defaultEnabled]),
) as unknown as FeatureFlags

/**
 * Validate a transported feature object. Unknown keys are dropped and a
 * missing key falls back to its documented default, so an older server or an
 * older UI can never silently turn a switch on or off.
 */
export function normalizeFeatureFlags(value: unknown): FeatureFlags {
  const record = typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
  const flags = { ...DEFAULT_FEATURE_FLAGS }
  for (const entry of FEATURE_SWITCHES) {
    const raw = record[entry.name]
    if (typeof raw === "boolean") flags[entry.name] = raw
    else if (typeof raw === "string") flags[entry.name] = switchEnabled(raw, entry.defaultEnabled)
  }
  return flags
}
