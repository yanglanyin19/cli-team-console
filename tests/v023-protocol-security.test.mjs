import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

async function loadBundled(temp, name, entry) {
  const { build } = await import("esbuild")
  const outfile = path.join(temp, `${name}.mjs`)
  await build({
    entryPoints: [path.join(root, entry)],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
  })
  return import(pathToFileURL(outfile).href)
}

test("F01: buildAcpPermissionResult never upgrades allow_once to allow_always and fails closed", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-v023-f01-"))
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }))
  const acp = await loadBundled(temp, "acp-runner", "src/server/acp-runner.ts")

  // Exact allow_once succeeds.
  assert.deepEqual(
    acp.buildAcpPermissionResult(
      [
        { optionId: "always_opt", name: "Allow Always", kind: "allow_always" },
        { optionId: "once_opt", name: "Allow Once", kind: "allow_once" },
      ],
      "allow",
    ),
    { outcome: { outcome: "selected", optionId: "once_opt" } },
  )

  // Missing allow_once must NEVER upgrade to allow_always.
  assert.throws(
    () =>
      acp.buildAcpPermissionResult(
        [{ optionId: "always_opt", name: "Allow Always", kind: "allow_always" }],
        "allow",
      ),
    /allow_once/,
  )

  // Loose substring words like "disallow" / "not_allowed" / "auto_approve" must NOT match allow.
  assert.throws(
    () =>
      acp.buildAcpPermissionResult(
        [
          { optionId: "disallow_1", name: "Disallow command", kind: "custom" },
          { optionId: "opt_2", name: "Not allowed", kind: "custom" },
        ],
        "allow",
      ),
    /allow_once/,
  )

  // Empty options for allow must throw instead of emitting hardcoded "allow".
  assert.throws(() => acp.buildAcpPermissionResult([], "allow"), /allow_once/)

  // Deny prefers reject_once, then reject_always, and falls back to ACP cancelled outcome (never hardcoded "deny").
  assert.deepEqual(
    acp.buildAcpPermissionResult(
      [
        { optionId: "rej_always", kind: "reject_always" },
        { optionId: "rej_once", kind: "reject_once" },
      ],
      "deny",
    ),
    { outcome: { outcome: "selected", optionId: "rej_once" } },
  )
  assert.deepEqual(
    acp.buildAcpPermissionResult([{ optionId: "rej_always", kind: "reject_always" }], "deny"),
    { outcome: { outcome: "selected", optionId: "rej_always" } },
  )
  assert.deepEqual(
    acp.buildAcpPermissionResult([{ optionId: "cancel_lookalike", name: "Cancel?" }], "deny"),
    { outcome: { outcome: "cancelled" } },
  )
  assert.deepEqual(acp.buildAcpPermissionResult([], "deny"), { outcome: { outcome: "cancelled" } })
})

test("F02: doubao ACP path uses doubao effort degradation instead of antigravity", async () => {
  const source = await readFile(path.join(root, "src/server/acp-runner.ts"), "utf8")
  assert.ok(
    !/resolveEffortDegradation\(\s*"antigravity"/.test(source),
    "acp-runner.ts must not hardcode resolveEffortDegradation('antigravity', ...)",
  )
  assert.match(source, /resolveEffortDegradation\(\s*providerId\s*,\s*targetEffort\s*\)/)
})

test("F03: evaluateAcpFallback blocks auth errors and permission-widening fallbacks", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-v023-f03-"))
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }))
  const acp = await loadBundled(temp, "acp-runner", "src/server/acp-runner.ts")
  const taskAcp = await loadBundled(temp, "task-acp", "src/server/task-acp.ts")

  // AcpAuthError must never fall back to headless.
  const authRes = taskAcp.evaluateAcpFallback({
    providerProfile: "antigravity",
    error: new acp.AcpAuthError("auth required"),
    phase: "handshake",
    mode: "read",
    scopedHeadlessEnabled: true,
    unrestricted: false,
  })
  assert.equal(authRes.allowed, false)
  assert.equal(authRes.reason, "auth_error")

  // Handshake failure with scoped headless enabled may fall back.
  const hsRes = taskAcp.evaluateAcpFallback({
    providerProfile: "antigravity",
    error: new Error("[-32603] simulated handshake failure"),
    phase: "handshake",
    mode: "edit",
    scopedHeadlessEnabled: true,
    unrestricted: false,
  })
  assert.equal(hsRes.allowed, true)

  // Non-handshake generic failure must NOT silently fall back.
  const setupRes = taskAcp.evaluateAcpFallback({
    providerProfile: "antigravity",
    error: new Error("session creation timed out"),
    phase: "session_setup",
    mode: "edit",
    scopedHeadlessEnabled: true,
    unrestricted: false,
  })
  assert.equal(setupRes.allowed, false)
  assert.equal(setupRes.reason, "non_handshake_error")

  // Permission widening must NOT fall back (doubao edit uses always_allow in headless).
  const doubaoEditRes = taskAcp.evaluateAcpFallback({
    providerProfile: "doubao",
    error: new Error("[-32603] simulated handshake failure"),
    phase: "handshake",
    mode: "edit",
    scopedHeadlessEnabled: true,
    unrestricted: false,
  })
  assert.equal(doubaoEditRes.allowed, false)
  assert.equal(doubaoEditRes.reason, "permission_widening")

  // Antigravity edit without scoped headless must NOT fall back.
  const agyUnscopedRes = taskAcp.evaluateAcpFallback({
    providerProfile: "antigravity",
    error: new Error("[-32603] simulated handshake failure"),
    phase: "handshake",
    mode: "edit",
    scopedHeadlessEnabled: false,
    unrestricted: false,
  })
  assert.equal(agyUnscopedRes.allowed, false)
  assert.equal(agyUnscopedRes.reason, "permission_widening")
})

