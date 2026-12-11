/**
 * Orthogonal runtime switches shared by the server, the UI and the tests.
 *
 * Every switch is independent: disabling one only degrades the read or
 * assembly path it owns. None of them ever opens a second write path, and the
 * single task write path stays the only writer.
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
    description: "关闭时走 headless；开启后启用 ACP 实时审批与单会话热复用。",
    defaultEnabled: false,
  },
  {
    name: "healthProbeCache",
    env: "CLI_TEAM_HEALTH_PROBE_CACHE",
    label: "健康探测缓存与退避",
    description: "开启后健康探测结果带 live/cache/stale-cache 来源，并在失败后指数退避；关闭时保持旧探测路径。",
    defaultEnabled: false,
  },
  {
    name: "storeIdleSkipScan",
    env: "CLI_TEAM_STORE_IDLE_SKIP_SCAN",
    label: "单写者空闲跳扫",
    description: "开启后单写者无外部变更时跳过 tasks 全量盘扫；只读实例仍全量扫描以保持多进程一致。",
    defaultEnabled: false,
  },
  {
    name: "eventFrameCoalesce",
    env: "CLI_TEAM_EVENT_FRAME_COALESCE",
    label: "24ms 事件合帧",
    description: "开启后高频 message/raw 输出按 24ms 合帧；终态/审批/错误/取消立即落盘。",
    defaultEnabled: false,
  },
  {
    name: "capabilityNegotiation",
    env: "CLI_TEAM_CAPABILITY_NEGOTIATION",
    label: "扩展能力协商",
    description: "开启后对 opencode 等不支持的思考/上下文参数显式记录 degradedParams；关闭时保持旧参数路径。",
    defaultEnabled: false,
  },
  {
    name: "startupSnapshotPrebuild",
    env: "CLI_TEAM_STARTUP_SNAPSHOT_PREBUILD",
    label: "启动期快照预构建",
    description: "开启后 initialize 等待启动期首个快照构建完成；关闭时保持非阻塞 initialize 与旧首包路径。",
    defaultEnabled: false,
  },
  {
    name: "taskWatchdog",
    env: "CLI_TEAM_TASK_WATCHDOG",
    label: "任务看门狗与恢复",
    description: "开启后监控 headless 子进程异常退出/长时无输出、清理进程组，并启用原地重试与换人接盘工具；关闭时保持旧路径。",
    defaultEnabled: false,
  },
  {
    name: "wslCliBridge",
    env: "CLI_TEAM_WSL_CLI_BRIDGE",
    label: "WSL CLI 桥接",
    description: "开启后允许探测并执行 WSL 发行版内的 CLI（仅发行版本地路径，拒绝 /mnt 落点）；关闭时只走宿主链路。验收通过后默认开启。",
    defaultEnabled: false,
  },
  {
    name: "sessionT3Layout",
    env: "CLI_TEAM_WORKBENCH_LAYOUT",
    label: "对话工作台三栏布局",
    description: "开启后对话视图采用三栏工作台（左会话栏 / 中对话 / 右工具事件与审批检查器），窄屏自动折叠；关闭时保持单列布局。验收通过后默认开启。",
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
