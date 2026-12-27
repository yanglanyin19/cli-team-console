/// <reference path="./assets.d.ts" />
import type { AvatarConfig, ProviderConfig, TeamConfig, TeamSnapshot } from "../shared/types.js"
import { BUILTIN_AVATAR_IDS, DEFAULT_BUILTIN_AVATAR_ID } from "../shared/avatars.js"
import { PROVIDER_CATALOG } from "../shared/providers.js"

const S="#241c17",SW="stroke-width=",SR=`stroke-linecap="round"`,SJ=`stroke-linejoin="round"`,C=(x:number,y:number,r:number,f:string,sw=2.2)=>`<circle cx="${x}" cy="${y}" r="${r}" fill="${f}" stroke="${S}" ${SW}"${sw}"/>`,E=(x:number,y:number,rx:number,ry:number,f:string,sw?:number)=>`<ellipse cx="${x}" cy="${y}" rx="${rx}" ry="${ry}" fill="${f}"${sw?` stroke="${S}" ${SW}"${sw}"`:""}/>`
function animalEars(k:string):string{
 if(k==="penguin"||k==="goose")return""
 if(k==="owl")return`<path d="M34 32 L30 14 L46 24Z M86 32 L90 14 L74 24Z" fill="url(#fur)" stroke="${S}" ${SW}"2.2"/>`
 if(k==="redpanda"||k==="beaver")return`${C(31,33,15,"url(#fur)")}${C(89,33,15,"url(#fur)")}<circle cx="31" cy="33" r="8" fill="#fecdd3" opacity=".65"/><circle cx="89" cy="33" r="8" fill="#fecdd3" opacity=".65"/>`
 return`<path d="M30 40 L23 13 L51 27Z M90 40 L97 13 L69 27Z" fill="url(#fur)" stroke="${S}" ${SW}"2.2"/><path d="M33 34 L29 20 L43 27Z M87 34 L91 20 L77 27Z" fill="#fecdd3" opacity=".6"/>`
}
function animalFace(k:string,m:string):string{
 const eye=(lx:number,rx:number,ey:number,erx:number,ery:number,hx:number,hy:number,hr:number)=>`${E(lx,ey,erx,ery,S)}${E(rx,ey,erx,ery,S)}<circle cx="${lx-hx}" cy="${ey-hy}" r="${hr}" fill="#fff"/><circle cx="${rx-hx}" cy="${ey-hy}" r="${hr}" fill="#fff"/>`
 if(k==="penguin")return`${E(60,66,38,36,"url(#fur)",2.4)}${E(60,70,28,27,m,1.6)}${eye(48,72,62,4.4,5.6,1.2,2,1.5)}<path d="M52 74 L60 84 L68 74Z" fill="${m}" stroke="${S}" ${SW}"1.8" ${SJ}/>`
 if(k==="goose")return`${E(60,64,36,34,"url(#fur)",2.4)}${eye(48,72,58,4,5.2,1.2,2,1.4)}<path d="M52 68 H68 L60 82Z" fill="${m}" stroke="${S}" ${SW}"1.8" ${SJ}/><path d="M60 82 Q54 86 50 82 M60 82 Q66 86 70 82" fill="none" stroke="${S}" ${SW}"1.4" ${SR}/>`
 if(k==="owl")return`${E(60,64,38,36,"url(#fur)",2.4)}${C(45,58,15,m,1.8)}${C(75,58,15,m,1.8)}${C(45,58,7,"url(#iris)",1.4)}${C(75,58,7,"url(#iris)",1.4)}<circle cx="43" cy="55" r="2.2" fill="#fff"/><circle cx="73" cy="55" r="2.2" fill="#fff"/><path d="M55 72 L60 80 L65 72Z" fill="${m}" stroke="${S}" ${SW}"1.8" ${SJ}/>`
 const ep=k==="redpanda"?`<g opacity=".95">${E(44,58,12,10,m)}${E(76,58,12,10,m)}</g>`:""
 const mk=k==="raccoon"?`<path d="M28 54 Q42 42 52 54 Q42 66 28 54Z M92 54 Q78 42 68 54 Q78 66 92 54Z" fill="#1e293b" opacity=".82"/>`:""
 const sp=k==="jaguar"?`<g fill="none" stroke="${S}" ${SW}"1.7" opacity=".55"><circle cx="33" cy="46" r="3"/><circle cx="42" cy="38" r="2.4"/><circle cx="84" cy="42" r="2.8"/><circle cx="91" cy="53" r="2.2"/><circle cx="38" cy="78" r="2.4"/><circle cx="84" cy="79" r="2.6"/></g>`:""
 const th=k==="beaver"?`<path d="M55 84V92H60V84ZM60 84V92H65V84Z" fill="#fffdf5" stroke="${S}" ${SW}"1.2"/>`:""
 return`${E(60,64,38,35,"url(#fur)",2.4)}${ep}${mk}${sp}${eye(45,75,58,5.4,7,1.8,2.5,1.8)}<ellipse cx="60" cy="78" rx="19" ry="13" fill="${m}" opacity=".96"/><path d="M56 73H64L60 78Z" fill="#7a4032"/><path d="M60 78Q55 84 50 80M60 78Q65 84 70 80" fill="none" stroke="${S}" ${SW}"1.8" ${SR}/>${th}<path d="M41 76L26 74M42 80L27 84M79 76L94 74M78 80L93 84" stroke="${S}" ${SW}"1" opacity=".3" ${SR}/>`
}
function animalAccessory(n:string):string{
 if(n==="headset")return`<path d="M24 58Q24 26 60 24Q96 26 96 58" fill="none" stroke="#1f2937" ${SW}"4" ${SR}/><rect x="19" y="52" width="10" height="18" rx="4" fill="#1f2937"/><rect x="91" y="52" width="10" height="18" rx="4" fill="#1f2937"/><path d="M90 68Q84 80 74 80" fill="none" stroke="#1f2937" ${SW}"3" ${SR}/>`
 if(n==="visor")return`<rect x="27" y="50" width="66" height="18" rx="9" fill="#0f172a" opacity=".82"/><rect x="31" y="53" width="58" height="8" rx="4" fill="#38bdf8" opacity=".45"/><path d="M30 59H90" stroke="#7dd3fc" ${SW}"1.4" opacity=".8"/>`
 if(n==="glasses")return`<g fill="none" stroke="#1f2937" ${SW}"2.4"><circle cx="44" cy="58" r="13"/><circle cx="76" cy="58" r="13"/><path d="M57 58H63M31 56L23 53M89 56L97 53"/></g>`
 if(n==="scarf")return`<path d="M35 91Q60 103 85 91L82 102Q60 112 38 102ZM78 99L88 112L80 114L72 102Z" fill="#ef4444" stroke="${S}" ${SW}"1.6"/>`
 if(n==="leaf")return`<path d="M60 20Q76 8 84 18Q74 32 60 26Z" fill="#22c55e" stroke="${S}" ${SW}"1.6"/><path d="M62 24Q70 18 78 18" fill="none" stroke="#166534" ${SW}"1.2"/>`
 return""
}
function animalIcon(k:string,f:[string,string,string],m:string,a:string):string{
 const[l,b,d]=f
 return`data:image/svg+xml;base64,${btoa(`<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 120 120"><defs><linearGradient id="fur" x1="0" y1="0" x2=".25" y2="1"><stop offset="0" stop-color="${l}"/><stop offset=".58" stop-color="${b}"/><stop offset="1" stop-color="${d}"/></linearGradient><radialGradient id="iris" cx=".4" cy=".32" r=".8"><stop offset="0" stop-color="#fef3c7"/><stop offset=".4" stop-color="${b}"/><stop offset="1" stop-color="${S}"/></radialGradient></defs><g>${animalEars(k)}${animalFace(k,m)}${animalAccessory(a)}</g></svg>`)}`
}

