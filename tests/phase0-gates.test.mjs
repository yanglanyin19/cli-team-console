import test from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { distBytes, parseArgs, validateMaxDistBytes } from "../scripts/bench.mjs"
import {
  APP_CSS_LIMIT,
  APP_CSS_WARN_LIMIT,
  APP_JS_LIMIT,
  APP_JS_WARN_LIMIT,
  DIST_MAIN,
  DIST_REQUIRED,
  DIST_TOTAL_LIMIT,
  FILE_LINE_LIMITS,
  FILE_LINE_WARNINGS,
  SERVER_LIMIT,
  SRC_BYTES_BASELINE,
  SRC_BYTES_LIMIT,
  SRC_LINE_LIMIT,
  evaluateAppOnlyWritePolicies,
  evaluateBudgets,
  evaluateFileLineWarnings,
  evaluateFreshness,
} from "../scripts/check.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

async function makeDist(files) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "phase0-dist-"))
  for (const [name, bytes] of Object.entries(files)) {
    const file = path.join(dir, name)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, Buffer.alloc(bytes, "x"))
  }
  return dir
}

const COMPLETE_DIST = {
  "server.mjs": 10,
  "app.js": 10,
  "app.css": 10,
  "app.html": 10,
  "build.json": 5,
  "assets/icons/entry-dark.svg": 5,
  "assets/icons/entry-light.svg": 5,
}

function completeSizes(overrides = {}) {
  return { ...COMPLETE_DIST, ...overrides }
}

test("bench distBytes walks the whole dist tree, including assets and build.json", async (t) => {
  const dir = await makeDist({
    ...COMPLETE_DIST,
    "assets/cats/extra.svg": 7,
    "nested/deeper/file.bin": 3,
  })
  t.after(() => rm(dir, { recursive: true, force: true }))
  const result = await distBytes(dir)
  const expected = Object.values({ ...COMPLETE_DIST, "assets/cats/extra.svg": 7, "nested/deeper/file.bin": 3 })
    .reduce((sum, size) => sum + size, 0)
  assert.equal(result.total, expected)
  assert.equal(result.fileCount, 9)
  assert.equal(result.sizes["assets/cats/extra.svg"], 7)
  assert.equal(result.sizes["nested/deeper/file.bin"], 3)
  assert.equal(result.sizes["build.json"], 5)
})

test("bench distBytes fails on a missing main artifact instead of counting zero", async (t) => {
  const { "app.css": _omit, ...withoutCss } = COMPLETE_DIST
  const dir = await makeDist(withoutCss)
  t.after(() => rm(dir, { recursive: true, force: true }))
  await assert.rejects(distBytes(dir), /missing dist\/app\.css/)

  const { "build.json": _omitBuild, ...withoutBuild } = COMPLETE_DIST
  const noBuild = await makeDist(withoutBuild)
  t.after(() => rm(noBuild, { recursive: true, force: true }))
  await assert.rejects(distBytes(noBuild), /missing dist\/build\.json/)
})

test("bench distBytes fails when dist itself is missing", async () => {
  await assert.rejects(distBytes(path.join(root, "artifacts", "phase0", "does-not-exist")), /missing .*directory/)
})

test("bench distBytes rejects 0-byte required artifacts and assets", async (t) => {
  for (const name of ["server.mjs", "app.js", "app.css", "app.html", "build.json", "assets/icons/entry-dark.svg"]) {
    const dir = await makeDist({ ...COMPLETE_DIST, [name]: 0 })
    t.after(() => rm(dir, { recursive: true, force: true }))
    await assert.rejects(distBytes(dir), (error) => error.message.includes(`empty dist/${name}`), `accepted 0-byte ${name}`)
  }
  const extra = await makeDist({ ...COMPLETE_DIST, "assets/extra.svg": 0 })
  t.after(() => rm(extra, { recursive: true, force: true }))
  await assert.rejects(distBytes(extra), (error) => error.message.includes("empty dist/assets/extra.svg"))
})

