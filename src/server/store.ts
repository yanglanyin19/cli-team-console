import { appendFile, mkdir, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises"
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import type {
  CliInvocationError,
  ParamDegradation,
  PermissionDenial,
  ProviderHealth,
  TaskApproval,
  TaskEvent,
  TaskModelSnapshot,
  TeamConfig,
  TeamRun,
  TeamTask,
  WatchdogPrompt,
  WorktreeMergeState,
} from "../shared/types.js"
import { normalizeCliInvocationError } from "../shared/cli-error.js"
import { normalizeTaskUsage, type TaskUsageSummary } from "../shared/usage.js"
import { normalizeMemberSnapshot } from "../shared/team-members.js"
import {
  normalizeAttempt,
  normalizeDependsOn,
  normalizeExecutionMode,
} from "../shared/task-dag.js"
import { applyConfigPatch, backupConfigFile, migrateConfigMembers, normalizeConfig } from "./config.js"
import { isPidAlive } from "./concurrency-guard.js"
import { featureEnabled, setFeatureRuntimeOverrides, setWslRuntimeConfig } from "./features.js"
import { ensureServerDirs, serverPaths, type ServerPaths } from "./paths.js"
import { isThisProcess, processStartTime } from "./process-identity.js"
import {
  appendJsonlRotating,
  boundEvent,
  DEFER_SIGNAL_MIN_INTERVAL_MS,
  MAX_EVENTS,
  parseLogEvents,
  TASK_LOG_TAIL_BYTES,
  TaskLogManager,
  WATCHDOG_SIGNAL_LOG_MAX_BYTES,
} from "./store-task-log.js"
import { StoreWriterLock, writerLockFileFor } from "./store-writer-lock.js"
import {
  atomicWriteJson,
  formatError,
  isRecord,
  nowIso,
  readJsonFile,
  truncateBytes,
} from "./util.js"

const MAX_TASK_RESULT_BYTES = 64 * 1024
export const MAX_STORED_RESULT_BYTES = 512 * 1024
/** In-memory hot cache bound; least-recently-used tasks are reloaded from disk on demand (V15). */
export const MAX_RESIDENT_TASKS = 200

/** Repeated snapshot polls within this window reuse the last disk scan. */
const REFRESH_DEBOUNCE_MS = 250
/** Compact projection bounds for snapshot payloads. */
export const COMPACT_PROMPT_CHARS = 200
export const COMPACT_RESULT_CHARS = 1000

type PersistedTask = Omit<TeamTask, "events"> & { events?: TaskEvent[] }


function normalizeTask(raw: unknown): TeamTask | null {
  if (!isRecord(raw)) return null
  if (typeof raw.id !== "string" || typeof raw.runId !== "string" || typeof raw.providerId !== "string") return null
  if (typeof raw.title !== "string" || typeof raw.prompt !== "string" || typeof raw.cwd !== "string") return null
  const status = raw.status
  const allowed = new Set(["queued", "running", "waiting_approval", "succeeded", "failed", "cancelled", "interrupted", "blocked_by_upstream"])
  const events = Array.isArray(raw.events)
    ? raw.events.filter(isRecord).map((item) => ({
        seq: typeof item.seq === "number" ? item.seq : 0,
        at: typeof item.at === "string" ? item.at : nowIso(),
        type: (typeof item.type === "string" ? item.type : "raw") as TaskEvent["type"],
        role: typeof item.role === "string" ? (item.role as TaskEvent["role"]) : undefined,
        text: typeof item.text === "string" ? item.text : "",
        data: isRecord(item.data) ? item.data : undefined,
        cliError: normalizeCliInvocationError(item.cliError),
      }))
    : []
  const progress = isRecord(raw.progress) ? raw.progress : {}
  const phase = ["queued", "starting", "working", "reviewing", "finishing", "done"].includes(String(progress.phase))
    ? (progress.phase as TeamTask["progress"]["phase"])
    : "queued"
  const task: TeamTask = {
    id: raw.id,
    runId: raw.runId,
    sessionId: typeof raw.sessionId === "string" && raw.sessionId ? raw.sessionId.slice(0, 200) : undefined,
    providerId: raw.providerId,
    providerName: typeof raw.providerName === "string" ? raw.providerName : raw.providerId,
    title: typeof raw.title === "string" ? raw.title : "",
    prompt: typeof raw.prompt === "string" ? raw.prompt : "",
    mode: raw.mode === "edit" ? "edit" : "read",
    model: typeof raw.model === "string" ? raw.model : "",
    reasoningEffort: typeof raw.reasoningEffort === "string" ? raw.reasoningEffort : undefined,
    contextWindow: typeof raw.contextWindow === "string" ? raw.contextWindow : undefined,
    status: allowed.has(String(status)) ? (status as TeamTask["status"]) : "interrupted",
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : nowIso(),
    startedAt: typeof raw.startedAt === "string" ? raw.startedAt : undefined,
    finishedAt: typeof raw.finishedAt === "string" ? raw.finishedAt : undefined,
    cwd: raw.cwd,
    worktreePath: typeof raw.worktreePath === "string" ? raw.worktreePath : undefined,
    branch: typeof raw.branch === "string" ? raw.branch : undefined,
    providerSessionId: typeof raw.providerSessionId === "string" ? raw.providerSessionId : undefined,
    resumeMode: raw.resumeMode === "native" || raw.resumeMode === "context" ? raw.resumeMode : "none",
    skillIds: Array.isArray(raw.skillIds) ? raw.skillIds.filter((id): id is string => typeof id === "string") : [],
    injectedSkills: Array.isArray(raw.injectedSkills)
      ? raw.injectedSkills.filter((id): id is string => typeof id === "string")
      : [],
    events,
    approval: normalizeApproval(raw.approval),
    pendingApprovals: Array.isArray(raw.pendingApprovals)
      ? raw.pendingApprovals.map(normalizeApproval).filter((item): item is TaskApproval => item !== undefined)
      : undefined,
    degradedParams: normalizeDegradedParams(raw.degradedParams),
    result: typeof raw.result === "string" ? raw.result : undefined,
    error: typeof raw.error === "string" ? raw.error : undefined,
    exitCode: typeof raw.exitCode === "number" ? raw.exitCode : undefined,
    progress: {
      phase,
      label: typeof progress.label === "string" ? progress.label : "",
    },
    // Legacy records have no dependency data: empty deps, standalone, first attempt.
    dependsOn: normalizeDependsOn(raw.dependsOn),
    order: typeof raw.order === "number" && Number.isInteger(raw.order) ? raw.order : undefined,
    executionMode: normalizeExecutionMode(raw.executionMode),
    attempt: normalizeAttempt(raw.attempt),
    blockedByUpstream: Array.isArray(raw.blockedByUpstream)
      ? normalizeDependsOn(raw.blockedByUpstream)
      : undefined,
    permissionDenials: normalizePermissionDenials(raw.permissionDenials),
    // Frozen member facts of the dispatch; later member edits never rewrite them.
    memberSnapshot: normalizeMemberSnapshot(raw.memberSnapshot),
  }
  // 0.14.0：兼容保留尚未进入共享类型的归属/作用域字段。
  if (typeof raw.ownerPid === "number") task.ownerPid = raw.ownerPid
  if (typeof raw.ownerStartTime === "string") task.ownerStartTime = raw.ownerStartTime
  if (typeof raw.instanceNumber === "number") task.instanceNumber = raw.instanceNumber
  const strings = (value: unknown): string[] | undefined =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined
  const scopePaths = strings(raw.scopePaths)
  const modifiedFiles = strings(raw.modifiedFiles)
  const crossModifiedFiles = strings(raw.crossModifiedFiles)
  if (scopePaths) task.scopePaths = scopePaths
  if (modifiedFiles) task.modifiedFiles = modifiedFiles
  if (crossModifiedFiles) task.crossModifiedFiles = crossModifiedFiles
  if (isRecord(raw.mergeState) && (raw.mergeState.status === "merged" || raw.mergeState.status === "reverted")) {
    task.mergeState = raw.mergeState as unknown as WorktreeMergeState
  }
  // 0.21.0：看门狗提示、终止标记与模型元数据快照；旧 task JSON 缺省时保持未设置。
  // 只有“仍在等待决定”的任务才允许带提示：取消/中断/失败/已完成的任务即使旧
  // JSON 里残留 watchdogPrompt 也要丢弃，否则重启后旧按钮会误杀进程。
  const pendingStatuses: TeamTask["status"][] = ["running", "waiting_approval"]
  if (isRecord(raw.watchdogPrompt) && typeof raw.watchdogPrompt.id === "string" && pendingStatuses.includes(task.status)) {
    const prompt = raw.watchdogPrompt
    if (
      typeof prompt.requestedAt === "string" &&
      typeof prompt.idleMs === "number" &&
      typeof prompt.idleTimeoutMs === "number" &&
      isRecord(prompt.snapshot)
    ) {
      task.watchdogPrompt = prompt as unknown as WatchdogPrompt
    }
  }
  if (raw.watchdogTerminated === true) task.watchdogTerminated = true
  if (isRecord(raw.modelSnapshot) && typeof raw.modelSnapshot.model === "string") {
    const ms = raw.modelSnapshot
    const billing = ms.billing === "free" || ms.billing === "paid" || ms.billing === "unknown" ? ms.billing : undefined
    const contextSource = ms.contextSource === "user" || ms.contextSource === "config" || ms.contextSource === "unknown" ? ms.contextSource : undefined
    const snapshot: TaskModelSnapshot = {
      model: String(ms.model),
      ...(billing ? { billing } : {}),
      ...(typeof ms.billingSource === "string" ? { billingSource: ms.billingSource } : {}),
      ...(typeof ms.contextMax === "number" && Number.isFinite(ms.contextMax) ? { contextMax: ms.contextMax } : {}),
      ...(contextSource ? { contextSource } : {}),
      ...(typeof ms.source === "string" ? { source: ms.source } : {}),
      ...(typeof ms.frozenAt === "string" ? { frozenAt: ms.frozenAt } : {}),
    }
    task.modelSnapshot = snapshot
  }
  // S2-3：旧任务没有 usage 字段时保持 undefined，不强填假零。
  const usage = normalizeTaskUsage(raw.usage)
  if (usage) task.usage = usage
  return task
}

function normalizePermissionDenials(raw: unknown): PermissionDenial[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const denials: PermissionDenial[] = []
  for (const item of raw) {
    if (!isRecord(item) || typeof item.action !== "string" || !item.action.trim()) continue
    denials.push({
      kind: "permission_denied",
      action: item.action,
      displayName: typeof item.displayName === "string" ? item.displayName : undefined,
      tool: typeof item.tool === "string" ? item.tool : undefined,
      target: typeof item.target === "string" ? item.target : undefined,
      suggestedRule: typeof item.suggestedRule === "string" ? item.suggestedRule : undefined,
      source: item.source === "stderr" ? "stderr" : "result",
      at: typeof item.at === "string" ? item.at : nowIso(),
    })
  }
  return denials.length ? denials : undefined
}

function normalizeDegradedParams(raw: unknown): ParamDegradation[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const list: ParamDegradation[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    if (item.field !== "reasoningEffort" && item.field !== "contextWindow") continue
    if (typeof item.from !== "string" || !item.from) continue
    list.push({
      field: item.field,
      from: item.from,
      to: typeof item.to === "string" ? item.to : "",
      reason: typeof item.reason === "string" ? item.reason : "",
    })
  }
  return list.length ? list : undefined
}

function normalizeApproval(raw: unknown): TaskApproval | undefined {
  if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.question !== "string") return undefined
  const status = raw.status === "approved" || raw.status === "denied" ? raw.status : "pending"
  const decision = raw.decision === "allow" || raw.decision === "deny" ? raw.decision : undefined
  const riskLevel = raw.riskLevel === "low_risk" || raw.riskLevel === "high_risk" ? raw.riskLevel : undefined
  const actor = raw.actor === "host" || raw.actor === "user" ? raw.actor : undefined
  const riskReasons = Array.isArray(raw.riskReasons)
    ? raw.riskReasons.filter((item): item is string => typeof item === "string" && item.length > 0)
    : undefined
  return {
    id: raw.id,
    question: raw.question,
    command: typeof raw.command === "string" ? raw.command.slice(0, 4000) : undefined,
    status,
    requestedAt: typeof raw.requestedAt === "string" ? raw.requestedAt : nowIso(),
    resolvedAt: typeof raw.resolvedAt === "string" ? raw.resolvedAt : undefined,
    decision,
    ...(riskLevel ? { riskLevel } : {}),
    ...(riskReasons?.length ? { riskReasons } : {}),
    ...(typeof raw.hostAssessment === "string" && raw.hostAssessment ? { hostAssessment: raw.hostAssessment } : {}),
    ...(actor ? { actor } : {}),
    ...(raw.escalatedToUser === true ? { escalatedToUser: true } : {}),
    ...(typeof raw.batchDigest === "string" && raw.batchDigest ? { batchDigest: raw.batchDigest } : {}),
  }
}

