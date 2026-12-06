// Deterministic fixture CLI for meeting integration tests.
// The prompt is the last argv entry (promptMode: "arg").
// Behaviour is driven by argv flags and markers inside the prompt:
//   --always-fail  -> emit an error and exit non-zero
//   --delta-dup    -> stream deltas, then the full message, then result (dedupe test)
//   --long         -> emit a ~20K char message (prompt budget test)
//   --report-len   -> first message is PROMPT_CHARS:<prompt length>
//   --hang         -> emit one line then hang (timeout test)
//   [[FAIL]]       -> same as --always-fail
//   [[SLOW]]       -> stream slowly so a stop can be observed
//   meeting-minutes -> behave as the summarizer
//   <meeting-chair  -> behave as the chair (opening / final adjudication)
const args = process.argv.slice(2)
const prompt = args[args.length - 1] ?? ""
const has = (flag) => args.includes(flag)

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const isSummaryEarly = prompt.includes("meeting-minutes")
const isChairEarly = prompt.includes("<meeting-chair")
const record = process.env.CLI_TEAM_PROMPT_RECORD
if (record) {
  const kind = isSummaryEarly ? "summary" : isChairEarly ? "chair" : "speak"
  fs.appendFileSync(
    record,
    `${kind}\t${JSON.stringify(prompt)}\t${JSON.stringify(args.slice(0, -1))}\t${process.env.CLI_TEAM_SPEAKER ?? ""}\n`,
  )
}

