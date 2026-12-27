import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { build, stop } from "esbuild"

const execFileAsync = promisify(execFile)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
let tmpDir
let storeMod
let healthMod
let tasksMod
let worktreeMod
let headlessMod

async function bundle(entry, name) {
  const out = path.join(tmpDir, `${name}.mjs`)
  const res = await build({
    entryPoints: [path.join(root, entry)],
    outfile: out,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    write: false,
  })
  await writeFile(out, res.outputFiles[0].contents)
  return import(pathToFileURL(out).href)
}

function makePaths(dataDir) {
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

async function git(cwd, ...args) {
  return await execFileAsync("git", args, { cwd, windowsHide: true })
}

before(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), "ctc-phase-a-"))
  storeMod = await bundle("src/server/store.ts", "store")
  healthMod = await bundle("src/server/health.ts", "health")
  tasksMod = await bundle("src/server/tasks.ts", "tasks")
  worktreeMod = await bundle("src/server/runtime/workspace-guard.ts", "workspace-guard")
  headlessMod = await bundle("src/server/task-headless.ts", "task-headless")
})

after(async () => {
  await stop()
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }).catch(() => undefined)
})

test("empty_output_exit_zero fails read task even with tool calls and succeeds only in edit mode with verified changes", async (t) => {
  const dataDir = path.join(tmpDir, "zero-out-data")
  const workspace = path.join(tmpDir, "zero-out-ws")
  await mkdir(dataDir, { recursive: true })
  await mkdir(workspace, { recursive: true })
  const store = new storeMod.Store(makePaths(dataDir))
  await store.init()
  t.after(() => store.releaseWriterLock())

  const emptyCli = path.join(tmpDir, "empty-exit0.mjs")
  await writeFile(emptyCli, "process.exit(0);\n", "utf8")
  const toolCli = path.join(tmpDir, "tool-exit0.mjs")
  await writeFile(
    toolCli,
    `process.stdout.write(JSON.stringify({ type: "tool_call", name: "Write", input: { file: "a.txt" } }) + "\\n");\nprocess.exit(0);\n`,
    "utf8",
  )

  await store.patchConfig({
    providers: {
      empty: {
        name: "Empty",
        executable: process.execPath,
        enabled: true,
        model: "",
        color: "#111111",
        custom: { name: "Empty", executable: process.execPath, args: [emptyCli], promptMode: "arg", outputFormat: "ndjson", color: "#111111" },
      },
      tooled: {
        name: "Tooled",
        executable: process.execPath,
        enabled: true,
        model: "",
        color: "#222222",
        custom: { name: "Tooled", executable: process.execPath, args: [toolCli], promptMode: "arg", outputFormat: "ndjson", color: "#222222" },
      },
    },
  })

  const health = new healthMod.HealthService(store)
  const manager = new tasksMod.TaskManager(store, health)
  const res1 = await manager.delegate({ tasks: [{ providerId: "empty", prompt: "hi", mode: "read", cwd: workspace }] }, { cwd: workspace, additionalDirectories: [] })
  const waited1 = await manager.wait([res1.tasks[0].id], undefined, 10_000, "all")
  assert.equal(waited1.tasks[0].status, "failed")
  assert.match(waited1.tasks[0].error ?? "", /empty_output_exit_zero/)

  // Read-only task calling tools without any assistant text output MUST still fail empty_output_exit_zero
  const resReadTool = await manager.delegate({ tasks: [{ providerId: "tooled", prompt: "hi", mode: "read", cwd: workspace }] }, { cwd: workspace, additionalDirectories: [] })
  const waitedReadTool = await manager.wait([resReadTool.tasks[0].id], undefined, 10_000, "all")
  assert.equal(waitedReadTool.tasks[0].status, "failed")
  assert.match(waitedReadTool.tasks[0].error ?? "", /empty_output_exit_zero/)

  const res2 = await manager.delegate({ tasks: [{ providerId: "tooled", prompt: "hi", mode: "edit", worktree: false, cwd: workspace }] }, { cwd: workspace, additionalDirectories: [] })
  const waited2 = await manager.wait([res2.tasks[0].id], undefined, 10_000, "all")
  assert.equal(waited2.tasks[0].status, "succeeded")
  assert.match(waited2.tasks[0].result ?? "", /检测到文件\/工具变更/)
})

