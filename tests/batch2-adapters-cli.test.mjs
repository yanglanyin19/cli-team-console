/**
 * 0.22.0 Batch 2 (S2-2) adapter split, CLI adaptation fixes and usage fixtures.
 *
 * Covers:
 * - provider-manifest pure data (resume/prompt/env/usage policy)
 * - V20 no -c/--continue fallback without a valid providerSessionId
 * - V21 `--` delimiter before positional prompts (codex/opencode/qwen/codebuddy/custom)
 * - V22 case-insensitive QODER_* host env stripping across providers/health/ACP/WSL
 * - V23 OpenCode `#variant` effort degradation + widened arg-error patterns
 * - V24 single-arg / total-argv guards on Windows, POSIX and WSL paths
 * - N1 CodeBuddy plugin-dir prompt delivery (no empty_output_exit_zero)
 * - V30 all nine 0.21 switches off restores 0.20 default behavior gates
 * - V32/V33 package-driven ACP version, Claude plugin version, Antigravity MCP paths
 * - tests/fixtures/usage sanitized real-machine captures
 */
import assert from "node:assert/strict"
import { readFile, readdir, writeFile } from "node:fs/promises"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
let tmpDir
const mods = {}

function providerStub(id, extra = {}) {
  return {
    id,
    name: id,
    executable: id,
    enabled: true,
    model: "",
    color: "#22c55e",
    installUrl: "",
    homepageUrl: "",
    updateUrl: "",
    commands: { version: [], auth: [], install: [], update: [], checkUpdate: [], quota: [] },
    ...extra,
  }
}

async function bundle(name, entry) {
  const outfile = path.join(tmpDir, `${name}.mjs`)
  await build({
    entryPoints: [path.join(root, entry)],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    sourcemap: false,
    logLevel: "error",
  })
  return import(pathToFileURL(outfile).href)
}

test.before(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), "ctc-batch2-adapters-"))
  mods.adapters = await bundle("adapters", "src/server/adapters.ts")
  mods.manifest = await bundle("manifest", "src/shared/provider-manifest.ts")
  mods.cliEnv = await bundle("cli-env", "src/server/cli-env.ts")
  mods.process = await bundle("process", "src/server/process.ts")
  mods.wsl = await bundle("wsl", "src/server/wsl.ts")
  mods.capabilities = await bundle("capabilities", "src/shared/capabilities.ts")
  mods.features = await bundle("features", "src/shared/features.ts")
  mods.serverFeatures = await bundle("server-features", "src/server/features.ts")
  mods.watchdog = await bundle("watchdog", "src/server/watchdog.ts")
  mods.tools = await bundle("tools", "src/server/tools.ts")
  mods.store = await bundle("store", "src/server/store.ts")
  mods.health = await bundle("health", "src/server/health.ts")
  mods.taskHeadless = await bundle("task-headless", "src/server/task-headless.ts")
  mods.paths = await bundle("paths", "src/server/paths.ts")
})

test.after(async () => {
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
})

// ---- manifest --------------------------------------------------------------

test("provider-manifest exposes resume/prompt/env/usage policy as pure data", () => {
  const manifest = mods.manifest
  assert.ok(manifest.PROVIDER_MANIFEST.qoder)
  assert.deepEqual([...manifest.HOST_ENV_STRIP_KEYS].sort(), [
    "QODERCLI_RUNTIME_PACKAGING",
    "QODER_CONFIG_DIR",
    "QODER_NODE_RUNTIME",
    "QODER_PLUGIN_ROOT",
  ])
  assert.ok(manifest.HOST_ENV_STRIP_PREFIXES.includes("QODER_"))
  assert.ok(manifest.HOST_ENV_STRIP_PREFIXES.includes("QODERCLI_"))
  for (const id of ["codex", "opencode", "qwen", "codebuddy", "custom"]) {
    const entry = id === "custom" ? manifest.CUSTOM_PROVIDER_MANIFEST : manifest.PROVIDER_MANIFEST[id]
    assert.equal(entry.prompt.positionalDelimiter, true, id)
  }
  for (const id of ["qoder", "codebuddy", "opencode", "doubao"]) {
    assert.ok(manifest.PROVIDER_MANIFEST[id], id)
  }
  assert.equal(manifest.PROVIDER_MANIFEST.doubao.usage.reported, false)
  assert.equal(manifest.PROVIDER_MANIFEST.qoder.usage.reported, true)
  assert.equal(manifest.PROVIDER_MANIFEST.codebuddy.usage.reported, true)
  assert.equal(manifest.PROVIDER_MANIFEST.opencode.usage.reported, true)
  // Pure argv bounds helper rejects NUL and overlong total argv.
  assert.throws(() => manifest.assertArgvBounds(["a\u0000b"], "test"), /NUL/)
  assert.throws(() => manifest.assertArgvBounds(["x".repeat(20_001)], "test"), /单个命令行参数过长/)
  assert.throws(() => manifest.assertArgvBounds(Array.from({ length: 20 }, () => "y".repeat(10_000)), "test"), /命令行总长度过长/)
  assert.doesNotThrow(() => manifest.assertArgvBounds(["ok", "--"], "test"))
})

