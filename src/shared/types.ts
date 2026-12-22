import type { TaskUsageSummary } from "./usage.js"

export type BuiltinProviderId =
  | "claude"
  | "codex"
  | "codebuddy"
  | "qwen"
  | "doubao"
  | "kimi"
  | "stepcode"
  | "opencode"
  | "antigravity"
  | "minimax"
  | "mimo"
  | "aider"
  | "copilot"
  | "goose"
  | "droid"
  | "cline"
  | "qoder"
export type ProviderId = BuiltinProviderId | string
export type TaskMode = "read" | "edit"
export type TaskStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "interrupted"
  /** Skipped because an upstream dependency did not succeed. */
  | "blocked_by_upstream"
/**
 * How a task relates to the other tasks of its run.
 * - `serial`: chained dependency on the previous task of the batch, executed one at a time.
 * - `parallel`: no implicit dependency, may run concurrently.
 * - `standalone`: independent dispatch (legacy default), rendered in the `implicit_root` lane.
 */
export type TaskExecutionMode = "serial" | "parallel" | "standalone"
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
export type ThemePreset = "system" | "dark" | "light" | "midnight" | "forest" | "sand" | "sakura" | "liquid-glass" | "frosted-glass" | "parchment" | "prism"
export type ApprovalDecision = "allow" | "deny"
export type ApprovalStatus = "pending" | "approved" | "denied"
export type ApprovalRiskLevel = "low_risk" | "high_risk"
export type ApprovalActor = "host" | "user"

export interface ParamDegradation {
  field: "reasoningEffort" | "contextWindow"
  from: string
  to: string
  reason: string
}

export interface ApprovalAuditRecord {
  id: string
  at: string
  taskId: string
  approvalId: string
  actor: ApprovalActor
  action: ApprovalDecision | "escalate"
  riskLevel: ApprovalRiskLevel
  reasons: string[]
  command?: string
  question: string
  hostAssessment?: string
  note?: string
  batchDigest?: string
  blockedByGuard?: boolean
}
export type DialogLayout = "right" | "bottom"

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

/**
 * Lightweight, read-only projection of a CLI provider as a team member.
 * A member never grants permissions: role, capabilities, prompt profile and
 * default skills are recommendations and prompt templates only.
 */
export interface TeamMember {
  memberId: string
  providerId: ProviderId
  displayName: string
  role: string
  capabilities: string[]
  /** Read-only prompt template text; never a tool/approval/sandbox grant. */
  promptProfile: string
  /** Recommended skills only; they are never injected automatically. */
  defaultSkillIds: string[]
  avatarConfig?: AvatarConfig
  contextScope: TeamContextScope
}

/**
 * Immutable member facts frozen on a task at dispatch time. Later edits,
 * renames or removal of the member never change what a historical task shows.
 */
export interface MemberSnapshot {
  readonly memberId: string
  readonly providerId: ProviderId
  readonly displayName: string
  readonly role: string
  readonly capabilities: readonly string[]
  readonly promptProfile: string
  readonly defaultSkillIds: readonly string[]
  readonly avatarConfig?: Readonly<AvatarConfig>
  readonly contextScope: TeamContextScope
  readonly frozenAt: string
}

export interface ProviderCommands {
  version: string[]
  auth: string[]
  install?: string[]
  update: string[]
  checkUpdate?: string[]
  quota?: string[]
  /** Read-only command that lists models from the CLI (e.g. doubao / agy). */
  models?: string[]
}

export type AntigravityPermissionProfile = "strict" | "scoped" | "unrestricted"

/**
 * Declarative permission policy for the Antigravity CLI. It is data only: the
 * server turns it into session-level `--settings` and never grants anything the
 * provider itself would not accept.
 */
export interface ProviderPermissionPolicy {
  profile: AntigravityPermissionProfile
  extraAllowCommands?: string[]
  extraAllowReadUrls?: string[]
  extraAllowMcp?: string[]
  unrestrictedConfirmedAt?: string
}