function normalizeRun(raw: unknown): TeamRun | null {
  if (!isRecord(raw)) return null
  if (typeof raw.id !== "string") return null
  const status = ["running", "completed", "failed", "cancelled"].includes(String(raw.status))
    ? (raw.status as TeamRun["status"])
    : "running"
  return {
    id: raw.id,
    title: typeof raw.title === "string" ? raw.title : raw.id,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : nowIso(),
    taskIds: Array.isArray(raw.taskIds) ? raw.taskIds.filter((id): id is string => typeof id === "string") : [],
    status,
    executionMode: normalizeExecutionMode(raw.executionMode),
  }
}

export function isTerminalStatus(status: TeamTask["status"]): boolean {
  return (
    status === "succeeded" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted" ||
    status === "blocked_by_upstream"
  )
}

export type PublicTask = TeamTask

/** Third argument of `publicTask`: a bare boolean or `{ compact?: boolean }`. */
export type PublicTaskOptions = boolean | { compact?: boolean }

function resolveCompact(options?: PublicTaskOptions): boolean {
  if (typeof options === "boolean") return options
  return options?.compact === true
}

/**
 * Outbound task projection. `compact` bounds the prompt/result to snapshot
 * budgets and marks the truncated fields; the default keeps the full prompt
 * and the usual 64KB result bound.
 */
