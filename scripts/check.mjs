import { access, readFile, readdir, stat } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const failures = []
const check = (condition, message) => { if (!condition) failures.push(message) }
const exists = async relative => {
  try { await access(path.join(root, relative)); return true } catch { return false }
}

// --- Phase 0 hard budgets ---------------------------------------------------
// src source bytes baseline: measured on 2026-12-11 at commit 910f903 before
// any Phase 0 edit. Definition: UTF-8 bytes of every file under src/ after
// normalizing CRLF to LF, so the number is checkout-independent. 0.24.0 raises
// byte/total-line budgets by +20% over 0.23.0 (factor becomes +38%, i.e.
// 1.15 * 1.2 = 1.38; APP_JS_LIMIT rounds up to whole KiB 404*1024; hotspot
// per-file line limits/warnings stay unchanged). SRC_BYTES_BASELINE is a
// constant and must not be re-measured.
const SRC_LINE_LIMIT = 57_600
const SRC_BYTES_BASELINE = 1_650_000
const SRC_BYTES_FACTOR = 1.38
const SRC_BYTES_LIMIT = Math.floor(SRC_BYTES_BASELINE * SRC_BYTES_FACTOR)
const SERVER_LIMIT = 420 * 1024
const SERVER_CHUNKS_TOTAL_LIMIT = 648_000
const SERVER_CHUNKS_WARN_LIMIT = 630_000
const SERVER_CORE_LIMIT = 204_000
const APP_JS_LIMIT = 250 * 1024
const APP_JS_WARN_LIMIT = 235_520
const APP_CSS_LIMIT = 57_344
const APP_CSS_WARN_LIMIT = 53_000
const DIST_TOTAL_LIMIT = 798_720
const DIST_MAIN = ["server.mjs", "app.js", "app.css", "app.html"]
const DIST_REQUIRED = [...DIST_MAIN, "build.json", "assets/icons/entry-dark.svg", "assets/icons/entry-light.svg"]
const FILE_LINE_LIMITS = {
  "src/server/tasks.ts": 800,
  "src/ui/components/settings.ts": 600,
}
// Layer-2 core single-file budget (Stage 3 four-layer gate): each core module
// must stay small so the runtime layer can grow without re-bloating the core.
const CORE_FILE_LINE_LIMIT = 500
const CORE_FILE_LINE_LIMITS = {
  "src/server/core/archive-store.ts": 500,
  "src/server/core/config-store.ts": 500,
  "src/server/core/session-store.ts": 500,
  "src/server/core/dir-watcher.ts": 500,
  "src/server/core/event-bus.ts": 500,
  "src/server/core/task-persistence.ts": 500,
  "src/server/core/index.ts": 500,
}
// Four-layer import matrix (Stage 3): the one legitimate shared -> providers
// edge is the catalog aggregation barrel, which re-exports the provider schema
// helpers and folds the qoder catalog entry into PROVIDER_CATALOG. Every other
// shared -> providers/server/ui edge is a layering violation.
const SHARED_PROVIDER_EDGE_ALLOWLIST = {
  "src/shared/providers.ts": ["../providers/schema.js", "../providers/qoder/index.js"],
}
const FILE_LINE_WARNINGS = {
  "src/server/store.ts": 450,
  "src/server/tools.ts": 350,
}
const SKILL_PARITY_PAIRS = [
  ["skills/cli-team/SKILL.md", "claude-code-plugin/skills/cli-team/SKILL.md"],
]

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) files.push(...await walk(full))
    else if (entry.isFile()) files.push(full)
  }
  return files
}

async function srcStats() {
  let lines = 0
  let bytes = 0
  let maxMtimeMs = 0
  for (const file of await walk(path.join(root, "src"))) {
    const info = await stat(file)
    if (info.mtimeMs > maxMtimeMs) maxMtimeMs = info.mtimeMs
    const text = (await readFile(file, "utf8")).replace(/\r\n/g, "\n")
    lines += (text.match(/\n/g) || []).length
    bytes += Buffer.byteLength(text, "utf8")
  }
  return { lines, bytes, maxMtimeMs }
}

async function distStats() {
  const sizes = {}
  let total = 0
  let files = []
  try {
    files = await walk(path.join(root, "dist"))
  } catch {
    return { sizes, total, fileCount: 0, missing: true }
  }
  for (const file of files) {
    const relative = path.relative(path.join(root, "dist"), file).split(path.sep).join("/")
    const info = await stat(file)
    sizes[relative] = info.size
    total += info.size
  }
  return { sizes, total, fileCount: files.length, missing: false }
}

/**
 * Server chunk total & core chunk budget gate (fixes esbuild splitting:true blind spot).
 * Counts every .js/.mjs artifact in dist excluding the browser bundle app.js.
 */