test("bench rejects zero, NaN, Infinity, negative and fractional --max-dist-bytes", () => {
  for (const value of [0, -0, NaN, Infinity, -Infinity, -1, 1.5, -0.5, "740000", undefined, null]) {
    assert.throws(() => validateMaxDistBytes(value), /positive integer byte count/, `accepted ${String(value)}`)
  }
  assert.equal(validateMaxDistBytes(740000), 740000)
})

test("bench rejects unknown or misspelled arguments instead of ignoring them", () => {
  for (const argv of [["--max-dist-byte=1"], ["--nope"], ["abc"], ["0"], ["1.5"], ["-3"]]) {
    assert.throws(() => parseArgs(argv), /unknown argument|invalid iterations/, `accepted ${JSON.stringify(argv)}`)
  }
})

test("bench parses valid arguments and keeps an absent limit distinct from explicit zero", () => {
  assert.equal(parseArgs([]).maxDistBytes, null)
  assert.equal(parseArgs(["--max-dist-bytes=740000"]).maxDistBytes, 740000)
  assert.equal(parseArgs(["--max-dist-bytes", "740000"]).maxDistBytes, 740000)
  assert.ok(Number.isNaN(parseArgs(["--max-dist-bytes=abc"]).maxDistBytes))
  assert.ok(Number.isNaN(parseArgs(["--max-dist-bytes="]).maxDistBytes))
  assert.ok(Number.isNaN(parseArgs(["--max-dist-bytes"]).maxDistBytes))
  assert.equal(parseArgs(["--max-dist-bytes=-1"]).maxDistBytes, -1)
  assert.equal(parseArgs(["--max-dist-bytes=1.5"]).maxDistBytes, 1.5)
  assert.equal(parseArgs(["--max-dist-bytes=Infinity"]).maxDistBytes, Infinity)
  const valid = parseArgs(["--quick", "7", "artifacts/metrics-after.json", "--max-dist-bytes", "740000"])
  assert.equal(valid.quick, true)
  assert.equal(valid.iterations, 7)
  assert.equal(valid.maxDistBytes, 740000)
  assert.ok(valid.output.endsWith("metrics-after.json"))
})

test("check budget constants stay pinned to the 0.29.0 hard budgets and mirror architecture.json/package.json", async () => {
  assert.equal(SRC_LINE_LIMIT, 57600)
  assert.equal(SRC_BYTES_BASELINE, 1650000)
  assert.equal(SRC_BYTES_LIMIT, Math.floor(1650000 * 1.38))
  assert.equal(SERVER_LIMIT, 420 * 1024)
  assert.equal(APP_JS_LIMIT, 250 * 1024)
  assert.equal(APP_JS_WARN_LIMIT, 235_520)
  assert.equal(APP_CSS_LIMIT, 57_344)
  assert.equal(APP_CSS_WARN_LIMIT, Math.floor(57_344 * 0.9))
  assert.equal(DIST_TOTAL_LIMIT, 798_720)
  assert.deepEqual(DIST_MAIN, ["server.mjs", "app.js", "app.css", "app.html"])
  const archPath = path.join(root, "docs/agent/architecture.json")
  if (existsSync(archPath)) {
    const arch = JSON.parse(await readFile(archPath, "utf8"))
    assert.equal(arch.hardBudgets.distTotalBytesMax, DIST_TOTAL_LIMIT)
    assert.equal(arch.hardBudgets.appCssBytesMax, APP_CSS_LIMIT)
    assert.equal(arch.hardBudgets.appCssWarnBytes, APP_CSS_WARN_LIMIT)
    assert.equal(arch.hardBudgets.appJsBytesMax, APP_JS_LIMIT)
    assert.equal(arch.hardBudgets.appJsWarnBytes, APP_JS_WARN_LIMIT)
  }
  const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"))
  assert.ok(String(pkg.scripts?.check ?? "").includes(`--max-dist-bytes ${DIST_TOTAL_LIMIT}`))
})

