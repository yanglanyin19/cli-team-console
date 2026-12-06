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

test("B-T3：不可解析输入不产生空理由与伪造异议", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-adj-bt3-"))
  t.after(() => rm(temp, { recursive: true, force: true }))

  const { parseAdjudicationText } = await loadModule(
    temp,
    "meeting-adjudication",
    "src/shared/meeting-adjudication.ts",
  )
  const unparseableInput = [
    "这是一段没有任何节标题的普通中文说明，记录会议讨论后的自由文本意见。",
    "- 异议甲",
    "请人工核对并决定最终方案。",
  ].join("\n")
  const result = parseAdjudicationText(unparseableInput)

  assert.ok(Array.isArray(result.rejectedDissents), "rejectedDissents 必须为数组")
  assert.deepEqual(result.rejectedDissents, [], "不可解析输入不得产生任何伪造异议")
  assert.ok(
    result.rejectedDissents.every((dissent) => typeof dissent?.point === "string" && dissent.point.trim().length > 0),
    "不得存在空 point",
  )
  assert.equal(
    JSON.stringify(result).includes("未说明理由"),
    false,
    "不可解析结果中不得出现“未说明理由”",
  )
  assert.equal(result.parseStatus, "needs_human_confirmation")
  assert.ok(
    Array.isArray(result.parseWarnings) && result.parseWarnings.length > 0,
    "parseStatus 为 needs_human_confirmation 时 parseWarnings 必须非空",
  )
  for (const [index, warning] of result.parseWarnings.entries()) {
    assert.equal(typeof warning, "string", `parseWarnings[${index}] 必须为字符串`)
    assert.ok(warning.trim().length > 0, `parseWarnings[${index}] 必须为可读非空字符串`)
  }
  assert.equal(result.sourceText, unparseableInput)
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

test("B8: an unknown section title ends the previous section and is not merged", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-adj-b8-"))
  t.after(() => rm(temp, { recursive: true, force: true }))

  const { parseAdjudicationText } = await loadModule(
    temp,
    "meeting-adjudication",
    "src/shared/meeting-adjudication.ts",
  )

  const input = [
    "【采纳】",
    "- 采用A",
    "【额外说明】",
    "仅灰度启用",
    "- 不应并入",
    "【未采纳异议】",
    "- 异议甲：理由甲",
    "【残余风险】",
    "- 风险甲内容",
  ].join("\n")

  const result = parseAdjudicationText(input)

  assert.deepEqual(result.adoptedPoints, ["采用A"])
  assert.ok(
    result.adoptedPoints.every(
      (item) => !item.includes("额外说明") && !item.includes("不应并入") && !item.includes("仅灰度启用"),
    ),
    `adoptedPoints 不得并入未知节内容，实际值: ${JSON.stringify(result.adoptedPoints)}`,
  )
  const normalizedDissents = result.rejectedDissents.map((item) =>
    Object.fromEntries(
      Object.entries(item).filter(([key, value]) => !(key === "providerId" && value === undefined)),
    ),
  )
  assert.deepEqual(normalizedDissents, [{ point: "异议甲", reason: "理由甲" }])
  assert.deepEqual(result.openRisks, ["风险甲内容"])
  assert.ok(
    result.parseWarnings.some((warning) => warning.includes("额外说明")),
    `parseWarnings 必须包含关于「额外说明」的可读告警，实际值: ${JSON.stringify(result.parseWarnings)}`,
  )
  assert.equal(result.parseStatus, "needs_human_confirmation")
  assert.equal(result.sourceText, input)

  // 带前导空白、Markdown 标题前缀、粗体包裹与冒号的方括号未知节同样必须终止上一节
  const styledInput = [
    "【采纳】",
    "- 采用A",
    "  ## **[附加备注]**：",
    "不可混入上一节",
    "- 不可并入采纳",
    "【未采纳异议】",
    "- 异议甲：理由甲",
    "【残余风险】",
    "- 风险甲内容",
  ].join("\n")

  const styledResult = parseAdjudicationText(styledInput)
  assert.deepEqual(styledResult.adoptedPoints, ["采用A"])
  assert.ok(
    styledResult.parseWarnings.some((warning) => warning.includes("附加备注")),
    `parseWarnings 必须包含关于「附加备注」的可读告警，实际值: ${JSON.stringify(styledResult.parseWarnings)}`,
  )
  assert.equal(styledResult.parseStatus, "needs_human_confirmation")
  assert.equal(styledResult.sourceText, styledInput)
})

