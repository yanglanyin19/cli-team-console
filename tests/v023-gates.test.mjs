/**
 * 0.23.0 gates & version consistency tests.
 *
 * Covers:
 * - evaluateServerChunks (total bytes, warning threshold, core-*.js cap, excludes app.js)
 * - evaluateFileLineWarnings (non-fatal store.ts / tools.ts baseline warnings)
 * - evaluateSkillParity (LF-normalized byte-for-byte equality + real repo check)
 * - evaluateAppOnlyWritePolicies (static check on synthetic fixtures + real tools.ts)
 * - Version consistency across package.json, package-lock.json, and plugin.json files
 * - JSON validity of docs/agent/*.json when present
 */
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  FILE_LINE_WARNINGS,
  SERVER_CHUNKS_TOTAL_LIMIT,
  SERVER_CHUNKS_WARN_LIMIT,
  SERVER_CORE_LIMIT,
  SKILL_PARITY_PAIRS,
  evaluateAppOnlyWritePolicies,
  evaluateBudgets,
  evaluateFileLineWarnings,
  evaluateServerChunks,
  evaluateSkillParity,
} from "../scripts/check.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

test("evaluateServerChunks enforces total, warn, and core-*.js limits while ignoring app.js", () => {
  assert.equal(SERVER_CHUNKS_TOTAL_LIMIT, 648_000)
  assert.equal(SERVER_CHUNKS_WARN_LIMIT, 630_000)
  assert.equal(SERVER_CORE_LIMIT, 204_000)

  const ok = evaluateServerChunks({
    distSizes: {
      "server.mjs": 12_000,
      "core-ABC123.js": 180_000,
      "chunk-1.js": 400_000,
      "app.js": 320_000,
      "app.css": 90_000,
      "assets/extra.js": 999_999,
    },
  })
  assert.deepEqual(ok.problems, [])
  assert.deepEqual(ok.warnings, [])
  assert.equal(ok.totalBytes, 592_000)
  assert.equal(ok.coreBytes, 180_000)
  assert.equal(ok.fileCount, 3)

  const warn = evaluateServerChunks({
    distSizes: {
      "server.mjs": 12_000,
      "core-ABC123.js": 180_000,
      "chunk-1.js": 440_000,
    },
  })
  assert.deepEqual(warn.problems, [])
  assert.equal(warn.warnings.length, 1)
  assert.match(warn.warnings[0], /warning threshold 630000B/)

  const fail = evaluateServerChunks({
    distSizes: {
      "server.mjs": 12_000,
      "core-ABC123.js": 204_001,
      "chunk-1.js": 432_000,
    },
  })
  assert.ok(fail.problems.some((item) => item.includes("server chunks total 648001B exceed 648000B")))
  assert.ok(fail.problems.some((item) => item.includes("server core chunk (core-ABC123.js) 204001B exceeds 204000B")))

  // evaluateBudgets integrates server chunk cap
  const budgetFail = evaluateBudgets({
    srcLines: 10,
    srcBytes: 10,
    distTotal: 600_000,
    distSizes: {
      "server.mjs": 12_000,
      "core-ABC123.js": 205_000,
      "chunk-1.js": 440_000,
      "app.js": 100,
      "app.css": 100,
      "app.html": 100,
      "build.json": 10,
      "assets/icons/entry-dark.svg": 10,
      "assets/icons/entry-light.svg": 10,
    },
  })
  assert.ok(budgetFail.some((item) => item.includes("server chunks total")))
  assert.ok(budgetFail.some((item) => item.includes("server core chunk")))
})

test("evaluateFileLineWarnings stays silent at baseline and warns above baseline", () => {
  assert.equal(FILE_LINE_WARNINGS["src/server/store.ts"], 1_364)
  assert.equal(FILE_LINE_WARNINGS["src/server/tools.ts"], 2_045)

  assert.deepEqual(
    evaluateFileLineWarnings({ fileLines: { "src/server/store.ts": 1_364, "src/server/tools.ts": 2_045 } }),
    [],
  )
  const warnings = evaluateFileLineWarnings({
    fileLines: { "src/server/store.ts": 1_370, "src/server/tools.ts": 2_046 },
  })
  assert.equal(warnings.length, 2)
  assert.match(warnings[0], /src\/server\/store\.ts physical lines 1370 exceed baseline warning 1364/)
  assert.match(warnings[1], /src\/server\/tools\.ts physical lines 2046 exceed baseline warning 2045/)
})

test("evaluateSkillParity compares normalized LF text and repo SKILL.md mirrors match", async () => {
  assert.deepEqual(
    evaluateSkillParity({
      primaryText: "---\r\nname: cli-team\r\n---\r\nhello\r\n",
      mirrorText: "---\nname: cli-team\n---\nhello\n",
      primaryLabel: "a",
      mirrorLabel: "b",
    }),
    [],
  )
  const diff = evaluateSkillParity({
    primaryText: "hello\n",
    mirrorText: "world\n",
    primaryLabel: "a",
    mirrorLabel: "b",
  })
  assert.equal(diff.length, 1)
  assert.match(diff[0], /b differs from single source a/)

  for (const [primaryLabel, mirrorLabel] of SKILL_PARITY_PAIRS) {
    const primaryText = await readFile(path.join(root, primaryLabel), "utf8")
    const mirrorText = await readFile(path.join(root, mirrorLabel), "utf8")
    assert.deepEqual(
      evaluateSkillParity({ primaryText, mirrorText, primaryLabel, mirrorLabel }),
      [],
      `${mirrorLabel} must match ${primaryLabel}`,
    )
  }
})

