/**
 * 0.26.0 stage-0 gate — esbuild metafile size accounting (read-only).
 *
 * Reads the metafiles written by `npm run build -- --metafile`
 * (artifacts/meta-server.json + artifacts/meta-ui.json) and produces a
 * per-source / per-output / per-directory size ledger plus an honest
 * "cut candidate" estimate for the modules slated for removal in 0.26.0.
 *
 * Answers review §3.6(1): "app.js 357KB->230KB / dist 1000KB->720KB 到底砍哪块
 * 真省多少 KB" with real bytesInOutput numbers instead of guesswork.
 *
 * Usage: node scripts/metafile-accounting.mjs [--out <path>]
 */
import { readFile, writeFile, mkdir } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const outArgIndex = process.argv.indexOf("--out")
const outPath = outArgIndex >= 0 && process.argv[outArgIndex + 1]
  ? path.resolve(root, process.argv[outArgIndex + 1])
  : path.join(root, "docs/agent/metafile-accounting-0.26.json")

const serverMeta = JSON.parse(await readFile(path.join(root, "artifacts/meta-server.json"), "utf8"))
const uiMeta = JSON.parse(await readFile(path.join(root, "artifacts/meta-ui.json"), "utf8"))

// Files roadmap-0.26 deletes (basename match keeps it robust to dir moves).
const CUT_CANDIDATES = [
  "wsl.ts", "wsl-cache.ts",
  "worktree.ts", "worktree-pool.ts", "worktree-merge.ts", "task-worktree.ts", "checkpoints.ts",
  "diff-drawer.ts", "playbooks.ts",
]
const CUT_SET = new Set(CUT_CANDIDATES)

