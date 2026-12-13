/// <reference path="./assets.d.ts" />
import type { AvatarConfig, ProviderConfig, TeamConfig, TeamSnapshot } from "../shared/types.js"
import { BUILTIN_AVATAR_IDS, DEFAULT_BUILTIN_AVATAR_ID } from "../shared/avatars.js"
import { PROVIDER_CATALOG } from "../shared/providers.js"

import entryDark from "../../assets/icons/entry-dark.svg"
import entryLight from "../../assets/icons/entry-light.svg"

const S = "#241c17"

function animalEars(kind: string): string {
  if (kind === "penguin" || kind === "goose") return ""
  if (kind === "owl") {
    return `<path d="M34 32 L30 14 L46 24 Z" fill="url(#fur)" stroke="${S}" stroke-width="2.2"/><path d="M86 32 L90 14 L74 24 Z" fill="url(#fur)" stroke="${S}" stroke-width="2.2"/>`
  }
  if (kind === "redpanda" || kind === "beaver") {
    return `<circle cx="31" cy="33" r="15" fill="url(#fur)" stroke="${S}" stroke-width="2.2"/><circle cx="89" cy="33" r="15" fill="url(#fur)" stroke="${S}" stroke-width="2.2"/><circle cx="31" cy="33" r="8" fill="#fecdd3" opacity=".65"/><circle cx="89" cy="33" r="8" fill="#fecdd3" opacity=".65"/>`
  }
  return `<path d="M30 40 L23 13 L51 27 Z" fill="url(#fur)" stroke="${S}" stroke-width="2.2"/><path d="M90 40 L97 13 L69 27 Z" fill="url(#fur)" stroke="${S}" stroke-width="2.2"/><path d="M33 34 L29 20 L43 27 Z" fill="#fecdd3" opacity=".6"/><path d="M87 34 L91 20 L77 27 Z" fill="#fecdd3" opacity=".6"/>`
}

