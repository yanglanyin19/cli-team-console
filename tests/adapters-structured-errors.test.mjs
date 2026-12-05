import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

/** Real OpenCode 429 payload reproduced by the host (free quota exhausted). */
const OPENCODE_429 = {
  type: "error",
  timestamp: 1796457055154,
  error: {
    type: "provider.free-limit",
    message:
      "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.",
    status: 429,
    response: {
      body: '{"type":"error","error":{"type":"FreeUsageLimitError","message":"Free usage limit reached."}}',
    },
    retryAfterMs: 61490000,
  },
}

let temp
let adapters
let cliError

test.before(async () => {
  temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-adapters-"))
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
    model: "opencode/hy4-flash-free",
    color: "#fff",
    installUrl: "",
    homepageUrl: "",
    updateUrl: "",
    commands: { version: [], auth: [], update: [] },
  }
  return { provider, adapter: adapters.adapterFor(provider) }
}

test("OpenCode 429 payload is parsed into a structured CliInvocationError", () => {
  const { adapter } = openCodeAdapter()
  const state = adapters.createParseState()
  const events = adapter.parseLine(JSON.stringify(OPENCODE_429), state)

  assert.equal(events.length, 1)
  assert.equal(events[0].type, "error")
  const error = events[0].cliError
  assert.ok(error, "structured error must be attached to the error event")
  assert.equal(error.errorType, "provider.free-limit")
  assert.equal(error.code, "FreeUsageLimitError")
  assert.equal(error.httpStatus, 429)
  assert.equal(error.retryAfterMs, 61490000)
  assert.equal(error.category, "quota_exhausted")
  assert.equal(error.retryable, false)
  assert.equal(
    error.message,
    "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.",
  )
  assert.equal(error.retryAt, new Date(1796457055154 + 61490000).toISOString())
  // The parse state carries the same structured failure for the task/meeting layer.
  assert.deepEqual(state.cliError, error)
  // Readable text replaces the old generic "CLI 报告错误".
  assert.notEqual(events[0].text, "CLI 报告错误")
  assert.match(events[0].text, /HTTP 429/)
  assert.match(events[0].text, /免费额度耗尽/)
  assert.match(events[0].text, /约 17 小时 4 分 50 秒/)
  assert.equal(state.errorText, events[0].text)
})

test("structured error never leaks request headers or credentials", () => {
  const payload = {
    type: "error",
    timestamp: 1796457055154,
    error: {
      type: "provider.free-limit",
      message: "Free usage limit reached.",
      status: 429,
      headers: { authorization: "Bearer super-secret-token", "x-api-key": "sk-secret" },
      request: { headers: { cookie: "session=secret" } },
      response: {
        headers: { authorization: "Bearer super-secret-token" },
        body: '{"type":"error","error":{"type":"FreeUsageLimitError","message":"Free usage limit reached."}}',
      },
      retryAfterMs: 1000,
    },
  }
  const parsed = cliError.parseCliInvocationError(payload)
  const serialized = JSON.stringify(parsed)
  for (const secret of ["super-secret-token", "sk-secret", "session=secret", "Bearer", "authorization", "cookie"]) {
    assert.equal(serialized.includes(secret), false, `must not leak ${secret}`)
  }
  assert.equal(parsed.httpStatus, 429)
  assert.equal(parsed.category, "quota_exhausted")
})

test("illegal response.body degrades without throwing", () => {
  const { adapter } = openCodeAdapter()
  const state = adapters.createParseState()
  const payload = {
    type: "error",
    error: {
      type: "provider.free-limit",
      message: "Free usage limit reached.",
      status: 429,
      response: { body: "{not json at all" },
      retryAfterMs: 5000,
    },
  }
  let events
  assert.doesNotThrow(() => {
    events = adapter.parseLine(JSON.stringify(payload), state)
  })
  assert.equal(events[0].type, "error")
  assert.equal(events[0].cliError.errorType, "provider.free-limit")
  assert.equal(events[0].cliError.code, undefined)
  assert.equal(events[0].cliError.message, "Free usage limit reached.")
  assert.equal(events[0].cliError.category, "quota_exhausted")
  assert.equal(events[0].cliError.retryable, false)

  // A body that parses but is not an object must not throw either.
  assert.doesNotThrow(() => cliError.parseCliInvocationError({ type: "error", error: { response: { body: '"text"' } } }))
  assert.doesNotThrow(() => cliError.parseCliInvocationError({ type: "error", error: { response: { body: "[]" } } }))
})

test("non-structured errors keep a readable degraded message", () => {
  const { adapter } = openCodeAdapter()

  const plain = adapters.createParseState()
  const plainEvents = adapter.parseLine(JSON.stringify({ type: "error", message: "boom from stderr" }), plain)
  assert.equal(plainEvents[0].type, "error")
  assert.equal(plainEvents[0].cliError, undefined)
  assert.match(plainEvents[0].text, /boom from stderr/)

  const empty = adapters.createParseState()
  const emptyEvents = adapter.parseLine(JSON.stringify({ type: "error" }), empty)
  assert.equal(emptyEvents[0].type, "error")
  assert.equal(emptyEvents[0].cliError, undefined)
  assert.equal(emptyEvents[0].text, "CLI 报告错误")

  const stringError = adapters.createParseState()
  const stringEvents = adapter.parseLine(JSON.stringify({ type: "error", error: "plain string failure" }), stringError)
  assert.equal(stringEvents[0].cliError, undefined)
  assert.match(stringEvents[0].text, /plain string failure/)
})

test("429 quota failure is not retried and the configured model is untouched", () => {
  const { provider, adapter } = openCodeAdapter()
  const state = adapters.createParseState()
  const invocation = adapter.build({
    provider,
    prompt: "hi",
    mode: "read",
    model: provider.model,
    addDirs: [],
    pluginDirs: [],
  })
  assert.ok(invocation.args.includes("opencode/hy4-flash-free"))
  adapter.parseLine(JSON.stringify(OPENCODE_429), state)
  // One parse call emits exactly one error event: no adapter-level retry.
  assert.equal(state.cliError.retryable, false)
  assert.equal(provider.model, "opencode/hy4-flash-free")
})

test("readable helpers convert retryAfterMs", () => {
  assert.equal(cliError.formatRetryAfter(61490000), "约 17 小时 4 分 50 秒")
  assert.equal(cliError.formatRetryAfter(undefined), "")
  assert.equal(cliError.formatRetryAfter(0), "")
  const error = cliError.parseCliInvocationError(OPENCODE_429)
  assert.match(cliError.describeCliError(error), /HTTP 429 · 免费额度耗尽 · 预计约 17 小时 4 分 50 秒后可重试 · 不会自动重试/)
})

test("normalizeCliInvocationError rejects unusable persisted values", () => {
  assert.equal(cliError.normalizeCliInvocationError(undefined), undefined)
  assert.equal(cliError.normalizeCliInvocationError({ category: "nope", message: "x" }), undefined)
  assert.equal(cliError.normalizeCliInvocationError({ category: "quota_exhausted" }), undefined)
  const normalized = cliError.normalizeCliInvocationError({
    category: "quota_exhausted",
    message: "Free usage limit reached.",
    httpStatus: 429,
    retryAfterMs: 61490000,
    retryable: true,
  })
  assert.equal(normalized.retryable, false, "persisted retryable flag must not be trusted")
  assert.equal(normalized.httpStatus, 429)
})
