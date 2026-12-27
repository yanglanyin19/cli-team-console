/**
 * 0.24.0 Phase 1B：降级重试首条报错文案自相矛盾 + 顶层 degradedParams 回写。
 *
 * 场景：首次调用因可重试启动参数（OpenCode `Variant unavailable`）失败并返回
 * deferredRetry: true，随后剥离 reasoningEffort/contextWindow 单次重试。
 *
 * 断言：
 * - 首次调用不得先落一条宣告终态失败/“不会自动重试”的 error 事件；
 * - startup_arg_retry 事件必须保留被拒原因，且其 reason 不得带终态结论；
 * - 被剥离参数必须写入顶层 task.degradedParams，并在 team_task_detail /
 *   team_snapshot 可见，重试成功或失败后都不丢失。
 */
import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
let tmpRoot
let mod

function serverPathsFor(dataDir) {
  return {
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
    writerLock: path.join(dataDir, "writer.lock.json"),
    tmp: path.join(dataDir, "tmp"),
  }
}

async function createStore(name) {
  const dataDir = path.join(tmpRoot, `${name}-data`)
  const store = new mod.Store(serverPathsFor(dataDir))
  await store.init()
  return store
}

/** 自定义 provider：首轮按 mode 输出 `Variant unavailable`，次轮按 mode 成功/失败。 */
async function configureProvider(store, name, { retrySucceeds }) {
  const marker = path.join(tmpRoot, `${name}.first-run`)
  const script = path.join(tmpRoot, `${name}.mjs`)
  await writeFile(
    script,
    [
      'import { existsSync, writeFileSync } from "node:fs"',
      `const marker = ${JSON.stringify(marker)}`,
      `const retrySucceeds = ${retrySucceeds ? "true" : "false"}`,
      "if (!existsSync(marker)) {",
      '  writeFileSync(marker, "1")',
      '  process.stdout.write(JSON.stringify({ type: "error", error: { message: "Variant unavailable for opencode/big-pickle: high" } }) + "\\n")',
      "  process.exit(1)",
      "}",
      "if (!retrySucceeds) {",
      '  process.stdout.write(JSON.stringify({ type: "error", error: { message: "Variant unavailable for opencode/big-pickle: high" } }) + "\\n")',
      "  process.exit(1)",
      "}",
      'process.stdout.write(JSON.stringify({ type: "text", part: { text: "retry-ok" } }) + "\\n")',
      "process.exit(0)",
    ].join("\n"),
    "utf8",
  )
  const cfg = store.config
  const disabled = Object.fromEntries(Object.keys(cfg.providers).map((id) => [id, { enabled: false }]))
  await store.setConfig({
    ...cfg,
    providers: {
      ...disabled,
      opencode: {
        ...cfg.providers.opencode,
        enabled: true,
        model: "opencode/big-pickle",
        custom: {
          name: "OpenCode",
          executable: process.execPath,
          args: [script],
          promptMode: "arg",
          outputFormat: "ndjson",
          color: "#123456",
        },
      },
    },
  })
}

function delegateInput(cwd) {
  return {
    tasks: [
      {
        providerId: "opencode",
        title: "degraded retry",
        prompt: "hi",
        mode: "read",
        cwd,
        reasoningEffort: "high",
        contextWindow: "64000",
      },
    ],
  }
}

test.before(async () => {
  const { build } = await import("esbuild")
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), "ctc-degraded-retry-"))
  const outfile = path.join(tmpRoot, "bundle.mjs")
  await build({
    stdin: {
      contents: [
        `export { Store } from ${JSON.stringify(path.join(root, "src/server/store.ts"))};`,
        `export { TaskManager } from ${JSON.stringify(path.join(root, "src/server/tasks.ts"))};`,
        `export { HealthService } from ${JSON.stringify(path.join(root, "src/server/health.ts"))};`,
        `export { callTool } from ${JSON.stringify(path.join(root, "src/server/tools.ts"))};`,
      ].join("\n"),
      resolveDir: root,
      loader: "ts",
    },
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    logLevel: "silent",
  })
  mod = await import(pathToFileURL(outfile).href)
})

test.after(async () => {
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }).catch(() => undefined)
})