export function publicTask(task: TeamTask, eventLimit = 80, options?: PublicTaskOptions): PublicTask {
  const compact = resolveCompact(options)
  const events = task.events.slice(-Math.max(0, eventLimit))
  if (!compact) {
    const rawResult = task.result
    const resultExceeded = Boolean(rawResult && Buffer.byteLength(rawResult, "utf8") > MAX_TASK_RESULT_BYTES)
    return {
      ...task,
      result: rawResult ? truncateBytes(rawResult, MAX_TASK_RESULT_BYTES) : rawResult,
      ...(resultExceeded ? { resultTruncated: true } : {}),
      events,
    }
  }
  const projected: PublicTask = { ...task, events }
  if (task.prompt.length > COMPACT_PROMPT_CHARS) {
    projected.prompt = task.prompt.slice(0, COMPACT_PROMPT_CHARS)
    projected.promptTruncated = true
  }
  if (task.result && task.result.length > COMPACT_RESULT_CHARS) {
    projected.result = task.result.slice(0, COMPACT_RESULT_CHARS)
    projected.resultTruncated = true
  }
  return projected
}

async function mtimeOf(file: string): Promise<number> {
  try {
    return (await stat(file)).mtimeMs
  } catch {
    return 0
  }
}

/**
 * Read a JSON file together with the mtime of the bytes actually read.
 * Retries when the file is replaced between stat/read/stat, so a concurrent
 * atomic rename cannot pair an old value with a new stamp (or vice versa).
 * Unstable after retries returns stamp 0 so the next refresh re-reads.
 */
async function readJsonFileWithStamp<T>(file: string): Promise<{ value: T | null; stamp: number }> {
  let value: T | null = null
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const before = await mtimeOf(file)
    value = await readJsonFile<T>(file)
    const after = await mtimeOf(file)
    if (before === after) return { value, stamp: after }
  }
  return { value, stamp: 0 }
}

/** 审批/合并审计 JSONL 达 4MB 前预写轮转，至少保留一份 `.1.jsonl` 归档（D6）。 */
export const AUDIT_LOG_MAX_BYTES = 4 * 1024 * 1024
/** 审计列表只读取尾部 256KB，避免历史大文件阻塞。 */
export const AUDIT_LOG_TAIL_BYTES = 256 * 1024

export function auditArchivePath(file: string): string {
  return file.endsWith(".jsonl") ? `${file.slice(0, -6)}.1.jsonl` : `${file}.1.jsonl`
}

/**
 * 写前轮转 + 追加写入审计 JSONL（严格 fail-closed：rename / appendFile 失败必须抛错）。
 * 并发调用由 Store 上的串行队列保证顺序。
 */
export async function appendAuditJsonlRotating(
  file: string,
  line: string,
  maxBytes = AUDIT_LOG_MAX_BYTES,
): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const incoming = Buffer.byteLength(line, "utf8")
  let currentSize = 0
  try {
    const info = await stat(file)
    if (info.isDirectory()) {
      const error = new Error(`EISDIR: 审计日志路径是目录而非文件: ${file}`) as NodeJS.ErrnoException
      error.code = "EISDIR"
      throw error
    }
    currentSize = info.size
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  if (currentSize > 0 && currentSize + incoming > maxBytes) {
    const archive = auditArchivePath(file)
    await rename(file, archive)
  }
  await appendFile(file, line, { encoding: "utf8", mode: 0o600 })
}

/** 读取审计 JSONL 尾部最多 maxBytes（截断时丢弃首条可能残缺的半行）。 */
export async function readAuditJsonlTail(
  file: string,
  maxBytes = AUDIT_LOG_TAIL_BYTES,
): Promise<string> {
  const info = await stat(file)
  if (info.size <= maxBytes) return await readFile(file, "utf8")
  const handle = await open(file, "r")
  try {
    const buffer = Buffer.alloc(maxBytes)
    await handle.read(buffer, 0, maxBytes, info.size - maxBytes)
    const text = buffer.toString("utf8")
    const firstNewline = text.indexOf("\n")
    return firstNewline >= 0 ? text.slice(firstNewline + 1) : ""
  } finally {
    await handle.close()
  }
}

export class Store {
  readonly paths: ServerPaths
  config: TeamConfig = normalizeConfig(null)
  runs: TeamRun[] = []
  health: Record<string, ProviderHealth> = {}
  revision = 1
  /**
   * 进程身份纪元（pid + 进程启动时间）。revision 在每个新进程里又从 1 起，
   * 只有和 epoch 一起比较才能区分“同一进程未变”与“重启后撞号”。
   */
  readonly epoch = `${process.pid}:${processStartTime()}`
  private tasks = new Map<string, TeamTask>()
  /** IDs evicted from the hot cache; reloaded from disk on demand. */
  private evictedIds = new Set<string>()
  private loaded = false
  private loadedLogs = new Set<string>()
  private persistTimers = new Map<string, NodeJS.Timeout>()
  private persistQueues = new Map<string, Promise<void>>()
  private taskLog: TaskLogManager
  private writerLock: StoreWriterLock
  private listCache: TeamTask[] | null = null
  private configWriteQueue: Promise<void> = Promise.resolve()
  /** 审批审计串行写链：保证先审核后落盘严格有序，且不吞掉单笔错误。 */
  private approvalAuditQueue: Promise<void> = Promise.resolve()
  /** 本地合并与撤销审计串行写链：先落盘后执行 Git 写入，写失败拒绝放行。 */
  private mergeAuditQueue: Promise<void> = Promise.resolve()
  private configStamp = 0
  private runsStamp = 0
  private taskStamps = new Map<string, number>()
  private taskReloadCount = 0
  private refreshInFlight: Promise<void> | null = null
  private lastRefreshAt = 0
  /** Cheap external-change detector for the single-writer fast path. */
  private tasksDirStamp = 0
  private taskScanCount = 0
  /** 每个任务最后一次变更时的 revision，用于增量快照。 */
  private taskRevisions = new Map<string, number>()
  /** revision 变更订阅者（standalone 广播事件驱动刷新）。 */
  private revisionListeners = new Set<(revision: number) => void>()
  /** 待落盘任务集合（崩溃同步 flush 使用）。 */
  private dirtyTaskIds = new Set<string>()
  /** 正在异步写盘中的任务集合（崩溃同步 flush 使用，避免退出时重写已落盘旧任务）。 */
  private inflightPersistIds = new Set<string>()
  /** 写盘串行队列（watchdog 信号日志等）。 */
  private miscWriteQueues = new Map<string, Promise<void>>()
  private signalLogSizes = new Map<string, number>()
  private lastDeferSignalAt = new Map<string, number>()

  constructor(paths: ServerPaths = serverPaths()) {
    this.paths = paths
    this.writerLock = new StoreWriterLock(writerLockFileFor(paths))
    this.taskLog = new TaskLogManager(paths, {
      assertWritable: () => this.assertWritable(),
      isReadOnly: () => this.writerLock.readOnlyMode,
      readOnlyReason: () => this.writerLock.readOnlyReason,
    })
  }

  // Compatibility property accessors: older tests and diagnostics poke these
  // fields directly; they now delegate to the split writer-lock module.
  private get readOnlyMode(): boolean {
    return this.writerLock.readOnlyMode
  }

  private set readOnlyMode(value: boolean) {
    this.writerLock.readOnlyMode = value
  }

  private get readOnlyReason(): string | undefined {
    return this.writerLock.readOnlyReason
  }

  private set readOnlyReason(value: string | undefined) {
    this.writerLock.readOnlyReason = value
  }

  private get holdsWriterLock(): boolean {
    return this.writerLock.holdsWriterLock
  }

