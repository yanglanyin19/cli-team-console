/// <reference path="./assets.d.ts" />
import type { AvatarConfig, ProviderConfig, TeamConfig, TeamSnapshot } from "../shared/types.js"
import { BUILTIN_AVATAR_IDS, DEFAULT_BUILTIN_AVATAR_ID } from "../shared/avatars.js"
import { PROVIDER_CATALOG } from "../shared/providers.js"

import catAider from "../../assets/cats/aider.svg"
import catClaude from "../../assets/cats/claude.svg"
import catAntigravity from "../../assets/cats/antigravity.svg"
import catCline from "../../assets/cats/cline.svg"
import catQoder from "../../assets/cats/qoder.svg"
import catCodebuddy from "../../assets/cats/codebuddy.svg"
import catCodex from "../../assets/cats/codex.svg"
import catCopilot from "../../assets/cats/copilot.svg"
import catCustom from "../../assets/cats/custom.svg"
import catDroid from "../../assets/cats/droid.svg"
import catDoubao from "../../assets/cats/doubao.svg"
import catGoose from "../../assets/cats/goose.svg"
import catKimi from "../../assets/cats/kimi.svg"
import catMimo from "../../assets/cats/mimo.svg"
import catMinimax from "../../assets/cats/minimax.svg"
import catOpencode from "../../assets/cats/opencode.svg"
import catQwen from "../../assets/cats/qwen.svg"
import catStepcode from "../../assets/cats/stepcode.svg"
import entryDark from "../../assets/icons/entry-dark.svg"
import entryLight from "../../assets/icons/entry-light.svg"

export const BUILTIN_CATS: Record<string, string> = {
  claude: catClaude,
  doubao: catDoubao,
  antigravity: catAntigravity,
  codex: catCodex,
  codebuddy: catCodebuddy,
  qwen: catQwen,
  kimi: catKimi,
  stepcode: catStepcode,
  opencode: catOpencode,
  minimax: catMinimax,
  mimo: catMimo,
  aider: catAider,
  copilot: catCopilot,
  goose: catGoose,
  droid: catDroid,
  cline: catCline,
  qoder: catQoder,
}

export const GENERIC_CAT = catCustom
export const ENTRY_ICONS = { light: entryLight, dark: entryDark }
export const BUILTIN_PROVIDER_ORDER = PROVIDER_CATALOG.map((entry) => entry.id)

/**
 * Every built-in animal available in the picker, including the generic one.
 * The plugin never ships a vendor logo; these are original animal portraits.
 */
export const BUILTIN_AVATAR_LIBRARY: Record<string, string> = {
  ...BUILTIN_CATS,
  [DEFAULT_BUILTIN_AVATAR_ID]: GENERIC_CAT,
}

/** Ids of the built-in animals, in the order the picker shows them. */
export const BUILTIN_AVATAR_CHOICES: readonly string[] = BUILTIN_AVATAR_IDS.filter(
  (id) => BUILTIN_AVATAR_LIBRARY[id] !== undefined,
)

const PROVIDER_COLORS: Record<string, string> = Object.fromEntries(PROVIDER_CATALOG.map((entry) => [entry.id, entry.color]))

const DEFAULT_COLOR = "#8a8479"
const ASSET_PATH = /^(?:\.\/)?assets\/[A-Za-z0-9._/-]+$/
const IMAGE_DATA = /^data:image\/(?:png|jpeg|jpg|webp|gif|avif|svg\+xml);base64,[A-Za-z0-9+/=\s]+$/i
const MAX_ASSET_LENGTH = 8_000_000

export function safeAssetSource(value: string | undefined | null): string | null {
  if (!value) return null
  const trimmed = value.trim()
  if (trimmed.length > MAX_ASSET_LENGTH) return null
  if (IMAGE_DATA.test(trimmed)) return trimmed
  if (ASSET_PATH.test(trimmed)) return trimmed
  return null
}

export function safeColor(value: string | undefined, fallback = DEFAULT_COLOR): string {
  if (value && /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value.trim())) return value.trim()
  return fallback
}

export function providerColor(providerId: string, configured?: string): string {
  return safeColor(configured, PROVIDER_COLORS[providerId] ?? DEFAULT_COLOR)
}

export function resolveCatSource(providerId: string, provider: ProviderConfig | undefined, config: TeamConfig | undefined, snapshot: TeamSnapshot | null): string {
  const fromSnapshot = safeAssetSource(snapshot?.assets?.cats?.[providerId])
  if (fromSnapshot) return fromSnapshot
  const fromConfig = safeAssetSource(config?.appearance?.catAssets?.[providerId])
  if (fromConfig) return fromConfig
  const avatar = safeAssetSource(provider?.avatarAsset)
  if (avatar) return avatar
  return BUILTIN_CATS[providerId] ?? GENERIC_CAT
}

/**
 * Ordered avatar sources for one CLI:
 * custom (already resolved by the caller) → legacy uploaded asset →
 * this CLI's built-in animal → team-wide default animal → generic animal.
 * The UI walks this list on every `error` event and finally shows a text badge.
 */
export function avatarFallbackChain(
  providerId: string,
  provider: ProviderConfig | undefined,
  config: TeamConfig | undefined,
  snapshot: TeamSnapshot | null,
  customSource?: string | null,
): string[] {
  const chain: string[] = []
  const push = (value: string | null | undefined): void => {
    if (value && !chain.includes(value)) chain.push(value)
  }
  push(safeAssetSource(customSource))
  push(safeAssetSource(snapshot?.assets?.cats?.[providerId]))
  push(safeAssetSource(config?.appearance?.catAssets?.[providerId]))
  push(safeAssetSource(provider?.avatarAsset))
  const own = provider?.avatar?.builtinId ?? providerId
  push(BUILTIN_AVATAR_LIBRARY[own])
  push(BUILTIN_AVATAR_LIBRARY[config?.avatar?.builtinId ?? ""])
  push(BUILTIN_CATS[providerId])
  push(GENERIC_CAT)
  return chain
}

export function assetPathLabel(value: string | undefined): string {
  if (!value) return "内置素材"
  if (value.startsWith("data:")) return "本机已上传"
  return value
}

export function isUploadMime(mime: string): boolean {
  return mime === "image/png" || mime === "image/webp"
}