async function runScenario(name, options) {
  const workspace = path.join(tmpRoot, `${name}-ws`)
  await mkdir(workspace, { recursive: true })
  const store = await createStore(name)
  try {
    await configureProvider(store, name, options)
    const health = new mod.HealthService(store)
    const manager = new mod.TaskManager(store, health)
    const delegated = await manager.delegate(delegateInput(workspace), { cwd: workspace, additionalDirectories: [] })
    const taskId = delegated.tasks[0].id
    await manager.wait([taskId], undefined, 20_000, "all")
    const task = store.getTask(taskId)
    const deps = { store, tasks: manager, health }
    const detail = await mod.callTool("team_task_detail", { taskId }, { cwd: workspace, additionalDirectories: [] }, deps)
    const snapshot = await mod.callTool("team_snapshot", {}, { cwd: workspace, additionalDirectories: [] }, deps)
    // 落盘事实：重试结束后任务 JSON 里必须仍保留 degradedParams（重启可见）。
    await store.flushTask(taskId)
    const persisted = JSON.parse(await readFile(path.join(store.paths.tasks, `${taskId}.json`), "utf8"))
    return {
      task,
      detail: detail.structuredContent.task,
      snapshot: snapshot.structuredContent.tasks.find((item) => item.id === taskId),
      persisted,
    }
  } finally {
    await store.releaseWriterLock().catch(() => undefined)
  }
}

test("降级重试成功：首轮报错不得宣告终态失败/不会自动重试，degradedParams 顶层可见", async () => {
  const { task, detail, snapshot, persisted } = await runScenario("retry-ok", { retrySucceeds: true })
  assert.equal(task.status, "succeeded", task.error ?? "")
  assert.equal(task.error, undefined)

  const retryEvents = task.events.filter((event) => event.data?.kind === "startup_arg_retry")
  assert.equal(retryEvents.length, 1, `expected exactly one startup_arg_retry event: ${JSON.stringify(task.events)}`)
  assert.match(String(retryEvents[0].data?.reason ?? ""), /Variant unavailable/)
  assert.doesNotMatch(String(retryEvents[0].data?.reason ?? ""), /不会自动重试/)

  // 自相矛盾的核心：首轮错误事件不能既说“不会自动重试”，又紧接着自动重试。
  const contradictory = task.events.filter((event) => event.text.includes("不会自动重试"))
  assert.deepEqual(contradictory, [], `no event may claim "不会自动重试" during a degraded retry: ${JSON.stringify(contradictory)}`)
  // 被拒原因也不能再顶着“CLI 调用失败”这种终态标题出现在重试事件里。
  const rejected = task.events.filter((event) => event.data?.kind === "startup_arg_rejected")
  assert.equal(rejected.length, 1, `startup rejection must be traceable: ${JSON.stringify(task.events)}`)
  assert.doesNotMatch(rejected[0].text, /CLI 调用失败/)
  assert.match(rejected[0].text, /Variant unavailable/)
  assert.doesNotMatch(String(task.events.find((event) => event.data?.kind === "startup_arg_retry")?.data?.reason ?? ""), /CLI 调用失败|不会自动重试/)
  const terminalErrors = task.events.filter((event) => event.type === "error" && event.cliError && event.cliError.retryable === false)
  assert.deepEqual(terminalErrors, [], `retried startup rejection must not be recorded as a terminal CLI error: ${JSON.stringify(terminalErrors)}`)

  const expected = [
    { field: "reasoningEffort", from: "high", to: "" },
    { field: "contextWindow", from: "64000", to: "" },
  ]
  for (const target of [task.degradedParams, detail.degradedParams, snapshot.degradedParams, persisted.degradedParams]) {
    assert.ok(Array.isArray(target), "degradedParams must be present at task/detail/snapshot/persisted level")
    assert.deepEqual(target.map((item) => ({ field: item.field, from: item.from, to: item.to })), expected)
  }
})

test("降级重试失败：degradedParams 不被覆盖丢失，终态错误仍可读", async () => {
  const { task, detail, snapshot, persisted } = await runScenario("retry-fail", { retrySucceeds: false })
  assert.equal(task.status, "failed")
  assert.match(task.error ?? "", /Variant unavailable/)
  const retryEvents = task.events.filter((event) => event.data?.kind === "startup_arg_retry")
  assert.equal(retryEvents.length, 1)
  // 重试本身不允许再次重试，终态错误事件必须保留结构化信息。
  const terminal = task.events.filter((event) => event.type === "error")
  assert.equal(terminal.length, 1, `expected a single terminal error after the retry failed: ${JSON.stringify(task.events)}`)
  assert.ok(terminal[0].cliError, "terminal error must keep its structured cliError")
  assert.match(terminal[0].text, /不会自动重试/, "the final terminal error may still say 不会自动重试")

  const expected = ["reasoningEffort", "contextWindow"]
  for (const target of [task.degradedParams, detail.degradedParams, snapshot.degradedParams, persisted.degradedParams]) {
    assert.ok(Array.isArray(target), "degradedParams must survive a failed retry")
    assert.deepEqual(target.map((item) => item.field), expected)
  }
})

/**
 * P2-8 回归：首轮 error 事件带 `HTTP 400 · CLI 调用失败` 前缀，且触发重试的
 * stderr 行在 error 事件之后才到达。rejectionText 必须全局剥离“CLI 调用失败”
 * 及相邻分隔符，首轮不得落“不会自动重试”的自相矛盾文案，重试仍应发生。
 */
