import type {
  AntigravityPermissionProfile,
  AvatarConfig,
  CustomProviderConfig,
  DataDirSource,
  DialogLayout,
  Meeting,
  MeetingChairDecisionStatus,
  MeetingDecisionStatus,
  MeetingDissentRecord,
  MeetingFinalDecision,
  MeetingHumanReview,
  MeetingOrderSnapshot,
  MeetingOrigin,
  MeetingSlotState,
  MeetingStatus,
  MeetingSummary,
  MeetingSummaryStatus,
  MeetingUtterance,
  MemberSnapshot,
  PermissionDenial,
  ProviderCommands,
  ProviderConfig,
  ProviderHealth,
  ProviderInstallJob,
  ProviderModels,
  ProviderModelOption,
  SandboxCapability,
  ServerIdentity,
  TaskApproval,
  TaskEvent,
  TaskMode,
  TaskStatus,
  TeamConfig,
  TeamContextScope,
  TeamMember,
  TeamRun,
  TeamSnapshot,
  TeamTask,
  TeamView,
} from "../shared/types.js"
import { extractCallToolError, unwrapStructured } from "./bridge.js"
import { BUILTIN_PROVIDER_ORDER } from "./assets.js"
import { asArray, asNumber, asString, isRecord } from "./dom.js"
import { normalizeCliInvocationError } from "../shared/cli-error.js"
import { normalizeFeatureFlags } from "../shared/features.js"

export class DataError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "DataError"
  }
}

const TASK_STATUSES: TaskStatus[] = ["queued", "running", "waiting_approval", "succeeded", "failed", "cancelled", "interrupted", "blocked_by_upstream"]
const EVENT_TYPES: TaskEvent["type"][] = ["status", "message", "tool", "result", "error", "raw"]
const PROGRESS_PHASES: TeamTask["progress"]["phase"][] = ["queued", "starting", "working", "reviewing", "finishing", "done"]

function stringArray(value: unknown): string[] {
  return asArray(value).filter((item): item is string => typeof item === "string")
}

function normalizeCommands(value: unknown): ProviderCommands {
  const record = isRecord(value) ? value : {}
  return {
    version: stringArray(record.version),
    auth: stringArray(record.auth),
    install: Array.isArray(record.install) ? stringArray(record.install) : undefined,
    update: stringArray(record.update),
    checkUpdate: Array.isArray(record.checkUpdate) ? stringArray(record.checkUpdate) : undefined,
    quota: Array.isArray(record.quota) ? stringArray(record.quota) : undefined,
    models: Array.isArray(record.models) ? stringArray(record.models) : undefined,
  }
}

function normalizeCustom(value: unknown): CustomProviderConfig | undefined {
  if (!isRecord(value)) return undefined
  const promptMode = value.promptMode === "stdin" ? "stdin" : "arg"
  const outputFormat = value.outputFormat === "ndjson" ? "ndjson" : "text"
  return {
    id: asString(value.id),
    name: asString(value.name),
    executable: asString(value.executable),
    args: stringArray(value.args),
    promptMode,
    outputFormat,
    modelFlag: asString(value.modelFlag) || undefined,
    resumeFlag: asString(value.resumeFlag) || undefined,
    keepStdinOpen: value.keepStdinOpen === true ? true : undefined,
    color: asString(value.color),
    installUrl: asString(value.installUrl) || undefined,
    homepageUrl: asString(value.homepageUrl) || undefined,
    updateUrl: asString(value.updateUrl) || undefined,
  }
}

function normalizeAvatar(value: unknown): AvatarConfig | undefined {
  if (!isRecord(value)) return undefined
  const source = value.source === "custom" ? "custom" : "builtin"
  const avatar: AvatarConfig = { source }
  const builtinId = asString(value.builtinId)
  if (builtinId) avatar.builtinId = builtinId
  const customFile = asString(value.customFile)
  if (customFile) avatar.customFile = customFile
  const contentHash = asString(value.contentHash)
  if (contentHash) avatar.contentHash = contentHash
  if (typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt)) avatar.updatedAt = value.updatedAt
  return avatar
}

function normalizePermissionPolicy(value: unknown): ProviderConfig["permissionPolicy"] {
  if (!isRecord(value)) return undefined
  const profile: AntigravityPermissionProfile =
    value.profile === "strict" || value.profile === "scoped" || value.profile === "unrestricted"
      ? value.profile
      : "scoped"
  const extraAllowCommands = stringArray(value.extraAllowCommands)
  const extraAllowReadUrls = stringArray(value.extraAllowReadUrls)
  const extraAllowMcp = stringArray(value.extraAllowMcp)
  return {
    profile,
    ...(extraAllowCommands.length ? { extraAllowCommands } : {}),
    ...(extraAllowReadUrls.length ? { extraAllowReadUrls } : {}),
    ...(extraAllowMcp.length ? { extraAllowMcp } : {}),
    ...(typeof value.unrestrictedConfirmedAt === "string" && value.unrestrictedConfirmedAt
      ? { unrestrictedConfirmedAt: value.unrestrictedConfirmedAt }
      : {}),
  }
}

