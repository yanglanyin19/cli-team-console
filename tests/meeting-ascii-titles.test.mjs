// B-7 — chair-final output hygiene must rejoin ASCII section titles split over
// more than two hard-wrapped lines, keep uncompletable fragments out of any
// list item, and still drop real JSON/array dumps.
//
// The two modules are bundled into a mkdtemp directory (never dist/) and
// imported directly, so the hygiene step and the parser are exercised together
// exactly as the server composes them.
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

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

async function loadPipeline(t) {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-ascii-"))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const meetings = await loadModule(temp, "meetings", "src/server/meetings.ts")
  const adjudication = await loadModule(temp, "meeting-adjudication", "src/shared/meeting-adjudication.ts")
  return { sanitizeMeetingBody: meetings.sanitizeMeetingBody, parseAdjudicationText: adjudication.parseAdjudicationText }
}

/** Drop a defaulted providerId so a strict deepEqual can compare the fields we care about. */
function normalizeDissent(item) {
  return Object.fromEntries(
    Object.entries(item).filter(([key, value]) => !(key === "providerId" && value === undefined)),
  )
}

test("B7: a three-segment ASCII title is rejoined and parses into its own section", async (t) => {
  const { sanitizeMeetingBody, parseAdjudicationText } = await loadPipeline(t)

  const input = [
    "[采纳]",
    "- 采纳A",
    "[未采",
    "纳异",
    "议]",
    "- 异议甲：理由甲",
    "[残余风险]",
    "- 风险甲",
  ].join("\n")

  const cleaned = sanitizeMeetingBody(input).text
  assert.ok(
    cleaned.includes("[未采纳异议]"),
    `三段硬换行标题应重组为 [未采纳异议]，实际清洗结果: ${JSON.stringify(cleaned)}`,
  )

  const result = parseAdjudicationText(cleaned)
  assert.deepEqual(result.adoptedPoints, ["采纳A"], JSON.stringify(result))
  assert.ok(
    !result.adoptedPoints.some((point) => point.includes("纳异") || point.includes("议]")),
    `采纳要点不得混入标题片段，实际: ${JSON.stringify(result.adoptedPoints)}`,
  )
  assert.deepEqual(
    result.rejectedDissents.map(normalizeDissent),
    [{ point: "异议甲", reason: "理由甲" }],
    JSON.stringify(result.rejectedDissents),
  )
  assert.deepEqual(result.openRisks, ["风险甲"], JSON.stringify(result.openRisks))
  assert.equal(result.parseStatus, "ok", JSON.stringify(result.parseWarnings))
})

test("B7b: a four-segment title is rejoined", async (t) => {
  const { sanitizeMeetingBody, parseAdjudicationText } = await loadPipeline(t)

  const input = [
    "[采纳]",
    "- 采纳B",
    "[未",
    "采",
    "纳异",
    "议]",
    "- 异议丙：理由丙",
    "[残余风险]",
    "- 风险乙",
  ].join("\n")

  const cleaned = sanitizeMeetingBody(input).text
  assert.ok(
    cleaned.includes("[未采纳异议]"),
    `四段硬换行标题应重组为 [未采纳异议]，实际清洗结果: ${JSON.stringify(cleaned)}`,
  )

  const result = parseAdjudicationText(cleaned)
  assert.deepEqual(result.adoptedPoints, ["采纳B"], JSON.stringify(result))
  assert.deepEqual(
    result.rejectedDissents.map(normalizeDissent),
    [{ point: "异议丙", reason: "理由丙" }],
    JSON.stringify(result.rejectedDissents),
  )
  assert.deepEqual(result.openRisks, ["风险乙"], JSON.stringify(result.openRisks))
  assert.equal(result.parseStatus, "ok", JSON.stringify(result.parseWarnings))
})

test("B7c: an uncompletable ASCII fragment never corrupts an adopted item and preserves raw lines", async (t) => {
  const { sanitizeMeetingBody, parseAdjudicationText } = await loadPipeline(t)

  // No closing segment: [未采 / 纳异 can never form a valid title.
  const input = ["[采纳]", "- 采纳A", "[未采", "纳异", "- 异议乙：理由乙"].join("\n")

  const cleaned = sanitizeMeetingBody(input).text
  assert.ok(cleaned.includes("[未采"), `原文片段 [未采 必须保留，实际: ${JSON.stringify(cleaned)}`)
  assert.ok(!cleaned.includes("[未采纳异]"), `不得把未闭合片段伪造成 [未采纳异]，实际: ${JSON.stringify(cleaned)}`)

  const result = parseAdjudicationText(cleaned)

  assert.deepEqual(result.adoptedPoints, ["采纳A"], JSON.stringify(result.adoptedPoints))
  assert.ok(
    !result.adoptedPoints.some((point) => point.includes("纳异") || point.includes("异议乙") || point.includes("[未采")),
    `无法归属的片段不得并入采纳要点，实际: ${JSON.stringify(result.adoptedPoints)}（清洗结果 ${JSON.stringify(cleaned)}）`,
  )
  assert.notEqual(result.parseStatus, "ok", `无法归属的片段必须要求人工确认，实际 ${result.parseStatus}`)
  assert.ok(
    result.parseWarnings.some((warning) => typeof warning === "string" && warning.trim().length > 0),
    `无法归属的片段必须产生可读告警，实际: ${JSON.stringify(result.parseWarnings)}`,
  )
})