function evaluateServerChunks({
  distSizes,
  totalLimit = SERVER_CHUNKS_TOTAL_LIMIT,
  warnLimit = SERVER_CHUNKS_WARN_LIMIT,
  coreLimit = SERVER_CORE_LIMIT,
}) {
  const problems = []
  const warnings = []
  let totalBytes = 0
  let fileCount = 0
  let coreBytes = 0
  const coreFiles = []
  for (const [name, size] of Object.entries(distSizes || {})) {
    if (!name.endsWith(".js") && !name.endsWith(".mjs")) continue
    if (name === "app.js" || name.startsWith("assets/")) continue
    if (!Number.isFinite(size)) continue
    totalBytes += size
    fileCount += 1
    if (/^core-.*\.m?js$/.test(name)) {
      coreBytes += size
      coreFiles.push(name)
    }
  }
  if (totalBytes > totalLimit) {
    problems.push(`server chunks total ${totalBytes}B exceed ${totalLimit}B (${fileCount} files)`)
  } else if (totalBytes > warnLimit) {
    warnings.push(`server chunks total ${totalBytes}B exceed warning threshold ${warnLimit}B (${fileCount} files)`)
  }
  if (coreBytes > coreLimit) {
    problems.push(`server core chunk (${coreFiles.join("+")}) ${coreBytes}B exceeds ${coreLimit}B`)
  }
  return { problems, warnings, totalBytes, coreBytes, coreFiles, fileCount }
}

/**
 * Non-fatal line-count warnings for growing hotspot files (store.ts / tools.ts).
 */
function evaluateFileLineWarnings({ fileLines, limits = FILE_LINE_WARNINGS }) {
  const warnings = []
  for (const [name, baseline] of Object.entries(limits)) {
    const lines = fileLines?.[name]
    if (Number.isFinite(lines) && lines > baseline) {
      warnings.push(`${name} physical lines ${lines} exceed baseline warning ${baseline} (+${lines - baseline})`)
    }
  }
  return warnings
}

/**
 * Single-source SKILL.md parity assertion (normalized LF line endings).
 */
function evaluateSkillParity({ primaryText, mirrorText, primaryLabel, mirrorLabel }) {
  const norm = (text) => text.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  const a = norm(primaryText)
  const b = norm(mirrorText)
  if (a === b) return []
  return [`${mirrorLabel} differs from single source ${primaryLabel} (${Buffer.byteLength(a, "utf8")}B vs ${Buffer.byteLength(b, "utf8")}B)`]
}

/**
 * Extract top-level { ... } object literals inside an array block (best-effort brace scan).
 */
function splitTopLevelObjects(block) {
  const out = []
  let depth = 0
  let start = -1
  let quote = null
  for (let i = 0; i < block.length; i += 1) {
    const ch = block[i]
    if (quote) {
      if (ch === "\\") { i += 1; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === "\"" || ch === "'" || ch === "`") { quote = ch; continue }
    if (ch === "/" && block[i + 1] === "/") {
      const nl = block.indexOf("\n", i)
      i = nl < 0 ? block.length : nl
      continue
    }
    if (ch === "/" && block[i + 1] === "*") {
      const end = block.indexOf("*/", i + 2)
      i = end < 0 ? block.length : end + 1
      continue
    }
    if (ch === "{") {
      if (depth === 0) start = i
      depth += 1
    } else if (ch === "}") {
      depth -= 1
      if (depth === 0 && start >= 0) {
        out.push(block.slice(start, i + 1))
        start = -1
      }
    }
  }
  return out
}

/**
 * Locate the tool-definition array literal body inside a toolDefinitions() block.
 * Prefers `... = [` (real modules use `const tools: ToolDefinition[] = [`) then
 * `return [` (synthetic fixtures) so the `[]` inside a type annotation is never
 * mistaken for the array literal.
 */
function extractDefinitionsArrayBody(defBlock) {
  let bracket = -1
  const assignMatch = /=\s*\[/.exec(defBlock)
  if (assignMatch) bracket = defBlock.indexOf("[", assignMatch.index)
  if (bracket < 0) {
    const returnMatch = /return\s*\[/.exec(defBlock)
    if (returnMatch) bracket = defBlock.indexOf("[", returnMatch.index)
  }
  if (bracket < 0) bracket = defBlock.indexOf("[")
  return bracket >= 0 ? defBlock.slice(bracket + 1) : defBlock
}

/**
 * Static gate ensuring every appOnly write tool is marked appOnlyWrite: true
 * (either directly or via APP_ONLY_WRITE_POLICY which itself defines
 * appOnlyWrite: true) and never downgraded to appOnlyWrite: false.
 *
 * Accepts either a single combined source string (legacy tools.ts or synthetic
 * fixtures) or a merged tools+schemas layout where definitions live in
 * schemas.ts and TOOL_POLICIES lives in tools.ts.
 */
function evaluateAppOnlyWritePolicies(toolsSource, schemasSource) {
  const problems = []
  const defSource = typeof schemasSource === "string" && schemasSource.length > 0 ? schemasSource : toolsSource
  const definitionStart = defSource.indexOf("export function toolDefinitions()")
  if (definitionStart < 0) {
    return ["toolDefinitions() marker not found (appOnlyWrite policy gate fail-closed)"]
  }
  let definitionEnd = defSource.indexOf("\nfunction fail(", definitionStart)
  if (definitionEnd < 0) definitionEnd = defSource.length
  const policyStart = toolsSource.indexOf("const TOOL_POLICIES")
  if (policyStart < 0) {
    return ["const TOOL_POLICIES marker not found (appOnlyWrite policy gate fail-closed)"]
  }
  const policyEnd = toolsSource.indexOf("\nfunction assertTaskOwner", policyStart)
  if (policyEnd < 0) {
    return ["function assertTaskOwner marker not found after TOOL_POLICIES (appOnlyWrite policy gate fail-closed)"]
  }
  const policyConstMatch = /const\s+APP_ONLY_WRITE_POLICY[^=]*=\s*\{([^}]*)\}/.exec(toolsSource)
  const policyConstValid = Boolean(policyConstMatch && /\bappOnlyWrite\s*:\s*true\b/.test(policyConstMatch[1]))

  const defBlock = defSource.slice(definitionStart, definitionEnd)
  const arrayBody = extractDefinitionsArrayBody(defBlock)
  const appOnlyWriteTools = new Set()
  for (const obj of splitTopLevelObjects(arrayBody)) {
    const nameMatch = /\bname:\s*"([^"]+)"/.exec(obj)
    if (!nameMatch) continue
    if (!/\b_meta:\s*appOnly(?:Write)?Meta\b/.test(obj)) continue
    const readOnlyTrue = /\breadOnlyHint:\s*true\b/.test(obj)
    if (!readOnlyTrue) appOnlyWriteTools.add(nameMatch[1])
  }

  const policyBlock = toolsSource.slice(policyStart, policyEnd)
  const policyEntries = new Map()
  for (const match of policyBlock.matchAll(/^\s{2}([a-z0-9_]+)\s*:\s*(.+?)(?:,\s*$|\s*$)/gm)) {
    policyEntries.set(match[1], match[2])
  }

  for (const name of appOnlyWriteTools) {
    const expr = policyEntries.get(name)
    if (!expr) {
      problems.push(`appOnly write tool ${name} missing from TOOL_POLICIES`)
      continue
    }
    if (/\bappOnlyWrite\s*:\s*false\b/.test(expr)) {
      problems.push(`appOnly write tool ${name} must not set appOnlyWrite: false`)
      continue
    }
    const explicitTrue = /\bappOnlyWrite\s*:\s*true\b/.test(expr)
    const viaValidConst = policyConstValid && /\bAPP_ONLY_WRITE_POLICY\b/.test(expr)
    if (!explicitTrue && !viaValidConst) {
      problems.push(`appOnly write tool ${name} must be marked appOnlyWrite: true`)
    }
  }
  return problems
}