function normalize(file) {
  return file.split(path.sep).join("/").replace(/^\.\//, "")
}
function groupOf(file) {
  const f = normalize(file)
  if (f.includes("node_modules/")) return "node_modules"
  if (f.startsWith("src/server/")) return "src/server"
  if (f.startsWith("src/shared/")) return "src/shared"
  if (f.startsWith("src/ui/")) return "src/ui"
  if (f.startsWith("src/providers/")) return "src/providers"
  return "other"
}
function basename(file) {
  return normalize(file).split("/").pop() ?? file
}

/** per-source bytesInOutput aggregated across every output of a bundle */
function analyzeBundle(meta) {
  const perSource = new Map()
  const outputs = []
  for (const [out, info] of Object.entries(meta.outputs || {})) {
    const bytes = Number(info.bytes) || 0
    outputs.push({ name: normalize(out), bytes })
    for (const [src, iv] of Object.entries(info.inputs || {})) {
      const add = Number(iv.bytesInOutput) || 0
      perSource.set(normalize(src), (perSource.get(normalize(src)) || 0) + add)
    }
  }
  outputs.sort((a, b) => b.bytes - a.bytes)
  const sources = [...perSource.entries()].map(([file, bytes]) => ({ file, bytes })).sort((a, b) => b.bytes - a.bytes)
  const byGroup = {}
  for (const { file, bytes } of sources) byGroup[groupOf(file)] = (byGroup[groupOf(file)] || 0) + bytes
  const cutCandidates = sources.filter((s) => CUT_SET.has(basename(s.file)))
  const cutTotal = cutCandidates.reduce((sum, s) => sum + s.bytes, 0)
  return {
    totalOutputBytes: outputs.reduce((sum, o) => sum + o.bytes, 0),
    outputs: outputs.slice(0, 20),
    byGroup,
    cutCandidates,
    cutCandidateBytes: cutTotal,
    topSources: sources.slice(0, 30),
    sourceCount: sources.length,
  }
}

const server = analyzeBundle(serverMeta)
const ui = analyzeBundle(uiMeta)

// app.js and app.css are separate UI outputs; report each side explicitly.
function outputInputs(meta, outputName) {
  const info = meta.outputs?.[outputName] ?? meta.outputs?.[`dist/${outputName}`]
  if (!info) return { bytes: 0, sources: [] }
  const sources = Object.entries(info.inputs || {})
    .map(([file, iv]) => ({ file: normalize(file), bytes: Number(iv.bytesInOutput) || 0 }))
    .sort((a, b) => b.bytes - a.bytes)
  return { bytes: Number(info.bytes) || 0, sources }
}
const appJs = outputInputs(uiMeta, "dist/app.js")
const appCss = outputInputs(uiMeta, "dist/app.css")
const appJsCut = appJs.sources.filter((s) => CUT_SET.has(basename(s.file)))
const appJsCutBytes = appJsCut.reduce((sum, s) => sum + s.bytes, 0)

const roadmap = JSON.parse(await readFile(path.join(root, "docs/agent/roadmap-0.26.json"), "utf8"))
const targets = roadmap.hardBudgets

const ledger = {
  schemaVersion: "1.0",
  generatedAt: new Date().toISOString(),
  source: "artifacts/meta-server.json + artifacts/meta-ui.json (npm run build -- --metafile)",
  note: "bytesInOutput = minified bytes each input contributes to the emitted bundle. Numbers reflect the build snapshot present when this ledger was generated; re-run `npm run build -- --metafile` then this script to refresh.",
  targets: {
    distTotalBytesMax: targets.distTotalBytesMax,
    appJsBytesMax: targets.appJsBytesMax,
    appCssBytesMax: targets.appCssBytesMax,
  },
  measured: {
    serverTotalOutputBytes: server.totalOutputBytes,
    appJsBytes: appJs.bytes,
    appCssBytes: appCss.bytes,
    appJsPlusCssBytes: appJs.bytes + appCss.bytes,
  },
  gapToTargets: {
    appJsOverTarget: Math.max(0, appJs.bytes - targets.appJsBytesMax),
    appCssOverTarget: Math.max(0, appCss.bytes - targets.appCssBytesMax),
  },
  cutCandidateEstimate: {
    note: "Direct bytesInOutput of modules roadmap-0.26 deletes. Deleting them is necessary but NOT sufficient: remaining gap must come from UI rewrite (themes/CSS/components) per stage-5.",
    serverSide: { files: server.cutCandidates, totalBytes: server.cutCandidateBytes },
    appJsSide: { files: appJsCut, totalBytes: appJsCutBytes },
  },
  server: {
    totalOutputBytes: server.totalOutputBytes,
    outputs: server.outputs,
    byGroup: server.byGroup,
    sourceCount: server.sourceCount,
    topSources: server.topSources,
  },
  ui: {
    totalOutputBytes: ui.totalOutputBytes,
    byGroup: ui.byGroup,
    appJs: { bytes: appJs.bytes, topSources: appJs.sources.slice(0, 30) },
    appCss: { bytes: appCss.bytes, topSources: appCss.sources.slice(0, 20) },
  },
}

await mkdir(path.dirname(outPath), { recursive: true })
await writeFile(outPath, JSON.stringify(ledger, null, 2))

const kb = (n) => `${(n / 1024).toFixed(1)}KB`
console.log(`metafile accounting -> ${path.relative(root, outPath)}`)
console.log(`server total output: ${kb(server.totalOutputBytes)} (${server.outputs.length} top / ${server.sourceCount} sources)`)
console.log(`  by group: ${Object.entries(server.byGroup).map(([g, b]) => `${g}=${kb(b)}`).join(", ")}`)
console.log(`  cut candidates (server): ${kb(server.cutCandidateBytes)} across ${server.cutCandidates.length} files`)
for (const c of server.cutCandidates) console.log(`    ${kb(c.bytes).padStart(9)}  ${c.file}`)
console.log(`app.js: ${kb(appJs.bytes)} (target ${kb(targets.appJsBytesMax)}, over ${kb(Math.max(0, appJs.bytes - targets.appJsBytesMax))})`)
console.log(`app.css: ${kb(appCss.bytes)} (target ${kb(targets.appCssBytesMax)}, over ${kb(Math.max(0, appCss.bytes - targets.appCssBytesMax))})`)
console.log(`  app.js cut candidates: ${kb(appJsCutBytes)} across ${appJsCut.length} files`)
for (const c of appJsCut) console.log(`    ${kb(c.bytes).padStart(9)}  ${c.file}`)
console.log(`app.js top sources:`)
for (const s of appJs.sources.slice(0, 12)) console.log(`    ${kb(s.bytes).padStart(9)}  ${s.file}`)
