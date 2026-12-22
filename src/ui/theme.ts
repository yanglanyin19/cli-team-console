import type { TeamConfig, ThemePreset } from "../shared/types.js"

export interface ThemeOption {
  id: ThemePreset
  label: string
  hint: string
}

export const THEME_OPTIONS: ThemeOption[] = [
  { id: "system", label: "跟随系统", hint: "使用宿主或系统明暗主题" },
  { id: "dark", label: "石墨黑", hint: "默认深色" },
  { id: "light", label: "暖白", hint: "默认浅色" },
  { id: "midnight", label: "深海蓝", hint: "深蓝底 + 青色强调" },
  { id: "forest", label: "森林绿", hint: "深绿底 + 琥珀强调" },
  { id: "sand", label: "沙丘", hint: "暖沙浅色" },
  { id: "sakura", label: "樱花", hint: "浅粉底 + 玫红强调" },
  { id: "liquid-glass", label: "液态玻璃", hint: "通透冰青深空玻璃感" },
  { id: "frosted-glass", label: "磨砂玻璃", hint: "克制哑光雾面深色" },
  { id: "parchment", label: "羊皮纸", hint: "温润典籍暖米浅色" },
  { id: "prism", label: "棱镜暗曜", hint: "极暗底色与细微棱镜边光" },
]

/** 浅色基底主题：自定义 backgroundColor / surfaceColor 的 color-mix 方向据此判断。 */
export const LIGHT_THEME_PRESETS: ThemePreset[] = ["light", "sand", "sakura", "parchment"]

export function isLightTheme(preset: ThemePreset): boolean {
  return LIGHT_THEME_PRESETS.includes(preset)
}

function luminance(hex: string): number {
  const value = hex.replace("#", "")
  const full = value.length === 3 ? value.split("").map((char) => char + char).join("") : value
  const channels = [0, 2, 4].map((offset) => parseInt(full.slice(offset, offset + 2), 16) / 255)
  const linear = channels.map((channel) => (channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4))
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
}

export function resolveTheme(config: TeamConfig | null | undefined, hostTheme: "light" | "dark" | null, prefersLight: boolean): Exclude<ThemePreset, "system"> {
  const preset = config?.appearance.theme ?? "system"
  if (preset !== "system") return preset
  return hostTheme ?? (prefersLight ? "light" : "dark")
}

export function applyTheme(config: TeamConfig | null | undefined, hostTheme: "light" | "dark" | null, prefersLight: boolean): void {
  const root = document.documentElement
  const resolved = resolveTheme(config, hostTheme, prefersLight)
  root.dataset.theme = resolved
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