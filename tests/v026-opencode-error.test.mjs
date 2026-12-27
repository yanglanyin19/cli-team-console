import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const fixturePath = path.join(root, "tests/fixtures/protocol/opencode-2.6.7.jsonl")

let temp
let adapters
let cliError

test.before(async () => {
  temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-v026-oc-"))
  const bundle = async (entry, name) => {
    const outfile = path.join(temp, name)
    await build({
      entryPoints: [path.join(root, entry)],
      outfile,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
    })
    return await import(pathToFileURL(outfile).href)
  }
  adapters = await bundle("src/server/adapters.ts", "adapters.mjs")
  cliError = await bundle("src/shared/cli-error.ts", "cli-error.mjs")
})

test.after(async () => {
  if (temp) await rm(temp, { recursive: true, force: true })
})

function openCodeAdapter() {
  const provider = {
    id: "opencode",
    name: "OpenCode",
    executable: "opencode",
    enabled: true,
    model: "opencode/deepseek-v4.1-flash-free",
    color: "#fff",
    installUrl: "",
    homepageUrl: "",
    updateUrl: "",
    commands: { version: [], auth: [], update: [] },
  }
  return { provider, adapter: adapters.adapterFor(provider) }
}

async function fixtureLines() {
  const raw = await readFile(fixturePath, "utf8")
  return raw.split(/\r?\n/).filter((line) => line.trim())
}

test("OpenCode 2.6.7 fixture is a real, redacted capture with no PII/session ids", async () => {
  const lines = await fixtureLines()
  assert.equal(lines.length, 5, "expected 5 captured frames (3 success + 2 error)")
  const raw = lines.join("\n")
  for (const forbidden of ["ses_", "prt_", "msg_", "C:\\Users", "sk-", "Bearer"]) {
    assert.equal(raw.includes(forbidden), false, `fixture must not leak ${forbidden}`)
  }
  for (const line of lines) {
    assert.doesNotThrow(() => JSON.parse(line), "every fixture line must be valid JSON")
  }
})

test("OpenCode 2.6.7 success frames parse into step/text/usage without errors", async () => {
  const { adapter } = openCodeAdapter()
  const state = adapters.createParseState()
  const lines = await fixtureLines()
  const successLines = lines.filter((line) => JSON.parse(line).type !== "error")
  const events = []
  for (const line of successLines) events.push(...adapter.parseLine(line, state))
  assert.ok(events.some((event) => event.type === "message" && event.text === "OK"), "captures assistant text")
  assert.ok(events.some((event) => event.type === "status"), "captures status frames")
  assert.equal(events.some((event) => event.type === "error"), false, "no error on success frames")
  // step_finish tokens are recorded as a usage sample (input 9453 / output 3).
  assert.ok(Array.isArray(state.usageSamples) && state.usageSamples.length >= 1, "records usage sample")
})

test("OpenCode 2.6.7 captured error frames surface as structured CLI errors", async () => {
  const { adapter } = openCodeAdapter()
  const lines = await fixtureLines()
  const errorLines = lines.filter((line) => JSON.parse(line).type === "error")
  assert.equal(errorLines.length, 2)
  const messages = []
  for (const line of errorLines) {
    const state = adapters.createParseState()
    const events = adapter.parseLine(line, state)
    assert.equal(events[0].type, "error")
    assert.ok(events[0].cliError, "captured error frame must produce a structured cliError")
    assert.equal(events[0].cliError.retryable, false, "these client/provider errors are not retryable")
    messages.push(events[0].text)
  }
  assert.ok(messages.some((text) => /Invalid model reference/.test(text)), "keeps invalid-model reason")
  assert.ok(messages.some((text) => /Variant unavailable/.test(text)), "keeps provider.no-route reason")
})

test("AI SDK provider error (error.name + error.data) is whitelisted and classified", () => {
  // Schema-derived from the 0.26 review: OpenCode/AI-SDK serialize provider
  // failures as { error: { name, data: { message, ref, statusCode } } }.
  const payload = {
    type: "error",
    timestamp: 1798300450000,
    error: {
      name: "ProviderAuthError",
      data: { message: "Unauthorized: invalid api key", ref: "req_redacted_0001", statusCode: 401 },
    },
  }
  const parsed = cliError.parseCliInvocationError(payload)
  assert.ok(parsed)
  assert.equal(parsed.errorType, "ProviderAuthError")
  assert.equal(parsed.httpStatus, 401)
  assert.equal(parsed.message, "Unauthorized: invalid api key")
  assert.equal(parsed.category, "auth")
  assert.equal(parsed.retryable, false, "auth is never auto-retried")
  assert.match(parsed.rawSummary, /ref=req_redacted_0001/)
})

test("AI SDK 5xx is never downgraded to a retryable timeout", () => {
  const payload = {
    type: "error",
    error: { name: "APIError", data: { message: "Gateway Timeout", statusCode: 503 } },
  }
  const parsed = cliError.parseCliInvocationError(payload)
  assert.ok(parsed)
  assert.equal(parsed.httpStatus, 503)
  assert.equal(parsed.category, "unknown", "5xx stays unknown, not timeout")
  assert.equal(parsed.retryable, false, "5xx must never be auto-retried")
})

test("AI SDK 429 via data.statusCode classifies as quota_exhausted", () => {
  const payload = {
    type: "error",
    error: { name: "APIError", data: { message: "Too Many Requests", statusCode: 429 } },
  }
  const parsed = cliError.parseCliInvocationError(payload)
  assert.ok(parsed)
  assert.equal(parsed.category, "quota_exhausted")
  assert.equal(parsed.retryable, false)
})

test("error.data.ref is hard-truncated to <=64 chars in rawSummary", () => {
  const longRef = "r".repeat(200)
  const parsed = cliError.parseCliInvocationError({
    type: "error",
    error: { name: "APIError", data: { message: "boom", ref: longRef, statusCode: 500 } },
  })
  assert.ok(parsed)
  const match = /ref=(r+)/.exec(parsed.rawSummary)
  assert.ok(match, "rawSummary keeps a truncated ref")
  assert.ok(match[1].replace(/…/g, "").length <= 64, "ref must be truncated to <=64 chars")
})