/**
 * Pure budget evaluation so tests can exercise every boundary without
 * fabricating a dist tree. Returns a list of human-readable failures.
 */
function evaluateBudgets({ srcLines, srcBytes, distTotal, distSizes, fileLines }) {
  const problems = []
  if (!Number.isFinite(srcLines) || srcLines > SRC_LINE_LIMIT) {
    problems.push(`src physical lines ${srcLines} exceed ${SRC_LINE_LIMIT}`)
  }
  if (!Number.isFinite(srcBytes) || srcBytes > SRC_BYTES_LIMIT) {
    problems.push(`src source bytes ${srcBytes} exceed ${SRC_BYTES_LIMIT} (baseline ${SRC_BYTES_BASELINE} +38%)`)
  }
  // Optional per-file line budgets (physical lines, LF-normalized) keep the
  // two structural hotspots from silently absorbing new code.
  if (fileLines !== undefined) {
    for (const [name, limit] of Object.entries(FILE_LINE_LIMITS)) {
      const lines = fileLines?.[name]
      if (!Number.isFinite(lines)) {
        problems.push(`missing physical line count for ${name}`)
      } else if (lines > limit) {
        problems.push(`${name} physical lines ${lines} exceed ${limit}`)
      }
    }
  }
  for (const name of DIST_MAIN) {
    const size = distSizes?.[name]
    if (size === undefined) {
      problems.push(`missing dist/${name}; run npm run build first`)
      continue
    }
    if (size === 0) {
      problems.push(`dist/${name} is empty (0B)`)
      continue
    }
    const limit = name === "server.mjs" ? SERVER_LIMIT : name === "app.js" ? APP_JS_LIMIT : name === "app.css" ? APP_CSS_LIMIT : null
    if (limit !== null && size > limit) {
      problems.push(`dist/${name} ${size}B exceeds ${limit}B (${limit / 1024}KiB)`)
    }
  }
  for (const name of DIST_REQUIRED) {
    if (DIST_MAIN.includes(name)) continue
    const size = distSizes?.[name]
    if (size === undefined) problems.push(`missing dist/${name}`)
    else if (size === 0) problems.push(`dist/${name} is empty (0B)`)
  }
  for (const [name, size] of Object.entries(distSizes || {})) {
    if (name.startsWith("assets/") && size === 0 && !DIST_REQUIRED.includes(name)) {
      problems.push(`dist/${name} is empty (0B)`)
    }
  }
  problems.push(...evaluateServerChunks({ distSizes }).problems)
  if (!Number.isFinite(distTotal) || distTotal > DIST_TOTAL_LIMIT) {
    problems.push(`dist total ${distTotal}B exceeds ${DIST_TOTAL_LIMIT}B`)
  }
  return problems
}

/**
 * Dist freshness: build.json must match package.json and must not be older
 * than the newest src file. A 2s tolerance avoids same-second build noise.
 */
function evaluateFreshness({ buildVersion, packageVersion, builtAt, maxSrcMtimeMs, toleranceMs = 2000 }) {
  const problems = []
  if (buildVersion !== packageVersion) {
    problems.push(`dist/build.json version ${String(buildVersion)} does not match package.json version ${String(packageVersion)}`)
  }
  const builtAtMs = typeof builtAt === "string" ? Date.parse(builtAt) : NaN
  if (!Number.isFinite(builtAtMs)) {
    problems.push(`dist/build.json builtAt is invalid: ${String(builtAt)}`)
  } else if (Number.isFinite(maxSrcMtimeMs) && maxSrcMtimeMs > builtAtMs + toleranceMs) {
    problems.push(`dist is stale: newest src mtime ${new Date(maxSrcMtimeMs).toISOString()} is later than build.json builtAt ${builtAt} (+${toleranceMs}ms tolerance)`)
  }
  return problems
}