  private set holdsWriterLock(value: boolean) {
    this.writerLock.holdsWriterLock = value
  }

  /** 启动时判定写锁归属：他进程仍活着则只读降级；否则原子接管写入自身锁。 */
  private async acquireWriterLock(): Promise<void> {
    await this.writerLock.acquire()
  }

  isReadOnly(): boolean {
    return this.writerLock.readOnlyMode
  }

  /** 启动异常等场景下强制降级为只读模式（fail-closed，防止未初始化状态写入共享目录）。 */
  markReadOnly(reason: string): void {
    this.writerLock.markReadOnly(reason)
  }

  isLoaded(): boolean {
    return this.loaded
  }

  /** 订阅 revision 变更；返回取消订阅函数。 */
  onRevision(listener: (revision: number) => void): () => void {
    this.revisionListeners.add(listener)
    return () => this.revisionListeners.delete(listener)
  }

  /** 不含 +1 的通知入口（调用方已完成 revision 自增时使用）。 */
  private publishRevision(): void {
    if (this.revisionListeners.size === 0) return
    for (const listener of [...this.revisionListeners]) {
      try {
        listener(this.revision)
      } catch {
        // 订阅者异常不得影响存储写入。
      }
    }
  }

  private incrementRevision(): void {
    this.revision += 1
    this.publishRevision()
  }

  private touchTask(id: string): void {
    this.revision += 1
    this.taskRevisions.set(id, this.revision)
    this.publishRevision()
  }

  taskRevision(id: string): number {
    return this.taskRevisions.get(id) ?? 0
  }

  /** Diagnostic counter: number of full tasks-directory scans performed. */
  getTaskScanCount(): number {
    return this.taskScanCount
  }

  readOnlyReasonText(): string | undefined {
    return this.readOnlyReason
  }

  assertWritable(): void {
    if (this.readOnlyMode) {
      throw new Error(`当前实例处于只读降级状态，禁止写入${this.readOnlyReason ? `：${this.readOnlyReason}` : ""}`)
    }
  }

  /** 仅释放自己持有且磁盘上仍属于自己的锁。 */
  async releaseWriterLock(): Promise<void> {
    await this.writerLock.release()
  }

  async init(): Promise<void> {
    if (this.loaded) return
    await ensureServerDirs(this.paths)
    // Member migration is idempotent: a config that already covers every
    // provider is returned unchanged and never triggers a second backup.
    // Config/runs/health reads are lock-free, so all three start together;
    // configStampAtRead stays bound to the config read before loadTasks().
    const configPromise = readJsonFileWithStamp<unknown>(this.paths.config)
    const runsPromise = readJsonFile<unknown>(this.paths.runs)
    const healthPromise = readJsonFile<unknown>(this.paths.health)
    const { value: rawConfig, stamp: configStampAtRead } = await configPromise
    const configExists = rawConfig !== null
    const migration = migrateConfigMembers(rawConfig)
    if (migration.migrated) {
      const backup = await backupConfigFile(this.paths.config).catch(() => null)
      process.stderr.write(
        `cli-team-console: config migrated; generated ${migration.addedMemberIds.length} default team member(s)` +
          `${backup ? `; backup=${backup}` : ""}\n`,
      )
    }
    this.config = migration.config
    setWslRuntimeConfig(this.config.wsl)
    setFeatureRuntimeOverrides(this.config.featureOverrides)
    // 配置加载完成后判定写锁归属，必须在恢复中断任务之前完成。
    await this.acquireWriterLock()
    const [rawRuns, rawHealth] = await Promise.all([runsPromise, healthPromise])
    this.runs = Array.isArray(rawRuns) ? rawRuns.map(normalizeRun).filter((run): run is TeamRun => !!run) : []
    this.health = isRecord(rawHealth) ? (rawHealth as Record<string, ProviderHealth>) : {}
    // Migrate away health entries for providers that no longer exist in config
    // (removed built-ins such as gemini/iflow in 0.11.0).
    let healthPruned = false
    for (const key of Object.keys(this.health)) {
      if (!this.config.providers[key]) {
        delete this.health[key]
        healthPruned = true
      }
    }
    if (healthPruned && !this.readOnlyMode) {
      await atomicWriteJson(this.paths.health, this.health)
    }
    const [tasksDirStamp] = await Promise.all([
      mtimeOf(this.paths.tasks),
      this.loadTasks(),
      this.readOnlyMode ? Promise.resolve() : this.cleanupStaleAgySettings(),
    ])
    this.tasksDirStamp = tasksDirStamp
    // 只读实例绝不回收任务，避免误杀另一进程正在执行的任务。
    if (!this.readOnlyMode) {
      await this.recoverInterruptedTasks()
      if (migration.migrated || !configExists) await this.atomicPersistConfig()
      else this.configStamp = configStampAtRead
    } else {
      // Stamp the config we actually read. If another process replaced it
      // while init() was running, the next refresh must see a newer mtime.
      this.configStamp = configStampAtRead
    }
    this.runsStamp = await mtimeOf(this.paths.runs)
    if (!this.readOnlyMode) this.lastRefreshAt = Date.now()
    this.loaded = true
  }

  /** Sweep orphaned Antigravity session settings older than 24h on startup. */
  private async cleanupStaleAgySettings(): Promise<void> {
    let entries: string[] = []
    try {
      entries = await readdir(this.paths.tmp)
    } catch {
      return
    }
    const cutoff = Date.now() - 24 * 60 * 60 * 1000
    for (const name of entries) {
      if (!/^agy-settings-.*\.json$/.test(name)) continue
      const file = path.join(this.paths.tmp, name)
      try {
        const info = await stat(file)
        if (info.mtimeMs < cutoff) await unlink(file).catch(() => undefined)
      } catch {
        // Ignore single-file stat/unlink failures during startup sweep.
      }
    }
  }

  private touchResident(id: string): void {
    const task = this.tasks.get(id)
    if (!task) return
    this.tasks.delete(id)
    this.tasks.set(id, task)
  }

  private persistSnapshotSync(id: string, task: TeamTask): void {
    const snapshot: PersistedTask = { ...task, events: task.events.slice(-50) }
    const file = path.join(this.paths.tasks, `${id}.json`)
    const tmp = `${file}.${process.pid}.evict.tmp`
    try {
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
      renameSync(tmp, file)
      this.taskStamps.set(`${id}.json`, statSync(file).mtimeMs)
      const timer = this.persistTimers.get(id)
      if (timer) clearTimeout(timer)
      this.persistTimers.delete(id)
      this.dirtyTaskIds.delete(id)
    } catch (error) {
      try { unlinkSync(tmp) } catch { /* ignore */ }
      process.stderr.write(`cli-team-console: cannot preserve evicted task ${id}: ${formatError(error)}\n`)
    }
  }

  private pruneDeferSignalsForTask(id: string): void {
    const prefix = `${id}|`
    for (const key of this.lastDeferSignalAt.keys()) {
      if (key.startsWith(prefix)) this.lastDeferSignalAt.delete(key)
    }
  }