// ---- V20 -------------------------------------------------------------------

test("V20: builders never fall back to -c/--continue without a valid session id", () => {
  const { adapterFor } = mods.adapters
  const cases = [
    ["qoder", ["-c"]],
    ["codebuddy", ["-c"]],
    ["opencode", ["--continue"]],
    ["qwen", ["--continue"]],
    ["antigravity", ["-c"]],
  ]
  for (const [id, forbidden] of cases) {
    const adapter = adapterFor(providerStub(id))
    const inv = adapter.build({
      provider: providerStub(id),
      prompt: "-leading prompt",
      mode: "read",
      model: "",
      preferContinue: true,
      addDirs: [],
      pluginDirs: [],
    })
    assert.equal(inv.resumeMode, "none", id)
    for (const flag of forbidden) assert.equal(inv.args.includes(flag), false, `${id} must not emit ${flag}`)
    // Whitespace-only session ids are not valid either.
    const blank = adapter.build({
      provider: providerStub(id),
      prompt: "p",
      mode: "read",
      model: "",
      resumeSessionId: "   \t ",
      preferContinue: true,
      addDirs: [],
      pluginDirs: [],
    })
    assert.equal(blank.resumeMode, "none", `${id} blank session`)
    for (const flag of forbidden) assert.equal(blank.args.includes(flag), false, `${id} blank must not emit ${flag}`)
    // Valid session ids still use native resume flags.
    const resumed = adapter.build({
      provider: providerStub(id),
      prompt: "p",
      mode: "read",
      model: "",
      resumeSessionId: "sess-valid-1",
      addDirs: [],
      pluginDirs: [],
    })
    assert.equal(resumed.resumeMode, "native", id)
    assert.ok(resumed.args.includes("sess-valid-1"), `${id} resume id missing`)
  }
})

// ---- V21 -------------------------------------------------------------------

test("V21: positional prompt CLIs insert -- immediately before the prompt", () => {
  const { adapterFor } = mods.adapters
  const cases = [
    ["codex", providerStub("codex")],
    ["opencode", providerStub("opencode")],
    ["qwen", providerStub("qwen")],
    ["codebuddy", providerStub("codebuddy")],
    ["minimax", providerStub("minimax")],
    ["mimo", providerStub("mimo")],
    ["droid", providerStub("droid")],
    ["cline", providerStub("cline")],
    [
      "custom",
      providerStub("custom-cli", {
        custom: {
          name: "Custom",
          executable: "custom",
          args: ["--flag"],
          promptMode: "arg",
          outputFormat: "ndjson",
          color: "#123456",
        },
      }),
    ],
  ]
  for (const [id, provider] of cases) {
    const prompt = "--help-looking prompt"
    const inv = adapterFor(provider).build({
      provider,
      prompt,
      mode: "read",
      model: "",
      addDirs: [],
      pluginDirs: [],
    })
    const index = inv.args.lastIndexOf(prompt)
    assert.equal(index, inv.args.length - 1, `${id}: prompt must be last`)
    assert.equal(inv.args[index - 1], "--", `${id}: -- must precede prompt`)
  }
  // Custom stdin prompts are not positional and must not gain a stray delimiter.
  const stdinProvider = providerStub("custom-stdin", {
    custom: {
      name: "Custom stdin",
      executable: "custom",
      args: [],
      promptMode: "stdin",
      outputFormat: "text",
      color: "#123456",
    },
  })
  const stdinInv = adapterFor(stdinProvider).build({
    provider: stdinProvider,
    prompt: "hello",
    mode: "read",
    model: "",
    addDirs: [],
    pluginDirs: [],
  })
  assert.equal(stdinInv.stdin, "hello")
  assert.equal(stdinInv.args.includes("--"), false)
})

