process.stdout.write(`${JSON.stringify({ type: "system", subtype: "init", session_id: "approval-session-1" })}\n`)
process.stdout.write("Allow Bash(npm test)? (y/n)\n")

let buffer = ""
let settled = false
const finish = (line) => {
  if (settled) return
  settled = true
  const decision = line.trim()
  process.stdout.write(`${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `APPROVAL:${decision}` }] } })}\n`)
  process.stdout.write(`${JSON.stringify({ type: "result", subtype: "success", result: `APPROVAL:${decision}`, session_id: "approval-session-1" })}\n`)
  process.exit(0)
}

process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  buffer += chunk
  const index = buffer.indexOf("\n")
  if (index >= 0) finish(buffer.slice(0, index))
})
process.stdin.on("end", () => {
  if (!settled) finish(buffer)
})
setTimeout(() => {
  if (settled) return
  settled = true
  process.stdout.write(`${JSON.stringify({ type: "result", subtype: "error", result: "APPROVAL_TIMEOUT" })}\n`)
  process.exit(2)
}, 15000)