  /** Hard-bounded hot cache: evict least-recently-used inactive tasks first. */
  private evictResidentTasks(): void {
    if (this.tasks.size <= MAX_RESIDENT_TASKS) return
    const entries = [...this.tasks.entries()]
    const pinned = (task: TeamTask): number => (task.status === "running" || task.status === "waiting_approval" ? 1 : 0)
    // Keep Map order (LRU first) stable inside each bucket; pinned tasks evict last.
    entries.sort((a, b) => pinned(a[1]) - pinned(b[1]))
    let evicted = false
    for (const [id, task] of entries) {
      if (this.tasks.size <= MAX_RESIDENT_TASKS) break
      if (this.dirtyTaskIds.has(id)) this.persistSnapshotSync(id, task)
      this.tasks.delete(id)
      this.evictedIds.add(id)
      this.loadedLogs.delete(id)
      if (!this.inflightPersistIds.has(id)) this.persistQueues.delete(id)
      this.pruneDeferSignalsForTask(id)
      evicted = true
    }
    if (evicted) this.listCache = null
  }

  private hydrateTask(id: string): TeamTask | undefined {
    const file = path.join(this.paths.tasks, `${id}.json`)
    try {
      const text = readFileSync(file, "utf8")
      const task = normalizeTask(JSON.parse(text))
      if (!task) return undefined
      task.events = task.events.map(boundEvent).slice(-MAX_EVENTS)
      this.evictedIds.delete(id)
      this.tasks.set(id, task)
      this.touchResident(id)
      this.listCache = null
      this.evictResidentTasks()
      return this.tasks.get(id) ?? task
    } catch {
      this.evictedIds.delete(id)
      return undefined
    }
  }

  /** Resident hot-cache size (bounded by MAX_RESIDENT_TASKS). */
  getResidentTaskCount(): number {
    return this.tasks.size
  }

  /** Diagnostic counter: number of task files re-read during external refreshes. */
  getTaskReloadCount(): number {
    return this.taskReloadCount
  }

  private async loadTasks(): Promise<void> {
    let entries: string[] = []
    try {
      entries = await readdir(this.paths.tasks)
    } catch {
      return
    }
    this.listCache = null
    const jsonEntries = entries.filter((entry) => entry.endsWith(".json"))
    // V19: always fill taskStamps on startup (including with storeIdleSkipScan)
    // so the first post-restart write only reloads the changed task, never all.
    const BATCH_SIZE = 128
    const loadedIds: string[] = []
    for (let index = 0; index < jsonEntries.length; index += BATCH_SIZE) {
      const batch = jsonEntries.slice(index, index + BATCH_SIZE)
      const loaded = await Promise.all(
        batch.map(async (entry) => {
          const file = path.join(this.paths.tasks, entry)
          const [raw, stamp] = await Promise.all([readJsonFile<unknown>(file), mtimeOf(file)])
          return { entry, raw, stamp }
        }),
      )
      for (const { entry, raw, stamp } of loaded) {
        this.taskStamps.set(entry, stamp)
        const task = normalizeTask(raw)
        if (!task) continue
        task.events = task.events.map(boundEvent).slice(-MAX_EVENTS)
        this.tasks.set(task.id, task)
        this.touchResident(task.id)
        this.taskRevisions.set(task.id, this.revision)
        loadedIds.push(task.id)
        this.evictResidentTasks()
      }
    }
    // 新进程的 revision 又从 1 起；加载完磁盘任务后统一 bump 一次，并把全部
    // 任务的 revision 对齐到新值，保证首次增量请求能拿到全部任务而不是被过滤。
    this.revision += 1
    for (const id of loadedIds) this.taskRevisions.set(id, this.revision)
    for (const id of this.tasks.keys()) this.taskRevisions.set(id, this.revision)
    for (const id of this.evictedIds) this.taskRevisions.set(id, this.revision)
    this.listCache = null
  }

  /** Lazy-load full `.jsonl` tail events for a task when detailed history is needed. */
  async ensureTaskLogLoaded(taskId: string): Promise<TeamTask | undefined> {
    const task = this.getTask(taskId)
    if (!task) return undefined
    if (this.loadedLogs.has(taskId)) return task
    this.loadedLogs.add(taskId)
    const logged = await this.taskLog.readTail(task.id, TASK_LOG_TAIL_BYTES, 300)
    if (logged.length) {
      const bySeq = new Map<number, TaskEvent>()
      for (const event of task.events) bySeq.set(event.seq, event)
      for (const event of logged) bySeq.set(event.seq, event)
      task.events = [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-MAX_EVENTS)
    }
    return task
  }

  private async recoverInterruptedTasks(): Promise<void> {
    let changed = false
    const recoveredIds: string[] = []
    const allIds = new Set<string>([...this.tasks.keys(), ...this.evictedIds])
    for (const id of allIds) {
      const task = this.getTask(id)
      if (!task) continue
      if (task.status !== "running" && task.status !== "queued" && task.status !== "waiting_approval") continue
      // 他进程仍存活的任务绝不回收：只能由持有它的实例收尾。
      if (
        typeof task.ownerPid === "number" &&
        typeof task.ownerStartTime === "string" &&
        !isThisProcess(task.ownerPid, task.ownerStartTime) &&
        isPidAlive(task.ownerPid)
      ) {
        continue
      }
      const at = nowIso()
      task.status = "interrupted"
      task.finishedAt = at
      task.error = "MCP Server 重启，任务已中断（不会自动恢复）"
      task.progress = { phase: "done", label: "已中断" }
      const seq = (task.events.at(-1)?.seq ?? 0) + 1
      const event = boundEvent({
        seq,
        at,
        type: "error",
        role: "system",
        text: task.error,
        data: { recoveredOnStartup: true },
      })
      task.events.push(event)
      task.events = task.events.slice(-MAX_EVENTS)
      await this.appendLog(task.id, event)
      await this.persistNow(task.id)
      recoveredIds.push(task.id)
      changed = true
    }
    for (const id of recoveredIds) this.touchResident(id)
    if (changed) {
      this.recomputeAllRuns()
      await this.atomicPersistRuns()
      this.revision += 1
      for (const id of recoveredIds) this.taskRevisions.set(id, this.revision)
      this.publishRevision()
    }
  }

  /** Accepts `refreshFromDisk(true)` or `refreshFromDisk({ force: true })`. */
  async refreshFromDisk(options?: boolean | { force?: boolean }): Promise<void> {
    if (!this.loaded) return
    if (this.refreshInFlight) return this.refreshInFlight
    const force = typeof options === "boolean" ? options : options?.force === true
    // Snapshot polling is frequent: coalesce repeated scans inside the debounce
    // window unless a caller explicitly asks for a forced refresh.
    if (!force && Date.now() - this.lastRefreshAt < REFRESH_DEBOUNCE_MS) return
    this.refreshInFlight = this.doRefreshFromDisk().finally(() => {
      this.lastRefreshAt = Date.now()
      this.refreshInFlight = null
    })
    return this.refreshInFlight
  }

