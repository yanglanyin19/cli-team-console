/**
 * v0.29.0 roadmap regression gates (covers 0.29 core + merged 0.30 pillars + agy 1.6.4 fixes).
 */
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

async function loadBundle(t, name, entry) {
  const temp = await mkdtemp(path.join(os.tmpdir(), `ctc-v029-${name}-`))
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))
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

test("F1: hasConcurrentSameSession only blocks non-empty shared providerSessionId", async (t) => {
  const mod = await loadBundle(t, "scheduler", "src/server/task-scheduler.ts")
  const tasks = [
    { id: "t1", providerId: "opencode", cwd: root, status: "running", providerSessionId: "ses_aaa" },
    { id: "t2", providerId: "opencode", cwd: root, status: "running", providerSessionId: "ses_bbb" },
    { id: "t3", providerId: "opencode", cwd: root, status: "running", providerSessionId: "" },
  ]
  const store = {
    getTask: (id) => tasks.find((x) => x.id === id),
    listTasks: () => tasks,
  }
  const active = new Set(["t1", "t2"])
  assert.equal(mod.hasConcurrentSameSession(store, active, tasks[1], "ses_bbb"), false, "different sessionIds must stay native")
  assert.equal(mod.hasConcurrentSameSession(store, active, tasks[1], "ses_aaa"), true, "shared non-empty sessionId must block")
  assert.equal(mod.hasConcurrentSameSession(store, active, tasks[2], ""), false, "two empty sessionIds must not collide")
})

test("F2: findProjectConfigRoot & discoverProviderModels overlay project models without exposing secrets", async (t) => {
  const modelsMod = await loadBundle(t, "models-f2", "src/server/models.ts")
  const base = await mkdtemp(path.join(os.tmpdir(), "ctc-v029-f2-"))
  t.after(() => rm(base, { recursive: true, force: true }))
  const sub = path.join(base, "packages", "app")
  await mkdir(path.join(base, ".git"), { recursive: true })
  await mkdir(sub, { recursive: true })
  const secretToken = "sk-SHOULD_NEVER_LEAK_123456"
  await writeFile(
    path.join(base, "opencode.jsonc"),
    `{
      // project comment
      "providers": {
        "local": {
          "options": { "apiKey": "${secretToken}" },
          "models": {
            "qwen3-coder": { "name": "Local Qwen3", "limit": { "context": 65536 } }
          }
        }
      }
    }`,
  )
  const found = await modelsMod.findProjectConfigRoot("opencode", sub)
  assert.ok(found, "should walk up from subdir to git root")
  assert.ok(found.files.some((f) => f.endsWith("opencode.jsonc")))

  const provider = {
    id: "opencode",
    name: "OpenCode",
    executable: "nonexistent-opencode-bin-for-test",
    enabled: true,
    model: "",
    color: "#fff",
    installUrl: "",
    homepageUrl: "",
    updateUrl: "",
    commands: { version: [], auth: [], update: [] },
  }
  const discovered = await modelsMod.discoverProviderModels(provider, { cwd: sub, homeDir: base, skipRealtime: true })
  assert.ok(discovered.models.some((m) => m.id === "local/qwen3-coder"))
  assert.equal(JSON.stringify(discovered).includes(secretToken), false, "must never leak apiKey from project config")
})

test("F3: CodeBuddy dual ID compatibility maps unprefixed alias to custom-local cliArgId", async (t) => {
  const modelsMod = await loadBundle(t, "models-f3", "src/server/models.ts")
  const provider = { id: "codebuddy", name: "CodeBuddy", executable: "codebuddy", enabled: true, model: "", color: "#fff", installUrl: "", homepageUrl: "", updateUrl: "", commands: { version: [], auth: [], update: [] } }
  const discovery = {
    providerId: "codebuddy",
    models: [{ id: "custom-local:my-qwen", cliArgId: "custom-local:my-qwen", aliases: ["my-qwen"], source: ".codebuddy/models.json", origin: "user" }],
  }
  assert.equal(modelsMod.resolveCliModelArg(provider, "my-qwen", discovery), "custom-local:my-qwen")
  assert.equal(modelsMod.resolveCliModelArg(provider, "custom-local:my-qwen", discovery), "custom-local:my-qwen")
  assert.equal(modelsMod.resolveCliModelArg(provider, "glm-5.4", discovery), "glm-5.4")
})