export interface CustomProviderConfig {
  id: string
  name: string
  executable: string
  args: string[]
  promptMode: "arg" | "stdin"
  outputFormat: "text" | "ndjson"
  modelFlag?: string
  resumeFlag?: string
  keepStdinOpen?: boolean
  color: string
  /** Enable late-orphan process sweeping (CLIs that re-parent background jobs). */
  orphanSweep?: boolean
  /** Extra image names to sweep by name (must be unique to the CLI). */
  orphanImages?: string[]
  /** Official install/deployment documentation page. */
  installUrl?: string
  /** Official product homepage, distinct from the install documentation page. */
  homepageUrl?: string
  updateUrl?: string
}

export interface ProviderConfig {
  id: ProviderId
  name: string
  executable: string
  enabled: boolean
  model: string
  reasoningEffort?: string
  contextWindow?: string
  color: string
  /** Legacy asset source (data URL or `assets/...` path) kept for old configs. */
  avatarAsset?: string
  /** Per-CLI avatar selection; defaults to the built-in animal of this CLI. */
  avatar?: AvatarConfig
  /** Official install/deployment documentation page (安装文档). */
  installUrl: string
  /** Official product homepage (官网), shown as a separate entry from the install docs. */
  homepageUrl: string
  updateUrl: string
  commands: ProviderCommands
  /** Individual-developer availability declared by the catalog. */
  individualUse?: "yes" | "conditional" | "no"
  /** Human-readable availability caveat shown in the UI. */
  individualUseNotice?: string
  /** Explanation shown when the provider has no public update endpoint. */
  updateCheckNote?: string
  /** Enable late-orphan process sweeping after CLI invocations. */
  orphanSweep?: boolean
  /** Image names swept by name in addition to direct children. */
  orphanImages?: string[]
  /** Antigravity permission profile and extra allow rules (optional). */
  permissionPolicy?: ProviderPermissionPolicy
  /** OpenCode 启用 --standalone 私密独立服务模式。 */
  opencodeStandalone?: boolean
  /** 任务级自定义模型上下文档位覆盖（modelId → tokens），优先于 CLI 配置文件。 */
  modelContextOverrides?: Record<string, number>
  /** 显式运行环境声明（Windows 本机或特定 WSL 发行版）。 */
  env?: ProviderEnv
  custom?: CustomProviderConfig
}

export type ProviderEnv =
  | { host: "windows" }
  | { host: "wsl"; distro: string }

export interface WorktreeChangedFile {
  path: string
  status: "M" | "A" | "D" | "R" | "U" | string
  added?: number
  deleted?: number
}

export interface WorktreeDiffReview {
  taskId: string
  worktreePath: string
  branch?: string
  repoRoot: string
  files: WorktreeChangedFile[]
  diff: string
  diffTruncated: boolean
  totalDiffBytes: number
}

export interface WorktreeMergePreview {
  taskId: string
  worktreePath: string
  branch?: string
  repoRoot: string
  beforeHead: string
  worktreeHead: string
  hasUncommittedChanges: boolean
  dirtyWorkspace: boolean
  dirtyFiles: string[]
  hasConflicts: boolean
  conflictFiles: string[]
  canMerge: boolean
  changedFiles: WorktreeChangedFile[]
  confirmToken?: string
  reason?: string
}

export interface WorktreeMergeState {
  status: "merged" | "reverted"
  mergedAt: string
  repoRoot?: string
  branch?: string
  beforeHead: string
  worktreeHead: string
  mergeCommit: string
  backupRef: string
  worktreeRemoved?: boolean
  revertedAt?: string
  revertCommit?: string
  undoMethod?: "revert" | "reset_merge"
}

export interface WorktreeMergeApplyResult {
  taskId: string
  status: "merged"
  repoRoot: string
  beforeHead: string
  worktreeHead: string
  mergeCommit: string
  backupRef: string
  mergedAt: string
  worktreeRemoved: boolean
}