  private async doRefreshFromDisk(): Promise<void> {
    let changed = false
    const changedTaskIds = new Set<string>()

    // Config and runs are file-stamped, not directory-stamped: an in-place
    // rewrite changes their mtime without touching the data/tasks directory
    // mtime. Refresh them before any early return so the idle fast path can
    // never mask an external config/runs edit.
    const [configStamp, runsStamp, tasksStamp] = await Promise.all([
      mtimeOf(this.paths.config),
      mtimeOf(this.paths.runs),
      mtimeOf(this.paths.tasks),
    ])
    if (configStamp > this.configStamp) {
      const { value: rawConfig, stamp: readStamp } = await readJsonFileWithStamp<unknown>(this.paths.config)
      if (readStamp > this.configStamp) {
        this.config = normalizeConfig(rawConfig)
        setWslRuntimeConfig(this.config.wsl)
        setFeatureRuntimeOverrides(this.config.featureOverrides)
        this.configStamp = readStamp
        changed = true
      }
    }

    if (runsStamp > this.runsStamp) {
      const rawRuns = await readJsonFile<unknown>(this.paths.runs)
      if (Array.isArray(rawRuns)) {
        const merged = new Map(this.runs.map((run) => [run.id, run]))
        for (const run of rawRuns.map(normalizeRun).filter((item): item is TeamRun => !!item)) merged.set(run.id, run)
        this.runs = [...merged.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        this.runsStamp = runsStamp
        changed = true
      }
    }

    // Single-writer idle fast path: skip the per-file scan only when the tasks
    // directory mtime is unchanged since the last refresh. Local task writes
    // rename into that directory (mtime bump) and config/runs were refreshed
    // above, so an own write is never the sole reason to skip. Read-only
    // instances never take this shortcut.
    if (featureEnabled("storeIdleSkipScan") && !this.readOnlyMode && this.holdsWriterLock) {
      const idle = tasksStamp === this.tasksDirStamp
      this.tasksDirStamp = tasksStamp
      if (idle) {
        if (changed) {
          this.listCache = null
          this.incrementRevision()
        }
        return
      }
    }
    this.taskScanCount += 1

    let entries: string[] = []
    try {
      entries = await readdir(this.paths.tasks)
    } catch {
      entries = []
    }
    const jsonEntries = entries.filter((entry) => entry.endsWith(".json"))
    const changedFiles: Array<{ entry: string; file: string; stamp: number }> = []
    const STAT_BATCH = 24
    for (let index = 0; index < jsonEntries.length; index += STAT_BATCH) {
      const batch = jsonEntries.slice(index, index + STAT_BATCH)
      const stamps = await Promise.all(
        batch.map(async (entry) => {
          const file = path.join(this.paths.tasks, entry)
          return { entry, file, stamp: await mtimeOf(file) }
        }),
      )
      for (const item of stamps) {
        if (item.stamp > (this.taskStamps.get(item.entry) ?? 0)) {
          changedFiles.push(item)
        }
      }
    }
    for (let index = 0; index < changedFiles.length; index += 12) {
      const batch = changedFiles.slice(index, index + 12)
      const loaded = await Promise.all(
        batch.map(async ({ entry, file, stamp }) => {
          this.taskStamps.set(entry, stamp)
          this.taskReloadCount += 1
          return normalizeTask(await readJsonFile<unknown>(file))
        }),
      )
      for (const external of loaded) {
        if (!external) continue
        const local = this.tasks.get(external.id)
        if (!local) {
          external.events = external.events.map(boundEvent).slice(-MAX_EVENTS)
          this.evictedIds.delete(external.id)
          this.tasks.set(external.id, external)
          this.touchResident(external.id)
          this.evictResidentTasks()
          changedTaskIds.add(external.id)
          changed = true
          continue
        }
        const localSeq = local.events.at(-1)?.seq ?? 0
        const externalSeq = external.events.at(-1)?.seq ?? 0
        if (externalSeq < localSeq) continue
        if (externalSeq === localSeq && !isTerminalStatus(local.status)) continue
        const chosen = externalSeq >= localSeq ? external : local
        const bySeq = new Map<number, TaskEvent>()
        for (const event of local.events) bySeq.set(event.seq, event)
        for (const event of external.events) bySeq.set(event.seq, event)
        this.tasks.set(external.id, {
          ...chosen,
          approval: external.approval ?? local.approval,
          events: [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-MAX_EVENTS),
        })
        this.touchResident(external.id)
        this.evictResidentTasks()
        changedTaskIds.add(external.id)
        changed = true
      }
    }

    if (changed) {
      this.listCache = null
      this.incrementRevision()
      for (const id of changedTaskIds) this.taskRevisions.set(id, this.revision)
    }
  }

  getConfig(): TeamConfig {
    return this.config
  }

  bumpRevision(): void {
    this.incrementRevision()
  }

  async setConfig(next: TeamConfig): Promise<TeamConfig> {
    this.assertWritable()
    this.config = normalizeConfig(next)
    setWslRuntimeConfig(this.config.wsl)
    setFeatureRuntimeOverrides(this.config.featureOverrides)
    this.incrementRevision()
    await this.atomicPersistConfig()
    return this.config
  }

  async patchConfig(patch: unknown): Promise<TeamConfig> {
    this.assertWritable()
    const next = applyConfigPatch(this.config, patch)
    return await this.setConfig(next)
  }

  private async atomicPersistConfig(): Promise<void> {
    this.assertWritable()
    const write = this.configWriteQueue
      .catch(() => undefined)
      .then(() => atomicWriteJson(this.paths.config, this.config))
    this.configWriteQueue = write.catch((error) => {
      process.stderr.write(`cli-team-console: cannot persist config: ${formatError(error)}\n`)
    })
    await write
    this.configStamp = await mtimeOf(this.paths.config)
  }

  listTasks(): TeamTask[] {
    if (this.listCache) return this.listCache
    const byId = new Map<string, TeamTask>()
    for (const task of this.tasks.values()) byId.set(task.id, task)
    if (this.evictedIds.size) {
      for (const id of [...this.evictedIds]) {
        if (byId.has(id)) continue
        const file = path.join(this.paths.tasks, `${id}.json`)
        try {
          const task = normalizeTask(JSON.parse(readFileSync(file, "utf8")))
          if (!task) {
            this.evictedIds.delete(id)
            continue
          }
          task.events = task.events.map(boundEvent).slice(-MAX_EVENTS)
          byId.set(id, task)
        } catch {
          this.evictedIds.delete(id)
        }
      }
    }
    const result = [...byId.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    // 即使任务数超过 MAX_RESIDENT_TASKS 仍保留 listCache（在变更/驱逐/外部刷新时置空），
    // 避免每次 listTasks() 都同步全量 readFileSync+JSON.parse 淘汰任务（F06）。
    this.listCache = result
    return result
  }

  getTask(id: string): TeamTask | undefined {
    const existing = this.tasks.get(id)
    if (existing) {
      this.touchResident(id)
      return existing
    }
    if (!this.evictedIds.has(id)) return undefined
    return this.hydrateTask(id)
  }

  addTask(task: TeamTask): void {
    this.assertWritable()
    this.loadedLogs.add(task.id)
    this.evictedIds.delete(task.id)
    this.tasks.set(task.id, task)
    this.touchResident(task.id)
    this.listCache = null
    this.touchTask(task.id)
    this.schedulePersist(task.id)
    if (task.events.length) {
      for (const event of task.events) void this.appendLog(task.id, event)
    }
    this.evictResidentTasks()
  }

  async updateTask(id: string, mutator: (task: TeamTask) => void, immediate = false): Promise<TeamTask | undefined> {
    this.assertWritable()
    const task = this.tasks.get(id) ?? (this.evictedIds.has(id) ? this.hydrateTask(id) : undefined)
    if (!task) return undefined
    mutator(task)
    this.touchResident(id)
    this.listCache = null
    this.touchTask(id)
    this.schedulePersist(id, immediate)
    if (immediate) await this.flushTask(id)
    return task
  }

  /**
   * S2-3 中间态 usage：立即更新内存中的 task.usage，200ms debounce 落盘，
   * 不递增 store revision（终态由 updateTask 定态并 bump revision）。
   */
  updateTaskUsageDebounced(id: string, usage: TaskUsageSummary): void {
    this.assertWritable()
    const task = this.tasks.get(id) ?? (this.evictedIds.has(id) ? this.hydrateTask(id) : undefined)
    if (!task) return
    task.usage = usage
    this.touchResident(id)
    this.listCache = null
    this.dirtyTaskIds.add(id)
    const existing = this.persistTimers.get(id)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.persistTimers.delete(id)
      void this.persistNow(id)
    }, 200)
    timer.unref()
    this.persistTimers.set(id, timer)
  }