async function configureHttpPrefixProvider(store, name) {
  const marker = path.join(tmpRoot, `${name}.first-run`)
  const script = path.join(tmpRoot, `${name}.mjs`)
  await writeFile(
    script,
    [
      'import { existsSync, writeFileSync } from "node:fs"',
      `const marker = ${JSON.stringify(marker)}`,
      "if (!existsSync(marker)) {",
      '  writeFileSync(marker, "1")',
      // 结构化 error 事件：带 httpStatus=400，describeCliError 会产生
      // `HTTP 400 · CLI 调用失败 · 不会自动重试：Variant unavailable…` 前缀。
      '  process.stdout.write(JSON.stringify({ type: "error", error: { type: "unknown_error", status: 400, message: "Variant unavailable for opencode/big-pickle: high" } }) + "\\n")',
      // 触发降级重试的 stderr 行在 error 事件之后到达，且同样带前缀。
      '  process.stderr.write("HTTP 400 · CLI 调用失败：Variant unavailable for opencode/big-pickle: high\\n")',
      "  process.exit(1)",
      "}",
      'process.stdout.write(JSON.stringify({ type: "text", part: { text: "retry-ok" } }) + "\\n")',
      "process.exit(0)",
    ].join("\n"),
    "utf8",
  )
  const cfg = store.config
  const disabled = Object.fromEntries(Object.keys(cfg.providers).map((id) => [id, { enabled: false }]))
  await store.setConfig({
    ...cfg,
    providers: {
      ...disabled,
      opencode: {
        ...cfg.providers.opencode,
        enabled: true,
        model: "opencode/big-pickle",
        custom: {
          name: "OpenCode",
          executable: process.execPath,
          args: [script],
          promptMode: "arg",
          outputFormat: "ndjson",
          color: "#123456",
        },
      },
    },
  })
}

test("P2-8：stderr 晚于 error 事件到达且带 HTTP 400 · CLI 调用失败 前缀时不产生自相矛盾文案", async () => {
  const name = "retry-http-prefix"
  const workspace = path.join(tmpRoot, `${name}-ws`)
  await mkdir(workspace, { recursive: true })
  const store = await createStore(name)
  try {
    await configureHttpPrefixProvider(store, name)
    const health = new mod.HealthService(store)
    const manager = new mod.TaskManager(store, health)
    const delegated = await manager.delegate(delegateInput(workspace), { cwd: workspace, additionalDirectories: [] })
    const taskId = delegated.tasks[0].id
    await manager.wait([taskId], undefined, 20_000, "all")
    const task = store.getTask(taskId)

    // 重试最终成功；首轮不得残留“不会自动重试”的终态矛盾文案（构造事件）。
    // 注：CLI 原始 stderr 会作为 raw 事件按原文回显（含“CLI 调用失败”属忠实捕获，
    // 不是构造文案）；这里只校验构造的 error/拒绝/重试事件不再带终态标题。
    assert.equal(task.status, "succeeded", task.error ?? "")
    const contradictory = task.events.filter((event) => event.text.includes("不会自动重试"))
    assert.deepEqual(contradictory, [], `no event may claim 不会自动重试 during a degraded retry: ${JSON.stringify(contradictory)}`)

    const retryEvents = task.events.filter((event) => event.data?.kind === "startup_arg_retry")
    assert.equal(retryEvents.length, 1, `expected exactly one startup_arg_retry: ${JSON.stringify(task.events)}`)
    const retryReason = String(retryEvents[0].data?.reason ?? "")
    assert.doesNotMatch(retryReason, /CLI 调用失败|不会自动重试/)
    assert.match(retryReason, /Variant unavailable/)

    const rejected = task.events.filter((event) => event.data?.kind === "startup_arg_rejected")
    assert.equal(rejected.length, 1, `startup rejection must be traceable: ${JSON.stringify(task.events)}`)
    assert.doesNotMatch(rejected[0].text, /CLI 调用失败/)
    assert.match(rejected[0].text, /Variant unavailable/)

    const terminalErrors = task.events.filter((event) => event.type === "error")
    assert.deepEqual(terminalErrors, [], `retried startup rejection must not be recorded as a terminal error: ${JSON.stringify(terminalErrors)}`)
  } finally {
    await store.releaseWriterLock().catch(() => undefined)
  }
})

/**
 * A2-H2 / OD-07：opencode 配置了 reasoningEffort 时，首轮无副作用失败且 stderr
 * 带 "Unexpected server error" 诊断，应剥离模型 #variant 后缀与 --thinking 单次重试，
 * 并在落盘 startup_arg_retry 事件中保留完整 stderr 留痕。
 */