function makeSyntheticTools({ policyConst = "{ mutating: true, appOnlyWrite: true, owner: \"none\" }", entries }) {
  return [
    `const APP_ONLY_WRITE_POLICY = ${policyConst}`,
    "export function toolDefinitions() {",
    "  return [",
    "    {",
    '      name: "team_write_ok",',
    "      annotations: { readOnlyHint: false },",
    "      _meta: appOnlyMeta,",
    "    },",
    "    {",
    '      name: "team_write_spread",',
    "      annotations: { readOnlyHint: false },",
    "      _meta: appOnlyMeta,",
    "    },",
    "    {",
    '      name: "team_read_only",',
    "      annotations: { readOnlyHint: true },",
    "      _meta: appOnlyMeta,",
    "    },",
    "  ]",
    "}",
    "function fail() {}",
    "const TOOL_POLICIES = {",
    ...entries,
    "}",
    "function assertTaskOwner() {}",
  ].join("\n")
}

test("evaluateAppOnlyWritePolicies enforces appOnlyWrite: true on synthetic fixtures and real tools.ts", async () => {
  const valid = makeSyntheticTools({
    entries: [
      '  team_write_ok: { mutating: true, appOnlyWrite: true, owner: "task" },',
      '  team_write_spread: { ...APP_ONLY_WRITE_POLICY, owner: "task" },',
      "  team_read_only: READ_POLICY,",
    ],
  })
  assert.deepEqual(evaluateAppOnlyWritePolicies(valid), [])

  const downgraded = makeSyntheticTools({
    entries: [
      '  team_write_ok: { ...APP_ONLY_WRITE_POLICY, appOnlyWrite: false, owner: "task" },',
      "  team_write_spread: WRITE_POLICY,",
    ],
  })
  const problems = evaluateAppOnlyWritePolicies(downgraded)
  assert.ok(problems.some((item) => item.includes("team_write_ok must not set appOnlyWrite: false")))
  assert.ok(problems.some((item) => item.includes("team_write_spread must be marked appOnlyWrite: true")))

  const missing = makeSyntheticTools({ entries: [] })
  assert.ok(evaluateAppOnlyWritePolicies(missing).some((item) => item.includes("team_write_ok missing from TOOL_POLICIES")))

  const realTools = await readFile(path.join(root, "src/server/tools.ts"), "utf8")
  const realSchemas = await readFile(path.join(root, "src/server/tools/schemas.ts"), "utf8")
  assert.deepEqual(evaluateAppOnlyWritePolicies(realTools, realSchemas), [])
  // 负向断言：验证拆分布局下将真实 appOnly 写工具降级为 false 会被捕获。
  const mutatedTools = realTools.replace(
    /team_config_set:\s*\{([^}]*)\bappOnlyWrite:\s*true\b/,
    "team_config_set: {$1appOnlyWrite: false",
  )
  assert.notEqual(mutatedTools, realTools, "real TOOL_POLICIES must contain team_config_set appOnlyWrite: true")
  assert.ok(
    evaluateAppOnlyWritePolicies(mutatedTools, realSchemas).some((item) =>
      item.includes("team_config_set must not set appOnlyWrite: false"),
    ),
  )
})

test("version is consistent across package.json, package-lock.json, and plugin manifests", async () => {
  const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"))
  const lock = JSON.parse(await readFile(path.join(root, "package-lock.json"), "utf8"))
  const qoder = JSON.parse(await readFile(path.join(root, ".qoder-plugin/plugin.json"), "utf8"))
  const agy = JSON.parse(await readFile(path.join(root, ".antigravity-plugin/plugin.json"), "utf8"))
  const claude = JSON.parse(await readFile(path.join(root, "claude-code-plugin/.claude-plugin/plugin.json"), "utf8"))

  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  assert.equal(lock.version, pkg.version, "package-lock.json top-level version mismatch")
  assert.equal(lock.packages?.[""]?.version, pkg.version, "package-lock.json packages[''].version mismatch")
  assert.equal(qoder.version, pkg.version, ".qoder-plugin/plugin.json version mismatch")
  assert.equal(agy.version, pkg.version, ".antigravity-plugin/plugin.json version mismatch")
  assert.equal(claude.version, pkg.version, "claude-code-plugin/.claude-plugin/plugin.json version mismatch")
})

test("docs/agent/*.json files are valid JSON and match package version when present", async (t) => {
  const dir = path.join(root, "docs", "agent")
  if (!existsSync(dir)) {
    t.skip("docs/agent is gitignored and absent in this checkout")
    return
  }
  const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"))
  const files = (await readdir(dir)).filter((name) => name.endsWith(".json"))
  assert.ok(files.length > 0, "docs/agent must contain json files when directory exists")
  for (const name of files) {
    const parsed = JSON.parse(await readFile(path.join(dir, name), "utf8"))
    assert.equal(typeof parsed, "object", `${name} must parse to an object`)
    assert.ok(parsed !== null, `${name} must not be null`)
    if (name === "architecture.json" || name === "dev-state.json") {
      assert.equal(parsed.version, pkg.version, `${name} version must match package.json`)
    }
  }
})
