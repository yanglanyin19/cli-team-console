// Deterministic fixture for the Antigravity CLI integration test.
//
// Behaviour is driven by AGY_FIXTURE_SCENARIO:
//   deny-empty   -> headless auto-deny on stderr, empty response + denied_actions, exit 0
//   deny-partial -> headless auto-deny on stderr, partial response + denied_actions, exit 0
//   mode-down    -> --mode warning on stderr, normal success result
//   ok           -> normal success result
// Optional AGY_FIXTURE_RECORD appends each task argv (argv.slice(2)) as one JSON line.
// Optional AGY_FIXTURE_DELAY_MS delays the result so a cancel path can be exercised.
import fs from "node:fs"

const args = process.argv.slice(2)

// Health probes call the executable with small read-only subcommands. Answer
// them so a background probe never masquerades as a task run.
if (args.includes("--version")) {
  process.stdout.write("1.5.24\n")
  process.exit(0)
}
if (args[0] === "auth") {
  process.stdout.write("logged in as fixture\n")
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

if (process.env.AGY_FIXTURE_RECORD) {
  fs.appendFileSync(process.env.AGY_FIXTURE_RECORD, JSON.stringify(args) + "\n")
}

function out(value) {
  process.stdout.write(JSON.stringify(value) + "\n")
}
function err(line) {
  process.stderr.write(line + "\n")
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const SOFT_DENY =
  'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied. Add an allow-rule under permissions.allow in settings.json (e.g. command(<target>)). Alternatively, re-run with --dangerously-skip-permissions to auto-approve all tools.'

const MODE_DOWN =
  "warning: --mode auto is not available: sandboxing on Windows requires Windows 11 24H2 or later with the August 2026 or later update: process security environments are not supported: The specified module could not be found.; continuing in the default mode."

const scenario = process.env.AGY_FIXTURE_SCENARIO || "ok"

out({ event: "init", init: { cwd: process.cwd(), tools: ["a", "b"], permission_mode: "request-review" } })

const delay = Number(process.env.AGY_FIXTURE_DELAY_MS || "0")
if (Number.isFinite(delay) && delay > 0) await sleep(delay)

if (scenario === "deny-empty" || scenario === "deny-partial") {
  err(SOFT_DENY)
  out({
    event: "result",
    result: {
      status: "SUCCESS",
      response: scenario === "deny-partial" ? "部分完成" : "",
      denied_actions: [{ action: "command", display_name: "Bash" }],
    },
  })
  process.exit(0)
}

if (scenario === "deny-result-only") {
  out({
    event: "result",
    result: {
      status: "SUCCESS",
      response: "",
      denied_actions: [{ action: "command", display_name: "Bash" }],
    },
  })
  process.exit(0)
}

if (scenario === "mode-down") {
  err(MODE_DOWN)
  out({ event: "result", result: { status: "SUCCESS", response: "正常完成" } })
  process.exit(0)
}

out({ event: "result", result: { status: "SUCCESS", response: "正常完成" } })
process.exit(0)