/**
 * Build provenance: build.json must identify the commit it was built from and
 * whether the worktree had uncommitted changes.
 */
function evaluateBuildProvenance({ commit, dirty, requireClean = false }) {
  const problems = []
  if (typeof commit !== "string" || commit.trim().length === 0) {
    problems.push(`dist/build.json commit must be a non-empty string: ${String(commit)}`)
  }
  if (typeof dirty !== "boolean") {
    problems.push(`dist/build.json dirty must be boolean: ${String(dirty)}`)
  } else if (requireClean && dirty !== false) {
    problems.push("dist/build.json dirty must be false for release builds (commit changes before releasing)")
  }
  return problems
}

/**
 * Chunk graph gate. esbuild emits content-hashed chunks, so the required
 * artifact list cannot enumerate them by name. Instead every relative module
 * specifier in the built output must resolve to a file that exists in dist,
 * every module must be non-empty, and every chunk must be reachable from a
 * main entry so stale chunks from an older build cannot linger in dist.
 */

const REGEX_BACKSLASH = String.fromCharCode(92)
const REGEX_DQ = String.fromCharCode(34)
const REGEX_SQ = String.fromCharCode(39)
const MODULE_SPECIFIER = new RegExp(
  "(?:from|import|require)" + REGEX_BACKSLASH + "s*" + REGEX_BACKSLASH + "(?" + REGEX_BACKSLASH + "s*" +
  "[" + REGEX_DQ + REGEX_SQ + "](" + REGEX_BACKSLASH + ".[" + "^" + REGEX_DQ + REGEX_SQ + REGEX_BACKSLASH + "s]+" + REGEX_BACKSLASH + ".m?js)[" + REGEX_DQ + REGEX_SQ + "]",
  "g",
)

function collectModuleSpecifiers(text) {
  const out = []
  for (const match of text.matchAll(MODULE_SPECIFIER)) out.push(match[1])
  return out
}
function evaluateChunkGraph({ files }) {
  const problems = []
  const names = Object.keys(files || {})
  const roots = ["server.mjs", "app.js"].filter((name) => names.includes(name))
  const edges = new Map()
  for (const name of names) {
    const text = files[name] ?? ""
    if (text.length === 0) {
      problems.push(`dist/${name} is empty (0B)`)
      edges.set(name, [])
      continue
    }
    const targets = []
    for (const specifier of collectModuleSpecifiers(text)) {
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(name), specifier))
      if (resolved.startsWith("..")) {
        problems.push(`dist/${name} imports outside dist: ${specifier}`)
        continue
      }
      targets.push(resolved)
      if (!names.includes(resolved)) problems.push(`dist/${name} imports missing module ${resolved}`)
    }
    edges.set(name, targets)
  }
  const seen = new Set(roots)
  const queue = [...roots]
  while (queue.length > 0) {
    const current = queue.shift()
    for (const next of edges.get(current) ?? []) {
      if (seen.has(next)) continue
      seen.add(next)
      queue.push(next)
    }
  }
  for (const name of names) {
    if (!seen.has(name)) problems.push(`dist/${name} is not reachable from ${roots.join(" or ") || "any entry"} (orphan chunk)`)
  }
  return problems
}
/** 0.22.0 目标：UI -> server 零例外（Batch 3 已将唯一窄过渡迁移到 shared）。 */
const UI_SERVER_TRANSITION_ALLOWLIST = {}
/** 0.22.0 decoupling target for src/server/tasks.ts (hard gate budget stays 1200). */
const TASKS_LINE_TARGET = 800
const IMPORT_SPECIFIER = /(?:from\s+|import\s*\(\s*|import\s+|export\s+\*\s+from\s+)["']([^"']+)["']/g
const STATIC_IMPORT_SPECIFIER = /(?:from\s+|import\s+|export\s+\*\s+from\s+)["']([^"']+)["']/g

function collectImportSpecifiers(source) {
  const specs = []
  for (const match of source.matchAll(IMPORT_SPECIFIER)) specs.push(match[1])
  return specs
}

/** Load-time (static) imports only; lazy dynamic import() edges do not create a module cycle. */
function collectStaticImportSpecifiers(source) {
  const specs = []
  for (const match of source.matchAll(STATIC_IMPORT_SPECIFIER)) specs.push(match[1])
  return specs
}

function resolveRelativeServerImport(fromRelative, specifier) {
  if (!specifier.startsWith(".")) return null
  return path.posix.normalize(path.posix.join(path.posix.dirname(fromRelative), specifier))
}

function isPureReExportBarrel(source) {
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|\s)\/\/[^\n]*/g, "$1")
    .trim()
  if (!stripped) return false
  const statements = stripped.split(";").map((item) => item.trim()).filter(Boolean)
  return (
    statements.length > 0 &&
    statements.every((statement) =>
      /^export\s+(?:\*|\{[^}]*\})\s+from\s+["'][^"']+["']$/.test(statement),
    )
  )
}

function collectDefinitionNames(source) {
  const names = new Set()
  const start = source.indexOf("export function toolDefinitions()")
  if (start < 0) return names
  let end = source.indexOf("\nfunction fail(", start)
  if (end < 0) end = source.length
  for (const match of source.slice(start, end).matchAll(/\bname:\s*"([^"]+)"/g)) names.add(match[1])
  return names
}

