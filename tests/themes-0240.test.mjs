/**
 * 0.26.0 Phase 5: 3 solid themes (graphite / paper / mist) + system,
 * legacy 8-theme + dark/light migration, WCAG 4.5:1 contrast, and zero
 * backdrop-filter / glow residue.
 */
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build, stop } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

const SOLID_THEMES = ["graphite", "paper", "mist"]
const LIGHT_THEMES = ["paper", "mist"]
const ALL_THEMES = ["system", ...SOLID_THEMES]

const REQUIRED_TOKENS = [
  "--bg", "--surface", "--surface-2", "--surface-3",
  "--line", "--line-strong",
  "--text", "--text-2", "--text-3", "--text-4",
  "--accent", "--accent-strong", "--accent-ink", "--accent-soft", "--accent-line",
  "--danger", "--danger-soft", "--danger-line",
  "--warn", "--warn-soft", "--warn-line",
  "--queued", "--queued-soft", "--queued-line",
  "--shadow", "--shadow-soft", "--overlay",
]

// ---- color utilities (WCAG 2.x) -------------------------------------------

function parseColor(input) {
  const text = String(input).trim()
  const func = text.match(/^rgba?\(([^)]+)\)$/i)
  if (func) {
    const parts = func[1].split(",").map((part) => parseFloat(part.trim()))
    return { rgb: [parts[0], parts[1], parts[2]], a: parts.length > 3 ? parts[3] : 1 }
  }
  const hex = text.replace("#", "")
  const full = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex
  return { rgb: [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)), a: 1 }
}

function compositeOver(color, baseRgb) {
  if (color.a >= 1) return color.rgb
  return color.rgb.map((channel, i) => channel * color.a + baseRgb[i] * (1 - color.a))
}

function luminance(rgb) {
  const linear = rgb.map((value) => {
    const channel = value / 255
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
}

function contrast(a, b) {
  const la = luminance(a)
  const lb = luminance(b)
  const hi = Math.max(la, lb)
  const lo = Math.min(la, lb)
  return (hi + 0.05) / (lo + 0.05)
}

// ---- source parsing --------------------------------------------------------

function themeBlock(css, name) {
  const match = css.match(new RegExp(`\\[data-theme="${name}"\\]\\s*\\{([\\s\\S]*?)\\}`))
  return match ? match[1] : null
}

function parseTokens(block) {
  const tokens = {}
  const re = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi
  let match
  while ((match = re.exec(block))) tokens[match[1]] = match[2].trim()
  return tokens
}

function extractPresetList(src, re) {
  const match = src.match(re)
  assert.ok(match, `expected preset list pattern: ${re}`)
  return [...match[1].matchAll(/"([^"]+)"/g)].map((item) => item[1])
}

function sorted(list) {
  return [...list].sort()
}

// ---- lifecycle -------------------------------------------------------------

let tmpRoot
let themeMod
let cssText

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), "themes-0240-"))
  const outfile = path.join(tmpRoot, "theme.mjs")
  await build({
    entryPoints: [path.join(root, "src/ui/theme.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
    logLevel: "error",
  })
  themeMod = await import(pathToFileURL(outfile).href)
  cssText = await readFile(path.join(root, "src/ui/styles/tokens.css"), "utf8")
})

