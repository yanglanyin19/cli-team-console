import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

let tmpDir
let withMeetingArgs
let buildMeetingSessionSettings

async function bundle(entry, outfile) {
  await build({
    entryPoints: [path.join(root, entry)],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    sourcemap: false,
  })
}

before(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), "antigravity-meeting-args-"))
  await bundle("src/server/meetings.ts", path.join(tmpDir, "meetings.mjs"))
  await bundle("src/server/antigravity-policy.ts", path.join(tmpDir, "policy.mjs"))
  const meetings = await import(pathToFileURL(path.join(tmpDir, "meetings.mjs")).href)
  withMeetingArgs = meetings.withMeetingArgs
  const policy = await import(pathToFileURL(path.join(tmpDir, "policy.mjs")).href)
  buildMeetingSessionSettings = policy.buildMeetingSessionSettings
})

after(async () => {
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
})

test("meeting args dedupe --mode/--settings and place the extras before -p", () => {
  const args = ["--output-format", "stream-json", "--mode", "plan", "--model", "m", "-p"]
  const extra = ["--mode", "plan", "--settings", '{"agentMode":"plan"}']
  const result = withMeetingArgs(args, "PROMPT", extra)

  assert.equal(result.filter((arg) => arg === "--mode").length, 1, JSON.stringify(result))
  assert.equal(result.filter((arg) => arg === "--settings").length, 1, JSON.stringify(result))
  assert.equal(result[result.length - 1], "-p", JSON.stringify(result))
  // The deduped --mode is the meeting's own value, inserted after the model.
  assert.ok(result.indexOf("--model") < result.indexOf("--mode"), JSON.stringify(result))
})

test("meeting args drop an existing --sandbox when the extras do not set it", () => {
  const args = ["--output-format", "stream-json", "--mode", "auto", "--sandbox", "-p"]
  const result = withMeetingArgs(args, "P", ["--mode", "plan"])

  assert.equal(result.includes("--sandbox"), false, JSON.stringify(result))
  assert.equal(result.filter((arg) => arg === "--mode").length, 1, JSON.stringify(result))
  assert.equal(result[result.indexOf("--mode") + 1], "plan", JSON.stringify(result))
})

test("buildMeetingSessionSettings is plan-only with an empty allow list and five deny rules", () => {
  const parsed = JSON.parse(buildMeetingSessionSettings())
  assert.deepEqual(parsed.permissions.allow, [])
  assert.equal(parsed.permissions.deny.length, 5)
  assert.equal(parsed.agentMode, "plan")
})
