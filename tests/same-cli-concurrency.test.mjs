import { after, test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { build as esbuild, stop as stopEsbuild } from "esbuild"

const execFileAsync = promisify(execFile)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
if (process.platform === "win32") {
  const NODE_DIR = "C:\\Program Files\\nodejs"
  process.env.PATH = `${NODE_DIR};${process.env.PATH ?? ""}`
}

const TERMINAL = new Set(["succeeded", "failed", "cancelled", "interrupted", "blocked_by_upstream"])

const MOCK_SOURCE = String.raw`import { appendFileSync, existsSync, writeFileSync } from "node:fs"
const log = process.env.MOCK_LOG
const args = process.argv.slice(2)
const id = process.env.CLI_TEAM_TASK_ID || "unknown"
const text = args.join("\n")
if (log) appendFileSync(log, JSON.stringify({ ev: "start", at: Date.now(), id, args }) + "\n")
process.stdout.write(JSON.stringify({ type: "step_start", session_id: "mock-" + id }) + "\n")
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
if (text.includes("MOCK_HOLD")) {
  const release = process.env.MOCK_RELEASE
  const deadline = Date.now() + 60000
  while (!release || !existsSync(release)) {
    if (Date.now() > deadline) process.exit(19)
    await sleep(40)
  }
}
else if (text.includes("MOCK_SLOW")) await sleep(700)
if (text.includes("MOCK_MODIFY")) writeFileSync("shared.txt", "changed by " + id + "\n")
if (text.includes("MOCK_MODIFY_SLOW")) await sleep(900)
if (log) appendFileSync(log, JSON.stringify({ ev: "end", at: Date.now(), id }) + "\n")
process.stdout.write(JSON.stringify({ type: "result", result: "mock done " + id }) + "\n")
`

let serverPromise
let bundleDir
after(async () => {
  await stopEsbuild()
  if (bundleDir) await rm(bundleDir, { recursive: true, force: true }).catch(() => undefined)
})
function loadServer() {
  if (!serverPromise) {
    serverPromise = (async () => {
      bundleDir = await mkdtemp(path.join(tmpdir(), "ctc-bundle-"))
      const outfile = path.join(bundleDir, "server-bundle.mjs")
      const entry = [
        `export { TaskManager } from ${JSON.stringify(path.join(root, "src/server/tasks.ts"))}`,
        `export { Store } from ${JSON.stringify(path.join(root, "src/server/store.ts"))}`,
        `export { HealthService } from ${JSON.stringify(path.join(root, "src/server/health.ts"))}`,
      ].join("\n")
      await esbuild({
        stdin: { contents: entry, resolveDir: root, loader: "ts", sourcefile: "concurrency-test-entry.ts" },
        bundle: true,
        platform: "node",
        format: "esm",
        target: "node22",
        outfile,
        logLevel: "silent",
      })
      return await import(pathToFileURL(outfile).href)
    })()
  }
  return serverPromise
}

function makePaths(data) {
  return {
    root,
    data,
    config: path.join(data, "config.json"),
    runs: path.join(data, "runs.json"),
    health: path.join(data, "health.json"),
    modelsCache: path.join(data, "models-cache.json"),
    tasks: path.join(data, "tasks"),
    logs: path.join(data, "logs"),
    worktrees: path.join(data, "worktrees"),
    bundles: path.join(data, "bundles"),
    assets: path.join(data, "assets"),
    avatars: path.join(data, "avatars"),
    auditDir: path.join(data, "audit"),
    approvalAudit: path.join(data, "audit", "approvals.jsonl"),
    tmp: path.join(data, "tmp"),
  }
}

async function openServer(baseDir, options = {}) {
  const { Store, HealthService, TaskManager } = await loadServer()
  const store = new Store(makePaths(path.join(baseDir, "data")))
  await store.init()
  store.config.selectionMode = "auto"
  if (options.maxParallel) store.config.maxParallel = options.maxParallel
  if (options.perProvider) store.config.maxParallelPerProvider = options.perProvider
  options.customize?.(store.config)
  const health = new HealthService(store)
  const manager = new TaskManager(store, health)
  return { store, health, manager }
}

function cleanupTest(t, baseDir, store, manager) {
  t.after(async () => {
    await manager.shutdown().catch(() => undefined)
    await store.releaseWriterLock().catch(() => undefined)
    delete process.env.MOCK_LOG
    delete process.env.MOCK_RELEASE
    await rm(baseDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }).catch(() => undefined)
  })
}