test("B7e: single-line unclosed ASCII fragment does not pollute adoptedPoints", async (t) => {
  const { sanitizeMeetingBody, parseAdjudicationText } = await loadPipeline(t)

  const input = ["[采纳]", "- 采纳A", "[未采", "- 异议乙：理由乙", "[残余风险]", "- 风险甲"].join("\n")
  const cleaned = sanitizeMeetingBody(input).text
  assert.ok(cleaned.includes("[未采"), `原文 [未采 必须保留: ${JSON.stringify(cleaned)}`)

  const result = parseAdjudicationText(cleaned)
  assert.deepEqual(result.adoptedPoints, ["采纳A"], JSON.stringify(result))
  assert.deepEqual(result.rejectedDissents, [], JSON.stringify(result.rejectedDissents))
  assert.deepEqual(result.openRisks, ["风险甲"], JSON.stringify(result.openRisks))
  assert.equal(result.parseStatus, "needs_human_confirmation")
  assert.ok(result.parseWarnings.length > 0)
})

test("B7f: unclosed ASCII fragment separated by a blank line does not pollute adoptedPoints", async (t) => {
  const { sanitizeMeetingBody, parseAdjudicationText } = await loadPipeline(t)

  const input = ["[采纳]", "- 采纳A", "[未采", "", "纳异", "- 异议乙：理由乙"].join("\n")
  const cleaned = sanitizeMeetingBody(input).text
  const result = parseAdjudicationText(cleaned)

  assert.deepEqual(result.adoptedPoints, ["采纳A"], JSON.stringify(result))
  assert.equal(result.parseStatus, "needs_human_confirmation")
  assert.ok(result.parseWarnings.length > 0)
})

test("B7g: closed but invalid overlong ASCII title does not pollute adoptedPoints", async (t) => {
  const { sanitizeMeetingBody, parseAdjudicationText } = await loadPipeline(t)

  const overlongSingle = `[${"超长无效标题".repeat(10)}]`
  const inputSingle = ["[采纳]", "- 采纳A", overlongSingle, "- 异议乙：理由乙", "[残余风险]", "- 风险甲"].join("\n")
  const cleanedSingle = sanitizeMeetingBody(inputSingle).text
  assert.ok(cleanedSingle.includes(overlongSingle), `超长非JSON标题原文应保留: ${JSON.stringify(cleanedSingle)}`)
  const resultSingle = parseAdjudicationText(cleanedSingle)
  assert.deepEqual(resultSingle.adoptedPoints, ["采纳A"], JSON.stringify(resultSingle))
  assert.deepEqual(resultSingle.openRisks, ["风险甲"], JSON.stringify(resultSingle))
  assert.equal(resultSingle.parseStatus, "needs_human_confirmation")

  const inputSplit = [
    "[采纳]",
    "- 采纳A",
    `[${"超长一".repeat(8)}`,
    `${"超长二".repeat(8)}]`,
    "- 异议乙：理由乙",
  ].join("\n")
  const cleanedSplit = sanitizeMeetingBody(inputSplit).text
  const resultSplit = parseAdjudicationText(cleanedSplit)
  assert.deepEqual(resultSplit.adoptedPoints, ["采纳A"], JSON.stringify(resultSplit))
  assert.equal(resultSplit.parseStatus, "needs_human_confirmation")
})

test("B7d: real JSON array dumps are still removed", async (t) => {
  const { sanitizeMeetingBody, parseAdjudicationText } = await loadPipeline(t)

  const input = [
    "【采纳】",
    "- 采纳点甲",
    '[{ "a": 1 }]',
    "[1, 2]",
    "【未采纳异议】",
    "- 异议甲：理由甲",
    "【残余风险】",
    "- 风险甲",
  ].join("\n")

  const body = sanitizeMeetingBody(input)
  assert.ok(!body.text.includes('[{ "a": 1 }]'), `JSON 数组转储必须被删除，实际: ${JSON.stringify(body.text)}`)
  assert.ok(!body.text.includes("[1, 2]"), `数字数组转储必须被删除，实际: ${JSON.stringify(body.text)}`)
  assert.ok(body.removedLines >= 2, `至少应过滤 2 行转储，实际 removedLines=${body.removedLines}`)

  const result = parseAdjudicationText(body.text)
  assert.deepEqual(result.adoptedPoints, ["采纳点甲"], JSON.stringify(result))
  assert.deepEqual(result.openRisks, ["风险甲"], JSON.stringify(result))
  assert.equal(result.parseStatus, "ok", JSON.stringify(result.parseWarnings))
})
