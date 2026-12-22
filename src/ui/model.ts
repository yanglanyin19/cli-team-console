import type {
  AntigravityPermissionProfile,
  AvatarConfig,
  ChatSendKey,
  CustomProviderConfig,
  DataDirSource,
  DialogLayout,
  FeatureFlags,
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
  SkillCatalogEntry,
  SkillSource,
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
  WorktreeMergeState,
  WslBridgeConfig,
} from "../shared/types.js"
import { extractCallToolError, unwrapStructured } from "./bridge.js"
import { BUILTIN_PROVIDER_ORDER } from "./assets.js"
import { asArray, asNumber, asString, isRecord } from "./dom.js"
import { normalizeCliInvocationError } from "../shared/cli-error.js"
import type { TaskUsageSummary } from "../shared/usage.js"

/** Browser-side default flags (keeps internal pipeline switch prose out of app.js). */
export const DEFAULT_UI_FEATURES: FeatureFlags = {
  avatarCustomUpload: true,
  adapterStructuredErrors: true,
  flowDataSource: true,
  flowCanvas: true,
  memberView: true,
  antigravityScopedHeadless: true,
  antigravityAcpTransport: false,
  doubaoAcpTransport: false,
  healthProbeCache: true,
  storeIdleSkipScan: true,
  eventFrameCoalesce: true,
  capabilityNegotiation: true,
  taskWatchdog: true,
  wslCliBridge: false,
  sessionT3Layout: false,
  mergeWorktreeReview: false,
  snapshotDiskCache: true,
  incrementalSnapshot: true,
  eventDrivenRefresh: true,
  uiStreamFrameCoalesce: true,
  storeCrashFlush: true,
  watchdogMultiSignalShadow: true,
  watchdogMultiSignalEnforce: false,
  sessionProcessReuse: false,
  opencodeContextInjection: true,
  opencodeDaemonPool: false,
}

/** At most 5 user-facing switches exposed in Settings (synced with USER_FACING_SWITCH_NAMES). */
export const UI_USER_SWITCHES: ReadonlyArray<{
  name: keyof FeatureFlags
  label: string
  description: string
  defaultEnabled: boolean
}> = [
  { name: "mergeWorktreeReview", label: "Worktree 合并审查", description: "开启差异审查与本地合并；默认关闭仅只读预检。", defaultEnabled: false },
  { name: "wslCliBridge", label: "WSL CLI 桥接", description: "允许探测并执行 WSL 内的 CLI（与 Windows 目录隔离）。", defaultEnabled: false },
  { name: "antigravityAcpTransport", label: "Antigravity ACP 通道", description: "开启实时审批与单会话热复用。", defaultEnabled: false },
  { name: "doubaoAcpTransport", label: "豆包 ACP 通道", description: "开启单会话热复用，不支持时回退。", defaultEnabled: false },
  { name: "taskWatchdog", label: "任务看门狗与恢复", description: "静默只提示不自动杀，保留现场供重试或接盘。", defaultEnabled: true },
]

function normalizeUiFeatures(value: unknown): FeatureFlags {
  const out: FeatureFlags = { ...DEFAULT_UI_FEATURES }
  if (!isRecord(value)) return out
  for (const key of Object.keys(DEFAULT_UI_FEATURES) as Array<keyof FeatureFlags>) {
    const raw = value[key]
    if (typeof raw === "boolean") out[key] = raw
    else if (typeof raw === "string") {
      const s = raw.trim().toLowerCase()
      if (s) out[key] = !(s === "0" || s === "false" || s === "off")
    }
  }
  return out
}

export class DataError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "DataError"
  }
}

/** 并发上限：全局与单 CLI 各自独立（types.ts 统一扩展前的本地常量）。 */
export const MAX_GLOBAL_PARALLEL = 32
export const MAX_PER_PROVIDER_PARALLEL = 16
export const DEFAULT_PER_PROVIDER_PARALLEL = 2

/** 局部扩展类型：共享类型尚未声明的 0.14.0 字段在此安全读取。 */
type UiConfig = TeamConfig & { maxParallelPerProvider?: number }
type UiScheduler = TeamSnapshot["scheduler"] & {
  maxParallelPerProvider: number
  activeByProvider?: Record<string, number>
  readOnlyMode?: boolean
  readOnlyReason?: string
}
type UiTask = TeamTask & {
  instanceNumber?: number
  scopePaths?: string[]
  modifiedFiles?: string[]
  crossModifiedFiles?: string[]
  origin?: "delegate" | "chat"
  acpWarmActive?: boolean
}