function animalFace(kind: string, muzzle: string): string {
  if (kind === "penguin") {
    return `<ellipse cx="60" cy="66" rx="38" ry="36" fill="url(#fur)" stroke="${S}" stroke-width="2.4"/><ellipse cx="60" cy="70" rx="28" ry="27" fill="${muzzle}" stroke="${S}" stroke-width="1.6"/><ellipse cx="48" cy="62" rx="4.4" ry="5.6" fill="${S}"/><ellipse cx="72" cy="62" rx="4.4" ry="5.6" fill="${S}"/><circle cx="46.8" cy="60" r="1.5" fill="#fff"/><circle cx="70.8" cy="60" r="1.5" fill="#fff"/><path d="M52 74 L60 84 L68 74 Z" fill="${muzzle}" stroke="${S}" stroke-width="1.8" stroke-linejoin="round"/>`
  }
  if (kind === "goose") {
    return `<ellipse cx="60" cy="64" rx="36" ry="34" fill="url(#fur)" stroke="${S}" stroke-width="2.4"/><ellipse cx="48" cy="58" rx="4" ry="5.2" fill="${S}"/><ellipse cx="72" cy="58" rx="4" ry="5.2" fill="${S}"/><circle cx="46.8" cy="56" r="1.4" fill="#fff"/><circle cx="70.8" cy="56" r="1.4" fill="#fff"/><path d="M52 68 L68 68 L60 82 Z" fill="${muzzle}" stroke="${S}" stroke-width="1.8" stroke-linejoin="round"/><path d="M60 82 Q54 86 50 82 M60 82 Q66 86 70 82" fill="none" stroke="${S}" stroke-width="1.4" stroke-linecap="round"/>`
  }
  if (kind === "owl") {
    return `<ellipse cx="60" cy="64" rx="38" ry="36" fill="url(#fur)" stroke="${S}" stroke-width="2.4"/><circle cx="45" cy="58" r="15" fill="${muzzle}" stroke="${S}" stroke-width="1.8"/><circle cx="75" cy="58" r="15" fill="${muzzle}" stroke="${S}" stroke-width="1.8"/><circle cx="45" cy="58" r="7" fill="url(#iris)" stroke="${S}" stroke-width="1.4"/><circle cx="75" cy="58" r="7" fill="url(#iris)" stroke="${S}" stroke-width="1.4"/><circle cx="43" cy="55" r="2.2" fill="#fff"/><circle cx="73" cy="55" r="2.2" fill="#fff"/><path d="M55 72 L60 80 L65 72 Z" fill="${muzzle}" stroke="${S}" stroke-width="1.8" stroke-linejoin="round"/>`
  }
  const eyePatches = kind === "redpanda"
    ? `<ellipse cx="44" cy="58" rx="12" ry="10" fill="${muzzle}" opacity=".95"/><ellipse cx="76" cy="58" rx="12" ry="10" fill="${muzzle}" opacity=".95"/>`
    : ""
  const mask = kind === "raccoon"
    ? `<path d="M28 54 Q42 42 52 54 Q42 66 28 54 Z" fill="#1e293b" opacity=".82"/><path d="M92 54 Q78 42 68 54 Q78 66 92 54 Z" fill="#1e293b" opacity=".82"/>`
    : ""
  const spots = kind === "jaguar"
    ? `<g fill="none" stroke="${S}" stroke-width="1.7" opacity=".55"><circle cx="33" cy="46" r="3"/><circle cx="42" cy="38" r="2.4"/><circle cx="84" cy="42" r="2.8"/><circle cx="91" cy="53" r="2.2"/><circle cx="38" cy="78" r="2.4"/><circle cx="84" cy="79" r="2.6"/></g>`
    : ""
  const teeth = kind === "beaver"
    ? `<path d="M55 84 L55 92 L60 92 L60 84 Z" fill="#fffdf5" stroke="${S}" stroke-width="1.2"/><path d="M60 84 L60 92 L65 92 L65 84 Z" fill="#fffdf5" stroke="${S}" stroke-width="1.2"/>`
    : ""
  return `<ellipse cx="60" cy="64" rx="38" ry="35" fill="url(#fur)" stroke="${S}" stroke-width="2.4"/>${eyePatches}${mask}${spots}<ellipse cx="45" cy="58" rx="5.4" ry="7" fill="${S}"/><ellipse cx="75" cy="58" rx="5.4" ry="7" fill="${S}"/><circle cx="43.2" cy="55.5" r="1.8" fill="#fff"/><circle cx="73.2" cy="55.5" r="1.8" fill="#fff"/><ellipse cx="60" cy="78" rx="19" ry="13" fill="${muzzle}" opacity=".96"/><path d="M56 73 L64 73 L60 78 Z" fill="#7a4032"/><path d="M60 78 Q55 84 50 80 M60 78 Q65 84 70 80" fill="none" stroke="${S}" stroke-width="1.8" stroke-linecap="round"/>${teeth}<g stroke="${S}" stroke-width="1" opacity=".3" stroke-linecap="round"><path d="M41 76 L26 74 M42 80 L27 84 M79 76 L94 74 M78 80 L93 84"/></g>`
}

function animalAccessory(name: string): string {
  if (name === "headset") return `<path d="M24 58 Q24 26 60 24 Q96 26 96 58" fill="none" stroke="#1f2937" stroke-width="4" stroke-linecap="round"/><rect x="19" y="52" width="10" height="18" rx="4" fill="#1f2937"/><rect x="91" y="52" width="10" height="18" rx="4" fill="#1f2937"/><path d="M90 68 Q84 80 74 80" fill="none" stroke="#1f2937" stroke-width="3" stroke-linecap="round"/>`
  if (name === "visor") return `<rect x="27" y="50" width="66" height="18" rx="9" fill="#0f172a" opacity=".82"/><rect x="31" y="53" width="58" height="8" rx="4" fill="#38bdf8" opacity=".45"/><path d="M30 59 H90" stroke="#7dd3fc" stroke-width="1.4" opacity=".8"/>`
  if (name === "glasses") return `<g fill="none" stroke="#1f2937" stroke-width="2.4"><circle cx="44" cy="58" r="13"/><circle cx="76" cy="58" r="13"/><path d="M57 58 H63"/><path d="M31 56 L23 53"/><path d="M89 56 L97 53"/></g>`
  if (name === "scarf") return `<path d="M35 91 Q60 103 85 91 L82 102 Q60 112 38 102 Z" fill="#ef4444" stroke="${S}" stroke-width="1.6"/><path d="M78 99 L88 112 L80 114 L72 102 Z" fill="#ef4444" stroke="${S}" stroke-width="1.6"/>`
  if (name === "leaf") return `<path d="M60 20 Q76 8 84 18 Q74 32 60 26 Z" fill="#22c55e" stroke="${S}" stroke-width="1.6"/><path d="M62 24 Q70 18 78 18" fill="none" stroke="#166534" stroke-width="1.2"/>`
  return ""
}