export interface WorktreeMergeUndoResult {
  taskId: string
  status: "reverted"
  method: "revert" | "reset_merge"
  mergeCommit: string
  revertCommit: string
  revertedAt: string
}

export type ChatSendKey = "enter" | "mod-enter"

export interface WslBridgeConfig {
  enabled: boolean
  distro: string
  defaultCwd?: string
}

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

export interface TeamConfig {
  version: 1
  selectionMode: "auto" | "manual"
  maxParallel: number
  maxParallelPerProvider?: number
  defaultView: TeamView
  dialogLayout: DialogLayout
  chatSendKey?: ChatSendKey
  /** 看门狗阈值与模式（旧配置缺省时使用 notify-only 默认值）。 */
  watchdog?: WatchdogConfig
  wsl?: WslBridgeConfig
  trustedSkillDirectories: string[]
  /** Team-wide default avatar used when a CLI has no usable avatar of its own. */
  avatar?: AvatarConfig
  appearance: {
    officeAsset?: string
    catAssets: Record<string, string>
    theme: ThemePreset
    accentColor: string
    backgroundColor: string
    surfaceColor: string
  }
  providers: Record<string, ProviderConfig>
  /** Read-only member projections keyed by memberId; never a scheduler or permission layer. */
  members: Record<string, TeamMember>
  /**
   * 用户持久化的运行开关覆盖（键为 FeatureSwitchName）。缺省时全部使用默认值；
   * 环境变量仍然优先于这里的覆盖，便于测试与临时回退。
   */
  featureOverrides?: Record<string, boolean>
}

export type CliErrorCategory =
  | "rate_limit"
  | "quota_exhausted"
  | "auth"
  | "timeout"
  | "process_error"
  | "unknown"

/**
 * Structured CLI invocation failure extracted from a provider's NDJSON error
 * payload. Only whitelisted fields are kept: request headers, credentials and
 * the raw response body are never copied into this model.
 */
export interface CliInvocationError {
  /** Provider-level error type, e.g. `provider.free-limit`. */
  errorType?: string
  /** Upstream error code, e.g. `FreeUsageLimitError`. */
  code?: string
  message: string
  httpStatus?: number
  retryAfterMs?: number
  /** ISO time when a retry is expected to be accepted again. */
  retryAt?: string
  /** False for quota/rate-limit/auth failures: never retry immediately. */
  retryable: boolean
  category: CliErrorCategory
  /** Whitelisted, truncated summary of the original payload. */
  rawSummary?: string
}

/** ACP 上下文窗口占用（usage_update{used,size}），不得当作回合消耗。 */
export interface AcpContextUsage {
  usageKind: "context"
  used?: number
  size?: number
  [key: string]: unknown
}

/** ACP 单回合消耗（promptResult.usage），只代表本回合用量。 */
export interface AcpTurnUsage {
  usageKind: "turn"
  [key: string]: unknown
}

export type AcpUsage = AcpContextUsage | AcpTurnUsage

export interface TaskEvent {
  seq: number
  at: string
  type: "status" | "message" | "tool" | "result" | "error" | "raw"
  role?: "assistant" | "user" | "system" | "tool"
  text: string
  data?: Record<string, unknown>
  /** Structured CLI failure attached to error events (absent for legacy events). */
  cliError?: CliInvocationError
}

export interface TaskApproval {
  id: string
  question: string
  command?: string
  status: ApprovalStatus
  requestedAt: string
  resolvedAt?: string
  decision?: ApprovalDecision
  riskLevel?: ApprovalRiskLevel
  riskReasons?: string[]
  hostAssessment?: string
  actor?: ApprovalActor
  escalatedToUser?: boolean
  batchDigest?: string
}

/**
 * A single permission refusal observed while streaming a task, attached to the
 * task as read-only diagnostics (never a grant or a retry trigger).
 */
export interface PermissionDenial {
  kind: "permission_denied"
  action: string
  displayName?: string
  tool?: string
  target?: string
  suggestedRule?: string
  source: "result" | "stderr"
  at: string
}

