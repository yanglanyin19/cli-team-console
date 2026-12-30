/**
 * v0.31.0 roadmap regression gates — W2-Tests-A (first half).
 *
 * Covers:
 *  1. Budget single-source constants imported from scripts/check.mjs + evaluator boundaries
 *  2. scripts/bench.mjs percentile() / parseArgs() regressions
 *  3. HD-03 WCAG AA 4 palettes x 5 accents matrix parsed from tokens.css cascade
 *  4. HD-01 ChildLedger register-before-sweep disk read + dual-instance atomic merge
 *  5. HD-02 sweepOrphans multi-batch sweep / process cache bypass exports / OrphanReaper roots
 *  6. M1.1 startParentWatchdog startup PID-reuse one-shot + 2x ESRCH + EPERM fail-open
 *  7. M1.3 Markdown static constraints + pure-DOM renderSafeMarkdown behavior
 *  8. M1 Should-Have MCP progress notifications strict opt-in gate
 *
 * Zero real process killing; all process probes are injected mocks for this module.
 * Scratch files live strictly under os.tmpdir() and are removed in after().
 */
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test, { after } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

import {
  APP_CSS_LIMIT,
  APP_CSS_WARN_LIMIT,
  APP_JS_LIMIT,
  APP_JS_WARN_LIMIT,
  CORE_FILE_LINE_LIMITS,
  DIST_REQUIRED,
  DIST_TOTAL_LIMIT,
  FILE_LINE_LIMITS,
  evaluateBudgets,
} from "../scripts/check.mjs"
import { parseArgs, percentile } from "../scripts/bench.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const tempRoot = await mkdtemp(path.join(os.tmpdir(), "ctc-v031-gates-a-"))
after(async () => {
  await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

const bundleCache = new Map()
async function loadBundle(name, entry) {
  if (bundleCache.has(name)) return bundleCache.get(name)
  const outfile = path.join(tempRoot, `${name}.mjs`)
  await build({
    entryPoints: [path.join(root, entry)],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    logLevel: "silent",
  })
  const mod = await import(pathToFileURL(outfile).href)
  bundleCache.set(name, mod)
  return mod
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\r\n]*/g, "$1")
}

// ---------------------------------------------------------------------------
// 1. Budget single source (scripts/check.mjs)
// ---------------------------------------------------------------------------

test("W2-A budgets: constants come from scripts/check.mjs and evaluator honors the same boundaries", () => {
  const numeric = {
    DIST_TOTAL_LIMIT,
    APP_JS_LIMIT,
    APP_JS_WARN_LIMIT,
    APP_CSS_LIMIT,
    APP_CSS_WARN_LIMIT,
  }
  for (const [name, value] of Object.entries(numeric)) {
    assert.ok(Number.isFinite(value) && Number.isInteger(value) && value > 0, `${name} must be a positive integer, got ${value}`)
  }
  assert.ok(APP_JS_WARN_LIMIT < APP_JS_LIMIT, "APP_JS_WARN_LIMIT must stay below APP_JS_LIMIT")
  assert.ok(APP_CSS_WARN_LIMIT < APP_CSS_LIMIT, "APP_CSS_WARN_LIMIT must stay below APP_CSS_LIMIT")
  assert.ok(APP_JS_LIMIT + APP_CSS_LIMIT < DIST_TOTAL_LIMIT, "main JS+CSS must fit inside DIST_TOTAL_LIMIT")

  assert.ok(FILE_LINE_LIMITS && typeof FILE_LINE_LIMITS === "object")
  assert.ok(FILE_LINE_LIMITS["src/server/tasks.ts"] > 0, "FILE_LINE_LIMITS must cover src/server/tasks.ts")
  assert.ok(FILE_LINE_LIMITS["src/ui/components/settings.ts"] > 0, "FILE_LINE_LIMITS must cover settings.ts")
  for (const [name, limit] of Object.entries(FILE_LINE_LIMITS)) {
    assert.ok(Number.isInteger(limit) && limit > 0, `${name} line limit must be positive`)
  }
  assert.ok(CORE_FILE_LINE_LIMITS && typeof CORE_FILE_LINE_LIMITS === "object")
  assert.ok(Object.keys(CORE_FILE_LINE_LIMITS).length > 0, "CORE_FILE_LINE_LIMITS must not be empty")
  for (const [name, limit] of Object.entries(CORE_FILE_LINE_LIMITS)) {
    assert.ok(name.startsWith("src/server/core/"), `core limit key must be a core module: ${name}`)
    assert.ok(Number.isInteger(limit) && limit > 0, `${name} core line limit must be positive`)
  }

  // Boundary checks via the pure evaluator (no fabricated dist tree on disk).
  const baseDist = Object.fromEntries(DIST_REQUIRED.map((name) => [name, 1]))
  const baseFileLines = Object.fromEntries(Object.keys(FILE_LINE_LIMITS).map((name) => [name, 1]))
  const sumBytes = (sizes) => Object.values(sizes).reduce((sum, size) => sum + size, 0)
  const evaluate = (overrides = {}) => {
    const distSizes = overrides.distSizes ?? baseDist
    const fileLines = overrides.fileLines ?? baseFileLines
    return evaluateBudgets({
      srcLines: 1,
      srcBytes: 1,
      distTotal: overrides.distTotal ?? sumBytes(distSizes),
      distSizes,
      fileLines,
    })
  }

  assert.deepEqual(evaluate(), [], "baseline tiny dist fixture passes budget evaluation")

  const jsAtLimit = { ...baseDist, "app.js": APP_JS_LIMIT }
  assert.deepEqual(evaluate({ distSizes: jsAtLimit }), [], "app.js at APP_JS_LIMIT passes")
  const jsOver = evaluate({ distSizes: { ...baseDist, "app.js": APP_JS_LIMIT + 1 } })
  assert.ok(
    jsOver.some((problem) => problem.includes("dist/app.js") && problem.includes(`${APP_JS_LIMIT + 1}B`) && problem.includes(`${APP_JS_LIMIT}B`)),
    `app.js at APP_JS_LIMIT+1 must fail using imported limit; got ${JSON.stringify(jsOver)}`,
  )

  const cssAtLimit = { ...baseDist, "app.css": APP_CSS_LIMIT }
  assert.deepEqual(evaluate({ distSizes: cssAtLimit }), [], "app.css at APP_CSS_LIMIT passes")
  const cssOver = evaluate({ distSizes: { ...baseDist, "app.css": APP_CSS_LIMIT + 1 } })
  assert.ok(
    cssOver.some((problem) => problem.includes("dist/app.css") && problem.includes(`${APP_CSS_LIMIT + 1}B`) && problem.includes(`${APP_CSS_LIMIT}B`)),
    `app.css at APP_CSS_LIMIT+1 must fail using imported limit; got ${JSON.stringify(cssOver)}`,
  )

  assert.deepEqual(evaluate({ distTotal: DIST_TOTAL_LIMIT }), [], "dist total at DIST_TOTAL_LIMIT passes")
  const totalOver = evaluate({ distTotal: DIST_TOTAL_LIMIT + 1 })
  assert.ok(
    totalOver.some((problem) => problem.includes("dist total") && problem.includes(`${DIST_TOTAL_LIMIT + 1}B`) && problem.includes(`${DIST_TOTAL_LIMIT}B`)),
    `dist total at DIST_TOTAL_LIMIT+1 must fail using imported limit; got ${JSON.stringify(totalOver)}`,
  )

  const tasksKey = "src/server/tasks.ts"
  const tasksLimit = FILE_LINE_LIMITS[tasksKey]
  assert.deepEqual(
    evaluate({ fileLines: { ...baseFileLines, [tasksKey]: tasksLimit } }),
    [],
    `${tasksKey} at limit ${tasksLimit} passes`,
  )
  const tasksOver = evaluate({ fileLines: { ...baseFileLines, [tasksKey]: tasksLimit + 1 } })
  assert.ok(
    tasksOver.some((problem) => problem.includes(tasksKey) && problem.includes(`${tasksLimit + 1}`) && problem.includes(`${tasksLimit}`)),
    `${tasksKey} at limit+1 must fail using imported limit; got ${JSON.stringify(tasksOver)}`,
  )
})

// ---------------------------------------------------------------------------
// 2. Bench harness regressions
// ---------------------------------------------------------------------------

test("W2-A bench.mjs: percentile() empty/single/sorted/P50/P95 and parseArgs() samples validation", () => {
  // Empty input and non-array inputs return 0.
  assert.equal(percentile([], 50), 0)
  assert.equal(percentile([], 95), 0)
  assert.equal(percentile([], 100), 0)
  assert.equal(percentile(undefined, 50), 0)
  assert.equal(percentile(null, 95), 0)

  // Single value is returned for every percentile in 0..100.
  for (const p of [0, 25, 50, 75, 95, 100]) {
    assert.equal(percentile([7], p), 7, `single value p=${p}`)
  }

  // Unsorted input: nearest-rank P50/P95/P100 over sorted data, input not mutated.
  const values = [50, 10, 40, 20, 30]
  const snapshot = [...values]
  assert.equal(percentile(values, 0), 10, "p0 -> minimum")
  assert.equal(percentile(values, 25), 20, "p25 -> rank 2 of 5")
  assert.equal(percentile(values, 50), 30, "p50 -> median")
  assert.equal(percentile(values, 95), 50, "p95 -> maximum for 5 samples")
  assert.equal(percentile(values, 100), 50, "p100 -> maximum")
  assert.deepEqual(values, snapshot, "percentile must not mutate its input")

  // Non-finite entries are filtered out; non-finite/invalid p is clamped safely.
  assert.equal(percentile([NaN, 5, Infinity, 1], 50), 1)
  assert.equal(percentile([NaN, 5, Infinity, 1], 95), 5)
  assert.equal(percentile(["bad"], 50), 0)
  assert.equal(percentile([1, 2, 3], 150), 3, "p > 100 clamps to 100")
  assert.equal(percentile([1, 2, 3], -10), 1, "p < 0 clamps to 0")
  assert.equal(percentile([1, 2, 3], NaN), 1, "NaN p clamps to 0")

  // parseArgs: --samples=N and --samples N accepted; non-positive/invalid throws.
  assert.equal(parseArgs(["--samples=21"]).samples, 21)
  assert.equal(parseArgs(["--samples", "21"]).samples, 21)
  assert.equal(parseArgs(["--quick"]).quick, true)
  assert.equal(parseArgs(["--evict"]).evict, true)

  for (const argv of [
    ["--samples=0"],
    ["--samples", "0"],
    ["--samples=-1"],
    ["--samples=1.5"],
    ["--samples=abc"],
    ["--samples="],
    ["--samples"],
  ]) {
    assert.throws(
      () => parseArgs(argv),
      (error) => error instanceof Error && /invalid --samples value/.test(error.message),
      `parseArgs(${JSON.stringify(argv)}) must throw`,
    )
  }
  assert.throws(() => parseArgs(["--tasks=0"]), /invalid --tasks value/)
  assert.throws(() => parseArgs(["--definitely-unknown"]), /unknown argument/)
})

// ---------------------------------------------------------------------------
// 3. HD-03 WCAG AA 4 palettes x 5 accents matrix
// ---------------------------------------------------------------------------

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, "")
}

function stripAtRuleBlocks(css) {
  let out = ""
  let index = 0
  while (index < css.length) {
    const ch = css[index]
    if (ch !== "@") {
      out += ch
      index += 1
      continue
    }
    let cursor = index + 1
    let quote = null
    while (cursor < css.length && css[cursor] !== "{" && css[cursor] !== ";") {
      const current = css[cursor]
      if (quote) {
        if (current === quote && css[cursor - 1] !== "\\") quote = null
      } else if (current === '"' || current === "'") {
        quote = current
      }
      cursor += 1
    }
    if (cursor >= css.length) break
    if (css[cursor] === ";") {
      index = cursor + 1
      continue
    }
    let depth = 0
    while (cursor < css.length) {
      if (css[cursor] === "{") depth += 1
      else if (css[cursor] === "}") {
        depth -= 1
        if (depth === 0) {
          cursor += 1
          break
        }
      }
      cursor += 1
    }
    index = cursor
  }
  return out
}

