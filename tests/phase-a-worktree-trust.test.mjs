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
  worktreeMod = await bundle("src/server/task-worktree.ts", "task-worktree")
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

test("resolveProviderEnv and assertRealpathInside enforce WSL model and symlink/junction boundaries", async (t) => {
  assert.deepEqual(worktreeMod.resolveProviderEnv({ executable: "qodercli" }), { host: "windows" })
  // 0.22.1 收窄：仅 win32 下将 "/" 前缀可执行路径推断为 WSL，POSIX 下保持本机默认。
  assert.deepEqual(
    worktreeMod.resolveProviderEnv({ executable: "/usr/bin/qodercli" }, "Ubuntu-24.04"),
    process.platform === "win32" ? { host: "wsl", distro: "Ubuntu-24.04" } : { host: "windows" },
  )
  assert.deepEqual(
    worktreeMod.resolveProviderEnv({ executable: "qodercli", env: { host: "wsl", distro: "Debian" } }),
    { host: "wsl", distro: "Debian" },
  )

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

test("reviewWorktreeChanges and previewWorktreeMerge inspect uncommitted worktree, dirty workspace, and conflicts without side effects", async (t) => {
  const repo = path.join(tmpDir, "git-repo")
  const dataDir = path.join(tmpDir, "git-data")
  await mkdir(repo, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await git(repo, "init")
  await git(repo, "config", "user.email", "test@example.com")
  await git(repo, "config", "user.name", "Test User")
  await writeFile(path.join(repo, "app.txt"), "line1\nline2\n", "utf8")
  await git(repo, "add", "app.txt")
  await git(repo, "commit", "-m", "init")

  const store = new storeMod.Store(makePaths(dataDir))
  await store.init()
  t.after(() => store.releaseWriterLock())

  const wtPath = path.join(dataDir, "worktrees", "task_wt_1")
  await mkdir(path.dirname(wtPath), { recursive: true })
  await git(repo, "worktree", "add", "-b", "cli-team/task_wt_1", wtPath, "HEAD")

  // Uncommitted edit + untracked file in worktree
  await writeFile(path.join(wtPath, "app.txt"), "line1\nline2-from-wt\n", "utf8")
  await writeFile(path.join(wtPath, "extra.txt"), "hello extra\n", "utf8")

  store.addRun({ id: "run_wt", title: "wt", createdAt: new Date().toISOString(), taskIds: ["task_wt_1"], status: "completed", executionMode: "standalone" })
  store.addTask({
    id: "task_wt_1",
    runId: "run_wt",
    providerId: "qoder",
    providerName: "Qoder CLI",
    title: "wt-edit",
    prompt: "edit",
    mode: "edit",
    model: "",
    status: "succeeded",
    createdAt: new Date().toISOString(),
    cwd: repo,
    worktreePath: wtPath,
    branch: "cli-team/task_wt_1",
    resumeMode: "none",
    skillIds: [],
    injectedSkills: [],
    events: [],
    progress: { phase: "done", label: "已完成" },
    dependsOn: [],
    executionMode: "standalone",
    attempt: 1,
  })

  const review = await worktreeMod.reviewWorktreeChanges(store, { taskId: "task_wt_1" })
  assert.ok(review.files.some((f) => f.path === "app.txt"))
  assert.ok(review.files.some((f) => f.path === "extra.txt" && f.status === "U"))
  assert.match(review.diff, /line2-from-wt/)
  assert.match(review.diff, /hello extra/)

  const cleanPreview = await worktreeMod.previewWorktreeMerge(store, { taskId: "task_wt_1" })
  assert.equal(cleanPreview.hasUncommittedChanges, true)
  assert.equal(cleanPreview.dirtyWorkspace, false)
  assert.equal(cleanPreview.hasConflicts, false)
  assert.equal(cleanPreview.canMerge, true)

  // Dirty main workspace blocks merge without auto-stashing
  await writeFile(path.join(repo, "dirty.txt"), "uncommitted main\n", "utf8")
  const dirtyPreview = await worktreeMod.previewWorktreeMerge(store, { taskId: "task_wt_1" })
  assert.equal(dirtyPreview.dirtyWorkspace, true)
  assert.equal(dirtyPreview.canMerge, false)
  assert.ok(dirtyPreview.dirtyFiles.includes("dirty.txt"))
  await rm(path.join(repo, "dirty.txt"))

  // Conflicting commit on main triggers conflict detection via git merge-tree --write-tree
  await writeFile(path.join(repo, "app.txt"), "line1\nline2-from-main\n", "utf8")
  await git(repo, "add", "app.txt")
  await git(repo, "commit", "-m", "main edit")
  const conflictPreview = await worktreeMod.previewWorktreeMerge(store, { taskId: "task_wt_1" })
  assert.equal(conflictPreview.hasConflicts, true)
  assert.equal(conflictPreview.canMerge, false)
  assert.ok(conflictPreview.conflictFiles.includes("app.txt"))

  // Committed change on worktree branch MUST appear in reviewWorktreeChanges
  const wtCommittedPath = path.join(dataDir, "worktrees", "task_wt_committed")
  await git(repo, "worktree", "add", "-b", "cli-team/task_wt_committed", wtCommittedPath, "HEAD")
  await writeFile(path.join(wtCommittedPath, "committed.txt"), "committed change\n", "utf8")
  await git(wtCommittedPath, "add", "committed.txt")
  await git(wtCommittedPath, "commit", "-m", "committed in worktree")
  store.addTask({
    id: "task_wt_committed",
    runId: "run_wt",
    providerId: "qoder",
    providerName: "Qoder CLI",
    title: "wt-committed",
    prompt: "edit",
    mode: "edit",
    model: "",
    status: "succeeded",
    createdAt: new Date().toISOString(),
    cwd: repo,
    worktreePath: wtCommittedPath,
    branch: "cli-team/task_wt_committed",
    resumeMode: "none",
    skillIds: [],
    injectedSkills: [],
    events: [],
    progress: { phase: "done", label: "已完成" },
    dependsOn: [],
    executionMode: "standalone",
    attempt: 1,
  })
  const committedRev = await worktreeMod.reviewWorktreeChanges(store, { taskId: "task_wt_committed" })
  assert.ok(committedRev.files.some((f) => f.path === "committed.txt"))
  assert.match(committedRev.diff, /\+committed change/)
})
