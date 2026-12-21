import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import path from "node:path"
import { after, before, describe, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

let tmpDir
let resolveProviderCapabilities
let resolveEffortDegradation
let resolveContextDegradation
let isRetryableStartupArgError
let isQoderSdkWorkerRemoved
let normalizeConfig
let normalizeProvider
let adapterFor

async function bundleModule(entry, name) {
  const outfile = path.join(tmpDir, `${name}.mjs`)
  await build({
    entryPoints: [path.join(root, entry)],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    sourcemap: false,
  })
  return import(pathToFileURL(outfile).href)
}

function antigravityProvider() {
  return {
    id: "antigravity",
    name: "Antigravity",
    executable: "agy",
    enabled: true,
    model: "",
    color: "#4285F4",
    installUrl: "",
    homepageUrl: "",
    updateUrl: "",
    commands: {
      version: ["--version"],
      auth: ["auth"],
      update: ["update"],
    },
  }
}

function qoderProvider() {
  return {
    id: "qoder",
    name: "Qoder",
    executable: "qoder",
    enabled: true,
    model: "",
    color: "#6b7280",
    installUrl: "",
    homepageUrl: "",
    updateUrl: "",
    commands: {
      version: ["--version"],
      auth: [],
      update: [],
    },
  }
}

function opencodeProvider() {
  return {
    id: "opencode",
    name: "OpenCode",
    executable: "opencode",
    enabled: true,
    model: "",
    color: "#6b7280",
    installUrl: "",
    homepageUrl: "",
    updateUrl: "",
    commands: {
      version: ["--version"],
      auth: [],
      update: [],
    },
  }
}

function argValue(args, flag) {
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : undefined
}

before(async () => {
  // 把 TS 源码打包到 worktree 内的临时目录，避免污染 dist/ 也避开系统临时目录的写权限限制
  tmpDir = await mkdtemp(path.join(root, "tests", ".tmp-capabilities-matrix-"))
  const capabilities = await bundleModule("src/shared/capabilities.ts", "capabilities")
  resolveProviderCapabilities = capabilities.resolveProviderCapabilities
  resolveEffortDegradation = capabilities.resolveEffortDegradation
  resolveContextDegradation = capabilities.resolveContextDegradation
  isRetryableStartupArgError = capabilities.isRetryableStartupArgError
  isQoderSdkWorkerRemoved = capabilities.isQoderSdkWorkerRemoved
  const config = await bundleModule("src/server/config.ts", "config")
  normalizeConfig = config.normalizeConfig
  normalizeProvider = config.normalizeProvider
  const adapters = await bundleModule("src/server/adapters.ts", "adapters")
  adapterFor = adapters.adapterFor
})

after(async () => {
  if (tmpDir) {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

describe("能力矩阵 resolveProviderCapabilities", () => {
  test("antigravity 不含 minimal，只有 low 起的档位", () => {
    const spec = resolveProviderCapabilities("antigravity", "1.5.25")
    assert.deepEqual([...spec.reasoningEfforts], ["low", "medium", "high", "xhigh", "max"])
    assert.deepEqual([...spec.contextWindows], [])
    assert.equal(spec.supportsNativeResume, true)
    assert.equal(spec.supportsContinue, true)
    assert.equal(spec.version, "1.5.25")
  })

  test("codebuddy 与 qoder 支持全量 effort；qoder 上下文窗口为纯正整数", () => {
    const full = ["minimal", "low", "medium", "high", "xhigh", "max"]
    for (const id of ["codebuddy", "qoder"]) {
      const spec = resolveProviderCapabilities(id)
      assert.deepEqual([...spec.reasoningEfforts], full, id)
      assert.equal(spec.supportsNativeResume, true, id)
      assert.equal(spec.supportsContinue, true, id)
    }
    assert.deepEqual([...resolveProviderCapabilities("codebuddy").contextWindows], ["400k", "1m"])
    // qodercli 1.1.110 rejects k/m suffixes; capabilities must stay positive integers.
    const qoderWindows = [...resolveProviderCapabilities("qoder").contextWindows]
    assert.deepEqual(qoderWindows, ["400000", "1000000"])
    for (const value of qoderWindows) {
      assert.match(value, /^[1-9]\d*$/, `qoder contextWindow ${value} must be a positive integer`)
    }
  })

  test("doubao / opencode / codex / claude / qwen 基线与 adapter 一致", () => {
    assert.deepEqual(
      [...resolveProviderCapabilities("doubao").reasoningEfforts],
      ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
    )
    assert.deepEqual([...resolveProviderCapabilities("opencode").reasoningEfforts], ["minimal", "low", "medium", "high", "max"])
    assert.deepEqual([...resolveProviderCapabilities("opencode").contextWindows], [])
    const codex = resolveProviderCapabilities("codex")
    assert.equal(codex.supportsNativeResume, true)
    assert.equal(codex.supportsContinue, false)
    assert.deepEqual([...resolveProviderCapabilities("claude").reasoningEfforts], [])
    assert.equal(resolveProviderCapabilities("claude").supportsContinue, false)
    assert.deepEqual([...resolveProviderCapabilities("qwen").reasoningEfforts], [])
    assert.equal(resolveProviderCapabilities("qwen").supportsContinue, true)
  })

  test("未知自定义 CLI 采用保守默认", () => {
    const spec = resolveProviderCapabilities("my-cli")
    assert.deepEqual([...spec.reasoningEfforts], [])
    assert.deepEqual([...spec.contextWindows], [])
    assert.equal(spec.supportsNativeResume, false)
    assert.equal(spec.supportsContinue, false)
  })
})

describe("两级回退 resolveEffortDegradation / resolveContextDegradation", () => {
  test("antigravity 收到 minimal 就近降级为 low 并附带元数据", () => {
    const result = resolveEffortDegradation("antigravity", "minimal")
    assert.equal(result.effective, "low")
    assert.equal(result.valid, false)
    assert.deepEqual(result.degraded, {
      field: "reasoningEffort",
      from: "minimal",
      to: "low",
      reason: "antigravity 不支持思考强度 minimal，已就近降级为 low",
    })
  })

  test("大小写不敏感命中与空值短路", () => {
    assert.deepEqual(resolveEffortDegradation("codebuddy", "  HIGH "), { effective: "high", valid: true })
    assert.deepEqual(resolveEffortDegradation("codebuddy", "   "), { effective: "", valid: true })
    assert.deepEqual(resolveContextDegradation("qoder", ""), { effective: "", valid: true })
  })

  test("不支持 effort 的 CLI 显式省略并标记 degraded", () => {
    const result = resolveEffortDegradation("claude", "high")
    assert.equal(result.effective, "")
    assert.equal(result.valid, false)
    assert.equal(result.degraded?.field, "reasoningEffort")
    assert.equal(result.degraded?.to, "")
    assert.match(result.degraded?.reason ?? "", /不支持思考强度参数，已显式省略/)
  })

  test("未知非法档位回退到 medium 或安全默认", () => {
    assert.equal(resolveEffortDegradation("antigravity", "ultra").effective, "medium")
    assert.equal(resolveEffortDegradation("doubao", "ultra").effective, "medium")
  })

  test("上下文窗口未枚举值时降级为保守受支持值", () => {
    const small = resolveContextDegradation("qoder", "200k")
    assert.deepEqual([small.effective, small.valid], ["400000", false])
    assert.equal(small.degraded?.field, "contextWindow")

    const bigger = resolveContextDegradation("qoder", "2m")
    assert.deepEqual([bigger.effective, bigger.valid], ["1000000", false])

    const unsupported = resolveContextDegradation("antigravity", "1m")
    assert.deepEqual([unsupported.effective, unsupported.valid], ["", false])
    assert.match(unsupported.degraded?.reason ?? "", /不支持上下文窗口参数，已显式省略/)
  })

  test("qoder 的 1m/400k/399999 等输入均解析为正整数", () => {
    const cases = [
      ["1m", "1000000", true],
      ["400k", "400000", true],
      ["400000", "400000", true],
      ["1000000", "1000000", true],
      ["399999", "400000", false],
      ["200k", "400000", false],
      ["2m", "1000000", false],
      ["1.5m", "1000000", false],
      ["0", "400000", false],
      ["not-a-size", "400000", false],
    ]
    for (const [input, expected, valid] of cases) {
      const result = resolveContextDegradation("qoder", input)
      assert.equal(result.effective, expected, input)
      assert.equal(result.valid, valid, input)
      assert.match(result.effective, /^[1-9]\d*$/, `${input} -> ${result.effective}`)
    }
  })
})

describe("配置归一化不再静默清空参数", () => {
  test("normalizeProvider 保留合法的非枚举值", () => {
    const provider = normalizeProvider("antigravity", {
      reasoningEffort: "minimal",
      contextWindow: "200k",
    })
    assert.equal(provider.reasoningEffort, "minimal")
    assert.equal(provider.contextWindow, "200k")
  })

  test("normalizeConfig 保留自定义档位并清理控制字符", () => {
    const config = normalizeConfig({
      providers: {
        claude: { reasoningEffort: "  ultra\u0000 ", contextWindow: "9m" },
      },
    })
    assert.equal(config.providers.claude.reasoningEffort, "ultra")
    assert.equal(config.providers.claude.contextWindow, "9m")
  })

  test("未配置或非字符串时仍回退为空字符串", () => {
    const provider = normalizeProvider("antigravity", { reasoningEffort: 42, contextWindow: null })
    assert.equal(provider.reasoningEffort, "")
    assert.equal(provider.contextWindow, "")
    const config = normalizeConfig({
      providers: { qoder: { executable: "qoder", reasoningEffort: "", contextWindow: "" } },
    })
    assert.equal(config.providers.qoder.reasoningEffort, "")
    assert.equal(config.providers.qoder.contextWindow, "")
  })
})

describe("adapter 构建接入能力矩阵", () => {
  test("antigravity 收到 minimal 时传入 --effort low 并记录 degradedParams", () => {
    const invocation = adapterFor(antigravityProvider()).build({
      provider: antigravityProvider(),
      prompt: "hi",
      mode: "edit",
      model: "",
      reasoningEffort: "minimal",
      addDirs: [],
      pluginDirs: [],
    })
    assert.equal(argValue(invocation.args, "--effort"), "low")
    assert.equal(invocation.args.at(-2), "-p")
    assert.equal(invocation.degradedParams?.length, 1)
    assert.deepEqual(
      { from: invocation.degradedParams[0].from, to: invocation.degradedParams[0].to },
      { from: "minimal", to: "low" },
    )
  })

  test("stripOptionalParams 为 true 时跳过可选增强参数", () => {
    const invocation = adapterFor(antigravityProvider()).build({
      provider: antigravityProvider(),
      prompt: "hi",
      mode: "edit",
      model: "",
      reasoningEffort: "minimal",
      addDirs: [],
      pluginDirs: [],
      stripOptionalParams: true,
    })
    assert.equal(invocation.args.includes("--effort"), false)
    assert.equal(invocation.degradedParams, undefined)
  })

  test("qoder 上下文窗口降级写入 --context-window 与 degradedParams", () => {
    const invocation = adapterFor(qoderProvider()).build({
      provider: qoderProvider(),
      prompt: "hi",
      mode: "read",
      model: "",
      reasoningEffort: "high",
      contextWindow: "200k",
      addDirs: [],
      pluginDirs: [],
      providerVersion: "1.1.106",
    })
    assert.equal(argValue(invocation.args, "--reasoning-effort"), "high")
    assert.equal(argValue(invocation.args, "--context-window"), "400000")
    assert.equal(invocation.degradedParams?.length, 1)
    assert.equal(invocation.degradedParams[0].field, "contextWindow")
  })

  test("qoder 新版 contextWindow 必须是正整数（1m / 400k / 399999 / 400000 / 1000000）", () => {
    for (const [contextWindow, expected] of [
      ["1m", "1000000"],
      ["400k", "400000"],
      ["399999", "400000"],
      ["400000", "400000"],
      ["1000000", "1000000"],
    ]) {
      const invocation = adapterFor(qoderProvider()).build({
        provider: qoderProvider(),
        prompt: "hi",
        mode: "read",
        model: "",
        contextWindow,
        addDirs: [],
        pluginDirs: [],
        providerVersion: "1.1.106",
      })
      assert.equal(argValue(invocation.args, "--context-window"), expected)
    }
  })

  test("antigravity 模型后缀与 --effort 冲突时省略 effort 并记录降级", () => {
    const provider = antigravityProvider()
    const invocation = adapterFor(provider).build({
      provider,
      prompt: "hi",
      mode: "read",
      model: "gemini-4-neon-high",
      reasoningEffort: "high",
      addDirs: [],
      pluginDirs: [],
    })
    assert.equal(invocation.args.includes("--effort"), false)
    assert.equal(invocation.degradedParams?.[0]?.field, "reasoningEffort")
    assert.equal(invocation.degradedParams?.[0]?.to, "")
  })

  test("opencode 解锁 #variant + --thinking + --standalone，不支持上下文窗口仍记录 degradedParams", () => {
    process.env.CLI_TEAM_CAPABILITY_NEGOTIATION = "1"
    try {
      const provider = { ...opencodeProvider(), opencodeStandalone: true }
      const invocation = adapterFor(provider).build({
        provider,
        prompt: "hi",
        mode: "read",
        model: "openai/gpt-5",
        reasoningEffort: "high",
        contextWindow: "400k",
        addDirs: [],
        pluginDirs: [],
      })
      assert.equal(argValue(invocation.args, "--model"), "openai/gpt-5#high")
      assert.equal(invocation.args.includes("--thinking"), true)
      assert.equal(invocation.args.includes("--standalone"), true)
      assert.equal(invocation.args.includes("--context-window"), false)
      assert.equal(invocation.degradedParams?.length, 1)
      assert.equal(invocation.degradedParams[0].field, "contextWindow")
    } finally {
      delete process.env.CLI_TEAM_CAPABILITY_NEGOTIATION
    }
  })

  test("参数冲突错误可重试，429/auth 不可重试", () => {
    assert.equal(isRetryableStartupArgError("error: --effort conflicts with --effort=high"), true)
    assert.equal(isRetryableStartupArgError("invalid context window: 400k"), true)
    assert.equal(isRetryableStartupArgError("429 rate limit exceeded"), false)
    assert.equal(isRetryableStartupArgError("authentication failed"), false)
  })

  test("qodercli sdk_worker_removed exit 42 只识别 qoder 且不重试", () => {
    assert.equal(isQoderSdkWorkerRemoved("qoder", 42, "sdk_worker_removed"), true)
    assert.equal(isQoderSdkWorkerRemoved("qoder", 1, "sdk_worker_removed"), false)
    assert.equal(isQoderSdkWorkerRemoved("codebuddy", 42, "sdk_worker_removed"), false)
    assert.equal(isRetryableStartupArgError("sdk_worker_removed"), false)
  })

  test("sdk_worker_removed 混合参数错误仍绝不重试", () => {
    assert.equal(
      isRetryableStartupArgError("sdk_worker_removed\nunknown option '--reasoning-effort'"),
      false,
    )
    assert.equal(
      isRetryableStartupArgError("unknown option '--reasoning-effort'\nsdk_worker_removed"),
      false,
    )
  })

  test("0xC000013A 混合参数错误仍绝不重试（两种顺序）", () => {
    assert.equal(
      isRetryableStartupArgError("0xC000013A 3221225786\nunknown option '--reasoning-effort'"),
      false,
    )
    assert.equal(
      isRetryableStartupArgError("unknown option '--reasoning-effort'\n0xC000013A 3221225786"),
      false,
    )
  })

  test("零降级时不设置 degradedParams", () => {
    const invocation = adapterFor(antigravityProvider()).build({
      provider: antigravityProvider(),
      prompt: "hi",
      mode: "edit",
      model: "",
      reasoningEffort: "high",
      addDirs: [],
      pluginDirs: [],
    })
    assert.equal(argValue(invocation.args, "--effort"), "high")
    assert.equal("degradedParams" in invocation, false)
  })
})

describe("isRetryableStartupArgError 严格白名单", () => {
  test("命中启动参数错误", () => {
    assert.equal(isRetryableStartupArgError("error: unknown option '--reasoning-effort'"), true)
    assert.equal(isRetryableStartupArgError("invalid value 'foo' for '--context-window'"), true)
    assert.equal(isRetryableStartupArgError("Unrecognized option: --effort"), true)
    assert.equal(isRetryableStartupArgError("unsupported reasoning effort"), true)
    assert.equal(isRetryableStartupArgError("flag provided but not defined: -effort"), true)
    assert.equal(isRetryableStartupArgError("Variant unavailable for opencode/big-pickle: high"), true)
    assert.equal(isRetryableStartupArgError("variant not available: max"), true)
    assert.equal(isRetryableStartupArgError("variant not supported"), true)
    assert.equal(isRetryableStartupArgError("variant unsupported"), true)
  })

  test("绝不命中 429 / quota / auth / timeout / permission", () => {
    for (const text of [
      "429 Too Many Requests",
      "rate limit exceeded",
      "quota exhausted",
      "Unauthorized",
      "authentication failed",
      "request timeout",
      "permission denied",
    ]) {
      assert.equal(isRetryableStartupArgError(text), false, text)
    }
  })

  test("普通文本与空串不触发", () => {
    assert.equal(isRetryableStartupArgError(""), false)
    assert.equal(isRetryableStartupArgError("model produced no output"), false)
  })
})