async function writeMockCli(dir) {
  const script = path.join(dir, "mock-cli.mjs")
  if (process.platform !== "win32") {
    await writeFile(script, `#!/usr/bin/env node\n${MOCK_SOURCE}`, "utf8")
    await chmod(script, 0o755)
    return { script, shim: script }
  }
  await writeFile(script, MOCK_SOURCE, "utf8")
  const shim = path.join(dir, "mock-cli.cmd")
  await writeFile(shim, '@echo off\r\n"%~dp0mock-cli.mjs" %*\r\n', "utf8")
  return { script, shim }
}

function customProvider(id, shim) {
  return {
    id,
    name: id,
    executable: shim,
    enabled: true,
    model: "",
    color: "#888888",
    installUrl: "",
    homepageUrl: "",
    updateUrl: "",
    commands: { version: [], auth: [], update: [] },
    custom: {
      id,
      name: id,
      executable: shim,
      args: [],
      promptMode: "arg",
      outputFormat: "text",
      color: "#888888",
    },
  }
}

async function git(cwd, args) {
  return await execFileAsync("git", args, { cwd, windowsHide: true })
}

async function initRepo(dir) {
  await mkdir(dir, { recursive: true })
  await git(dir, ["init"])
  await git(dir, ["config", "user.email", "test@example.com"])
  await git(dir, ["config", "user.name", "test"])
  await writeFile(path.join(dir, "data.txt"), "base\n", "utf8")
  await git(dir, ["add", "."])
  await git(dir, ["commit", "-m", "init"])
}

function readLog(logPath) {
  return readFile(logPath, "utf8").then((text) =>
    text
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  )
}

async function waitFor(predicate, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  throw new Error("等待条件超时")
}

function intervalFor(entries, id) {
  const start = entries.find((entry) => entry.id === id && entry.ev === "start")
  const end = [...entries].reverse().find((entry) => entry.id === id && entry.ev === "end")
  if (!start || !end) throw new Error(`mock 日志缺少任务区间: ${id}`)
  return { start: start.at, end: end.at }
}

test("全局 maxParallel 与单 Provider 并发上限：第 3 个同 Provider 任务排队接力", async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), "ctc-conc-1-"))
  const repo = path.join(base, "repo")
  await mkdir(repo, { recursive: true })
  const { shim } = await writeMockCli(base)
  const logPath = path.join(base, "mock.log")
  process.env.MOCK_LOG = logPath
  const { store, manager } = await openServer(base, {
    maxParallel: 12,
    perProvider: 2,
    customize: (config) => {
      config.providers = { mockp: customProvider("mockp", shim) }
    },
  })
  cleanupTest(t, base, store, manager)

  const result = await manager.delegate(
    {
      executionMode: "parallel",
      tasks: [0, 1, 2].map((index) => ({
        providerId: "mockp",
        mode: "read",
        cwd: repo,
        prompt: `MOCK_SLOW 任务 ${index}`,
      })),
    },
    { cwd: repo, additionalDirectories: [] },
  )

  assert.deepEqual(result.tasks.map((task) => task.instanceNumber), [1, 2, 3])
  const info = manager.schedulerInfo()
  assert.equal(info.maxParallel, 12)
  assert.equal(info.maxParallelPerProvider, 2)
  assert.ok(typeof info.activeByProvider === "object" && info.activeByProvider !== null)
  assert.equal(info.readOnlyMode, false)

  const ids = result.tasks.map((task) => task.id)
  await waitFor(() => ids.every((id) => TERMINAL.has(store.getTask(id)?.status)))
  for (const id of ids) {
    const task = store.getTask(id)
    assert.equal(task?.status, "succeeded", JSON.stringify(task))
  }
  await waitFor(async () => {
    try {
      const entries = await readLog(logPath)
      return ids.every((id) => entries.some((entry) => entry.id === id && entry.ev === "start") && entries.some((entry) => entry.id === id && entry.ev === "end"))
    } catch {
      return false
    }
  })

  const entries = await readLog(logPath)
  const first = intervalFor(entries, ids[0])
  const second = intervalFor(entries, ids[1])
  const third = intervalFor(entries, ids[2])
  // 前两个同 Provider 任务真并发。
  assert.ok(second.start < first.end, "第 1、2 个任务应并发重叠")
  // 第三个必须等到前两个之一结束后才开始。
  assert.ok(third.start >= Math.min(first.end, second.end) - 20, "第 3 个任务应排队接力而非并发")
})

