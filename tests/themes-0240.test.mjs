/**
 * 0.27.0 four-palette x four-material orthogonal optical contract:
 * 4 palettes (obsidian / warm / crystal / alabaster), 4 materials
 * (obsidian-prism / liquid-glass / frosted-glass / solid), WCAG 4.5:1 text
 * contrast (SPEC-FIX-04), luminance threshold > 0.18, zero data:image /
 * Web Storage residue, and optical backdrop-filter scoped to quota nodes.
 */
import assert from "node:assert/strict"
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build, stop } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

const PALETTES = ["obsidian", "warm", "crystal", "alabaster"]
const LIGHT_PALETTES = ["crystal", "alabaster"]
const MATERIALS = ["obsidian-prism", "liquid-glass", "frosted-glass", "solid"]
const OPTICAL_MATERIALS = ["obsidian-prism", "liquid-glass", "frosted-glass"]
const SOLID_THEMES = ["graphite", "paper", "mist"]
const LIGHT_THEMES = ["paper", "mist"]
const ALL_THEMES = ["system", ...SOLID_THEMES]

const PALETTE_TOKENS = [
  "--bg-rail", "--bg-canvas", "--surface-rgb", "--surface-raised-rgb",
  "--ink-1", "--ink-2", "--ink-3",
  "--hairline", "--hairline-strong", "--specular",
  "--overlay", "--shadow-deep", "--ok", "--warn", "--danger",
]

const MATERIAL_TOKENS = [
  "--mat-blur", "--mat-card-bg", "--mat-composer-bg", "--mat-header-bg", "--mat-shadow",
]

// layout.css optical quota comment: only topbar / floating composer / expanded flow drawer / active popover.
const ALLOWED_OPTICAL_TARGETS = [".topbar", ".chat-composer", ".flow-drawer", ".avatar-popover"]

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

function parseTriplet(input) {
  return String(input).split(",").map((part) => Number.parseFloat(part.trim()))
}

