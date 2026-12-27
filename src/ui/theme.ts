import type {
  AccentPreset,
  AppearanceMaterial,
  AppearancePalette,
  TeamConfig,
  ThemePreset,
} from "../shared/types.js"

export interface ThemeOption {
  id: ThemePreset
  label: string
  hint: string
}

export const THEME_OPTIONS: ThemeOption[] = [
  { id: "system", label: "跟随系统", hint: "自动匹配石墨暗色或暖白纸色" },
  { id: "graphite", label: "石墨暗色", hint: "低饱和深灰实色分层，专注代码与流程" },
  { id: "paper", label: "暖白纸色", hint: "柔和暖白底，适合长时间阅读" },
  { id: "mist", label: "冷白雾色", hint: "清冷浅灰蓝分层，边界更清爽" },
]

/** 浅色基底主题：自定义 backgroundColor / surfaceColor 的 color-mix 方向据此判断。 */
export const LIGHT_THEME_PRESETS: ThemePreset[] = ["paper", "mist"]
export const LIGHT_PALETTES: AppearancePalette[] = ["crystal", "alabaster"]

export interface MaterialOption {
  id: AppearanceMaterial
  label: string
  hint: string
}

export const MATERIAL_OPTIONS: MaterialOption[] = [
  { id: "obsidian-prism", label: "黑曜棱镜", hint: "默认光学玻璃，带棱镜高光与适度模糊" },
  { id: "liquid-glass", label: "液态玻璃", hint: "更强饱和度与通透层次" },
  { id: "frosted-glass", label: "磨砂玻璃", hint: "细密点阵磨砂质感，克制模糊" },
  { id: "solid", label: "实色", hint: "零模糊最低开销，兼容低端设备" },
]

export interface PaletteOption {
  id: AppearancePalette
  label: string
  hint: string
}

export const PALETTE_OPTIONS: PaletteOption[] = [
  { id: "obsidian", label: "黑曜", hint: "中性冷黑，高对比暗色" },
  { id: "warm", label: "暖炭", hint: "微暖炭黑，柔和低眩光" },
  { id: "crystal", label: "水晶", hint: "清冷浅灰蓝亮色" },
  { id: "alabaster", label: "暖雪花石膏", hint: "柔和暖白亮色" },
]

export interface AccentPresetOption {
  id: Exclude<AccentPreset, "custom">
  label: string
  hint: string
  accent: string
  accent2: string
  accent3: string
}

export const ACCENT_PRESETS: AccentPresetOption[] = [
  { id: "cobalt", label: "钴蓝", hint: "经典靛蓝强调色", accent: "#7c8cff", accent2: "#38bdf8", accent3: "#c084fc" },
  { id: "cyan", label: "青蓝", hint: "清爽青蓝强调色", accent: "#22d3ee", accent2: "#60a5fa", accent3: "#34d399" },
  { id: "amber", label: "琥珀", hint: "温润琥珀强调色", accent: "#fbbf24", accent2: "#fb923c", accent3: "#f472b6" },
  { id: "emerald", label: "翡翠", hint: "沉稳翡翠强调色", accent: "#34d399", accent2: "#2dd4bf", accent3: "#a3e635" },
  { id: "iris", label: "鸢尾", hint: "柔和鸢尾紫强调色", accent: "#a78bfa", accent2: "#818cf8", accent3: "#f0abfc" },
]

const DEFAULT_MATERIAL: AppearanceMaterial = "obsidian-prism"
const DEFAULT_ACCENT: AccentPresetOption = ACCENT_PRESETS[0]
const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i

export function isLightTheme(preset: ThemePreset | AppearancePalette | string): boolean {
  return preset === "crystal" || preset === "alabaster" || preset === "paper" || preset === "mist"
}