test("classifyDoubaoInternalNoise collapses info im_request_* noise while preserving warn/error", () => {
  const infoLine = `[cli-chat] {"level":"info","eventName":"im_request_finished","meta":{"cmd":2100}}`
  const warnLine = `[cli-chat] {"level":"warn","eventName":"im_request_finished","meta":{"cmd":2100}}`
  assert.equal(headlessMod.classifyDoubaoInternalNoise(infoLine).isNoise, true)
  assert.equal(headlessMod.classifyDoubaoInternalNoise(warnLine).isNoise, false)
})

test("team_task_detail detailPage paginates result and events with explicit truncation metadata", async (t) => {
  const dataDir = path.join(tmpDir, "detail-page-data")
  const workspace = path.join(tmpDir, "detail-page-ws")
  await mkdir(dataDir, { recursive: true })
  await mkdir(workspace, { recursive: true })
  const store = new storeMod.Store(makePaths(dataDir))
  await store.init()
  t.after(() => store.releaseWriterLock())

  const bigResult = "A".repeat(80 * 1024)
  store.addRun({ id: "run_big", title: "big", createdAt: new Date().toISOString(), taskIds: ["task_big"], status: "completed", executionMode: "standalone" })
  store.addTask({
    id: "task_big",
    runId: "run_big",
    providerId: "qoder",
    providerName: "Qoder CLI",
    title: "big",
    prompt: "p",
    mode: "read",
    model: "",
    status: "succeeded",
    createdAt: new Date().toISOString(),
    cwd: workspace,
    resumeMode: "none",
    skillIds: [],
    injectedSkills: [],
    events: Array.from({ length: 10 }, (_x, i) => ({ seq: i + 1, at: new Date().toISOString(), type: "message", role: "assistant", text: `msg-${i + 1}` })),
    result: bigResult,
    progress: { phase: "done", label: "已完成" },
    dependsOn: [],
    executionMode: "standalone",
    attempt: 1,
  })
  const manager = new tasksMod.TaskManager(store, new healthMod.HealthService(store))
  const page1 = await manager.detailPage("task_big", { eventLimit: 4, eventOffset: 2, resultOffset: 0, resultLimit: 4096 })
  assert.equal(page1.truncation.resultTruncated, true)
  assert.equal(page1.truncation.hasMoreResult, true)
  assert.equal(page1.truncation.resultReturnedBytes, 4096)
  assert.equal(page1.truncation.eventsTotal, 10)
  assert.equal(page1.truncation.eventsReturned, 4)
  assert.equal(page1.truncation.hasMoreEvents, true)
  assert.equal(page1.task.events[0].text, "msg-3")

  const fullPage = await manager.detailPage("task_big", { fullResult: true })
  assert.equal(fullPage.truncation.resultTruncated, false)
  assert.equal(fullPage.truncation.hasMoreResult, false)
  assert.equal(fullPage.task.result.length, 80 * 1024)

  // Multi-byte UTF-8 boundary slicing must never emit U+FFFD replacement chars
  store.addTask({
    id: "task_utf8",
    runId: "run_big",
    providerId: "qoder",
    providerName: "Qoder CLI",
    title: "utf8",
    prompt: "p",
    mode: "read",
    model: "",
    status: "succeeded",
    createdAt: new Date().toISOString(),
    cwd: workspace,
    resumeMode: "none",
    skillIds: [],
    injectedSkills: [],
    events: [],
    result: "中".repeat(500),
    progress: { phase: "done", label: "已完成" },
    dependsOn: [],
    executionMode: "standalone",
    attempt: 1,
  })
  const utf8Page = await manager.detailPage("task_utf8", { resultOffset: 1, resultLimit: 1024 })
  assert.equal(utf8Page.task.result.includes("\uFFFD"), false)
})

test("assertRealpathInside enforces symlink/junction boundaries", async (t) => {
  const rootDir = path.join(tmpDir, "rp-root")
  const outsideDir = path.join(tmpDir, "rp-outside")
  await mkdir(rootDir, { recursive: true })
  await mkdir(outsideDir, { recursive: true })
  const linkPath = path.join(rootDir, "escape-link")
  try {
    await symlink(outsideDir, linkPath, process.platform === "win32" ? "junction" : "dir")
  } catch (err) {
    t.skip(`symlink/junction creation unavailable: ${err.message}`)
    return
  }
  await assert.rejects(
    () => worktreeMod.assertRealpathInside(rootDir, linkPath, "工作目录"),
    /超出允许边界/,
  )
})

test("0.26.0 removes built-in worktree review/merge modules", async () => {
  const { existsSync } = await import("node:fs")
  assert.equal(existsSync(path.join(root, "src/server/task-worktree.ts")), false)
  assert.equal(existsSync(path.join(root, "src/server/worktree-merge.ts")), false)
})