function normalizePermissionDenials(value: unknown): PermissionDenial[] | undefined {
  if (!Array.isArray(value)) return undefined
  const list = value.filter(isRecord).flatMap((item): PermissionDenial[] => {
    const action = asString(item.action)
    if (!action) return []
    return [{
      kind: "permission_denied",
      action,
      displayName: asString(item.displayName) || undefined,
      tool: asString(item.tool) || undefined,
      target: asString(item.target) || undefined,
      suggestedRule: asString(item.suggestedRule) || undefined,
      source: item.source === "stderr" ? "stderr" : "result",
      at: asString(item.at),
    }]
  })
  return list.length ? list : undefined
}

function normalizeProvider(id: string, value: unknown): ProviderConfig {
  const record = isRecord(value) ? value : {}
  return {
    id,
    name: asString(record.name, id),
    executable: asString(record.executable),
    enabled: record.enabled !== false,
    model: asString(record.model),
    reasoningEffort: asString(record.reasoningEffort) || undefined,
    contextWindow: asString(record.contextWindow) || undefined,
    color: asString(record.color),
    avatarAsset: asString(record.avatarAsset) || undefined,
    avatar: normalizeAvatar(record.avatar),
    installUrl: asString(record.installUrl),
    homepageUrl: asString(record.homepageUrl),
    updateUrl: asString(record.updateUrl),
    commands: normalizeCommands(record.commands),
    individualUse: record.individualUse === "yes" || record.individualUse === "conditional" || record.individualUse === "no"
      ? record.individualUse
      : undefined,
    individualUseNotice: asString(record.individualUseNotice) || undefined,
    updateCheckNote: asString(record.updateCheckNote) || undefined,
    permissionPolicy: normalizePermissionPolicy(record.permissionPolicy),
    custom: normalizeCustom(record.custom),
  }
}

function normalizeMemberSnapshot(value: unknown): MemberSnapshot | undefined {
  if (!isRecord(value)) return undefined
  const memberId = asString(value.memberId)
  const providerId = asString(value.providerId)
  if (!memberId || !providerId) return undefined
  const scope = value.contextScope
  const contextScope: TeamContextScope =
    scope === "current_session" || scope === "upstream_summary" ? scope : "none"
  const snapshot: MemberSnapshot = {
    memberId,
    providerId,
    displayName: asString(value.displayName, providerId),
    role: asString(value.role, "通用成员"),
    capabilities: stringArray(value.capabilities),
    promptProfile: asString(value.promptProfile),
    defaultSkillIds: stringArray(value.defaultSkillIds),
    avatarConfig: normalizeAvatar(value.avatarConfig),
    contextScope,
    frozenAt: asString(value.frozenAt),
  }
  return Object.freeze(snapshot)
}

function normalizeMember(memberId: string, value: unknown, providerIds: readonly string[]): TeamMember | null {
  if (!isRecord(value)) return null
  const providerId = asString(value.providerId)
  if (!providerId || !providerIds.includes(providerId)) return null
  const scope = value.contextScope
  const contextScope: TeamContextScope =
    scope === "current_session" || scope === "upstream_summary" ? scope : "none"
  return {
    memberId,
    providerId,
    displayName: asString(value.displayName, providerId) || providerId,
    role: asString(value.role, "通用成员") || "通用成员",
    capabilities: stringArray(value.capabilities),
    promptProfile: asString(value.promptProfile),
    defaultSkillIds: stringArray(value.defaultSkillIds),
    avatarConfig: normalizeAvatar(value.avatarConfig),
    contextScope,
  }
}

function normalizeConfig(value: unknown): TeamConfig {
  if (!isRecord(value)) throw new DataError("快照缺少 config")
  if (!isRecord(value.providers) || Object.keys(value.providers).length === 0) {
    throw new DataError("快照 config.providers 为空")
  }
  const providers: Record<string, ProviderConfig> = {}
  for (const [id, provider] of Object.entries(value.providers)) {
    providers[id] = normalizeProvider(id, provider)
  }
  const appearance = isRecord(value.appearance) ? value.appearance : {}
  const catAssets: Record<string, string> = {}
  if (isRecord(appearance.catAssets)) {
    for (const [id, source] of Object.entries(appearance.catAssets)) {
      if (typeof source === "string") catAssets[id] = source
    }
  }
  const themeValues = ["system", "dark", "light", "midnight", "forest", "sand", "sakura"] as const
  const theme = themeValues.includes(appearance.theme as typeof themeValues[number])
    ? (appearance.theme as typeof themeValues[number])
    : "system"
  const color = (input: unknown): string => {
    const text = asString(input)
    return /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(text) ? text : ""
  }
  const defaultView: TeamView = "flow"
  const dialogLayout: DialogLayout = value.dialogLayout === "right" ? "right" : "bottom"
  const providerIds = Object.keys(providers)
  const members: Record<string, TeamMember> = {}
  if (isRecord(value.members)) {
    for (const [memberId, member] of Object.entries(value.members)) {
      const normalized = normalizeMember(memberId, member, providerIds)
      if (normalized) members[memberId] = normalized
    }
  }
  return {
    version: 1,
    selectionMode: value.selectionMode === "manual" ? "manual" : "auto",
    maxParallel: Math.max(1, asNumber(value.maxParallel, 1)),
    defaultView,
    dialogLayout,
    trustedSkillDirectories: stringArray(value.trustedSkillDirectories),
    avatar: normalizeAvatar(value.avatar),
    appearance: {
      catAssets,
      theme,
      accentColor: color(appearance.accentColor),
      backgroundColor: color(appearance.backgroundColor),
      surfaceColor: color(appearance.surfaceColor),
    },
    providers,
    members,
  }
}

