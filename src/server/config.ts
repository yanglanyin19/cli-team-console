import path from "node:path"
import { chmod, readFile, writeFile } from "node:fs/promises"
import type {
  AntigravityPermissionProfile,
  AvatarConfig,
  BuiltinProviderId,
  ChatSendKey,
  CustomProviderConfig,
  ProviderCommands,
  ProviderConfig,
  ProviderPermissionPolicy,
  TeamConfig,
  ThemePreset,
  WatchdogConfig,
} from "../shared/types.js"
import { defaultAvatarConfig, normalizeAvatarConfig } from "../shared/avatars.js"
import { FEATURE_SWITCHES, USER_FACING_SWITCH_NAMES } from "../shared/features.js"
import { findMemberPrivilegeFields, normalizeTeamMember, normalizeTeamMembers } from "../shared/team-members.js"
import { CORE_PROVIDER_IDS, OFFLINE_PROVIDER_IDS, PROVIDER_CATALOG, commands, providerCatalogEntry } from "../shared/providers.js"
import { validateExtraAllowCommands } from "./antigravity-policy.js"
import {
  asBoolean,
  asNumber,
  asString,
  isRecord,
  resolveHome,
} from "./util.js"

/** 0.14.0 并发上限：全局由 8 提升到 32，单 provider 默认 2、上限 16。 */
export const MAX_GLOBAL_PARALLEL = 32
export const MAX_PER_PROVIDER_PARALLEL = 16
export const DEFAULT_PER_PROVIDER_PARALLEL = 2

export const BUILTIN_PROVIDER_IDS: BuiltinProviderId[] = PROVIDER_CATALOG.map((entry) => entry.id)

export function providerFromCatalog(id: string): ProviderConfig | null {
  const entry = PROVIDER_CATALOG.find((item) => item.id === id)
  if (!entry) return null
  return {
    id: entry.id,
    name: entry.name,
    executable: entry.executable,
    enabled: true,
    model: "",
    color: entry.color,
    avatar: defaultAvatarConfig(entry.id),
    installUrl: entry.installUrl,
    homepageUrl: entry.homepageUrl,
    updateUrl: entry.updateUrl,
    commands: { ...entry.commands },
    individualUse: entry.individualUse,
    individualUseNotice: entry.individualUseNotice,
    updateCheckNote: entry.updateCheckNote,
    orphanSweep: entry.orphanSweep,
    orphanImages: entry.orphanImages,
  }
}

/**
 * Command arrays are argv arrays, never shell strings.
 * A leading npm/npx/pnpm/yarn/bun/brew/git/curl/powershell/winget/python/pip token
 * is treated as its own executable; anything else is appended to the provider
 * executable (for example ["update"]).
 */
export function defaultProviders(): Record<string, ProviderConfig> {
  const providers: Record<string, ProviderConfig> = {}
  for (const id of CORE_PROVIDER_IDS) {
    const provider = providerFromCatalog(id)
    if (provider) providers[id] = provider
  }
  return providers
}

const LEGACY_STRIPPED_KEYS = new Set(["wsl", "wslCliBridge"])

function stripLegacyKeys<T extends Record<string, unknown>>(raw: T): T {
  const out: Record<string, unknown> = { ...raw }
  for (const key of Object.keys(out)) {
    if (LEGACY_STRIPPED_KEYS.has(key)) delete out[key]
  }
  return out as T
}

function normalizeChatSendKey(raw: unknown): ChatSendKey {
  return raw === "mod-enter" ? "mod-enter" : "enter"
}

function normalizeModelContextOverrides(raw: unknown, fallback?: Record<string, number>): Record<string, number> | undefined {
  const source = raw === undefined ? fallback : raw
  if (!isRecord(source)) return undefined
  const result: Record<string, number> = {}
  let count = 0
  for (const [modelId, value] of Object.entries(source)) {
    if (count >= 64) break
    const id = modelId.trim().slice(0, 200)
    const tokens = typeof value === "number" ? value : Number(value)
    if (!id || !Number.isFinite(tokens)) continue
    const rounded = Math.round(tokens)
    if (rounded < 1024 || rounded > 4_000_000) continue
    result[id] = rounded
    count += 1
  }
  return count > 0 ? result : undefined
}

