/**
 * Layer 1 contracts — provider (CLI vendor) configuration & health.
 *
 * Imports only from `./ui.js` (AvatarConfig) so the layer graph stays a DAG.
 */
import type { AvatarConfig } from "./ui.js"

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

export type ProviderEnv =
  | { host: "windows" }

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
  /** F6: 用户显式登记的外部/中转模型 ID 列表（经字符集校验，无条件合并与放行）。 */
  customModels?: string[]
  /** 显式运行环境声明（Windows 本机）。 */
  env?: ProviderEnv
  custom?: CustomProviderConfig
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

export interface ParamDegradation {
  field: "reasoningEffort" | "contextWindow"
  from: string
  to: string
  reason: string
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
  /** Where this health result came from: host probe, live cached probe, cache, or stale fallback. */
  source?: "host" | "live" | "cache" | "stale-cache"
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
  retestPending?: boolean
  healthNote?: string
  reaperEpoch?: string
}

export interface ProviderModelOption {
  id: string
  /** Real model argument passed to CLI `--model` when it differs from display `id` (e.g. CodeBuddy `custom-local:`). */
  cliArgId?: string
  /** Accepted alias IDs for whitelist lookup (e.g. unprefixed user id in CodeBuddy models.json). */
  aliases?: string[]
  name?: string
  source: string
  origin?: "vendor" | "user" | "configured" | "custom"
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