// ---- N1 --------------------------------------------------------------------

test("N1/V21: CodeBuddy plugin-dir never swallows the prompt", () => {
  const { adapterFor } = mods.adapters
  const provider = providerStub("codebuddy")
  const inv = adapterFor(provider).build({
    provider,
    prompt: "review this repo",
    mode: "edit",
    model: "",
    addDirs: [],
    pluginDirs: ["C:/data/bundles/t1/codebuddy-plugin"],
  })
  const promptIndex = inv.args.lastIndexOf("review this repo")
  assert.equal(promptIndex, inv.args.length - 1)
  assert.equal(inv.args[promptIndex - 1], "--", "prompt must follow -- so variadic --plugin-dir cannot consume it")
  const pluginIndex = inv.args.indexOf("--plugin-dir")
  assert.ok(pluginIndex >= 0 && pluginIndex < promptIndex)
  assert.equal(inv.args[pluginIndex + 1], "C:/data/bundles/t1/codebuddy-plugin")
  assert.equal(inv.args.includes("-c"), false)

  // Optional real-machine verification (opt-in; requires logged-in codebuddy).
  // Run with: CLI_TEAM_REAL_CODEBUDDY=1 node --test tests/batch2-adapters-cli.test.mjs
  if (process.env.CLI_TEAM_REAL_CODEBUDDY === "1") {
    // handled by the dedicated test below
  }
})

test("N1 real-machine check: codebuddy with a plugin-dir plus -- returns non-empty output", { skip: process.env.CLI_TEAM_REAL_CODEBUDDY !== "1" }, async () => {
  const { spawn } = await import("node:child_process")
  const { mkdir, writeFile } = await import("node:fs/promises")
  const dir = await mkdtemp(path.join(os.tmpdir(), "ctc-cb-real-"))
  try {
    await mkdir(path.join(dir, "plugin", ".codebuddy-plugin"), { recursive: true })
    await mkdir(path.join(dir, "plugin", "skills", "review-code"), { recursive: true })
    await writeFile(
      path.join(dir, "plugin", ".codebuddy-plugin", "plugin.json"),
      JSON.stringify({ name: "cli-team-task-real", version: "0.12.1", description: "test" }),
    )
    await writeFile(
      path.join(dir, "plugin", "skills", "review-code", "SKILL.md"),
      "---\nname: review-code\ndescription: review code\n---\n\nReview the code.\n",
    )
    const provider = providerStub("codebuddy")
    const inv = mods.adapters.adapterFor(provider).build({
      provider,
      prompt: "reply with exactly OK",
      mode: "read",
      model: "",
      addDirs: [],
      pluginDirs: [path.join(dir, "plugin")],
    })
    const spec = await mods.process.buildSpawnSpec(provider.executable, inv.args)
    const output = await new Promise((resolve, reject) => {
      const child = spawn(spec.file, spec.args, { cwd: dir, shell: false, windowsHide: true })
      let stdout = ""
      let stderr = ""
      const timer = setTimeout(() => { child.kill(); reject(new Error("codebuddy timed out")) }, 90_000)
      child.stdout.on("data", (chunk) => { stdout += chunk })
      child.stderr.on("data", (chunk) => { stderr += chunk })
      child.on("error", (error) => { clearTimeout(timer); reject(error) })
      child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }) })
    })
    assert.equal(output.code, 0, output.stderr)
    assert.match(output.stdout, /"result":"[^"]+"/)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }).catch(() => undefined)
  }
})

// ---- V22 -------------------------------------------------------------------