after(async () => {
  await stop()
  await rm(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
})

// ---- tests -----------------------------------------------------------------

test("tokens.css defines a complete token block for each solid theme", () => {
  for (const name of SOLID_THEMES) {
    const block = themeBlock(cssText, name)
    assert.ok(block, `missing [data-theme="${name}"] block`)
    assert.match(block, /color-scheme\s*:\s*(light|dark)/, `${name} must declare color-scheme`)
    const tokens = parseTokens(block)
    for (const token of REQUIRED_TOKENS) {
      assert.ok(tokens[token], `${name} is missing ${token}`)
    }
  }
})

test("solid themes meet WCAG 4.5:1 for text / text-2 / accent-ink", () => {
  for (const name of SOLID_THEMES) {
    const tokens = parseTokens(themeBlock(cssText, name))
    const bg = parseColor(tokens["--bg"])
    const surface = compositeOver(parseColor(tokens["--surface"]), bg.rgb)
    const text = parseColor(tokens["--text"]).rgb
    const text2 = parseColor(tokens["--text-2"]).rgb
    const accent = parseColor(tokens["--accent"]).rgb
    const accentInk = parseColor(tokens["--accent-ink"]).rgb

    const textRatio = contrast(text, surface)
    const text2Ratio = contrast(text2, surface)
    const inkRatio = contrast(accentInk, accent)

    assert.ok(textRatio >= 4.5, `${name} --text contrast ${textRatio.toFixed(2)} < 4.5`)
    assert.ok(text2Ratio >= 4.5, `${name} --text-2 contrast ${text2Ratio.toFixed(2)} < 4.5`)
    assert.ok(inkRatio >= 4.5, `${name} --accent-ink contrast ${inkRatio.toFixed(2)} < 4.5`)
  }
})

test("solid themes meet WCAG 4.5:1 for --text-3 / --text-4 secondary text", () => {
  for (const name of SOLID_THEMES) {
    const tokens = parseTokens(themeBlock(cssText, name))
    const bg = parseColor(tokens["--bg"])
    const surface = compositeOver(parseColor(tokens["--surface"]), bg.rgb)
    const text3 = parseColor(tokens["--text-3"]).rgb
    const text4 = parseColor(tokens["--text-4"]).rgb

    const text3Ratio = contrast(text3, surface)
    const text4Ratio = contrast(text4, surface)

    assert.ok(text3Ratio >= 4.5, `${name} --text-3 contrast ${text3Ratio.toFixed(2)} < 4.5`)
    assert.ok(text4Ratio >= 4.5, `${name} --text-4 contrast ${text4Ratio.toFixed(2)} < 4.5`)
  }
})

test("app.ts brand icon decisions use isLightTheme in both renderHeader and applyTheme", async () => {
  const appSrc = await readFile(path.join(root, "src/ui/app.ts"), "utf8")
  assert.match(appSrc, /private renderHeader\(\): void \{[\s\S]*isLightTheme/)
  assert.match(appSrc, /private applyTheme\(\): void \{[\s\S]*isLightTheme/)
  assert.equal(/dataset\.theme\s*===\s*["']light["']/.test(appSrc), false)
})

test("isLightTheme covers exactly the two light solid presets", () => {
  assert.deepEqual(sorted(themeMod.LIGHT_THEME_PRESETS), sorted(LIGHT_THEMES))
  for (const preset of LIGHT_THEMES) {
    assert.equal(themeMod.isLightTheme(preset), true, `${preset} should be a light theme`)
  }
  for (const preset of ALL_THEMES.filter((preset) => !LIGHT_THEMES.includes(preset))) {
    assert.equal(themeMod.isLightTheme(preset), false, `${preset} should not be a light theme`)
  }
})

test("THEME_PRESETS and THEME_OPTIONS stay in sync and migrate legacy themes", async () => {
  const configSrc = await readFile(path.join(root, "src/server/config.ts"), "utf8")
  const configIds = extractPresetList(configSrc, /const THEME_PRESETS:\s*ThemePreset\[\]\s*=\s*\[([^\]]*)\]/)
  const optionIds = themeMod.THEME_OPTIONS.map((option) => option.id)

  assert.deepEqual(sorted(configIds), sorted(ALL_THEMES), "config THEME_PRESETS mismatch")
  assert.deepEqual(sorted(optionIds), sorted(ALL_THEMES), "theme THEME_OPTIONS mismatch")

  for (const legacyLight of ["light", "sand", "sakura", "parchment"]) {
    assert.equal(themeMod.migrateThemePreset(legacyLight), "paper", legacyLight)
  }
  for (const legacyDark of ["dark", "midnight", "forest", "liquid-glass", "frosted-glass", "prism"]) {
    assert.equal(themeMod.migrateThemePreset(legacyDark), "graphite", legacyDark)
  }
  assert.equal(themeMod.migrateThemePreset("unknown-theme"), "system")
})

test("0.26.0 themes ship zero backdrop-filter and include forced-colors / high-contrast hooks", () => {
  assert.equal(/backdrop-filter/i.test(cssText), false, "solid themes must not use backdrop-filter")
  assert.match(cssText, /@media\s*\(forced-colors:\s*active\)/, "missing forced-colors support")
  assert.match(cssText, /\[data-contrast="high"\]/, "missing high-contrast override")
})