function parseCssVarRules(css) {
  const cleaned = stripAtRuleBlocks(stripCssComments(css))
  const rules = []
  let index = 0
  let order = 0
  while (index < cleaned.length) {
    const open = cleaned.indexOf("{", index)
    if (open < 0) break
    const selectorText = cleaned.slice(index, open).trim()
    let depth = 1
    let cursor = open + 1
    while (cursor < cleaned.length && depth > 0) {
      if (cleaned[cursor] === "{") depth += 1
      else if (cleaned[cursor] === "}") depth -= 1
      cursor += 1
    }
    if (depth !== 0) break
    const body = cleaned.slice(open + 1, cursor - 1)
    if (selectorText && !selectorText.startsWith("@")) {
      for (const rawDecl of body.split(";")) {
        const colon = rawDecl.indexOf(":")
        if (colon < 0) continue
        const prop = rawDecl.slice(0, colon).trim()
        const value = rawDecl.slice(colon + 1).trim()
        if (!prop.startsWith("--") || !value) continue
        const declOrder = order++
        for (const selector of selectorText.split(",")) {
          rules.push({ selector: selector.trim(), prop, value, order: declOrder })
        }
      }
    }
    index = cursor
  }
  return rules
}

function matchThemeSelector(selector, palette, accent) {
  let rest = selector.trim()
  if (!rest) return null
  let specificity = 0
  if (rest.startsWith(":root")) {
    specificity += 1
    rest = rest.slice(":root".length)
  } else if (rest.startsWith("html")) {
    rest = rest.slice("html".length)
  }
  if (!rest) return specificity > 0 ? specificity : null
  const attrRe = /^\[\s*data-(palette|accent)\s*=\s*["']([^"']+)["']\s*\]/
  let remaining = rest
  while (remaining.length > 0) {
    const match = attrRe.exec(remaining)
    if (!match) return null
    const expected = match[1] === "palette" ? palette : accent
    if (match[2] !== expected) return null
    specificity += 1
    remaining = remaining.slice(match[0].length)
  }
  return specificity > 0 ? specificity : null
}

function resolveThemeVars(rules, palette, accent) {
  const winners = new Map()
  for (const rule of rules) {
    const specificity = matchThemeSelector(rule.selector, palette, accent)
    if (specificity === null) continue
    const previous = winners.get(rule.prop)
    if (!previous || specificity > previous.specificity || (specificity === previous.specificity && rule.order >= previous.order)) {
      winners.set(rule.prop, { value: rule.value, specificity, order: rule.order })
    }
  }
  const rawVars = new Map()
  for (const [prop, entry] of winners) rawVars.set(prop, entry.value)
  const resolveVar = (raw, depth = 0) => {
    if (depth > 8) return raw
    const match = /^var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,\s*([\s\S]+))?\)$/.exec(raw.trim())
    if (!match) return raw
    if (rawVars.has(match[1])) return resolveVar(rawVars.get(match[1]), depth + 1)
    return match[2] !== undefined ? resolveVar(match[2].trim(), depth + 1) : raw
  }
  const vars = {}
  for (const [prop, value] of rawVars) vars[prop] = resolveVar(value)
  return vars
}

function parseColor(value) {
  const text = String(value ?? "").trim()
  let match = /^#([0-9a-f]{3})$/i.exec(text)
  if (match) return match[1].split("").map((ch) => parseInt(ch + ch, 16))
  match = /^#([0-9a-f]{6})$/i.exec(text)
  if (match) return [0, 2, 4].map((offset) => parseInt(match[1].slice(offset, offset + 2), 16))
  match = /^rgb\(\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*\)$/i.exec(text)
  if (match) return [Number(match[1]), Number(match[2]), Number(match[3])]
  return null
}

function parseRgbTriple(value) {
  const parts = String(value ?? "").trim().split(/[\s,]+/).filter(Boolean)
  if (parts.length !== 3) return null
  const rgb = parts.map(Number)
  if (rgb.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null
  return rgb
}

function relativeLuminance(rgb) {
  const channel = (component) => {
    const scaled = component / 255
    return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2])
}

function contrastRatio(foreground, background) {
  const a = relativeLuminance(foreground)
  const b = relativeLuminance(background)
  const lighter = Math.max(a, b)
  const darker = Math.min(a, b)
  return (lighter + 0.05) / (darker + 0.05)
}

test("W2-A HD-03: tokens.css final cascade satisfies WCAG AA across 4 palettes x 5 accents", async () => {
  const css = await readFile(path.join(root, "src/ui/styles/tokens.css"), "utf8")
  const rules = parseCssVarRules(css)
  const palettes = ["obsidian", "warm", "crystal", "alabaster"]
  const accents = ["cobalt", "cyan", "amber", "emerald", "iris"]
  const lightPalettes = new Set(["crystal", "alabaster"])
  const white = [255, 255, 255]

  for (const palette of palettes) {
    const baseline = resolveThemeVars(rules, palette, accents[0])
    const surfaceRgb = parseRgbTriple(baseline["--surface-rgb"])
    assert.ok(surfaceRgb, `${palette}: --surface-rgb must resolve to a valid RGB triple, got ${baseline["--surface-rgb"]}`)
    const bgCanvas = parseColor(baseline["--bg-canvas"])
    assert.ok(bgCanvas, `${palette}: --bg-canvas must resolve to a valid color, got ${baseline["--bg-canvas"]}`)

    for (const accent of accents) {
      const vars = resolveThemeVars(rules, palette, accent)
      const accentColor = parseColor(vars["--accent"])
      const inkColor = parseColor(vars["--accent-ink"])
      const paletteBg = parseColor(vars["--bg-canvas"]) ?? bgCanvas
      assert.ok(accentColor, `${palette}/${accent}: --accent must be a concrete color, got ${vars["--accent"]}`)
      assert.ok(inkColor, `${palette}/${accent}: --accent-ink must be a concrete color, got ${vars["--accent-ink"]}`)
      assert.ok(paletteBg, `${palette}/${accent}: --bg-canvas must be a concrete color, got ${vars["--bg-canvas"]}`)

      const inkOnAccent = contrastRatio(inkColor, accentColor)
      assert.ok(
        inkOnAccent >= 4.5,
        `${palette}/${accent}: --accent-ink ${vars["--accent-ink"]} on --accent ${vars["--accent"]} contrast ${inkOnAccent.toFixed(2)}:1 < 4.5:1`,
      )

      if (lightPalettes.has(palette)) {
        const onCanvas = contrastRatio(accentColor, paletteBg)
        assert.ok(
          onCanvas >= 4.5,
          `${palette}/${accent}: --accent ${vars["--accent"]} on --bg-canvas ${vars["--bg-canvas"]} contrast ${onCanvas.toFixed(2)}:1 < 4.5:1`,
        )
        const onWhite = contrastRatio(accentColor, white)
        assert.ok(
          onWhite >= 4.5,
          `${palette}/${accent}: --accent ${vars["--accent"]} on #ffffff contrast ${onWhite.toFixed(2)}:1 < 4.5:1`,
        )
      }
    }
  }
})

// ---------------------------------------------------------------------------
// 4. HD-01 ChildLedger
// ---------------------------------------------------------------------------

test("W2-A HD-01 ChildLedger: register() before sweep keeps disk dead-owner rows and never wipes them on flush", async () => {
  const mod = await loadBundle("v031-child-ledger", "src/server/runtime/child-ledger.ts")
  const prevLedgerEnv = process.env.CLI_TEAM_CHILD_LEDGER
  delete process.env.CLI_TEAM_CHILD_LEDGER
  try {
    const deadPid = 931101
    const deadOwnerPid = 931100
    const livePid = 931102
    const deadIso = new Date(Date.now() - 120_000).toISOString()
    const deadExe = path.join(tempRoot, "v031-dead-bin", "opencode.exe")
    const liveExe = path.join(tempRoot, "v031-live-bin", "opencode.exe")
    const makeDir = async (label) => await mkdtemp(path.join(tempRoot, `v031-ledger-${label}-`))
    const seedDeadRecord = async (dir) => {
      const file = path.join(dir, "runtime", "children.json")
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(
        file,
        `${JSON.stringify({
          version: 1,
          children: [
            {
              pid: deadPid,
              exePath: deadExe,
              startedAtIso: deadIso,
              ownerPid: deadOwnerPid,
              ownerStartToken: "dead-owner-token",
              providerId: "opencode",
              taskId: "t-dead",
            },
          ],
        })}\n`,
      )
      return file
    }
    const liveEntry = () => ({
      pid: livePid,
      exePath: liveExe,
      startedAtIso: new Date().toISOString(),
      ownerPid: process.pid,
      ownerStartToken: "",
      providerId: "opencode",
      taskId: "t-live",
    })

    // (a) register() then sweep immediately: disk read must not be skipped.
    {
      const dir = await makeDir("register-before-sweep")
      const file = await seedDeadRecord(dir)
      const ledger = new mod.ChildLedger({ dataDir: dir, debounceMs: 60_000 })
      ledger.register(liveEntry())
      const killCalls = []
      let listCalls = 0
      const killed = await ledger.sweepDeadOwnerChildren({
        listProcesses: async () => {
          listCalls += 1
          return [{ pid: deadPid, startedAt: Date.parse(deadIso), exePath: deadExe }]
        },
        killPid: async (pid) => {
          killCalls.push(pid)
          return true
        },
        isOwnerAlive: (pid) => pid === process.pid,
        resolveOwnerStartTime: async () => null,
      })
      assert.deepEqual(killed, [deadPid], "disk dead-owner child must be swept even after register()")
      assert.deepEqual(killCalls, [deadPid], "killPid called for the dead-owner child")
      assert.ok(listCalls >= 1, "sweep must read the process table for the disk dead-owner row")
      const listed = ledger.list().map((entry) => entry.pid)
      assert.ok(listed.includes(livePid), "newly registered live entry stays in ledger")
      assert.equal(listed.includes(deadPid), false, "dead entry dropped after sweep")
      await ledger.flush()
      const persisted = JSON.parse(await readFile(file, "utf8"))
      const persistedPids = persisted.children.map((entry) => entry.pid)
      assert.ok(persistedPids.includes(livePid), "live entry persisted after sweep")
      assert.equal(persistedPids.includes(deadPid), false, "dead entry removed after sweep flush")
    }

    // (b) register() + flush(): existing disk dead-owner record must be preserved (no whole-file overwrite).
    {
      const dir = await makeDir("register-flush-preserve")
      const file = await seedDeadRecord(dir)
      const ledger = new mod.ChildLedger({ dataDir: dir, debounceMs: 60_000 })
      ledger.register(liveEntry())
      await ledger.flush()
      const persisted = JSON.parse(await readFile(file, "utf8"))
      const persistedPids = persisted.children.map((entry) => entry.pid)
      assert.ok(persistedPids.includes(deadPid), "flush from register() must not wipe existing dead-owner record on disk")
      assert.ok(persistedPids.includes(livePid), "flush must persist the newly registered live entry")
    }
  } finally {
    if (prevLedgerEnv === undefined) delete process.env.CLI_TEAM_CHILD_LEDGER
    else process.env.CLI_TEAM_CHILD_LEDGER = prevLedgerEnv
  }
})

