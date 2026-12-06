import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

/** 使用 esbuild 打包 src/ui/model.ts 到临时目录并加载，带静态资源 dataurl loader。 */
async function loadUiModel(temp) {
  const { build } = await import("esbuild")
  const outfile = path.join(temp, "ui-model.mjs")
  await build({
    entryPoints: [path.join(root, "src/ui/model.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    loader: { ".svg": "dataurl", ".png": "dataurl", ".webp": "dataurl" },
  })
  return import(pathToFileURL(outfile).href)
}

/** 构造最小可用的原始快照，仅包含必要字段。 */
function makeMinimalRawSnapshot(rejectedDissents) {
  return {
    revision: 1,
    config: {
      providers: {
        antigravity: {
          id: "antigravity",
          name: "Antigravity",
          executable: "agy",
          enabled: true,
          model: "",
          color: "#4285f4",
          installUrl: "https://example.com/antigravity/install",
          homepageUrl: "https://example.com/antigravity",
          updateUrl: "https://example.com/antigravity/update",
          commands: {
            version: ["--version"],
            auth: [],
            install: [],
            update: [],
            checkUpdate: [],
            quota: [],
          },
        },
      },
    },
    tasks: [],
    runs: [],
    health: {},
    installJobs: [],
    meetings: [
      {
        id: "meeting_ui_model_1",
        topic: "UI 读模型未采纳异议过滤验证",
        participants: [{ providerId: "antigravity", providerName: "Antigravity" }],
        summarizerProviderId: "antigravity",
        rounds: 1,
        status: "finished",
        createdAt: "2026-12-06T00:00:00.000Z",
        utterances: [],
        finalDecision: {
          adoptedPoints: ["保留有效采纳要点"],
          rejectedDissents,
          openRisks: ["保留残余风险"],
          requiresHumanApproval: true,
        },
        revision: 1,
      },
    ],
  }
}

test("N-3 UI 读模型：normalizeFinalDecision 丢弃空 point/reason 且不补默认理由", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-ui-model-"))
  t.after(() => rm(temp, { recursive: true, force: true }))

  const { normalizeSnapshot } = await loadUiModel(temp)
  const raw = makeMinimalRawSnapshot([
    { point: "", reason: "理由" },
    { point: "异议甲", reason: "" },
    { point: "异议乙", reason: "理由乙" },
  ])

  const normalized = normalizeSnapshot(raw)
  assert.equal(normalized.meetings.length, 1)
  assert.deepEqual(normalized.meetings[0].finalDecision?.rejectedDissents, [
    { point: "异议乙", reason: "理由乙" },
  ])
  assert.equal(
    JSON.stringify(normalized).includes("未说明理由"),
    false,
    "归一化结果中不得出现“未说明理由”",
  )
  assert.deepEqual(normalized.meetings[0].finalDecision?.adoptedPoints, ["保留有效采纳要点"])
  assert.deepEqual(normalized.meetings[0].finalDecision?.openRisks, ["保留残余风险"])
})

test("N-3 UI 读模型：丢弃纯空白条目并保留 providerId 透传", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-ui-model-provider-"))
  t.after(() => rm(temp, { recursive: true, force: true }))

  const { normalizeSnapshot } = await loadUiModel(temp)
  const raw = makeMinimalRawSnapshot([
    { providerId: "antigravity", point: "   ", reason: "仅有理由" },
    { providerId: "antigravity", point: "仅有观点", reason: " \t\n " },
    { providerId: "antigravity", point: "异议丙", reason: "理由丙" },
  ])

  const normalized = normalizeSnapshot(raw)
  assert.deepEqual(normalized.meetings[0].finalDecision?.rejectedDissents, [
    { providerId: "antigravity", point: "异议丙", reason: "理由丙" },
  ])
  assert.equal(JSON.stringify(normalized).includes("未说明理由"), false)
})