export interface TeamTask {
  id: string
  runId: string
  sessionId?: string
  providerId: ProviderId
  providerName: string
  title: string
  prompt: string
  promptTruncated?: boolean
  mode: TaskMode
  model: string
  reasoningEffort?: string
  contextWindow?: string
  status: TaskStatus
  createdAt: string
  startedAt?: string
  finishedAt?: string
  cwd: string
  worktreePath?: string
  branch?: string
  providerSessionId?: string
  resumeMode: "native" | "context" | "none"
  skillIds: string[]
  injectedSkills: string[]
  events: TaskEvent[]
  approval?: TaskApproval
  /** 多槽审批队列（含当前待审批的所有并发请求）。 */
  pendingApprovals?: TaskApproval[]
  /** 派发时发生的参数降级明细。 */
  degradedParams?: ParamDegradation[]
  result?: string
  resultTruncated?: boolean
  error?: string
  exitCode?: number
  progress: {
    phase: "queued" | "starting" | "working" | "reviewing" | "finishing" | "done"
    label: string
  }
  /** Explicit upstream task ids. Empty for legacy tasks and standalone dispatches. */
  dependsOn: string[]
  /** Position inside the run; undefined keeps the `run.taskIds` order. */
  order?: number
  executionMode: TaskExecutionMode
  /** 1 for the first execution; incremented by every re-queued follow-up. */
  attempt: number
  /** Upstream task ids that did not succeed and blocked this task. */
  blockedByUpstream?: string[]
  /** Member facts frozen at dispatch time; absent for provider-only dispatches. */
  memberSnapshot?: MemberSnapshot
  /** Permission refusals captured from the CLI stream (read-only diagnostics). */
  permissionDenials?: PermissionDenial[]
  /** Owning host process PID and start timestamp for writer lock fencing. */
  ownerPid?: number
  ownerStartTime?: string
  /** Per-provider concurrent instance number assigned at dispatch. */
  instanceNumber?: number
  /** Optional relative paths / prefixes declared for scope overlap checks. */
  scopePaths?: string[]
  /** Worktree files changed by a completed edit task. */
  modifiedFiles?: string[]
  /** Changed files that overlapped with concurrent edit tasks. */
  crossModifiedFiles?: string[]
  /** Origin channel (`delegate` or `chat`). */
  origin?: "delegate" | "chat"
  /** True when a single-session warm ACP process is alive for follow-up turns. */
  acpWarmActive?: boolean
  /** Local merge & 24h undo metadata for worktree edit tasks. */
  mergeState?: WorktreeMergeState
  /** 看门狗"只提示不自动杀"的待决提示；用户选择后清除。 */
  watchdogPrompt?: WatchdogPrompt
  /** 由看门狗/用户确认终止的任务标记，便于恢复界面提示保留现场。 */
  watchdogTerminated?: boolean
  /** 派发时冻结的模型元数据（计费/上下文上限/来源），不改变默认模型。 */
  modelSnapshot?: TaskModelSnapshot
  /** True when viewed from a different session / Standalone without ownership (read-only D7 isolation). */
  hostIsolated?: boolean
  /** 流式 token 用量汇总（三态诚实契约：verified / partial / unreported）。 */
  usage?: TaskUsageSummary
}

/** Read-only takeover relay snapshot persisted with mode 0o600 (0.23.0 P0-4). */
export interface TakeoverRelaySnapshot {
  taskId: string
  text: string
  contextDigest: string
  includedTaskIds: string[]
  redactionCount: number
  truncated: boolean
  charCount: number
  estimatedTokens?: number
  /** Stripped environment variable key names ONLY (never values). */
  strippedEnvKeys?: string[]
  createdAt?: string
}

/** Lightweight cross-session slot counts (no foreign task bodies in default snapshot). */
export interface CrossSessionSlots {
  total: number
  active: number
  sessionCount: number
  byStatus: Record<string, number>
}