function normalizeEvent(value: unknown, index: number): TaskEvent | null {
  if (!isRecord(value)) return null
  const type = EVENT_TYPES.includes(value.type as TaskEvent["type"]) ? (value.type as TaskEvent["type"]) : "raw"
  const role =
    value.role === "assistant" || value.role === "user" || value.role === "system" || value.role === "tool"
      ? value.role
      : undefined
  return {
    seq: asNumber(value.seq, index + 1),
    at: asString(value.at),
    type,
    role,
    text: asString(value.text),
    data: isRecord(value.data) ? value.data : undefined,
    cliError: normalizeCliInvocationError(value.cliError),
  }
}

export function normalizeApproval(value: unknown): TaskApproval | undefined {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.question !== "string") return undefined
  const status = value.status === "approved" || value.status === "denied" ? value.status : "pending"
  const decision = value.decision === "allow" || value.decision === "deny" ? value.decision : undefined
  return {
    id: value.id,
    question: value.question,
    command: asString(value.command) || undefined,
    status,
    requestedAt: asString(value.requestedAt),
    resolvedAt: asString(value.resolvedAt) || undefined,
    decision,
  }
}

function normalizeTask(value: unknown, fallback?: TeamTask): TeamTask | null {
  if (!isRecord(value)) return null
  const events = asArray(value.events)
    .map((event, index) => normalizeEvent(event, index))
    .filter((event): event is TaskEvent => event !== null)
  const progress = isRecord(value.progress) ? value.progress : {}
  const phase = PROGRESS_PHASES.includes(progress.phase as TeamTask["progress"]["phase"])
    ? (progress.phase as TeamTask["progress"]["phase"])
    : fallback?.progress.phase ?? "queued"
  const status = TASK_STATUSES.includes(value.status as TaskStatus) ? (value.status as TaskStatus) : fallback?.status ?? "queued"
  const mode: TaskMode = value.mode === "edit" ? "edit" : value.mode === "read" ? "read" : fallback?.mode ?? "read"
  const resumeMode =
    value.resumeMode === "native" || value.resumeMode === "context" || value.resumeMode === "none"
      ? value.resumeMode
      : fallback?.resumeMode ?? "none"
  const id = asString(value.id, fallback?.id ?? "")
  if (!id) return null
  return {
    id,
    runId: asString(value.runId, fallback?.runId ?? ""),
    sessionId: asString(value.sessionId, fallback?.sessionId ?? "") || undefined,
    providerId: asString(value.providerId, fallback?.providerId ?? ""),
    providerName: asString(value.providerName, fallback?.providerName ?? ""),
    title: asString(value.title, fallback?.title ?? "未命名任务"),
    prompt: asString(value.prompt, fallback?.prompt ?? ""),
    mode,
    model: asString(value.model, fallback?.model ?? ""),
    reasoningEffort: asString(value.reasoningEffort, fallback?.reasoningEffort ?? "") || undefined,
    contextWindow: asString(value.contextWindow, fallback?.contextWindow ?? "") || undefined,
    status,
    createdAt: asString(value.createdAt, fallback?.createdAt ?? ""),
    startedAt: asString(value.startedAt) || undefined,
    finishedAt: asString(value.finishedAt) || undefined,
    cwd: asString(value.cwd, fallback?.cwd ?? ""),
    worktreePath: asString(value.worktreePath) || undefined,
    branch: asString(value.branch) || undefined,
    providerSessionId: asString(value.providerSessionId) || undefined,
    resumeMode,
    skillIds: stringArray(value.skillIds),
    injectedSkills: stringArray(value.injectedSkills),
    events: events.length > 0 ? events.sort((a, b) => a.seq - b.seq) : fallback?.events ?? [],
    approval: normalizeApproval(value.approval) ?? fallback?.approval,
    result: asString(value.result) || undefined,
    error: asString(value.error) || undefined,
    exitCode: typeof value.exitCode === "number" ? value.exitCode : undefined,
    progress: {
      phase,
      label: asString(progress.label, fallback?.progress.label ?? ""),
    },
    // Legacy snapshots carry no dependency data: empty deps, standalone, first attempt.
    dependsOn: stringArray(value.dependsOn),
    order: typeof value.order === "number" && Number.isInteger(value.order) ? value.order : undefined,
    executionMode: value.executionMode === "serial" || value.executionMode === "parallel" ? value.executionMode : "standalone",
    attempt: typeof value.attempt === "number" && Number.isInteger(value.attempt) && value.attempt >= 1 ? value.attempt : 1,
    blockedByUpstream: Array.isArray(value.blockedByUpstream) ? stringArray(value.blockedByUpstream) : undefined,
    permissionDenials: normalizePermissionDenials(value.permissionDenials) ?? fallback?.permissionDenials,
    memberSnapshot: normalizeMemberSnapshot(value.memberSnapshot) ?? fallback?.memberSnapshot,
  }
}

