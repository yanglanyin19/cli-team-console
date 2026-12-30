/**
 * Layer 1 contracts — tasks, runs, approvals and the team snapshot graph.
 *
 * Imports from `./ui.js`, `./provider.js` and (type-only) `../usage.js`;
 * never from `./config.js`, so the layer graph stays a DAG.
 */
import type { TaskUsageSummary } from "../usage.js"
import type { AvatarConfig, TaskModelSnapshot, TeamContextScope, WatchdogPrompt } from "./ui.js"
import type { CliInvocationError, ParamDegradation, ProviderId } from "./provider.js"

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

export type ApprovalDecision = "allow" | "deny"
export type ApprovalStatus = "pending" | "approved" | "denied"
export type ApprovalRiskLevel = "low_risk" | "high_risk"
export type ApprovalActor = "host" | "user"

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

export type ThreadTurnKind = "message" | "tool_collapsed" | "provider_switch" | "checkpoint"

export interface ThreadTurnRecord {
  turnId: string
  threadId: string
  taskId?: string
  role: "user" | "assistant" | "system"
  providerId?: string
  model?: string
  content: string
  kind?: ThreadTurnKind
  timestamp: string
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

export type DeliveryVerdict = "DONE" | "UNCERTAIN" | "FAIL"

export interface ExecutionReceipt {
  requestedModel?: string
  effectiveModel?: string
  transport: "headless" | "acp"
  resumeMode: "native" | "context" | "none"
  sessionDrifted?: boolean
  expectedSessionId?: string
  actualSessionId?: string
  fallbackReason?: string
  degradedReasons?: string[]
  failureAttribution?: "permission_denied" | "runtime_exit_1" | "timeout" | "cancelled"
  updatedAt: string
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
  /** Returned session id when a native resume attempt drifted; original providerSessionId stays untouched. */
  driftedSessionId?: string
  resumeMode: "native" | "context" | "none"
  /** Authoritative runtime receipt recording requested vs effective model/transport/resume/degradations. */
  executionReceipt?: ExecutionReceipt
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
  /** Lightweight thread bridge id (`<data>/threads/<threadId>.jsonl`); defaults to task id. */
  threadId?: string
  /** Pending user-triggered checkpoint reminder at the 80% context warn threshold (zero implicit LLM). */
  checkpointDue?: { ratio: number; tokens: number; maxTokens: number }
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
