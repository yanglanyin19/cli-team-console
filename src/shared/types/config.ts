/**
 * Layer 1 contracts — team configuration & the top-level snapshot envelope.
 *
 * Top of the type DAG: imports from `./ui.js`, `./provider.js` and `./session.js`
 * but is imported by none of them (avoiding cycles).
 */
import type {
  AccentPreset,
  AppearanceMaterial,
  AppearancePalette,
  AvatarConfig,
  ChatSendKey,
  DialogLayout,
  FeatureFlags,
  ServerIdentity,
  SkillCatalogEntry,
  SnapshotPerf,
  TeamView,
  ThemePreset,
  WatchdogConfig,
} from "./ui.js"
export type { AccentPreset, AppearanceMaterial, AppearancePalette, ThemePreset } from "./ui.js"
import type { ProviderConfig, ProviderHealth, ProviderInstallJob } from "./provider.js"
import type {
  CrossSessionSlots,
  FlowDiagnostics,
  TeamMember,
  TeamRun,
  TeamTask,
} from "./session.js"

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
    material: AppearanceMaterial
    palette: AppearancePalette
    accentPreset: AccentPreset
    customAccentHex: string
    glassBlur: number
    prismIntensity: number
  }
  providers: Record<string, ProviderConfig>
  /** Read-only member projections keyed by memberId; never a scheduler or permission layer. */
  members: Record<string, TeamMember>
  /** 借壳主控 CLI（Conductor Shell）providerId，用于统一编排与主持团队会议。 */
  conductorProviderId?: string
  /**
   * 用户持久化的运行开关覆盖（键为 FeatureSwitchName）。缺省时全部使用默认值；
   * 环境变量仍然优先于这里的覆盖，便于测试与临时回退。
   */
  featureOverrides?: Record<string, boolean>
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
  /** 0.29.0 快照外围分舱降级枚举码（最多 4 项：skills / assets / avatars）。 */
  degradedModules?: string[]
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