function normalizeRun(value: unknown): TeamRun | null {
  if (!isRecord(value)) return null
  const id = asString(value.id)
  if (!id) return null
  const status =
    value.status === "completed" || value.status === "failed" || value.status === "cancelled" ? value.status : "running"
  return {
    id,
    title: asString(value.title, "未命名批次"),
    createdAt: asString(value.createdAt),
    taskIds: stringArray(value.taskIds),
    status,
    executionMode: value.executionMode === "serial" || value.executionMode === "parallel" ? value.executionMode : "standalone",
  }
}

function clampPercent(value: unknown): number | undefined {
  const number = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(number) || number < 0 || number > 100) return undefined
  return Math.round(number * 10) / 10
}

function normalizeHealth(value: unknown, providerId: string): ProviderHealth {
  const record = isRecord(value) ? value : {}
  const auth =
    record.auth === "logged_in" || record.auth === "logged_out" || record.auth === "unsupported" ? record.auth : "unknown"
  let quota: ProviderHealth["quota"]
  if (isRecord(record.quota)) {
    const local = isRecord(record.quota.local) ? record.quota.local : undefined
    quota = {
      kind:
        record.quota.kind === "official" || record.quota.kind === "local_usage" ? record.quota.kind : "unknown",
      label: asString(record.quota.label, "额度"),
      value: asString(record.quota.value) || undefined,
      detail: asString(record.quota.detail) || undefined,
      remainingPercent: clampPercent(record.quota.remainingPercent),
      usedPercent: clampPercent(record.quota.usedPercent),
      local: local
        ? {
            total: Math.max(0, asNumber(local.total)),
            active: Math.max(0, asNumber(local.active)),
            succeeded: Math.max(0, asNumber(local.succeeded)),
            failed: Math.max(0, asNumber(local.failed)),
            cancelled: Math.max(0, asNumber(local.cancelled)),
          }
        : undefined,
    }
  }
  let update: ProviderHealth["update"]
  if (isRecord(record.update)) {
    const status = record.update.status
    update = {
      status:
        status === "checking" || status === "available" || status === "current" || status === "unsupported" || status === "failed"
          ? status
          : "unknown",
      current: asString(record.update.current) || undefined,
      latest: asString(record.update.latest) || undefined,
      detail: asString(record.update.detail) || undefined,
      source: asString(record.update.source) || undefined,
      channelMismatch: record.update.channelMismatch === true,
    }
  }
  let capabilities: ProviderHealth["capabilities"]
  if (isRecord(record.capabilities) && isRecord(record.capabilities.sandbox)) {
    const sb = record.capabilities.sandbox
    const available: SandboxCapability["available"] =
      sb.available === true ? true : sb.available === false ? false : "probe"
    capabilities = {
      sandbox: {
        available,
        platform: asString(sb.platform, "unknown"),
        reason: asString(sb.reason) || undefined,
        checkedAt: asString(sb.checkedAt),
      },
    }
  }
  return {
    providerId,
    installed: record.installed === true,
    executablePath: asString(record.executablePath) || undefined,
    version: asString(record.version) || undefined,
    installState:
      record.installState === "installed" || record.installState === "missing" || record.installState === "broken"
        ? record.installState
        : undefined,
    packagePath: asString(record.packagePath) || undefined,
    repairable: record.repairable === true,
    detectionNote: asString(record.detectionNote) || undefined,
    auth,
    authDetail: asString(record.authDetail) || undefined,
    quota,
    update,
    capabilities,
    checkedAt: asString(record.checkedAt) || undefined,
  }
}

function normalizeInstallJob(value: unknown): ProviderInstallJob | null {
  if (!isRecord(value)) return null
  const providerId = asString(value.providerId)
  const kind = value.kind === "update" ? "update" : value.kind === "install" ? "install" : null
  if (!providerId || !kind) return null
  const status = value.status === "succeeded" || value.status === "failed" ? value.status : "running"
  const lines = asArray(value.lines)
    .filter(isRecord)
    .map((line, index) => ({
      seq: asNumber(line.seq, index + 1),
      at: asString(line.at),
      stream: line.stream === "stderr" ? ("stderr" as const) : line.stream === "system" ? ("system" as const) : ("stdout" as const),
      text: asString(line.text),
    }))
  return {
    id: asString(value.id, `job_${providerId}`),
    providerId,
    kind,
    command: asString(value.command),
    status,
    lines,
    startedAt: asString(value.startedAt),
    finishedAt: asString(value.finishedAt) || undefined,
    exitCode: typeof value.exitCode === "number" ? value.exitCode : value.exitCode === null ? null : undefined,
    error: asString(value.error) || undefined,
    health: isRecord(value.health) ? normalizeHealth(value.health, providerId) : undefined,
  }
}