/** Map legacy persisted presets to the 3 solid themes + system without losing light/dark intent. */
export function migrateThemePreset(raw: unknown): ThemePreset {
  if (typeof raw !== "string") return "system"
  switch (raw) {
    case "system":
    case "graphite":
    case "paper":
    case "mist":
      return raw
    case "obsidian":
    case "warm":
      return "graphite"
    case "crystal":
      return "mist"
    case "alabaster":
      return "paper"
    case "light":
    case "sand":
    case "sakura":
    case "parchment":
      return "paper"
    case "dark":
    case "midnight":
    case "forest":
      return "graphite"
    default:
      // Material-only legacy names are handled by the material/palette dimensions.
      return "system"
  }
}

function isPalette(value: unknown): value is AppearancePalette {
  return value === "obsidian" || value === "warm" || value === "crystal" || value === "alabaster"
}

function isMaterial(value: unknown): value is AppearanceMaterial {
  return value === "obsidian-prism" || value === "liquid-glass" || value === "frosted-glass" || value === "solid"
}

function paletteToThemeAlias(palette: AppearancePalette): Exclude<ThemePreset, "system"> {
  if (palette === "crystal") return "mist"
  if (palette === "alabaster") return "paper"
  return "graphite"
}

export function resolvePalette(
  config: TeamConfig | null | undefined,
  hostTheme: "light" | "dark" | null,
  prefersLight: boolean,
): AppearancePalette {
  const appearance = config?.appearance
  const palette = appearance?.palette
  // Palette is the canonical dimension; when absent, legacy theme values still stay compatible.
  if (isPalette(palette)) return palette
  const theme = appearance?.theme as string | undefined
  if (!palette) {
    if (theme === "graphite" || theme === "dark" || theme === "midnight" || theme === "forest") return "obsidian"
    if (theme === "paper" || theme === "light" || theme === "sand" || theme === "sakura" || theme === "parchment") return "alabaster"
    if (theme === "mist") return "crystal"
    if (theme === "obsidian" || theme === "warm") return theme
    if (theme === "crystal" || theme === "alabaster") return theme
  }
  const wantsLight = hostTheme ? hostTheme === "light" : prefersLight
  return wantsLight ? "alabaster" : "obsidian"
}

export function resolveMaterial(
  config: TeamConfig | null | undefined,
  overrideMaterial?: AppearanceMaterial | null,
): AppearanceMaterial {
  if (isMaterial(overrideMaterial)) return overrideMaterial
  const appearance = config?.appearance
  if (isMaterial(appearance?.material)) return appearance!.material
  const legacyTheme = appearance?.theme as string | undefined
  if (legacyTheme === "liquid-glass") return "liquid-glass"
  if (legacyTheme === "frosted-glass") return "frosted-glass"
  if (legacyTheme === "obsidian-prism" || legacyTheme === "prism") return "obsidian-prism"
  if (legacyTheme === "solid") return "solid"
  return DEFAULT_MATERIAL
}

export function resolveTheme(
  config: TeamConfig | null | undefined,
  hostTheme: "light" | "dark" | null,
  prefersLight: boolean,
): Exclude<ThemePreset, "system"> {
  return paletteToThemeAlias(resolvePalette(config, hostTheme, prefersLight))
}