  appendEvent(
    taskId: string,
    event: Omit<TaskEvent, "seq" | "at"> & { at?: string },
  ): TaskEvent | undefined {
    this.assertWritable()
    const task = this.tasks.get(taskId) ?? (this.evictedIds.has(taskId) ? this.hydrateTask(taskId) : undefined)
    if (!task) return undefined
    const seq = (task.events.at(-1)?.seq ?? 0) + 1
    const full = boundEvent({
      seq,
      at: event.at ?? nowIso(),
      type: event.type,
      role: event.role,
      text: event.text,
      data: event.data,
      cliError: event.cliError,
    })
    task.events.push(full)
    if (task.events.length > MAX_EVENTS) {
      task.events.splice(0, task.events.length - MAX_EVENTS)
    }
    this.touchTask(taskId)
    this.schedulePersist(taskId)
    void this.appendLog(taskId, full)
    if (event.type === "result" && event.text) {
      task.result = truncateBytes(event.text, MAX_STORED_RESULT_BYTES)
      if (Buffer.byteLength(event.text, "utf8") > MAX_STORED_RESULT_BYTES) task.resultTruncated = true
    }
    if (event.type === "error" && event.text && !task.error) {
      task.error = truncateBytes(event.text, 8000)
    }
    return full
  }

  private schedulePersist(id: string, immediate = false): void {
    this.assertWritable()
    this.dirtyTaskIds.add(id)
    if (immediate) {
      const existing = this.persistTimers.get(id)
      if (existing) clearTimeout(existing)
      this.persistTimers.delete(id)
      void this.persistNow(id)
      return
    }
    if (this.persistTimers.has(id)) return
    const timer = setTimeout(() => {
      this.persistTimers.delete(id)
      void this.persistNow(id)
    }, 200)
    timer.unref()
    this.persistTimers.set(id, timer)
  }

  private async persistNow(id: string): Promise<void> {
    if (this.readOnlyMode) {
      process.stderr.write(`cli-team-console: refused to persist task ${id} in read-only mode: ${this.readOnlyReason || "read-only"}\n`)
      return
    }
    const task = this.tasks.get(id)
    if (!task) return
    const snapshot: PersistedTask = { ...task, events: task.events.slice(-50) }
    const file = path.join(this.paths.tasks, `${id}.json`)
    const previous = this.persistQueues.get(id) ?? Promise.resolve()
    this.inflightPersistIds.add(id)
    const next = previous
      .catch(() => undefined)
      .then(() => atomicWriteJson(file, snapshot))
      .catch((error) => {
        process.stderr.write(`cli-team-console: cannot persist task ${id}: ${formatError(error)}\n`)
      })
    this.persistQueues.set(id, next)
    try {
      await next
      this.taskStamps.set(`${id}.json`, await mtimeOf(file))
      if (!this.persistTimers.has(id)) this.dirtyTaskIds.delete(id)
    } finally {
      if (this.persistQueues.get(id) === next) {
        this.persistQueues.delete(id)
        this.inflightPersistIds.delete(id)
      }
      if (isTerminalStatus(task.status)) this.pruneDeferSignalsForTask(id)
    }
  }

  private appendLog(id: string, event: TaskEvent): Promise<void> {
    return this.taskLog.appendEvent(id, event)
  }

  async flushTask(id: string): Promise<void> {
    await this.persistQueues.get(id)?.catch(() => undefined)
    await this.taskLog.flushTask(id)
  }

  async flushAll(): Promise<void> {
    for (const id of [...this.persistTimers.keys()]) {
      const timer = this.persistTimers.get(id)
      if (timer) clearTimeout(timer)
      this.persistTimers.delete(id)
      await this.persistNow(id)
    }
    await this.taskLog.flushAll()
    await Promise.all([...this.persistQueues.values()].map((promise) => promise.catch(() => undefined)))
  }

  /**
   * Crash flush（feature: storeCrashFlush）：在进程退出/致命错误时同步写出
   * 尚未落盘的任务 JSON 与日志缓冲。失败只写 stderr，不抛出。
   */
  flushAllSync(): void {
    if (this.readOnlyMode) return
    try {
      this.taskLog.flushAllSync()
      const flushed = new Set<string>()
      for (const id of [...this.dirtyTaskIds]) {
        const timer = this.persistTimers.get(id)
        if (timer) clearTimeout(timer)
        this.persistTimers.delete(id)
        const task = this.tasks.get(id)
        if (!task) continue
        const snapshot: PersistedTask = { ...task, events: task.events.slice(-50) }
        const file = path.join(this.paths.tasks, `${id}.json`)
        const tmp = `${file}.${process.pid}.crash.tmp`
        try {
          mkdirSync(path.dirname(file), { recursive: true })
          writeFileSync(tmp, `${JSON.stringify(snapshot, null, 2)}
`, { encoding: 'utf8', mode: 0o600 })
          renameSync(tmp, file)
          this.dirtyTaskIds.delete(id)
          flushed.add(id)
        } catch (error) {
          try { unlinkSync(tmp) } catch {}
          process.stderr.write(`cli-team-console: crash flush task ${id} failed: ${formatError(error)}
`)
        }
      }
      // 仅对真正仍在途的异步写补写一次，绝不重写已落盘稳态旧任务（F06）。
      for (const id of [...this.inflightPersistIds]) {
        if (flushed.has(id)) continue
        if (!this.dirtyTaskIds.has(id) && !this.persistTimers.has(id) && !this.persistQueues.has(id)) continue
        const task = this.tasks.get(id)
        if (!task) continue
        const file = path.join(this.paths.tasks, `${id}.json`)
        const tmp = `${file}.${process.pid}.crash2.tmp`
        try {
          mkdirSync(path.dirname(file), { recursive: true })
          writeFileSync(tmp, `${JSON.stringify({ ...task, events: task.events.slice(-50) }, null, 2)}
`, { encoding: 'utf8', mode: 0o600 })
          renameSync(tmp, file)
        } catch (error) {
          try { unlinkSync(tmp) } catch {}
          process.stderr.write(`cli-team-console: crash flush inflight task ${id} failed: ${formatError(error)}
`)
        }
      }
    } catch (error) {
      process.stderr.write(`cli-team-console: crash flush failed: ${formatError(error)}
`)
    }
  }