function normalizeMeetingUtterance(value: unknown, meetingId: string): MeetingUtterance | null {
  if (!isRecord(value)) return null
  const providerId = asString(value.providerId)
  if (!providerId) return null
  const status =
    value.status === "speaking" || value.status === "done" || value.status === "failed" || value.status === "skipped"
      ? value.status
      : "waiting"
  return {
    id: asString(value.id, `${meetingId}-${asNumber(value.seq)}`),
    meetingId,
    round: asNumber(value.round, 1),
    providerId,
    providerName: asString(value.providerName, providerId),
    status,
    phase: value.phase === "chair_opening" || value.phase === "round" || value.phase === "final" ? value.phase : undefined,
    startedAt: asString(value.startedAt) || undefined,
    finishedAt: asString(value.finishedAt) || undefined,
    text: asString(value.text),
    error: asString(value.error) || undefined,
    cliError: normalizeCliInvocationError(value.cliError),
    exitCode: typeof value.exitCode === "number" ? value.exitCode : value.exitCode === null ? null : undefined,
    seq: asNumber(value.seq),
  }
}

function normalizeMeetingSummary(value: unknown): MeetingSummary | undefined {
  if (!isRecord(value) || typeof value.text !== "string") return undefined
  return {
    text: value.text,
    byCli: value.byCli === true,
    providerId: asString(value.providerId) || undefined,
    providerName: asString(value.providerName) || undefined,
    createdAt: asString(value.createdAt),
    error: asString(value.error) || undefined,
    filePath: asString(value.filePath) || undefined,
    fileError: asString(value.fileError) || undefined,
  }
}

const SLOT_STATES: MeetingSlotState[] = ["pending", "speaking", "done", "failed", "timeout", "cancelled"]
const DECISION_STATUSES: MeetingDecisionStatus[] = [
  "decided",
  "partial_quorum",
  "insufficient_quorum",
  "unavailable",
  "human_override",
]
const SUMMARY_STATUSES: MeetingSummaryStatus[] = ["ok", "degraded", "failed", "skipped"]
const CHAIR_DECISION_STATUSES: MeetingChairDecisionStatus[] = ["ok", "failed", "skipped", "not_configured"]

function normalizeFinalDecision(value: unknown): MeetingFinalDecision | undefined {
  if (!isRecord(value)) return undefined
  const rejectedDissents = asArray(value.rejectedDissents)
    .filter((item): item is Record<string, unknown> => isRecord(item))
    .flatMap((item): MeetingFinalDecision["rejectedDissents"] => {
      const point = asString(item.point)
      const reason = asString(item.reason)
      if (!point.trim() || !reason.trim()) return []
      const providerId = asString(item.providerId) || undefined
      return [providerId ? { providerId, point, reason } : { point, reason }]
    })
  return {
    adoptedPoints: stringArray(value.adoptedPoints),
    rejectedDissents,
    openRisks: stringArray(value.openRisks),
    requiresHumanApproval: value.requiresHumanApproval !== false,
  }
}

function normalizeDissentRecords(value: unknown): MeetingDissentRecord[] | undefined {
  if (!Array.isArray(value)) return undefined
  const records = value
    .filter((item): item is Record<string, unknown> => isRecord(item) && typeof item.providerId === "string")
    .map((item) => ({
      providerId: asString(item.providerId),
      providerName: asString(item.providerName) || undefined,
      reason: asString(item.reason, "未产生有效发言"),
      cliError: normalizeCliInvocationError(item.cliError),
    }))
  return records.length ? records : undefined
}

function normalizeHumanReview(value: unknown): MeetingHumanReview | undefined {
  if (!isRecord(value)) return undefined
  if (value.action !== "approved" && value.action !== "override") return undefined
  const at = asString(value.at)
  if (!at) return undefined
  return {
    action: value.action,
    note: asString(value.note) || undefined,
    at,
  }
}

function normalizeOrderSnapshot(value: unknown): MeetingOrderSnapshot | undefined {
  if (!isRecord(value)) return undefined
  const ordered = stringArray(value.orderedParticipantIds)
  if (!ordered.length) return undefined
  const slotStates: Record<string, MeetingSlotState> = {}
  if (isRecord(value.slotStates)) {
    for (const [id, state] of Object.entries(value.slotStates)) {
      if (SLOT_STATES.includes(state as MeetingSlotState)) slotStates[id] = state as MeetingSlotState
    }
  }
  return {
    orderVersion: Math.max(1, Math.trunc(asNumber(value.orderVersion, 1))),
    orderedParticipantIds: ordered,
    frozenAt: asString(value.frozenAt),
    slotStates,
  }
}

const DATA_DIR_SOURCES: readonly DataDirSource[] = ["env_cli_team", "env_qoder", "qoder_home", "xdg"]

function normalizeMeetingOrigin(value: unknown): MeetingOrigin | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.pid !== "number" || !Number.isFinite(value.pid)) return undefined
  if (typeof value.dataDir !== "string" || !value.dataDir) return undefined
  if (typeof value.pluginRoot !== "string" || !value.pluginRoot) return undefined
  if (value.createdBy !== "server") return undefined
  return {
    pid: value.pid,
    pidStartTime: asString(value.pidStartTime),
    dataDir: value.dataDir,
    pluginRoot: value.pluginRoot,
    createdBy: "server",
  }
}