export const DEFAULT_WATCHDOG_IDLE_MS = 120_000
export const DEFAULT_WATCHDOG_ACP_IDLE_MS = 300_000

function optionalPositiveMs(value: unknown, fallback: number, min = 50, max = 24 * 60 * 60_000): number {
  const num = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(num) || num <= 0) return fallback
  return Math.min(max, Math.max(min, Math.round(num)))
}

export function normalizeWatchdogConfig(raw: unknown): WatchdogConfig {
  if (!isRecord(raw)) {
    return {
      mode: "notify",
      idleTimeoutMs: DEFAULT_WATCHDOG_IDLE_MS,
      autoKillAfterMs: 0,
      acpIdleTimeoutMs: DEFAULT_WATCHDOG_ACP_IDLE_MS,
      multiSignalMode: "shadow",
    }
  }
  const idleTimeoutMs = optionalPositiveMs(raw.idleTimeoutMs, DEFAULT_WATCHDOG_IDLE_MS)
  const rawAuto = raw.autoKillAfterMs === undefined || Number(raw.autoKillAfterMs) <= 0
    ? 0
    : optionalPositiveMs(raw.autoKillAfterMs, 0)
  // 自动硬上限必须严格大于提示阈值，否则首次到达阈值即直接强杀、绕过通知。
  const autoKillAfterMs = rawAuto > 0 && rawAuto <= idleTimeoutMs ? 0 : rawAuto
  const multiSignalMode = raw.multiSignalMode === "off" || raw.multiSignalMode === "enforce" ? raw.multiSignalMode : "shadow"
  return {
    mode: raw.mode === "auto" ? "auto" : "notify",
    idleTimeoutMs,
    autoKillAfterMs,
    acpIdleTimeoutMs: optionalPositiveMs(raw.acpIdleTimeoutMs, DEFAULT_WATCHDOG_ACP_IDLE_MS),
    multiSignalMode,
  }
}

export function defaultConfig(): TeamConfig {
  const providers = defaultProviders()
  return {
    version: 1,
    selectionMode: "auto",
    maxParallel: 3,
    maxParallelPerProvider: DEFAULT_PER_PROVIDER_PARALLEL,
    defaultView: "flow",
    dialogLayout: "right",
    chatSendKey: "enter",
    watchdog: normalizeWatchdogConfig(null),
    trustedSkillDirectories: [],
    avatar: defaultAvatarConfig(),
    appearance: {
      catAssets: {},
      theme: "system",
      accentColor: "",
      backgroundColor: "",
      surfaceColor: "",
    },
    providers,
    members: normalizeTeamMembers(null, providers).members,
    featureOverrides: {},
  }
}
function normalizeStringArray(value: unknown, maxItems = 24, maxLength = 400): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, maxItems)
    .map((item) => item.slice(0, maxLength))
}

function normalizeCustomProvider(raw: Record<string, unknown>, fallback?: CustomProviderConfig): CustomProviderConfig | undefined {
  const executable = asString(raw.executable, fallback?.executable ?? "").trim()
  if (!executable) return undefined
  const strField = (key: keyof CustomProviderConfig, def: string, max: number) =>
    (asString((raw as Record<string, unknown>)[key], (fallback as Record<string, unknown> | undefined)?.[key] as string | undefined ?? def) as string).slice(0, max)
  return {
    id: strField("id", "", 1e9),
    name: strField("name", executable, 120),
    executable: executable.slice(0, 512),
    args: normalizeStringArray(raw.args ?? fallback?.args, 40, 500),
    promptMode: (raw.promptMode ?? fallback?.promptMode) === "stdin" ? "stdin" : "arg",
    outputFormat: (raw.outputFormat ?? fallback?.outputFormat) === "ndjson" ? "ndjson" : "text",
    modelFlag: strField("modelFlag", "--model", 80),
    resumeFlag: strField("resumeFlag", "--resume", 80),
    keepStdinOpen: raw.keepStdinOpen === undefined ? fallback?.keepStdinOpen : raw.keepStdinOpen === true,
    orphanSweep: raw.orphanSweep === undefined ? fallback?.orphanSweep : raw.orphanSweep === true,
    orphanImages: normalizeStringArray(raw.orphanImages ?? fallback?.orphanImages, 8, 80).map((item) => item.toLowerCase()),
    color: strField("color", "#6b7280", 32),
    installUrl: strField("installUrl", "", 1024),
    homepageUrl: strField("homepageUrl", "", 1024),
    updateUrl: strField("updateUrl", "", 1024),
  }
}

