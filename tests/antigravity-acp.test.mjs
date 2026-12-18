import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const capturePath = path.join(root, "tests/fixtures/acp-permission-capture.json")
const acpFixture = path.join(root, "tests/fixtures/antigravity-acp-cli.mjs")

async function loadAcp(t) {
  const { build } = await import("esbuild")
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-agy-acp-"))
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }))
  const outfile = path.join(temp, "acp-runner.mjs")
  await build({
    entryPoints: [path.join(root, "src/server/acp-runner.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
  })
  return { mod: await import(pathToFileURL(outfile).href), temp }
}

test("buildAcpArgs gates --sandbox and --dangerously-skip-permissions", async (t) => {
  const { mod } = await loadAcp(t)

  const basic = mod.buildAcpArgs({ addDirs: ["/a", "/a", "/b"], sandboxAvailable: true, mode: "read" })
  assert.deepEqual(basic, ["acp", "--stdio", "--add-dir", "/a", "--add-dir", "/b"])
  assert.equal(basic.includes("--sandbox"), false)
  assert.equal(basic.includes("--dangerously-skip-permissions"), false)

  const editSandboxed = mod.buildAcpArgs({ sandboxAvailable: true, mode: "edit" })
  assert.ok(editSandboxed.includes("--sandbox"))
  assert.equal(editSandboxed.includes("--dangerously-skip-permissions"), false)

  const unrestricted = mod.buildAcpArgs({ sandboxAvailable: false, mode: "edit", unrestricted: true })
  assert.ok(unrestricted.includes("--dangerously-skip-permissions"))
  assert.equal(unrestricted.includes("--sandbox"), false)
})

test("parseAcpPermissionRequest and buildAcpPermissionResult match live 1.5.25 capture", async (t) => {
  const { mod } = await loadAcp(t)
  const capture = JSON.parse(await readFile(capturePath, "utf8"))
  const reqMsg = capture.requestPermission

  const parsed = mod.parseAcpPermissionRequest(reqMsg.id, reqMsg.params)
  assert.equal(parsed.requestId, "1")
  assert.equal(parsed.toolCallId, "call_9367902420778191210")
  assert.equal(parsed.toolName, "run_command")
  assert.match(parsed.command, /Write-Output probe/)
  assert.equal(parsed.options.length, 2)

  assert.deepEqual(mod.buildAcpPermissionResult(parsed.options, "allow"), {
    outcome: { outcome: "selected", optionId: "allow" },
  })
  assert.deepEqual(mod.buildAcpPermissionResult(parsed.options, "deny"), capture.responsePermissionDeny.result)
})

test("mapAcpSessionUpdate maps thought, tool, message, usage and keeps unknown updates as raw", async (t) => {
  const { mod } = await loadAcp(t)
  const capture = JSON.parse(await readFile(capturePath, "utf8"))

  const mappedUpdates = capture.updates.map((frame) => mod.mapAcpSessionUpdate(frame.params))
  assert.equal(mappedUpdates[0].events[0].data.thought, true)
  assert.equal(mappedUpdates[1].events[0].type, "tool")
  assert.equal(mappedUpdates[2].events[0].data.state, "completed")
  assert.equal(mappedUpdates[3].assistantDelta, "123")
  assert.equal(mappedUpdates[4].usage.used, 9962)

  const unknown = mod.mapAcpSessionUpdate({
    sessionId: "s",
    update: { sessionUpdate: "future_unknown_kind", payload: { ok: true } },
  })
  assert.equal(unknown.events[0].type, "raw")
  assert.equal(unknown.events[0].data.sessionUpdate, "future_unknown_kind")

  const ruleDenied = mod.mapAcpSessionUpdate({
    sessionId: "s",
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: "call_1",
      name: "run_command",
      status: "failed",
      title: "git push",
      rawOutput: { error: "permission denied by global deny rule" },
    },
  })
  assert.deepEqual(ruleDenied.deniedWithoutPrompt, {
    toolCallId: "call_1",
    tool: "run_command",
    target: "git push",
  })
})

test("diagnoseGlobalAcpRules and suggestAllowRuleForCommand inspect rules read-only", async (t) => {
  const { mod } = await loadAcp(t)

  assert.deepEqual(
    mod.diagnoseGlobalAcpRules({ permissions: { deny: ["command(*)", "read_file(~/.ssh)"] } }),
    { broadDeny: true, matchedDenyRules: ["command(*)"] },
  )
  assert.deepEqual(
    mod.diagnoseGlobalAcpRules({ permissions: { deny: ["command(regex:git push.*)"] } }),
    { broadDeny: false, matchedDenyRules: [] },
  )

  assert.equal(mod.suggestAllowRuleForCommand("git status", "linux"), "command(git status)")
  assert.match(mod.suggestAllowRuleForCommand("git status", "win32") ?? "", /^command\(regex:git/)
  assert.equal(mod.suggestAllowRuleForCommand("rm -rf /", "linux"), undefined)
})

test("AcpSessionRunner falls back from session/resume failure to session/load and surfaces AcpAuthError", async (t) => {
  const { mod, temp } = await loadAcp(t)

  const launcher = path.join(temp, process.platform === "win32" ? "agy.cmd" : "agy")
  const { writeFile } = await import("node:fs/promises")
  if (process.platform === "win32") {
    await writeFile(launcher, ["@ECHO off", "SETLOCAL", `endLocal & node "${acpFixture}" %*`].join("\r\n"))
  } else {
    await writeFile(launcher, `#!/bin/sh\nexec "${process.execPath}" "${acpFixture}" "$@"\n`, { mode: 0o755 })
  }

  const r1 = mod.AcpSessionRunner.create({
    executable: launcher,
    cwd: temp,
    env: { AGY_ACP_SCENARIO: "resume-fallback" },
  })
  t.after(() => r1.close())
  const hs = await r1.start()
  assert.equal(hs.protocolVersion, 1)
  const loaded = await r1.loadSession("prev-session-99")
  assert.equal(loaded.sessionId, "prev-session-99")
  await r1.close()

  const r2 = mod.AcpSessionRunner.create({
    executable: launcher,
    cwd: temp,
    env: { AGY_ACP_SCENARIO: "auth-fail" },
  })
  t.after(() => r2.close())
  await r2.start()
  await assert.rejects(() => r2.newSession({ cwd: temp }), (err) => err && err.isAuthError === true)
  await r2.close()
})

test("static security guard: policy and acp-runner contain zero fs write calls and never write global settings", async () => {
  const policySrc = await readFile(path.join(root, "src/server/antigravity-policy.ts"), "utf8")
  const acpSrc = await readFile(path.join(root, "src/server/acp-runner.ts"), "utf8")
  const tasksSrc = await readFile(path.join(root, "src/server/tasks.ts"), "utf8")
  for (const [name, src] of [
    ["antigravity-policy.ts", policySrc],
    ["acp-runner.ts", acpSrc],
  ]) {
    assert.equal(
      /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|rename|renameSync|unlink|unlinkSync|atomicWrite)\b/.test(src),
      false,
      `${name} must never import or call fs write operations`,
    )
  }
  // Ensure tasks.ts only writes to `agy-settings-` temp files, never to `antigravity-cli/settings.json`.
  assert.equal(
    /antigravity-cli[^\n]*(?:writeFile|atomicWrite|rename|unlink)/.test(tasksSrc),
    false,
    "tasks.ts must never write to global antigravity-cli settings",
  )
})
