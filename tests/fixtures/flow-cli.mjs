// Deterministic fixture CLI for task dependency tests.
// The prompt is the last argv entry (promptMode: "arg").
//   --fail        -> emit an error event and exit non-zero
//   --sleep <ms>  -> stay alive before finishing (overlap detection)
// Records start/end timestamps per task when CLI_TEAM_FLOW_RECORD is set.
import fs from "node:fs"

const args = process.argv.slice(2)
const prompt = args[args.length - 1] ?? ""
const record = process.env.CLI_TEAM_FLOW_RECORD
const taskId = process.env.CLI_TEAM_TASK_ID ?? ""
const sleepIndex = args.indexOf("--sleep")
const sleepMs = sleepIndex >= 0 ? Number(args[sleepIndex + 1]) : 0

function out(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

function note(kind) {
  if (!record) return
  fs.appendFileSync(record, `${kind}\t${taskId}\t${Date.now()}\n`)
}

const sessionId = `flow-${Date.now()}`
note("start")
out({ type: "system", subtype: "init", session_id: sessionId })

if (sleepMs > 0) await new Promise((resolve) => setTimeout(resolve, sleepMs))
note("end")

if (args.includes("--fail")) {
  out({ type: "error", message: "fixture failure requested" })
  process.exit(1)
}

const text = `FLOW_OK:${prompt.slice(0, 40)}`
out({ type: "assistant", message: { content: [{ type: "text", text }] } })
out({ type: "result", subtype: "success", result: text, session_id: sessionId })