test("check FILE_LINE_WARNINGS stays aligned with evaluateFileLineWarnings baselines", () => {
  for (const name of ["src/server/store.ts", "src/server/tools.ts"]) {
    const baseline = FILE_LINE_WARNINGS[name]
    assert.ok(Number.isInteger(baseline) && baseline > 0, `missing warning baseline for ${name}`)
    assert.deepEqual(evaluateFileLineWarnings({ fileLines: { [name]: baseline } }), [])
    const warnings = evaluateFileLineWarnings({ fileLines: { [name]: baseline + 1 } })
    assert.equal(warnings.length, 1)
    assert.ok(warnings[0].includes(`${name} physical lines ${baseline + 1} exceed baseline warning ${baseline}`))
  }
})

test("check evaluateBudgets accepts values exactly at every limit", () => {
  const sizes = completeSizes({
    "server.mjs": SERVER_LIMIT,
    "app.js": APP_JS_LIMIT,
    "app.css": APP_CSS_LIMIT,
  })
  const problems = evaluateBudgets({
    srcLines: SRC_LINE_LIMIT,
    srcBytes: SRC_BYTES_LIMIT,
    distTotal: DIST_TOTAL_LIMIT,
    distSizes: sizes,
  })
  assert.deepEqual(problems, [])
})

test("check evaluateBudgets reports actual values and thresholds", () => {
  const sizes = completeSizes({
    "server.mjs": SERVER_LIMIT + 1,
    "app.js": APP_JS_LIMIT + 1,
    "app.css": APP_CSS_LIMIT + 1,
  })
  const problems = evaluateBudgets({
    srcLines: SRC_LINE_LIMIT + 1,
    srcBytes: SRC_BYTES_LIMIT + 1,
    distTotal: DIST_TOTAL_LIMIT + 1,
    distSizes: sizes,
  })
  assert.ok(problems.some((item) => item.includes(`src physical lines ${SRC_LINE_LIMIT + 1} exceed ${SRC_LINE_LIMIT}`)))
  assert.ok(problems.some((item) => item.includes(`src source bytes ${SRC_BYTES_LIMIT + 1} exceed ${SRC_BYTES_LIMIT}`)))
  assert.ok(problems.some((item) => item.includes(`dist/server.mjs ${SERVER_LIMIT + 1}B exceeds ${SERVER_LIMIT}B`)))
  assert.ok(problems.some((item) => item.includes(`dist/app.js ${APP_JS_LIMIT + 1}B exceeds ${APP_JS_LIMIT}B`)))
  assert.ok(problems.some((item) => item.includes(`dist/app.css ${APP_CSS_LIMIT + 1}B exceeds ${APP_CSS_LIMIT}B`)))
  assert.ok(problems.some((item) => item.includes(`dist total ${DIST_TOTAL_LIMIT + 1}B exceeds ${DIST_TOTAL_LIMIT}B`)))
})

test("check evaluateBudgets enforces per-file line budgets only when counts are supplied", () => {
  const base = { srcLines: 1, srcBytes: 1, distTotal: 1, distSizes: completeSizes() }
  assert.equal(FILE_LINE_LIMITS["src/server/tasks.ts"], 800)
  assert.equal(FILE_LINE_LIMITS["src/ui/components/settings.ts"], 600)
  assert.equal("src/server/wsl.ts" in FILE_LINE_LIMITS, false)
  assert.deepEqual(evaluateBudgets(base), [])
  const atLimits = { ...base, fileLines: { "src/server/tasks.ts": 800, "src/ui/components/settings.ts": 600 } }
  assert.deepEqual(evaluateBudgets(atLimits), [])
  const overTasks = { ...base, fileLines: { "src/server/tasks.ts": 801, "src/ui/components/settings.ts": 600 } }
  assert.ok(evaluateBudgets(overTasks).some((item) => item.includes("src/server/tasks.ts physical lines 801 exceed 800")))
  const overSettings = { ...base, fileLines: { "src/server/tasks.ts": 800, "src/ui/components/settings.ts": 601 } }
  assert.ok(evaluateBudgets(overSettings).some((item) => item.includes("src/ui/components/settings.ts physical lines 601 exceed 600")))
  const missing = { ...base, fileLines: { "src/server/tasks.ts": 800 } }
  assert.ok(evaluateBudgets(missing).some((item) => item.includes("missing physical line count for src/ui/components/settings.ts")))
})

