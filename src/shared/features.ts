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
  /** Retained for backward compatibility; scheduled for removal in a later release. */
  deprecated?: boolean
  /** Controls whether the switch is surfaced in the Settings UI (<= 5 user-facing). */
  tier?: "user" | "internal" | "legacy"
}

export type WatchdogMultiSignalMode = "off" | "shadow" | "enforce"

/**
 * Resolve watchdog multi-signal mode into a single enum (`off | shadow | enforce`).
 * Prefers explicit `CLI_TEAM_WATCHDOG_MULTI_SIGNAL` when set; otherwise derives
 * from the legacy `watchdogMultiSignalShadow` / `watchdogMultiSignalEnforce` booleans.
 */
export function resolveWatchdogMultiSignalMode(input: {
  modeEnv?: string
  shadow?: boolean
  enforce?: boolean
}): WatchdogMultiSignalMode {
  const normalized = input.modeEnv?.trim().toLowerCase()
  if (normalized === "off" || normalized === "shadow" || normalized === "enforce") return normalized
  if (input.enforce) return "enforce"
  if (input.shadow) return "shadow"
  return "off"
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
    tier: "user",
  },
  {
    name: "doubaoAcpTransport",
    env: "CLI_TEAM_DOUBAO_ACP_TRANSPORT",
    label: "豆包 ACP 通道",
    description: "关闭时走 headless；开启后启用 doubao acp serve 单会话热复用，失败自动回退 headless。",
    defaultEnabled: false,
    tier: "user",
  },
  {
    name: "healthProbeCache",
    env: "CLI_TEAM_HEALTH_PROBE_CACHE",
    label: "健康探测缓存与退避",
    description: "健康探测结果带 live/cache/stale-cache 来源，并在失败后指数退避；可设环境变量为 0 回退旧探测路径。",
    defaultEnabled: true,
  },
  {
    name: "storeIdleSkipScan",
    env: "CLI_TEAM_STORE_IDLE_SKIP_SCAN",
    label: "单写者空闲跳扫",
    description: "单写者无外部变更时跳过 tasks 全量盘扫；只读实例仍全量扫描以保持多进程一致；可设环境变量为 0 回退。",
    defaultEnabled: true,
  },
  {
    name: "eventFrameCoalesce",
    env: "CLI_TEAM_EVENT_FRAME_COALESCE",
    label: "24ms 事件合帧",
    description: "高频 message/raw 输出按 24ms 合帧；终态/审批/错误/取消立即落盘；可设环境变量为 0 回退。",
    defaultEnabled: true,
  },
  {
    name: "capabilityNegotiation",
    env: "CLI_TEAM_CAPABILITY_NEGOTIATION",
    label: "扩展能力协商",
    description: "对 opencode 等不支持的思考/上下文参数显式记录 degradedParams；可设环境变量为 0 回退。",
    defaultEnabled: true,
  },
  {
    name: "taskWatchdog",
    env: "CLI_TEAM_TASK_WATCHDOG",
    label: "任务看门狗与恢复",
    description: "监控 headless 子进程异常退出/长时无输出：默认只提示不自动终止（可等待/延长/终止），清理进程组，并启用原地重试与换人接盘工具；可设环境变量为 0 回退。",
    defaultEnabled: true,
    tier: "user",
  },
  {
    name: "wslCliBridge",
    env: "CLI_TEAM_WSL_CLI_BRIDGE",
    label: "WSL CLI 桥接",
    description: "开启后允许探测并执行 WSL 发行版内的 CLI（仅发行版本地路径，拒绝 /mnt 落点）；关闭时只走宿主链路。验收通过后默认开启。",
    defaultEnabled: false,
    tier: "user",
  },
  {
    name: "sessionT3Layout",
    env: "CLI_TEAM_WORKBENCH_LAYOUT",
    label: "对话工作台三栏布局",
    description: "已废弃兼容项：保留环境变量解析直至下个大版本移除；关闭时保持单列布局。",
    defaultEnabled: false,
    deprecated: true,
    tier: "legacy",
  },
  {
    name: "mergeWorktreeReview",
    env: "CLI_TEAM_MERGE_WORKTREE_REVIEW",
    label: "Worktree Diff 审查与合并",
    description: "开启后展示 Worktree Unified Diff 抽屉、merge-tree 冲突预检与安全本地合并闭环；关闭时保持只读隔离。",
    defaultEnabled: false,
    tier: "user",
  },
  {
    name: "snapshotDiskCache",
    env: "CLI_TEAM_SNAPSHOT_DISK_CACHE",
    label: "首屏磁盘快照缓存",
    description: "开启后首屏先返回上次持久化的快照并在后台刷新探活/模型；关闭时每次都等待存储初始化完成再构建快照。",
    defaultEnabled: true,
  },
  {
    name: "incrementalSnapshot",
    env: "CLI_TEAM_INCREMENTAL_SNAPSHOT",
    label: "增量快照",
    description: "开启后轮询只返回变更任务增量并由前端合并，合并失败自动全量对账；关闭时每次返回完整任务列表。",
    defaultEnabled: true,
  },
  {
    name: "eventDrivenRefresh",
    env: "CLI_TEAM_EVENT_DRIVEN_REFRESH",
    label: "事件驱动刷新",
    description: "开启后 standalone SSE 推送 revision 变更并触发刷新；关闭或通道断开时回退 1s/4s 轮询。",
    defaultEnabled: true,
  },
  {
    name: "uiStreamFrameCoalesce",
    env: "CLI_TEAM_UI_FRAME_COALESCE",
    label: "UI 流式合帧",
    description: "开启后同一帧内的多次快照补丁合并为一次 DOM 更新；关闭时每次快照立即渲染。",
    defaultEnabled: true,
  },
  {
    name: "storeCrashFlush",
    env: "CLI_TEAM_STORE_CRASH_FLUSH",
    label: "写盘崩溃保护",
    description: "开启后任务/日志写盘保持 debounce + 原子写，并在进程退出时同步 flush 未落盘缓冲；关闭时只走异步 flush。",
    defaultEnabled: true,
  },
  {
    name: "watchdogMultiSignalShadow",
    env: "CLI_TEAM_WATCHDOG_MULTI_SIGNAL_SHADOW",
    label: "看门狗多信号影子判活",
    description: "开启后每次看门狗判定都把 CPU/日志 mtime/子进程/输出增量多信号结论写入信号日志，仅记录不改变行为；关闭时不采样多信号。",
    defaultEnabled: true,
  },
  {
    name: "watchdogMultiSignalEnforce",
    env: "CLI_TEAM_WATCHDOG_MULTI_SIGNAL_ENFORCE",
    label: "看门狗多信号强制执行",
    description: "开启后自动硬上限/自动模式在多信号影子判活为真时推迟终止、仅在多信号均无活跃迹象时才终止（进程存活本身不得单独作为活跃依据）；默认关闭。",
    defaultEnabled: false,
  },
  {
    name: "sessionProcessReuse",
    env: "CLI_TEAM_SESSION_PROCESS_REUSE",
    label: "会话/进程复用",
    description: "开启后允许同任务同模型基线的 ACP 热会话跨轮次复用；关闭时只复用同一任务内的续轮，禁止跨任务或跨模型复用。",
    defaultEnabled: false,
  },
  {
    name: "opencodeContextInjection",
    env: "CLI_TEAM_OPENCODE_CONTEXT_INJECTION",
    label: "OpenCode 上下文注入",
    description: "开启后对 OpenCode standalone 会话通过 OPENCODE_CONFIG_CONTENT 合并注入任务级上下文上限（已技术验证，不改用户 opencode.json）；关闭时只展示元数据并允许自填。",
    defaultEnabled: true,
  },
  {
    name: "opencodeDaemonPool",
    env: "CLI_TEAM_OPENCODE_DAEMON_POOL",
    label: "OpenCode 守护进程池",
    description: "内部开关：开启后同一工作区的 OpenCode 派发优先复用本机 `opencode serve` 守护进程（--server），获取失败确定性回退普通 headless；默认关闭，不影响用户可见设置。",
    defaultEnabled: false,
    tier: "internal",
  },
]

export const USER_FACING_SWITCH_NAMES = [
  "mergeWorktreeReview",
  "wslCliBridge",
  "antigravityAcpTransport",
  "doubaoAcpTransport",
  "taskWatchdog",
] as const satisfies readonly FeatureSwitchName[]

/** Settings UI exposes at most 5 user-facing switches (0.23.0 D1). */
export function userFacingFeatureSwitches(): FeatureSwitchDescriptor[] {
  return USER_FACING_SWITCH_NAMES.map((name) => featureSwitch(name))
}

export const LEGACY_020_ROLLBACK_SWITCHES = [
  "snapshotDiskCache",
  "incrementalSnapshot",
  "eventDrivenRefresh",
  "uiStreamFrameCoalesce",
  "storeCrashFlush",
  "watchdogMultiSignalShadow",
  "watchdogMultiSignalEnforce",
  "sessionProcessReuse",
  "opencodeContextInjection",
] as const satisfies readonly FeatureSwitchName[]

/** All nine 0.21 switches off must behave like 0.20 defaults (V30). */
export function legacy020Compat(flags: Partial<Record<FeatureSwitchName, boolean>>): boolean {
  return LEGACY_020_ROLLBACK_SWITCHES.every((name) => flags[name] === false)
}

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