const TASK_STATUSES: TaskStatus[] = ["queued", "running", "waiting_approval", "succeeded", "failed", "cancelled", "interrupted", "blocked_by_upstream"]
const EVENT_TYPES: TaskEvent["type"][] = ["status", "message", "tool", "result", "error", "raw"]
const PROGRESS_PHASES: TeamTask["progress"]["phase"][] = ["queued", "starting", "working", "reviewing", "finishing", "done"]

function stringArray(value: unknown): string[] {
  return asArray(value).filter((item): item is string => typeof item === "string")
}

/**
 * UI-side read model for a task's token usage. Mirrors the server contract
 * (normalizeTaskUsage) without importing the whole usage module (and its
 * accumulator) into the browser bundle. Preserves the three-state status and
 * never fabricates numbers: cacheHitRate is recomputed only from reported counts.
 */
function normalizeUsage(value: unknown): TaskUsageSummary | undefined {
  if (!isRecord(value)) return undefined
  const status = value.status
  if (status !== "verified" && status !== "partial" && status !== "unreported") return undefined
  if (typeof value.providerId !== "string" || !value.providerId) return undefined
  const count = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined
  const input = count(value.input)
  const cacheRead = count(value.cacheRead)
  const cacheCreation = count(value.cacheCreation)
  const output = count(value.output)
  if (input === undefined || cacheRead === undefined || cacheCreation === undefined || output === undefined) return undefined
  let cacheHitRate: number | null
  if (typeof value.cacheHitRate === "number" && Number.isFinite(value.cacheHitRate)) cacheHitRate = value.cacheHitRate
  else if (value.cacheHitRate === null) cacheHitRate = null
  else {
    const denominator = input + cacheRead + cacheCreation
    cacheHitRate = denominator > 0 ? cacheRead / denominator : null
  }
  const usage: TaskUsageSummary = {
    status,
    providerId: value.providerId,
    input,
    cacheRead,
    cacheCreation,
    output,
    cacheHitRate,
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : new Date().toISOString(),
  }
  if (typeof value.reasoning === "number" && Number.isFinite(value.reasoning) && value.reasoning >= 0) usage.reasoning = value.reasoning
  return usage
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

function normalizeConfig(value: unknown): UiConfig {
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
  const themeValues = ["system", "dark", "light", "midnight", "forest", "sand", "sakura", "liquid-glass", "frosted-glass", "parchment", "prism"] as const
  const theme = themeValues.includes(appearance.theme as typeof themeValues[number])
    ? (appearance.theme as typeof themeValues[number])
    : "system"
  const color = (input: unknown): string => {
    const text = asString(input)
    return /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(text) ? text : ""
  }
  const defaultView: TeamView = value.defaultView === "chat" ? "chat" : "flow"
  const dialogLayout: DialogLayout = value.dialogLayout === "right" ? "right" : "bottom"
  const chatSendKey: ChatSendKey = value.chatSendKey === "mod-enter" ? "mod-enter" : "enter"
  const wslRaw = isRecord(value.wsl) ? value.wsl : {}
  const wslDistro = asString(wslRaw.distro)
  const wslCwd = asString(wslRaw.defaultCwd)
  const wsl: WslBridgeConfig = {
    enabled: wslRaw.enabled === true,
    distro: /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(wslDistro) ? wslDistro : "",
    defaultCwd: wslCwd.startsWith("/") && !/^\/mnt\/[a-z](\/|$)/i.test(wslCwd) && !/(?:^|\/)\.\.(?:\/|$)/.test(wslCwd) ? wslCwd : "",
  }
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
    maxParallel: Math.min(MAX_GLOBAL_PARALLEL, Math.max(1, Math.round(asNumber(value.maxParallel, 3)))),
    // 旧快照没有单 CLI 上限：回退 2，保持原有行为。
    maxParallelPerProvider: Math.min(
      MAX_PER_PROVIDER_PARALLEL,
      Math.max(1, Math.round(asNumber(value.maxParallelPerProvider, DEFAULT_PER_PROVIDER_PARALLEL))),
    ),
    defaultView,
    dialogLayout,
    chatSendKey,
    wsl,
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
  const riskLevel = value.riskLevel === "low_risk" || value.riskLevel === "high_risk" ? value.riskLevel : undefined
  const actor = value.actor === "host" || value.actor === "user" ? value.actor : undefined
  const riskReasons = Array.isArray(value.riskReasons)
    ? value.riskReasons.filter((item): item is string => typeof item === "string" && Boolean(item))
    : undefined
  return {
    id: value.id,
    question: value.question,
    command: asString(value.command) || undefined,
    status,
    requestedAt: asString(value.requestedAt),
    resolvedAt: asString(value.resolvedAt) || undefined,
    decision,
    ...(riskLevel ? { riskLevel } : {}),
    ...(riskReasons?.length ? { riskReasons } : {}),
    ...(asString(value.hostAssessment) ? { hostAssessment: asString(value.hostAssessment) } : {}),
    ...(actor ? { actor } : {}),
    ...(value.escalatedToUser === true ? { escalatedToUser: true } : {}),
    ...(asString(value.batchDigest) ? { batchDigest: asString(value.batchDigest) } : {}),
  }
}

function normalizeDegradedParams(value: unknown): TeamTask["degradedParams"] {
  if (!Array.isArray(value)) return undefined
  const list = value.filter(isRecord).flatMap((item) => {
    const field: "reasoningEffort" | "contextWindow" | undefined =
      item.field === "reasoningEffort" || item.field === "contextWindow" ? item.field : undefined
    const from = asString(item.from)
    const to = asString(item.to)
    const reason = asString(item.reason)
    return field && from ? [{ field, from, to, reason }] : []
  })
  return list.length ? list : undefined
}

function normalizeTask(value: unknown, fallback?: TeamTask): UiTask | null {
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
  // 独立实例号与写作用域：0.14.0 新增，旧快照缺省即省略。
  const instanceNumber =
    typeof value.instanceNumber === "number" && Number.isInteger(value.instanceNumber) && value.instanceNumber > 0
      ? value.instanceNumber
      : undefined
  const scopePaths = stringArray(value.scopePaths)
  const modifiedFiles = stringArray(value.modifiedFiles)
  const crossModifiedFiles = stringArray(value.crossModifiedFiles)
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
    pendingApprovals: Array.isArray(value.pendingApprovals)
      ? value.pendingApprovals.map(normalizeApproval).filter((item): item is TaskApproval => item !== undefined)
      : fallback?.pendingApprovals,
    degradedParams: normalizeDegradedParams(value.degradedParams) ?? fallback?.degradedParams,
    result: asString(value.result) || undefined,
    error: asString(value.error) || undefined,
    promptTruncated: value.promptTruncated === true ? true : fallback?.promptTruncated,
    resultTruncated: value.resultTruncated === true ? true : fallback?.resultTruncated,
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
    usage: normalizeUsage(value.usage) ?? fallback?.usage,
    ...(instanceNumber ? { instanceNumber } : {}),
    ...(scopePaths.length ? { scopePaths } : {}),
    ...(modifiedFiles.length ? { modifiedFiles } : {}),
    ...(crossModifiedFiles.length ? { crossModifiedFiles } : {}),
    ...(value.origin === "chat" || value.origin === "delegate" ? { origin: value.origin } : fallback?.origin ? { origin: fallback.origin } : {}),
    ...(typeof value.acpWarmActive === "boolean" ? { acpWarmActive: value.acpWarmActive } : typeof (fallback as { acpWarmActive?: unknown } | undefined)?.acpWarmActive === "boolean" ? { acpWarmActive: (fallback as { acpWarmActive?: boolean }).acpWarmActive } : {}),
    ...(isRecord(value.mergeState) && (value.mergeState.status === "merged" || value.mergeState.status === "reverted")
      ? { mergeState: value.mergeState as unknown as WorktreeMergeState }
      : fallback?.mergeState
        ? { mergeState: fallback.mergeState }
        : {}),
    ...(isRecord(value.watchdogPrompt) && typeof value.watchdogPrompt.id === "string"
      ? { watchdogPrompt: value.watchdogPrompt as unknown as TeamTask["watchdogPrompt"] }
      : value.watchdogPrompt === null || value.watchdogPrompt === undefined
        ? {}
        : fallback?.watchdogPrompt
          ? { watchdogPrompt: fallback.watchdogPrompt }
          : {}),
    ...(value.watchdogTerminated === true ? { watchdogTerminated: true } : {}),
    ...(value.hostIsolated === true ? { hostIsolated: true } : {}),
    ...(isRecord(value.modelSnapshot) && typeof value.modelSnapshot.model === "string"
      ? { modelSnapshot: value.modelSnapshot as unknown as TeamTask["modelSnapshot"] }
      : fallback?.modelSnapshot
        ? { modelSnapshot: fallback.modelSnapshot }
        : {}),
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
  const sourceRaw = asString(record.source)
  const source: ProviderHealth["source"] =
    sourceRaw === "host" || sourceRaw === "live" || sourceRaw === "cache" || sourceRaw === "stale-cache" || sourceRaw.startsWith("wsl:")
      ? (sourceRaw as ProviderHealth["source"])
      : undefined
  const driftRaw = isRecord(record.protocolDrift) ? record.protocolDrift : undefined
  const protocolDrift =
    driftRaw && (driftRaw.status === "aligned" || driftRaw.status === "drift" || driftRaw.status === "unverified")
      ? {
          status: driftRaw.status as "aligned" | "drift" | "unverified",
          capabilityVerified: (driftRaw.capabilityVerified === "captured" || driftRaw.capabilityVerified === "documented" || driftRaw.capabilityVerified === "unverified"
            ? driftRaw.capabilityVerified
            : "unverified") as "captured" | "documented" | "unverified",
          fixtureAnchor: asString(driftRaw.fixtureAnchor) || undefined,
          detectedVersion: asString(driftRaw.detectedVersion) || undefined,
          detail: asString(driftRaw.detail) || undefined,
        }
      : undefined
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
    ...(source ? { source } : {}),
    ...(asString(record.cachedAt) ? { cachedAt: asString(record.cachedAt) } : {}),
    ...(protocolDrift ? { protocolDrift } : {}),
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

const DATA_DIR_SOURCES: readonly DataDirSource[] = ["env_cli_team", "env_qoder", "qoder_home", "xdg"]

function normalizeServerIdentity(value: unknown): ServerIdentity | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.pid !== "number" || !Number.isFinite(value.pid)) return undefined
  if (typeof value.dataDir !== "string" || !value.dataDir) return undefined
  if (typeof value.pluginRoot !== "string" || !value.pluginRoot) return undefined
  if (!DATA_DIR_SOURCES.includes(value.dataDirSource as DataDirSource)) return undefined
  return {
    pid: value.pid,
    pidStartTime: asString(value.pidStartTime),
    startedAt: asString(value.startedAt),
    pluginRoot: value.pluginRoot,
    dataDir: value.dataDir,
    dataDirSource: value.dataDirSource as DataDirSource,
    sessionId: asString(value.sessionId) || undefined,
  }
}

