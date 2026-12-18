import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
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
let mergeMod
let toolsMod
let tasksMod
let healthMod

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
    mergeAudit: path.join(dataDir, "audit", "merges.jsonl"),
    writerLock: path.join(dataDir, "writer.lock.json"),
    tmp: path.join(dataDir, "tmp"),
  }
}

async function git(cwd, ...args) {
  return await execFileAsync("git", args, { cwd, windowsHide: true })
}

async function setupWorktreeRepo(name) {
  const data = path.join(tmpDir, `${name}-data`)
  const repo = path.join(tmpDir, `${name}-repo`)
  await mkdir(repo, { recursive: true })
  await git(repo, "init")
  await git(repo, "config", "user.name", "Test")
  await git(repo, "config", "user.email", "test@local")
  await writeFile(path.join(repo, "a.txt"), "hello\n", "utf8")
  await git(repo, "add", "a.txt")
  await git(repo, "commit", "-m", "init")

  const store = new storeMod.Store(makePaths(data))
  await store.init()
  const wtDir = path.join(data, "worktrees", `task_${name}`)
  await mkdir(path.dirname(wtDir), { recursive: true })
  await git(repo, "worktree", "add", "-b", `cli-team/task_${name}`, wtDir, "HEAD")

  await writeFile(path.join(wtDir, "a.txt"), "hello\nfeature change\n", "utf8")
  await writeFile(path.join(wtDir, "added.txt"), "new file\n", "utf8")

  const task = {
    id: `task_${name}`,
    runId: `run_${name}`,
    providerId: "qoder",
    providerName: "Qoder CLI",
    title: `merge ${name}`,
    prompt: "edit",
    mode: "edit",
    model: "",
    status: "succeeded",
    createdAt: new Date().toISOString(),
    cwd: repo,
    worktreePath: wtDir,
    branch: `cli-team/task_${name}`,
    resumeMode: "none",
    skillIds: [],
    injectedSkills: [],
    events: [],
    dependsOn: [],
    executionMode: "standalone",
    attempt: 1,
    progress: { phase: "done", label: "已完成" },
  }
  store.addTask(task)
  await store.flushAll()
  return { data, repo, wtDir, store, task }
}

before(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), "cli-team-phase-b-"))
  storeMod = await bundle("src/server/store.ts", "store")
  mergeMod = await bundle("src/server/worktree-merge.ts", "worktree-merge")
  toolsMod = await bundle("src/server/tools.ts", "tools")
  tasksMod = await bundle("src/server/tasks.ts", "tasks")
  healthMod = await bundle("src/server/health.ts", "health")
})

after(async () => {
  delete process.env.CLI_TEAM_MERGE_WORKTREE_REVIEW
  await stop()
  await rm(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }).catch(() => undefined)
})