function out(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

function message(text) {
  out({ type: "assistant", message: { content: [{ type: "text", text }] } })
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const sessionId = `meeting-${Math.random().toString(36).slice(2, 8)}`
out({ type: "system", subtype: "init", session_id: sessionId })

if (prompt.includes("[[FAIL]]") || has("--always-fail")) {
  out({ type: "error", message: "fixture failure requested" })
  process.exit(1)
}

const isSummary = prompt.includes("meeting-minutes")
const isChair = prompt.includes("<meeting-chair")
const isSlow = prompt.includes("[[SLOW]]")

if (has("--chair-broken")) {
  const fixturePath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "chair-final-meeting_f20199f713d448c7b0fe.txt",
  )
  const text = fs.readFileSync(fixturePath, "utf8")
  // 按行分组流式输出，确保逐字无损且与 chair 分支输出协议一致
  const lines = text.split(/(?<=\n)/)
  const chunks = []
  for (let i = 0; i < lines.length; i += 40) {
    chunks.push(lines.slice(i, i + 40).join(""))
  }
  for (const chunk of chunks) {
    message(chunk)
    await sleep(isSlow ? 250 : 15)
  }
  out({ type: "result", subtype: "success", result: text, session_id: sessionId })
  process.exit(0)
}

if (has("--chair-ascii")) {
  // ASCII section titles, one of them broken by a hard newline.
  const chunks = [
    "[采纳]\n",
    "- 主席采纳点甲\n",
    "[未采纳\n",
    "异议]\n",
    "- 异议子项：理由子项\n",
    "[残余风险]\n",
    "- 主席风险点丙\n",
  ]
  for (const chunk of chunks) {
    message(chunk)
    await sleep(isSlow ? 250 : 15)
  }
  out({ type: "result", subtype: "success", result: chunks.join(""), session_id: sessionId })
  process.exit(0)
}

if (has("--chair-json")) {
  // Real JSON array dump lines must still be removed even though section
  // titles survive.
  const chunks = [
    "【采纳】\n",
    "- 主席采纳点甲\n",
    "【未采纳异议】\n",
    "- 异议甲：理由甲\n",
    "【残余风险】\n",
    "- 风险丙\n",
    '[{ "a": 1 }]\n',
    "[1, 2]\n",
  ]
  for (const chunk of chunks) {
    message(chunk)
    await sleep(isSlow ? 250 : 15)
  }
  out({ type: "result", subtype: "success", result: chunks.join(""), session_id: sessionId })
  process.exit(0)
}

if (has("--chair-long")) {
  // More than 64KB of chair final body. Two distinct chunks are required: the
  // adapter caps a single parsed message at 64KB bytes, so one giant message
  // would never reach the 64K-character raw capture bound.
  const prefix =
    "【采纳】\n- 主席采纳点甲\n【未采纳异议】\n- 异议甲：理由甲\n【残余风险】\n- 风险丙\n"
  const part1 = prefix + "A".repeat(40 * 1024)
  const part2 = "B".repeat(40 * 1024)
  message(part1)
  await sleep(isSlow ? 250 : 15)
  message(part2)
  out({ type: "result", subtype: "success", result: part1 + part2, session_id: sessionId })
  process.exit(0)
}

if (isChair) {
  const chunks = [
    "【采纳】\n",
    "- 采纳要点一\n",
    "【未采纳异议】\n",
    "- 异议甲：理由乙\n",
    "【残余风险】\n",
    "- 风险丙\n",
  ]
  for (const chunk of chunks) {
    message(chunk)
    await sleep(isSlow ? 250 : 15)
  }
  out({ type: "result", subtype: "success", result: chunks.join(""), session_id: sessionId })
  process.exit(0)
}

if (has("--hang")) {
  message("PARTIAL-HANG")
  await sleep(120_000)
  process.exit(0)
}

if (has("--dump-json")) {
  const dump = JSON.stringify({
    meetingId: "meeting_fixture_dump",
    participants: [{ providerId: "x", providerName: "X" }],
    utterances: [{ id: "u1", text: "raw dump" }],
  })
  message(dump)
  out({ type: "result", subtype: "success", result: dump, session_id: sessionId })
  process.exit(0)
}

if (has("--catn-summary")) {
  const dump = [
    "I'll check the record first.",
    "  1→{",
    '  2→  "meetingId": "meeting_fixture_dump",',
    '  3→  "participants": [',
    '  4→    { "providerId": "x" }',
    "  5→  ]",
    "  6→}",
  ].join(String.fromCharCode(10))
  message(dump)
  out({ type: "result", subtype: "success", result: dump, session_id: sessionId })
  process.exit(0)
}

if (has("--ps-dump")) {
  const dump = [
    "正常观点：先修阻塞问题。",
    "Directory of C:\work",
    "Mode LastWriteTime Length Name",
    "d----- 2026/12/04 09:00 0",
    "<DIR> src",
    "",
  ].join(String.fromCharCode(10))
  message(dump)
  out({ type: "result", subtype: "success", result: dump, session_id: sessionId })
  process.exit(0)
}

if (has("--config-dump")) {
  const dump = [
    "正常观点：需要统一配置。",
    "{",
    '  "apiKey": "secret-value-never-return",',
    '  "model": "x"',
    "}",
  ].join(String.fromCharCode(10))
  message(dump)
  out({ type: "result", subtype: "success", result: dump, session_id: sessionId })
  process.exit(0)
}

if (has("--json-summary")) {
  const dump = JSON.stringify({
    meetingId: "meeting_fixture_dump",
    participants: [{ providerId: "x", providerName: "X" }],
    utterances: [{ id: "u1", text: "raw dump" }],
  })
  message(dump)
  out({ type: "result", subtype: "success", result: dump, session_id: sessionId })
  process.exit(0)
}

if (isSummary) {
  const chunks = [
    "【各方观点】\n",
    "- A（议题：fixture 会议议题）：支持方案一。\n",
    "- B：担心风险。\n",
    "【最终方案】\n",
    "分阶段推进，先验证再推广。",
  ]
  for (const chunk of chunks) {
    message(chunk)
    await sleep(isSlow ? 250 : 15)
  }
  out({ type: "result", subtype: "success", result: chunks.join(""), session_id: sessionId })
  process.exit(0)
}

if (has("--edge-text")) {
  // Legitimate punctuation/newline/short-sentence repeats that a suffix-based
  // dedupe would swallow.
  message("A。")
  message("。")
  message(String.fromCharCode(10))
  message("同意。" + String.fromCharCode(10))
  message("同意。" + String.fromCharCode(10))
  out({ type: "result", subtype: "success", result: "A。。" + String.fromCharCode(10) + "同意。" + String.fromCharCode(10) + "同意。", session_id: sessionId })
  process.exit(0)
}

if (has("--report-len")) {
  message(`PROMPT_CHARS:${prompt.length}\n`)
}

if (has("--delta-dup")) {
  // Simulate a CLI that streams partial deltas, then repeats the full text in
  // an assistant message and again in the result payload.
  for (const chunk of ["Hello ", "world"]) {
    message(chunk)
    await sleep(10)
  }
  message("Hello world\n")
  out({ type: "result", subtype: "success", result: "Hello world", session_id: sessionId })
  process.exit(0)
}

if (has("--long")) {
  const blob = "A".repeat(20_000)
  message(blob)
  out({ type: "result", subtype: "success", result: blob, session_id: sessionId })
  process.exit(0)
}

const chunks = isSlow
  ? ["SLOW-1", "\nSLOW-2", "\nSLOW-3", "\nSLOW-4", "\nSLOW-5", "\nSLOW-6", "\nSLOW-7", "\nSLOW-8"]
  : ["SPOKE:", prompt.slice(0, 40)]
for (const chunk of chunks) {
  message(chunk)
  await sleep(isSlow ? 700 : 15)
}
out({ type: "result", subtype: "success", result: chunks.join(""), session_id: sessionId })