function collectCaseNames(source) {
  const names = new Set()
  for (const match of source.matchAll(/case\s+"((?:team|open_team)[a-z0-9_]*)"/g)) names.add(match[1])
  for (const match of source.matchAll(/^\s{2}((?:team|open_team)[a-z0-9_]*)\s*:/gm)) names.add(match[1])
  for (const match of source.matchAll(/^\s{4}\["((?:team|open_team)[a-z0-9_]*)"\s*,/gm)) names.add(match[1])
  return names
}

/**
 * Static architecture gates for 0.22.0:
 *  1. src/ui must not import src/server (pure-barrel transition allowlist only).
 *  2. every tool definition / switch case in tools.ts has a TOOL_POLICIES entry.
 *  3. src/server modules have no circular dependencies.
 *  4. src/server/tasks.ts stays within the 800-line decoupling target.
 */
function evaluateArchitecture({ files, uiTransitionAllowlist = UI_SERVER_TRANSITION_ALLOWLIST }) {
  const problems = []
  const isSourceFile = (file) => /\.(ts|tsx|js|mjs)$/.test(file)
  // Layer 4 (§ four-layer matrix) — src/ui may only depend on src/shared.
  for (const [file, source] of Object.entries(files || {})) {
    if (typeof source !== "string") continue
    if (!file.startsWith("src/ui/")) continue
    if (!isSourceFile(file)) continue
    for (const specifier of collectImportSpecifiers(source)) {
      const resolved = resolveRelativeServerImport(file, specifier)
      if (!resolved) continue
      if (resolved.startsWith("src/providers/")) {
        problems.push(`${file} must not import provider module ${specifier} (${resolved})`)
        continue
      }
      if (!resolved.startsWith("src/server/")) continue
      const targetTs = resolved.replace(/\.js$/, ".ts")
      const target = files[resolved] ?? files[targetTs] ?? ""
      const allowed = (uiTransitionAllowlist[file] || []).includes(specifier)
      if (allowed && isPureReExportBarrel(target)) continue
      problems.push(`${file} must not import server module ${specifier} (${resolved})`)
    }
  }

  // Four-layer import matrix.
  //  - src/shared/ must stay contract-only: zero imports of src/server, src/ui,
  //    and (other than the catalog-aggregation barrel) src/providers.
  //  - src/server/core/ must not reach upward into tasks.ts, tools/, runtime/, ui/.
  //  - src/providers/<id>/ must never import another provider directory.
  for (const [file, source] of Object.entries(files || {})) {
    if (typeof source !== "string" || !isSourceFile(file)) continue
    const segments = file.split("/")
    if (file.startsWith("src/shared/")) {
      for (const specifier of collectImportSpecifiers(source)) {
        const resolved = resolveRelativeServerImport(file, specifier)
        if (!resolved) continue
        if (resolved.startsWith("src/server/") || resolved.startsWith("src/ui/")) {
          problems.push(`${file} must not import ${resolved} (shared layer depends on neither server nor ui)`)
        } else if (resolved.startsWith("src/providers/")) {
          const allow = SHARED_PROVIDER_EDGE_ALLOWLIST[file] || []
          if (!allow.includes(specifier)) {
            problems.push(`${file} must not import provider module ${specifier} (${resolved})`)
          }
        }
      }
    } else if (file.startsWith("src/server/core/")) {
      for (const specifier of collectImportSpecifiers(source)) {
        const resolved = resolveRelativeServerImport(file, specifier)
        if (!resolved) continue
        if (
          resolved === "src/server/tasks" ||
          resolved === "src/server/tasks.ts" ||
          resolved.startsWith("src/server/tools/") ||
          resolved.startsWith("src/server/runtime/") ||
          resolved.startsWith("src/ui/")
        ) {
          problems.push(`${file} must not import ${resolved} (core layer must not depend upward on tasks/tools/runtime/ui)`)
        }
      }
    } else if (segments[0] === "src" && segments[1] === "providers" && segments.length >= 4) {
      const owner = segments[2]
      for (const specifier of collectImportSpecifiers(source)) {
        const resolved = resolveRelativeServerImport(file, specifier)
        if (!resolved || !resolved.startsWith("src/providers/")) continue
        const target = resolved.split("/")
        if (target.length >= 4 && target[2] !== owner) {
          problems.push(`${file} must not import provider module ${specifier} (${resolved}) — no cross-provider imports`)
        }
      }
    }
  }

  // Layer-2 core single-file line budget: dynamically cover every core *.ts
  // file so new core modules cannot slip past a hardcoded list.
  const coreFiles = Object.keys(files || {})
    .filter((file) => file.startsWith("src/server/core/") && file.endsWith(".ts"))
    .sort()
  if (coreFiles.length === 0) {
    problems.push("src/server/core/ has no .ts source files (core line budget gate fail-closed)")
  }
  for (const file of coreFiles) {
    const coreSource = files?.[file]
    if (typeof coreSource !== "string") {
      problems.push(`missing source for core file ${file}`)
      continue
    }
    const coreLines = (coreSource.replace(/\r\n/g, "\n").match(/\n/g) || []).length
    const limit = CORE_FILE_LINE_LIMITS[file] ?? CORE_FILE_LINE_LIMIT
    if (coreLines > limit) {
      problems.push(`${file} physical lines ${coreLines} exceed ${limit}`)
    }
  }

  const toolsSource = files?.["src/server/tools.ts"]
  if (typeof toolsSource === "string") {
    const schemasSource = files?.["src/server/tools/schemas.ts"]
    const dispatchSource = files?.["src/server/tools/dispatch.ts"]
    const adminSource = files?.["src/server/tools/admin.ts"]
    const splitMode = [schemasSource, dispatchSource, adminSource].some((src) => typeof src === "string")
    if (splitMode) {
      const policyStart = toolsSource.indexOf("const TOOL_POLICIES")
      const policyEnd = toolsSource.indexOf("\nfunction assertTaskOwner", policyStart)
      if (policyStart < 0 || policyEnd < 0) {
        problems.push("tools.ts architecture markers not found (TOOL_POLICIES)")
      } else {
        const policies = new Set(
          [...toolsSource.slice(policyStart, policyEnd).matchAll(/^\s{2}([a-z0-9_]+)\s*:/gm)].map((match) => match[1]),
        )
        const definitions = new Set()
        for (const src of [schemasSource, toolsSource]) {
          if (typeof src !== "string") continue
          for (const name of collectDefinitionNames(src)) definitions.add(name)
        }
        const cases = new Set()
        for (const src of [dispatchSource, adminSource, toolsSource]) {
          if (typeof src !== "string") continue
          for (const name of collectCaseNames(src)) cases.add(name)
        }
        if (!definitions.size) problems.push("tools toolDefinitions() has no registered tools")
        if (!policies.size) problems.push("tools TOOL_POLICIES has no entries")
        if (!cases.size) problems.push("tools callTool has no registered switch cases")
        for (const name of definitions) {
          if (!policies.has(name)) problems.push(`tool ${name} missing from TOOL_POLICIES`)
          if (!cases.has(name)) problems.push(`tool ${name} missing switch case in callTool`)
        }
        for (const name of policies) {
          if (!definitions.has(name)) problems.push(`TOOL_POLICIES entry ${name} has no tool definition`)
        }
        for (const name of cases) {
          if (!definitions.has(name)) problems.push(`callTool case ${name} has no tool definition`)
        }
        problems.push(...evaluateAppOnlyWritePolicies(toolsSource, typeof schemasSource === "string" ? schemasSource : undefined))
      }
    } else {
      const definitionStart = toolsSource.indexOf("export function toolDefinitions()")
      const definitionEnd = toolsSource.indexOf("\nfunction fail(", definitionStart)
      const policyStart = toolsSource.indexOf("const TOOL_POLICIES")
      const policyEnd = toolsSource.indexOf("\nfunction assertTaskOwner", policyStart)
      const callStart = toolsSource.indexOf("export async function callTool(")
      const callEnd = toolsSource.indexOf("\nexport function resourcesListResult(", callStart)
      if ([definitionStart, definitionEnd, policyStart, policyEnd, callStart, callEnd].some((index) => index < 0)) {
        problems.push("tools.ts architecture markers not found (toolDefinitions/TOOL_POLICIES/callTool)")
      } else {
        const definitions = new Set(
          [...toolsSource.slice(definitionStart, definitionEnd).matchAll(/\bname:\s*"([^"]+)"/g)].map((match) => match[1]),
        )
        const policies = new Set(
          [...toolsSource.slice(policyStart, policyEnd).matchAll(/^\s{2}([a-z0-9_]+)\s*:/gm)].map((match) => match[1]),
        )
        const cases = new Set(
          [...toolsSource.slice(callStart, callEnd).matchAll(/case\s+"([^"]+)"/g)].map((match) => match[1]),
        )
        if (!definitions.size) problems.push("tools.ts toolDefinitions() has no registered tools")
        for (const name of definitions) {
          if (!policies.has(name)) problems.push(`tool ${name} missing from TOOL_POLICIES`)
          if (!cases.has(name)) problems.push(`tool ${name} missing switch case in callTool`)
        }
        for (const name of policies) {
          if (!definitions.has(name)) problems.push(`TOOL_POLICIES entry ${name} has no tool definition`)
        }
        for (const name of cases) {
          if (!definitions.has(name)) problems.push(`callTool case ${name} has no tool definition`)
        }
        problems.push(...evaluateAppOnlyWritePolicies(toolsSource))
      }
    }
  }

  const graphFiles = Object.keys(files || {}).filter(
    (file) => (file.startsWith("src/server/") || file.startsWith("src/providers/")) && file.endsWith(".ts"),
  )
  const graph = new Map()
  for (const file of graphFiles) {
    const edges = new Set()
    for (const specifier of collectStaticImportSpecifiers(files[file] || "")) {
      const resolved = resolveRelativeServerImport(file, specifier)
      if (!resolved) continue
      const target = graphFiles.includes(resolved) ? resolved : resolved.replace(/\.js$/, ".ts")
      if (graphFiles.includes(target)) edges.add(target)
    }
    graph.set(file, [...edges])
  }
  const state = new Map()
  const stack = []
  const reportedCycles = new Set()
  const visit = (node) => {
    const current = state.get(node) || 0
    if (current === 2) return
    if (current === 1) {
      const cycleStart = stack.indexOf(node)
      const cycle = [...stack.slice(cycleStart), node]
      const key = cycle.join(" -> ")
      if (!reportedCycles.has(key)) {
        reportedCycles.add(key)
        problems.push(`circular dependency: ${key}`)
      }
      return
    }
    state.set(node, 1)
    stack.push(node)
    for (const next of graph.get(node) || []) visit(next)
    stack.pop()
    state.set(node, 2)
  }
  for (const node of graphFiles) visit(node)

  const tasksSource = files?.["src/server/tasks.ts"]
  if (typeof tasksSource === "string") {
    const lineCount = (tasksSource.replace(/\r\n/g, "\n").match(/\n/g) || []).length
    if (lineCount > TASKS_LINE_TARGET) {
      problems.push(`src/server/tasks.ts physical lines ${lineCount} exceed decoupling target ${TASKS_LINE_TARGET}`)
    }
  }
  return problems
}

/**
 * CSS static scan: src/ui/**\/*.css and dist/app.css must not embed
 * `data:image` payloads (case-insensitive).
 */
function evaluateCssNoDataImage(cssSources) {
  const problems = []
  for (const [name, source] of Object.entries(cssSources || {})) {
    if (typeof source !== "string") continue
    if (/data:image/i.test(source)) {
      problems.push(`${name} must not contain data:image`)
    }
  }
  return problems
}

async function main() {
  const manifest = JSON.parse(await readFile(path.join(root, ".qoder-plugin/plugin.json"), "utf8"))
  const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"))
  check(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(manifest.name), "manifest.name must be kebab-case")
  // Plugin worktrees use task_* directory names, so accept the package name too.
  check(manifest.name === pkg.name || manifest.name === path.basename(root), "manifest.name must match the plugin directory or package name")
  check(/^\d+\.\d+\.\d+$/.test(manifest.version), "manifest.version must be semantic versioning")
  check(manifest.version === pkg.version, `.qoder-plugin/plugin.json version ${manifest.version} must match package.json version ${pkg.version}`)
  for (const rel of [".antigravity-plugin/plugin.json", "claude-code-plugin/.claude-plugin/plugin.json"]) {
    if (!(await exists(rel))) continue
    const extraManifest = JSON.parse(await readFile(path.join(root, rel), "utf8"))
    check(extraManifest.version === pkg.version, `${rel} version ${extraManifest.version} must match package.json version ${pkg.version}`)
  }
  if (await exists("package-lock.json")) {
    const lock = JSON.parse(await readFile(path.join(root, "package-lock.json"), "utf8"))
    check(lock.version === pkg.version, `package-lock.json version ${lock.version} must match package.json version ${pkg.version}`)
    const lockRootVer = lock.packages?.[""]?.version
    if (lockRootVer !== undefined) {
      check(lockRootVer === pkg.version, `package-lock.json packages[""].version ${lockRootVer} must match package.json version ${pkg.version}`)
    }
  }
  check(typeof manifest.displayName === "string" && manifest.displayName.trim().length > 0, "manifest.displayName is required")

  const mcp = JSON.parse(await readFile(path.join(root, ".mcp.json"), "utf8"))
  check(mcp.mcpServers && typeof mcp.mcpServers === "object", ".mcp.json must contain mcpServers")
  const server = mcp.mcpServers["cli-team-console"]
  check(server?.command === "${QODER_NODE_RUNTIME}", "MCP server must use Qoder bundled Node.js")
  check(Array.isArray(server?.args) && server.args.includes("${QODER_PLUGIN_ROOT}/dist/server.mjs"), "MCP server path is invalid")

  for (const file of ["README.md", "THIRD_PARTY_NOTICES.md"]) {
    check(await exists(file), `missing required file: ${file}`)
  }

  const skillRoot = path.join(root, "skills")
  for (const file of await walk(skillRoot)) {
    if (path.basename(file) !== "SKILL.md") continue
    const text = await readFile(file, "utf8")
    const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)
    check(Boolean(match), `invalid SKILL.md frontmatter: ${path.relative(root, file)}`)
    if (match) {
      check(/^name:\s*\S.+/m.test(match[1]), `SKILL.md missing name: ${path.relative(root, file)}`)
      check(/^description:\s*\S.+/m.test(match[1]), `SKILL.md missing description: ${path.relative(root, file)}`)
    }
  }
  for (const [primaryLabel, mirrorLabel] of SKILL_PARITY_PAIRS) {
    const hasPrimary = await exists(primaryLabel)
    const hasMirror = await exists(mirrorLabel)
    check(hasPrimary, `missing primary SKILL.md: ${primaryLabel}`)
    check(hasMirror, `missing mirror SKILL.md: ${mirrorLabel}`)
    if (hasPrimary && hasMirror) {
      const primaryText = await readFile(path.join(root, primaryLabel), "utf8")
      const mirrorText = await readFile(path.join(root, mirrorLabel), "utf8")
      failures.push(...evaluateSkillParity({ primaryText, mirrorText, primaryLabel, mirrorLabel }))
    }
  }

  const runtimeFiles = [".mcp.json", ".qoder-plugin/plugin.json", "dist/server.mjs", "dist/app.html", "dist/app.js"]
  for (const relative of runtimeFiles) {
    if (!(await exists(relative))) continue
    const text = await readFile(path.join(root, relative), "utf8")
    check(!/[A-Za-z]:\\Users\\/i.test(text), `machine-specific path found in ${relative}`)
    check(!/sk-[A-Za-z0-9]{20,}/.test(text), `possible API key found in ${relative}`)
  }

  const src = await srcStats()
  const fileLines = {}
  for (const name of [...Object.keys(FILE_LINE_LIMITS), ...Object.keys(FILE_LINE_WARNINGS)]) {
    const text = (await readFile(path.join(root, name), "utf8")).replace(/\r\n/g, "\n")
    fileLines[name] = (text.match(/\n/g) || []).length
  }
  const dist = await distStats()
  const serverChunks = evaluateServerChunks({ distSizes: dist.sizes })
  const cssBytes = dist.sizes?.["app.css"]
  const jsBytes = dist.sizes?.["app.js"]
  const warnings = [
    ...serverChunks.warnings,
    ...(Number.isFinite(cssBytes) && cssBytes > APP_CSS_WARN_LIMIT
      ? [`dist/app.css ${cssBytes}B exceeds 90% warning threshold ${APP_CSS_WARN_LIMIT}B (limit ${APP_CSS_LIMIT}B)`]
      : []),
    ...(Number.isFinite(jsBytes) && jsBytes > APP_JS_WARN_LIMIT
      ? [`dist/app.js ${jsBytes}B exceeds warning threshold ${APP_JS_WARN_LIMIT}B (limit ${APP_JS_LIMIT}B)`]
      : []),
    ...evaluateFileLineWarnings({ fileLines }),
  ]
  for (const warning of warnings) console.warn(`warn: ${warning}`)
  failures.push(...evaluateBudgets({ srcLines: src.lines, srcBytes: src.bytes, distTotal: dist.total, distSizes: dist.sizes, fileLines }))
  const moduleFiles = {}
  for (const name of Object.keys(dist.sizes ?? {})) {
    if (!name.endsWith(".js") && !name.endsWith(".mjs")) continue
    moduleFiles[name] = await readFile(path.join(root, "dist", name), "utf8")
  }
  failures.push(...evaluateChunkGraph({ files: moduleFiles }))
  const sourceFiles = {}
  for (const file of await walk(path.join(root, "src"))) {
    const relative = path.relative(root, file).split(path.sep).join("/")
    sourceFiles[relative] = await readFile(file, "utf8")
  }
  if (!sourceFiles["src/server/tools.ts"]) failures.push("missing src/server/tools.ts for architecture check")
  failures.push(...evaluateArchitecture({
    files: sourceFiles,
    uiTransitionAllowlist: UI_SERVER_TRANSITION_ALLOWLIST,
  }))

  const cssSources = {}
  for (const [relative, source] of Object.entries(sourceFiles)) {
    if (relative.startsWith("src/ui/") && relative.endsWith(".css")) cssSources[relative] = source
  }
  try {
    cssSources["dist/app.css"] = await readFile(path.join(root, "dist/app.css"), "utf8")
  } catch {}
  failures.push(...evaluateCssNoDataImage(cssSources))
  if (await exists("dist/build.json")) {
    try {
      const buildInfo = JSON.parse(await readFile(path.join(root, "dist/build.json"), "utf8"))
      failures.push(...evaluateFreshness({
        buildVersion: buildInfo.version,
        packageVersion: pkg.version,
        builtAt: buildInfo.builtAt,
        maxSrcMtimeMs: src.maxMtimeMs,
      }))
      const requireClean = process.argv.includes("--release") || process.env.CLI_TEAM_RELEASE_CHECK === "1"
      failures.push(...evaluateBuildProvenance({ commit: buildInfo.commit, dirty: buildInfo.dirty, requireClean }))
    } catch {
      failures.push("dist/build.json is not valid JSON")
    }
  }

  if (failures.length) {
    console.error(failures.map(item => `- ${item}`).join("\n"))
    process.exit(1)
  }
  console.log(`Static checks passed for ${manifest.name}@${manifest.version} (src ${src.lines} lines/${src.bytes}B, dist ${dist.total}B, serverChunks ${serverChunks.totalBytes}B/${serverChunks.fileCount}f, core ${serverChunks.coreBytes}B, app.css ${dist.sizes["app.css"]}B)`)
}