function animalIcon(kind: string, fur: [string, string, string], muzzle: string, acc: string): string {
  const [light, base, dark] = fur
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 120 120"><defs><linearGradient id="fur" x1="0" y1="0" x2=".25" y2="1"><stop offset="0" stop-color="${light}"/><stop offset=".58" stop-color="${base}"/><stop offset="1" stop-color="${dark}"/></linearGradient><radialGradient id="iris" cx=".4" cy=".32" r=".8"><stop offset="0" stop-color="#fef3c7"/><stop offset=".4" stop-color="${base}"/><stop offset="1" stop-color="${S}"/></radialGradient><filter id="shadow" x="-30%" y="-30%" width="160%" height="180%"><feDropShadow dx="0" dy="3" stdDeviation="3" flood-color="${S}" flood-opacity=".2"/></filter></defs><g filter="url(#shadow)">${animalEars(kind)}${animalFace(kind, muzzle)}${animalAccessory(acc)}</g></svg>`
  return `data:image/svg+xml;base64,${btoa(svg)}`
}

export const BUILTIN_CATS: Record<string, string> = {
  claude: animalIcon("cat", ["#fde2d1", "#d97757", "#9a3412"], "#fff3ec", "glasses"),
  doubao: animalIcon("redpanda", ["#ffd6cc", "#e05252", "#9f1239"], "#ffe9e4", "none"),
  antigravity: animalIcon("jaguar", ["#dbeafe", "#4285f4", "#1e3a8a"], "#eff6ff", "visor"),
  codex: animalIcon("cat", ["#d1fae5", "#10a37f", "#065f46"], "#ecfdf5", "visor"),
  codebuddy: animalIcon("cat", ["#dbeafe", "#2563eb", "#1e3a8a"], "#eff6ff", "headset"),
  qwen: animalIcon("cat", ["#e0e7ff", "#615ced", "#3730a3"], "#eef2ff", "glasses"),
  kimi: animalIcon("cat", ["#ede9fe", "#8b5cf6", "#5b21b6"], "#f5f3ff", "none"),
  stepcode: animalIcon("cat", ["#ccfbf1", "#14b8a6", "#115e59"], "#f0fdfa", "scarf"),
  opencode: animalIcon("cat", ["#e2e8f0", "#64748b", "#334155"], "#f8fafc", "headset"),
  minimax: animalIcon("redpanda", ["#ffd6cc", "#f23f5d", "#9f1239"], "#ffe9e4", "headset"),
  mimo: animalIcon("fox", ["#ffd9a8", "#ff6900", "#b33c00"], "#fff4e0", "glasses"),
  aider: animalIcon("beaver", ["#e7c9a4", "#a16207", "#713f12"], "#f5e6cf", "none"),
  copilot: animalIcon("penguin", ["#e2e8f0", "#475569", "#1e293b"], "#f8fafc", "headset"),
  goose: animalIcon("goose", ["#ffffff", "#e2e8f0", "#94a3b8"], "#fbbf24", "scarf"),
  droid: animalIcon("raccoon", ["#e2e8f0", "#64748b", "#334155"], "#e2e8f0", "visor"),
  cline: animalIcon("squirrel", ["#fde68a", "#10b981", "#047857"], "#ecfdf5", "leaf"),
  qoder: animalIcon("owl", ["#d9fbe5", "#27bd51", "#166534"], "#f0fdf4", "glasses"),
}

export const GENERIC_CAT = animalIcon("cat", ["#e5e7eb", "#9ca3af", "#4b5563"], "#f9fafb", "none")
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
const AVATAR_ROUTE = /^\/avatars\/[A-Za-z0-9._-]+\.(?:png|jpg|jpeg|webp|svg|gif)(?:\?v=[0-9a-f]{16})?$/
const IMAGE_DATA = /^data:image\/(?:png|jpeg|jpg|webp|gif|avif|svg\+xml);base64,[A-Za-z0-9+/=\s]+$/i
const MAX_ASSET_LENGTH = 8_000_000

export function safeAssetSource(value: string | undefined | null): string | null {
  if (!value) return null
  const trimmed = value.trim()
  if (trimmed.length > MAX_ASSET_LENGTH) return null
  if (IMAGE_DATA.test(trimmed)) return trimmed
  if (ASSET_PATH.test(trimmed)) return trimmed
  if (AVATAR_ROUTE.test(trimmed)) return trimmed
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