function normalizeServerIdentity(value: unknown): ServerIdentity | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.pid !== "number" || !Number.isFinite(value.pid)) return undefined
  if (typeof value.dataDir !== "string" || !value.dataDir) return undefined
  if (typeof value.pluginRoot !== "string" || !value.pluginRoot) return undefined
  if (typeof value.meetingsDir !== "string" || !value.meetingsDir) return undefined
  if (!DATA_DIR_SOURCES.includes(value.dataDirSource as DataDirSource)) return undefined
  return {
    pid: value.pid,
    pidStartTime: asString(value.pidStartTime),
    startedAt: asString(value.startedAt),
    pluginRoot: value.pluginRoot,
    dataDir: value.dataDir,
    dataDirSource: value.dataDirSource as DataDirSource,
    meetingsDir: value.meetingsDir,
    sessionId: asString(value.sessionId) || undefined,
  }
}

function normalizeMeeting(value: unknown): Meeting | null {
  if (!isRecord(value)) return null
  const id = asString(value.id)
  const topic = asString(value.topic)
  if (!id || !topic) return null
  const statuses: MeetingStatus[] = ["created", "running", "stopping", "stopped", "finished", "failed"]
  const status = statuses.includes(value.status as MeetingStatus) ? (value.status as MeetingStatus) : "stopped"
  const participants = asArray(value.participants)
    .filter((item): item is Record<string, unknown> => isRecord(item) && typeof item.providerId === "string")
    .map((item) => ({
      providerId: asString(item.providerId),
      providerName: asString(item.providerName, asString(item.providerId)),
      color: asString(item.color) || undefined,
      isSummarizer: item.isSummarizer === true,
    }))
  const utterances = asArray(value.utterances)
    .map((item) => normalizeMeetingUtterance(item, id))
    .filter((item): item is MeetingUtterance => item !== null)
    .sort((a, b) => a.seq - b.seq)
  const summary = normalizeMeetingSummary(value.summary)
  // Mirror the server: a missing/invalid stage status is derived so legacy
  // records never surface `undefined`.
  const summaryStatus: MeetingSummaryStatus = SUMMARY_STATUSES.includes(value.summaryStatus as MeetingSummaryStatus)
    ? (value.summaryStatus as MeetingSummaryStatus)
    : !summary
      ? "skipped"
      : summary.byCli
        ? "ok"
        : "degraded"
  const chairDecisionStatus: MeetingChairDecisionStatus = CHAIR_DECISION_STATUSES.includes(value.chairDecisionStatus as MeetingChairDecisionStatus)
    ? (value.chairDecisionStatus as MeetingChairDecisionStatus)
    : utterances.some((utterance) => utterance.phase === "final" && utterance.status === "done")
      ? "ok"
      : "skipped"
  const chairFinalText = asString(value.chairFinalText) || undefined
  const parseWarnings = Array.isArray(value.parseWarnings)
    ? value.parseWarnings.filter((item): item is string => typeof item === "string")
    : undefined
  return {
    id,
    topic,
    participants,
    summarizerProviderId: asString(value.summarizerProviderId, participants[0]?.providerId ?? ""),
    rounds: Math.max(1, asNumber(value.rounds, 2)),
    status,
    createdAt: asString(value.createdAt),
    startedAt: asString(value.startedAt) || undefined,
    finishedAt: asString(value.finishedAt) || undefined,
    currentRound: typeof value.currentRound === "number" ? value.currentRound : undefined,
    currentProviderId: asString(value.currentProviderId) || undefined,
    utterances,
    summary,
    error: asString(value.error) || undefined,
    sessionId: asString(value.sessionId) || undefined,
    workspaceDir: asString(value.workspaceDir) || undefined,
    workspaceSource: value.workspaceSource === "explicit" || value.workspaceSource === "roots" || value.workspaceSource === "data" ? value.workspaceSource : undefined,
    notes: stringArray(value.notes),
    orderSnapshot: normalizeOrderSnapshot(value.orderSnapshot),
    chairProviderId: asString(value.chairProviderId) || undefined,
    quorumConfig: isRecord(value.quorumConfig)
      ? {
          minValidSpeakers: Math.max(1, Math.trunc(asNumber(value.quorumConfig.minValidSpeakers, 1))),
          minRatio: asNumber(value.quorumConfig.minRatio, 0.5),
        }
      : undefined,
    decisionStatus: DECISION_STATUSES.includes(value.decisionStatus as MeetingDecisionStatus)
      ? (value.decisionStatus as MeetingDecisionStatus)
      : undefined,
    finalDecision: normalizeFinalDecision(value.finalDecision),
    dissentRecords: normalizeDissentRecords(value.dissentRecords),
    humanReview: normalizeHumanReview(value.humanReview),
    origin: normalizeMeetingOrigin(value.origin),
    summaryStatus,
    chairDecisionStatus,
    chairFinalText,
    parseWarnings: parseWarnings && parseWarnings.length ? parseWarnings : undefined,
    minutesFile: isRecord(value.minutesFile)
      ? {
          path: asString(value.minutesFile.path) || undefined,
          error: asString(value.minutesFile.error) || undefined,
          status: ["created", "running", "stopping", "stopped", "finished", "failed"].includes(String(value.minutesFile.status))
            ? (value.minutesFile.status as MeetingStatus)
            : undefined,
        }
      : undefined,
    revision: Math.max(0, asNumber(value.revision)),
  }
}