test("V22: QODER_* host env is stripped case-insensitively for every provider, ACP and WSL", async () => {
  const base = {
    PATH: "p",
    KEEP: "keep",
    QODER_CONFIG_DIR: "a",
    QODER_AGENT_SDK_DAEMON: "b",
    QODER_SDK_AUTH_PAYLOAD_FILE: "c",
    QODERCLI_RUNTIME_PACKAGING: "d",
    qoder_config_dir: "low",
    QoderCli_Runtime_Packaging: "mix",
    qoder_sdk_future: "low2",
  }
  for (const id of ["qoder", "opencode", "codebuddy", "antigravity", "doubao", "custom"]) {
    const env = mods.cliEnv.providerSpawnEnv(id, base)
    assert.deepEqual(env, { PATH: "p", KEEP: "keep" }, id)
  }
  // Caller object is not mutated.
  assert.equal(base.QODER_CONFIG_DIR, "a")
  const wslHost = mods.wsl.buildWslHostEnv({ ...base, SECRET_TOKEN: "kept" })
  assert.equal("QODER_CONFIG_DIR" in wslHost, false)
  assert.equal("qoder_sdk_future" in wslHost, false)
  assert.equal(wslHost.KEEP, "keep")
  // ACP runner and health probes must use providerSpawnEnv at their spawn sites.
  const acpSource = await readFile(path.join(root, "src/server/acp-runner.ts"), "utf8")
  assert.match(acpSource, /env:\s*providerSpawnEnv\(/)
  const healthSource = await readFile(path.join(root, "src/server/health.ts"), "utf8")
  const healthSpawns = healthSource.match(/providerSpawnEnv\(/g) ?? []
  assert.ok(healthSpawns.length >= 5, `health.ts must shape env for all probes, got ${healthSpawns.length}`)
})

// ---- V23 -------------------------------------------------------------------

test("V23: OpenCode #variant skips effort with explicit degradedParams and widened error patterns", () => {
  const { adapterFor } = mods.adapters
  const provider = providerStub("opencode", { opencodeStandalone: true })
  const previous = process.env.CLI_TEAM_CAPABILITY_NEGOTIATION
  process.env.CLI_TEAM_CAPABILITY_NEGOTIATION = "1"
  try {
    const inv = adapterFor(provider).build({
      provider,
      prompt: "hi",
      mode: "read",
      model: "opencode/hy4#high",
      reasoningEffort: "low",
      addDirs: [],
      pluginDirs: [],
    })
    assert.equal(inv.args[inv.args.indexOf("--model") + 1], "opencode/hy4#high")
    assert.equal(inv.args.includes("--thinking"), true)
    assert.ok(inv.degradedParams && inv.degradedParams.length >= 1)
    const degradation = inv.degradedParams.find((item) => item.field === "reasoningEffort")
    assert.ok(degradation, "must record skipped effort when model already has #variant")
    assert.equal(degradation.from, "low")
    assert.equal(degradation.to, "")
    assert.match(degradation.reason, /#variant/)
  } finally {
    if (previous === undefined) delete process.env.CLI_TEAM_CAPABILITY_NEGOTIATION
    else process.env.CLI_TEAM_CAPABILITY_NEGOTIATION = previous
  }
  const isRetryable = mods.capabilities.isRetryableStartupArgError
  assert.equal(isRetryable("Error: invalid option '--thinking'"), true)
  assert.equal(isRetryable("error: model openai/x#high is not supported"), true)
  assert.equal(isRetryable("Variant unavailable for opencode/big-pickle: high"), true)
  assert.equal(isRetryable("unsupported option --standalone"), true)
  assert.equal(isRetryable("invalid option '--effort'"), true)
  assert.equal(isRetryable("429 rate limit exceeded"), false)
  assert.equal(isRetryable("authentication failed"), false)
  assert.equal(isRetryable("permission denied"), false)
})

// ---- V24 -------------------------------------------------------------------

test("V24: single-arg and total-argv bounds cover Windows, POSIX and WSL (wsl.ts <= 250 lines)", async () => {
  await assert.rejects(() => mods.process.buildSpawnSpec("node", ["x".repeat(20_001)]), /单个命令行参数过长/)
  await assert.rejects(
    () => mods.process.buildSpawnSpec("node", Array.from({ length: 20 }, () => "y".repeat(10_000))),
    /命令行总长度过长/,
  )
  await assert.rejects(() => mods.process.buildSpawnSpec("node", ["bad\u0000arg"]), /NUL/)
  assert.throws(
    () => mods.wsl.buildWslArgs("Ubuntu-24.04", "/usr/bin/node", ["x".repeat(20_001)]),
    /单个命令行参数过长/,
  )
  assert.throws(
    () => mods.wsl.buildWslArgs("Ubuntu-24.04", "/usr/bin/node", Array.from({ length: 20 }, () => "z".repeat(10_000))),
    /命令行总长度过长/,
  )
  assert.throws(() => mods.wsl.buildWslArgs("Ubuntu-24.04", "/usr/bin/node", ["bad\u0000arg"]), /NUL/)
  const wslSource = await readFile(path.join(root, "src/server/wsl.ts"), "utf8")
  const wslLines = (wslSource.replace(/\r\n/g, "\n").match(/\n/g) || []).length
  assert.ok(wslLines <= 250, `src/server/wsl.ts physical lines ${wslLines} exceed 250`)
})

// ---- V30 -------------------------------------------------------------------

test("V30: all nine 0.21 switches off restores 0.20-compatible behavior gates", async () => {
  const { LEGACY_020_ROLLBACK_SWITCHES, legacy020Compat } = mods.features
  assert.equal(LEGACY_020_ROLLBACK_SWITCHES.length, 9)
  assert.equal(legacy020Compat({}), false)
  assert.equal(legacy020Compat(Object.fromEntries(LEGACY_020_ROLLBACK_SWITCHES.map((name) => [name, false]))), true)
  assert.equal(
    legacy020Compat(Object.fromEntries(LEGACY_020_ROLLBACK_SWITCHES.map((name) => [name, name === "snapshotDiskCache"]))),
    false,
  )

  const envNames = LEGACY_020_ROLLBACK_SWITCHES.map((name) => mods.features.featureSwitch(name).env)
  const saved = Object.fromEntries(envNames.map((name) => [name, process.env[name]]))
  try {
    for (const name of envNames) process.env[name] = "0"
    assert.equal(mods.serverFeatures.legacy020CompatEnabled(), true)
    // Notify-only watchdog (0.21) reverts to the 0.20 auto-kill default.
    assert.equal(mods.watchdog.resolveWatchdogSettings(undefined).mode, "auto")
    assert.equal(mods.watchdog.createProcessWatchdog({ pid: 0 }, { idleTimeoutMs: 1000 }).noticePending(), false)
    // The new 0.21 watchdog decision tool disappears from the catalog.
    const rolledBackTools = mods.tools.toolDefinitions()
    assert.equal(rolledBackTools.some((tool) => tool.name === "team_watchdog_decision"), false)

    for (const name of envNames) process.env[name] = "1"
    assert.equal(mods.serverFeatures.legacy020CompatEnabled(), false)
    assert.equal(mods.watchdog.resolveWatchdogSettings(undefined).mode, "notify")
    assert.equal(mods.tools.toolDefinitions().some((tool) => tool.name === "team_watchdog_decision"), true)
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

// ---- V32 / V33 -------------------------------------------------------------

test("V32/V33: package-driven ACP version, plugin version and Antigravity MCP paths stay aligned", async () => {
  const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"))
  assert.equal(pkg.version, "0.23.0")
  const claudePlugin = JSON.parse(await readFile(path.join(root, "claude-code-plugin/.claude-plugin/plugin.json"), "utf8"))
  assert.equal(claudePlugin.version, pkg.version)
  const qoderPlugin = JSON.parse(await readFile(path.join(root, ".qoder-plugin/plugin.json"), "utf8"))
  const agyPlugin = JSON.parse(await readFile(path.join(root, ".antigravity-plugin/plugin.json"), "utf8"))
  assert.equal(qoderPlugin.version, pkg.version)
  assert.equal(agyPlugin.version, pkg.version)

  const acpSource = await readFile(path.join(root, "src/server/acp-runner.ts"), "utf8")
  assert.equal(acpSource.includes("0.19.5"), false, "stale hard-coded ACP client version must be gone")
  assert.match(acpSource, /package\.json/)
  assert.match(acpSource, /bundledPackageVersion\(\)/)
  assert.match(acpSource, /return "0\.23\.0"/)

  const mcpConfig = JSON.parse(await readFile(path.join(root, ".antigravity-plugin/mcp_config.json"), "utf8"))
  const server = mcpConfig.mcpServers["cli-team-console"]
  assert.deepEqual(server.args, ["${PLUGIN_ROOT}/dist/server.mjs"])
  assert.equal(server.env.CLI_TEAM_PLUGIN_ROOT, "${PLUGIN_ROOT}")
  assert.equal(server.env.CLI_TEAM_DATA_DIR, "${PLUGIN_DATA}")
  const syncSource = await readFile(path.join(root, "scripts/sync-antigravity.mjs"), "utf8")
  assert.match(syncSource, /readFile\(path\.join\(agySrc, "mcp_config\.json"\)/)
  assert.equal(syncSource.includes("${PLUGIN_ROOT}/../dist/server.mjs"), false)
  assert.equal(syncSource.includes("${PLUGIN_ROOT}/.."), false)
})

// ---- R1 usage fixtures -----------------------------------------------------

test("usage fixtures are sanitized real-machine captures with truthful reported metadata", async () => {
  const fixtureDir = path.join(root, "tests/fixtures/usage")
  const readme = JSON.parse(await readFile(path.join(fixtureDir, "README.json"), "utf8"))
  assert.deepEqual(Object.keys(readme.providers).sort(), ["codebuddy", "doubao", "opencode", "qoder"])
  const files = await readdir(fixtureDir)
  for (const provider of ["qoder", "codebuddy", "opencode", "doubao"]) {
    const meta = readme.providers[provider]
    assert.equal(meta.file, `${provider}.jsonl`)
    assert.ok(files.includes(meta.file), `${meta.file} missing`)
    assert.equal(typeof meta.reported, "boolean")
    assert.equal(mods.manifest.PROVIDER_MANIFEST[provider].usage.reported, meta.reported)
    const text = await readFile(path.join(fixtureDir, meta.file), "utf8")
    assert.ok(text.trim().length > 0, `${meta.file} empty`)
    assert.ok(text.includes("[REDACTED"), `${meta.file} must contain redaction markers`)
    assert.doesNotMatch(text, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/)
    assert.doesNotMatch(text, /[A-Za-z]:\\\\Users\\\\/)
    assert.doesNotMatch(text, /[A-Za-z]:\\Users\\/)
    assert.doesNotMatch(text, /AppData|ctc-cap-/i)
    const lines = text.split(/\r?\n/).filter((line) => line.trim())
    assert.ok(lines.length > 0)
    const parsed = lines.map((line) => JSON.parse(line))
    const hasUsageNumbers = () => {
      const walk = (value) => {
        if (!value || typeof value !== "object") return false
        if (Array.isArray(value)) return value.some(walk)
        const keys = Object.keys(value)
        if (keys.includes("input_tokens") && keys.includes("output_tokens")) return true
        if (keys.includes("input") && keys.includes("output") && keys.includes("cache")) return true
        return Object.values(value).some(walk)
      }
      return parsed.some(walk)
    }
    if (meta.reported) {
      assert.ok(hasUsageNumbers(), `${provider}: reported=true but no usage fields found in fixture`)
      assert.ok(Array.isArray(meta.fields) && meta.fields.length > 0, `${provider}: fields metadata missing`)
    } else {
      assert.equal(hasUsageNumbers(), false, `${provider}: reported=false but fixture contains usage fields`)
      assert.equal(meta.usagePath, null)
      assert.deepEqual(meta.fields, [])
    }
  }
  // Adapter parsers consume the sanitized captures without throwing.
  const qoderAdapter = mods.adapters.adapterFor(providerStub("qoder"))
  const qoderState = mods.adapters.createParseState()
  const qoderLines = (await readFile(path.join(fixtureDir, "qoder.jsonl"), "utf8")).split(/\r?\n/).filter(Boolean)
  for (const line of qoderLines) qoderAdapter.parseLine(line, qoderState)
  assert.equal(qoderState.sawResult, true)
  assert.equal(qoderState.resultText, "OK")
  assert.ok(qoderState.usage && typeof qoderState.usage === "object")
  const opencodeAdapter = mods.adapters.adapterFor(providerStub("opencode"))
  const opencodeState = mods.adapters.createParseState()
  for (const line of (await readFile(path.join(fixtureDir, "opencode.jsonl"), "utf8")).split(/\r?\n/).filter(Boolean)) {
    opencodeAdapter.parseLine(line, opencodeState)
  }
  assert.equal(opencodeState.lastAssistantText, "OK")
  assert.ok(opencodeState.usage && typeof opencodeState.usage === "object")
})

test("0.22.1: OpenCode Variant unavailable triggers deferredRetry once and duplicate error event is suppressed", async () => {
  const dataDir = await mkdtemp(path.join(tmpDir, "opencode-err-"))
  const prevData = process.env.CLI_TEAM_DATA_DIR
  process.env.CLI_TEAM_DATA_DIR = dataDir
  const paths = {
    root,
    data: dataDir,
    config: path.join(dataDir, "config.json"),
    runs: path.join(dataDir, "runs.json"),
    health: path.join(dataDir, "health.json"),
    modelsCache: path.join(dataDir, "models-cache.json"),
    tasks: path.join(dataDir, "tasks"),
    logs: path.join(dataDir, "logs"),
    worktrees: path.join(dataDir, "worktrees"),
    bundles: path.join(dataDir, "bundles"),
    assets: path.join(dataDir, "assets"),
    avatars: path.join(dataDir, "avatars"),
    auditDir: path.join(dataDir, "audit"),
    approvalAudit: path.join(dataDir, "audit", "approvals.jsonl"),
    mergeAudit: path.join(dataDir, "audit", "merges.jsonl"),
    writerLock: path.join(dataDir, "writer.lock.json"),
    tmp: path.join(dataDir, "tmp"),
  }
  await mods.paths.ensureServerDirs(paths)
  const store = new mods.store.Store(paths)
  await store.init()
  const health = new mods.health.HealthService(store)
  try {
    const script = path.join(dataDir, "fake-opencode-variant.mjs")
    await writeFile(
      script,
      "process.stdout.write(JSON.stringify({ type: 'error', error: { message: 'Variant unavailable for opencode/big-pickle: high' } }) + '\\n'); process.exit(1)\n",
      "utf8",
    )
    const adapter = mods.adapters.adapterFor(providerStub("opencode"))
    const makeTask = (id) => ({
      id,
      runId: "run-opencode-fix",
      providerId: "opencode",
      providerName: "OpenCode",
      title: id,
      prompt: "hi",
      mode: "read",
      model: "opencode/big-pickle",
      reasoningEffort: "high",
      status: "running",
      createdAt: new Date().toISOString(),
      cwd: dataDir,
      resumeMode: "none",
      skillIds: [],
      injectedSkills: [],
      events: [],
      progress: { phase: "working", label: "执行中" },
      dependsOn: [],
      executionMode: "standalone",
      attempt: 1,
    })
    const taskRetry = makeTask("task-variant-retry")
    store.runs = [{ id: "run-opencode-fix", title: "test", status: "running", createdAt: taskRetry.createdAt, taskIds: [taskRetry.id], executionMode: "standalone" }]
    await store.addTask(taskRetry)
    const firstOutcome = await mods.taskHeadless.runHeadlessProcess({
      store,
      health,
      task: taskRetry,
      runtime: { cancelRequested: false, pendingApprovals: [] },
      adapter,
      spec: { file: process.execPath, args: [script] },
      cwd: dataDir,
      stdin: undefined,
      keepStdinOpen: false,
      unrestricted: false,
      allowArgRetry: true,
      finalizeInterrupted: async () => undefined,
      finalizeCancelled: async () => undefined,
    })
    assert.equal(firstOutcome.deferredRetry, true, "Variant unavailable must trigger single deferredRetry before side effects")
    assert.match(firstOutcome.failureText, /Variant unavailable/)

    // When retry is disallowed, stream error + exit must NOT append duplicate identical error events.
    const taskDedupe = makeTask("task-error-dedupe")
    store.runs[0].taskIds.push(taskDedupe.id)
    await store.addTask(taskDedupe)
    const secondOutcome = await mods.taskHeadless.runHeadlessProcess({
      store,
      health,
      task: taskDedupe,
      runtime: { cancelRequested: false, pendingApprovals: [] },
      adapter,
      spec: { file: process.execPath, args: [script] },
      cwd: dataDir,
      stdin: undefined,
      keepStdinOpen: false,
      unrestricted: false,
      allowArgRetry: false,
      finalizeInterrupted: async () => undefined,
      finalizeCancelled: async () => undefined,
    })
    assert.equal(secondOutcome.deferredRetry, false)
    const errorEvents = store.getTask(taskDedupe.id).events.filter((event) => event.type === "error")
    assert.equal(errorEvents.length, 1, `expected single error event, got ${errorEvents.length}: ${JSON.stringify(errorEvents)}`)
  } finally {
    store.releaseWriterLock()
    if (prevData === undefined) delete process.env.CLI_TEAM_DATA_DIR
    else process.env.CLI_TEAM_DATA_DIR = prevData
  }
})