/** Convert 3/6-digit hex to an "r g b" triplet for rgb(var(--aurora-*-rgb) / alpha). */
export function hexToRgbTriplet(hex: string): string {
  const raw = hex.trim().replace(/^#/, "")
  const full = raw.length === 3 ? raw.split("").map((c) => c + c).join("") : raw
  if (!/^[0-9a-f]{6}$/i.test(full)) return ""
  return [0, 2, 4].map((offset) => parseInt(full.slice(offset, offset + 2), 16)).join(" ")
}

export function luminance(hex: string): number {
  const value = hex.replace("#", "")
  const full = value.length === 3 ? value.split("").map((char) => char + char).join("") : value
  const channels = [0, 2, 4].map((offset) => parseInt(full.slice(offset, offset + 2), 16) / 255)
  const linear = channels.map((channel) => (channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4))
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
}

function normalizeHex(value: unknown): string {
  return typeof value === "string" && HEX_COLOR.test(value.trim()) ? value.trim() : ""
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback
}

function resolveAccent(appearance: Partial<TeamConfig["appearance"]> | undefined): {
  id: AccentPreset
  accent: string
  accent2: string
  accent3: string
} {
  const presetId = appearance?.accentPreset
  const preset = ACCENT_PRESETS.find((option) => option.id === presetId)
  const customHex = normalizeHex(appearance?.customAccentHex) || normalizeHex(appearance?.accentColor)
  if (presetId === "custom" || (!preset && customHex)) {
    if (customHex) {
      return {
        id: "custom",
        accent: customHex,
        accent2: `color-mix(in srgb, ${customHex} 58%, #22d3ee)`,
        accent3: `color-mix(in srgb, ${customHex} 58%, #c084fc)`,
      }
    }
  }
  const chosen = preset ?? DEFAULT_ACCENT
  return { id: chosen.id, accent: chosen.accent, accent2: chosen.accent2, accent3: chosen.accent3 }
}

export function applyTheme(
  config: TeamConfig | null | undefined,
  hostTheme: "light" | "dark" | null,
  prefersLight: boolean,
  overrideMaterial?: AppearanceMaterial | null,
): void {
  const root = document.documentElement
  const appearance = config?.appearance
  const palette = resolvePalette(config, hostTheme, prefersLight)
  const material = resolveMaterial(config, overrideMaterial)
  root.dataset.material = material
  root.dataset.palette = palette
  root.dataset.theme = paletteToThemeAlias(palette)
  root.style.colorScheme = isLightTheme(palette) ? "light" : "dark"

  const resolvedAccent = resolveAccent(appearance)
  const { accent, accent2, accent3, id } = resolvedAccent
  root.dataset.accent = id
  const ink = luminance(accent) > 0.18 ? "#101512" : "#ffffff"
  root.style.setProperty("--accent", accent)
  root.style.setProperty("--accent-strong", accent)
  root.style.setProperty("--accent-2", accent2)
  root.style.setProperty("--accent-3", accent3)
  root.style.setProperty("--accent-ink", ink)
  root.style.setProperty("--accent-soft", `color-mix(in srgb, ${accent} 14%, transparent)`)
  root.style.setProperty("--accent-line", `color-mix(in srgb, ${accent} 38%, transparent)`)
  const triplet = (value: string, fallback: string): string => hexToRgbTriplet(value) || fallback
  root.style.setProperty("--aurora-1-rgb", triplet(accent, "124 140 255"))
  root.style.setProperty("--aurora-2-rgb", triplet(id === "custom" ? "" : accent2, "56 189 248"))
  root.style.setProperty("--aurora-3-rgb", triplet(id === "custom" ? "" : accent3, "192 132 252"))
  root.style.setProperty("--aurora-opacity", material === "solid" ? "0" : palette === "obsidian" ? "0.45" : "0.4")

  const blur = clampNumber(appearance?.glassBlur, 8, 42, 24)
  const prism = clampNumber(appearance?.prismIntensity, 0, 1, 0.85)
  root.style.setProperty("--glass-blur", `${blur}px`)
  root.style.setProperty("--prism-intensity", String(prism))

  const background = appearance?.backgroundColor
  const surface = appearance?.surfaceColor
  const light = isLightTheme(palette)
  if (background) {
    const raised = `color-mix(in srgb, ${background} 94%, ${light ? "#ffffff" : "#000000"})`
    root.style.setProperty("--bg", background)
    root.style.setProperty("--bg-raised", raised)
  } else {
    root.style.removeProperty("--bg")
    root.style.removeProperty("--bg-raised")
  }
  if (surface) {
    root.style.setProperty("--surface", surface)
    root.style.setProperty("--surface-2", `color-mix(in srgb, ${surface} 92%, ${light ? "#000000" : "#ffffff"})`)
    root.style.setProperty("--surface-3", `color-mix(in srgb, ${surface} 82%, ${light ? "#000000" : "#ffffff"})`)
  } else {
    root.style.removeProperty("--surface")
    root.style.removeProperty("--surface-2")
    root.style.removeProperty("--surface-3")
  }
}