test("同 CLI 并发运行期间跟进任务强制禁用 -c / --continue", async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), "ctc-conc-2-"))
  const repo = path.join(base, "repo")
  await mkdir(repo, { recursive: true })
  const { shim } = await writeMockCli(base)
  const logPath = path.join(base, "mock.log")
  const releasePath = path.join(base, "release")
  process.env.MOCK_LOG = logPath
  process.env.MOCK_RELEASE = releasePath
  const { store, manager } = await openServer(base, {
    maxParallel: 12,
    perProvider: 2,
    customize: (config) => {
      config.providers.opencode.enabled = true
      config.providers.opencode.executable = shim
      config.providers.opencode.model = ""
    },
  })
  cleanupTest(t, base, store, manager)

  const result = await manager.delegate(
    {
      executionMode: "parallel",
      tasks: [
        { providerId: "opencode", mode: "read", cwd: repo, prompt: "MOCK_HOLD 长任务" },
        { providerId: "opencode", mode: "read", cwd: repo, prompt: "MOCK_QUICK 短任务" },
      ],
    },
    { cwd: repo, additionalDirectories: [] },
  )
  const holdId = result.tasks[0].id
  const quickId = result.tasks[1].id

  await waitFor(() => store.getTask(holdId)?.status === "running")
  await waitFor(() => store.getTask(quickId)?.status === "succeeded")
  assert.equal(store.getTask(holdId)?.status, "running", "hold task must remain active until the explicit release event")
  assert.ok(store.getTask(quickId)?.providerSessionId, "quick task must record a provider session id")

  await manager.send(quickId, "please continue 跟进", { cwd: repo, additionalDirectories: [] })
  await waitFor(() => {
    const task = store.getTask(quickId)
    return task?.status === "succeeded" && task.attempt >= 2
  })

  const entries = await readLog(logPath)
  const followUp = entries.find(
    (entry) => entry.id === quickId && entry.ev === "start" && entry.args.some((arg) => arg.includes("please continue")),
  )
  assert.ok(followUp, "应记录到跟进任务的命令行")
  assert.ok(!followUp.args.includes("--continue"), "跟进命令行不得包含 --continue")
  assert.ok(!followUp.args.includes("-c"), "跟进命令行不得包含 -c")
  assert.ok(!followUp.args.includes("--session"), "跟进命令行不得包含 --session")

  const task = store.getTask(quickId)
  assert.equal(task.resumeMode, "context")
  assert.ok(
    task.events.some((event) => event.data?.kind === "continue_disabled_concurrent"),
    "应产出 continue_disabled_concurrent 状态事件",
  )

  await writeFile(releasePath, "go")
  await waitFor(() => TERMINAL.has(store.getTask(holdId)?.status))
  assert.equal(store.getTask(holdId)?.status, "succeeded", JSON.stringify(store.getTask(holdId)))
})

