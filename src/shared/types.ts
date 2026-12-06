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
export type TeamView = "flow"
export type ThemePreset = "system" | "dark" | "light" | "midnight" | "forest" | "sand" | "sakura"
export type ApprovalDecision = "allow" | "deny"
export type ApprovalStatus = "pending" | "approved" | "denied"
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
  /** Extra flags appended to meeting/summary invocations (read-only/no-tool). */
  meetingArgs?: string[]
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
  /** Enable late-orphan process sweeping after each meeting utterance. */
  orphanSweep?: boolean
  /** Image names swept by name in addition to direct children. */
  orphanImages?: string[]
  /** Antigravity permission profile and extra allow rules (optional). */
  permissionPolicy?: ProviderPermissionPolicy
  custom?: CustomProviderConfig
}

export interface TeamConfig {
  version: 1
  selectionMode: "auto" | "manual"
  maxParallel: number
  defaultView: TeamView
  dialogLayout: DialogLayout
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
  result?: string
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
  /** Runtime capabilities probed for this provider (e.g. native sandbox). */
  capabilities?: { sandbox?: SandboxCapability }
}

export interface ProviderModelOption {
  id: string
  name?: string
  source: string
  origin?: "vendor" | "user" | "configured"
  isDefault?: boolean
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

export type MeetingStatus = "created" | "running" | "stopping" | "stopped" | "finished" | "failed"
export type MeetingUtteranceStatus = "waiting" | "speaking" | "done" | "failed" | "skipped"
/** Phase machine: chair opening → ordinary rounds → final adjudication. */
export type MeetingPhase = "chair_opening" | "round" | "final"
/** Per-slot lifecycle of the frozen speaking order. */
export type MeetingSlotState = "pending" | "speaking" | "done" | "failed" | "timeout" | "cancelled"

/**
 * Frozen speaking order of a meeting. Presentation only: it decides who speaks
 * when and never carries task ownership or write-back fields.
 */
export interface MeetingOrderSnapshot {
  /** Optimistic-lock version of the order the caller submitted. */
  orderVersion: number
  orderedParticipantIds: ProviderId[]
  frozenAt: string
  slotStates: Record<string, MeetingSlotState>
}

export type MeetingDecisionStatus =
  | "decided"
  | "partial_quorum"
  | "insufficient_quorum"
  | "unavailable"
  | "human_override"

/** 总结阶段结果状态。 */
export type MeetingSummaryStatus = "ok" | "degraded" | "failed" | "skipped"

/** 主席终裁阶段结果状态。 */
export type MeetingChairDecisionStatus = "ok" | "failed" | "skipped" | "not_configured"

export interface MeetingQuorumConfig {
  /** Minimum number of participants with at least one valid ordinary utterance. */
  minValidSpeakers: number
  /** Ratio the minimum is derived from (0..1). */
  minRatio: number
}

export interface MeetingRejectedDissent {
  /** Absent when the rejection came from the chair without a named author. */
  providerId?: ProviderId
  point: string
  /** Mandatory: why this dissent was not adopted. */
  reason: string
}

/** Read-only governance outcome; never triggers code, config or task writes. */
export interface MeetingFinalDecision {
  adoptedPoints: string[]
  rejectedDissents: MeetingRejectedDissent[]
  openRisks: string[]
  requiresHumanApproval: boolean
}

export interface MeetingDissentRecord {
  providerId: ProviderId
  providerName?: string
  reason: string
  /** Structured CLI failure for an absent/failed participant. */
  cliError?: CliInvocationError
}

/**
 * Human sign-off on a governance outcome. `approved` confirms the recorded
 * adjudication; `override` replaces the final decision with human content.
 * Both are meeting-only records: no task, config or ownership write.
 */
export interface MeetingHumanReview {
  action: "approved" | "override"
  note?: string
  at: string
}

export interface MeetingParticipant {
  providerId: ProviderId
  providerName: string
  color?: string
  isSummarizer?: boolean
}

export interface MeetingUtterance {
  id: string
  meetingId: string
  round: number
  providerId: ProviderId
  providerName: string
  status: MeetingUtteranceStatus
  /** Which phase produced this utterance (absent on legacy records). */
  phase?: MeetingPhase
  startedAt?: string
  finishedAt?: string
  /** Streaming text chunks are merged into `text` for display. */
  text: string
  error?: string
  /** Structured CLI failure for a failed utterance (absent for legacy records). */
  cliError?: CliInvocationError
  exitCode?: number | null
  seq: number
}

/** Minutes Markdown written to disk, independent of whether a summary exists. */
export interface MeetingMinutesFile {
  path?: string
  error?: string
  /** Final status at the time the file was written. */
  status?: MeetingStatus
}

export interface MeetingSummary {
  text: string
  /** True when produced by the summarizer CLI; false when using the structured fallback. */
  byCli: boolean
  providerId?: ProviderId
  providerName?: string
  createdAt: string
  error?: string
  /** Absolute path of the Markdown minutes written into the current workspace. */
  filePath?: string
  /** Human-readable reason when writing the minutes file failed. */
  fileError?: string
}

/** Which resolution layer produced the data directory. */
export type DataDirSource = "env_cli_team" | "env_qoder" | "qoder_home" | "xdg"

/** Identity of the Server process that owns a meeting or produced a snapshot. */
export interface ServerIdentity {
  pid: number
  /** Process start time; distinguishes PID reuse. Must not be PID alone. */
  pidStartTime: string
  /** ISO timestamp when this Server process started. */
  startedAt: string
  pluginRoot: string
  dataDir: string
  dataDirSource: DataDirSource
  meetingsDir: string
  /** Most recent request-level sessionId seen by this process, when any. */
  sessionId?: string
}

/** Which Server process created a meeting (persisted with the meeting JSON). */
export interface MeetingOrigin {
  pid: number
  pidStartTime: string
  dataDir: string
  pluginRoot: string
  createdBy: "server"
}

export interface Meeting {
  id: string
  topic: string
  participants: MeetingParticipant[]
  summarizerProviderId: ProviderId
  rounds: number
  status: MeetingStatus
  createdAt: string
  startedAt?: string
  finishedAt?: string
  currentRound?: number
  currentProviderId?: ProviderId
  utterances: MeetingUtterance[]
  summary?: MeetingSummary
  error?: string
  sessionId?: string
  /** Workspace directory used to persist the minutes Markdown (resolved at creation). */
  workspaceDir?: string
  /** Which resolution layer produced workspaceDir. */
  workspaceSource?: "explicit" | "roots" | "data"
  /** Minutes file written at the end of the meeting (any ending). */
  minutesFile?: MeetingMinutesFile
  /** Audit notes (e.g. orphan process cleanup) persisted with the meeting. */
  notes?: string[]
  /** Frozen speaking order (absent on meetings created before order snapshots). */
  orderSnapshot?: MeetingOrderSnapshot
  /** Optional chair; must be one of the participants. */
  chairProviderId?: ProviderId
  quorumConfig?: MeetingQuorumConfig
  decisionStatus?: MeetingDecisionStatus
  finalDecision?: MeetingFinalDecision
  dissentRecords?: MeetingDissentRecord[]
  /** Human confirmation / override of the governance outcome (read-only history). */
  humanReview?: MeetingHumanReview
  /** Which Server process created this meeting (absent on older records). */
  origin?: MeetingOrigin
  /** Summary stage outcome; absent on legacy records. */
  summaryStatus?: MeetingSummaryStatus
  /** Chair final-decision stage outcome; absent on legacy records. */
  chairDecisionStatus?: MeetingChairDecisionStatus
  /** Raw chair final text (independent 32KB cap, never truncated by capMeetingText). */
  chairFinalText?: string
  /** Human-readable parse warnings for the adjudication parser. */
  parseWarnings?: string[]
  /** Revision bumped on every change; UI merges by this value. */
  revision: number
}

export interface MeetingHistoryEntry {
  id: string
  topic: string
  status: MeetingStatus
  createdAt: string
  finishedAt?: string
  rounds: number
  participantCount: number
  utteranceCount: number
  hasSummary: boolean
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
  /** Explicit meeting speaking order submitted by the caller. */
  meetingOrder: boolean
  /** Chair opening + final adjudication + quorum governance. */
  chairGovernance: boolean
  /** DAG flow read projection (falls back to the legacy status projection). */
  flowDataSource: boolean
  /** Zoomable/pannable flow canvas (falls back to the static lane view). */
  flowCanvas: boolean
  /** Team member view + member brief/context assembly. */
  memberView: boolean
  /** Cross-process meeting lease + disk refresh (write path only). */
  meetingCrossProcess: boolean
  /** Chair final-decision parser (write path only). */
  meetingAdjudicationParsing: boolean
  /** Antigravity 受控 headless：关闭后不生成会话级 --settings（仍保留 --mode/--effort/--add-dir）。 */
  antigravityScopedHeadless: boolean
  /** Antigravity ACP 通道：Phase 2 灰度预留，当前不发生作用。 */
  antigravityAcpTransport: boolean
}

export interface TeamSnapshot {
  revision: number
  currentSessionId?: string
  config: TeamConfig
  runs: TeamRun[]
  tasks: TeamTask[]
  health: Record<string, ProviderHealth>
  installJobs: ProviderInstallJob[]
  meetings: Meeting[]
  activeMeetingId?: string
  /** Read-only shadow compare of the legacy status projection and the DAG projection. */
  flowDiagnostics?: FlowDiagnostics
  /** Real scheduler state (max concurrency + cwd mutex) used by the flow view. */
  scheduler: {
    maxParallel: number
    runningCount: number
    queuedCount: number
    /** Distinct working directories of currently running tasks. */
    activeCwds: string[]
    /** Queued tasks currently waiting on the same-cwd execution lock. */
    cwdBlockedQueued: number
  }
  skillCatalog: Array<{ id: string; name: string; description: string; source: "builtin" | "trusted" }>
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
