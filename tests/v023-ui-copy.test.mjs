import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const BANNED_LAYER1 = [
  "revision",
  "ui/initialize",
  "blocked_by_upstream",
  "sandbox_unavailable",
  "mergeWorktreeReview",
  "checkpoint/resume",
  "shadowActive",
  "估算 tokens",
]

test("receipt-copy pure dictionary returns plain Chinese copy with zero banned terms", async () => {
  const src = await readFile(path.join(root, "src/shared/receipt-copy.ts"), "utf8")
  // Compile on the fly via esbuild to avoid requiring dist/ exports for shared pure module.
  const { build } = await import("esbuild")
  const out = await build({
    stdin: { contents: src, resolveDir: root, loader: "ts" },
    bundle: false,
    format: "esm",
    target: "node22",
    write: false,
  })
  const mod = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`)

  const cases = [
    { resumeMode: "native", mode: "read" },
    { resumeMode: "context", mode: "edit", hasWorktree: true, degradedCount: 1, redactionCount: 3, truncated: true },
    { resumeMode: "none", mode: "edit", hasWorktree: false, capabilityVerified: "unverified", protocolDrift: { status: "drift", fixtureAnchor: "1.0.0", detectedVersion: "2.0.0" } },
    { acpWarmActive: true, mode: "read", status: "cancelled" },
    { resumeMode: "none", mode: "read", hostOwnedInStandalone: true },
  ]
  for (const input of cases) {
    const copy = mod.buildReceiptCopy(input)
    assert.ok(copy.headline && copy.touchesOriginalDir && copy.nextAction)
    const combined = [copy.headline, copy.touchesOriginalDir, copy.nextAction, ...copy.badges].join(" ")
    for (const term of BANNED_LAYER1) {
      assert.equal(combined.includes(term), false, `banned term "${term}" leaked into receipt copy: ${combined}`)
    }
  }

  const hostCopy = mod.buildReceiptCopy({ hostOwnedInStandalone: true })
  assert.match(hostCopy.nextAction, /此任务归原宿主管理，请回原窗口操作/)

  const driftCopy = mod.buildReceiptCopy({ capabilityVerified: "unverified", protocolDrift: { status: "drift" } })
  assert.ok(driftCopy.badges.includes("实验性/未核验 CLI"))
  assert.ok(driftCopy.badges.includes("版本有偏移"))

  const detail = mod.buildReceiptDetailLines({
    resumeMode: "context",
    degradedParams: [{ field: "reasoningEffort", from: "high", to: "", reason: "unsupported" }],
    redactionCount: 2,
    truncated: true,
    capabilityVerified: "unverified",
    protocolDrift: { status: "drift", fixtureAnchor: "1.0.0", detectedVersion: "1.1.0" },
  }).join("\n")
  assert.match(detail, /resumeMode: context/)
  assert.match(detail, /redactionCount: 2/)
  assert.match(detail, /truncated: true/)
  assert.match(detail, /protocolDrift: status=drift/)
})

test("UI F11/F12 static invariants: no 500ms interval, no duplicate estimate, fixed WSL hint, plain diff copy", async () => {
  const [settings, taskSession, chat, diffDrawer, model, features] = await Promise.all([
    readFile(path.join(root, "src/ui/components/settings.ts"), "utf8"),
    readFile(path.join(root, "src/ui/components/task-session.ts"), "utf8"),
    readFile(path.join(root, "src/ui/components/chat.ts"), "utf8"),
    readFile(path.join(root, "src/ui/components/diff-drawer.ts"), "utf8"),
    readFile(path.join(root, "src/ui/model.ts"), "utf8"),
    readFile(path.join(root, "src/shared/features.ts"), "utf8"),
  ])

  assert.equal(/setInterval\(/.test(settings), false, "settings.ts must not keep redundant 500ms setInterval")
  assert.equal(taskSession.includes("估算 "), false, "task-session.ts must not duplicate token estimate")
  assert.equal(taskSession.includes("checkpoint/resume"), false, "task-session.ts must use plain Chinese instead of checkpoint/resume")
  assert.equal(chat.includes("展开「更多选项」填写 Linux 目录"), false, "chat.ts WSL hint must point to top cwd bar")
  assert.equal(diffDrawer.includes("mergeWorktreeReview 默认关闭"), false, "diff-drawer.ts must not show raw switch name")
  assert.match(diffDrawer, /openFeatureSettings\?\.\("mergeWorktreeReview"\)/)

  // Verify UI_USER_SWITCHES stays <= 5 and synced with USER_FACING_SWITCH_NAMES.
  const uiBlock = model.match(/export const UI_USER_SWITCHES[\s\S]*?=\s*\[([\s\S]*?)\]/)?.[1] ?? ""
  const uiNames = [...uiBlock.matchAll(/name:\s*"([^"]+)"/g)].map((m) => m[1])
  const srvBlock = features.match(/export const USER_FACING_SWITCH_NAMES\s*=\s*\[([\s\S]*?)\]/)?.[1] ?? ""
  const srvNames = [...srvBlock.matchAll(/"([^"]+)"/g)].map((m) => m[1])
  assert.ok(uiNames.length > 0 && uiNames.length <= 5, `expected 1..5 user switches, got ${uiNames.length}`)
  assert.deepEqual(uiNames, srvNames)
})
