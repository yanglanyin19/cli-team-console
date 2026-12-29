/**
 * Orthogonal runtime switches shared by the server, the UI and the tests.
 *
 * v0.29.0 convergence: `opencodeAcpTransport` replaced the detached
 * `opencodeDaemonPool` switch, giving 4 user-facing switches while preserving
 * featureSwitchCount=4.
 */
import type { FeatureFlags } from "./types.js"

export type FeatureSwitchName = keyof FeatureFlags

export interface FeatureSwitchDescriptor {
  name: FeatureSwitchName
  /** Environment variable that overrides the switch. */
  env: string
  label: string
  description: string
  defaultEnabled: boolean
  /** Declared for a later phase; no read or write path consumes it yet. */
  reserved?: boolean
  /** Controls whether the switch is surfaced in the Settings UI (<= 4 user-facing). */
  tier?: "user" | "internal"
}

export type WatchdogMultiSignalMode = "off" | "shadow" | "enforce"

export const FEATURE_SWITCHES: readonly FeatureSwitchDescriptor[] = [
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
    name: "taskWatchdog",
    env: "CLI_TEAM_TASK_WATCHDOG",
    label: "任务看门狗与恢复",
    description: "监控 headless 子进程异常退出/长时无输出：默认只提示不自动终止（可等待/延长/终止），清理进程组，并启用原地重试与换人接盘工具；可设环境变量为 0 回退。",
    defaultEnabled: true,
    tier: "user",
  },
  {
    name: "opencodeAcpTransport",
    env: "CLI_TEAM_OPENCODE_ACP_TRANSPORT",
    label: "OpenCode ACP 通道",
    description: "关闭时走 headless；开启后启用 opencode acp stdio 单会话热复用，失败时显式回退 headless。",
    defaultEnabled: false,
    tier: "user",
  },
]

export const USER_FACING_SWITCH_NAMES = [
  "antigravityAcpTransport",
  "doubaoAcpTransport",
  "taskWatchdog",
  "opencodeAcpTransport",
] as const satisfies readonly FeatureSwitchName[]

/** Settings UI exposes at most 4 user-facing switches. */
export function userFacingFeatureSwitches(): FeatureSwitchDescriptor[] {
  return USER_FACING_SWITCH_NAMES.map((name) => featureSwitch(name))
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