async function configureServerErrorProvider(store, name) {
  const marker = path.join(tmpRoot, `${name}.first-run`)
  const record = path.join(tmpRoot, `${name}.argv.jsonl`)
  const script = path.join(tmpRoot, `${name}.mjs`)
  await writeFile(
    script,
    [
      'import { appendFileSync, existsSync, writeFileSync } from "node:fs"',
      'const args = process.argv.slice(2)',
      'if (args.includes("--version")) { process.stdout.write("1.19.6\\n"); process.exit(0) }',
      'if (args[0] === "models") { process.stdout.write("opencode/big-pickle\\n"); process.exit(0) }',
      `const marker = ${JSON.stringify(marker)}`,
      `const record = ${JSON.stringify(record)}`,
      'appendFileSync(record, JSON.stringify(args) + "\\n")',
      "if (!existsSync(marker)) {",
      '  writeFileSync(marker, "1")',
      // 首轮：无助手正文、无工具调用，仅 stderr 诊断并以退出码 1 结束。
      '  process.stderr.write("Unexpected server error: upstream stream reset (diag=OD07-UPSTREAM-RESET-7F3A)\\n")',
      "  process.exit(1)",
      "}",
      'process.stdout.write(JSON.stringify({ type: "text", part: { text: "retry-ok" } }) + "\\n")',
      "process.exit(0)",
    ].join("\n"),
    "utf8",
  )
  const binDir = path.join(tmpRoot, `${name}-bin`)
  await mkdir(binDir, { recursive: true })
  let shim
  if (process.platform === "win32") {
    shim = path.join(binDir, "opencode-shim.cmd")
    await writeFile(shim, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, "utf8")
  } else {
    shim = path.join(binDir, "opencode-shim")
    await writeFile(shim, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, "utf8")
    await chmod(shim, 0o755)
  }
  const cfg = store.config
  const disabled = Object.fromEntries(Object.keys(cfg.providers).map((id) => [id, { enabled: false }]))
  await store.setConfig({
    ...cfg,
    providers: {
      ...disabled,
      opencode: {
        ...cfg.providers.opencode,
        enabled: true,
        model: "opencode/big-pickle",
      },
    },
  })
  // 内置 provider 的 executable 会被 normalizeConfig 重置为目录默认值，这里直接覆盖为测试 shim，
  // 避免误命中本机真实 opencode CLI。
  store.config.providers.opencode.executable = shim
  return record
}

test("OD-07：opencode Unexpected server error 首轮无副作用失败后剥离 #variant/--thinking 单次重试成功", async () => {
  const name = "retry-server-error"
  const workspace = path.join(tmpRoot, `${name}-ws`)
  await mkdir(workspace, { recursive: true })
  const store = await createStore(name)
  try {
    const record = await configureServerErrorProvider(store, name)
    const health = new mod.HealthService(store)
    const manager = new mod.TaskManager(store, health)
    const delegated = await manager.delegate(delegateInput(workspace), { cwd: workspace, additionalDirectories: [] })
    const taskId = delegated.tasks[0].id
    await manager.wait([taskId], undefined, 20_000, "all")
    const task = store.getTask(taskId)
    assert.equal(task.status, "succeeded", task.error ?? "")
    assert.equal(task.error, undefined)
    assert.equal(task.result, "retry-ok")

    const invocations = (await readFile(record, "utf8")).trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
    assert.equal(invocations.length, 2, `expected first attempt + one retry: ${JSON.stringify(invocations)}`)
    const modelOf = (argv) => argv[argv.indexOf("--model") + 1]
    assert.ok(invocations[0].includes("--thinking"), `首轮应带 --thinking: ${JSON.stringify(invocations[0])}`)
    assert.equal(modelOf(invocations[0]), "opencode/big-pickle#high", "首轮应带 #variant 思考档位后缀")
    assert.equal(invocations[1].includes("--thinking"), false, `重试不得再带 --thinking: ${JSON.stringify(invocations[1])}`)
    assert.equal(modelOf(invocations[1]), "opencode/big-pickle", "重试必须剥离 #variant 后缀")

    const retryEvents = task.events.filter((event) => event.data?.kind === "startup_arg_retry")
    assert.equal(retryEvents.length, 1, `expected exactly one startup_arg_retry: ${JSON.stringify(task.events)}`)
    const reason = String(retryEvents[0].data?.reason ?? "")
    assert.match(reason, /Unexpected server error/)
    assert.match(reason, /OD07-UPSTREAM-RESET-7F3A/, "startup_arg_retry.reason 必须保留 stderr 诊断留痕")
    const degradedFields = (task.degradedParams ?? []).map((item) => item.field)
    assert.ok(degradedFields.includes("reasoningEffort"), `degradedParams 应记录剥离 reasoningEffort: ${JSON.stringify(task.degradedParams)}`)
  } finally {
    await store.releaseWriterLock().catch(() => undefined)
  }
})