test("doubao headless follow-up never uses --resume/-c and falls back to context", async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), "ctc-conc-doubao-"))
  const repo = path.join(base, "repo")
  await mkdir(repo, { recursive: true })
  const { shim } = await writeMockCli(base)
  const logPath = path.join(base, "mock.log")
  process.env.MOCK_LOG = logPath
  const { store, manager } = await openServer(base, {
    customize: (config) => {
      config.providers.doubao.enabled = true
      config.providers.doubao.executable = shim
      config.providers.doubao.model = ""
    },
  })
  cleanupTest(t, base, store, manager)

  const result = await manager.delegate(
    { tasks: [{ providerId: "doubao", mode: "read", cwd: repo, prompt: "MOCK_QUICK doubao 首轮" }] },
    { cwd: repo, additionalDirectories: [] },
  )
  const taskId = result.tasks[0].id
  await waitFor(() => store.getTask(taskId)?.status === "succeeded")
  const before = store.getTask(taskId)
  assert.ok(before?.providerSessionId, "doubao task must record a provider session id")

  await manager.send(taskId, "MOCK_QUICK doubao 跟进", { cwd: repo, additionalDirectories: [] })
  await waitFor(() => {
    const task = store.getTask(taskId)
    return task?.status === "succeeded" && task.attempt >= 2
  })

  const entries = await readLog(logPath)
  const followUp = entries.find(
    (entry) => entry.id === taskId && entry.ev === "start" && entry.args.some((arg) => arg.includes("doubao 跟进")),
  )
  assert.ok(followUp, "应记录到 doubao 跟进命令行")
  assert.ok(!followUp.args.includes("--resume"), "doubao headless 不得包含 --resume")
  assert.ok(!followUp.args.includes("-c"), "doubao headless 不得包含 -c")
  assert.ok(!followUp.args.includes("--continue"), "doubao headless 不得包含 --continue")

  const after = store.getTask(taskId)
  assert.equal(after?.resumeMode, "context")
  assert.equal(after?.model, before?.model)
  assert.equal(after?.mode, before?.mode)
  assert.equal(after?.pendingApprovals, undefined)
})

test("scopePaths 重叠预警与终态交叉修改文件预警", async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), "ctc-conc-3-"))
  const repo = path.join(base, "repo")
  await initRepo(repo)
  const { shim } = await writeMockCli(base)
  const logPath = path.join(base, "mock.log")
  process.env.MOCK_LOG = logPath
  const { store, manager } = await openServer(base, {
    maxParallel: 12,
    perProvider: 2,
    customize: (config) => {
      config.providers = { mockp: customProvider("mockp", shim) }
    },
  })
  cleanupTest(t, base, store, manager)

  const result = await manager.delegate(
    {
      executionMode: "serial",
      tasks: [
        {
          providerId: "mockp",
          mode: "edit",
          cwd: repo,
          prompt: "MOCK_MODIFY_FAST 修改共享文件",
          scopePaths: ["src/shared"],
        },
        {
          providerId: "mockp",
          mode: "edit",
          cwd: repo,
          prompt: "MOCK_MODIFY_SLOW 修改共享文件",
          scopePaths: ["src/shared/utils"],
        },
      ],
    },
    { cwd: repo, additionalDirectories: [] },
  )
  const [fastId, slowId] = result.tasks.map((task) => task.id)

  for (const task of result.tasks) {
    assert.ok(
      task.events.some((event) => event.data?.kind === "scope_overlap"),
      "声明重叠 scopePaths 时应在任务事件中产出 scope_overlap",
    )
  }

  await waitFor(() => TERMINAL.has(store.getTask(fastId)?.status) && store.getTask(fastId)?.status === "succeeded")
  await waitFor(() => TERMINAL.has(store.getTask(slowId)?.status) && store.getTask(slowId)?.status === "succeeded")
  // 交叉修改探测在终态后异步落盘，不阻断终态；测试等待记录完成。
  await waitFor(() => store.getTask(fastId)?.modifiedFiles?.includes("shared.txt"))
  await waitFor(() => store.getTask(slowId)?.crossModifiedFiles?.includes("shared.txt"))

  const fast = store.getTask(fastId)
  const slow = store.getTask(slowId)
  assert.ok(fast.modifiedFiles?.includes("shared.txt"), "先完成任务应记录 modifiedFiles")
  assert.ok(slow.modifiedFiles?.includes("shared.txt"), "后完成任务应记录 modifiedFiles")
  assert.ok(slow.crossModifiedFiles?.includes("shared.txt"), "后完成任务应记录 crossModifiedFiles")
  const crossEvent = slow.events.find((event) => event.data?.kind === "cross_modified_files")
  assert.ok(crossEvent, "后完成任务应产出 cross_modified_files 事件")
  assert.ok(crossEvent.data.files.includes("shared.txt"))
  assert.ok(crossEvent.data.peerTaskIds.includes(fastId))
})
