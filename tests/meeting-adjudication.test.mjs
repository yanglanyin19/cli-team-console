import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const BROKEN_FIXTURE_PATH = path.join(root, "tests/fixtures/chair-final-meeting_f20199f713d448c7b0fe.txt")

async function loadModule(temp, name, entry) {
  const { build } = await import("esbuild")
  const outfile = path.join(temp, `${name}.mjs`)
  await build({
    entryPoints: [path.join(root, entry)],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
  })
  return import(pathToFileURL(outfile).href)
}

test("B-T1：本场主席终裁原文解析", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-adj-bt1-"))
  t.after(() => rm(temp, { recursive: true, force: true }))

  const { parseAdjudicationText } = await loadModule(
    temp,
    "meeting-adjudication",
    "src/shared/meeting-adjudication.ts",
  )
  const rawText = await readFile(BROKEN_FIXTURE_PATH, "utf8")
  const result = parseAdjudicationText(rawText)

  // 1. 必须至少解析出采纳要点
  assert.ok(Array.isArray(result.adoptedPoints), "adoptedPoints 必须为数组")
  assert.ok(result.adoptedPoints.length > 0, "adoptedPoints.length 必须大于 0")
  assert.ok(Array.isArray(result.rejectedDissents), "rejectedDissents 必须为数组")
  assert.ok(Array.isArray(result.openRisks), "openRisks 必须为数组")

  // 2. 任何条目去 trim 后都不得为空白字符串
  for (const [index, point] of result.adoptedPoints.entries()) {
    assert.equal(typeof point, "string", `adoptedPoints[${index}] 必须为字符串`)
    assert.ok(point.trim().length > 0, `adoptedPoints[${index}] 不得为空白`)
  }
  for (const [index, dissent] of result.rejectedDissents.entries()) {
    assert.equal(typeof dissent?.point, "string", `rejectedDissents[${index}].point 必须为字符串`)
    assert.equal(typeof dissent?.reason, "string", `rejectedDissents[${index}].reason 必须为字符串`)
    assert.ok(dissent.point.trim().length > 0, `rejectedDissents[${index}].point 不得为空白`)
    assert.ok(dissent.reason.trim().length > 0, `rejectedDissents[${index}].reason 不得为空白`)

    // 3. 不得出现空 point 或回退为“未说明理由”
    assert.notEqual(dissent.point, "", `rejectedDissents[${index}].point 不得为空字符串`)
    assert.notEqual(
      dissent.reason.trim(),
      "未说明理由",
      `rejectedDissents[${index}].reason 不得为“未说明理由”`,
    )
  }
  for (const [index, risk] of result.openRisks.entries()) {
    assert.equal(typeof risk, "string", `openRisks[${index}] 必须为字符串`)
    assert.ok(risk.trim().length > 0, `openRisks[${index}] 不得为空白`)

    // 4. 残余风险每一条长度不得小于 10（防止拆成碎片）
    assert.ok(
      risk.trim().length >= 10,
      `openRisks[${index}] 长度不得小于 10（疑似碎片），实际值: ${JSON.stringify(risk)}`,
    )
  }

  // 5. 二选一硬断言：要么精确命中 8/6/5，要么明确标记 needs_human_confirmation
  const condA =
    result.adoptedPoints.length === 8 &&
    result.rejectedDissents.length === 6 &&
    result.openRisks.length === 5
  const condB = result.parseStatus === "needs_human_confirmation"
  assert.ok(
    condA || condB,
    `解析结果必须精确命中 8/6/5 或标记 parseStatus === "needs_human_confirmation"；实际 adoptedPoints=${result.adoptedPoints.length}, rejectedDissents=${result.rejectedDissents.length}, openRisks=${result.openRisks.length}, parseStatus=${JSON.stringify(result.parseStatus)}`,
  )

  // 6. sourceText 必须与输入全文逐字相等
  assert.equal(result.sourceText, rawText)
})

test("B-T3：解析失败不产生空理由 / 伪造异议", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-adj-bt3-"))
  t.after(() => rm(temp, { recursive: true, force: true }))

  const { parseAdjudicationText } = await loadModule(
    temp,
    "meeting-adjudication",
    "src/shared/meeting-adjudication.ts",
  )
  const rawText = await readFile(BROKEN_FIXTURE_PATH, "utf8")
  const result = parseAdjudicationText(rawText)

  assert.ok(Array.isArray(result.rejectedDissents), "rejectedDissents 必须为数组")
  for (const [index, dissent] of result.rejectedDissents.entries()) {
    assert.equal(typeof dissent?.point, "string", `rejectedDissents[${index}].point 必须为字符串`)
    assert.ok(
      dissent.point.trim().length >= 2,
      `rejectedDissents[${index}].point 必须非空且长度 >= 2（不得为碎片），实际值: ${JSON.stringify(dissent)}`,
    )

    assert.equal(typeof dissent?.reason, "string", `rejectedDissents[${index}].reason 必须为字符串`)
    assert.ok(
      dissent.reason.trim().length > 0,
      `rejectedDissents[${index}].reason 不得为空，实际值: ${JSON.stringify(dissent)}`,
    )
    assert.notEqual(
      dissent.reason.trim(),
      "未说明理由",
      `rejectedDissents[${index}].reason 不得为“未说明理由”，实际值: ${JSON.stringify(dissent)}`,
    )
  }

  if (result.parseStatus !== "ok") {
    assert.ok(
      Array.isArray(result.parseWarnings) && result.parseWarnings.length > 0,
      `当 parseStatus=${JSON.stringify(result.parseStatus)}（非 ok）时，parseWarnings 必须非空`,
    )
    for (const [index, warning] of result.parseWarnings.entries()) {
      assert.equal(typeof warning, "string", `parseWarnings[${index}] 必须为字符串`)
      assert.ok(warning.trim().length > 0, `parseWarnings[${index}] 必须为可读非空字符串`)
    }
  }
})

test("B-T6：规范文本不回归（护栏）", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-adj-bt6-"))
  t.after(() => rm(temp, { recursive: true, force: true }))

  const { parseAdjudicationText } = await loadModule(
    temp,
    "meeting-adjudication",
    "src/shared/meeting-adjudication.ts",
  )
  const canonicalText = [
    "【采纳】",
    "- 采纳要点一",
    "【未采纳异议】",
    "- 异议甲：理由乙",
    "【残余风险】",
    "- 风险丙",
  ].join("\n")

  const result = parseAdjudicationText(canonicalText)

  assert.deepEqual(result.adoptedPoints, ["采纳要点一"])
  // providerId 允许缺省；仅忽略显式 undefined，保留其他字段用于严格比对
  const normalizedDissents = result.rejectedDissents.map((item) =>
    Object.fromEntries(
      Object.entries(item).filter(([key, value]) => !(key === "providerId" && value === undefined)),
    ),
  )
  assert.deepEqual(normalizedDissents, [{ point: "异议甲", reason: "理由乙" }])
  assert.deepEqual(result.openRisks, ["风险丙"])
  assert.equal(result.parseStatus, "ok")
  assert.equal(result.sourceText, canonicalText)
})
