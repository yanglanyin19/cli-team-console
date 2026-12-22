/**
 * 0.24.0 Phase 4（4B）纯 Node 单测：
 * - task-session.matchesEventFilter 全分类
 * - diff-drawer.splitUnifiedDiffByFile 多文件 / 空输入 / +/- 统计
 * - chat.computeContextBudgetBar 三态（verified / partial / unreported）
 *
 * 三个辅助函数均以纯函数形式从 UI 组件导出；这里用 esbuild 以 node 平台打包后
 * 直接 import，确保测试的是真实实现而非复制品（.svg/.png 用 dataurl loader 兜底）。
 */
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
let tmpDir
let taskSession
let diffDrawer
let chat

async function loadModule(relPath, outName) {
  const outfile = path.join(tmpDir, outName)
  await build({
    entryPoints: [path.join(root, relPath)],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
    logLevel: "error",
    loader: { ".svg": "dataurl", ".png": "dataurl", ".webp": "dataurl" },
  })
  return import(pathToFileURL(outfile).href)
}

before(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), "ui-features-0240-"))
  ;[taskSession, diffDrawer, chat] = await Promise.all([
    loadModule("src/ui/components/task-session.ts", "task-session.mjs"),
    loadModule("src/ui/components/diff-drawer.ts", "diff-drawer.mjs"),
    loadModule("src/ui/components/chat.ts", "chat.mjs"),
  ])
})

after(async () => {
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
})

// ---- matchesEventFilter ---------------------------------------------------

function ev(partial) {
  return { seq: 1, at: "2026-01-01T00:00:00.000Z", text: "x", ...partial }
}

const CATEGORIES = ["content", "tool", "approval", "error", "system"]

function assertSingleCategory(event, expected) {
  assert.equal(taskSession.matchesEventFilter(event, "all"), true, "all must always match")
  for (const filter of CATEGORIES) {
    assert.equal(
      taskSession.matchesEventFilter(event, filter),
      filter === expected,
      `event ${JSON.stringify(event)} should only match "${expected}" (got "${filter}")`,
    )
  }
}

test("matchesEventFilter: all categories are mutually exclusive and correctly classified", () => {
  assertSingleCategory(ev({ type: "message", role: "assistant" }), "content")
  assertSingleCategory(ev({ type: "message", role: "user" }), "content")
  assertSingleCategory(ev({ type: "result" }), "content")
  assertSingleCategory(ev({ type: "tool", role: "tool" }), "tool")
  assertSingleCategory(ev({ type: "error", role: "system" }), "error")
  assertSingleCategory(ev({ type: "status", role: "system" }), "system")
  assertSingleCategory(ev({ type: "raw", role: "system" }), "system")
  // 审批：结构化 approvalDecision 或 ACP 审批类 kind
  assertSingleCategory(ev({ type: "message", role: "assistant", data: { approvalDecision: "allow" } }), "approval")
  assertSingleCategory(ev({ type: "tool", role: "tool", data: { kind: "acp_permission" } }), "approval")
  assertSingleCategory(ev({ type: "status", role: "system", data: { kind: "permission_denied" } }), "approval")
  // 错误优先：带 cliError 的事件即使类型为 tool 也归入错误
  assertSingleCategory(ev({ type: "tool", role: "tool", cliError: { message: "boom", retryable: false, category: "unknown" } }), "error")
})

test("matchesEventFilter: all filter matches every event type", () => {
  for (const type of ["message", "result", "tool", "error", "status", "raw"]) {
    assert.equal(taskSession.matchesEventFilter(ev({ type }), "all"), true)
  }
})

// ---- splitUnifiedDiffByFile ----------------------------------------------

const MULTI_FILE_DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..2222222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,2 +1,3 @@",
  " line1",
  "-old line",
  "+new line",
  "+added line",
  "diff --git a/src/new.ts b/src/new.ts",
  "new file mode 100644",
  "index 0000000..3333333",
  "--- /dev/null",
  "+++ b/src/new.ts",
  "@@ -0,0 +1,2 @@",
  "+hello",
  "+world",
  "diff --git a/src/del.ts b/src/del.ts",
  "deleted file mode 100644",
  "index 4444444..0000000",
  "--- a/src/del.ts",
  "+++ /dev/null",
  "@@ -1,2 +0,0 @@",
  "-bye",
  "-gone",
].join("\n")