const isMain = typeof import.meta.main === "boolean"
  ? import.meta.main
  : Boolean(process.argv[1]) && path.basename(process.argv[1]) === path.basename(fileURLToPath(import.meta.url))
if (isMain) {
  main().catch((error) => {
    console.error(`check failed: ${error?.stack ?? error}`)
    process.exit(1)
  })
}

export {
  DIST_MAIN,
  DIST_REQUIRED,
  DIST_TOTAL_LIMIT,
  APP_CSS_LIMIT,
  APP_CSS_WARN_LIMIT,
  APP_JS_LIMIT,
  APP_JS_WARN_LIMIT,
  CORE_FILE_LINE_LIMITS,
  FILE_LINE_LIMITS,
  FILE_LINE_WARNINGS,
  SHARED_PROVIDER_EDGE_ALLOWLIST,
  SERVER_CHUNKS_TOTAL_LIMIT,
  SERVER_CHUNKS_WARN_LIMIT,
  SERVER_CORE_LIMIT,
  SERVER_LIMIT,
  SKILL_PARITY_PAIRS,
  SRC_BYTES_BASELINE,
  SRC_BYTES_LIMIT,
  SRC_LINE_LIMIT,
  evaluateAppOnlyWritePolicies,
  evaluateArchitecture,
  evaluateBudgets,
  evaluateBuildProvenance,
  evaluateChunkGraph,
  evaluateCssNoDataImage,
  evaluateFileLineWarnings,
  evaluateFreshness,
  evaluateServerChunks,
  evaluateSkillParity,
  isPureReExportBarrel,
  TASKS_LINE_TARGET,
  UI_SERVER_TRANSITION_ALLOWLIST,
}
