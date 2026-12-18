const args = process.argv.slice(2)
const promptIndex = args.indexOf("--prompt")
const prompt = promptIndex >= 0 ? args[promptIndex + 1] : await new Promise(resolve => {
  let text = ""
  process.stdin.setEncoding("utf8")
  process.stdin.on("data", chunk => { text += chunk })
  process.stdin.on("end", () => resolve(text))
})

await new Promise(resolve => setTimeout(resolve, 20))
process.stdout.write(`${JSON.stringify({ type: "system", subtype: "init", session_id: "fake-session-1" })}\n`)
process.stdout.write(`${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `Received: ${prompt.slice(0, 80)}` }] } })}\n`)
process.stdout.write(`${JSON.stringify({ type: "result", subtype: "success", result: "Fixture task completed", session_id: "fake-session-1", usage: { total_tokens: 42 } })}\n`)