test("check evaluateBudgets fails when a main artifact or runtime asset is missing", () => {
  const { "server.mjs": _omitServer, ...withoutServer } = COMPLETE_DIST
  const missingMain = evaluateBudgets({ srcLines: 1, srcBytes: 1, distTotal: 1, distSizes: withoutServer })
  assert.ok(missingMain.some((item) => item.includes("missing dist/server.mjs")))

  const { "assets/icons/entry-dark.svg": _omitIcon, ...withoutIcon } = COMPLETE_DIST
  const missingIcon = evaluateBudgets({ srcLines: 1, srcBytes: 1, distTotal: 1, distSizes: withoutIcon })
  assert.ok(missingIcon.some((item) => item.includes("missing dist/assets/icons/entry-dark.svg")))

  const { "build.json": _omitBuild, ...withoutBuild } = COMPLETE_DIST
  const missingBuild = evaluateBudgets({ srcLines: 1, srcBytes: 1, distTotal: 1, distSizes: withoutBuild })
  assert.ok(missingBuild.some((item) => item.includes("missing dist/build.json")))
})

test("check evaluateBudgets rejects 0-byte required artifacts and assets", () => {
  for (const name of ["server.mjs", "app.js", "app.css", "app.html", "build.json", "assets/icons/entry-light.svg"]) {
    const problems = evaluateBudgets({ srcLines: 1, srcBytes: 1, distTotal: 1, distSizes: completeSizes({ [name]: 0 }) })
    assert.ok(problems.some((item) => item.includes(`dist/${name} is empty (0B)`)), `accepted 0-byte ${name}`)
  }
  const extra = evaluateBudgets({ srcLines: 1, srcBytes: 1, distTotal: 1, distSizes: completeSizes({ "assets/extra.svg": 0 }) })
  assert.ok(extra.some((item) => item.includes("dist/assets/extra.svg is empty (0B)")))
})

test("check freshness rejects version mismatch, invalid builtAt and stale src", () => {
  const builtAt = "2026-12-11T00:00:10.000Z"
  const builtAtMs = Date.parse(builtAt)
  const fresh = { buildVersion: "0.15.0", packageVersion: "0.15.0", builtAt, maxSrcMtimeMs: builtAtMs - 1000 }
  assert.deepEqual(evaluateFreshness(fresh), [])

  const mismatch = evaluateFreshness({ ...fresh, buildVersion: "0.14.0" })
  assert.ok(mismatch.some((item) => item.includes("does not match package.json version")))

  const stale = evaluateFreshness({ ...fresh, maxSrcMtimeMs: builtAtMs + 5000 })
  assert.ok(stale.some((item) => item.includes("dist is stale")))

  assert.deepEqual(evaluateFreshness({ ...fresh, maxSrcMtimeMs: builtAtMs + 1500 }), [])

  const invalid = evaluateFreshness({ ...fresh, builtAt: "not-a-date" })
  assert.ok(invalid.some((item) => item.includes("builtAt is invalid")))
})