test("applyWorktreeMerge 受开关门控，脏工作区拒绝自动 stash，一次性 token 不可重放，且支持 24h revert 撤销", async (t) => {
  const { data, repo, wtDir, store, task } = await setupWorktreeRepo("cycle")
  t.after(() => store.releaseWriterLock())

  delete process.env.CLI_TEAM_MERGE_WORKTREE_REVIEW
  const preview = await mergeMod.previewWorktreeMerge(store, { taskId: task.id })
  assert.equal(preview.canMerge, true)
  assert.ok(preview.confirmToken?.startsWith("mrg_"))

  await assert.rejects(
    mergeMod.applyWorktreeMerge(store, { taskId: task.id, confirmToken: preview.confirmToken }),
    /mergeWorktreeReview 开关未开启/,
  )

  process.env.CLI_TEAM_MERGE_WORKTREE_REVIEW = "1"
  // 同一 token 消费一次后不可重放；先重新预览并测试脏工作区拒绝。
  const preview2 = await mergeMod.previewWorktreeMerge(store, { taskId: task.id })
  await writeFile(path.join(repo, "dirty.txt"), "uncommitted\n", "utf8")
  await assert.rejects(
    mergeMod.applyWorktreeMerge(store, { taskId: task.id, confirmToken: preview2.confirmToken }),
    /绝不自动 stash/,
  )
  assert.equal(existsSync(path.join(repo, "dirty.txt")), true, "脏文件不得被 stash 或删除")
  await rm(path.join(repo, "dirty.txt"))

  // 令牌已在上面尝试时消费（或重新预览获得新鲜令牌），重用应失败
  await assert.rejects(
    mergeMod.applyWorktreeMerge(store, { taskId: task.id, confirmToken: preview2.confirmToken }),
    /confirmToken 无效/,
  )

  const preview3 = await mergeMod.previewWorktreeMerge(store, { taskId: task.id })
  const applied = await mergeMod.applyWorktreeMerge(store, { taskId: task.id, confirmToken: preview3.confirmToken })
  assert.equal(applied.status, "merged")
  assert.equal(applied.worktreeRemoved, false, "未确认清理时应保留 worktree")
  assert.equal(existsSync(wtDir), true)
  assert.equal(existsSync(path.join(repo, "added.txt")), true)

  const backupRes = await git(repo, "rev-parse", applied.backupRef)
  assert.equal(backupRes.stdout.trim(), applied.beforeHead)

  const auditRaw = await readFile(path.join(data, "audit", "merges.jsonl"), "utf8")
  const auditActions = auditRaw.trim().split(/\r?\n/).map((line) => JSON.parse(line).action)
  assert.ok(auditActions.includes("merge_apply_start"))
  assert.ok(auditActions.includes("merge_apply_succeeded"))

  // 24h 内安全撤销默认走 git revert -m 1
  const undone = await mergeMod.undoWorktreeMerge(store, { taskId: task.id })
  assert.equal(undone.status, "reverted")
  assert.equal(undone.method, "revert")
  assert.equal(existsSync(path.join(repo, "added.txt")), false, "revert 后新增文件应回滚")

  // 超 24h 窗口禁止撤销
  await store.updateTask(task.id, (cur) => {
    cur.mergeState = {
      ...cur.mergeState,
      status: "merged",
      mergedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
    }
  }, true)
  await assert.rejects(
    mergeMod.undoWorktreeMerge(store, { taskId: task.id }),
    /24 小时安全撤销窗口/,
  )
})

test("合并成功后仅在 removeWorktree && confirmRemoveWorktree 均为 true 时清理隔离 worktree", async (t) => {
  const { wtDir, store, task } = await setupWorktreeRepo("cleanup")
  t.after(() => store.releaseWriterLock())
  process.env.CLI_TEAM_MERGE_WORKTREE_REVIEW = "1"
  const preview = await mergeMod.previewWorktreeMerge(store, { taskId: task.id })
  const merged = await mergeMod.applyWorktreeMerge(store, {
    taskId: task.id,
    confirmToken: preview.confirmToken,
    removeWorktree: true,
    confirmRemoveWorktree: true,
  })
  assert.equal(merged.worktreeRemoved, true)
  assert.equal(existsSync(wtDir), false, "二次确认清理后 worktree 目录应已删除")
})

