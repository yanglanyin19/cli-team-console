/**
 * 0.27.0 Stage 3.1/3.2: orthogonal appearance config contract.
 * Covers factory defaults, normalizeConfig + applyConfigPatch round-trip,
 * invalid-value fallback/validation, numeric clamps, and legacy preset migration.
 */
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build, stop } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

// Spec lists 10 core optical fields plus `catAssets` (11 own keys in defaultConfig().appearance).
const APPEARANCE_KEYS = [
  "catAssets",
  "theme",
  "accentColor",
  "backgroundColor",
  "surfaceColor",
  "material",
  "palette",
  "accentPreset",
  "customAccentHex",
  "glassBlur",
  "prismIntensity",
]

const EXPECTED_DEFAULTS = {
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
}

// Bundle src/server/config.ts into a temp dir and always clean it up in `finally`.
// The imported ES module namespace stays usable after its source bundle is removed.
let configMod
let tmpRoot
try {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), "appearance-config-"))
  const outfile = path.join(tmpRoot, "config.mjs")
  await build({
    entryPoints: [path.join(root, "src/server/config.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
    logLevel: "error",
  })
  configMod = await import(pathToFileURL(outfile).href)
} finally {
  await stop()
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
}

const { defaultConfig, normalizeConfig, applyConfigPatch } = configMod

test("defaultConfig().appearance exposes all core fields and 0.27.0 factory defaults", () => {
  const appearance = defaultConfig().appearance
  assert.deepEqual(Object.keys(appearance).sort(), [...APPEARANCE_KEYS].sort())
  for (const key of APPEARANCE_KEYS) {
    assert.deepEqual(appearance[key], EXPECTED_DEFAULTS[key], `default appearance.${key}`)
  }
  // catAssets must not be shared by reference between defaultConfig() calls.
  const next = defaultConfig().appearance
  assert.notEqual(appearance.catAssets, next.catAssets)
})

test("normalizeConfig + applyConfigPatch round-trip preserves every appearance field", () => {
  const sample = {
    catAssets: { qoder: "avatar-qoder.png", codex: "avatar-codex.png" },
    theme: "mist",
    accentColor: "#112233",
    backgroundColor: "#223344",
    surfaceColor: "#334455",
    material: "liquid-glass",
    // Intentionally orthogonal to theme="mist" (whose derived palette would be crystal).
    palette: "warm",
    accentPreset: "custom",
    customAccentHex: "#A1B2C3",
    glassBlur: 33,
    prismIntensity: 0.37,
  }

  const base = defaultConfig()
  const snapshotBefore = structuredClone(base.appearance)
  const patched = applyConfigPatch(base, { appearance: sample })
  assert.deepEqual(base.appearance, snapshotBefore, "applyConfigPatch must not mutate current appearance")

  const roundTripped = normalizeConfig(JSON.parse(JSON.stringify(patched)))
  for (const key of APPEARANCE_KEYS) {
    assert.deepEqual(patched.appearance[key], sample[key], `applyConfigPatch lost appearance.${key}`)
    assert.deepEqual(roundTripped.appearance[key], sample[key], `normalizeConfig lost appearance.${key}`)
  }

  // Direct raw normalize round-trip through a second patch.
  const normalizedRaw = normalizeConfig({ appearance: sample })
  const repatched = applyConfigPatch(normalizedRaw, { appearance: sample })
  for (const key of APPEARANCE_KEYS) {
    assert.deepEqual(normalizedRaw.appearance[key], sample[key], `raw normalizeConfig lost appearance.${key}`)
    assert.deepEqual(repatched.appearance[key], sample[key], `second applyConfigPatch lost appearance.${key}`)
  }

  // Partial patch only touches the specified field and leaves other fields intact.
  const partial = applyConfigPatch(patched, { appearance: { prismIntensity: 0.5 } })
  for (const key of APPEARANCE_KEYS) {
    const expected = key === "prismIntensity" ? 0.5 : sample[key]
    assert.deepEqual(partial.appearance[key], expected, `partial patch changed unrelated ${key}`)
  }
})

test("material / palette / accentPreset invalid values fall back on normalize and throw on patch", () => {
  const base = defaultConfig()
  const cases = [
    { field: "material", fallback: "obsidian-prism", invalid: ["neon-glass", "obsidian", "", 123, null, {}], valid: ["obsidian-prism", "liquid-glass", "frosted-glass", "solid"] },
    { field: "palette", fallback: "obsidian", invalid: ["neon", "graphite", 42, null, {}], valid: ["obsidian", "warm", "crystal", "alabaster"] },
    { field: "accentPreset", fallback: "cobalt", invalid: ["rose", "blue", "", 7, null, {}], valid: ["cobalt", "cyan", "amber", "emerald", "iris", "custom"] },
  ]
  for (const { field, fallback, invalid, valid } of cases) {
    for (const value of invalid) {
      assert.equal(normalizeConfig({ appearance: { [field]: value } }).appearance[field], fallback, `normalize ${field}=${String(value)}`)
      assert.throws(() => applyConfigPatch(base, { appearance: { [field]: value } }), new RegExp(field), `patch should reject ${field}=${String(value)}`)
    }
    for (const value of valid) {
      assert.equal(applyConfigPatch(base, { appearance: { [field]: value } }).appearance[field], value, `patch should accept ${field}=${value}`)
    }
  }
})

test("customAccentHex rejects non-hex strings on patch and accepts empty / 3 / 6 digit hex", () => {
  const base = defaultConfig()
  for (const bad of ["blue", "123456", "#12", "#12345g", "#1234567", "rgb(1,2,3)", "linear-gradient(#fff,#000)"]) {
    assert.throws(() => applyConfigPatch(base, { appearance: { customAccentHex: bad } }), /customAccentHex/, `non-hex customAccentHex should throw: ${bad}`)
  }
  for (const badType of [123, null, {}, ["#ffffff"]]) {
    assert.throws(() => applyConfigPatch(base, { appearance: { customAccentHex: badType } }), /customAccentHex/)
  }
  for (const ok of ["", "#abc", "#A1B2C3"]) {
    const next = applyConfigPatch(base, { appearance: { customAccentHex: ok } })
    assert.equal(next.appearance.customAccentHex, ok)
  }
  // normalizeColor path silently clears invalid customAccentHex on normalize.
  assert.equal(normalizeConfig({ appearance: { customAccentHex: "not-hex" } }).appearance.customAccentHex, "")
})

test("glassBlur clamps to 8..42 and rejects non-finite numbers on patch", () => {
  const base = defaultConfig()
  for (const [input, expected] of [[-5, 8], [0, 8], [8, 8], [20, 20], [42, 42], [80, 42]]) {
    assert.equal(applyConfigPatch(base, { appearance: { glassBlur: input } }).appearance.glassBlur, expected, `patch glassBlur=${input}`)
    assert.equal(normalizeConfig({ appearance: { glassBlur: input } }).appearance.glassBlur, expected, `normalize glassBlur=${input}`)
  }
  for (const bad of [NaN, Infinity, -Infinity, "24", null]) {
    assert.throws(() => applyConfigPatch(base, { appearance: { glassBlur: bad } }), /glassBlur/, `patch glassBlur=${String(bad)}`)
    assert.equal(normalizeConfig({ appearance: { glassBlur: bad } }).appearance.glassBlur, 24, `normalize glassBlur fallback ${String(bad)}`)
  }
})

test("prismIntensity clamps to 0..1 and rejects non-finite numbers on patch", () => {
  const base = defaultConfig()
  for (const [input, expected] of [[-0.5, 0], [0, 0], [0.42, 0.42], [1, 1], [2.5, 1]]) {
    assert.equal(applyConfigPatch(base, { appearance: { prismIntensity: input } }).appearance.prismIntensity, expected, `patch prismIntensity=${input}`)
    assert.equal(normalizeConfig({ appearance: { prismIntensity: input } }).appearance.prismIntensity, expected, `normalize prismIntensity=${input}`)
  }
  for (const bad of [NaN, Infinity, -Infinity, "0.5", null]) {
    assert.throws(() => applyConfigPatch(base, { appearance: { prismIntensity: bad } }), /prismIntensity/, `patch prismIntensity=${String(bad)}`)
    assert.equal(normalizeConfig({ appearance: { prismIntensity: bad } }).appearance.prismIntensity, 0.85, `normalize prismIntensity fallback ${String(bad)}`)
  }
})

test("legacy material theme names migrate into material instead of graphite", () => {
  const base = defaultConfig()
  const expectations = [
    ["liquid-glass", "liquid-glass"],
    ["frosted-glass", "frosted-glass"],
    ["prism", "obsidian-prism"],
  ]
  for (const [legacyTheme, expectedMaterial] of expectations) {
    const normalized = normalizeConfig({ appearance: { theme: legacyTheme } }).appearance
    assert.equal(normalized.material, expectedMaterial, `normalize legacy theme=${legacyTheme} material`)
    assert.notEqual(normalized.theme, "graphite", `legacy ${legacyTheme} must not flatten back to graphite theme`)
    assert.equal(normalized.theme, "system")

    const patched = applyConfigPatch(base, { appearance: { theme: legacyTheme } }).appearance
    assert.equal(patched.material, expectedMaterial, `patch legacy theme=${legacyTheme} material`)
    assert.notEqual(patched.theme, "graphite", `patch legacy ${legacyTheme} must not become graphite`)
    assert.equal(patched.theme, "system")

    const roundTrip = normalizeConfig({ appearance: JSON.parse(JSON.stringify(patched)) }).appearance
    assert.equal(roundTrip.material, expectedMaterial)
  }
})

test("graphite / paper / mist map to corresponding palettes and solid material persists", () => {
  const base = defaultConfig()
  const themePalettePairs = [
    ["graphite", "obsidian"],
    ["paper", "alabaster"],
    ["mist", "crystal"],
  ]
  for (const [theme, palette] of themePalettePairs) {
    const normalized = normalizeConfig({ appearance: { theme } }).appearance
    assert.equal(normalized.theme, theme)
    assert.equal(normalized.palette, palette, `normalize theme=${theme} -> palette`)

    const patched = applyConfigPatch(base, { appearance: { theme } }).appearance
    assert.equal(patched.theme, theme)
    assert.equal(patched.palette, palette, `patch theme=${theme} -> palette`)
  }

  // Explicit material=solid saves and reloads without being overwritten.
  const solidPatched = applyConfigPatch(base, { appearance: { material: "solid", palette: "warm", glassBlur: 18 } })
  assert.equal(solidPatched.appearance.material, "solid")
  const solidReloaded = normalizeConfig(JSON.parse(JSON.stringify(solidPatched))).appearance
  assert.equal(solidReloaded.material, "solid")
  assert.equal(solidReloaded.palette, "warm")
  assert.equal(solidReloaded.glassBlur, 18)

  // Legacy theme="solid" also resolves to solid material rather than graphite material.
  assert.equal(normalizeConfig({ appearance: { theme: "solid" } }).appearance.material, "solid")
  assert.equal(applyConfigPatch(base, { appearance: { theme: "solid" } }).appearance.material, "solid")
})