export interface TeamRun {
  id: string
  title: string
  createdAt: string
  taskIds: string[]
  status: "running" | "completed" | "failed" | "cancelled"
  /** Batch-level default; a per-task `executionMode` wins over it. */
  executionMode: TaskExecutionMode
}

export interface SandboxCapability {
  available: boolean | "probe"
  platform: string
  reason?: string
  checkedAt: string
}

export interface ProviderHealth {
  providerId: ProviderId
  installed: boolean
  executablePath?: string
  version?: string
  /** Coarse install classification used by the UI. */
  installState?: "installed" | "missing" | "broken" | "unknown"
  /** npm global package directory when a package is present but its launcher is missing. */
  packagePath?: string
  /** True when a one-click install/update is expected to repair the current state. */
  repairable?: boolean
  /** Human-readable explanation for a non-standard detection result. */
  detectionNote?: string
  auth: "logged_in" | "logged_out" | "unknown" | "unsupported"
  authDetail?: string
  quota?: {
    kind: "official" | "local_usage" | "unknown"
    label: string
    value?: string
    detail?: string
    remainingPercent?: number
    usedPercent?: number
    local?: {
      total: number
      active: number
      succeeded: number
      failed: number
      cancelled: number
    }
  }
  update?: {
    status: "unknown" | "checking" | "available" | "current" | "unsupported" | "failed"
    current?: string
    latest?: string
    detail?: string
    /** Where the latest version came from (npm registry, PyPI, GitHub…). */
    source?: string
    /** True when the check source channel differs from the install channel. */
    channelMismatch?: boolean
  }
  checkedAt?: string
  /** Where this health result came from: host/WSL probe, live cached probe, cache, or stale fallback. */
  source?: "host" | "live" | "cache" | "stale-cache" | `wsl:${string}`
  /** Original probe time when this is a cache/stale-cache result. */
  cachedAt?: string
  /** Runtime capabilities probed for this provider (e.g. native sandbox). */
  capabilities?: { sandbox?: SandboxCapability }
  /** Read-only protocol drift hint comparing detected CLI version to fixture anchor (0.23.0). */
  protocolDrift?: {
    status: "aligned" | "drift" | "unverified"
    capabilityVerified: "captured" | "documented" | "unverified"
    fixtureAnchor?: string
    detectedVersion?: string
    detail?: string
  }
}

export interface ProviderModelOption {
  id: string
  name?: string
  source: string
  origin?: "vendor" | "user" | "configured"
  isDefault?: boolean
  /** 计费分类：free/paid 必须有可核验来源；无法核验保持 unknown，不猜测。 */
  billing?: "free" | "paid" | "unknown"
  billingSource?: string
  /** 模型上下文上限（tokens）；未知时不填。 */
  contextMax?: number
  /** 上下文来源优先级：user 覆盖 > config（OpenCode limit.context）> unknown。 */
  contextSource?: "user" | "config" | "unknown"
}

export interface ProviderInstallJob {
  id: string
  providerId: ProviderId
  kind: "install" | "update"
  command: string
  status: "running" | "succeeded" | "failed"
  lines: Array<{
    seq: number
    at: string
    stream: "stdout" | "stderr" | "system"
    text: string
  }>
  startedAt: string
  finishedAt?: string
  exitCode?: number | null
  error?: string
  health?: ProviderHealth
}