test("W2-A HD-01 ChildLedger: dual instances alternate/concurrent flush atomically merge different ownerPid entries", async () => {
  const mod = await loadBundle("v031-child-ledger", "src/server/runtime/child-ledger.ts")
  const prevLedgerEnv = process.env.CLI_TEAM_CHILD_LEDGER
  delete process.env.CLI_TEAM_CHILD_LEDGER
  try {
    const makeDir = async (label) => await mkdtemp(path.join(tempRoot, `v031-dual-ledger-${label}-`))
    const makeEntry = (pid, ownerPid) => ({
      pid,
      exePath: path.join(tempRoot, "v031-dual-bin", `cli-${pid}.exe`),
      startedAtIso: new Date().toISOString(),
      ownerPid,
      ownerStartToken: `owner-${ownerPid}`,
      providerId: "opencode",
      taskId: `t-${pid}`,
    })
    const readPids = async (dir) => {
      const payload = JSON.parse(await readFile(path.join(dir, "runtime", "children.json"), "utf8"))
      return payload.children.map((entry) => entry.pid).sort((a, b) => a - b)
    }

    // (a) Alternating writes between two instances sharing one children.json.
    {
      const dir = await makeDir("alternating")
      const ownerA = 941100
      const ownerB = 941200
      const ledgerA = new mod.ChildLedger({ dataDir: dir, debounceMs: 60_000 })
      const ledgerB = new mod.ChildLedger({ dataDir: dir, debounceMs: 60_000 })

      ledgerA.register(makeEntry(941101, ownerA))
      await ledgerA.flush()
      ledgerB.register(makeEntry(941201, ownerB))
      await ledgerB.flush()
      ledgerA.register(makeEntry(941102, ownerA))
      await ledgerA.flush()

      assert.deepEqual(await readPids(dir), [941101, 941102, 941201], "alternating writes preserve entries from both owners")
      const entriesA = ledgerA.list()
      assert.ok(entriesA.some((entry) => entry.pid === 941101 && entry.ownerPid === ownerA))
      assert.ok(entriesA.some((entry) => entry.pid === 941102 && entry.ownerPid === ownerA))
      assert.ok(entriesA.some((entry) => entry.pid === 941201 && entry.ownerPid === ownerB), "instance A sees B's entry after merge")
    }

    // (b) Concurrent flush() of two instances writing the same file must merge, not overwrite.
    {
      const dir = await makeDir("concurrent")
      const ownerC = 942100
      const ownerD = 942200
      const ledgerC = new mod.ChildLedger({ dataDir: dir, debounceMs: 60_000 })
      const ledgerD = new mod.ChildLedger({ dataDir: dir, debounceMs: 60_000 })
      ledgerC.register(makeEntry(942101, ownerC))
      ledgerD.register(makeEntry(942201, ownerD))
      await Promise.all([ledgerC.flush(), ledgerD.flush()])
      assert.deepEqual(await readPids(dir), [942101, 942201], "concurrent flush preserves entries from both ownerPid instances")
    }
  } finally {
    if (prevLedgerEnv === undefined) delete process.env.CLI_TEAM_CHILD_LEDGER
    else process.env.CLI_TEAM_CHILD_LEDGER = prevLedgerEnv
  }
})

// ---------------------------------------------------------------------------
// 5. HD-02 sweepOrphans / listProcesses / OrphanReaper
// ---------------------------------------------------------------------------

test("W2-A HD-02 sweepOrphans: keeps scanning one window for multiple batches/targets (no early break after first kill)", async () => {
  const mod = await loadBundle("v031-process", "src/server/process.ts")
  const prevLegacy = process.env.CLI_TEAM_ORPHAN_SWEEP_LEGACY
  delete process.env.CLI_TEAM_ORPHAN_SWEEP_LEGACY
  try {
    const since = Date.now() - 5_000

    // (a) Two late orphans appear in successive polling batches.
    {
      const rootPid = 121000
      const orphanA = 121001
      const orphanB = 121002
      let listCalls = 0
      const killCalls = []
      const killed = await mod.sweepOrphans({
        since,
        windowMs: 700,
        intervalMs: 50,
        rootPids: [rootPid],
        listProcesses: async () => {
          listCalls += 1
          if (listCalls === 1) {
            return [
              { pid: rootPid, parentPid: 1, startedAt: since, name: "node.exe" },
              { pid: orphanA, parentPid: rootPid, startedAt: since + 10, name: "agy.exe" },
            ]
          }
          if (listCalls === 2) {
            return [
              { pid: rootPid, parentPid: 1, startedAt: since, name: "node.exe" },
              { pid: orphanB, parentPid: rootPid, startedAt: since + 20, name: "agy.exe" },
            ]
          }
          return [{ pid: rootPid, parentPid: 1, startedAt: since, name: "node.exe" }]
        },
        killPid: async (pid) => {
          killCalls.push(pid)
          return true
        },
      })
      assert.deepEqual(killed, [orphanA, orphanB], "both batches in the same window must be swept")
      assert.deepEqual(killCalls, [orphanA, orphanB])
      assert.ok(listCalls >= 3, `sweep must keep polling after first kill; listCalls=${listCalls}`)
    }

    // (b) Multiple orphan targets in a single process-table snapshot are all killed.
    {
      const rootPid = 122000
      const orphanC = 122001
      const orphanD = 122002
      let listCalls = 0
      const killCalls = []
      const killed = await mod.sweepOrphans({
        since,
        windowMs: 400,
        intervalMs: 50,
        rootPids: [rootPid],
        listProcesses: async () => {
          listCalls += 1
          if (listCalls === 1) {
            return [
              { pid: rootPid, parentPid: 1, startedAt: since, name: "node.exe" },
              { pid: orphanC, parentPid: rootPid, startedAt: since + 10, name: "agy.exe" },
              { pid: orphanD, parentPid: rootPid, startedAt: since + 20, name: "agy.exe" },
            ]
          }
          return [{ pid: rootPid, parentPid: 1, startedAt: since, name: "node.exe" }]
        },
        killPid: async (pid) => {
          killCalls.push(pid)
          return true
        },
      })
      assert.deepEqual(killed, [orphanC, orphanD], "all targets in one snapshot must be killed")
      assert.deepEqual(killCalls, [orphanC, orphanD])
    }

    const processSrc = await readFile(path.join(root, "src/server/process.ts"), "utf8")
    const code = stripComments(processSrc)
    assert.equal(/\bkilled\.size\b[^\n]{0,40}\bbreak\b/.test(code), false, "sweepOrphans must not break early based on killed.size")
  } finally {
    if (prevLegacy === undefined) delete process.env.CLI_TEAM_ORPHAN_SWEEP_LEGACY
    else process.env.CLI_TEAM_ORPHAN_SWEEP_LEGACY = prevLegacy
  }
})

