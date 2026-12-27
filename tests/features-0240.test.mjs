/**
 * Phase 4 / 4A: zero-runtime-dependency standout modules.
 *
 *  - command-palette: fuzzyScore / filterCommands ordering & category grouping.
 *  - checkpoints: side-effect-free git checkpoints in a real repo + linked
 *    worktree (clean => created:false, stash stack stays empty, diff readable,
 *    restore fail-closed on the main repo, non-hex OIDs rejected).
 *  - export-bundle: markdown + json formats, DAG/duration fields, secret/PII
 *    redaction and byte-cap truncation.
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build, stop } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "features-0240-"))

let palette
let exportBundle

async function bundleModule(relTs, outName) {
  const outfile = path.join(tmpRoot, outName)
  await build({
    entryPoints: [path.join(root, relTs)],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
    logLevel: "error",
  })
  return import(pathToFileURL(outfile).href)
}

before(async () => {
  palette = await bundleModule("src/ui/components/command-palette.ts", "command-palette.mjs")
  exportBundle = await bundleModule("src/server/export-bundle.ts", "export-bundle.mjs")
})

after(async () => {
  await stop()
  await rm(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

// ---------------------------------------------------------------------------
// command-palette (pure logic only; no DOM needed)
// ---------------------------------------------------------------------------

const paletteItems = [
  { id: "new-task", title: "新建任务", category: "操作", keywords: ["new", "task"], run() {} },
  { id: "settings", title: "Settings", category: "设置", keywords: ["preferences"], run() {} },
  { id: "open-settings", title: "Open Settings", category: "设置", keywords: [], run() {} },
  { id: "theme-dark", title: "切换深色主题", category: "主题", keywords: ["theme", "dark"], run() {} },
  { id: "view-flow", title: "查看流程图", category: "视图", keywords: ["flow"], run() {} },
  { id: "cli-claude", title: "启动 Claude", category: "CLI", keywords: ["claude"], run() {} },
]

test("command-palette: fuzzyScore basic behaviour", () => {
  assert.equal(palette.fuzzyScore("", "anything"), 1)
  assert.equal(palette.fuzzyScore("zzz", "settings"), -1)
  assert.ok(palette.fuzzyScore("set", "settings") > 0)
  assert.ok(palette.fuzzyScore("stg", "settings") > 0, "subsequence should match")
  // case-insensitive
  assert.equal(palette.fuzzyScore("SET", "settings"), palette.fuzzyScore("set", "settings"))
  // prefix beats a mid-string substring
  assert.ok(palette.fuzzyScore("set", "settings") > palette.fuzzyScore("set", "reset"))
})

test("command-palette: filterCommands groups by category order and sorts within group", () => {
  const all = palette.filterCommands(paletteItems, "")
  assert.equal(all.length, paletteItems.length)
  // Categories appear as contiguous blocks in the fixed order CLI → 主题 → 视图 → 操作 → 设置.
  const seen = []
  for (const item of all) {
    if (seen[seen.length - 1] !== item.category) seen.push(item.category)
  }
  assert.deepEqual(seen, ["CLI", "主题", "视图", "操作", "设置"])
  // Inside 设置 the prefix match ranks before the mid-string match.
  const settings = all.filter((item) => item.category === "设置").map((item) => item.id)
  assert.deepEqual(settings, ["settings", "open-settings"])
})

test("command-palette: filterCommands matches keywords and drops non-matches", () => {
  assert.deepEqual(palette.filterCommands(paletteItems, "theme").map((i) => i.id), ["theme-dark"])
  assert.deepEqual(palette.filterCommands(paletteItems, "claude").map((i) => i.id), ["cli-claude"])
  assert.equal(palette.filterCommands(paletteItems, "zzzzzz").length, 0)
})

test("command-palette: filterCommands keeps grouping for a broad query", () => {
  const result = palette.filterCommands(paletteItems, "e")
  assert.ok(result.length > 1, "a broad query should keep several items")
  const order = ["CLI", "主题", "视图", "操作", "设置"]
  const indices = result.map((item) => order.indexOf(item.category))
  for (let i = 1; i < indices.length; i += 1) {
    assert.ok(indices[i] >= indices[i - 1], `category order broken at index ${i}`)
  }
})

// ---------------------------------------------------------------------------
// checkpoints removed in 0.26.0 (built-in worktree removed)
// ---------------------------------------------------------------------------

test("checkpoints module is physically removed in 0.26.0", async () => {
  const { existsSync } = await import("node:fs")
  assert.equal(existsSync(path.join(root, "src/server/checkpoints.ts")), false)
})

// ---------------------------------------------------------------------------
// export-bundle
// ---------------------------------------------------------------------------

// Built by concatenation so no secret-shaped literal lives in the tree; the
// runtime values match the redaction patterns exactly.
const secretApiKey = "sk-" + "live0123456789abcdefghijkl"
const secretBearer = "Bearer " + "abcdef0123456789ghijklmn"
const secretEmail = ["user", "example.com"].join("@")

function sampleInput(format) {
  return {
    run: {
      id: "run_1",
      title: "测试运行",
      status: "completed",
      createdAt: "2026-01-02T03:04:05.000Z",
      executionMode: "serial",
      taskIds: ["t1", "t2"],
    },
    tasks: [
      {
        id: "t1",
        title: "抓取数据",
        providerName: "Claude",
        providerId: "claude",
        status: "succeeded",
        startedAt: "2026-01-02T03:04:06.000Z",
        finishedAt: "2026-01-02T03:04:09.500Z",
        attempt: 1,
        dependsOn: [],
        result: `leaked ${secretApiKey} then ${secretBearer} mail ${secretEmail}`,
        events: [
          { seq: 1, at: "2026-01-02T03:04:06.500Z", type: "message", role: "assistant", text: `using ${secretApiKey}` },
          { seq: 2, at: "2026-01-02T03:04:07.000Z", type: "result", role: "tool", text: "done" },
        ],
      },
      {
        id: "t2",
        title: "汇总结果",
        providerName: "Codex",
        providerId: "codex",
        status: "succeeded",
        startedAt: "2026-01-02T03:04:10.000Z",
        finishedAt: "2026-01-02T03:04:12.000Z",
        attempt: 2,
        dependsOn: ["t1"],
        error: `contact ${secretEmail}`,
        events: [],
      },
    ],
    approvals: [
      {
        id: "ap1",
        taskId: "t1",
        question: `允许执行？ ${secretEmail}`,
        status: "approved",
        decision: "allow",
        riskLevel: "low_risk",
        actor: "host",
        requestedAt: "2026-01-02T03:04:06.000Z",
        resolvedAt: "2026-01-02T03:04:06.100Z",
      },
    ],
    merges: [
      {
        taskId: "t1",
        status: "merged",
        branch: "feature/t1",
        mergeCommit: "abcdef1",
        mergedAt: "2026-01-02T03:05:00.000Z",
        repoRoot: "/repo",
      },
    ],
    format,
  }
}

test("export-bundle: markdown contains DAG/timing sections and redacts secrets", () => {
  const bundle = exportBundle.buildSessionExportBundle(sampleInput("markdown"))
  assert.equal(bundle.mimeType, "text/markdown")
  assert.match(bundle.filename, /run_1/)
  assert.match(bundle.filename, /\.md$/)
  assert.match(bundle.content, /## DAG 拓扑/)
  assert.match(bundle.content, /## 任务明细/)
  assert.match(bundle.content, /## 事件流/)
  assert.match(bundle.content, /## 审批审计/)
  assert.match(bundle.content, /## 合并审计/)
  // Timing detail: t1 ran 3500ms; startedAt appears; t2 attempted twice.
  assert.match(bundle.content, /3500/)
  assert.ok(bundle.content.includes("2026-01-02T03:04:06.000Z"))
  assert.match(bundle.content, /\| 2 \|/)
  // Secrets/PII removed.
  assert.ok(!bundle.content.includes(secretApiKey))
  assert.ok(!bundle.content.includes(secretEmail))
  assert.ok(!bundle.content.includes("abcdef0123456789ghijklmn"))
  assert.ok(bundle.redactionCount > 0)
  assert.equal(bundle.truncated, false)
})

test("export-bundle: json is valid and keeps DAG/duration/attempt while redacting", () => {
  const bundle = exportBundle.buildSessionExportBundle(sampleInput("json"))
  assert.equal(bundle.mimeType, "application/json")
  assert.match(bundle.filename, /\.json$/)
  const parsed = JSON.parse(bundle.content)
  assert.equal(parsed.run.id, "run_1")
  assert.equal(parsed.tasks.length, 2)
  const t1 = parsed.tasks.find((task) => task.id === "t1")
  const t2 = parsed.tasks.find((task) => task.id === "t2")
  assert.equal(t1.durationMs, 3500)
  assert.equal(t1.status, "succeeded")
  assert.equal(t1.startedAt, "2026-01-02T03:04:06.000Z")
  assert.equal(t1.finishedAt, "2026-01-02T03:04:09.500Z")
  assert.equal(t2.attempt, 2)
  assert.ok(parsed.dag.edges.some((edge) => edge.from === "t1" && edge.to === "t2"))
  assert.ok(Array.isArray(parsed.dag.layers))
  assert.equal(parsed.approvals.length, 1)
  assert.equal(parsed.merges.length, 1)
  // Redaction applied to every string field.
  assert.ok(!bundle.content.includes(secretApiKey))
  assert.ok(!bundle.content.includes(secretEmail))
  assert.ok(!JSON.stringify(parsed.tasks).includes(secretEmail))
  assert.ok(bundle.redactionCount > 0)
})

test("export-bundle: content is capped and flagged when too large", () => {
  const input = sampleInput("markdown")
  // Short, space-separated words: big enough to truncate but avoids pathological
  // regex backtracking inside the redaction pass.
  input.tasks[0].result = "x ".repeat(400 * 1024)
  const bundle = exportBundle.buildSessionExportBundle(input)
  assert.equal(bundle.truncated, true)
  assert.ok(Buffer.byteLength(bundle.content, "utf8") <= exportBundle.MAX_BUNDLE_BYTES)
})

test("export-bundle: rejects unsupported formats", () => {
  assert.throws(
    () => exportBundle.buildSessionExportBundle({ run: { id: "r" }, tasks: [], format: "pdf" }),
    /不支持的导出格式/,
  )
})