const THEME_PRESETS: ThemePreset[] = ["system", "graphite", "paper", "mist"]
const LEGACY_PAPER_THEMES = new Set(["light", "sand", "sakura", "parchment"])
const LEGACY_GRAPHITE_THEMES = new Set(["dark", "midnight", "forest", "liquid" + "-glass", "frosted" + "-glass", 'prism'])

function normalizeTheme(value: unknown): ThemePreset {
  if (typeof value !== "string") return "system"
  if (THEME_PRESETS.includes(value as ThemePreset)) return value as ThemePreset
  if (LEGACY_PAPER_THEMES.has(value)) return "paper"
  if (LEGACY_GRAPHITE_THEMES.has(value)) return "graphite"
  return "system"
}

function normalizeColor(value: unknown): string {
  const text = asString(value, "").trim()
  return /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(text) ? text : ""
}

/**
 * 参数值只做通用净化（去控制字符、trim、限长），不再按枚举静默清空。
 * 不合法的档位必须保留在配置里，交由能力矩阵标红并显式降级。
 */
function sanitizeParamText(value: unknown, fallback = ""): string {
  return asString(value, fallback).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 40)
}

const ANTIGRAVITY_PROFILES: AntigravityPermissionProfile[] = ["strict", "scoped", "unrestricted"]
const COMMAND_KEYS = ["version", "auth", "install", "update", "checkUpdate", "quota", "models"] as const

/** Trim, drop empties and keep only the rules the policy module accepts. */
function normalizeExtraAllow(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const list = value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean)
  return validateExtraAllowCommands(list).accepted
}

function normalizeProviderEnv(raw: unknown, fallback?: ProviderConfig["env"]): ProviderConfig["env"] {
  if (!isRecord(raw)) return fallback
  if (raw.host === "windows") return { host: "windows" }
  return fallback
}

function normalizePermissionPolicy(raw: unknown): ProviderPermissionPolicy | undefined {
  if (!isRecord(raw)) return undefined
  const profileRaw = asString(raw.profile, "").trim()
  const profile: AntigravityPermissionProfile = ANTIGRAVITY_PROFILES.includes(profileRaw as AntigravityPermissionProfile)
    ? (profileRaw as AntigravityPermissionProfile)
    : "scoped"
  const policy: ProviderPermissionPolicy = { profile }
  for (const key of ["extraAllowCommands", "extraAllowReadUrls", "extraAllowMcp"] as const) {
    const list = normalizeExtraAllow(raw[key])
    if (list.length) policy[key] = list
  }
  if (typeof raw.unrestrictedConfirmedAt === "string" && !Number.isNaN(Date.parse(raw.unrestrictedConfirmedAt))) {
    policy.unrestrictedConfirmedAt = raw.unrestrictedConfirmedAt
  }
  return policy
}