test("W2-A HD-02 process exports: listWindowsProcesses fresh bypass + invalidateWindowsProcessCache + listProcesses", async () => {
  const mod = await loadBundle("v031-process", "src/server/process.ts")
  assert.equal(typeof mod.listWindowsProcesses, "function", "listWindowsProcesses must be exported")
  assert.equal(typeof mod.invalidateWindowsProcessCache, "function", "invalidateWindowsProcessCache must be exported")
  assert.equal(typeof mod.listProcesses, "function", "listProcesses must be exported")
  assert.equal(typeof mod.sweepOrphans, "function", "sweepOrphans must be exported")
  // Calling invalidateWindowsProcessCache is safe and synchronous on every platform.
  assert.doesNotThrow(() => mod.invalidateWindowsProcessCache())

  const processSrc = await readFile(path.join(root, "src/server/process.ts"), "utf8")
  const code = stripComments(processSrc)
  assert.match(code, /export\s+function\s+listWindowsProcesses\s*\(/, "listWindowsProcesses exported")
  assert.match(code, /export\s+function\s+invalidateWindowsProcessCache\s*\(/, "invalidateWindowsProcessCache exported")
  assert.match(code, /export\s+async\s+function\s+listProcesses\s*\(/, "listProcesses exported")

  const listWinStart = code.indexOf("export function listWindowsProcesses")
  const listWinEnd = code.indexOf("const PS_LSTART_ROW_RE", listWinStart)
  assert.ok(listWinStart > 0 && listWinEnd > listWinStart, "listWindowsProcesses body located")
  const listWinBody = code.slice(listWinStart, listWinEnd)
  assert.ok(listWinBody.includes("fresh"), "listWindowsProcesses accepts fresh option")
  assert.match(listWinBody, /options\?\.fresh|options\.fresh/, "fresh option consulted to bypass TTL cache")
  assert.match(
    listWinBody,
    /!\s*options\?\.fresh[\s\S]{0,160}WINDOWS_PROCESS_CACHE_TTL_MS/,
    "TTL cache hit path must be skipped when fresh=true",
  )
  assert.match(listWinBody, /windowsProcessCache/, "listWindowsProcesses participates in process cache")

  const invalidateStart = code.indexOf("export function invalidateWindowsProcessCache")
  const invalidateEnd = code.indexOf("async function listWindowsProcessesUncached", invalidateStart)
  assert.ok(invalidateStart > 0 && invalidateEnd > invalidateStart, "invalidateWindowsProcessCache body located")
  const invalidateBody = code.slice(invalidateStart, invalidateEnd)
  assert.match(invalidateBody, /windowsProcessCache\s*=\s*null/, "invalidate clears cached rows")
  assert.match(invalidateBody, /windowsProcessGeneration\s*(?:\+=|\+\+)/, "invalidate bumps cache generation to fence in-flight snapshots")

  const listProcessesStart = code.indexOf("export async function listProcesses")
  assert.ok(listProcessesStart > 0, "listProcesses body located")
  const listProcessesTail = code.slice(listProcessesStart, listProcessesStart + 900)
  assert.ok(listProcessesTail.includes("listWindowsProcesses"), "listProcesses delegates Windows rows to listWindowsProcesses")
})

test("W2-A HD-02 OrphanReaper: whitelistPids is exclude-only and never passed as rootPids", async () => {
  const mod = await loadBundle("v031-orphan-reaper", "src/server/runtime/orphan-reaper.ts")
  let clock = 1_000
  let activeChild = { pid: 201001, exitCode: null, signalCode: null }
  let whitelistOnly = [201002]
  const sweepCalls = []
  const reaper = new mod.OrphanReaper({
    now: () => clock,
    getActiveChildren: () => (activeChild ? [activeChild] : []),
    getWhitelistPids: () => whitelistOnly,
    sweep: async (whitelist, lostRoots) => {
      sweepCalls.push({
        whitelist: [...whitelist].sort((a, b) => a - b),
        lostRoots: lostRoots.map((root) => ({ pid: root.pid, since: root.since })),
      })
    },
  })

  // Run 1: active child root 201001 + whitelist-only 201002.
  await reaper.runOnce()
  assert.equal(sweepCalls.length, 1)
  assert.ok(sweepCalls[0].whitelist.includes(201001), "active child root is whitelisted")
  assert.ok(sweepCalls[0].whitelist.includes(201002), "extra whitelist pid is whitelisted")
  assert.ok(sweepCalls[0].whitelist.includes(process.pid), "self pid is always whitelisted")
  assert.deepEqual(sweepCalls[0].lostRoots, [], "first run has no lost roots")

  // Run 2: active root disappeared and extra whitelist cleared. Only the real lost
  // root may appear as a root; a whitelist-only pid must never become a root/lostRoot.
  clock = 2_000
  activeChild = null
  whitelistOnly = []
  await reaper.runOnce()
  assert.equal(sweepCalls.length, 2)
  assert.deepEqual(
    sweepCalls[1].lostRoots,
    [{ pid: 201001, since: 1_000 }],
    "only previously active root can become a lost root; whitelist-only pid must not be treated as root",
  )
  assert.equal(sweepCalls[1].lostRoots.some((root) => root.pid === 201002), false)
  assert.equal(sweepCalls[1].whitelist.includes(201002), false, "removed whitelist-only pid is no longer whitelisted")

  // Run 3: a still-whitelisted lost root is not reported as a root either.
  let activeChild3 = { pid: 201003, exitCode: null, signalCode: null }
  let whitelist3 = []
  const sweepCalls3 = []
  const reaper3 = new mod.OrphanReaper({
    now: () => 3_000,
    getActiveChildren: () => (activeChild3 ? [activeChild3] : []),
    getWhitelistPids: () => whitelist3,
    sweep: async (whitelist, lostRoots) => {
      sweepCalls3.push({ whitelist: [...whitelist], lostRoots: lostRoots.map((root) => root.pid) })
    },
  })
  await reaper3.runOnce()
  activeChild3 = null
  whitelist3 = [201003] // still whitelisted as an active sibling/other live pid
  await reaper3.runOnce()
  assert.deepEqual(sweepCalls3[1].lostRoots, [], "pid still in whitelist must not be promoted to lost root")

  const reaperSrc = stripComments(await readFile(path.join(root, "src/server/runtime/orphan-reaper.ts"), "utf8"))
  const whitelistLoop = /for\s*\(\s*const\s+pid\s+of\s+this\.options\.getWhitelistPids\?\.\(\)\s*\?\?\s*\[\]\s*\)\s*\{([^}]*)\}/.exec(reaperSrc)
  assert.ok(whitelistLoop, "getWhitelistPids loop located")
  assert.ok(whitelistLoop[1].includes("whitelist.add"), "getWhitelistPids adds to whitelist only")
  assert.equal(/\brootSet\.add\b/.test(whitelistLoop[1]), false, "getWhitelistPids must not add to roots")

  const tasksSrc = stripComments(await readFile(path.join(root, "src/server/tasks.ts"), "utf8"))
  assert.match(tasksSrc, /sweep:\s*async\s*\(\s*whitelist\s*,\s*lostRoots\s*\)/, "OrphanReaper sweep callback takes (whitelist, lostRoots)")
  assert.match(tasksSrc, /const\s+excludePids\s*=\s*\[\.\.\.whitelist\]/, "whitelist is mapped to excludePids")
  assert.equal(/rootPids\s*:\s*(?:\[\.\.\.)?whitelist\b/.test(tasksSrc), false, "whitelist must never be passed as rootPids")
  assert.match(tasksSrc, /sweepProviderOrphanPids\([^)]*\[root\.pid\][^)]*excludePids/, "only lost root.pid is passed as sweep root; whitelist stays excludePids")
})

// ---------------------------------------------------------------------------
// 6. M1.1 startParentWatchdog
// ---------------------------------------------------------------------------

test("W2-A M1.1 startParentWatchdog: startup PID-reuse fires once; 2x ESRCH exits; EPERM fail-open", async () => {
  const idMod = await loadBundle("v031-process-identity", "src/server/process-identity.ts")

  // (a) Startup resolveStartTime(ppid) newer than child start by >5000ms => onParentExited exactly once.
  {
    let fired = 0
    let resolveCalls = 0
    const futureStartIso = new Date(Date.now() + 60_000).toISOString()
    const watchdog = idMod.startParentWatchdog({
      ppid: 981001,
      intervalMs: 10,
      isPidAlive: async () => true,
      resolveStartTime: async () => {
        resolveCalls += 1
        return futureStartIso
      },
      onParentExited: async () => {
        fired += 1
        await sleep(10)
      },
    })
    try {
      await waitFor(() => fired > 0, 1_500, "startup PID-reuse onParentExited")
      await sleep(70)
      assert.equal(fired, 1, "startup PID-reuse callback must fire exactly once (re-entry guarded)")
      assert.ok(resolveCalls >= 1, "startup start-time sanity check must call resolveStartTime(ppid)")
    } finally {
      watchdog.stop()
    }
  }

  // (b) Control: parent start earlier than child start does not fire.
  {
    let fired = 0
    const pastStartIso = new Date(Date.now() - 60_000).toISOString()
    const watchdog = idMod.startParentWatchdog({
      ppid: 981002,
      intervalMs: 10,
      isPidAlive: async () => true,
      resolveStartTime: async () => pastStartIso,
      onParentExited: () => {
        fired += 1
      },
    })
    try {
      await sleep(60)
      assert.equal(fired, 0, "normal earlier parent start time must not trigger exit")
    } finally {
      watchdog.stop()
    }
  }

  // (c) Steady state: 2 consecutive ESRCH fire onParentExited exactly once.
  {
    const originalKill = process.kill
    let attempts = 0
    let fired = 0
    try {
      process.kill = () => {
        attempts += 1
        const error = new Error("mock ESRCH")
        error.code = "ESRCH"
        throw error
      }
      const watchdog = idMod.startParentWatchdog({
        ppid: 982001,
        intervalMs: 10,
        resolveStartTime: async () => null,
        onParentExited: () => {
          fired += 1
        },
      })
      try {
        await waitFor(() => fired > 0, 1_500, "2 consecutive ESRCH exit")
        await sleep(50)
        assert.equal(fired, 1, "2 consecutive ESRCH fires onParentExited exactly once")
        assert.ok(attempts >= 2, "must observe at least 2 liveness checks")
      } finally {
        watchdog.stop()
      }
    } finally {
      process.kill = originalKill
    }
  }

  // (d) EPERM is fail-open (treated alive) and never triggers exit.
  {
    const originalKill = process.kill
    let attempts = 0
    let fired = 0
    try {
      process.kill = () => {
        attempts += 1
        const error = new Error("mock EPERM")
        error.code = "EPERM"
        throw error
      }
      const watchdog = idMod.startParentWatchdog({
        ppid: 982002,
        intervalMs: 10,
        resolveStartTime: async () => null,
        onParentExited: () => {
          fired += 1
        },
      })
      try {
        await waitFor(() => attempts >= 4, 1_500, "EPERM watchdog ticks")
        await sleep(30)
        assert.equal(fired, 0, "EPERM must fail-open and never trigger exit")
      } finally {
        watchdog.stop()
      }
    } finally {
      process.kill = originalKill
    }
  }
})

// ---------------------------------------------------------------------------
// 7. M1.3 Markdown static constraints & pure-DOM behavior
// ---------------------------------------------------------------------------

class FakeNode {
  constructor(tag, text) {
    this.nodeType = tag === null ? 3 : tag === "#fragment" ? 11 : 1
    this.tagName = this.nodeType === 1 ? String(tag).toUpperCase() : undefined
    this.className = ""
    this.dataset = {}
    this.attributes = {}
    this.style = {}
    this.childNodes = []
    this._text = text ?? ""
    this.classList = {
      add: (...names) => {
        const set = new Set(String(this.className).split(/\s+/).filter(Boolean))
        for (const name of names) set.add(name)
        this.className = [...set].join(" ")
      },
      remove: (...names) => {
        const remove = new Set(names)
        this.className = String(this.className)
          .split(/\s+/)
          .filter((name) => name && !remove.has(name))
          .join(" ")
      },
      contains: (name) => String(this.className).split(/\s+/).includes(name),
      toggle: (name, force) => {
        const has = this.classList.contains(name)
        const next = force === undefined ? !has : Boolean(force)
        if (next) this.classList.add(name)
        else this.classList.remove(name)
        return next
      },
    }
  }
  get textContent() {
    if (this.nodeType === 3) return this._text
    if (this.childNodes.length) return this.childNodes.map((child) => child.textContent ?? "").join("")
    return this._text
  }
  set textContent(value) {
    this._text = String(value ?? "")
    if (this.nodeType !== 3) this.childNodes = []
  }
  get firstChild() {
    return this.childNodes[0] ?? null
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] ?? null
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node === undefined || node === null) continue
      if (typeof node === "string") this.childNodes.push(new FakeNode(null, node))
      else this.childNodes.push(node)
    }
  }
  appendChild(node) {
    if (node === undefined || node === null) return node
    this.childNodes.push(node)
    return node
  }
  removeChild(node) {
    const index = this.childNodes.indexOf(node)
    if (index >= 0) this.childNodes.splice(index, 1)
    return node
  }
  replaceChildren(...nodes) {
    this.childNodes = []
    this._text = ""
    this.append(...nodes)
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value)
    if (name === "class") this.className = String(value)
  }
  getAttribute(name) {
    return this.attributes[name]
  }
}

function collectNodes(node, out = []) {
  out.push(node)
  for (const child of node.childNodes ?? []) collectNodes(child, out)
  return out
}

function nodesByTag(fragment, tag) {
  const upper = tag.toUpperCase()
  return collectNodes(fragment).filter((node) => node.nodeType === 1 && node.tagName === upper)
}

async function renderMarkdown(markdown, text) {
  const createdTags = []
  const previousDocument = globalThis.document
  const previousNode = globalThis.Node
  globalThis.Node = { ELEMENT_NODE: 1, TEXT_NODE: 3, DOCUMENT_FRAGMENT_NODE: 11 }
  globalThis.document = {
    createElement: (tag) => {
      createdTags.push(String(tag).toUpperCase())
      return new FakeNode(tag)
    },
    createElementNS: (_ns, tag) => {
      createdTags.push(String(tag).toUpperCase())
      return new FakeNode(tag)
    },
    createDocumentFragment: () => new FakeNode("#fragment"),
    createTextNode: (value) => new FakeNode(null, value),
  }
  try {
    return { fragment: markdown.renderSafeMarkdown(text), createdTags }
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
    if (previousNode === undefined) delete globalThis.Node
    else globalThis.Node = previousNode
  }
}