test("B8b: text outside any section produces a readable warning", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-adj-b8b-"))
  t.after(() => rm(temp, { recursive: true, force: true }))

  const { parseAdjudicationText } = await loadModule(
    temp,
    "meeting-adjudication",
    "src/shared/meeting-adjudication.ts",
  )

  const input = [
    "以下是主席开场白，位于任何正式节标题之外。",
    "【采纳】",
    "- 采用A",
    "【未采纳异议】",
    "- 异议甲：理由甲",
    "【残余风险】",
    "- 风险甲内容",
  ].join("\n")

  const result = parseAdjudicationText(input)

  assert.deepEqual(result.adoptedPoints, ["采用A"])
  assert.ok(
    result.parseWarnings.length > 0 &&
      result.parseWarnings.every((warning) => typeof warning === "string" && warning.trim().length > 0),
    `节外文本必须产生可读告警，实际值: ${JSON.stringify(result.parseWarnings)}`,
  )
  assert.notEqual(result.parseStatus, "ok")
  assert.equal(result.parseStatus, "needs_human_confirmation")
  assert.equal(result.sourceText, input)
})

test("B8c: a duplicate section still warns and does not corrupt the first section", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-adj-b8c-"))
  t.after(() => rm(temp, { recursive: true, force: true }))

  const { parseAdjudicationText } = await loadModule(
    temp,
    "meeting-adjudication",
    "src/shared/meeting-adjudication.ts",
  )

  const input = [
    "【采纳】",
    "- 采纳要点一",
    "【采纳】",
    "- 重复节中的条目二",
    "【未采纳异议】",
    "- 异议甲：理由甲",
    "【残余风险】",
    "- 风险甲内容",
  ].join("\n")

  const result = parseAdjudicationText(input)

  assert.deepEqual(result.adoptedPoints, ["采纳要点一"])
  assert.ok(
    result.adoptedPoints.every((item) => !item.includes("重复节中的条目二")),
    `重复节内容不得污染首个同节结果，实际值: ${JSON.stringify(result.adoptedPoints)}`,
  )
  assert.ok(
    result.parseWarnings.some((warning) => warning.includes("【采纳】") && warning.includes("重复")),
    `重复节必须保留可读告警，实际值: ${JSON.stringify(result.parseWarnings)}`,
  )
  assert.equal(result.parseStatus, "needs_human_confirmation")
  assert.equal(result.sourceText, input)
})

test("N1: Chinese numbering markers are recognised", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-adj-n1-"))
  t.after(() => rm(temp, { recursive: true, force: true }))

  const { parseAdjudicationText } = await loadModule(
    temp,
    "meeting-adjudication",
    "src/shared/meeting-adjudication.ts",
  )

  const input = [
    "【采纳】",
    "1、采纳方案甲",
    "   - 缩进子项说明",
    "2）采纳方案乙",
    "【未采纳异议】",
    "1、异议甲：理由甲",
    "2）异议乙：理由乙",
    "【残余风险】",
    "3)风险丙完整描述",
  ].join("\n")

  const result = parseAdjudicationText(input)

  assert.deepEqual(result.adoptedPoints, ["采纳方案甲\n- 缩进子项说明", "采纳方案乙"])
  const normalizedDissents = result.rejectedDissents.map((item) =>
    Object.fromEntries(
      Object.entries(item).filter(([key, value]) => !(key === "providerId" && value === undefined)),
    ),
  )
  assert.deepEqual(normalizedDissents, [
    { point: "异议甲", reason: "理由甲" },
    { point: "异议乙", reason: "理由乙" },
  ])
  assert.deepEqual(result.openRisks, ["风险丙完整描述"])
  assert.deepEqual(result.parseWarnings, [])
  assert.equal(result.parseStatus, "ok")
  assert.equal(result.sourceText, input)
})

test("B7-direct: unclosed and overlong section title fragments stay isolated in parseAdjudicationText", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-adj-b7-"))
  t.after(() => rm(temp, { recursive: true, force: true }))

  const { parseAdjudicationText } = await loadModule(
    temp,
    "meeting-adjudication",
    "src/shared/meeting-adjudication.ts",
  )

  const input = [
    "[采纳]",
    "- 采纳要点一",
    "[未采",
    "- 异议乙：理由乙",
    "[残余风险]",
    "- 风险甲内容",
  ].join("\n")

  const result = parseAdjudicationText(input)
  assert.deepEqual(result.adoptedPoints, ["采纳要点一"])
  assert.deepEqual(result.openRisks, ["风险甲内容"])
  assert.equal(result.parseStatus, "needs_human_confirmation")
  assert.ok(result.parseWarnings.some((warning) => warning.includes("未闭合")))
  assert.equal(result.sourceText, input)
})