test("splitUnifiedDiffByFile: groups multiple files with status and +/- stats", () => {
  const groups = diffDrawer.splitUnifiedDiffByFile(MULTI_FILE_DIFF)
  assert.equal(groups.length, 3)

  const a = groups.find((g) => g.path === "src/a.ts")
  assert.ok(a, "src/a.ts group should exist")
  assert.equal(a.status, "modified")
  assert.equal(a.added, 2)
  assert.equal(a.deleted, 1)

  const added = groups.find((g) => g.path === "src/new.ts")
  assert.ok(added, "src/new.ts group should exist")
  assert.equal(added.status, "added")
  assert.equal(added.added, 2)
  assert.equal(added.deleted, 0)

  const deleted = groups.find((g) => g.path === "src/del.ts")
  assert.ok(deleted, "src/del.ts group should exist")
  assert.equal(deleted.status, "deleted")
  assert.equal(deleted.added, 0)
  assert.equal(deleted.deleted, 2)
})

test("splitUnifiedDiffByFile: empty / whitespace input yields empty array (never fabricates)", () => {
  assert.deepEqual(diffDrawer.splitUnifiedDiffByFile(""), [])
  assert.deepEqual(diffDrawer.splitUnifiedDiffByFile("   \n\t  \n"), [])
})

// ---- computeContextBudgetBar ---------------------------------------------

test("computeContextBudgetBar: verified shows progress bar, percent and cache hit rate", () => {
  const bar = chat.computeContextBudgetBar({ status: "verified", used: 160000, contextMax: 200000, cacheHitRate: 0.6 })
  assert.equal(bar.visible, true)
  assert.equal(bar.status, "verified")
  assert.equal(bar.used, 160000)
  assert.equal(bar.contextMax, 200000)
  assert.equal(bar.percent, 80)
  assert.equal(bar.tone, "warn")
  assert.equal(bar.cacheHitRate, 0.6)
})

test("computeContextBudgetBar: partial derives used from real usage counts + modelSnapshot.contextMax", () => {
  const bar = chat.computeContextBudgetBar({
    status: "partial",
    usage: { input: 30000, cacheRead: 30000, cacheCreation: 5000, output: 20000, cacheHitRate: 0.5 },
    modelSnapshot: { contextMax: 100000 },
  })
  assert.equal(bar.visible, true)
  assert.equal(bar.status, "partial")
  assert.equal(bar.used, 85000)
  assert.equal(bar.percent, 85)
  assert.equal(bar.tone, "warn")
  assert.equal(bar.cacheHitRate, 0.5)
})

test("computeContextBudgetBar: unreported hides the bar and never estimates", () => {
  const bar = chat.computeContextBudgetBar({ status: "unreported", used: 5000, contextMax: 100000 })
  assert.equal(bar.visible, false)
  assert.equal(bar.percent, null)
  assert.equal(bar.tone, "muted")
  assert.equal(bar.status, "unreported")

  const legacy = chat.computeContextBudgetBar(undefined)
  assert.equal(legacy.visible, false)
  assert.equal(legacy.status, "unreported")
  assert.equal(legacy.percent, null)
})

test("computeContextBudgetBar: no real contextMax hides progress bar (no estimation)", () => {
  const bar = chat.computeContextBudgetBar({
    status: "verified",
    usage: { input: 1000, cacheRead: 0, cacheCreation: 0, output: 500, cacheHitRate: 0 },
  })
  assert.equal(bar.visible, false)
  assert.equal(bar.contextMax, null)
  assert.equal(bar.percent, null)
  assert.equal(bar.tone, "muted")
})

test("computeContextBudgetBar: high-water marks map to warn/danger and percent clamps to 0..100", () => {
  const normal = chat.computeContextBudgetBar({ status: "verified", used: 100000, contextMax: 200000 })
  assert.equal(normal.percent, 50)
  assert.equal(normal.tone, "normal")

  const danger = chat.computeContextBudgetBar({ status: "verified", used: 195000, contextMax: 200000 })
  assert.equal(danger.percent, 98)
  assert.equal(danger.tone, "danger")

  const over = chat.computeContextBudgetBar({ status: "verified", used: 500000, contextMax: 200000 })
  assert.equal(over.percent, 100)
  assert.equal(over.tone, "danger")
})

// ---- 轻量静态契约：DOM 钩子存在（保证 UI 接线不被误删） -------------------

test("UI hooks: filter bar / foldable diff / progress bar DOM contracts exist in source", async () => {
  const [taskSessionSrc, diffSrc, chatSrc] = await Promise.all([
    readFile(path.join(root, "src/ui/components/task-session.ts"), "utf8"),
    readFile(path.join(root, "src/ui/components/diff-drawer.ts"), "utf8"),
    readFile(path.join(root, "src/ui/components/chat.ts"), "utf8"),
  ])
  assert.match(taskSessionSrc, /dataset\.eventFilter/)
  assert.match(taskSessionSrc, /aria-pressed/)
  assert.match(diffSrc, /diff-file-group/)
  assert.match(diffSrc, /scrollIntoView/)
  assert.match(chatSrc, /ctx-budget-bar/)
  assert.match(chatSrc, /setAttribute\("role",\s*"progressbar"\)/)
})