function normalizeSnapshotPerf(value: unknown): TeamSnapshot["_perf"] {
  if (!isRecord(value)) return undefined
  const refreshMs = asNumber(value.refreshMs, NaN)
  const snapshotMs = asNumber(value.snapshotMs, NaN)
  const totalMs = asNumber(value.totalMs, NaN)
  const taskCount = asNumber(value.taskCount, NaN)
  if (!Number.isFinite(totalMs)) return undefined
  return {
    refreshMs: Number.isFinite(refreshMs) ? refreshMs : 0,
    snapshotMs: Number.isFinite(snapshotMs) ? snapshotMs : 0,
    totalMs,
    taskCount: Number.isFinite(taskCount) ? taskCount : 0,
  }
}

function normalizeActiveByProvider(value: unknown): Record<string, number> | undefined {
  if (!isRecord(value)) return undefined
  const counts: Record<string, number> = {}
  for (const [id, count] of Object.entries(value)) {
    const n = typeof count === "number" ? count : Number(count)
    if (!Number.isFinite(n)) continue
    counts[id] = Math.max(0, Math.round(n))
  }
  return Object.keys(counts).length ? counts : undefined
}

function normalizeScheduler(value: unknown, fallbackMax: number): UiScheduler {
  const record = isRecord(value) ? value : {}
  const scheduler: UiScheduler = {
    maxParallel: Math.max(1, Math.min(MAX_GLOBAL_PARALLEL, asNumber(record.maxParallel, fallbackMax || 1))),
    runningCount: Math.max(0, asNumber(record.runningCount, 0)),
    queuedCount: Math.max(0, asNumber(record.queuedCount, 0)),
    activeCwds: stringArray(record.activeCwds),
    cwdBlockedQueued: Math.max(0, asNumber(record.cwdBlockedQueued, 0)),
    maxParallelPerProvider: Math.max(
      1,
      Math.min(MAX_PER_PROVIDER_PARALLEL, Math.round(asNumber(record.maxParallelPerProvider, DEFAULT_PER_PROVIDER_PARALLEL))),
    ),
  }
  const activeByProvider = normalizeActiveByProvider(record.activeByProvider)
  if (activeByProvider) scheduler.activeByProvider = activeByProvider
  if (record.readOnlyMode === true) scheduler.readOnlyMode = true
  const readOnlyReason = asString(record.readOnlyReason)
  if (readOnlyReason) scheduler.readOnlyReason = readOnlyReason
  return scheduler
}