test("W2-A M1.3 markdown.ts: static zero innerHTML/no auto <a>/supports strong-em-del-ol-blockquote", async () => {
  const source = await readFile(path.join(root, "src/ui/components/markdown.ts"), "utf8")
  const code = stripComments(source)
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML/.test(code), false, "markdown renderer must never touch innerHTML/outerHTML/insertAdjacentHTML")
  assert.equal(/createElement\s*\(\s*["']a["']\s*\)/.test(code), false, "must not create anchor via createElement")
  assert.equal(/\bel\s*\(\s*["']a["']/.test(code), false, "must not create anchor via el helper")
  assert.equal(/setAttribute\s*\(\s*["']href["']/.test(code), false, "must not set href attributes (no auto-linking)")
  assert.equal(/<\s*a[\s>]/i.test(code), false, "must not emit raw <a> HTML strings")
  for (const tag of ["strong", "em", "del", "ol", "blockquote"]) {
    assert.ok(
      new RegExp(`["']${tag}["']`).test(code),
      `markdown.ts must reference the ${tag} tag for pure-DOM rendering`,
    )
  }
  assert.ok(code.includes("`"), "markdown.ts must keep inline-code backtick handling")
})

test("W2-A M1.3 markdown renderSafeMarkdown: CJK emphasis, snake_case, strikethrough, code-first, unclosed, XSS, ordered list, blockquote", async () => {
  const md = await loadBundle("v031-markdown", "src/ui/components/markdown.ts")

  // 1) CJK bold with surrounding Chinese text.
  {
    const { fragment } = await renderMarkdown(md, "中文**加粗**测试")
    assert.equal(fragment.textContent, "中文加粗测试")
    const strongs = nodesByTag(fragment, "strong")
    assert.deepEqual(strongs.map((node) => node.textContent), ["加粗"], "中文**加粗**测试 renders strong")
  }

  // 2) CJK punctuation around bold (fullwidth parens remain intact).
  {
    const { fragment } = await renderMarkdown(md, "（**重点**）")
    assert.equal(fragment.textContent, "（重点）", "CJK punctuation must not disable emphasis")
    assert.deepEqual(nodesByTag(fragment, "strong").map((node) => node.textContent), ["重点"])
  }

  // 3) snake_case must remain plain text (no accidental italic/emphasis).
  {
    const { fragment } = await renderMarkdown(md, "foo_bar_baz")
    assert.equal(fragment.textContent, "foo_bar_baz", "snake_case underscores must stay literal")
    assert.equal(nodesByTag(fragment, "em").length, 0, "snake_case must not create <em>")
    assert.equal(nodesByTag(fragment, "strong").length, 0, "snake_case must not create <strong>")
    assert.equal(nodesByTag(fragment, "i").length, 0, "snake_case must not create <i>")
    assert.equal(nodesByTag(fragment, "b").length, 0, "snake_case must not create <b>")
  }

  // 4) Strikethrough.
  {
    const { fragment } = await renderMarkdown(md, "~~删除线~~")
    assert.equal(fragment.textContent, "删除线")
    assert.deepEqual(nodesByTag(fragment, "del").map((node) => node.textContent), ["删除线"], "~~text~~ renders <del>")
  }

  // 5) Code span takes priority over emphasis markers inside it.
  {
    const { fragment } = await renderMarkdown(md, "`**not bold**`")
    assert.equal(fragment.textContent, "**not bold**", "code span keeps literal markers")
    assert.equal(nodesByTag(fragment, "strong").length, 0, "** inside code span must not become strong")
    const codes = nodesByTag(fragment, "code")
    assert.ok(codes.some((node) => node.textContent === "**not bold**"), "inline code node carries literal content")
  }

  // 6) Unclosed emphasis delimiter is handled literally (no strong, no crash).
  {
    const { fragment } = await renderMarkdown(md, "**abc")
    assert.equal(nodesByTag(fragment, "strong").length, 0, "unclosed ** must not create strong")
    assert.ok(fragment.textContent.includes("abc"), "text after unclosed ** is preserved")
    assert.ok(fragment.textContent.includes("**"), "unclosed ** delimiter is preserved literally")
  }

  // 7) Raw HTML/XSS payload is inert text, never an element.
  {
    const payload = "<script>alert(1)</script>"
    const { fragment, createdTags } = await renderMarkdown(md, payload)
    assert.equal(fragment.textContent, payload, "raw HTML payload must be preserved as plain text")
    assert.equal(nodesByTag(fragment, "script").length, 0, "must never create <script> element")
    assert.equal(createdTags.includes("SCRIPT"), false, "document.createElement('script') must never be called")
  }

  // 8) Ordered list.
  {
    const { fragment } = await renderMarkdown(md, "1. a\n2. b")
    const lists = nodesByTag(fragment, "ol")
    assert.equal(lists.length, 1, "ordered list renders <ol>")
    const items = nodesByTag(lists[0], "li")
    assert.deepEqual(items.map((item) => item.textContent.trim()), ["a", "b"], "ordered list items parsed")
  }

  // 9) Blockquote.
  {
    const { fragment } = await renderMarkdown(md, "> quote")
    const quotes = nodesByTag(fragment, "blockquote")
    assert.equal(quotes.length, 1, "blockquote renders <blockquote>")
    assert.equal(quotes[0].textContent.trim(), "quote", "quote marker stripped, content preserved")
  }

  // 10) Simple italic still works.
  {
    const { fragment } = await renderMarkdown(md, "*斜体*")
    assert.deepEqual(nodesByTag(fragment, "em").map((node) => node.textContent), ["斜体"], "*text* renders <em>")
  }
})

// ---------------------------------------------------------------------------
// 8. M1 Should-Have progress notifications
// ---------------------------------------------------------------------------

test("W2-A M1 progress notifications: strictly gated on _meta.progressToken + CLI_TEAM_PROGRESS_NOTIFY !== '0'", async () => {
  const indexSrc = await readFile(path.join(root, "src/server/index.ts"), "utf8")
  const coreSrc = await readFile(path.join(root, "src/server/core.ts"), "utf8")
  const waitSrc = stripComments(await readFile(path.join(root, "src/server/tools/dispatch-wait.ts"), "utf8"))

  // index.ts: validates _meta.progressToken (string | finite number), drops other types, then calls callToolWithMeta.
  assert.match(indexSrc, /const\s+meta\s*=\s*isRecord\(\s*params\._meta\s*\)/, "index.ts builds meta from params._meta")
  assert.match(indexSrc, /const\s+rawToken\s*=\s*meta\.progressToken/, "index.ts reads _meta.progressToken")
  assert.match(
    indexSrc,
    /typeof\s+rawToken\s*===\s*["']string["']\s*\|\|\s*\(\s*typeof\s+rawToken\s*===\s*["']number["']\s*&&\s*Number\.isFinite\(\s*rawToken\s*\)\s*\)/,
    "index.ts accepts only string or finite number progressToken",
  )
  assert.match(indexSrc, /delete\s+meta\.progressToken/, "index.ts deletes invalid progressToken")
  assert.match(indexSrc, /callToolWithMeta\(\s*params\.name\s*,\s*params\.arguments\s*,\s*meta\s*,/, "index.ts forwards sanitized meta")
  assert.equal(indexSrc.includes("notifications/progress"), false, "index.ts never directly emits notifications/progress")

  // core.ts: notifications/progress only inside the token+env gated branch.
  assert.match(coreSrc, /const\s+rawToken\s*=\s*meta\.progressToken/, "core.ts reads _meta.progressToken")
  const envGateIdx = coreSrc.search(/CLI_TEAM_PROGRESS_NOTIFY\s*!==\s*["']0["']/)
  assert.ok(envGateIdx > 0, "core.ts checks CLI_TEAM_PROGRESS_NOTIFY !== '0'")
  const gateWindow = coreSrc.slice(Math.max(0, envGateIdx - 300), envGateIdx + 160)
  assert.match(gateWindow, /progressToken\s*!==\s*undefined/, "core.ts gate also requires progressToken present in the same condition")
  const gateIdx = coreSrc.indexOf("progressToken !== undefined")
  const notifyMatches = [...coreSrc.matchAll(/notifications\/progress/g)]
  assert.equal(notifyMatches.length, 1, "core.ts must have a single notifications/progress emission site")
  const notifyIdx = notifyMatches[0].index
  assert.ok(gateIdx > 0 && notifyIdx > gateIdx, "notifications/progress emission sits after the progressToken + env gate")
  const onProgressIdx = coreSrc.indexOf("context.onProgress =")
  assert.ok(onProgressIdx > gateIdx, "context.onProgress is only assigned inside the gated branch")
  const fallbackCallMatches = [...coreSrc.matchAll(/return\s+await\s+callTool\(\s*name\s*,\s*args\s*,\s*context\s*,\s*\{\s*store\s*,\s*tasks\s*,\s*health\s*\}\s*\)/g)]
  assert.ok(fallbackCallMatches.length >= 1, "core.ts has ungated fallback callTool path")
  const fallbackIdx = fallbackCallMatches[fallbackCallMatches.length - 1].index
  assert.ok(notifyIdx < fallbackIdx, "notifications/progress emission is inside gated branch, before ungated fallback")
  assert.ok(onProgressIdx < fallbackIdx, "context.onProgress wiring is inside gated branch, before ungated fallback")

  // dispatch-wait.ts: optional onProgress only; never emits protocol notifications itself.
  assert.equal(waitSrc.includes("notifications/progress"), false, "dispatch-wait.ts must not emit notifications/progress directly")
  assert.equal(waitSrc.includes("writeMessage"), false, "dispatch-wait.ts must not write MCP messages directly")
  assert.match(waitSrc, /if\s*\(\s*!onProgress\s*\)\s*return/, "progress emit returns early when onProgress absent")
  assert.match(waitSrc, /if\s*\(\s*onProgress\s*\)/, "progress polling only starts when onProgress supplied")
  assert.match(waitSrc, /onProgress\(\s*\{/, "dispatch-wait reports progress via injected callback")

  // Behavior: handleTeamWait works with no onProgress and calls onProgress when supplied.
  const waitMod = await loadBundle("v031-dispatch-wait", "src/server/tools/dispatch-wait.ts")
  const task = {
    id: "t1",
    providerId: "mock",
    providerName: "MockProvider",
    title: "Progress task",
    status: "running",
    events: [{ seq: 1, at: "2026-01-01T00:00:00.000Z", type: "raw", role: "system", text: "tick" }],
  }
  const makeDeps = () => ({
    store: {
      getTask: (id) => (id === "t1" ? task : undefined),
      listTasks: () => [task],
    },
    tasks: {
      wait: async () => ({ tasks: [task], timedOut: false, cancelled: false, waitingApproval: false, waitedMs: 0 }),
    },
    health: {},
  })
  const resultWithout = await waitMod.handleTeamWait({ taskIds: ["t1"], timeoutMs: 0 }, { cwd: root, additionalDirectories: [] }, makeDeps())
  assert.ok(resultWithout.content[0].text.includes("t1"), "team_wait works without onProgress")
  const updates = []
  const resultWith = await waitMod.handleTeamWait(
    { taskIds: ["t1"], timeoutMs: 0 },
    { cwd: root, additionalDirectories: [], onProgress: (update) => updates.push(update) },
    makeDeps(),
  )
  assert.ok(resultWith.content[0].text.includes("t1"))
  assert.ok(updates.length >= 1, "onProgress receives at least the initial progress update")
  assert.equal(typeof updates[0].progress, "number")
  assert.equal(updates[0].total, 1)
  assert.equal(typeof updates[0].message, "string")
})

// ---------------------------------------------------------------------------
// 9. W3 V1 guardrails (36 -> 35 tools, deleted tools, cat asset resources)
// ---------------------------------------------------------------------------

let harnessPromise = null
async function loadHarness() {
  if (harnessPromise) return harnessPromise
  harnessPromise = (async () => {
    const outfile = path.join(tempRoot, "v031-harness.mjs")
    await build({
      stdin: {
        contents: [
          `export { Store } from ${JSON.stringify(path.join(root, "src/server/store.ts"))};`,
          `export { ArchiveStore } from ${JSON.stringify(path.join(root, "src/server/core/archive-store.ts"))};`,
          `export { callTool, toolDefinitions, resourcesListResult, resourcesReadResult } from ${JSON.stringify(path.join(root, "src/server/tools.ts"))};`,
          `export { runtimeSessionNonce } from ${JSON.stringify(path.join(root, "src/server/runtime-auth.ts"))};`,
          `export { FEATURE_SWITCHES } from ${JSON.stringify(path.join(root, "src/shared/features.ts"))};`,
        ].join("\n"),
        resolveDir: root,
        loader: "ts",
      },
      outfile,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      logLevel: "silent",
    })
    return import(pathToFileURL(outfile).href)
  })()
  return harnessPromise
}

function pathsFor(dataDir) {
  return {
    root,
    data: dataDir,
    config: path.join(dataDir, "config.json"),
    runs: path.join(dataDir, "runs.json"),
    health: path.join(dataDir, "health.json"),
    modelsCache: path.join(dataDir, "models-cache.json"),
    tasks: path.join(dataDir, "tasks"),
    threads: path.join(dataDir, "threads"),
    logs: path.join(dataDir, "logs"),
    bundles: path.join(dataDir, "bundles"),
    assets: path.join(dataDir, "assets"),
    avatars: path.join(dataDir, "avatars"),
    auditDir: path.join(dataDir, "audit"),
    approvalAudit: path.join(dataDir, "audit", "approvals.jsonl"),
    mergeAudit: path.join(dataDir, "audit", "merges.jsonl"),
    writerLock: path.join(dataDir, "writer.lock.json"),
    tmp: path.join(dataDir, "tmp"),
  }
}

function makeTask(overrides = {}) {
  const at = overrides.createdAt ?? "2026-12-22T00:00:00.000Z"
  return {
    id: "t_base",
    runId: "run_base",
    providerId: "qoder",
    providerName: "Qoder CLI",
    title: "Task",
    prompt: "hello world",
    mode: "read",
    model: "",
    status: "succeeded",
    createdAt: at,
    finishedAt: overrides.status === "succeeded" ? at : undefined,
    cwd: root,
    resumeMode: "none",
    skillIds: [],
    injectedSkills: [],
    events: [],
    dependsOn: [],
    executionMode: "standalone",
    attempt: 1,
    progress: { phase: "done", label: "完成" },
    ...overrides,
  }
}

async function existsFile(file) {
  try {
    await stat(file)
    return true
  } catch {
    return false
  }
}

test("W3 V1 guardrails: 35 tools / 15 appOnlyWrite / 4 switches / removed tools / avatar & cat asset resources intact", async () => {
  const h = await loadHarness()
  const defs = h.toolDefinitions()
  assert.equal(defs.length, 35, "toolDefinitions() must expose exactly 35 tools in 0.31.0")
  assert.equal(new Set(defs.map((d) => d.name)).size, 35, "tool names must be unique")
  const appOnlyWrite = defs.filter((d) => d._meta?.appOnlyWrite === true)
  assert.equal(appOnlyWrite.length, 15, "appOnlyWrite tool count must remain 15")
  assert.ok(appOnlyWrite.some((d) => d.name === "team_session_manage"), "team_session_manage must remain appOnlyWrite")
  assert.equal(h.FEATURE_SWITCHES.length, 4, "FEATURE_SWITCHES must stay at 4 user-facing switches")

  for (const removed of ["team_config_get", "team_asset_upload"]) {
    assert.equal(defs.some((d) => d.name === removed), false, `${removed} must be retired from toolDefinitions()`)
  }
  const avatarDef = defs.find((d) => d.name === "team_avatar_read")
  assert.ok(avatarDef, "team_avatar_read must remain in toolDefinitions()")
  assert.equal(avatarDef.annotations?.readOnlyHint, true)
  const appSrc = stripComments(await readFile(path.join(root, "src/ui/app.ts"), "utf8"))
  assert.match(appSrc, /team_avatar_read/, "app.ts must keep an active team_avatar_read reference")

  // catAssetResourceUri must remain wired in both resourcesListResult and resourcesReadResult.
  const toolsSrc = stripComments(await readFile(path.join(root, "src/server/tools.ts"), "utf8"))
  assert.match(toolsSrc, /catAssetResourceUri\s*\(\s*["']\{providerId\}["']\s*\)/, "resourcesListResult template must use catAssetResourceUri")
  assert.match(toolsSrc, /parseCatAssetResourceUri\s*\(/, "resourcesReadResult must parse cat asset URIs")
  const listed = h.resourcesListResult()
  const templates = Array.isArray(listed.resourceTemplates) ? listed.resourceTemplates : []
  assert.ok(
    templates.some((item) => {
      const template = typeof item?.uriTemplate === "string" ? item.uriTemplate : ""
      return template.startsWith("cli-team://asset/cat/") && decodeURIComponent(template).endsWith("{providerId}")
    }),
    "resourcesListResult must keep the cat asset resource template",
  )
  await assert.rejects(
    () => h.resourcesReadResult("cli-team://asset/cat/provider-x"),
    /素材读取需要 Store 实例/,
    "resourcesReadResult must keep the cat asset read branch",
  )
})

// ---------------------------------------------------------------------------
// 10. W3 M2 reversible archive round-trip & boundaries
// ---------------------------------------------------------------------------

test("W3 M2 archiveSession/unarchiveSession: full reversible round-trip, tombstone/manifest/intent hygiene, audit & thread byte-identical", async () => {
  const h = await loadHarness()
  const dataDir = await mkdtemp(path.join(tempRoot, "v031-m2-roundtrip-"))
  const paths = pathsFor(dataDir)
  await mkdir(paths.tasks, { recursive: true })
  await mkdir(paths.threads, { recursive: true })
  await mkdir(paths.auditDir, { recursive: true })
  const taskId = "t_m2_roundtrip"
  const runId = "run_m2_roundtrip"
  const threadId = "thread-m2-roundtrip"
  const iso = "2026-12-22T00:00:00.000Z"
  await writeFile(
    paths.runs,
    `${JSON.stringify([{ id: runId, title: "M2 run", createdAt: iso, taskIds: [taskId], status: "completed", executionMode: "standalone" }])}\n`,
    "utf8",
  )
  const threadFile = path.join(paths.threads, `${threadId}.jsonl`)
  const threadBytes = Buffer.from(`${JSON.stringify({ turnId: "turn-1", role: "user", content: "保留线程", timestamp: iso })}\n`, "utf8")
  await writeFile(threadFile, threadBytes)
  const auditBytes = Buffer.from(
    `${JSON.stringify({ seq: 1, taskId, decision: "allow", at: iso, note: "审批审计不可改写" })}\n`,
    "utf8",
  )
  await writeFile(paths.approvalAudit, auditBytes)

  const store = new h.Store(paths)
  await store.init()
  try {
    store.addTask(makeTask({
      id: taskId,
      runId,
      sessionId: "sess_m2_roundtrip",
      threadId,
      title: "M2 roundtrip",
      result: "kept result",
      status: "succeeded",
      finishedAt: iso,
    }))
    await store.flushAll()
    const activeFile = path.join(paths.tasks, `${taskId}.json`)
    const archiveFile = path.join(dataDir, "archive", "tasks", `${taskId}.json`)
    const manifestFile = path.join(dataDir, "archive", "manifest.json")
    const intentFile = path.join(dataDir, "archive", "intent.json")
    assert.equal(await existsFile(activeFile), true)

    const meta = await store.archiveSession(taskId)
    assert.equal(meta.id, taskId)
    assert.equal(await existsFile(activeFile), false, "active tasks/<id>.json must be removed on archive")
    assert.equal(await existsFile(archiveFile), true, "archive/tasks/<id>.json must exist")
    const archived = JSON.parse(await readFile(archiveFile, "utf8"))
    assert.equal(archived.id, taskId)
    assert.equal(archived.sessionId, "sess_m2_roundtrip")
    const manifest = JSON.parse(await readFile(manifestFile, "utf8"))
    assert.equal(manifest.version, 1)
    assert.ok(manifest.entries.some((entry) => entry.id === taskId), "manifest.json must list archived task")
    const runsAfterArchive = JSON.parse(await readFile(paths.runs, "utf8"))
    assert.ok(
      (runsAfterArchive.find((run) => run.id === runId)?.deletedIds ?? []).includes(taskId),
      "runs.<run>.deletedIds must carry the tombstone",
    )
    assert.equal(await existsFile(intentFile), false, "intent.json must be cleared after successful archive")
    assert.equal(store.getTask(taskId), undefined, "archived task must leave active lookup")
    assert.ok(await existsFile(threadFile), "thread JSONL must be retained")
    assert.deepEqual(await readFile(threadFile), threadBytes, "thread JSONL must stay byte-identical")
    assert.ok(await existsFile(paths.approvalAudit), "approval audit must be retained")
    assert.deepEqual(await readFile(paths.approvalAudit), auditBytes, "audit/approvals.jsonl must stay byte-identical")

    const restored = await store.unarchiveSession(taskId)
    assert.equal(restored.id, taskId)
    assert.equal(await existsFile(activeFile), true, "unarchive must restore tasks/<id>.json")
    assert.equal(await existsFile(archiveFile), false, "unarchive must remove archive/tasks/<id>.json")
    const restoredDisk = JSON.parse(await readFile(activeFile, "utf8"))
    assert.equal(restoredDisk.id, taskId)
    assert.equal(restoredDisk.result, "kept result")
    const manifestAfter = JSON.parse(await readFile(manifestFile, "utf8"))
    assert.equal(manifestAfter.entries.some((entry) => entry.id === taskId), false, "manifest entry must be removed")
    const runsAfterRestore = JSON.parse(await readFile(paths.runs, "utf8"))
    assert.equal(
      (runsAfterRestore.find((run) => run.id === runId)?.deletedIds ?? []).includes(taskId),
      false,
      "runs.deletedIds tombstone must be cleared",
    )
    assert.equal(await existsFile(intentFile), false, "intent.json must be cleared after successful unarchive")
    assert.equal(store.getTask(taskId)?.id, taskId, "restored task must be active again")
    assert.deepEqual(await readFile(threadFile), threadBytes, "thread JSONL remains byte-identical after unarchive")
    assert.deepEqual(await readFile(paths.approvalAudit), auditBytes, "audit JSONL remains byte-identical after unarchive")
  } finally {
    await store.releaseWriterLock()
  }
})

test("W3 M2 archive boundaries: active tasks refused; read-only and CLI_TEAM_SESSION_ARCHIVE=0 refuse archive/unarchive", async () => {
  const h = await loadHarness()
  const dataDir = await mkdtemp(path.join(tempRoot, "v031-m2-boundaries-"))
  const paths = pathsFor(dataDir)
  const store = new h.Store(paths)
  await store.init()
  const prevArchiveEnv = process.env.CLI_TEAM_SESSION_ARCHIVE
  try {
    for (const status of ["running", "queued", "waiting_approval"]) {
      const id = `t_m2_active_${status}`
      store.addTask(makeTask({ id, status, progress: { phase: "working", label: "活跃" } }))
      await store.flushAll()
      await assert.rejects(
        () => store.archiveSession(id),
        /活跃状态|禁止归档/,
        `${status} task must be refused by archiveSession`,
      )
    }

    store.addTask(makeTask({ id: "t_m2_ro_keep", status: "succeeded" }))
    store.addTask(makeTask({ id: "t_m2_ro_archived", status: "succeeded" }))
    await store.flushAll()
    await store.archiveSession("t_m2_ro_archived")

    process.env.CLI_TEAM_SESSION_ARCHIVE = "0"
    await assert.rejects(() => store.archiveSession("t_m2_ro_keep"), /归档已禁用|CLI_TEAM_SESSION_ARCHIVE=0/)
    await assert.rejects(() => store.unarchiveSession("t_m2_ro_archived"), /归档已禁用|CLI_TEAM_SESSION_ARCHIVE=0/)
    if (prevArchiveEnv === undefined) delete process.env.CLI_TEAM_SESSION_ARCHIVE
    else process.env.CLI_TEAM_SESSION_ARCHIVE = prevArchiveEnv

    store.markReadOnly("simulated M2 read-only")
    await assert.rejects(() => store.archiveSession("t_m2_ro_keep"), /只读/)
    await assert.rejects(() => store.unarchiveSession("t_m2_ro_archived"), /只读/)
    assert.equal(
      await existsFile(path.join(dataDir, "archive", "tasks", "t_m2_ro_archived.json")),
      true,
      "read-only refusal must leave archived task intact",
    )
  } finally {
    if (prevArchiveEnv === undefined) delete process.env.CLI_TEAM_SESSION_ARCHIVE
    else process.env.CLI_TEAM_SESSION_ARCHIVE = prevArchiveEnv
    await store.releaseWriterLock()
  }
})

test("W3 M2 recoverPendingIntent: reconciles simulated interrupted archive and unarchive intents", async () => {
  const h = await loadHarness()
  const iso = "2026-12-22T00:00:00.000Z"

  // (a) Interrupted archive: archive copy landed, active file vanished, manifest/tombstone lagging.
  {
    const dataDir = await mkdtemp(path.join(tempRoot, "v031-m2-recover-archive-"))
    const tasksDir = path.join(dataDir, "tasks")
    const archiveTasksDir = path.join(dataDir, "archive", "tasks")
    await mkdir(tasksDir, { recursive: true })
    await mkdir(archiveTasksDir, { recursive: true })
    const taskId = "t_m2_recover_archive"
    const runId = "run_m2_recover_archive"
    await writeFile(
      path.join(dataDir, "runs.json"),
      `${JSON.stringify([{ id: runId, title: "recover", createdAt: iso, taskIds: [taskId], status: "completed", executionMode: "standalone" }])}\n`,
      "utf8",
    )
    const body = makeTask({ id: taskId, runId, title: "Interrupted archive", status: "succeeded", finishedAt: iso, sessionId: "sess_rec" })
    await writeFile(path.join(archiveTasksDir, `${taskId}.json`), `${JSON.stringify(body)}\n`, "utf8")
    const archive = new h.ArchiveStore(dataDir)
    await archive.writeIntent({ action: "archive", taskId, taskFile: path.join(tasksDir, `${taskId}.json`) })
    assert.equal(await existsFile(archive.intentFile), true)

    assert.equal(await archive.recoverPendingIntent(), true)
    assert.equal(await existsFile(archive.intentFile), false, "recoverPendingIntent must clear intent")
    const manifest = JSON.parse(await readFile(archive.manifestFile, "utf8"))
    assert.ok(manifest.entries.some((entry) => entry.id === taskId), "recovered archive must be added to manifest")
    const runs = JSON.parse(await readFile(path.join(dataDir, "runs.json"), "utf8"))
    assert.ok((runs.find((run) => run.id === runId)?.deletedIds ?? []).includes(taskId), "recovered archive must set tombstone")
    assert.equal(await existsFile(path.join(archiveTasksDir, `${taskId}.json`)), true)
  }

  // (b) Interrupted unarchive: restored active copy landed, archive remnant/manifest/tombstone lagging.
  {
    const dataDir = await mkdtemp(path.join(tempRoot, "v031-m2-recover-unarchive-"))
    const tasksDir = path.join(dataDir, "tasks")
    const archiveTasksDir = path.join(dataDir, "archive", "tasks")
    await mkdir(tasksDir, { recursive: true })
    await mkdir(archiveTasksDir, { recursive: true })
    const taskId = "t_m2_recover_unarchive"
    const runId = "run_m2_recover_unarchive"
    const body = makeTask({ id: taskId, runId, title: "Interrupted unarchive", status: "succeeded", finishedAt: iso, sessionId: "sess_rec" })
    const activeFile = path.join(tasksDir, `${taskId}.json`)
    const archiveFile = path.join(archiveTasksDir, `${taskId}.json`)
    const manifestFile = path.join(dataDir, "archive", "manifest.json")
    await writeFile(activeFile, `${JSON.stringify(body)}\n`, "utf8")
    await writeFile(archiveFile, `${JSON.stringify(body)}\n`, "utf8")
    await writeFile(
      manifestFile,
      `${JSON.stringify({
        version: 1,
        entries: [{
          id: taskId,
          runId,
          sessionId: "sess_rec",
          providerId: "qoder",
          providerName: "Qoder CLI",
          title: body.title,
          cwd: root,
          status: "succeeded",
          createdAt: iso,
          finishedAt: iso,
          archivedAt: iso,
        }],
      })}\n`,
      "utf8",
    )
    await writeFile(
      path.join(dataDir, "runs.json"),
      `${JSON.stringify([{ id: runId, title: "recover", createdAt: iso, taskIds: [taskId], status: "completed", executionMode: "standalone", deletedIds: [taskId] }])}\n`,
      "utf8",
    )
    const archive = new h.ArchiveStore(dataDir)
    await archive.writeIntent({ action: "unarchive", taskId, taskFile: activeFile })
    assert.equal(await existsFile(archive.intentFile), true)

    assert.equal(await archive.recoverPendingIntent(), true)
    assert.equal(await existsFile(archive.intentFile), false, "recoverPendingIntent must clear intent")
    assert.equal(await existsFile(archiveFile), false, "recovered unarchive must remove archive copy")
    assert.equal(await existsFile(activeFile), true, "restored active file must remain")
    const manifest = JSON.parse(await readFile(manifestFile, "utf8"))
    assert.equal(manifest.entries.some((entry) => entry.id === taskId), false, "recovered unarchive must clear manifest entry")
    const runs = JSON.parse(await readFile(path.join(dataDir, "runs.json"), "utf8"))
    assert.equal(
      (runs.find((run) => run.id === runId)?.deletedIds ?? []).includes(taskId),
      false,
      "recovered unarchive must clear tombstone",
    )
  }
})

// ---------------------------------------------------------------------------
// 11. W3 HD-04 assertTaskOwner fail-closed
// ---------------------------------------------------------------------------

test("W3 HD-04 assertTaskOwner: missing/unknown taskId rejected; archived task rejects foreign session and allows owner session", async () => {
  const h = await loadHarness()
  const dataDir = await mkdtemp(path.join(tempRoot, "v031-hd04-owner-"))
  const paths = pathsFor(dataDir)
  const store = new h.Store(paths)
  await store.init()
  const deps = {
    store,
    tasks: {
      archiveSession: (id) => store.archiveSession(id),
      unarchiveSession: (id) => store.unarchiveSession(id),
      cancel: async () => {
        throw new Error("unexpected team_cancel dispatch")
      },
    },
    health: {},
  }
  try {
    const nonce = h.runtimeSessionNonce()
    const context = (sessionId) => ({ additionalDirectories: [], sessionId, sessionNonce: nonce })

    for (const [name, args] of [
      ["team_cancel", {}],
      ["team_session_manage", { action: "unarchive" }],
    ]) {
      const result = await h.callTool(name, args, context("sess_owner"), deps)
      assert.equal(result.isError, true, `${name} with missing taskId must fail closed`)
      assert.match(result.content[0].text, /taskId|归属校验|未找到/, `${name} error must mention taskId/ownership/not-found`)
    }

    const unknown = await h.callTool(
      "team_cancel",
      { taskId: "t_m2_does_not_exist" },
      context("sess_owner"),
      deps,
    )
    assert.equal(unknown.isError, true, "unknown taskId write must fail closed")
    assert.match(unknown.content[0].text, /任务归属校验失败：未找到任务/, "unknown taskId must surface ownership/not-found error")

    const taskId = "t_m2_owner_guard"
    store.addTask(makeTask({ id: taskId, sessionId: "sess_owner", status: "succeeded" }))
    await store.flushAll()
    await store.archiveSession(taskId)
    const activeFile = path.join(paths.tasks, `${taskId}.json`)
    assert.equal(await existsFile(activeFile), false, "task must be archived before ownership check")

    const foreign = await h.callTool(
      "team_session_manage",
      { action: "unarchive", taskId },
      context("sess_intruder"),
      deps,
    )
    assert.equal(foreign.isError, true, "foreign session must not unarchive owner's task")
    assert.match(foreign.content[0].text, /任务归属校验失败：仅允许创建该任务的宿主会话执行/)
    assert.equal(await existsFile(activeFile), false, "rejected unarchive must not restore task")

    const owner = await h.callTool(
      "team_session_manage",
      { action: "unarchive", taskId },
      context("sess_owner"),
      deps,
    )
    assert.equal(owner.isError, undefined, `owner session with valid nonce must succeed: ${JSON.stringify(owner)}`)
    assert.equal(owner.structuredContent?.action, "unarchive")
    assert.equal(owner.structuredContent?.archived, false)
    assert.equal(await existsFile(activeFile), true, "owner unarchive must restore task file")
    assert.equal(store.getTask(taskId)?.id, taskId)
  } finally {
    await store.releaseWriterLock()
  }
})

// ---------------------------------------------------------------------------
// 12. W3 M4 Index v2 hit/stub/rT/tamper-fallback/rollback
// ---------------------------------------------------------------------------

test("W3 M4 Index v2: write-through stamps, restart hit stubs terminal tasks, active forced full read, rT skip, tamper/corrupt fallback, env rollback", async () => {
  const h = await loadHarness()
  const dataDir = await mkdtemp(path.join(tempRoot, "v031-m4-index-"))
  const paths = pathsFor(dataDir)
  await mkdir(paths.tasks, { recursive: true })
  const termId = "t_m4_terminal"
  const activeId = "t_m4_active"
  const termFile = path.join(paths.tasks, `${termId}.json`)
  const activeFile = path.join(paths.tasks, `${activeId}.json`)
  const indexPath = path.join(dataDir, "tasks-index.json")
  const iso = "2026-12-22T00:00:00.000Z"
  const event = (seq, text) => ({ seq, at: iso, type: "message", role: "assistant", text })
  const terminalTask = makeTask({
    id: termId,
    runId: "run_m4",
    title: "M4 terminal",
    prompt: "terminal prompt body",
    status: "succeeded",
    finishedAt: iso,
    events: [event(1, "terminal event")],
    result: "terminal result",
  })
  const activeTask = makeTask({
    id: activeId,
    runId: "run_m4",
    title: "M4 active",
    prompt: "active prompt body",
    status: "running",
    finishedAt: undefined,
    ownerPid: process.pid,
    // Deliberately not this process's real start token: rT() treats it as a live foreign owner and skips recovery.
    ownerStartTime: "foreign-owner-start-token",
    events: [event(1, "active event")],
    progress: { phase: "working", label: "运行中" },
  })

  // (1) Write-through: addTask + flushAll writes version 2 with per-file mtime/size stamps.
  const storeA = new h.Store(paths)
  await storeA.init()
  storeA.addTask(terminalTask)
  storeA.addTask(activeTask)
  await storeA.flushAll()
  const indexAfterWrite = JSON.parse(await readFile(indexPath, "utf8"))
  assert.equal(indexAfterWrite.version, 2, "tasks-index.json must be version 2")
  assert.equal(indexAfterWrite.entries.length, 2)
  for (const entry of indexAfterWrite.entries) {
    assert.equal(typeof entry.fileMtimeMs, "number", `${entry.id} must carry fileMtimeMs`)
    assert.equal(typeof entry.fileSize, "number", `${entry.id} must carry fileSize`)
    assert.ok(Number.isFinite(entry.fileMtimeMs) && entry.fileSize > 0)
    const info = await stat(path.join(paths.tasks, `${entry.id}.json`))
    assert.ok(Math.abs(info.mtimeMs - entry.fileMtimeMs) < 1, `${entry.id} fileMtimeMs matches live file`)
    assert.equal(info.size, entry.fileSize, `${entry.id} fileSize matches live file`)
  }
  await storeA.releaseWriterLock()
  const termBytesBefore = await readFile(termFile)
  const activeBytesBefore = await readFile(activeFile)

  // (2) Restart hit: terminal task becomes an indexed stub (no full read/hydration), active task full reads.
  const storeB = new h.Store(paths)
  await storeB.init()
  try {
    assert.ok(storeB.getTasksIndexHitCount() >= 1, "valid v2 index must register a hit on restart")
    assert.equal(storeB.getTasksIndexRebuildCount(), 0, "valid v2 index hit must not rebuild")
    assert.equal(storeB.session.indexedStubs.has(termId), true, "terminal task must be projected as an indexed stub")
    assert.equal(storeB.session.tasks.has(termId), false, "rT() must not hydrate terminal tasks")
    assert.equal(storeB.session.indexedStubs.has(activeId), false, "active task must be fully loaded, not stubbed")
    const activeMem = storeB.session.tasks.get(activeId)
    assert.ok(activeMem, "active task must be resident after init")
    assert.equal(activeMem.prompt, "active prompt body", "active task full body must be read")
    assert.ok(activeMem.events.some((item) => item.text === "active event"), "active task events must be loaded")

    // First listTasks() projects the terminal stub without hydrating/reading its full body.
    const listed = storeB.listTasks()
    const listedTerminal = listed.find((task) => task.id === termId)
    assert.ok(listedTerminal, "listTasks must include terminal stub")
    assert.equal(listedTerminal.prompt, "", "listed terminal stub must not carry full prompt")
    assert.equal(listedTerminal.events.length, 0, "listed terminal stub must not carry full events")
    assert.equal(storeB.session.indexedStubs.has(termId), true, "listTasks must not hydrate terminal stub")
    assert.equal(storeB.session.tasks.has(termId), false, "listTasks must not read terminal full body")
    assert.deepEqual(await readFile(termFile), termBytesBefore, "terminal file must stay untouched during init/rT/listTasks")
    assert.deepEqual(await readFile(activeFile), activeBytesBefore, "live foreign-owned active file must not be recovered/rewritten")
  } finally {
    await storeB.releaseWriterLock()
  }

  // (3a) Size/file tamper: terminal file body changes -> stamp mismatch -> full scan + rebuild v2.
  const tampered = { ...terminalTask, title: "M4 terminal tampered body", prompt: "tampered prompt body longer than before" }
  await writeFile(termFile, `${JSON.stringify(tampered)}\n`, "utf8")
  const storeC = new h.Store(paths)
  await storeC.init()
  try {
    assert.equal(storeC.getTasksIndexHitCount(), 0, "size tamper must invalidate index hit")
    assert.equal(storeC.getTasksIndexRebuildCount(), 1, "size tamper must trigger full-scan rebuild")
    const rebuilt = JSON.parse(await readFile(indexPath, "utf8"))
    assert.equal(rebuilt.version, 2)
    const info = await stat(termFile)
    const entry = rebuilt.entries.find((item) => item.id === termId)
    assert.ok(entry)
    assert.equal(entry.fileSize, info.size, "rebuilt entry fileSize must match tampered file")
    assert.ok(Math.abs(entry.fileMtimeMs - info.mtimeMs) < 1, "rebuilt entry fileMtimeMs must match tampered file")
    assert.equal(storeC.session.tasks.has(termId), true, "full scan after tamper must hydrate terminal task")
    assert.equal(storeC.session.tasks.get(termId)?.prompt, tampered.prompt)
  } finally {
    await storeC.releaseWriterLock()
  }

  // (3b) mtime-only tamper: utimes changes stamp without changing size/content -> rebuild.
  const oldStat = await stat(termFile)
  const bumped = new Date(oldStat.mtimeMs + 5_000)
  await utimes(termFile, bumped, bumped)
  const bumpedStat = await stat(termFile)
  assert.equal(bumpedStat.size, oldStat.size, "mtime-only tamper must keep size unchanged")
  assert.notEqual(bumpedStat.mtimeMs, oldStat.mtimeMs, "utimes must move file mtimeMs")
  const storeD = new h.Store(paths)
  await storeD.init()
  try {
    assert.equal(storeD.getTasksIndexHitCount(), 0, "mtime tamper must invalidate index hit")
    assert.equal(storeD.getTasksIndexRebuildCount(), 1, "mtime tamper must trigger full-scan rebuild")
    const rebuilt = JSON.parse(await readFile(indexPath, "utf8"))
    const entry = rebuilt.entries.find((item) => item.id === termId)
    assert.ok(Math.abs(entry.fileMtimeMs - bumpedStat.mtimeMs) < 1, "rebuilt index must stamp bumped mtime")
  } finally {
    await storeD.releaseWriterLock()
  }

  // (4) Corrupt JSON fallback: no throw, full scan rebuilds a valid v2 index.
  await writeFile(indexPath, "{ this is not valid json", "utf8")
  const storeE = new h.Store(paths)
  await storeE.init()
  try {
    assert.equal(storeE.getTasksIndexHitCount(), 0, "corrupt index must not count as hit")
    assert.equal(storeE.getTasksIndexRebuildCount(), 1, "corrupt index must rebuild")
    const rebuilt = JSON.parse(await readFile(indexPath, "utf8"))
    assert.equal(rebuilt.version, 2, "rebuilt index must be v2")
    assert.equal(rebuilt.entries.length, 2)
    assert.equal(storeE.session.tasks.has(termId), true, "corrupt fallback full scan must hydrate terminal task")
    assert.equal(storeE.session.indexedStubs.has(termId), false)
  } finally {
    await storeE.releaseWriterLock()
  }

  // (5) CLI_TEAM_INDEX_V2=0 rollback: disable Index v2, full scan without hits/rebuilds/rewrite.
  const indexBytesBeforeRollback = await readFile(indexPath)
  const prevIndexEnv = process.env.CLI_TEAM_INDEX_V2
  process.env.CLI_TEAM_INDEX_V2 = "0"
  const storeF = new h.Store(paths)
  try {
    await storeF.init()
    assert.equal(storeF.getTasksIndexHitCount(), 0, "rollback disable must not hit v2 index")
    assert.equal(storeF.getTasksIndexRebuildCount(), 0, "rollback disable must not rebuild v2 index")
    assert.equal(storeF.session.indexedStubs.size, 0, "rollback disable must not project indexed stubs")
    assert.equal(storeF.session.tasks.has(termId), true, "rollback full scan must load terminal task")
    assert.equal(storeF.session.tasks.has(activeId), true, "rollback full scan must load active task")
    assert.equal(storeF.session.tasks.get(termId)?.prompt, tampered.prompt)
    assert.deepEqual(await readFile(indexPath), indexBytesBeforeRollback, "rollback disable must not rewrite tasks-index.json")
  } finally {
    if (prevIndexEnv === undefined) delete process.env.CLI_TEAM_INDEX_V2
    else process.env.CLI_TEAM_INDEX_V2 = prevIndexEnv
    await storeF.releaseWriterLock()
  }
})

// ---------------------------------------------------------------------------
// 13. W3 M1.3 chat.ts tail-only in-place stream DOM update
// ---------------------------------------------------------------------------

class StreamFakeElement {
  constructor(tag, text) {
    this.nodeType = tag === null ? 3 : tag === "#fragment" ? 11 : 1
    this.tagName = this.nodeType === 1 ? String(tag).toUpperCase() : undefined
    this.className = ""
    this.dataset = {}
    this.attributes = {}
    this.style = {}
    this.childNodes = []
    this.parentElement = null
    this._text = text ?? ""
    this.classList = {
      add: (...names) => {
        const set = new Set(String(this.className).split(/\s+/).filter(Boolean))
        for (const name of names) set.add(name)
        this.className = [...set].join(" ")
      },
      remove: (...names) => {
        const remove = new Set(names)
        this.className = String(this.className).split(/\s+/).filter((name) => name && !remove.has(name)).join(" ")
      },
      contains: (name) => String(this.className).split(/\s+/).includes(name),
      toggle: (name, force) => {
        const has = this.classList.contains(name)
        const next = force === undefined ? !has : Boolean(force)
        if (next) this.classList.add(name)
        else this.classList.remove(name)
        return next
      },
    }
  }
  get children() {
    return this.childNodes.filter((child) => child.nodeType === 1)
  }
  get textContent() {
    if (this.nodeType === 3) return this._text
    if (this.childNodes.length) return this.childNodes.map((child) => child.textContent ?? "").join("")
    return this._text
  }
  set textContent(value) {
    this._text = String(value ?? "")
    if (this.nodeType !== 3) this.childNodes = []
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node === undefined || node === null) continue
      if (typeof node === "string") this.childNodes.push(new StreamFakeElement(null, node))
      else {
        this.childNodes.push(node)
        if (node.nodeType === 1) node.parentElement = this
      }
    }
  }
  appendChild(node) {
    this.append(node)
    return node
  }
  removeChild(node) {
    const index = this.childNodes.indexOf(node)
    if (index >= 0) this.childNodes.splice(index, 1)
    if (node?.nodeType === 1 && node.parentElement === this) node.parentElement = null
    return node
  }
  replaceChildren(...nodes) {
    for (const child of this.childNodes) {
      if (child.nodeType === 1 && child.parentElement === this) child.parentElement = null
    }
    this.childNodes = []
    this._text = ""
    this.append(...nodes)
  }
  remove() {
    if (this.parentElement) {
      const index = this.parentElement.childNodes.indexOf(this)
      if (index >= 0) this.parentElement.childNodes.splice(index, 1)
      this.parentElement = null
    }
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value)
    if (name === "class") this.className = String(value)
  }
  getAttribute(name) {
    return this.attributes[name]
  }
  addEventListener() {}
  querySelector(selector) {
    if (!selector.startsWith(".")) return null
    const wanted = selector.slice(1)
    const visit = (node) => {
      for (const child of node.childNodes ?? []) {
        if (child.nodeType !== 1) continue
        if (String(child.className).split(/\s+/).includes(wanted)) return child
        const found = visit(child)
        if (found) return found
      }
      return null
    }
    return visit(this)
  }
}

test("W3 M1.3 chat.syncStream: tail delta updates in place and keeps completed prefix <article> DOM references === identical", async () => {
  const chatSrc = stripComments(await readFile(path.join(root, "src/ui/components/chat.ts"), "utf8"))
  assert.match(chatSrc, /planStreamUpdate\(/, "syncStream must use planStreamUpdate for incremental tail diff")
  assert.match(chatSrc, /updateBlockRow\(/, "syncStream must update matching tail block in place")

  const previousDocument = globalThis.document
  const previousNode = globalThis.Node
  globalThis.Node = { ELEMENT_NODE: 1, TEXT_NODE: 3, DOCUMENT_FRAGMENT_NODE: 11 }
  globalThis.document = {
    createElement: (tag) => new StreamFakeElement(tag),
    createElementNS: (_ns, tag) => new StreamFakeElement(tag),
    createTextNode: (value) => new StreamFakeElement(null, String(value)),
    createDocumentFragment: () => new StreamFakeElement("#fragment"),
  }
  try {
    const chat = await loadBundle("v031-chat-stream", "src/ui/components/chat.ts")
    const at = "2026-12-22T00:00:00.000Z"
    const task = makeTask({
      id: "t_chat_stream_tail",
      prompt: "用户问题",
      providerName: "Mock CLI",
      status: "running",
      events: [
        { seq: 1, at, type: "message", role: "user", text: "q1" },
        { seq: 2, at, type: "message", role: "assistant", text: "A1" },
        { seq: 3, at, type: "message", role: "user", text: "q2" },
        { seq: 4, at, type: "message", role: "assistant", text: "B1" },
      ],
      progress: { phase: "working", label: "运行中" },
    })
    const snapshot = { tasks: [task], config: { providers: {} }, health: {}, features: {} }
    const stream = new StreamFakeElement("div")
    const controller = Object.create(chat.ChatViewController.prototype)
    Object.assign(controller, {
      app: { notify() {}, providers: [], providerModels: {} },
      snap: snapshot,
      selectedTaskId: task.id,
      stream,
      streamTaskId: null,
      streamHeadKey: "",
      streamRows: [],
      streamSigs: [],
      streamKeys: [],
      streamEmpty: null,
      blocksTaskId: "",
      blocksSig: "",
      blocks: [],
      nearBottom: false,
      scheduleScroll() {},
    })

    controller.syncStream()
    assert.equal(controller.streamRows.length, 4, "initial render has four chat blocks")
    assert.equal(stream.children.filter((node) => node.tagName === "ARTICLE").length, 5, "user prompt + four block articles")
    const headArticle = stream.childNodes[0]
    const oldRows = [...controller.streamRows]
    const oldArticles = [...stream.childNodes]
    const oldPrefixBodies = oldRows.slice(0, 3).map((row) => row.querySelector(".chat-msg-text"))
    const oldTailBody = oldRows[3].querySelector(".chat-msg-text")
    assert.ok(oldPrefixBodies.every(Boolean), "prefix rows expose message bodies")
    assert.ok(oldTailBody && oldTailBody.textContent.includes("B1"))

    // Append assistant delta to the existing tail assistant block (same key a:4, changed sig).
    task.events.push({ seq: 5, at, type: "message", role: "assistant", text: "B2" })
    controller.syncStream()

    assert.equal(controller.streamRows.length, 4, "tail in-place update must not append/drop rows")
    assert.equal(stream.children.filter((node) => node.tagName === "ARTICLE").length, 5, "article count stays stable")
    assert.equal(stream.childNodes[0], headArticle, "stream head article reference must stay identical")
    for (let i = 0; i < 4; i += 1) {
      assert.equal(controller.streamRows[i], oldRows[i], `row ${i} DOM reference must stay identical`)
      assert.equal(stream.childNodes[i + 1], oldArticles[i + 1], `stream child ${i + 1} article reference must stay identical`)
    }
    for (let i = 0; i < 3; i += 1) {
      assert.equal(oldRows[i].querySelector(".chat-msg-text"), oldPrefixBodies[i], `completed prefix body ${i} untouched`)
    }
    assert.equal(oldRows[3].querySelector(".chat-msg-text"), oldTailBody, "tail block updates body in place")
    assert.ok(oldTailBody.textContent.includes("B1"), "tail body keeps prior chunk")
    assert.ok(oldTailBody.textContent.includes("B2"), "tail body receives appended chunk")
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
    if (previousNode === undefined) delete globalThis.Node
    else globalThis.Node = previousNode
  }
})