test("F6: normalizeCustomModels rejects flag injection, whitespace, and control chars", async (t) => {
  const cfgMod = await loadBundle(t, "config-f6", "src/server/config.ts")
  const result = cfgMod.normalizeCustomModels([
    "my-relay/qwen3",
    "my-relay/qwen3",
    "-bad-flag",
    "--danger",
    "has space",
    "ctrl\u0007char",
    "  valid-model  ",
    "",
  ])
  assert.deepEqual(result, ["my-relay/qwen3", "valid-model"])
})

test("F7: buildOpenCodeConfigInjection branches singular provider (<2.5.1) vs plural providers (>=2.5.1)", async (t) => {
  const modelsMod = await loadBundle(t, "models-f7", "src/server/models.ts")
  const v1 = JSON.parse(modelsMod.buildOpenCodeConfigInjection({ model: "local/qwen", contextMax: 65536, providerVersion: "1.19.6" }).OPENCODE_CONFIG_CONTENT)
  assert.equal(v1.provider?.local?.models?.qwen?.limit?.context, 65536)
  assert.equal(v1.providers, undefined)

  const v2 = JSON.parse(modelsMod.buildOpenCodeConfigInjection({ model: "local/qwen", contextMax: 65536, providerVersion: "2.6.7" }).OPENCODE_CONFIG_CONTENT)
  assert.equal(v2.providers?.local?.models?.qwen?.limit?.context, 65536)
  assert.equal(v2.provider, undefined)

  const unknown = JSON.parse(modelsMod.buildOpenCodeConfigInjection({ model: "local/qwen", contextMax: 65536 }).OPENCODE_CONFIG_CONTENT)
  assert.equal(unknown.providers?.local?.models?.qwen?.limit?.context, 65536)
})

test("ACP fail-closed, opencode acp args, and 4 converged switches", async (t) => {
  const acpMod = await loadBundle(t, "acp", "src/server/acp-runner.ts")
  const featMod = await loadBundle(t, "features", "src/shared/features.ts")
  assert.deepEqual(acpMod.buildAcpArgs({ providerProfile: "opencode" }), ["acp"])
  assert.equal(typeof acpMod.AcpModelUnavailableError, "function")
  assert.equal(featMod.FEATURE_SWITCHES.length, 4)
  assert.equal(featMod.featureSwitch("opencodeAcpTransport").defaultEnabled, false)
})

test("agy 1.6.4: harmless warning stripping restores OD-11 and transient EOF allows single retry", async (t) => {
  const retryMod = await loadBundle(t, "retry", "src/server/task-headless-retry.ts")
  const harmless = "warning: --mode plan has no effect while slash command expansion is disabled.\n"
  assert.equal(retryMod.stripHarmlessAgyStderrWarnings(harmless), "")
  assert.equal(retryMod.shouldRetryAntigravityEmptyExit1({
    providerId: "antigravity",
    argRetryEnabled: true,
    allowAgyEmptyRetry: true,
    exitCode: 1,
    hadSideEffects: false,
    permissionDenied: false,
    stderrText: harmless,
    hasResultText: false,
  }), true, "harmless warning must not block OD-11 --no-server retry")
  assert.equal(retryMod.shouldRetryAntigravityEmptyExit1({
    providerId: "antigravity",
    argRetryEnabled: true,
    allowAgyEmptyRetry: true,
    exitCode: 1,
    hadSideEffects: false,
    permissionDenied: false,
    stderrText: `${harmless}real fatal stderr`,
    hasResultText: false,
  }), false, "real stderr must still block OD-11 retry")

  assert.equal(retryMod.shouldRetryAntigravityTransientEof({
    providerId: "antigravity",
    argRetryEnabled: true,
    allowAgyEmptyRetry: true,
    failed: true,
    hadSideEffects: false,
    permissionDenied: false,
    hasResultText: false,
    failureText: 'ERROR: Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF',
  }), true)
  assert.equal(retryMod.shouldRetryAntigravityTransientEof({
    providerId: "antigravity",
    argRetryEnabled: true,
    allowAgyEmptyRetry: true,
    failed: true,
    hadSideEffects: true,
    permissionDenied: false,
    hasResultText: false,
    failureText: "loadCodeAssist: EOF",
  }), false, "side effects must block transient EOF retry")
})