test("F04: task-execution passes opencodeContextInjected on retry and single opencodeContextEnv", async () => {
  const execSrc = await readFile(path.join(root, "src/server/task-execution.ts"), "utf8")
  const headlessSrc = await readFile(path.join(root, "src/server/task-headless.ts"), "utf8")

  const injectedMatches = execSrc.match(/\bopencodeContextInjected\b/g) ?? []
  assert.ok(injectedMatches.length >= 3, "expected declaration + initial build + retry build references")
  const envPassMatches = execSrc.match(/opencodeContextEnv:\s*opencodeInjectedEnv/g) ?? []
  const headlessCalls = execSrc.match(/\brunHeadlessProcess\s*\(/g) ?? []
  // 0.28.0 新增 OD-11 Antigravity --no-server 单次重试后共有 3 处 runHeadlessProcess 调用，必须全部透传单一 opencodeContextEnv。
  assert.equal(envPassMatches.length, headlessCalls.length, "every runHeadlessProcess call must pass opencodeContextEnv")
  assert.ok(envPassMatches.length >= 3, "expected initial + startup_args retry + agy_empty_exit1 retry calls")
  assert.match(headlessSrc, /input\.opencodeContextEnv\s*\?\?/)
})

test("F05: doubao resume policy aligns between provider-manifest.ts and capabilities.ts", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-v023-f05-"))
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }))
  const manifest = await loadBundled(temp, "provider-manifest", "src/shared/provider-manifest.ts")
  const caps = await loadBundled(temp, "capabilities", "src/shared/capabilities.ts")

  const doubaoManifest = manifest.providerManifest("doubao")
  const doubaoCaps = caps.resolveProviderCapabilities("doubao")
  assert.equal(doubaoManifest.resume.supportsResume, false)
  assert.equal(doubaoManifest.resume.supportsContinue, false)
  assert.equal(doubaoCaps.supportsNativeResume, false)
  assert.equal(doubaoCaps.supportsContinue, false)
})

test("Cross-provider permission_denials: headless collects permission_denied for non-antigravity providers", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-v023-denials-"))
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }))
  const { runHeadlessProcess } = await loadBundled(temp, "task-headless", "src/server/task-headless.ts")

  const script = path.join(temp, "fake-claude.mjs")
  await writeFile(
    script,
    `process.stdout.write(JSON.stringify({ type: "result", permission_denials: [{ tool: "Bash", command: "rm -rf /tmp/x" }] }) + "\\n");\n`,
    "utf8",
  )

  const events = []
  let savedTask = {
    id: "t-claude-deny",
    runId: "r-1",
    providerId: "claude",
    providerName: "Claude",
    title: "deny test",
    prompt: "test",
    mode: "read",
    model: "",
    status: "running",
    createdAt: new Date().toISOString(),
    events,
  }
  const fakeStore = {
    paths: { data: temp, logs: temp, tasks: temp, tmp: temp },
    config: { providers: {}, watchdog: {} },
    health: {},
    appendEvent(_id, ev) {
      const next = { ...ev, seq: events.length + 1, at: new Date().toISOString() }
      events.push(next)
      return next
    },
    async updateTask(_id, mutator) {
      mutator(savedTask)
      return savedTask
    },
    getTask() {
      return savedTask
    },
    updateTaskUsageDebounced() {},
    appendWatchdogSignal: async () => undefined,
    recomputeRunStatus() {},
    async flushTask() {},
  }
  const fakeHealth = {
    markAntigravitySandboxUnavailable() {},
    async probeProvider() {},
  }
  const fakeAdapter = {
    outputFormat: "ndjson",
    parseLine(line, state) {
      const obj = JSON.parse(line)
      state.sawResult = true
      return obj.permission_denials.map((d) => ({
        type: "status",
        role: "system",
        text: `permission denied: ${d.tool}`,
        data: { kind: "permission_denied", tool: d.tool, command: d.command, source: "result" },
      }))
    },
  }
  const runtime = { pendingApprovals: [], cancelRequested: false }

  await runHeadlessProcess({
    store: fakeStore,
    health: fakeHealth,
    task: savedTask,
    runtime,
    adapter: fakeAdapter,
    spec: { file: process.execPath, args: [script], shim: false },
    cwd: temp,
    stdin: undefined,
    keepStdinOpen: false,
    unrestricted: false,
    opencodeContextEnv: {},
    finalizeInterrupted: async () => undefined,
    finalizeCancelled: async () => undefined,
  })

  assert.equal(savedTask.status, "failed")
  assert.ok(Array.isArray(savedTask.permissionDenials) && savedTask.permissionDenials.length === 1)
  assert.equal(savedTask.permissionDenials[0].tool, "Bash")
  assert.equal(savedTask.permissionDenials[0].target, "rm -rf /tmp/x")
  assert.equal(savedTask.permissionDenials[0].source, "result")
})