function normalizeScheduler(value: unknown, fallbackMax: number): TeamSnapshot["scheduler"] {
  const record = isRecord(value) ? value : {}
  return {
    maxParallel: Math.max(1, Math.min(8, asNumber(record.maxParallel, fallbackMax || 1))),
    runningCount: Math.max(0, asNumber(record.runningCount, 0)),
    queuedCount: Math.max(0, asNumber(record.queuedCount, 0)),
    activeCwds: stringArray(record.activeCwds),
    cwdBlockedQueued: Math.max(0, asNumber(record.cwdBlockedQueued, 0)),
  }
}

export function normalizeSnapshot(value: unknown): TeamSnapshot {
  if (!isRecord(value)) throw new DataError("team_snapshot 返回了非对象数据")
  const config = normalizeConfig(value.config)
  const tasks = asArray(value.tasks)
    .map((task) => normalizeTask(task))
    .filter((task): task is TeamTask => task !== null)
  const runs = asArray(value.runs)
    .map(normalizeRun)
    .filter((run): run is TeamRun => run !== null)
  const health: Record<string, ProviderHealth> = {}
  if (isRecord(value.health)) {
    for (const [id, entry] of Object.entries(value.health)) health[id] = normalizeHealth(entry, id)
  }
  const installJobs = asArray(value.installJobs)
    .map(normalizeInstallJob)
    .filter((job): job is ProviderInstallJob => job !== null)
  const meetings = asArray(value.meetings)
    .map(normalizeMeeting)
    .filter((meeting): meeting is Meeting => meeting !== null)
  const skillCatalog = asArray(value.skillCatalog)
    .filter((entry): entry is Record<string, unknown> => isRecord(entry) && typeof entry.id === "string")
    .map((entry) => ({
      id: asString(entry.id),
      name: asString(entry.name, asString(entry.id)),
      description: asString(entry.description),
      source: entry.source === "trusted" ? ("trusted" as const) : ("builtin" as const),
    }))
  const assetsRecord = isRecord(value.assets) ? value.assets : {}
  const cats: Record<string, string> = {}
  if (isRecord(assetsRecord.cats)) {
    for (const [id, source] of Object.entries(assetsRecord.cats)) {
      if (typeof source === "string") cats[id] = source
    }
  }
  const avatars: Record<string, AvatarConfig> = {}
  if (isRecord(assetsRecord.avatars)) {
    for (const [id, entry] of Object.entries(assetsRecord.avatars)) {
      const avatar = normalizeAvatar(entry)
      if (avatar) avatars[id] = avatar
    }
  }
  return {
    revision: Math.max(0, Math.trunc(asNumber(value.revision))),
    currentSessionId: asString(value.currentSessionId) || undefined,
    config,
    runs,
    tasks,
    health,
    installJobs,
    meetings,
    activeMeetingId: asString(value.activeMeetingId) || undefined,
    scheduler: normalizeScheduler(value.scheduler, config.maxParallel),
    skillCatalog,
    assets: {
      office: asString(assetsRecord.office) || undefined,
      cats,
      avatars,
    },
    features: normalizeFeatureFlags(value.features),
    serverIdentity: normalizeServerIdentity(value.serverIdentity),
  }
}

export function snapshotFromToolResult(result: unknown): TeamSnapshot | null {
  const toolError = extractCallToolError(result)
  if (toolError) throw new DataError(toolError)
  const structured = unwrapStructured(result)
  const candidates: unknown[] = [structured]
  if (isRecord(structured)) {
    if (isRecord(structured.snapshot)) candidates.push(structured.snapshot)
    if (isRecord(structured.data)) candidates.push(structured.data)
    if (isRecord(structured.result)) candidates.push(structured.result)
  }
  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue
    if (!("config" in candidate) || !("tasks" in candidate)) continue
    return normalizeSnapshot(candidate)
  }
  return null
}

export function taskDetailFromToolResult(result: unknown, fallback?: TeamTask): TeamTask | null {
  const toolError = extractCallToolError(result)
  if (toolError) throw new DataError(toolError)
  const structured = unwrapStructured(result)
  if (!isRecord(structured)) return null
  if (isRecord(structured.task)) return normalizeTask(structured.task, fallback)
  if (isRecord(structured.detail)) return normalizeTask(structured.detail, fallback)
  return normalizeTask(structured, fallback)
}