test("split styles have no verified-dead selectors and keep protected ones", async () => {
  const parts = await Promise.all(["tokens", "layout", "chat", "settings", "components"].map((n) => readFile(path.join(root, `src/ui/styles/${n}.css`), "utf8")))
  const css = parts.join("\n")
  const deadTokens = [
    "office-stage", "office-grid", "office-preview", "office-hero", "office-toolbar", "office-legend",
    "agent-sprite", "agent-keyboard", "agent-tea", "agent-nameplate", "agent-state-badge",
    "session-card", "session-grid", "session-main", "session-event-row", "session-event-list",
    "session-event-head", "session-event-time", "session-skills",
    "detail-drawer", "drawer-head", "drawer-scroll", "drawer-foot", "event-list", "event-row",
    "event-text", "event-meta", "prompt-block", "fact-grid", "inline-banner", "append-form",
    "approval-panel", "context-badge", "context-meter", "controlbar-badge", "provider-links",
    "settings-panel", "btn-warn-quiet", "skill-more", "meta-item", "legend-item",
  ]
  for (const token of deadTokens) {
    const pattern = new RegExp(`\\.${token}(?![A-Za-z0-9_-])`)
    assert.ok(!pattern.test(css), `dead selector .${token} is still present`)
  }
  assert.ok(!/--scene-[a-z-]+\s*:/.test(css), "--scene-* tokens must be removed")
  assert.ok(!/--cat-cup(?:-fill)?\s*:/.test(css), "--cat-cup tokens must be removed")

  for (const token of ["session-event-flag", "session-event-flags", "status-pill", "chat-view"]) {
    assert.ok(css.includes(`.${token}`), `protected selector .${token} is missing`)
  }
})

function makeAppOnlyPolicySource() {
  return [
    'const APP_ONLY_WRITE_POLICY = { mutating: true, appOnlyWrite: true, owner: "none" }',
    "export function toolDefinitions() {",
    "  return [",
    '    { name: "team_write_ok", annotations: { readOnlyHint: false }, _meta: appOnlyMeta },',
    "  ]",
    "}",
    "function fail() {}",
    "const TOOL_POLICIES = {",
    '  team_write_ok: { ...APP_ONLY_WRITE_POLICY, owner: "task" },',
    "}",
    "function assertTaskOwner() {}",
  ].join("\n")
}

test("evaluateAppOnlyWritePolicies fails closed when required source markers are missing", async () => {
  const valid = makeAppOnlyPolicySource()
  assert.deepEqual(evaluateAppOnlyWritePolicies(valid), [])

  const noDefinitions = valid.replace("export function toolDefinitions()", "function removedToolDefinitions()")
  const missingDefs = evaluateAppOnlyWritePolicies(noDefinitions)
  assert.ok(missingDefs.some((item) => item.includes("toolDefinitions() marker not found")), JSON.stringify(missingDefs))

  const noPolicies = valid.replace("const TOOL_POLICIES", "const REMOVED_TOOL_POLICIES")
  const missingPolicies = evaluateAppOnlyWritePolicies(noPolicies)
  assert.ok(missingPolicies.some((item) => item.includes("const TOOL_POLICIES marker not found")), JSON.stringify(missingPolicies))

  const noOwnerBoundary = valid.replace("function assertTaskOwner()", "function removedAssertTaskOwner()")
  const missingOwner = evaluateAppOnlyWritePolicies(noOwnerBoundary)
  assert.ok(
    missingOwner.some((item) => item.includes("function assertTaskOwner marker not found")),
    JSON.stringify(missingOwner),
  )

  // Split layout: toolsSource carries policies while schemasSource carries toolDefinitions.
  const missingSplitDefs = evaluateAppOnlyWritePolicies(valid, "// schemas module without marker\n")
  assert.ok(missingSplitDefs.some((item) => item.includes("toolDefinitions() marker not found")), JSON.stringify(missingSplitDefs))

  const realTools = await readFile(path.join(root, "src/server/tools.ts"), "utf8")
  const realSchemas = await readFile(path.join(root, "src/server/tools/schemas.ts"), "utf8")
  assert.deepEqual(evaluateAppOnlyWritePolicies(realTools, realSchemas), [])
})