export const BUILTIN_CATS: Record<string, string> = Object.fromEntries(
  ([
    ["claude", "cat", ["#fde2d1", "#d97757", "#9a3412"], "#fff3ec", "glasses"],
    ["doubao", "redpanda", ["#ffd6cc", "#e05252", "#9f1239"], "#ffe9e4", "none"],
    ["antigravity", "jaguar", ["#dbeafe", "#4285f4", "#1e3a8a"], "#eff6ff", "visor"],
    ["codex", "cat", ["#d1fae5", "#10a37f", "#065f46"], "#ecfdf5", "visor"],
    ["codebuddy", "cat", ["#dbeafe", "#2563eb", "#1e3a8a"], "#eff6ff", "headset"],
    ["qwen", "cat", ["#e0e7ff", "#615ced", "#3730a3"], "#eef2ff", "glasses"],
    ["kimi", "cat", ["#ede9fe", "#8b5cf6", "#5b21b6"], "#f5f3ff", "none"],
    ["stepcode", "cat", ["#ccfbf1", "#14b8a6", "#115e59"], "#f0fdfa", "scarf"],
    ["opencode", "cat", ["#e2e8f0", "#64748b", "#334155"], "#f8fafc", "headset"],
    ["minimax", "redpanda", ["#ffd6cc", "#f23f5d", "#9f1239"], "#ffe9e4", "headset"],
    ["mimo", "fox", ["#ffd9a8", "#ff6900", "#b33c00"], "#fff4e0", "glasses"],
    ["aider", "beaver", ["#e7c9a4", "#a16207", "#713f12"], "#f5e6cf", "none"],
    ["copilot", "penguin", ["#e2e8f0", "#475569", "#1e293b"], "#f8fafc", "headset"],
    ["goose", "goose", ["#ffffff", "#e2e8f0", "#94a3b8"], "#fbbf24", "scarf"],
    ["droid", "raccoon", ["#e2e8f0", "#64748b", "#334155"], "#e2e8f0", "visor"],
    ["cline", "squirrel", ["#fde68a", "#10b981", "#047857"], "#ecfdf5", "leaf"],
    ["qoder", "owl", ["#d9fbe5", "#27bd51", "#166534"], "#f0fdf4", "glasses"],
  ] as const).map(([id, k, f, m, a]) => [id, animalIcon(k, [f[0], f[1], f[2]], m, a)]),
)

export const GENERIC_CAT = animalIcon("cat", ["#e5e7eb", "#9ca3af", "#4b5563"], "#f9fafb", "none")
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