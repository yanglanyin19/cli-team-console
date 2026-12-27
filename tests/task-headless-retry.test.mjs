import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

let temp
let retryMod

test.before(async () => {
  temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-headless-retry-"))
  const outfile = path.join(temp, "task-headless-retry.mjs")
  await build({
    entryPoints: [path.join(root, "src/server/task-headless-retry.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
  })
  retryMod = await import(pathToFileURL(outfile).href)
})

test.after(async () => {
  if (temp) await rm(temp, { recursive: true, force: true })
})

/** Base input that would pass all four fences and hit a startup-arg pattern. */
function baseInput(overrides = {}) {
  return {
    failed: true,
    allowArgRetry: true,
    hadSideEffects: false,
    category: "unknown",
    failureText: "Error: unknown option '--thinking'",
    ...overrides,
  }
}

test("module exports expected pure helpers and pattern tables", () => {
  for (const name of [
    "isHttpStatusBlockingArgRetry",
    "isCategoryAllowingArgRetry",
    "isStartupArgRejectionText",
    "shouldRetryStartupArgs",
    "shouldRetryAntigravityEmptyExit1",
    "formatArgRetryRejectionText",
    "shouldDeferStartupError",
  ]) {
    assert.equal(typeof retryMod[name], "function", `${name} must be exported`)
  }
  assert.ok(Array.isArray(retryMod.NON_RETRYABLE_STARTUP_PATTERNS))
  assert.ok(Array.isArray(retryMod.OPENCODE_STARTUP_ARG_PATTERNS))
  assert.ok(retryMod.NON_RETRYABLE_STARTUP_PATTERNS.every((re) => re instanceof RegExp))
  assert.ok(retryMod.OPENCODE_STARTUP_ARG_PATTERNS.every((re) => re instanceof RegExp))
})

test("fence (a): isHttpStatusBlockingArgRetry blocks 5xx / 401 / 403 / 429 only", () => {
  const cases = [
    { status: undefined, expected: false },
    { status: 200, expected: false },
    { status: 400, expected: false },
    { status: 404, expected: false },
    { status: 408, expected: false },
    { status: 401, expected: true },
    { status: 403, expected: true },
    { status: 429, expected: true },
    { status: 500, expected: true },
    { status: 502, expected: true },
    { status: 503, expected: true },
    { status: 504, expected: true },
    { status: 599, expected: true },
  ]
  for (const { status, expected } of cases) {
    assert.equal(retryMod.isHttpStatusBlockingArgRetry(status), expected, `httpStatus=${status}`)
    assert.equal(
      retryMod.shouldRetryStartupArgs(baseInput({ httpStatus: status })),
      expected ? false : true,
      `shouldRetryStartupArgs httpStatus=${status}`,
    )
  }
})

test("fence (b): isCategoryAllowingArgRetry allows only undefined / unknown / process_error", () => {
  const allowed = [undefined, "unknown", "process_error"]
  const blocked = [
    "quota_exhausted",
    "rate_limit",
    "auth",
    "timeout",
    "permission",
    "permission_denied",
    "network",
    "invalid_request",
    "model_not_found",
    "cancelled",
    "",
    "UNKNOWN",
  ]
  for (const category of allowed) {
    assert.equal(retryMod.isCategoryAllowingArgRetry(category), true, `category=${String(category)}`)
    assert.equal(retryMod.shouldRetryStartupArgs(baseInput({ category })), true)
  }
  for (const category of blocked) {
    assert.equal(retryMod.isCategoryAllowingArgRetry(category), false, `category=${category}`)
    assert.equal(retryMod.shouldRetryStartupArgs(baseInput({ category })), false)
  }
})

test("fence (c): side effects or permissionDenied flag always forbid retry", () => {
  const cases = [
    { overrides: { hadSideEffects: true }, label: "hadSideEffects true (assistant text emitted)" },
    { overrides: { hadSideEffects: true, stderrText: "Error: unknown flag --thinking" }, label: "hadSideEffects true (tool side effects)" },
    { overrides: { permissionDenied: true }, label: "permissionDenied true" },
    { overrides: { permissionDenied: true, category: "process_error" }, label: "permissionDenied true + process_error" },
  ]
  for (const { overrides, label } of cases) {
    assert.equal(retryMod.shouldRetryStartupArgs(baseInput(overrides)), false, label)
  }
})

test("fence (d): NON_RETRYABLE patterns / exit code block even when an arg pattern hits", () => {
  const nonRetryableTexts = [
    "request timeout after 30s; Error: unknown option '--thinking'",
    "TIMEOUT waiting for startup; unknown flag --effort",
    "process exited 0xC000013A; unknown option --thinking",
    "status 0xc000013a (CTRL+C); unknown flag --thinking",
    "exit code 3221225786; unknown option --thinking",
    "sdk_worker_removed (exit 42); unknown option --thinking",
    "HTTP 429 Too Many Requests; unknown option --thinking",
    "rate limit exceeded; variant not supported",
    "quota exceeded for account; unknown option --thinking",
    "401 Unauthorized: bad token; unknown flag --thinking",
    "authentication failed (auth error); unknown option --thinking",
    "EACCES: permission denied; unknown option '--thinking'",
    "permission_denied: tool not allowed; variant not supported",
    "权限被拒：无法写入文件；unknown option --thinking",
  ]
  for (const failureText of nonRetryableTexts) {
    assert.equal(retryMod.isStartupArgRejectionText(failureText), false, `isStartupArgRejectionText: ${failureText}`)
    assert.equal(retryMod.shouldRetryStartupArgs(baseInput({ failureText })), false, `shouldRetry failureText: ${failureText}`)
    // Also blocks when the NON_RETRYABLE marker only appears on stderrText.
    assert.equal(
      retryMod.shouldRetryStartupArgs(baseInput({ failureText: "Error: unknown option '--thinking'", stderrText: failureText })),
      false,
      `shouldRetry stderrText: ${failureText}`,
    )
  }
  assert.equal(
    retryMod.shouldRetryStartupArgs(baseInput({ exitCode: 3221225786 })),
    false,
    "exitCode 3221225786 blocks even with clean arg rejection text",
  )
})

test("fence control flags: failed=false, allowArgRetry=false, argRetryEnabled=false block retry", () => {
  const cases = [
    { overrides: { failed: false }, label: "failed=false" },
    { overrides: { allowArgRetry: false }, label: "allowArgRetry=false (no second retry)" },
    { overrides: { argRetryEnabled: false }, label: "argRetryEnabled=false (CLI_TEAM_ERROR_RETRY=0)" },
    { overrides: { failureText: "" }, label: "empty failureText" },
    { overrides: { failureText: "   \n " }, label: "whitespace-only failureText" },
    { overrides: { failureText: "segfault at 0xdeadbeef" }, label: "generic crash without arg pattern" },
    { overrides: { failureText: "Model not found on provider" }, label: "generic model-not-found is not an arg rejection pattern" },
  ]
  for (const { overrides, label } of cases) {
    assert.equal(retryMod.shouldRetryStartupArgs(baseInput(overrides)), false, label)
  }
})

test("positive: OpenCode 1.19.6 and generic startup-arg rejections retry once with no side effects", () => {
  const positiveTexts = [
    // OpenCode 1.19.6 measured frames: unknown flag / variant / thinking unsupported.
    "Error: unknown flag: --thinking",
    "error: unknown flag '--standalone'",
    "Error: unknown variant \"high\" for model",
    "unknown thinking level 'max'",
    "variant \"xhigh\" is not supported for this model",
    "variant 'turbo' unsupported",
    "variant ultra not supported",
    "thinking is not supported by this provider",
    "--thinking flag not supported in this build",
    "Error: --reasoning-effort unrecognized",
    "model opencode/deepseek#ultra could not be found",
    "model anthropic/claude#max does not exist",
    // Existing isRetryableStartupArgError whitelist patterns.
    "Error: unknown option '--standalone'",
    "unrecognized option '--autocompact'",
    "unexpected argument '--effort' found",
    "invalid value 'weird' for '--effort'",
    "invalid reasoning effort: turbo",
    "flag provided but not defined: -thinking",
    "Error: invalid variant 'ultra'",
  ]
  for (const text of positiveTexts) {
    assert.equal(retryMod.isStartupArgRejectionText(text), true, `isStartupArgRejectionText: ${text}`)
    for (const category of [undefined, "unknown", "process_error"]) {
      assert.equal(
        retryMod.shouldRetryStartupArgs(baseInput({ category, failureText: text })),
        true,
        `shouldRetry text=${text} category=${String(category)}`,
      )
    }
  }
  // Rejection text carried in stderrText while failureText is a generic wrapper.
  assert.equal(
    retryMod.shouldRetryStartupArgs(baseInput({
      failureText: "CLI 退出码 1",
      stderrText: "Error: unknown flag: --thinking",
    })),
    true,
    "stderrText-only startup-arg rejection triggers retry",
  )
  // argRetryEnabled omitted defaults to enabled; explicit true also allowed.
  assert.equal(retryMod.shouldRetryStartupArgs(baseInput({ argRetryEnabled: undefined })), true)
  assert.equal(retryMod.shouldRetryStartupArgs(baseInput({ argRetryEnabled: true })), true)
})

test("allowArgRetry=false never retries a second time even on positive OpenCode frames", () => {
  for (const failureText of ["Error: unknown flag: --thinking", "variant not supported"]) {
    for (const argRetryEnabled of [undefined, true, false]) {
      assert.equal(
        retryMod.shouldRetryStartupArgs(baseInput({ failureText, allowArgRetry: false, argRetryEnabled })),
        false,
      )
    }
  }
})

test("formatArgRetryRejectionText strips premature terminal-failure wording", () => {
  const cases = [
    {
      input: "CLI 调用失败：Error: unknown option '--thinking' · 不会自动重试",
      expected: "Error: unknown option '--thinking'",
    },
    {
      input: "CLI 调用失败 · Error: variant not supported · 不会自动重试",
      expected: "Error: variant not supported",
    },
    {
      input: "· unknown flag --thinking • 不会自动重试",
      expected: "unknown flag --thinking",
    },
    {
      input: "不会自动重试",
      // All decorations stripped leaves non-empty or falls back; here text itself is non-empty and not removed alone? Let's verify actual behavior below.
      expected: "不会自动重试",
    },
  ]
  for (const { input, expected } of cases) {
    assert.equal(retryMod.formatArgRetryRejectionText(input), expected, input)
  }
})

test("shouldDeferStartupError holds only non-definitive startup errors before side effects", () => {
  const ctxOk = { allowArgRetry: true, hadSideEffects: false }
  const cases = [
    { event: { text: "Error: unknown option '--thinking'" }, context: ctxOk, expected: true },
    { event: { text: "some transient startup stderr" }, context: ctxOk, expected: true },
    { event: { text: "Unknown category", cliError: { category: "unknown" } }, context: ctxOk, expected: true },
    { event: { text: "process error", cliError: { category: "process_error" } }, context: ctxOk, expected: true },
    { event: { text: "Error: unknown option --thinking" }, context: { allowArgRetry: false, hadSideEffects: false }, expected: false },
    { event: { text: "Error: unknown option --thinking" }, context: { allowArgRetry: true, hadSideEffects: true }, expected: false },
    { event: { text: "quota", cliError: { category: "rate_limit" } }, context: ctxOk, expected: false },
    { event: { text: "quota", cliError: { category: "quota_exhausted" } }, context: ctxOk, expected: false },
    { event: { text: "401", cliError: { category: "auth" } }, context: ctxOk, expected: false },
    { event: { text: "slow", cliError: { category: "timeout" } }, context: ctxOk, expected: false },
    { event: { text: "killed 0xC000013A" }, context: ctxOk, expected: false },
    { event: { text: "killed 3221225786" }, context: ctxOk, expected: false },
    { event: { text: "denied", data: { kind: "permission_denied" } }, context: ctxOk, expected: false },
  ]
  for (const { event, context, expected } of cases) {
    assert.equal(retryMod.shouldDeferStartupError(event, context), expected, JSON.stringify({ event, context }))
  }
})

test("OD-07：Unexpected server error 仅对 opencode + reasoningEffort + 无 HTTP 状态窄门放行", () => {
  const base = {
    failed: true,
    allowArgRetry: true,
    hadSideEffects: false,
    category: "unknown",
    failureText: "Unexpected server error",
  }
  const cases = [
    {
      label: "正例：opencode + reasoningEffort + 无副作用 + httpStatus undefined",
      input: { providerId: "opencode", hasReasoningEffort: true, hadSideEffects: false, httpStatus: undefined },
      expected: true,
    },
    { label: "负例：codebuddy 遇到同文案", input: { providerId: "codebuddy", hasReasoningEffort: true }, expected: false },
    { label: "负例：claude 遇到同文案", input: { providerId: "claude", hasReasoningEffort: true }, expected: false },
    { label: "负例：opencode 未启用 reasoningEffort", input: { providerId: "opencode", hasReasoningEffort: false }, expected: false },
    { label: "负例：opencode + httpStatus 500", input: { providerId: "opencode", hasReasoningEffort: true, httpStatus: 500 }, expected: false },
    { label: "负例：opencode + httpStatus 502", input: { providerId: "opencode", hasReasoningEffort: true, httpStatus: 502 }, expected: false },
    { label: "负例：opencode + httpStatus 429", input: { providerId: "opencode", hasReasoningEffort: true, httpStatus: 429 }, expected: false },
    { label: "负例：opencode + reasoningEffort + 已有副作用", input: { providerId: "opencode", hasReasoningEffort: true, hadSideEffects: true }, expected: false },
  ]
  for (const { label, input, expected } of cases) {
    assert.equal(retryMod.shouldRetryStartupArgs({ ...base, ...input }), expected, label)
  }
})

test("OD-08：网络错误词排除，哪怕同时含 Unexpected server error 也不触发重试", () => {
  const networkErrors = [
    "fetch failed",
    "ECONNRESET",
    "ETIMEDOUT",
    "ENOTFOUND",
    "socket hang up",
    "ECONNREFUSED",
  ]
  for (const networkError of networkErrors) {
    // 与 Unexpected server error 同时出现：opencode 窄门必须被网络错误词阻断。
    for (const failureText of [`${networkError}: Unexpected server error`, `Unexpected server error\n${networkError}`]) {
      assert.equal(
        retryMod.shouldRetryStartupArgs({
          failed: true,
          allowArgRetry: true,
          hadSideEffects: false,
          category: "unknown",
          providerId: "opencode",
          hasReasoningEffort: true,
          httpStatus: undefined,
          failureText,
        }),
        false,
        `网络错误词必须阻断 OD-07 窄门: ${JSON.stringify(failureText)}`,
      )
    }
    // 常规启动参数拒绝文案叠加网络错误词时同样不得重试。
    assert.equal(
      retryMod.shouldRetryStartupArgs(baseInput({ failureText: `${networkError}: unknown flag: --thinking` })),
      false,
      `网络错误词必须阻断启动参数重试: ${networkError}`,
    )
  }
})

test("OD-11：shouldRetryAntigravityEmptyExit1 仅放行 antigravity 零副作用空 stderr exit 1", () => {
  const base = {
    providerId: "antigravity",
    argRetryEnabled: true,
    allowAgyEmptyRetry: true,
    exitCode: 1,
    hadSideEffects: false,
    permissionDenied: false,
    stderrText: "",
    hasResultText: false,
  }
  const cases = [
    { label: "正例：空 stderr", overrides: { stderrText: "" }, expected: true },
    { label: "正例：空白 stderr（含换行）", overrides: { stderrText: "   \n" }, expected: true },
    { label: "负例：非空 stderr", overrides: { stderrText: "boom" }, expected: false },
    { label: "负例：hadSideEffects true", overrides: { hadSideEffects: true }, expected: false },
    { label: "负例：exitCode 2", overrides: { exitCode: 2 }, expected: false },
    { label: "负例：allowAgyEmptyRetry false", overrides: { allowAgyEmptyRetry: false }, expected: false },
    { label: "负例：argRetryEnabled false（CLI_TEAM_ERROR_RETRY=0）", overrides: { argRetryEnabled: false }, expected: false },
    { label: "负例：providerId 为 opencode", overrides: { providerId: "opencode" }, expected: false },
    { label: "负例：hasResultText true", overrides: { hasResultText: true }, expected: false },
    { label: "负例：permissionDenied true", overrides: { permissionDenied: true }, expected: false },
  ]
  for (const { label, overrides, expected } of cases) {
    assert.equal(retryMod.shouldRetryAntigravityEmptyExit1({ ...base, ...overrides }), expected, label)
  }
})