function normalizeDelta(value: unknown): TeamSnapshot["delta"] {
  if (!isRecord(value) || value.incremental !== true) return undefined
  if (!Array.isArray(value.order)) return undefined
  const order = value.order.filter((item): item is string => typeof item === "string")
  const changedTaskIds = Array.isArray(value.changedTaskIds)
    ? value.changedTaskIds.filter((item): item is string => typeof item === "string")
    : []
  const baseRevision = Math.trunc(asNumber(value.baseRevision, -1))
  const revision = Math.trunc(asNumber(value.revision, -1))
  if (baseRevision < 0 || revision < 0) return undefined
  return {
    incremental: true,
    baseRevision,
    revision,
    order,
    changedTaskIds,
    full: value.full === true,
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
  const skillCatalog: SkillCatalogEntry[] = asArray(value.skillCatalog)
    .filter((entry): entry is Record<string, unknown> => isRecord(entry) && typeof entry.id === "string")
    .map((entry) => {
      const source: SkillSource =
        entry.source === "trusted" || entry.source === "host" || entry.source === "cli"
          ? entry.source
          : "builtin"
      const originLabel = asString(entry.originLabel) || undefined
      const providerId = asString(entry.providerId) || undefined
      return {
        id: asString(entry.id),
        name: asString(entry.name, asString(entry.id)),
        description: asString(entry.description),
        source,
        ...(originLabel ? { originLabel } : {}),
        ...(providerId ? { providerId } : {}),
      }
    })
  const workspaceRoots = stringArray(value.workspaceRoots)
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
    ...(asString(value.epoch) ? { epoch: asString(value.epoch) } : {}),
    currentSessionId: asString(value.currentSessionId) || undefined,
    config,
    runs,
    tasks,
    health,
    installJobs,
    scheduler: normalizeScheduler(value.scheduler, config.maxParallel),
    _perf: normalizeSnapshotPerf(value._perf),
    skillCatalog,
    ...(workspaceRoots.length ? { workspaceRoots } : {}),
    assets: {
      office: asString(assetsRecord.office) || undefined,
      cats,
      avatars,
    },
    features: normalizeUiFeatures(value.features),
    serverIdentity: normalizeServerIdentity(value.serverIdentity),
    ...(value.cached === true ? { cached: true } : {}),
    ...(asString(value.cachedAt) ? { cachedAt: asString(value.cachedAt) } : {}),
    ...(value.standaloneMode === true ? { standaloneMode: true } : {}),
    ...(normalizeDelta(value.delta) ? { delta: normalizeDelta(value.delta) } : {}),
  }
}