test("F09: team-context truncation never cuts named or numeric HTML/XML entities in half", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-v023-f09-"))
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }))
  const ctx = await loadBundled(temp, "team-context", "src/shared/team-context.ts")

  const baseTasks = (summary) => [
    {
      id: "t1",
      providerId: "qoder",
      providerName: "Qoder",
      title: "entity",
      status: "succeeded",
      sessionId: "s1",
      result: summary,
    },
  ]

  for (const entity of ["&#123;", "&#x1F;", "&#X1F600;", "&lt;"]) {
    // Repeat entity so truncation hits inside an entity across a small budget sweep.
    const summary = entity.repeat(80)
    for (let maxChars = 240; maxChars <= 300; maxChars += 1) {
      const block = ctx.buildTeamContext({
        scope: "current_session",
        sessionId: "s1",
        tasks: baseTasks(summary),
        maxChars,
        maxTokens: 2000,
      })
      if (!block.truncated) continue
      const beforeMarker = block.text.split("\n…[context truncated]")[0]
      assert.equal(
        /&(?:#[xX][0-9A-Fa-f]*|#\d*|[A-Za-z]+)$/.test(beforeMarker),
        false,
        `truncated text ended with partial entity for ${entity} @ maxChars=${maxChars}: ${beforeMarker.slice(-24)}`,
      )
    }
  }
})

test("P0-6: capabilityVerified, effectiveUsageStatus, synthesized fixture honesty, and health drift hint", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-v023-p06-"))
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }))
  const manifest = await loadBundled(temp, "provider-manifest", "src/shared/provider-manifest.ts")
  const health = await loadBundled(temp, "health", "src/server/health.ts")

  // Captured providers
  for (const id of ["qoder", "codebuddy", "opencode", "doubao"]) {
    const entry = manifest.providerManifest(id)
    assert.equal(entry.capabilityVerified, "captured", id)
    assert.ok(entry.fixtureAnchor, id)
  }
  // Uncaptured providers stay honestly unverified and forced to unreported usage.
  for (const id of ["claude", "codex", "qwen", "kimi", "cline"]) {
    const entry = manifest.providerManifest(id)
    assert.equal(entry.capabilityVerified, "unverified", id)
    assert.equal(manifest.effectiveUsageStatus(entry), "unreported", id)
  }
  assert.equal(manifest.effectiveUsageStatus(manifest.providerManifest("qoder")), "reported")
  assert.equal(manifest.effectiveUsageStatus(manifest.providerManifest("doubao")), "unreported")
  assert.equal(manifest.effectiveUsageStatus(manifest.providerManifest("antigravity")), "unreported")

  // Protocol fixture README honestly labels synthesized fixtures.
  const readme = JSON.parse(await readFile(path.join(root, "tests/fixtures/protocol/README.json"), "utf8"))
  assert.equal(readme.origin, "synthesized-schema-derived")
  assert.equal(readme.liveCaptured, false)
  for (const id of ["claude", "codex", "antigravity"]) {
    const raw = await readFile(path.join(root, "tests/fixtures/protocol", `${id}.jsonl`), "utf8")
    const lines = raw.trim().split(/\r?\n/).map((line) => JSON.parse(line))
    assert.ok(lines.length >= 5, `${id}.jsonl should cover protocol events`)
    assert.ok(lines.every((item) => item._fixture === "synthesized-schema-derived"))
    assert.ok(readme.providers[id].covers.includes("permission_denials"))
    assert.ok(readme.providers[id].covers.includes("usage"))
  }

  // Health drift detection is read-only and normalizes leading "v".
  assert.equal(health.computeProtocolDrift("opencode", "2.4.5").status, "aligned")
  assert.equal(health.computeProtocolDrift("opencode", "v2.4.5").status, "aligned")
  const drifted = health.computeProtocolDrift("qoder", "1.2.0")
  assert.equal(drifted.status, "drift")
  assert.equal(drifted.fixtureAnchor, "1.1.112")
  assert.equal(drifted.detectedVersion, "1.2.0")
  assert.equal(health.computeProtocolDrift("claude", "2.0.0").status, "unverified")
})