function rgbLabel(rgb) {
  return `rgb(${rgb.map((n) => Math.round(n)).join(", ")})`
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

function blockBySelector(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const match = css.match(new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\}`))
  return match ? match[1] : null
}

function paletteBlock(css, name) {
  return blockBySelector(css, `[data-palette="${name}"]`)
}

function materialBlock(css, name) {
  return blockBySelector(css, `[data-material="${name}"]`)
}

function parseTokens(block) {
  const tokens = {}
  const re = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi
  let match
  while ((match = re.exec(block || ""))) tokens[match[1]] = match[2].trim()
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

function paletteSurfaces(tokens) {
  const canvas = parseColor(tokens["--bg-canvas"]).rgb
  const rail = parseColor(tokens["--bg-rail"]).rgb
  return {
    "bg-canvas (--bg)": canvas,
    "bg-rail (--bg-raised)": rail,
    "surface (--surface card)": parseTriplet(tokens["--surface-rgb"]),
    "surface-raised (--surface-2 card)": parseTriplet(tokens["--surface-raised-rgb"]),
  }
}

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, "")
}

/** Resolve palette tokens: palette block first, then :root bridge, then default accent block. */
function paletteTokenReader(css, paletteName) {
  const rootTokens = parseTokens(css.match(/(?:^|\n):root\s*\{([\s\S]*?)\}/)?.[1] || "")
  const accentTokens = parseTokens(css.match(/\[data-accent="cobalt"\][^{]*\{([\s\S]*?)\}/)?.[1] || "")
  const paletteTokens = parseTokens(paletteBlock(css, paletteName))
  const read = (token) => paletteTokens[token] ?? rootTokens[token] ?? accentTokens[token]
  const resolve = (token, depth = 0) => {
    if (depth > 8) throw new Error(`circular CSS token reference: ${token}`)
    const raw = read(token)
    if (raw === undefined) return undefined
    const ref = raw.trim().match(/^var\((--[a-z0-9-]+)\)$/i)
    return ref ? resolve(ref[1], depth + 1) : raw.trim()
  }
  return { read, resolve }
}

/** Parse a token paint value (hex/rgb/rgba, var(), or color-mix(in srgb, <color> N%, transparent)). */
function parsePaint(value, resolve, depth = 0) {
  if (depth > 8) throw new Error(`circular paint reference: ${value}`)
  const text = String(value).trim()
  const ref = text.match(/^var\((--[a-z0-9-]+)\)$/i)
  if (ref) {
    const resolved = resolve(ref[1])
    assert.ok(resolved !== undefined, `unresolved CSS token ${ref[1]}`)
    return parsePaint(resolved, resolve, depth + 1)
  }
  const mix = text.match(/^color-mix\(\s*in\s+srgb\s*,\s*(.+?)\s+([\d.]+)%\s*,\s*transparent\s*\)$/i)
  if (mix) {
    const base = parsePaint(mix[1], resolve, depth + 1)
    return { rgb: base.rgb, a: base.a * (Number.parseFloat(mix[2]) / 100) }
  }
  return parseColor(text)
}

function leafRules(css, fileName) {
  const clean = stripCssComments(css)
  const rules = []
  const re = /([^{}]+)\{([^{}]*)\}/g
  let match
  while ((match = re.exec(clean))) {
    const rawSelector = match[1]
    const selector = rawSelector.trim()
    if (!selector || selector.startsWith("@")) continue
    const offset = match.index + (rawSelector.length - rawSelector.trimStart().length)
    const line = clean.slice(0, offset).split("\n").length
    const declarations = match[2]
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const idx = part.indexOf(":")
        return idx < 0 ? null : [part.slice(0, idx).trim().toLowerCase(), part.slice(idx + 1).trim()]
      })
      .filter(Boolean)
    rules.push({ selector, body: match[2], declarations, fileName, line })
  }
  return rules
}

function isOpticalScopedBranch(branch) {
  const text = branch.trim()
  const guard = text.match(/^\[data-material\]:not\(\[data-material="solid"\]\)\s+(.+)$/) ||
    text.match(/^\[data-material="(?:obsidian-prism|liquid-glass|frosted-glass)"\]\s+(.+)$/)
  if (!guard) return false
  const target = guard[1].trim()
  if (target.includes("*")) return false
  return ALLOWED_OPTICAL_TARGETS.some(
    (cls) => target === cls || target.startsWith(`${cls}.`) || target.startsWith(`${cls}[`),
  )
}

// ---- lifecycle -------------------------------------------------------------

let tmpRoot
let themeMod
let cssText
let styleFiles = {}
let allRules = []
let themeSrc = ""
let opticalGuardSrc = ""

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
  const stylesDir = path.join(root, "src/ui/styles")
  const names = (await readdir(stylesDir)).filter((name) => name.endsWith(".css")).sort()
  for (const name of names) {
    styleFiles[name] = await readFile(path.join(stylesDir, name), "utf8")
  }
  allRules = Object.entries(styleFiles).flatMap(([name, css]) => leafRules(css, name))
  themeSrc = await readFile(path.join(root, "src/ui/theme.ts"), "utf8")
  opticalGuardSrc = await readFile(path.join(root, "src/ui/optical-guard.ts"), "utf8")
})

after(async () => {
  await stop()
  await rm(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
})

// ---- tests -----------------------------------------------------------------

test("tokens.css defines complete tokens for all 4 palettes, 4 materials and semantic bridges", () => {
  for (const name of PALETTES) {
    const block = paletteBlock(cssText, name)
    assert.ok(block, `missing [data-palette="${name}"] block`)
    const expectedScheme = LIGHT_PALETTES.includes(name) ? "light" : "dark"
    assert.match(block, new RegExp(`color-scheme\\s*:\\s*${expectedScheme}`), `${name} color-scheme`)
    const tokens = parseTokens(block)
    for (const token of PALETTE_TOKENS) {
      assert.ok(tokens[token], `${name} is missing ${token}`)
    }
  }

  const rootTokens = parseTokens(cssText.match(/(?:^|\n):root\s*\{([\s\S]*?)\}/)?.[1] || "")
  for (const token of ["--bg", "--surface", "--surface-2", "--surface-3", "--text", "--text-2", "--text-3", "--text-4", "--accent", "--accent-ink", "--glass-blur", "--prism-intensity"]) {
    assert.ok(rootTokens[token], `:root bridge is missing ${token}`)
  }

  for (const name of MATERIALS) {
    const block = materialBlock(cssText, name)
    assert.ok(block, `missing [data-material="${name}"] block`)
    const tokens = parseTokens(block)
    for (const token of MATERIAL_TOKENS) {
      assert.ok(tokens[token], `material ${name} is missing ${token}`)
    }
  }
  assert.match(materialBlock(cssText, "solid"), /--mat-blur\s*:\s*none/)
  assert.ok(OPTICAL_MATERIALS.every((name) => !/^\s*none\s*$/.test(parseTokens(materialBlock(cssText, name))["--mat-blur"])))
})

test("SPEC-FIX-04: all 4 palettes ink-1/2/3 meet WCAG 4.5:1 on backgrounds and card surfaces", () => {
  const violations = []
  for (const name of PALETTES) {
    const tokens = parseTokens(paletteBlock(cssText, name))
    const surfaces = paletteSurfaces(tokens)
    for (const [inkToken, role] of [["--ink-1", "primary"], ["--ink-2", "secondary"], ["--ink-3", "tertiary"]]) {
      const ink = parseColor(tokens[inkToken]).rgb
      for (const [surfaceLabel, surfaceRgb] of Object.entries(surfaces)) {
        const ratio = contrast(ink, surfaceRgb)
        if (ratio < 4.5) {
          violations.push(
            `${name} ${role} ${inkToken} (${tokens[inkToken]}) on ${surfaceLabel} ${rgbLabel(surfaceRgb)} = ${ratio.toFixed(2)}:1 (< 4.5:1)`,
          )
        }
      }
    }
  }
  assert.deepEqual(violations, [], `SPEC-FIX-04 contrast violations (${violations.length}):\n  ${violations.join("\n  ")}`)
})

test("SPEC-FIX-04: crystal and alabaster --ink-3 explicitly meet WCAG 4.5:1 on backgrounds and cards", () => {
  const violations = []
  for (const name of ["crystal", "alabaster"]) {
    const tokens = parseTokens(paletteBlock(cssText, name))
    const ink = parseColor(tokens["--ink-3"]).rgb
    for (const [surfaceLabel, surfaceRgb] of Object.entries(paletteSurfaces(tokens))) {
      const ratio = contrast(ink, surfaceRgb)
      if (ratio < 4.5) {
        violations.push(`${name} --ink-3 (${tokens["--ink-3"]}) on ${surfaceLabel} ${rgbLabel(surfaceRgb)} = ${ratio.toFixed(2)}:1 (< 4.5:1)`)
      }
    }
  }
  assert.deepEqual(violations, [], `SPEC-FIX-04 --ink-3 violations:\n  ${violations.join("\n  ")}`)
})

test("WCAG AA matrix: --ok-ink / --warn-ink / --danger-ink on *-soft composites >= 4.5:1 and accent on accent-soft >= 3:1", () => {
  const violations = []
  for (const name of PALETTES) {
    const tokens = paletteTokenReader(cssText, name)
    const surfaces = {
      "--bg-canvas": parseColor(tokens.resolve("--bg-canvas")).rgb,
      "--surface": parseTriplet(tokens.resolve("--surface-rgb")),
      "--bg-rail": parseColor(tokens.resolve("--bg-rail")).rgb,
    }
    for (const [role, inkToken, softCandidates] of [
      ["ok", "--ok-ink", ["--ok-soft", "--success-soft"]],
      ["warn", "--warn-ink", ["--warn-soft"]],
      ["danger", "--danger-ink", ["--danger-soft"]],
    ]) {
      const inkRaw = tokens.resolve(inkToken)
      if (inkRaw === undefined) {
        violations.push(`${name} is missing semantic text token ${inkToken} (role ${role})`)
        continue
      }
      const ink = parseColor(inkRaw).rgb
      const softToken = softCandidates.find((candidate) => tokens.read(candidate) !== undefined)
      if (!softToken) {
        violations.push(`${name} is missing soft background token ${softCandidates[0]} (role ${role})`)
        continue
      }
      const softPaint = parsePaint(tokens.read(softToken), tokens.resolve)
      for (const [surfaceLabel, surfaceRgb] of Object.entries(surfaces)) {
        const softBg = compositeOver(softPaint, surfaceRgb)
        const ratio = contrast(ink, softBg)
        if (ratio < 4.5) {
          violations.push(
            `${name} ${inkToken} (${inkRaw}) on ${softToken} over ${surfaceLabel} ${rgbLabel(softBg)} = ${ratio.toFixed(2)}:1 (< 4.5:1)`,
          )
        }
      }
    }
    const accentRaw = tokens.resolve("--accent")
    const accentSoftRaw = tokens.read("--accent-soft")
    if (accentRaw === undefined || accentSoftRaw === undefined) {
      violations.push(`${name} is missing --accent (${accentRaw === undefined ? "missing" : accentRaw}) or --accent-soft`)
      continue
    }
    const accent = parseColor(accentRaw).rgb
    const accentSoft = parsePaint(accentSoftRaw, tokens.resolve)
    for (const [surfaceLabel, surfaceRgb] of Object.entries(surfaces)) {
      const softBg = compositeOver(accentSoft, surfaceRgb)
      const ratio = contrast(accent, softBg)
      if (ratio < 3) {
        violations.push(
          `${name} --accent (${accentRaw}) on --accent-soft over ${surfaceLabel} ${rgbLabel(softBg)} = ${ratio.toFixed(2)}:1 (< 3:1 non-text contrast for bordered accent chips)`,
        )
      }
    }
  }
  assert.deepEqual(violations, [], `soft-background contrast matrix violations (${violations.length}):\n  ${violations.join("\n  ")}`)
})

test("accent preset --accent / --accent-ink pairs in tokens.css meet WCAG 4.5:1", () => {
  for (const option of themeMod.ACCENT_PRESETS) {
    const block = cssText.match(new RegExp(`\\[data-accent="${option.id}"\\][^\\{]*\\{([\\s\\S]*?)\\}`))?.[1] || ""
    const tokens = parseTokens(block)
    const accent = tokens["--accent"] || option.accent
    const ink = tokens["--accent-ink"] || rootTokensAccentInk(cssText)
    const ratio = contrast(parseColor(ink).rgb, parseColor(accent).rgb)
    assert.ok(ratio >= 4.5, `accent ${option.id} --accent-ink on --accent ratio ${ratio.toFixed(2)} < 4.5`)
  }
})

function rootTokensAccentInk(css) {
  return parseTokens(css.match(/(?:^|\n):root\s*\{([\s\S]*?)\}/)?.[1] || "")["--accent-ink"]
}

test("theme.ts uses luminance > 0.18 (not 0.45) and writes data-material / data-palette / data-accent / data-theme", async () => {
  assert.match(themeSrc, /luminance\(accent\)\s*>\s*0\.18\b/, "expected luminance(accent) > 0.18 threshold")
  assert.doesNotMatch(themeSrc, /luminance\(accent\)\s*>\s*0\.45\b/, "0.45 threshold must be removed")
  for (const prop of ["material", "palette", "accent", "theme"]) {
    assert.match(themeSrc, new RegExp(`dataset\\.${prop}\\s*=`), `theme.ts must write dataset.${prop}`)
  }

  // Runtime check with a minimal document stub (no browser / host required).
  const props = new Map()
  const removed = []
  const rootEl = {
    dataset: {},
    style: {
      setProperty(key, value) { props.set(key, value) },
      removeProperty(key) { props.delete(key); removed.push(key) },
    },
    colorScheme: "",
  }
  const prevDocument = globalThis.document
  globalThis.document = { documentElement: rootEl }
  try {
    const config = themeModConfig({ palette: "crystal", material: "liquid-glass", accentPreset: "custom", customAccentHex: "#777777" })
    themeMod.applyTheme(config, null, false)
    assert.equal(rootEl.dataset.material, "liquid-glass")
    assert.equal(rootEl.dataset.palette, "crystal")
    assert.equal(rootEl.dataset.accent, "custom")
    assert.equal(rootEl.dataset.theme, "mist")
    assert.equal(rootEl.style.colorScheme, "light")
    assert.equal(props.get("--glass-blur"), "24px")
    assert.equal(props.get("--prism-intensity"), "0.85")
    assert.ok(themeMod.luminance("#777777") > 0.18 && themeMod.luminance("#777777") < 0.45)
    assert.equal(props.get("--accent-ink"), "#101512", "luminance between 0.18 and 0.45 must use dark ink")

    themeMod.applyTheme(themeModConfig({ palette: "obsidian", material: "solid", accentPreset: "custom", customAccentHex: "#757575" }), null, false)
    assert.equal(rootEl.dataset.material, "solid")
    assert.equal(rootEl.dataset.palette, "obsidian")
    assert.equal(rootEl.dataset.theme, "graphite")
    assert.ok(themeMod.luminance("#757575") <= 0.18)
    assert.equal(props.get("--accent-ink"), "#ffffff", "luminance <= 0.18 must use white ink")
  } finally {
    if (prevDocument === undefined) delete globalThis.document
    else globalThis.document = prevDocument
  }
})

function themeModConfig(appearance) {
  return { appearance: { catAssets: {}, theme: "system", accentColor: "", backgroundColor: "", surfaceColor: "", customAccentHex: "", glassBlur: 24, prismIntensity: 0.85, accentPreset: "cobalt", ...appearance } }
}

test("PALETTE_OPTIONS / MATERIAL_OPTIONS / LIGHT_PALETTES and isLightTheme cover 4x4 matrix", () => {
  assert.deepEqual(themeMod.PALETTE_OPTIONS.map((option) => option.id), PALETTES)
  assert.deepEqual(themeMod.MATERIAL_OPTIONS.map((option) => option.id), MATERIALS)
  assert.deepEqual(themeMod.LIGHT_PALETTES, LIGHT_PALETTES)
  assert.deepEqual(sorted(themeMod.LIGHT_THEME_PRESETS), sorted(LIGHT_THEMES))

  for (const preset of [...PALETTES, ...SOLID_THEMES]) {
    const expected = LIGHT_PALETTES.includes(preset) || LIGHT_THEMES.includes(preset)
    assert.equal(themeMod.isLightTheme(preset), expected, `isLightTheme(${preset})`)
  }
  for (const preset of ["system", "liquid-glass", "frosted-glass", "prism", "unknown"]) {
    assert.equal(themeMod.isLightTheme(preset), false, `isLightTheme(${preset}) should be false`)
  }

  // Palette is canonical; legacy theme fallback still maps graphite/paper/mist.
  for (const [theme, palette] of [["graphite", "obsidian"], ["paper", "alabaster"], ["mist", "crystal"]]) {
    assert.equal(themeMod.resolvePalette({ appearance: { theme } }, "dark", false), palette, `resolvePalette legacy ${theme}`)
  }
  assert.equal(themeMod.resolvePalette({ appearance: { theme: "graphite", palette: "alabaster" } }, "dark", false), "alabaster")
  assert.equal(themeMod.resolveMaterial({ appearance: { theme: "graphite", material: "frosted-glass" } }), "frosted-glass")
  assert.equal(themeMod.resolveMaterial({ appearance: { theme: "liquid-glass" } }), "liquid-glass")
  assert.equal(themeMod.resolveMaterial({ appearance: { material: "obsidian-prism" } }, "solid"), "solid")
})

test("THEME_PRESETS and THEME_OPTIONS stay in sync and migrate legacy themes without graphite flattening", async () => {
  const configSrc = await readFile(path.join(root, "src/server/config.ts"), "utf8")
  const configIds = extractPresetList(configSrc, /const THEME_PRESETS:\s*ThemePreset\[\]\s*=\s*\[([^\]]*)\]/)
  const optionIds = themeMod.THEME_OPTIONS.map((option) => option.id)

  assert.deepEqual(sorted(configIds), sorted(ALL_THEMES), "config THEME_PRESETS mismatch")
  assert.deepEqual(sorted(optionIds), sorted(ALL_THEMES), "theme THEME_OPTIONS mismatch")

  for (const legacyLight of ["light", "sand", "sakura", "parchment"]) {
    assert.equal(themeMod.migrateThemePreset(legacyLight), "paper", legacyLight)
  }
  for (const legacyDark of ["dark", "midnight", "forest"]) {
    assert.equal(themeMod.migrateThemePreset(legacyDark), "graphite", legacyDark)
  }
  for (const materialTheme of ["liquid-glass", "frosted-glass", "prism", "obsidian-prism", "solid"]) {
    assert.notEqual(themeMod.migrateThemePreset(materialTheme), "graphite", `${materialTheme} must not migrate to graphite`)
    assert.equal(themeMod.migrateThemePreset(materialTheme), "system", `${materialTheme} theme migration`)
  }
  assert.equal(themeMod.migrateThemePreset("unknown-theme"), "system")
})

test("app.ts brand icon decisions use isLightTheme on dataset.theme", async () => {
  const appSrc = await readFile(path.join(root, "src/ui/app.ts"), "utf8")
  const matches = appSrc.match(/isLightTheme\(theme\)/g) || []
  assert.ok(matches.length >= 2, "expected isLightTheme(theme) in header/status render and applyTheme")
  assert.match(appSrc, /dataset\.theme/, "brand icon must read dataset.theme")
  assert.equal(/dataset\.theme\s*===\s*["']light["']/.test(appSrc), false)
})

test("styles/ contain zero data:image and theme.ts / optical-guard.ts contain zero Web Storage", () => {
  for (const [name, css] of Object.entries(styleFiles)) {
    assert.equal(/data:image/i.test(css), false, `${name} must not embed data:image`)
  }
  assert.equal(/\blocalStorage\b/.test(themeSrc), false, "theme.ts must not reference localStorage")
  assert.equal(/\bsessionStorage\b/.test(themeSrc), false, "theme.ts must not reference sessionStorage")
  assert.equal(/\blocalStorage\b/.test(opticalGuardSrc), false, "optical-guard.ts must not reference localStorage")
  assert.equal(/\bsessionStorage\b/.test(opticalGuardSrc), false, "optical-guard.ts must not reference sessionStorage")
})

test("[data-material=\"solid\"] disables backdrop-filter and optical blur is scoped to allowed nodes", () => {
  // Explicit solid override on root and descendants.
  const solidOverrideRules = allRules.filter(
    (rule) => rule.selector.includes('[data-material="solid"]') &&
      rule.declarations.some(([prop, val]) => prop === "backdrop-filter" && /^none\s*(!important)?$/i.test(val)) &&
      rule.declarations.some(([prop, val]) => prop === "-webkit-backdrop-filter" && /^none\s*(!important)?$/i.test(val)),
  )
  assert.ok(solidOverrideRules.length >= 1, '[data-material="solid"] must explicitly set backdrop-filter: none !important and -webkit-backdrop-filter: none !important')
  assert.ok(
    solidOverrideRules.some((rule) => rule.selector.includes('[data-material="solid"] *') || rule.selector.includes('[data-material="solid"],')),
    "[data-material=\"solid\"] override must cover descendant nodes",
  )

  // Every active (non-none) backdrop-filter must be optically gated and target only quota nodes.
  const violations = []
  const seenTargets = new Set()
  for (const rule of allRules) {
    for (const [prop, value] of rule.declarations) {
      if (prop !== "backdrop-filter" && prop !== "-webkit-backdrop-filter") continue
      const normalizedValue = value.replace(/!important/gi, "").trim()
      if (normalizedValue === "none") continue
      for (const branch of rule.selector.split(",")) {
        if (!isOpticalScopedBranch(branch)) {
          violations.push(`${rule.fileName}:${rule.line} selector "${branch.trim()}" applies { ${prop}: ${value} } without optical [data-material] scope on quota nodes`)
        } else {
          for (const cls of ALLOWED_OPTICAL_TARGETS) {
            if (branch.includes(cls)) seenTargets.add(cls)
          }
        }
      }
    }
  }
  assert.deepEqual(violations, [], `unscoped backdrop-filter violations:\n  ${violations.join("\n  ")}`)
  for (const requiredTarget of [".topbar", ".chat-composer", ".flow-drawer"]) {
    assert.ok(seenTargets.has(requiredTarget), `expected optical backdrop-filter rule for ${requiredTarget}`)
  }

  // Accessibility hooks retained in 0.27.0.
  assert.match(cssText, /@media\s*\(forced-colors:\s*active\)/, "missing forced-colors support")
  assert.match(cssText, /@media\s*\(prefers-reduced-transparency:\s*reduce\)/, "missing reduced-transparency fallback")
  assert.match(cssText, /\[data-contrast="high"\]/, "missing high-contrast override")
})