test("appOnly 敏感工具严格校验运行期 sessionNonce（防混淆代理）", async (t) => {
  const prevPluginRoot = process.env.CLI_TEAM_PLUGIN_ROOT
  process.env.CLI_TEAM_PLUGIN_ROOT = root
  t.after(() => {
    if (prevPluginRoot === undefined) delete process.env.CLI_TEAM_PLUGIN_ROOT
    else process.env.CLI_TEAM_PLUGIN_ROOT = prevPluginRoot
  })
  const data = path.join(tmpDir, "nonce-data")
  const store = new storeMod.Store(makePaths(data))
  await store.init()
  t.after(() => store.releaseWriterLock())
  const health = new healthMod.HealthService(store)
  const tasks = new tasksMod.TaskManager(store, health)
  const deps = { store, tasks, health }

  // 1. strict=true 工具在未传/伪造 sessionNonce 时直接拒绝
  const resNoNonce = await toolsMod.callTool(
    "team_merge_apply",
    { taskId: "t1", confirmToken: "mrg_fake" },
    { additionalDirectories: [] },
    deps,
  )
  assert.equal(resNoNonce.isError, true)
  assert.match(resNoNonce.content[0].text, /sessionNonce/)

  const resBadNonce = await toolsMod.callTool(
    "team_merge_undo",
    { taskId: "t1" },
    { additionalDirectories: [], sessionNonce: "forged-nonce-value" },
    deps,
  )
  assert.equal(resBadNonce.isError, true)
  assert.match(resBadNonce.content[0].text, /sessionNonce/)

  // 2. 通过 resourcesReadResult 下发 UI HTML（同进程模块实例内激活 uiIssued 与注入 <meta name="cli-team-nonce">）
  const uiRes = await toolsMod.resourcesReadResult(toolsMod.UI_RESOURCE_URI, store.paths, store)
  const html = uiRes?.contents?.[0]?.text ?? ""
  assert.equal(/data:text\/javascript/i.test(html), false, "MCP App HTML 严禁内含 data:text/javascript 脚本 URI（会被宿主 CSP 拦截导致白屏）")
  assert.equal(/<script[^>]+type=["']importmap["']/i.test(html), false, "MCP App HTML 严禁注入 importmap 外部脚本映射")
  const nonceMatch = /<meta\s+name="cli-team-nonce"\s+content="([a-f0-9]+)"/i.exec(html)
  assert.ok(nonceMatch?.[1], "UI HTML 必须注入运行期 cli-team-nonce meta 标签")
  const validNonce = nonceMatch[1]

  const approveBlocked = await toolsMod.callTool(
    "team_approve",
    { taskId: "t_missing", decision: "allow" },
    { additionalDirectories: [] },
    deps,
  )
  assert.equal(approveBlocked.isError, true)
  assert.match(approveBlocked.content[0].text, /sessionNonce/)

  // Task owner verification blocks cross-session tampering
  store.addRun({ id: "run_owner", title: "owner", createdAt: new Date().toISOString(), taskIds: ["t_owned"], status: "completed", executionMode: "standalone" })
  store.addTask({
    id: "t_owned",
    runId: "run_owner",
    sessionId: "sess_owner_A",
    providerId: "qoder",
    providerName: "Qoder CLI",
    title: "owned",
    prompt: "p",
    mode: "read",
    model: "",
    status: "failed",
    createdAt: new Date().toISOString(),
    cwd: root,
    resumeMode: "none",
    skillIds: [],
    injectedSkills: [],
    events: [],
    progress: { phase: "done", label: "失败" },
    dependsOn: [],
    executionMode: "standalone",
    attempt: 1,
  })
  const crossOwnerRetry = await toolsMod.callTool(
    "team_task_retry",
    { taskId: "t_owned" },
    { additionalDirectories: [], sessionId: "sess_other_B", sessionNonce: validNonce },
    deps,
  )
  assert.equal(crossOwnerRetry.isError, true)
  assert.match(crossOwnerRetry.content[0].text, /归属校验失败/)

  const approveAuthed = await toolsMod.callTool(
    "team_approve",
    { taskId: "t_missing", decision: "allow" },
    { additionalDirectories: [], sessionNonce: validNonce },
    deps,
  )
  assert.equal(approveAuthed.isError, true)
  assert.doesNotMatch(approveAuthed.content[0].text, /sessionNonce/)
})

test("TOCTOU guard blocks apply when worktree content changes after preview, and blocks running tasks", async (t) => {
  const { wtDir, store, task } = await setupWorktreeRepo("toctou")
  t.after(() => store.releaseWriterLock())
  process.env.CLI_TEAM_MERGE_WORKTREE_REVIEW = "1"

  // Running task cannot be previewed or merged
  await store.updateTask(task.id, (cur) => { cur.status = "running" })
  await assert.rejects(() => mergeMod.previewWorktreeMerge(store, { taskId: task.id }), /等待任务完成/)
  await store.updateTask(task.id, (cur) => { cur.status = "succeeded" })

  const preview = await mergeMod.previewWorktreeMerge(store, { taskId: task.id })
  assert.equal(preview.canMerge, true)
  // Tamper worktree file after preview
  await writeFile(path.join(wtDir, "added.txt"), "tampered after preview\n", "utf8")
  await assert.rejects(
    () => mergeMod.applyWorktreeMerge(store, { taskId: task.id, confirmToken: preview.confirmToken }),
    /TOCTOU/,
  )
})