test("evidenceTierOf, explicit skills fail-closed, and zero-innerHTML markdown guard", async (t) => {
  const manifestMod = await loadBundle(t, "manifest", "src/shared/provider-manifest.ts")
  assert.equal(manifestMod.evidenceTierOf("opencode"), "live_verified")
  assert.equal(manifestMod.evidenceTierOf("antigravity"), "mock_only")
  assert.equal(manifestMod.evidenceTierOf("unknown-cli"), "unverified")

  const skillsMod = await loadBundle(t, "skills", "src/server/skills.ts")
  await assert.rejects(
    () => skillsMod.resolveSelectedSkills({ skillIds: ["nonexistent-skill-id"] }, { trustedSkillDirectories: [], providers: {} }, [root]),
    /技能|未找到|unknown|not found/i,
    "explicit unknown skill must remain fail-closed",
  )

  // Directory scan: every markdown*.ts renderer module under src/ui/components/
  // (not just markdown.ts) must stay free of HTML-string injection sinks.
  const componentsDir = path.join(root, "src/ui/components")
  const markdownFiles = (await readdir(componentsDir)).filter((name) => /^markdown.*\.ts$/i.test(name)).sort()
  assert.ok(markdownFiles.includes("markdown.ts"), "markdown.ts renderer must exist under src/ui/components/")
  for (const file of markdownFiles) {
    const mdSrc = (await readFile(path.join(componentsDir, file), "utf8"))
      .replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, "")
    assert.equal(
      /innerHTML|outerHTML|insertAdjacentHTML|\beval\(/.test(mdSrc),
      false,
      `${file} renderer must never use innerHTML/outerHTML/insertAdjacentHTML/eval`,
    )
  }
})

test("P1-1: startup_args retry path passes expectedSessionId for drift protection", async () => {
  const src = await readFile(path.join(root, "src/server/task-execution.ts"), "utf8")
  const matches = [...src.matchAll(/runHeadlessProcess\(\{[\s\S]*?\n\s*\}\)/g)]
  assert.ok(matches.length >= 4, `expected >=4 runHeadlessProcess calls, got ${matches.length}`)
  for (const [idx, m] of matches.entries()) {
    assert.ok(m[0].includes("expectedSessionId"), `runHeadlessProcess call #${idx + 1} must pass expectedSessionId`)
  }
})

test("P1-2: store-codec normalizeTask preserves executionReceipt and driftedSessionId", async (t) => {
  const codec = await loadBundle(t, "store-codec", "src/server/store-codec.ts")
  const raw = {
    id: "t-codec",
    runId: "r-codec",
    providerId: "opencode",
    title: "codec roundtrip",
    prompt: "hello",
    cwd: root,
    status: "succeeded",
    providerSessionId: "ses_orig",
    driftedSessionId: "ses_new",
    executionReceipt: {
      requestedModel: "local/a",
      effectiveModel: "local/a",
      transport: "acp",
      resumeMode: "native",
      sessionDrifted: true,
      expectedSessionId: "ses_orig",
      actualSessionId: "ses_new",
      degradedReasons: ["effort omitted"],
      updatedAt: "2026-12-29T00:00:00.000Z",
    },
  }
  const normalized = codec.normalizeTask(raw)
  assert.equal(normalized.providerSessionId, "ses_orig")
  assert.equal(normalized.driftedSessionId, "ses_new")
  assert.equal(normalized.executionReceipt?.transport, "acp")
  assert.equal(normalized.executionReceipt?.resumeMode, "native")
  assert.equal(normalized.executionReceipt?.sessionDrifted, true)
  assert.deepEqual(normalized.executionReceipt?.degradedReasons, ["effort omitted"])

  const badReceipt = codec.normalizeTask({ ...raw, executionReceipt: { transport: "invalid", resumeMode: "native" } })
  assert.equal(badReceipt.executionReceipt, undefined, "invalid transport enum must be dropped")
})

