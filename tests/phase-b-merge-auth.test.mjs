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
  toolsMod = await bundle("src/server/tools.ts", "tools")
  tasksMod = await bundle("src/server/tasks.ts", "tasks")
  healthMod = await bundle("src/server/health.ts", "health")
})

after(async () => {
  await stop()
  await rm(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }).catch(() => undefined)
})

test("0.26.0: worktree-merge.ts 和 merge 工具已物理移除", async () => {
  assert.equal(existsSync(path.join(root, "src/server/worktree-merge.ts")), false)
  const names = toolsMod.toolDefinitions().map((d) => d.name)
  assert.equal(names.includes("team_merge_apply"), false)
  assert.equal(names.includes("team_merge_undo"), false)
  assert.equal(names.includes("team_merge_preview"), false)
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
    "team_config_set",
    { patch: { maxParallel: 2 } },
    { additionalDirectories: [] },
    deps,
  )
  assert.equal(resNoNonce.isError, true)
  assert.match(resNoNonce.content[0].text, /sessionNonce/)

  const resBadNonce = await toolsMod.callTool(
    "team_task_retry",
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


