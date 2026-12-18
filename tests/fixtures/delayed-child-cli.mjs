// Emits a normal reply, then (from a detached child) writes a marker file after
// a delay. Used to prove the orphan sweep kills late re-parented processes.
import { spawn } from "node:child_process"
import fs from "node:fs"

const args = process.argv.slice(2)
const prompt = args[args.length - 1] ?? ""
const marker = process.env.CLI_TEAM_ORPHAN_MARKER

function out(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

if (marker) {
  const script = `setTimeout(() => { require('fs').writeFileSync(${JSON.stringify(marker)}, 'orphan') }, 15000); setTimeout(() => {}, 20000)`
  const child = spawn(process.argv[0] || process.execPath, ["-e", script], { detached: true, stdio: "ignore" })
  child.unref()
}

out({ type: "system", subtype: "init", session_id: "delayed-child" })
out({ type: "assistant", message: { content: [{ type: "text", text: `ORPHAN_REPLY:${prompt.slice(0, 20)}` }] } })
await sleep(30)
out({ type: "result", subtype: "success", result: `ORPHAN_REPLY:${prompt.slice(0, 20)}`, session_id: "delayed-child" })