export function healthFromToolResult(result: unknown, providerId: string): ProviderHealth | null {
  const toolError = extractCallToolError(result)
  if (toolError) throw new DataError(toolError)
  const structured = unwrapStructured(result)
  if (!isRecord(structured)) return null
  const candidate = isRecord(structured.health)
    ? structured.health
    : isRecord(structured.provider)
      ? structured.provider
      : structured
  if (!isRecord(candidate)) return null
  if (!("installed" in candidate) && !("auth" in candidate) && !("update" in candidate) && !("version" in candidate)) return null
  return normalizeHealth(candidate, providerId)
}

export function providerModelsFromToolResult(result: unknown): Record<string, ProviderModels> {
  const toolError = extractCallToolError(result)
  if (toolError) throw new DataError(toolError)
  const structured = unwrapStructured(result)
  if (!isRecord(structured)) return {}
  const output: Record<string, ProviderModels> = {}
  const normalize = (providerId: string, value: unknown): void => {
    if (!isRecord(value)) return
    const models = asArray(value.models)
      .filter((entry): entry is Record<string, unknown> => isRecord(entry) && typeof entry.id === "string")
      .map((entry): ProviderModelOption => ({
        id: asString(entry.id),
        name: asString(entry.name) || undefined,
        source: asString(entry.source, "配置文件"),
        origin: entry.origin === "vendor" || entry.origin === "user" || entry.origin === "configured"
          ? entry.origin
          : undefined,
        isDefault: entry.isDefault === true,
      }))
      .filter((entry) => entry.id.length > 0)
    output[providerId] = {
      providerId,
      configuredModel: asString(value.configuredModel) || undefined,
      models,
      detail: asString(value.detail) || undefined,
    }
  }
  if (isRecord(structured.providers)) {
    for (const [providerId, value] of Object.entries(structured.providers)) normalize(providerId, value)
  }
  if (isRecord(structured.provider)) normalize(asString(structured.provider.providerId), structured.provider)
  return output
}

export function providerList(config: TeamConfig): ProviderConfig[] {
  const entries = Object.values(config.providers)
  const known = new Map<string, number>(BUILTIN_PROVIDER_ORDER.map((id, index) => [id, index]))
  return [...entries].sort((a, b) => {
    const ai = known.get(a.id)
    const bi = known.get(b.id)
    if (ai !== undefined || bi !== undefined) {
      if (ai === undefined) return 1
      if (bi === undefined) return -1
      return ai - bi
    }
    return a.name.localeCompare(b.name, "zh-CN")
  })
}

export function taskForProvider(tasks: TeamTask[], providerId: string): TeamTask | undefined {
  const own = tasks.filter((task) => task.providerId === providerId)
  if (own.length === 0) return undefined
  const rank = (status: TaskStatus): number =>
    status === "running" ? 0 : status === "waiting_approval" ? 1 : status === "queued" ? 2 : 3
  const time = (task: TeamTask): number => {
    const value = new Date(task.createdAt).getTime()
    return Number.isNaN(value) ? 0 : value
  }
  return own.sort((a, b) => rank(a.status) - rank(b.status) || time(b) - time(a))[0]
}

export function tasksForProvider(tasks: TeamTask[], providerId: string): TeamTask[] {
  return tasks.filter((task) => task.providerId === providerId)
}

export function activeTaskCount(tasks: TeamTask[]): number {
  return tasks.filter(
    (task) => task.status === "running" || task.status === "waiting_approval" || task.status === "queued",
  ).length
}

export function summaryCounts(tasks: TeamTask[]): { running: number; done: number; failed: number; queued: number } {
  let running = 0
  let done = 0
  let failed = 0
  let queued = 0
  for (const task of tasks) {
    if (task.status === "running" || task.status === "waiting_approval") running += 1
    else if (task.status === "succeeded") done += 1
    else if (task.status === "failed") failed += 1
    else if (task.status === "queued") queued += 1
  }
  return { running, done, failed, queued }
}

export function isTaskActive(task: TeamTask): boolean {
  return task.status === "queued" || task.status === "running" || task.status === "waiting_approval"
}

export function invokedProviders(tasks: TeamTask[]): string[] {
  return [...new Set(tasks.map((task) => task.providerId))]
}

export interface SessionScope {
  sessionId?: string
  tasks: TeamTask[]
  latestRunTasks: TeamTask[]
  fallback: boolean
}

export function sessionScope(snapshot: TeamSnapshot | null): SessionScope {
  if (!snapshot) return { tasks: [], latestRunTasks: [], fallback: false }
  const newest = [...snapshot.tasks].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
  let sessionId = snapshot.currentSessionId
  let tasks = sessionId ? snapshot.tasks.filter((task) => task.sessionId === sessionId) : []
  let fallback = false
  if (tasks.length === 0) {
    sessionId = newest?.sessionId
    tasks = sessionId ? snapshot.tasks.filter((task) => task.sessionId === sessionId) : snapshot.tasks
    fallback = Boolean(snapshot.currentSessionId && snapshot.currentSessionId !== sessionId)
  }
  const latestRunId = [...tasks].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.runId
  const latestRunTasks = latestRunId ? tasks.filter((task) => task.runId === latestRunId) : []
  return { sessionId, tasks, latestRunTasks, fallback }
}