export interface ProviderModels {
  providerId: ProviderId
  configuredModel?: string
  models: ProviderModelOption[]
  detail?: string
  cached?: boolean
  stale?: boolean
  cachedAt?: string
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
 * Orthogonal runtime switches. Every switch defaults to enabled; disabling one
 * only degrades a read/assembly path and never opens a second write path.
 */
export interface FeatureFlags {
  /** Custom avatar upload/display. */
  avatarCustomUpload: boolean
  /** Structured CLI error parsing (falls back to plain text extraction). */
  adapterStructuredErrors: boolean
  /** DAG flow read projection (falls back to the legacy status projection). */
  flowDataSource: boolean
  /** Zoomable/pannable flow canvas (falls back to the static lane view). */
  flowCanvas: boolean
  /** Team member view + member brief/context assembly. */
  memberView: boolean
  /** Antigravity 受控 headless：关闭后不生成会话级 --settings（仍保留 --mode/--effort/--add-dir）。 */
  antigravityScopedHeadless: boolean
  /** Antigravity ACP 通道：灰度预留，关闭时任务走 headless。 */
  antigravityAcpTransport: boolean
  /** 豆包 ACP 通道（`doubao acp serve`）：灰度预留，关闭时任务走 headless。 */
  doubaoAcpTransport: boolean
  /** Health probe memory cache, source labels and failure backoff. */
  healthProbeCache: boolean
  /** Single-writer idle refresh skips the full tasks-directory scan. */
  storeIdleSkipScan: boolean
  /** Coalesce high-frequency CLI/ACP output into 24ms frames. */
  eventFrameCoalesce: boolean
  /** Extended capability negotiation/degradation for new CLI params. */
  capabilityNegotiation: boolean
  /** Headless process watchdog and user-triggered recovery tools. */
  taskWatchdog: boolean
  /** Probe and run CLIs that live inside a WSL distro. */
  wslCliBridge: boolean
  /** Three-column chat workbench (rail / conversation / inspector). */
  sessionT3Layout: boolean
  /** Worktree visual diff review and safe local merge loop. */
  mergeWorktreeReview: boolean
  /** 首屏磁盘快照缓存：先返回上次快照，后台刷新探活/模型。 */
  snapshotDiskCache: boolean
  /** team_snapshot 增量任务增量与前端合并（失败自动全量对账）。 */
  incrementalSnapshot: boolean
  /** 事件驱动刷新（standalone SSE）；关闭回退 1s/4s 轮询。 */
  eventDrivenRefresh: boolean
  /** UI 流式更新按 rAF 合帧；关闭逐条渲染。 */
  uiStreamFrameCoalesce: boolean
  /** 写盘 debounce + 原子写 + 崩溃时同步 flush。 */
  storeCrashFlush: boolean
  /** 看门狗多信号判活影子模式（只记录，不改变判定）。 */
  watchdogMultiSignalShadow: boolean
  /** 看门狗多信号判活强制执行（默认关，灰度验证后再开）。 */
  watchdogMultiSignalEnforce: boolean
  /** 会话/进程复用灰度开关（默认关；仅同任务同模型基线允许复用）。 */
  sessionProcessReuse: boolean
  /** OpenCode standalone 会话上下文注入（已技术验证；关闭回退只展示+自填）。 */
  opencodeContextInjection: boolean
  /** 内部开关：OpenCode 派发复用 `opencode serve` 守护进程池（关闭回退普通 headless）。 */
  opencodeDaemonPool: boolean
}

export interface SnapshotPerf {
  refreshMs: number
  snapshotMs: number
  totalMs: number
  taskCount: number
}

export interface TeamSnapshot {
  revision: number
  /** 进程身份纪元（pid:startTime）；与 revision 一起判定“无变化”，防止重启撞号。 */
  epoch?: string
  currentSessionId?: string
  config: TeamConfig
  runs: TeamRun[]
  tasks: TeamTask[]
  health: Record<string, ProviderHealth>
  installJobs: ProviderInstallJob[]
  /** Read-only shadow compare of the legacy status projection and the DAG projection. */
  flowDiagnostics?: FlowDiagnostics
  /** Real scheduler state (max concurrency + cwd mutex) used by the flow view. */
  scheduler: {
    maxParallel: number
    maxParallelPerProvider?: number
    runningCount: number
    queuedCount: number
    /** Distinct working directories of currently running tasks. */
    activeCwds: string[]
    /** Queued tasks currently waiting on the same-cwd execution lock. */
    cwdBlockedQueued: number
    /** Running + queued counts keyed by providerId. */
    activeByProvider?: Record<string, number>
    /** True when another active host process holds the writer lock. */
    readOnlyMode?: boolean
    readOnlyReason?: string
  }
  skillCatalog: SkillCatalogEntry[]
  /** Deduplicated workspace root directories known to the host MCP server. */
  workspaceRoots?: string[]
  assets: {
    office?: string
    cats: Record<string, string>
    /** Custom avatar metadata per provider, keyed by providerId. */
    avatars?: Record<string, AvatarConfig>
  }
  /** Runtime switches; every flag defaults to enabled when absent. */
  features?: FeatureFlags
  /** Identity of the Server process that produced this snapshot. */
  serverIdentity?: ServerIdentity
  /** Lightweight timing diagnostics for snapshot building. */
  _perf?: SnapshotPerf
  /** 本快照直接来自首屏磁盘缓存（后台仍在刷新）。 */
  cached?: boolean
  cachedAt?: string
  /** True when served from standalone browser mode (D7 isolation). */
  standaloneMode?: boolean
  /** Lightweight counts of tasks owned by other host sessions (no bodies in default snapshot). */
  crossSessionSlots?: CrossSessionSlots
  /** 增量快照元数据（incrementalSnapshot）：任务只含变更项，前端按 order 合并。 */
  delta?: {
    incremental: true
    baseRevision: number
    revision: number
    order: string[]
    changedTaskIds: string[]
    full: boolean
  }
}

export interface DelegateTaskInput {
  providerId: ProviderId
  title: string
  prompt: string
  mode?: TaskMode
  model?: string
  skillIds?: string[]
  skillPaths?: string[]
  cwd?: string
  worktree?: boolean
  /** Optional team member; resolved to `providerId` at dispatch and frozen on the task. */
  memberId?: string
  /** Overrides the batch-level execution mode for this task. */
  executionMode?: TaskExecutionMode
  /** Upstream tasks of the same batch, by index in `tasks`. */
  dependsOnIndexes?: number[]
  /** Upstream tasks that already exist, by task id. */
  dependsOnTaskIds?: string[]
  /** Optional relative paths or prefixes modified/touched by this task. */
  scopePaths?: string[]
  /** Optional single-task reasoning effort override. */
  reasoningEffort?: string
  /** Optional single-task context window override. */
  contextWindow?: string
  /** Dispatch origin (`delegate` default, or `chat` tab). */
  origin?: "delegate" | "chat"
}

export interface DelegateInput {
  title?: string
  /** Batch-level default execution mode; `standalone` when omitted. */
  executionMode?: TaskExecutionMode
  tasks: DelegateTaskInput[]
}

/** One task as rendered by a flow projection. */
export interface FlowProjectionNode {
  taskId: string
  /** `implicit_root` for tasks without any explicit dependency, otherwise `layer:<n>`. */
  lane: string
  layer: number
  dependsOn: string[]
  status: TaskStatus
  attempt: number
  blockedByUpstream: string[]
  /** True when the task has no explicit dependency and belongs to the implicit root lane. */
  implicit: boolean
}

/** Directed edge from an upstream task to the task that depends on it. */
export interface FlowProjectionEdge {
  from: string
  to: string
}

export interface FlowProjection {
  kind: "legacy_status" | "dag_topology"
  /** Task ids in the order this projection would render them. */
  order: string[]
  nodes: FlowProjectionNode[]
  edges: FlowProjectionEdge[]
  implicitRoot: string[]
  /** Task ids that could not be layered because their dependencies form a cycle. */
  cyclic: string[]
}

export type FlowDifferenceKind = "order" | "lane" | "edge" | "blocked"

export interface FlowProjectionDifference {
  taskId: string
  kind: FlowDifferenceKind
  legacy: string
  dag: string
  /** Why the two projections disagree, in readable form. */
  explanation: string
}

/**
 * Read-only result of running both projections over the same task facts.
 * Never written back into the task records.
 */
export interface FlowDiagnostics {
  generatedAt: string
  equal: boolean
  differenceCount: number
  differences: FlowProjectionDifference[]
}
