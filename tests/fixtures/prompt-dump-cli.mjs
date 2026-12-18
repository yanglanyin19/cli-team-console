// Deterministic fixture CLI that dumps the full prompt it received.
// The prompt is the last argv entry (promptMode: "arg").
// Writes `<taskId>\t<prompt>` to CLI_TEAM_PROMPT_DUMP when set.
import fs from "node:fs"

const args = process.argv.slice(2)
const prompt = args[args.length - 1] ?? ""
const dump = process.env.CLI_TEAM_PROMPT_DUMP
const taskId = process.env.CLI_TEAM_TASK_ID ?? ""

function out(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

if (dump) fs.appendFileSync(dump, `${taskId}\t${JSON.stringify(prompt)}\n`)

const sessionId = `dump-${Date.now()}`
out({ type: "system", subtype: "init", session_id: sessionId })
out({ type: "assistant", message: { content: [{ type: "text", text: "PROMPT_DUMP_OK" }] } })
out({ type: "result", subtype: "success", result: "PROMPT_DUMP_OK", session_id: sessionId })