  /** 追加看门狗信号快照日志（<data>/logs/watchdog-signals.jsonl），串行写，失败不抛出。 */
  async appendWatchdogSignal(record: Record<string, unknown>): Promise<void> {
    this.assertWritable()
    // V28: defer signals are sampled to >= 5s per task/kind/source.
    if (record.decision === "defer") {
      const taskPart = typeof record.taskId === "string" ? record.taskId : ""
      const kindPart = typeof record.kind === "string" ? record.kind : ""
      const sourcePart = typeof record.source === "string" ? record.source : ""
      const key = `${taskPart}|${kindPart}|${sourcePart}`
      const now = Date.now()
      const last = this.lastDeferSignalAt.get(key) ?? Number.NEGATIVE_INFINITY
      if (now - last < DEFER_SIGNAL_MIN_INTERVAL_MS) return
      if (this.lastDeferSignalAt.size >= MAX_RESIDENT_TASKS) {
        const cutoff = now - DEFER_SIGNAL_MIN_INTERVAL_MS * 2
        for (const [entryKey, ts] of this.lastDeferSignalAt) {
          if (ts < cutoff) this.lastDeferSignalAt.delete(entryKey)
        }
      }
      this.lastDeferSignalAt.set(key, now)
    }
    const file = path.join(this.paths.logs, "watchdog-signals.jsonl")
    const line = `${JSON.stringify(record)}\n`
    await appendJsonlRotating(file, line, {
      maxBytes: WATCHDOG_SIGNAL_LOG_MAX_BYTES,
      queues: this.miscWriteQueues,
      sizes: this.signalLogSizes,
      onError: (error) => {
        process.stderr.write(`cli-team-console: cannot append watchdog signal: ${formatError(error)}\n`)
      },
    })
  }

  addRun(run: TeamRun): void {
    this.assertWritable()
    this.runs.push(run)
    this.incrementRevision()
    void this.atomicPersistRuns()
  }

  getRun(id: string): TeamRun | undefined {
    return this.runs.find((run) => run.id === id)
  }

  tasksForRun(runId: string): TeamTask[] {
    return this.listTasks().filter((task) => task.runId === runId)
  }

  updateRun(id: string, mutator: (run: TeamRun) => void): void {
    this.assertWritable()
    const run = this.getRun(id)
    if (!run) return
    mutator(run)
    this.incrementRevision()
    void this.atomicPersistRuns()
  }

  recomputeRunStatus(runId: string): void {
    const tasks = this.tasksForRun(runId)
    if (!tasks.length) return
    let status: TeamRun["status"] = "completed"
    if (tasks.some((task) => task.status === "running" || task.status === "queued" || task.status === "waiting_approval")) {
      status = "running"
    } else if (tasks.some((task) => task.status === "failed" || task.status === "interrupted" || task.status === "blocked_by_upstream")) {
      status = "failed"
    } else if (tasks.every((task) => task.status === "cancelled")) {
      status = "cancelled"
    }
    this.updateRun(runId, (run) => {
      run.status = status
    })
  }

  private recomputeAllRuns(): void {
    for (const run of this.runs) {
      const tasks = this.tasksForRun(run.id)
      if (!tasks.length) continue
      if (tasks.some((task) => task.status === "running" || task.status === "queued")) run.status = "running"
      else if (tasks.some((task) => task.status === "failed" || task.status === "interrupted" || task.status === "blocked_by_upstream")) run.status = "failed"
      else if (tasks.every((task) => task.status === "cancelled")) run.status = "cancelled"
      else run.status = "completed"
    }
  }

  private async atomicPersistRuns(): Promise<void> {
    try {
      await atomicWriteJson(this.paths.runs, this.runs)
      this.runsStamp = await mtimeOf(this.paths.runs)
    } catch (error) {
      process.stderr.write(`cli-team-console: cannot persist runs: ${formatError(error)}\n`)
    }
  }

  setHealth(health: Record<string, ProviderHealth>): void {
    this.health = health
    this.incrementRevision()
    void atomicWriteJson(this.paths.health, health).catch((error) => {
      process.stderr.write(`cli-team-console: cannot persist health: ${formatError(error)}\n`)
    })
  }

  updateHealth(providerId: string, health: ProviderHealth): ProviderHealth {
    this.health[providerId] = health
    this.incrementRevision()
    void atomicWriteJson(this.paths.health, this.health).catch((error) => {
      process.stderr.write(`cli-team-console: cannot persist health: ${formatError(error)}\n`)
    })
    return health
  }

  private approvalAuditFile(): string {
    return this.paths.approvalAudit || path.join(this.paths.data, "audit", "approvals.jsonl")
  }

  /**
   * 审批审计落盘：不使用延迟缓冲，也不 fire-and-forget。
   * 每笔写入串行排队并 await 完成；写失败必须抛给调用方，
   * 调用方据此保证“审计落盘失败绝不放行”。
   */
  async appendApprovalAudit(record: Record<string, unknown>): Promise<void> {
    const auditFile = this.approvalAuditFile()
    const line = `${JSON.stringify(record)}\n`
    const previous = this.approvalAuditQueue
    const write = previous.then(() => appendAuditJsonlRotating(auditFile, line, AUDIT_LOG_MAX_BYTES))
    // 链本身吞掉单笔失败，避免污染后续写入；调用方 await 的 `write` 仍会拒绝。
    this.approvalAuditQueue = write.catch(() => undefined)
    await write
  }

  /** 只读读取审批审计；文件不存在返回空数组，仅读尾部 256KB 并返回最后 limit 条有效记录。 */
  async listApprovalAudits(limit = 200): Promise<Array<Record<string, unknown>>> {
    if (limit <= 0) return []
    let text: string
    try {
      text = await readAuditJsonlTail(this.approvalAuditFile(), AUDIT_LOG_TAIL_BYTES)
    } catch {
      return []
    }
    const records: Array<Record<string, unknown>> = []
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const parsed: unknown = JSON.parse(line)
        if (isRecord(parsed)) records.push(parsed)
      } catch {
        // 忽略崩溃后可能残留的截断行或无效 JSON 行。
      }
    }
    return records.slice(-limit)
  }

  private mergeAuditFile(): string {
    return this.paths.mergeAudit || path.join(this.paths.data, "audit", "merges.jsonl")
  }

  /**
   * 合并/撤销/worktree 清理前写审计（write-ahead）：串行排队并 await 完成，写失败抛错阻断操作。
   */
  async appendMergeAudit(record: Record<string, unknown>): Promise<void> {
    const auditFile = this.mergeAuditFile()
    const line = `${JSON.stringify(record)}\n`
    const previous = this.mergeAuditQueue
    const write = previous.then(() => appendAuditJsonlRotating(auditFile, line, AUDIT_LOG_MAX_BYTES))
    this.mergeAuditQueue = write.catch(() => undefined)
    await write
  }

  async listMergeAudits(limit = 200): Promise<Array<Record<string, unknown>>> {
    if (limit <= 0) return []
    let text: string
    try {
      text = await readAuditJsonlTail(this.mergeAuditFile(), AUDIT_LOG_TAIL_BYTES)
    } catch {
      return []
    }
    const records: Array<Record<string, unknown>> = []
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const parsed: unknown = JSON.parse(line)
        if (isRecord(parsed)) records.push(parsed)
      } catch {
        // 忽略截断行。
      }
    }
    return records.slice(-limit)
  }
}

export type { PersistedTask }
export {
  boundEvent,
  MAX_EVENTS,
  TASK_LOG_TAIL_BYTES,
  WATCHDOG_SIGNAL_LOG_MAX_BYTES,
  DEFER_SIGNAL_MIN_INTERVAL_MS,
  MAX_RESIDENT_TASKS as RESIDENT_TASK_LIMIT,
}