/**
 * Merge an incremental snapshot delta onto the previous snapshot.
 * Returns null when the delta cannot be applied safely; callers must then
 * perform one full (non-incremental) reconcile request.
 */
export function applySnapshotDelta(previous: TeamSnapshot | null, incoming: TeamSnapshot): TeamSnapshot | null {
  const delta = incoming.delta
  if (!previous || !delta || !delta.incremental || delta.full) return null
  // 进程纪元必须一致：重启后 revision 从 1 重新计数，baseRevision 撞号会让
  // 增量合并到上一个进程的旧任务集上。
  if (incoming.epoch && previous.epoch && incoming.epoch !== previous.epoch) return null
  if (previous.cached) return null
  if (delta.baseRevision !== previous.revision) return null
  const byId = new Map(previous.tasks.map((task) => [task.id, task]))
  for (const task of incoming.tasks) byId.set(task.id, task)
  const tasks: TeamTask[] = []
  for (const id of delta.order) {
    const task = byId.get(id)
    if (task) tasks.push(task)
  }
  // If the server sent tasks that are not represented in order, the delta is
  // inconsistent; fall back to a full snapshot.
  if (incoming.tasks.some((task) => !delta.order.includes(task.id))) return null
  return { ...incoming, tasks, delta: undefined }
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
        ...(entry.billing === "free" || entry.billing === "paid" || entry.billing === "unknown" ? { billing: entry.billing } : {}),
        ...(typeof entry.billingSource === "string" && entry.billingSource ? { billingSource: entry.billingSource } : {}),
        ...(typeof entry.contextMax === "number" && Number.isFinite(entry.contextMax) ? { contextMax: entry.contextMax } : {}),
        ...(entry.contextSource === "user" || entry.contextSource === "config" || entry.contextSource === "unknown"
          ? { contextSource: entry.contextSource }
          : {}),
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
