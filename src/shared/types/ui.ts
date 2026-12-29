/**
 * Layer 1 contracts — UI-facing presentation primitives.
 *
 * Pure type-only module: exports only types/interfaces and imports nothing from
 * the other `types/*` layers. This keeps the dependency graph a strict DAG
 * (`ui` ← `provider` ← `session` ← `config`).
 */

export type TeamView = "flow" | "chat"

export type SkillSource = "builtin" | "trusted" | "host" | "cli"

export interface SkillCatalogEntry {
  id: string
  name: string
  description: string
  source: SkillSource
  originLabel?: string
  providerId?: string
}

export interface HostMcpServerSummary {
  name: string
  transport: "stdio" | "http" | "sse" | "unknown"
  source: string
  snippet: string
}

export type ThemePreset = "system" | "graphite" | "paper" | "mist"

export type AppearanceMaterial = "obsidian-prism" | "liquid-glass" | "frosted-glass" | "solid"

export type AppearancePalette = "obsidian" | "warm" | "crystal" | "alabaster"

export type AccentPreset = "cobalt" | "cyan" | "amber" | "emerald" | "iris" | "custom"

export type DialogLayout = "right" | "bottom"

export type ChatSendKey = "enter" | "mod-enter"

export type AvatarSource = "builtin" | "custom"

/**
 * Per-CLI (or team-wide default) avatar selection.
 * `builtin` keeps the shipped animal artwork; `custom` points at a file the
 * server validated and renamed inside `<pluginDataDir>/avatars/`.
 */
export interface AvatarConfig {
  source: AvatarSource
  /** Built-in animal id; falls back to the CLI's own animal, then the generic one. */
  builtinId?: string
  /** Server-controlled file name inside the controlled avatar directory. */
  customFile?: string
  /** sha256 prefix of the stored bytes; also the URL cache-buster. */
  contentHash?: string
  updatedAt?: number
}

/**
 * How much read-only collaboration context a member may see.
 * - `none`: nothing is shared.
 * - `current_session`: whitelisted summaries of the tasks of the same session.
 * - `upstream_summary`: whitelisted summaries of this task's upstream tasks only.
 */
export type TeamContextScope = "none" | "current_session" | "upstream_summary"

export type WatchdogMode = "notify" | "auto"

export interface WatchdogConfig {
  /** notify（默认）= 只提示并等待用户决定；auto = 旧版到达阈值即终止（显式开启才生效）。 */
  mode?: WatchdogMode
  /** 无输出多久后提示/判定（默认 120000ms，可配）。 */
  idleTimeoutMs?: number
  /** 自动硬上限（从开始无输出累计超过该值才自动终止）；0 或缺省表示关闭。 */
  autoKillAfterMs?: number
  /** ACP 热会话空闲提示/回收阈值（默认 300000ms）。 */
  acpIdleTimeoutMs?: number
  /** 多信号判活模式（off / shadow / enforce，默认 shadow）。 */
  multiSignalMode?: "off" | "shadow" | "enforce"
}

export interface WatchdogLivenessSignals {
  alive: boolean
  outputBytes: number
  outputChanged: boolean
  cpuMsDelta: number
  childCount: number
  childSetChanged: boolean
  logMtimeChanged: boolean
  taskFileMtimeChanged: boolean
  /** 多信号判活影子结论：进程存活本身永远不足以判为活跃。 */
  shadowActive: boolean
  shadowReasons: string[]
}

export interface WatchdogSignalSnapshot {
  capturedAt: string
  lastOutputAt: string
  idleMs: number
  childPid: number
  childPids: number[]
  alive: boolean
  cpuMs: number
  outputBytes: number
  logFile?: string
  logMtimeMs?: number
  taskFile?: string
  taskFileMtimeMs?: number
  signals: WatchdogLivenessSignals
}

export interface WatchdogPrompt {
  id: string
  requestedAt: string
  idleMs: number
  idleTimeoutMs: number
  autoKillAfterMs: number
  mode: WatchdogMode
  snapshot: WatchdogSignalSnapshot
}

export interface TaskModelSnapshot {
  model: string
  billing?: "free" | "paid" | "unknown"
  billingSource?: string
  contextMax?: number
  contextSource?: "user" | "config" | "unknown"
  /** 冻结时 CLI/配置来源说明，用于 UI 可核验展示。 */
  source?: string
  frozenAt?: string
}

/** Which resolution layer produced the data directory. */
export type DataDirSource = "env_cli_team" | "env_qoder" | "qoder_home" | "xdg"

/** Identity of the Server process that produced a snapshot. */
export interface ServerIdentity {
  pid: number
  /** Process start time; distinguishes PID reuse. Must not be PID alone. */
  pidStartTime: string
  /** ISO timestamp when this Server process started. */
  startedAt: string
  pluginRoot: string
  dataDir: string
  dataDirSource: DataDirSource
  /** Most recent request-level sessionId seen by this process, when any. */
  sessionId?: string
}

/**
 * Orthogonal runtime switches (v0.29.0).
 *
 * Converged to 4 user-facing switches (`opencodeAcpTransport` replaced
 * the detached `opencodeDaemonPool` switch while keeping featureSwitchCount=4).
 */
export interface FeatureFlags {
  /** Antigravity ACP 通道：关闭时任务走 headless。 */
  antigravityAcpTransport: boolean
  /** 豆包 ACP 通道（`doubao acp serve`）：关闭时任务走 headless。 */
  doubaoAcpTransport: boolean
  /** OpenCode ACP 通道（`opencode acp` stdio）：关闭时任务走 headless。 */
  opencodeAcpTransport: boolean
  /** Headless process watchdog and user-triggered recovery tools. */
  taskWatchdog: boolean
}

export interface SnapshotPerf {
  refreshMs: number
  snapshotMs: number
  totalMs: number
  taskCount: number
}