export function normalizeProvider(id: string, raw: unknown, fallback?: ProviderConfig): ProviderConfig | null {
  if (!isRecord(raw)) return fallback ? { ...fallback, commands: { ...fallback.commands } } : null
  const base = fallback ?? {
    id,
    name: id,
    executable: id,
    enabled: true,
    model: "",
    color: "#6b7280",
    installUrl: "",
    homepageUrl: "",
    updateUrl: "",
    commands: commands({}),
  }
  const rawCommands = isRecord(raw.commands) ? raw.commands : {}
  const mergedCommands = {} as ProviderCommands
  for (const key of COMMAND_KEYS) mergedCommands[key] = normalizeStringArray(rawCommands[key] ?? base.commands[key], 12, 300)
  const customRaw = isRecord(raw.custom) ? raw.custom : undefined
  const custom = customRaw
    ? normalizeCustomProvider({ ...customRaw, id }, base.custom)
    : base.custom
  const catalogEntry = custom ? undefined : providerCatalogEntry(id)
  // Built-in providers take install/update/executable/links from catalog; user prefs are preserved.
  const executable = catalogEntry ? catalogEntry.executable : (asString(raw.executable, base.executable).trim() || base.executable)
  const mco = normalizeModelContextOverrides(raw.modelContextOverrides, base.modelContextOverrides)
  const sliceStr = (v: unknown, fb: string | undefined, max: number) => asString(v, fb ?? "").slice(0, max)
  const provider: ProviderConfig = {
    id,
    name: sliceStr(raw.name, base.name, 120) || base.name,
    executable: executable.slice(0, 512),
    enabled: asBoolean(raw.enabled, base.enabled),
    model: sliceStr(raw.model, base.model, 200),
    reasoningEffort: sanitizeParamText(raw.reasoningEffort, base.reasoningEffort),
    contextWindow: sanitizeParamText(raw.contextWindow, base.contextWindow),
    color: sliceStr(raw.color, base.color, 32),
    installUrl: (catalogEntry ? catalogEntry.installUrl : asString(raw.installUrl, base.installUrl)).slice(0, 1024),
    homepageUrl: (catalogEntry ? catalogEntry.homepageUrl : asString(raw.homepageUrl, base.homepageUrl)).slice(0, 1024),
    updateUrl: (catalogEntry ? catalogEntry.updateUrl : asString(raw.updateUrl, base.updateUrl)).slice(0, 1024),
    commands: catalogEntry ? { ...catalogEntry.commands } : mergedCommands,
    individualUse: catalogEntry?.individualUse,
    individualUseNotice: catalogEntry?.individualUseNotice,
    updateCheckNote: catalogEntry?.updateCheckNote,
    orphanSweep: catalogEntry ? catalogEntry.orphanSweep : (custom?.orphanSweep ?? base.orphanSweep ?? false),
    orphanImages: catalogEntry ? catalogEntry.orphanImages : (custom?.orphanImages ?? base.orphanImages),
    env: normalizeProviderEnv(raw.env, base.env),
    permissionPolicy: raw.permissionPolicy !== undefined ? normalizePermissionPolicy(raw.permissionPolicy) : base.permissionPolicy,
    ...(id === "opencode" && (raw.opencodeStandalone !== undefined || base.opencodeStandalone !== undefined)
      ? { opencodeStandalone: raw.opencodeStandalone !== undefined ? raw.opencodeStandalone === true : base.opencodeStandalone === true }
      : {}),
    ...(mco ? { modelContextOverrides: mco } : {}),
  }
  if (custom) provider.custom = custom
  // Legacy configs stored an asset source string in `avatar`; keep it under
  // `avatarAsset` and give the provider a proper built-in avatar selection.
  const legacyAsset = typeof raw.avatar === "string" && raw.avatar.trim()
    ? raw.avatar.slice(0, 4096)
    : typeof raw.avatarAsset === "string" && raw.avatarAsset.trim()
      ? raw.avatarAsset.slice(0, 4096)
      : ""
  if (legacyAsset) provider.avatarAsset = legacyAsset
  provider.avatar = normalizeAvatarConfig(raw.avatar, base.avatar ?? defaultAvatarConfig(id))
  return provider
}

