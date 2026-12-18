// Deterministic mock of `agy acp --stdio` matching the live Antigravity 1.5.25
// protocol capture (`tests/fixtures/acp-permission-capture.json`), plus 0.15.0
// hot-reuse and late-after-cancel scenarios.
// Also handles non-ACP subcommands (--version, auth, usage, models) and Phase 1
// fallback `-p` runs so fallback integration tests work through the same binary.
import fs from "node:fs"
import readline from "node:readline"

const args = process.argv.slice(2)

if (args.includes("--version")) {
  process.stdout.write("1.5.25\n")
  process.exit(0)
}
if (args[0] === "auth") {
  process.stdout.write("logged in as acp fixture\n")
  process.exit(0)
}
if (args[0] === "usage") {
  process.stdout.write(JSON.stringify({ used: 0, limit: 100 }) + "\n")
  process.exit(0)
}
if (args[0] === "models") {
  process.stdout.write("fixture-model\tFixture Model\n")
  process.exit(0)
}

if (process.env.AGY_ACP_RECORD) {
  fs.appendFileSync(process.env.AGY_ACP_RECORD, JSON.stringify({ argv: args }) + "\n")
}

// Phase 1 headless fallback invocation (`-p ...`): respond with normal NDJSON.
if (args[0] !== "acp") {
  process.stdout.write(
    JSON.stringify({ event: "init", init: { cwd: process.cwd(), tools: ["a"], permission_mode: "request-review" } }) + "\n",
  )
  process.stdout.write(
    JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "fallback-headless-ok" } }) + "\n",
  )
  process.exit(0)
}

const scenario = (process.env.CLI_TEAM_ACP_SCENARIO || process.env.AGY_ACP_SCENARIO || "approve-allow").trim() || "approve-allow"
const sessionId = "acp-fixture-session-1"
let activePromptId = null
let pendingPermissionId = null
let turn = 0
let lateTimer = null

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n")
}

function sendChunk(text) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    },
  })
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on("line", (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try {
    msg = JSON.parse(trimmed)
  } catch {
    return
  }

  if (process.env.AGY_ACP_RECORD) {
    fs.appendFileSync(process.env.AGY_ACP_RECORD, JSON.stringify({ in: msg }) + "\n")
  }

  if (msg.method === "initialize") {
    if (scenario === "handshake-fail") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "simulated handshake failure" } })
      return
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          sessionCapabilities: { resume: {}, load: {}, close: {} },
        },
        agentInfo: { name: "Antigravity ACP Fixture", version: "1.5.25" },
        authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
      },
    })
    return
  }

  if (msg.method === "session/new") {
    if (scenario === "auth-fail") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } })
      return
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId,
        modes: {
          currentModeId: "plan",
          availableModes: [{ id: "plan" }, { id: "accept-edits" }],
        },
        configOptions: [
          { id: "reasoning_effort", category: "effort", values: ["low", "medium", "high", "xhigh"] },
        ],
      },
    })
    return
  }

  if (msg.method === "session/resume") {
    if (scenario === "resume-fallback") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "resume unsupported" } })
      return
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params?.sessionId || sessionId } })
    return
  }

  if (msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params?.sessionId || sessionId } })
    return
  }

  if (msg.method === "session/set_mode" || msg.method === "session/set_model" || msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} })
    return
  }

  if (msg.method === "session/prompt") {
    turn += 1
    const currentTurn = turn
    activePromptId = msg.id

    if (scenario === "hot-reuse") {
      sendChunk(`pid=${process.pid} turn=${currentTurn}`)
      send({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "end_turn" } })
      activePromptId = null
      return
    }

    if (scenario === "usage-mix") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "usage_update", used: 12, size: 100 },
        },
      })
      sendChunk("usage-mix-ok")
      send({
        jsonrpc: "2.0",
        id: activePromptId,
        result: {
          stopReason: "end_turn",
          usage: { inputTokens: 120, outputTokens: 30 },
        },
      })
      activePromptId = null
      return
    }

    if (scenario === "late-after-cancel") {
      sendChunk(`turn ${currentTurn} waiting`)
      return
    }

    if (scenario === "rule-denied") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_rule_1",
            name: "run_command",
            status: "in_progress",
            kind: "execute",
            title: "git push origin main",
            rawInput: { CommandLine: "git push origin main" },
          },
        },
      })
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "call_rule_1",
            name: "run_command",
            status: "failed",
            kind: "execute",
            title: "git push origin main",
            rawOutput: { error: "permission denied by global deny rule" },
          },
        },
      })
      send({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "end_turn" } })
      activePromptId = null
      return
    }

    if (scenario === "cancel") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "working..." } },
        },
      })
      return
    }

    if (scenario === "approve-allow" || scenario === "approve-deny") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "checking command" } },
        },
      })
      pendingPermissionId = "1"
      send({
        jsonrpc: "2.0",
        id: pendingPermissionId,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: {
            sessionUpdate: "tool_call",
            toolCallId: "call_perm_1",
            name: "run_command",
            args: { CommandLine: "git status" },
            status: "pending",
            kind: "execute",
            title: "git status",
            rawInput: { CommandLine: "git status" },
          },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
      })
      return
    }

    sendChunk(`acp-ok ${currentTurn} pid=${process.pid}`)
    send({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "end_turn" } })
    activePromptId = null
    return
  }

  if (msg.method === "session/cancel") {
    if (scenario === "late-after-cancel") {
      const currentTurn = turn
      lateTimer = setTimeout(() => {
        sendChunk(`late update after cancel turn=${currentTurn}`)
        send({
          jsonrpc: "2.0",
          id: `late-perm-${currentTurn}`,
          method: "session/request_permission",
          params: {
            sessionId,
            toolCall: {
              toolCallId: `call-late-${currentTurn}`,
              name: "execute",
              title: "late fixture command",
              kind: "execute",
              rawInput: { CommandLine: "echo late" },
            },
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          },
        })
      }, 60)
      setTimeout(() => {
        if (activePromptId !== null) {
          send({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "cancelled" } })
          activePromptId = null
        }
      }, 140)
      return
    }
    if (activePromptId !== null) {
      send({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "cancelled" } })
      activePromptId = null
    }
    return
  }

  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} })
    setTimeout(() => process.exit(0), 20)
    return
  }

  if (msg.method && msg.id !== undefined && msg.id !== null) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Unsupported method: ${msg.method}` } })
    return
  }

  if (pendingPermissionId !== null && String(msg.id) === String(pendingPermissionId)) {
    const optionId = msg.result?.outcome?.optionId
    pendingPermissionId = null
    if (optionId === "allow") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "call_perm_1",
            name: "run_command",
            status: "completed",
            kind: "execute",
            title: "git status",
            rawOutput: { output: "clean", exit_code: 0 },
          },
        },
      })
      sendChunk("approved-and-ran")
    } else {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "call_perm_1",
            name: "run_command",
            status: "failed",
            kind: "execute",
            title: "git status",
            rawOutput: { error: "user rejected permission request" },
          },
        },
      })
      sendChunk("denied-by-user")
    }
    if (activePromptId !== null) {
      send({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "end_turn" } })
      activePromptId = null
    }
  }
})

rl.on("close", () => {
  if (lateTimer) clearTimeout(lateTimer)
  process.exit(0)
})
process.stdin.on("error", () => process.exit(0))