test("P1-4: F2 overlay respects skipRealtime and cachedOnly even with a real executable", async (t) => {
  const modelsMod = await loadBundle(t, "models-p14", "src/server/models.ts")
  const base = await mkdtemp(path.join(os.tmpdir(), "ctc-v029-p14-"))
  t.after(() => rm(base, { recursive: true, force: true }))
  await mkdir(path.join(base, ".git"), { recursive: true })
  await writeFile(
    path.join(base, "opencode.json"),
    JSON.stringify({ providers: { local: { models: { "proj-m": { name: "Proj M" } } } } }),
  )
  const countFile = path.join(base, "spawn-count.txt")
  const shimScript = path.join(base, "fake-opencode.mjs")
  await writeFile(
    shimScript,
    `import { appendFileSync } from "node:fs"\nappendFileSync(${JSON.stringify(countFile)}, "1\\n")\nconsole.log("local/live-m\\n")\n`,
  )
  const binDir = path.join(base, "bin")
  await mkdir(binDir, { recursive: true })
  if (process.platform === "win32") {
    await writeFile(path.join(binDir, "fake-opencode.cmd"), `@echo off\r\n"${process.execPath}" "${shimScript}" %*\r\n`)
  } else {
    const sh = path.join(binDir, "fake-opencode")
    await writeFile(sh, `#!/bin/sh\n"${process.execPath}" "${shimScript}" "$@"\n`)
  }
  const provider = {
    id: "opencode",
    name: "OpenCode",
    executable: "fake-opencode",
    enabled: true,
    model: "",
    color: "#fff",
    installUrl: "",
    homepageUrl: "",
    updateUrl: "",
    commands: { version: ["--version"], auth: [], update: [], models: ["models"] },
  }
  const prevPath = process.env.PATH
  process.env.PATH = `${binDir}${path.delimiter}${prevPath ?? ""}`
  try {
    const skipped = await modelsMod.discoverProviderModels(provider, { cwd: base, homeDir: base, skipRealtime: true })
    assert.ok(skipped.models.some((m) => m.id === "local/proj-m"))
    const cached = await modelsMod.discoverProviderModels(provider, { cwd: base, homeDir: base, cachedOnly: true })
    assert.ok(cached.models.some((m) => m.id === "local/proj-m"))
    assert.equal(cached.stale, true, "cachedOnly with uncached realtime command should report stale")
    await assert.rejects(() => readFile(countFile, "utf8"), /ENOENT/, "skipRealtime/cachedOnly must spawn 0 times")
  } finally {
    process.env.PATH = prevPath
  }
})

test("P1-3 & P2: ACP applySessionPreferences throws AcpModelUnavailableError and ANSI agy warning strips cleanly", async (t) => {
  const acpMod = await loadBundle(t, "acp-beh", "src/server/acp-runner.ts")
  const runner = acpMod.AcpSessionRunner.create({
    providerProfile: "opencode",
    executable: "opencode",
    cwd: root,
    mode: "read",
  })
  await assert.rejects(
    () => runner.applySessionPreferences({ sessionId: "s1", availableModelIds: ["m1", "m2"] }, { model: "missing-model" }),
    (err) => err instanceof acpMod.AcpModelUnavailableError,
    "missing explicit model must throw AcpModelUnavailableError instead of silently using default",
  )

  const retryMod = await loadBundle(t, "retry-ansi", "src/server/task-headless-retry.ts")
  const ansiWarn = "\x1b[33mwarning: --mode plan has no effect while slash command expansion is disabled.\x1b[0m\n"
  assert.equal(retryMod.stripHarmlessAgyStderrWarnings(ansiWarn), "")
})