export function normalizeConfig(raw: unknown): TeamConfig {
  const defaults = defaultConfig()
  if (!isRecord(raw)) return defaults
  const config = stripLegacyKeys(raw)
  const providers: Record<string, ProviderConfig> = {}
  const rawProviders = isRecord(config.providers) ? config.providers : {}
  for (const [id, providerRaw] of Object.entries(rawProviders)) {
    if (!id.trim() || id.length > 80) continue
    // Deprecated/removed built-in ids (gemini + the 5 tools still removed in 0.11.0)
    // must not survive config normalization — but a user-defined custom provider
    // that happens to use the same id is kept (custom flag wins).
    const isCustom = isRecord(providerRaw) && isRecord(providerRaw.custom)
    if (OFFLINE_PROVIDER_IDS.includes(id) && !isCustom) continue
    const normalized = normalizeProvider(id, providerRaw, defaults.providers[id])
    if (normalized) {
      if (id === "qwen" && normalized.name === "Qwen Code") normalized.name = "QwenCode"
      providers[id] = normalized
    }
  }
  for (const [id, provider] of Object.entries(defaults.providers)) {
    if (!providers[id]) providers[id] = provider
  }
  const appearance = isRecord(config.appearance) ? config.appearance : {}
  const cats: Record<string, string> = {}
  if (isRecord(appearance.catAssets)) {
    for (const [key, value] of Object.entries(appearance.catAssets)) {
      if (typeof value === "string" && value.trim() && key.length <= 80) cats[key] = value.slice(0, 4096)
    }
  }
  const theme = normalizeTheme(appearance.theme)
  const accentColor = normalizeColor(appearance.accentColor)
  const backgroundColor = normalizeColor(appearance.backgroundColor)
  const surfaceColor = normalizeColor(appearance.surfaceColor)
  const maxParallel = Math.min(
    MAX_GLOBAL_PARALLEL,
    Math.max(1, Math.round(asNumber(config.maxParallel, defaults.maxParallel))),
  )
  // 兼容缺失该字段的旧配置文件：默认 2，限制在 1..16。
  const maxParallelPerProvider = Math.min(
    MAX_PER_PROVIDER_PARALLEL,
    Math.max(1, Math.round(asNumber(config.maxParallelPerProvider, DEFAULT_PER_PROVIDER_PARALLEL))),
  )
  return {
    version: 1,
    selectionMode: config.selectionMode === "manual" ? "manual" : "auto",
    maxParallel,
    maxParallelPerProvider,
    defaultView: config.defaultView === "chat" ? "chat" : "flow",
    dialogLayout: config.dialogLayout === "bottom" ? "bottom" : "right",
    chatSendKey: normalizeChatSendKey(config.chatSendKey),
    watchdog: normalizeWatchdogConfig(config.watchdog),
    trustedSkillDirectories: normalizeStringArray(config.trustedSkillDirectories, 32, 1024)
      .map((dir) => path.resolve(resolveHome(dir))),
    avatar: normalizeAvatarConfig(config.avatar, defaults.avatar),
    appearance: {
      catAssets: cats,
      theme,
      accentColor,
      backgroundColor,
      surfaceColor,
    },
    providers,
    members: normalizeTeamMembers(config.members, providers).members,
    ...(typeof config.conductorProviderId === "string" && config.conductorProviderId.trim()
      ? { conductorProviderId: config.conductorProviderId.trim().slice(0, 80) }
      : {}),
    featureOverrides: normalizeFeatureOverrides(config.featureOverrides),
  }
}

const USER_OVERRIDE_KEYS = new Set<string>(USER_FACING_SWITCH_NAMES)

/** 只接受用户级开关的布尔覆盖；未知键与内部 env-only 开关（如 opencodeDaemonPool）一律丢弃。 */
function normalizeFeatureOverrides(raw: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  if (!isRecord(raw)) return out
  for (const descriptor of FEATURE_SWITCHES) {
    if (LEGACY_STRIPPED_KEYS.has(descriptor.name) || !USER_OVERRIDE_KEYS.has(descriptor.name)) continue
    const value = raw[descriptor.name]
    if (typeof value === "boolean") out[descriptor.name] = value
  }
  return out
}

export interface ConfigMemberMigration {
  config: TeamConfig
  /** True when the stored config had to be migrated (default members generated). */
  migrated: boolean
  /** memberIds generated by this migration. */
  addedMemberIds: string[]
}

/**
 * Idempotent member migration. Legacy configs without `members` get exactly
 * one default TeamMember per provider; configs that already cover every
 * provider are returned unchanged, so re-running never duplicates or rewrites
 * a member and never asks for another backup.
 */
export function migrateConfigMembers(raw: unknown): ConfigMemberMigration {
  const config = normalizeConfig(raw)
  const stored = isRecord(raw) && isRecord(raw.members) ? raw.members : {}
  const addedMemberIds = Object.keys(config.members).filter((memberId) => !(memberId in stored))
  return { config, migrated: addedMemberIds.length > 0, addedMemberIds }
}

/**
 * Timestamped, read-only copy of the config file taken before a migration
 * writes anything. Returns null when there is no file to back up.
 */
export async function backupConfigFile(configFile: string, at = new Date()): Promise<string | null> {
  let contents: string
  try {
    contents = await readFile(configFile, "utf8")
  } catch {
    return null
  }
  const stamp = at.toISOString().replace(/[:.]/g, "-")
  const target = `${configFile}.backup-${stamp}`
  await writeFile(target, contents, { encoding: "utf8", mode: 0o400 })
  await chmod(target, 0o400).catch(() => undefined)
  return target
}

