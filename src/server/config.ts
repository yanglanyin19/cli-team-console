import path from "node:path"
import { chmod, readFile, writeFile } from "node:fs/promises"
import type {
  AccentPreset,
  AntigravityPermissionProfile,
  AppearanceMaterial,
  AppearancePalette,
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

const LEGACY_STRIPPED_KEYS = new Set(["wsl", "wslCliBridge", "opencodeDaemonPool"])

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

const autoKillMsOf = (v: unknown): number =>
  v === undefined || Number(v) <= 0 ? 0 : optionalPositiveMs(v, 0)

export function normalizeWatchdogConfig(raw: unknown): WatchdogConfig {
  const rec = isRecord(raw) ? raw : {}
  const idleTimeoutMs = optionalPositiveMs(rec.idleTimeoutMs, DEFAULT_WATCHDOG_IDLE_MS)
  const rawAuto = autoKillMsOf(rec.autoKillAfterMs)
  // 自动硬上限必须严格大于提示阈值，否则首次到达阈值即直接强杀、绕过通知。
  const autoKillAfterMs = rawAuto > 0 && rawAuto <= idleTimeoutMs ? 0 : rawAuto
  const multiSignalMode = rec.multiSignalMode === "off" || rec.multiSignalMode === "enforce" ? rec.multiSignalMode : "shadow"
  return {
    mode: rec.mode === "auto" ? "auto" : "notify",
    idleTimeoutMs,
    autoKillAfterMs,
    acpIdleTimeoutMs: optionalPositiveMs(rec.acpIdleTimeoutMs, DEFAULT_WATCHDOG_ACP_IDLE_MS),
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
    defaultView: "chat",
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
      material: "obsidian-prism",
      palette: "obsidian",
      accentPreset: "cobalt",
      customAccentHex: "",
      glassBlur: 24,
      prismIntensity: 0.85,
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
const MATERIAL_PRESETS: AppearanceMaterial[] = ["obsidian-prism", "liquid-glass", "frosted-glass", "solid"]
const PALETTE_PRESETS: AppearancePalette[] = ["obsidian", "warm", "crystal", "alabaster"]
const ACCENT_PRESETS: AccentPreset[] = ["cobalt", "cyan", "amber", "emerald", "iris", "custom"]
const LEGACY_PAPER_THEMES = new Set(["light", "sand", "sakura", "parchment"])
const LEGACY_GRAPHITE_THEMES = new Set(["dark", "midnight", "forest"])
const LEGACY_MATERIAL_THEMES: Record<string, AppearanceMaterial> = {
  "obsidian-prism": "obsidian-prism",
  prism: "obsidian-prism",
  "liquid-glass": "liquid-glass",
  "frosted-glass": "frosted-glass",
  solid: "solid",
}
const LEGACY_THEME_PALETTES: Record<string, AppearancePalette> = {
  obsidian: "obsidian",
  graphite: "obsidian",
  dark: "obsidian",
  midnight: "obsidian",
  forest: "obsidian",
  liquid: "obsidian",
  warm: "warm",
  crystal: "crystal",
  mist: "crystal",
  alabaster: "alabaster",
  paper: "alabaster",
  light: "alabaster",
  sand: "alabaster",
  sakura: "alabaster",
  parchment: "alabaster",
  "liquid-glass": "obsidian",
  "frosted-glass": "obsidian",
  prism: "obsidian",
  solid: "obsidian",
  "obsidian-prism": "obsidian",
}

function normalizeTheme(value: unknown): ThemePreset {
  if (typeof value !== "string") return "system"
  if (THEME_PRESETS.includes(value as ThemePreset)) return value as ThemePreset
  if (value === "obsidian" || value === "warm") return "graphite"
  if (value === "crystal") return "mist"
  if (value === "alabaster") return "paper"
  if (LEGACY_PAPER_THEMES.has(value)) return "paper"
  if (LEGACY_GRAPHITE_THEMES.has(value)) return "graphite"
  // Material-only names (`obsidian-prism` / `liquid-glass` / `frosted-glass` / `solid`)
  // are migrated into `appearance.material`, never flattened back to graphite.
  if (value in LEGACY_MATERIAL_THEMES) return "system"
  return "system"
}

function normalizeMaterial(value: unknown, themeRaw?: unknown): AppearanceMaterial {
  if (typeof value === "string" && MATERIAL_PRESETS.includes(value as AppearanceMaterial)) {
    return value as AppearanceMaterial
  }
  if (typeof themeRaw === "string" && themeRaw in LEGACY_MATERIAL_THEMES) {
    return LEGACY_MATERIAL_THEMES[themeRaw]
  }
  return "obsidian-prism"
}

function normalizePalette(value: unknown, themeRaw?: unknown): AppearancePalette {
  if (typeof value === "string" && PALETTE_PRESETS.includes(value as AppearancePalette)) {
    return value as AppearancePalette
  }
  if (value !== undefined && value !== null && value !== "") return "obsidian"
  if (typeof themeRaw === "string" && themeRaw in LEGACY_THEME_PALETTES) {
    return LEGACY_THEME_PALETTES[themeRaw]
  }
  return "obsidian"
}

function normalizeAccentPreset(value: unknown): AccentPreset {
  if (typeof value === "string" && ACCENT_PRESETS.includes(value as AccentPreset)) {
    return value as AccentPreset
  }
  return "cobalt"
}

function normalizeGlassBlur(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(42, Math.max(8, value)) : 24
}

function normalizePrismIntensity(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0.85
}

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i

function normalizeColor(value: unknown): string {
  const text = asString(value, "").trim()
  return HEX_COLOR_RE.test(text) ? text : ""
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

/** F6: 严格校验用户登记的自定义模型 ID（<=64 项、去重、1..160 字符、拒前导 `-`/空白/控制字符）。 */
const CUSTOM_MODEL_BAD_RE = /[\s\u0000-\u001f\u007f]/
export function normalizeCustomModels(raw: unknown, fallback?: string[]): string[] | undefined {
  if (raw === undefined) return fallback?.length ? [...fallback] : undefined
  if (!Array.isArray(raw)) return fallback?.length ? [...fallback] : undefined
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== "string") continue
    const trimmed = item.trim()
    if (!trimmed || trimmed.length > 160 || trimmed.startsWith("-") || CUSTOM_MODEL_BAD_RE.test(trimmed)) continue
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= 64) break
  }
  return out.length ? out : undefined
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
  const customModels = normalizeCustomModels(raw.customModels, base.customModels)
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
    installUrl: "",
    homepageUrl: "",
    updateUrl: "",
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
    ...(customModels ? { customModels } : {}),
  }
  for (const k of ["installUrl", "homepageUrl", "updateUrl"] as const) {
    provider[k] = (catalogEntry ? catalogEntry[k] : asString(raw[k], base[k])).slice(0, 1024)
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
    defaultView: config.defaultView === "flow" ? "flow" : "chat",
    dialogLayout: config.dialogLayout === "bottom" ? "bottom" : "right",
    chatSendKey: normalizeChatSendKey(config.chatSendKey),
    watchdog: normalizeWatchdogConfig(config.watchdog),
    trustedSkillDirectories: normalizeStringArray(config.trustedSkillDirectories, 32, 1024)
      .map((dir) => path.resolve(resolveHome(dir))),
    avatar: normalizeAvatarConfig(config.avatar, defaults.avatar),
    appearance: {
      ...(typeof appearance.officeAsset === "string" && appearance.officeAsset.trim()
        ? { officeAsset: appearance.officeAsset.slice(0, 4096) }
        : {}),
      catAssets: cats,
      theme: normalizeTheme(appearance.theme),
      accentColor: normalizeColor(appearance.accentColor),
      backgroundColor: normalizeColor(appearance.backgroundColor),
      surfaceColor: normalizeColor(appearance.surfaceColor),
      material: normalizeMaterial(appearance.material, appearance.theme),
      palette: normalizePalette(appearance.palette, appearance.theme),
      accentPreset: normalizeAccentPreset(appearance.accentPreset),
      customAccentHex: normalizeColor(appearance.customAccentHex),
      glassBlur: normalizeGlassBlur(appearance.glassBlur),
      prismIntensity: normalizePrismIntensity(appearance.prismIntensity),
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
  await chmod(target, 0o400).catch(() => {})
  return target
}

const configPatchKeys = new Set("selectionMode,maxParallel,maxParallelPerProvider,defaultView,dialogLayout,chatSendKey,watchdog,trustedSkillDirectories,appearance,featureOverrides,providers,members,conductorProviderId".split(","))

function bad(message: string): never { throw new Error(message) }

/** Partial, validated update used by the app-only team_config_set tool. */
export function applyConfigPatch(current: TeamConfig, patch: unknown): TeamConfig {
  if (!isRecord(patch)) bad("配置补丁须为对象")
  for (const key of Object.keys(patch)) {
    if (!LEGACY_STRIPPED_KEYS.has(key) && !configPatchKeys.has(key)) bad(`不支持的配置字段: ${key}`)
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
    if (typeof value !== "string" || !allowed.includes(value)) bad(`${label} 只能是 ${allowed.join(" 或 ")}`)
    return value
  }
  const recIn = (value: unknown, label: string): Record<string, unknown> | undefined => {
    if (value === undefined) return undefined
    return isRecord(value) ? value : bad(`${label} 须为对象`)
  }
  const setIf = (obj: Record<string, unknown>, k: string, v: unknown): void => { if (v !== undefined) obj[k] = v }

  const topEnums: Array<[keyof TeamConfig, string, readonly string[]]> = [
    ["selectionMode", "selectionMode", ["auto", "manual"]],
    ["defaultView", "defaultView", ["flow", "chat"]],
    ["dialogLayout", "dialogLayout", ["right", "bottom"]],
    ["chatSendKey", "chatSendKey", ["enter", "mod-enter"]],
  ]
  for (const [k, label, allowed] of topEnums) setIf(next as unknown as Record<string, unknown>, k as string, enumIn(patch[k], allowed, label))

  if (patch.maxParallel !== undefined) {
    if (typeof patch.maxParallel !== "number" || !Number.isFinite(patch.maxParallel)) bad("maxParallel 须为数字")
    next.maxParallel = Math.min(MAX_GLOBAL_PARALLEL, Math.max(1, Math.round(patch.maxParallel)))
  }
  if (patch.maxParallelPerProvider !== undefined) {
    if (typeof patch.maxParallelPerProvider !== "number" || !Number.isFinite(patch.maxParallelPerProvider)) bad("maxParallelPerProvider 须为数字")
    const value = Math.round(patch.maxParallelPerProvider)
    if (value < 1 || value > MAX_PER_PROVIDER_PARALLEL) bad(`maxParallelPerProvider 必须在 1..${MAX_PER_PROVIDER_PARALLEL} 之间`)
    next.maxParallelPerProvider = value
  }
  if (patch.conductorProviderId !== undefined) {
    if (typeof patch.conductorProviderId !== "string") bad("conductorProviderId 须为字符串")
    const id = patch.conductorProviderId.trim().slice(0, 80)
    if (id && !next.providers[id]) bad(`conductorProviderId 指向未知 CLI：${id}`)
    if (id) next.conductorProviderId = id
    else delete next.conductorProviderId
  }
  const foPatch = recIn(patch.featureOverrides, "featureOverrides")
  if (foPatch) {
    const merged: Record<string, boolean> = { ...(next.featureOverrides ?? {}) }
    for (const [key, value] of Object.entries(foPatch)) {
      if (LEGACY_STRIPPED_KEYS.has(key)) continue
      if (!USER_OVERRIDE_KEYS.has(key)) bad(`不允许覆盖的开关: ${key}`)
      if (typeof value !== "boolean") bad(`featureOverrides.${key} 须为布尔值`)
      merged[key] = value
    }
    next.featureOverrides = merged
  }
  const wdPatch = recIn(patch.watchdog, "watchdog")
  if (wdPatch) {
    const merged: Record<string, unknown> = { ...normalizeWatchdogConfig(next.watchdog) }
    setIf(merged, "mode", enumIn(wdPatch.mode, ["notify", "auto"], "watchdog.mode"))
    setIf(merged, "multiSignalMode", enumIn(wdPatch.multiSignalMode, ["off", "shadow", "enforce"], "watchdog.multiSignalMode"))
    for (const key of ["idleTimeoutMs", "autoKillAfterMs", "acpIdleTimeoutMs"] as const) {
      const value = wdPatch[key]
      if (value === undefined) continue
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) bad(`watchdog.${key} 须为非负数字`)
      merged[key] = value
    }
    const candidateIdle = optionalPositiveMs(merged.idleTimeoutMs, DEFAULT_WATCHDOG_IDLE_MS)
    const candidateAuto = autoKillMsOf(merged.autoKillAfterMs)
    if (candidateAuto > 0 && candidateAuto <= candidateIdle) bad("watchdog.autoKillAfterMs 须为 0 或大于 watchdog.idleTimeoutMs")
    next.watchdog = normalizeWatchdogConfig(merged)
  }
  if (patch.trustedSkillDirectories !== undefined) {
    if (!Array.isArray(patch.trustedSkillDirectories)) bad("trustedSkillDirectories 须为数组")
    next.trustedSkillDirectories = patch.trustedSkillDirectories
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .slice(0, 32)
      .map((dir) => path.resolve(resolveHome(dir)))
  }
  const apPatch = recIn(patch.appearance, "appearance")
  if (apPatch) {
    if (apPatch.theme !== undefined) {
      if (typeof apPatch.theme === "string" && apPatch.theme in LEGACY_MATERIAL_THEMES) {
        next.appearance.material = LEGACY_MATERIAL_THEMES[apPatch.theme]
        next.appearance.theme = "system"
      } else {
        const theme = normalizeTheme(apPatch.theme)
        if (theme === "system" && apPatch.theme !== "system") bad("theme 预设无效")
        next.appearance.theme = theme
        if (apPatch.theme !== "system") next.appearance.palette = normalizePalette(undefined, theme)
      }
    }
    for (const [k, allowed] of [["material", MATERIAL_PRESETS], ["palette", PALETTE_PRESETS], ["accentPreset", ACCENT_PRESETS]] as const) {
      setIf(next.appearance as unknown as Record<string, unknown>, k, enumIn(apPatch[k], allowed, k))
    }
    for (const [k, lo, hi] of [["glassBlur", 8, 42], ["prismIntensity", 0, 1]] as const) {
      const v = apPatch[k]
      if (v === undefined) continue
      if (typeof v !== "number" || !Number.isFinite(v)) bad(`${k} 须为有限数字`)
      next.appearance[k] = Math.min(hi, Math.max(lo, v))
    }
    for (const key of ["accentColor", "backgroundColor", "surfaceColor", "customAccentHex"] as const) {
      const value = apPatch[key]
      if (value === undefined) continue
      if (typeof value !== "string") bad(`${key} 须为字符串`)
      const trimmed = value.trim()
      if (trimmed && !HEX_COLOR_RE.test(trimmed)) bad(`${key} 须为十六进制颜色`)
      next.appearance[key] = trimmed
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
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/.test(id)) bad(`provider id 无效: ${id}`)
      // Avatars only change via team_avatar_upload / team_avatar_select.
      if (isRecord(providerPatch) && "avatar" in providerPatch) bad("头像只能通过 team_avatar_upload / team_avatar_select 修改")
      const normalized = normalizeProvider(id, providerPatch, current.providers[id])
      if (!normalized) bad(`provider 配置无效: ${id}`)
      next.providers[id] = normalized
    }
  }
  const memPatch = recIn(patch.members, "members")
  if (memPatch) {
    const forbidden = findMemberPrivilegeFields(memPatch)
    if (forbidden.length) bad(`成员配置不能包含工具审批或沙箱字段: ${forbidden.join(", ")}`)
    const providerIds = Object.keys(next.providers)
    for (const [memberId, memberPatch] of Object.entries(memPatch)) {
      if (memberPatch === null) {
        delete next.members[memberId]
        continue
      }
      const normalized = normalizeTeamMember(memberId, memberPatch, providerIds)
      if (!normalized) bad(`成员配置无效: ${memberId}`)
      next.members[memberId] = normalized
    }
    next.members = normalizeTeamMembers(next.members, next.providers).members
  }
  return next
}
