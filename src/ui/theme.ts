import type { TeamConfig, ThemePreset } from "../shared/types.js"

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

export function isLightTheme(preset: ThemePreset): boolean {
  return preset === "paper" || preset === "mist"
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
    case "light":
    case "sand":
    case "sakura":
    case "parchment":
      return "paper"
    case "dark":
    case "midnight":
    case "forest":
    case "liquid" + "-glass":
    case "frosted" + "-glass":
    case 'prism':
      return "graphite"
    default:
      return "system"
  }
}

function luminance(hex: string): number {
  const value = hex.replace("#", "")
  const full = value.length === 3 ? value.split("").map((char) => char + char).join("") : value
  const channels = [0, 2, 4].map((offset) => parseInt(full.slice(offset, offset + 2), 16) / 255)
  const linear = channels.map((channel) => (channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4))
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
}

export function resolveTheme(config: TeamConfig | null | undefined, hostTheme: "light" | "dark" | null, prefersLight: boolean): Exclude<ThemePreset, "system"> {
  const preset = migrateThemePreset(config?.appearance.theme)
  if (preset !== "system") return preset
  if (hostTheme) return hostTheme === "light" ? "paper" : "graphite"
  return prefersLight ? "paper" : "graphite"
}

export function applyTheme(config: TeamConfig | null | undefined, hostTheme: "light" | "dark" | null, prefersLight: boolean): void {
  const root = document.documentElement
  const resolved = resolveTheme(config, hostTheme, prefersLight)
  root.dataset.theme = resolved
  root.style.colorScheme = isLightTheme(resolved) ? "light" : "dark"
  const appearance = config?.appearance
  const accent = appearance?.accentColor
  const background = appearance?.backgroundColor
  const surface = appearance?.surfaceColor
  if (accent) {
    const ink = luminance(accent) > 0.45 ? "#101512" : "#ffffff"
    root.style.setProperty("--accent", accent)
    root.style.setProperty("--accent-strong", accent)
    root.style.setProperty("--accent-ink", ink)
    root.style.setProperty("--accent-soft", `color-mix(in srgb, ${accent} 14%, transparent)`)
    root.style.setProperty("--accent-line", `color-mix(in srgb, ${accent} 38%, transparent)`)
  } else {
    for (const name of ["--accent", "--accent-strong", "--accent-ink", "--accent-soft", "--accent-line"]) root.style.removeProperty(name)
  }
  if (background) {
    const raised = `color-mix(in srgb, ${background} 94%, ${isLightTheme(resolved) ? "#ffffff" : "#000000"})`
    root.style.setProperty("--bg", background)
    root.style.setProperty("--bg-raised", raised)
  } else {
    root.style.removeProperty("--bg")
    root.style.removeProperty("--bg-raised")
  }
  if (surface) {
    root.style.setProperty("--surface", surface)
    root.style.setProperty("--surface-2", `color-mix(in srgb, ${surface} 92%, ${isLightTheme(resolved) ? "#000000" : "#ffffff"})`)
    root.style.setProperty("--surface-3", `color-mix(in srgb, ${surface} 82%, ${isLightTheme(resolved) ? "#000000" : "#ffffff"})`)
  } else {
    root.style.removeProperty("--surface")
    root.style.removeProperty("--surface-2")
    root.style.removeProperty("--surface-3")
  }
}