const configPatchKeys = new Set([
  "selectionMode",
  "maxParallel",
  "maxParallelPerProvider",
  "defaultView",
  "dialogLayout",
  "chatSendKey",
  "watchdog",
  "trustedSkillDirectories",
  "appearance",
  "featureOverrides",
  "providers",
  "members",
  "conductorProviderId",
])

/** Partial, validated update used by the app-only team_config_set tool. */
export function applyConfigPatch(current: TeamConfig, patch: unknown): TeamConfig {
  if (!isRecord(patch)) throw new Error("配置补丁须为对象")
  for (const key of Object.keys(patch)) {
    if (!LEGACY_STRIPPED_KEYS.has(key) && !configPatchKeys.has(key)) throw new Error(`不支持的配置字段: ${key}`)
  }
  const next: TeamConfig = {
    ...current,
    providers: { ...current.providers },
    appearance: { ...current.appearance, catAssets: { ...current.appearance.catAssets } },
    trustedSkillDirectories: [...current.trustedSkillDirectories],
    members: { ...current.members },
  }
  const enumIn = (value: unknown, allowed: readonly string[], label: string): string | undefined => {
    if (value === undefined) return undefined
    if (typeof value !== "string" || !allowed.includes(value)) throw new Error(`${label} 只能是 ${allowed.join(" 或 ")}`)
    return value
  }
  const recIn = (value: unknown, label: string): Record<string, unknown> | undefined => {
    if (value === undefined) return undefined
    if (!isRecord(value)) throw new Error(`${label} 须为对象`)
    return value
  }

  next.selectionMode = (enumIn(patch.selectionMode, ["auto", "manual"], "selectionMode") ?? next.selectionMode) as TeamConfig["selectionMode"]
  next.defaultView = (enumIn(patch.defaultView, ["flow", "chat"], "defaultView") ?? next.defaultView) as TeamConfig["defaultView"]
  next.dialogLayout = (enumIn(patch.dialogLayout, ["right", "bottom"], "dialogLayout") ?? next.dialogLayout) as TeamConfig["dialogLayout"]
  next.chatSendKey = (enumIn(patch.chatSendKey, ["enter", "mod-enter"], "chatSendKey") ?? next.chatSendKey) as ChatSendKey

  if (patch.maxParallel !== undefined) {
    if (typeof patch.maxParallel !== "number" || !Number.isFinite(patch.maxParallel)) throw new Error("maxParallel 须为数字")
    next.maxParallel = Math.min(MAX_GLOBAL_PARALLEL, Math.max(1, Math.round(patch.maxParallel)))
  }
  if (patch.maxParallelPerProvider !== undefined) {
    if (typeof patch.maxParallelPerProvider !== "number" || !Number.isFinite(patch.maxParallelPerProvider)) throw new Error("maxParallelPerProvider 须为数字")
    const value = Math.round(patch.maxParallelPerProvider)
    if (value < 1 || value > MAX_PER_PROVIDER_PARALLEL) throw new Error(`maxParallelPerProvider 必须在 1..${MAX_PER_PROVIDER_PARALLEL} 之间`)
    next.maxParallelPerProvider = value
  }
  if (patch.conductorProviderId !== undefined) {
    if (typeof patch.conductorProviderId !== "string") throw new Error("conductorProviderId 须为字符串")
    const id = patch.conductorProviderId.trim().slice(0, 80)
    if (id && !next.providers[id]) throw new Error(`conductorProviderId 指向未知 CLI：${id}`)
    if (id) next.conductorProviderId = id
    else delete next.conductorProviderId
  }
  const foPatch = recIn(patch.featureOverrides, "featureOverrides")
  if (foPatch) {
    const merged: Record<string, boolean> = { ...(next.featureOverrides ?? {}) }
    for (const [key, value] of Object.entries(foPatch)) {
      if (LEGACY_STRIPPED_KEYS.has(key)) continue
      if (!USER_OVERRIDE_KEYS.has(key)) throw new Error(`不允许覆盖的开关: ${key}`)
      if (typeof value !== "boolean") throw new Error(`featureOverrides.${key} 须为布尔值`)
      merged[key] = value
    }
    next.featureOverrides = merged
  }
  const wdPatch = recIn(patch.watchdog, "watchdog")
  if (wdPatch) {
    const merged: Record<string, unknown> = { ...normalizeWatchdogConfig(next.watchdog) }
    const wdMode = enumIn(wdPatch.mode, ["notify", "auto"], "watchdog.mode")
    const wdMs = enumIn(wdPatch.multiSignalMode, ["off", "shadow", "enforce"], "watchdog.multiSignalMode")
    if (wdMode) merged.mode = wdMode
    if (wdMs) merged.multiSignalMode = wdMs
    for (const key of ["idleTimeoutMs", "autoKillAfterMs", "acpIdleTimeoutMs"] as const) {
      const value = wdPatch[key]
      if (value === undefined) continue
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error(`watchdog.${key} 须为非负数字`)
      merged[key] = value
    }
    const candidateIdle = optionalPositiveMs(merged.idleTimeoutMs, DEFAULT_WATCHDOG_IDLE_MS)
    const candidateAuto = merged.autoKillAfterMs === undefined || Number(merged.autoKillAfterMs) <= 0 ? 0 : optionalPositiveMs(merged.autoKillAfterMs, 0)
    if (candidateAuto > 0 && candidateAuto <= candidateIdle) throw new Error("watchdog.autoKillAfterMs 须为 0 或大于 watchdog.idleTimeoutMs")
    next.watchdog = normalizeWatchdogConfig(merged)
  }
  if (patch.trustedSkillDirectories !== undefined) {
    if (!Array.isArray(patch.trustedSkillDirectories)) throw new Error("trustedSkillDirectories 须为数组")
    next.trustedSkillDirectories = patch.trustedSkillDirectories
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .slice(0, 32)
      .map((dir) => path.resolve(resolveHome(dir)))
  }
  const apPatch = recIn(patch.appearance, "appearance")
  if (apPatch) {
    if (apPatch.theme !== undefined) {
      const theme = normalizeTheme(apPatch.theme)
      if (theme === "system" && apPatch.theme !== "system") throw new Error("theme 预设无效")
      next.appearance.theme = theme
    }
    for (const key of ["accentColor", "backgroundColor", "surfaceColor"] as const) {
      const value = apPatch[key]
      if (value === undefined) continue
      if (typeof value !== "string") throw new Error(`${key} 须为字符串`)
      if (value.trim() && !/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value.trim())) throw new Error(`${key} 须为十六进制颜色`)
      next.appearance[key] = value.trim()
    }
    const catsPatch = recIn(apPatch.catAssets, "catAssets")
    if (catsPatch) {
      for (const [key, value] of Object.entries(catsPatch)) {
        if (typeof value !== "string" || key.length > 80) continue
        if (value) next.appearance.catAssets[key] = value.slice(0, 4096)
        else delete next.appearance.catAssets[key]
      }
    }
  }
  const provPatch = recIn(patch.providers, "providers")
  if (provPatch) {
    for (const [id, providerPatch] of Object.entries(provPatch)) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/.test(id)) throw new Error(`provider id 无效: ${id}`)
      // Avatars only change via team_avatar_upload / team_avatar_select.
      if (isRecord(providerPatch) && "avatar" in providerPatch) throw new Error("头像只能通过 team_avatar_upload / team_avatar_select 修改")
      const normalized = normalizeProvider(id, providerPatch, current.providers[id])
      if (!normalized) throw new Error(`provider 配置无效: ${id}`)
      next.providers[id] = normalized
    }
  }
  const memPatch = recIn(patch.members, "members")
  if (memPatch) {
    const forbidden = findMemberPrivilegeFields(memPatch)
    if (forbidden.length) throw new Error(`成员配置不能包含工具审批或沙箱字段: ${forbidden.join(", ")}`)
    const providerIds = Object.keys(next.providers)
    for (const [memberId, memberPatch] of Object.entries(memPatch)) {
      if (memberPatch === null) {
        delete next.members[memberId]
        continue
      }
      const normalized = normalizeTeamMember(memberId, memberPatch, providerIds)
      if (!normalized) throw new Error(`成员配置无效: ${memberId}`)
      next.members[memberId] = normalized
    }
    next.members = normalizeTeamMembers(next.members, next.providers).members
  }
  return next
}
