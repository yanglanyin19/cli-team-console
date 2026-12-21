import assert from "node:assert/strict"
import { execFile, spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { build, stop } from "esbuild"
import { evaluateBuildProvenance } from "../scripts/check.mjs"

const execFileAsync = promisify(execFile)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
let tmpDir
let prevPluginRoot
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

function makeTask(overrides = {}) {
  return {
    id: "t_base",
    runId: "run_base",
    providerId: "qoder",
    providerName: "Qoder CLI",
    title: "task",
    prompt: "prompt",
    mode: "read",
    model: "",
    status: "failed",
    createdAt: new Date().toISOString(),
    cwd: root,
    resumeMode: "none",
    skillIds: [],
    injectedSkills: [],
    events: [],
    dependsOn: [],
    executionMode: "standalone",
    attempt: 1,
    progress: { phase: "done", label: "失败" },
    ...overrides,
  }
}

async function createDeps(name) {
  const data = path.join(tmpDir, `${name}-data`)
  const store = new storeMod.Store(makePaths(data))
  await store.init()
  const health = new healthMod.HealthService(store)
  const tasks = new tasksMod.TaskManager(store, health)
  return { data, store, health, tasks, deps: { store, tasks, health } }
}

async function getNonce(store) {
  const uiRes = await toolsMod.resourcesReadResult(toolsMod.UI_RESOURCE_URI, store.paths, store)
  const html = uiRes?.contents?.[0]?.text ?? ""
  const match = /<meta\s+name="cli-team-nonce"\s+content="([a-f0-9]+)"/i.exec(html)
  assert.ok(match?.[1], "UI HTML must expose the runtime nonce")
  return match[1]
}

async function waitFor(fn, timeoutMs = 20_000, label = "waitFor") {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = await fn()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`${label} timed out after ${timeoutMs}ms`)
}

before(async () => {
  prevPluginRoot = process.env.CLI_TEAM_PLUGIN_ROOT
  process.env.CLI_TEAM_PLUGIN_ROOT = root
  tmpDir = await mkdtemp(path.join(os.tmpdir(), "cli-team-batch1-"))
  storeMod = await bundle("src/server/store.ts", "store")
  toolsMod = await bundle("src/server/tools.ts", "tools")
  tasksMod = await bundle("src/server/tasks.ts", "tasks")
  healthMod = await bundle("src/server/health.ts", "health")
})

after(async () => {
  if (prevPluginRoot === undefined) delete process.env.CLI_TEAM_PLUGIN_ROOT
  else process.env.CLI_TEAM_PLUGIN_ROOT = prevPluginRoot
  await stop()
  await rm(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }).catch(() => undefined)
})

test("门禁依赖：check/smoke/ui-check/bench 及其相对导入本地文件均不被 .gitignore 忽略", async (t) => {
  const gateScripts = [
    "scripts/check.mjs",
    "scripts/smoke.mjs",
    "scripts/ui-check.mjs",
    "scripts/bench.mjs",
  ]
  const relativeImport = /(?:from\s+|import\s*\(\s*|import\s+)["'](\.{1,2}\/[^"']+)["']/g
  const visited = new Set()
  async function collectLocal(relative) {
    const absolute = path.resolve(root, relative)
    if (visited.has(absolute)) return
    visited.add(absolute)
    const source = await readFile(absolute, "utf8")
    for (const match of source.matchAll(relativeImport)) {
      const target = path.resolve(path.dirname(absolute), match[1])
      assert.equal(existsSync(target), true, `${relative} imports missing local file ${match[1]}`)
      await collectLocal(path.relative(root, target).split(path.sep).join("/"))
    }
  }
  for (const script of gateScripts) {
    assert.equal(existsSync(path.join(root, script)), true, `${script} must exist`)
    await collectLocal(script)
  }
  assert.ok(visited.size >= gateScripts.length + 1, "ui-check.mjs must traverse ./preview.mjs")
  if (!existsSync(path.join(root, ".git"))) {
    return t.skip("当前目录不是 Git 工作区（无 .git），跳过 git check-ignore 校验")
  }
  for (const absolute of visited) {
    const relative = path.relative(root, absolute).split(path.sep).join("/")
    const result = spawnSync("git", ["check-ignore", "--no-index", relative], {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
    })
    assert.equal(
      result.status,
      1,
      `${relative} must not be ignored by .gitignore (check-ignore status=${String(result.status)} stdout=${result.stdout ?? ""})`,
    )
  }
})

test("门禁可复现：.gitignore 解除核心测试/脚本忽略，build.json 记录 commit 与 dirty", async () => {
  const ignore = await readFile(path.join(root, ".gitignore"), "utf8")
  assert.doesNotMatch(ignore, /^tests\/$/m)
  for (const script of ["scripts/check.mjs", "scripts/smoke.mjs", "scripts/ui-check.mjs", "scripts/bench.mjs"]) {
    assert.equal(ignore.includes(script), false, `${script} must not be ignored`)
  }
  assert.match(ignore, /^\.rigor\/$/m)
  assert.match(ignore, /^dist\/$/m)
  assert.match(ignore, /^artifacts\/$/m)

  const buildInfo = JSON.parse(await readFile(path.join(root, "dist", "build.json"), "utf8"))
  assert.equal(typeof buildInfo.commit, "string")
  assert.ok(buildInfo.commit.trim().length > 0, "build.json commit must be non-empty")
  assert.equal(typeof buildInfo.dirty, "boolean")
  assert.deepEqual(evaluateBuildProvenance({ commit: buildInfo.commit, dirty: buildInfo.dirty }), [])
  assert.ok(evaluateBuildProvenance({ commit: "", dirty: "yes" }).length >= 2)
})

test("V01: 所有 appOnly 写工具强制 strict sessionNonce，team_config_set 缺/错 nonce 必拒", async (t) => {
  const { store, deps } = await createDeps("nonce")
  t.after(() => store.releaseWriterLock())
  const defs = toolsMod.toolDefinitions()
  const appOnlyWriters = defs.filter((def) => def._meta?.ui?.visibility?.includes("app") && def.annotations?.readOnlyHint === false)
  assert.ok(appOnlyWriters.some((def) => def.name === "team_config_set"))
  assert.ok(appOnlyWriters.some((def) => def.name === "team_watchdog_decision"))
  assert.ok(appOnlyWriters.some((def) => def.name === "team_merge_apply"))
  assert.ok(appOnlyWriters.some((def) => def.name === "team_merge_undo"))

  for (const def of appOnlyWriters) {
    const res = await toolsMod.callTool(def.name, {}, { additionalDirectories: [] }, deps)
    assert.equal(res.isError, true, `${def.name} must reject missing nonce`)
    assert.match(res.content[0].text, /sessionNonce/, `${def.name} must fail on sessionNonce`)
  }

  const wrong = await toolsMod.callTool(
    "team_config_set",
    { patch: { maxParallel: 2 } },
    { additionalDirectories: [], sessionNonce: "forged-nonce" },
    deps,
  )
  assert.equal(wrong.isError, true)
  assert.match(wrong.content[0].text, /sessionNonce/)

  const nonce = await getNonce(store)
  const allowed = await toolsMod.callTool(
    "team_config_set",
    { patch: { maxParallel: 2 } },
    { additionalDirectories: [], sessionNonce: nonce },
    deps,
  )
  assert.equal(allowed.isError, undefined, JSON.stringify(allowed))
  assert.equal(allowed.structuredContent.config.maxParallel, 2)
})

test("V04: 只读实例拒绝配置、任务持久化、新派发与续接写盘", async (t) => {
  const { store, tasks, deps } = await createDeps("readonly")
  t.after(() => store.releaseWriterLock())
  const nonce = await getNonce(store)
  store.addTask(makeTask({ id: "t_ro", status: "succeeded" }))
  store.addTask(makeTask({ id: "t_queued", status: "queued", mode: "read" }))
  await store.flushAll()
  store.markReadOnly("simulated read-only instance")

  const beforeConfig = store.config
  await assert.rejects(() => store.setConfig({ ...store.config, maxParallel: 5 }), /只读/)
  await assert.rejects(() => store.patchConfig({ maxParallel: 5 }), /只读/)
  assert.equal(store.config, beforeConfig, "config memory must not mutate on rejected writes")
  assert.throws(() => store.addTask(makeTask({ id: "t_new" })), /只读/)
  await assert.rejects(() => store.updateTask("t_ro", (current) => { current.title = "mutated" }), /只读/)
  assert.throws(() => store.appendEvent("t_ro", { type: "status", role: "system", text: "cannot write" }), /只读/)
  assert.equal(store.getTask("t_ro").title, "task")
  assert.equal(store.getTask("t_ro").events.length, 0)

  const context = { cwd: root, additionalDirectories: [] }
  await assert.rejects(
    () => tasks.delegate({ tasks: [{ providerId: "qoder", title: "blocked", prompt: "x", mode: "read" }] }, context),
    /只读/,
  )
  await assert.rejects(() => tasks.send("t_ro", "continue", context, {}), /只读/)
  tasks.pump()
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(store.getTask("t_queued").status, "queued", "read-only pump must not dispatch queued tasks")

  const toolConfig = await toolsMod.callTool(
    "team_config_set",
    { patch: { maxParallel: 4 } },
    { additionalDirectories: [], sessionNonce: nonce },
    deps,
  )
  assert.equal(toolConfig.isError, true)
  assert.match(toolConfig.content[0].text, /只读/)
  const mutatingDefs = toolsMod.toolDefinitions().filter((def) => def.annotations?.readOnlyHint === false)
  assert.ok(mutatingDefs.length >= 15)
  for (const def of mutatingDefs) {
    const res = await toolsMod.callTool(def.name, {}, { additionalDirectories: [], sessionNonce: nonce }, deps)
    assert.equal(res.isError, true, `${def.name} must be blocked in read-only mode`)
    assert.match(res.content[0].text, /只读/, `${def.name} must fail with read-only error`)
  }
  const toolDelegate = await toolsMod.callTool(
    "team_delegate",
    { tasks: [{ providerId: "qoder", title: "blocked", prompt: "x", mode: "read" }] },
    context,
    deps,
  )
  assert.equal(toolDelegate.isError, true)
  assert.match(toolDelegate.content[0].text, /只读/)
})

test("V09: validateCwd 在 roots 为空时 fail-closed，正常传入根仍放行", async () => {
  const dir = await mkdtemp(path.join(tmpDir, "cwd-"))
  const repo = path.join(dir, "repo")
  await mkdir(repo, { recursive: true })
  await assert.rejects(
    () => tasksMod.validateCwd(repo, { additionalDirectories: [] }),
    /范围|允许根/,
    "empty roots must be rejected",
  )
  await assert.rejects(
    () => tasksMod.validateCwd(repo, { cwd: "   ", additionalDirectories: ["  "], workspaceRoots: [] }),
    /范围|允许根/,
  )
  assert.equal(await tasksMod.validateCwd(repo, { cwd: repo, additionalDirectories: [] }), repo)
})

test("V05: 只读会话切 edit 自动开启 worktree 并在 Git 仓库创建独立 worktree", { timeout: 60000 }, async (t) => {
  const repo = path.join(tmpDir, "v05-repo")
  await mkdir(repo, { recursive: true })
  await execFileAsync("git", ["init"], { cwd: repo, windowsHide: true })
  await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repo, windowsHide: true })
  await execFileAsync("git", ["config", "user.email", "test@local"], { cwd: repo, windowsHide: true })
  await writeFile(path.join(repo, "a.txt"), "hello\n", "utf8")
  await execFileAsync("git", ["add", "a.txt"], { cwd: repo, windowsHide: true })
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: repo, windowsHide: true })

  const { store, tasks } = await createDeps("v05")
  t.after(() => store.releaseWriterLock())
  const cfg = store.config
  const disabled = Object.fromEntries(Object.keys(cfg.providers).map((id) => [id, { enabled: false }]))
  await store.setConfig({
    ...cfg,
    providers: {
      ...disabled,
      fakewrite: {
        name: "Fake Write CLI",
        executable: process.execPath,
        enabled: true,
        model: "",
        color: "#123456",
        custom: {
          name: "Fake Write CLI",
          executable: process.execPath,
          args: [path.join(root, "tests/fixtures/fake-cli.mjs")],
          promptMode: "arg",
          outputFormat: "ndjson",
          color: "#123456",
        },
      },
    },
  })
  const context = { cwd: repo, additionalDirectories: [] }
  const delegated = await tasks.delegate(
    {
      title: "read then edit",
      tasks: [{ providerId: "fakewrite", title: "r", prompt: "hello", mode: "read", worktree: false, cwd: repo }],
    },
    context,
  )
  const taskId = delegated.tasks[0].id
  await waitFor(() => {
    const task = store.getTask(taskId)
    return task?.status === "succeeded" ? task : null
  }, 20_000, "initial read task")
  assert.equal(store.getTask(taskId).worktreePath, undefined)

  await tasks.send(taskId, "switch to edit", context, { mode: "edit" })
  const finished = await waitFor(() => {
    const task = store.getTask(taskId)
    return task && task.attempt >= 2 && ["succeeded", "failed", "cancelled", "interrupted"].includes(task.status) ? task : null
  }, 30_000, "edit follow-up task")
  assert.equal(finished.status, "succeeded", finished.error ?? "")
  assert.equal(finished.mode, "edit")
  assert.ok(finished.worktreePath, "read->edit must create a worktree")
  assert.notEqual(path.resolve(finished.worktreePath), path.resolve(repo))
  assert.equal(existsSync(finished.worktreePath), true)
  assert.ok(finished.branch?.startsWith("cli-team/"))
})

test("V02/V08: 任务绑定 sessionId 后缺失或不匹配会话的敏感操作一律拒绝，双方均无则兼容放行", async (t) => {
  const { store, deps } = await createDeps("owner")
  t.after(() => store.releaseWriterLock())
  const nonce = await getNonce(store)
  store.addRun({
    id: "run_owner",
    title: "owner",
    createdAt: new Date().toISOString(),
    taskIds: ["t_bound"],
    status: "failed",
    executionMode: "standalone",
  })
  store.addTask(makeTask({ id: "t_bound", runId: "run_owner", sessionId: "sess_A" }))
  store.addTask(makeTask({ id: "t_free", runId: "run_owner" }))
  await store.flushAll()

  const noSession = { additionalDirectories: [] }
  const wrongSession = { additionalDirectories: [], sessionId: "sess_B" }
  const rightSession = { additionalDirectories: [], sessionId: "sess_A", sessionNonce: nonce }

  for (const context of [noSession, wrongSession]) {
    const detail = await toolsMod.callTool("team_task_detail", { taskId: "t_bound" }, context, deps)
    assert.equal(detail.isError, true)
    assert.match(detail.content[0].text, /归属校验失败/)
    const waitById = await toolsMod.callTool("team_wait", { taskIds: ["t_bound"], timeoutMs: 1000 }, context, deps)
    assert.equal(waitById.isError, true)
    assert.match(waitById.content[0].text, /归属校验失败/)
    const waitByRun = await toolsMod.callTool("team_wait", { runId: "run_owner", timeoutMs: 1000 }, context, deps)
    assert.equal(waitByRun.isError, true)
    assert.match(waitByRun.content[0].text, /归属校验失败/)
    const send = await toolsMod.callTool("team_send", { taskId: "t_bound", prompt: "hijack" }, context, deps)
    assert.equal(send.isError, true)
    assert.match(send.content[0].text, /归属校验失败/)
    const cancel = await toolsMod.callTool("team_cancel", { taskId: "t_bound" }, context, deps)
    assert.equal(cancel.isError, true)
    assert.match(cancel.content[0].text, /归属校验失败/)
    const review = await toolsMod.callTool(
      "team_host_review_approval",
      { taskId: "t_bound", action: "escalate", hostAssessment: "risk" },
      context,
      deps,
    )
    assert.equal(review.isError, true)
    assert.match(review.content[0].text, /归属校验失败/)
  }

  const snapMismatch = await toolsMod.callTool("team_snapshot", { sessionId: "sess_B" }, rightSession, deps)
  assert.equal(snapMismatch.isError, true)
  assert.match(snapMismatch.content[0].text, /跨会话校验失败/)
  const snapMissing = await toolsMod.callTool("team_snapshot", {}, noSession, deps)
  assert.equal(snapMissing.isError, undefined, JSON.stringify(snapMissing).slice(0, 300))
  const snapWrong = await toolsMod.callTool("team_snapshot", {}, wrongSession, deps)
  assert.equal(snapWrong.isError, undefined, JSON.stringify(snapWrong).slice(0, 300))
  const snapOk = await toolsMod.callTool("team_snapshot", {}, { additionalDirectories: [], sessionId: "sess_A" }, deps)
  assert.equal(snapOk.isError, undefined, JSON.stringify(snapOk))

  const approveBatch = await toolsMod.callTool(
    "team_approve_batch",
    { decision: "allow", batchDigest: "digest", items: [{ taskId: "t_bound", approvalId: "a1" }] },
    wrongSession,
    deps,
  )
  assert.equal(approveBatch.isError, true)
  assert.match(approveBatch.content[0].text, /sessionNonce|归属校验失败/)
  const approveBatchWithNonce = await toolsMod.callTool(
    "team_approve_batch",
    { decision: "allow", batchDigest: "digest", items: [{ taskId: "t_bound", approvalId: "a1" }] },
    { ...wrongSession, sessionNonce: nonce },
    deps,
  )
  assert.equal(approveBatchWithNonce.isError, true)
  assert.match(approveBatchWithNonce.content[0].text, /归属校验失败/)

  const detailOk = await toolsMod.callTool("team_task_detail", { taskId: "t_bound" }, rightSession, deps)
  assert.equal(detailOk.isError, undefined, JSON.stringify(detailOk))
  assert.equal(detailOk.structuredContent.task.id, "t_bound")

  // 双方均无 sessionId（无状态 MCP 客户端）兼容放行。
  const freeDetail = await toolsMod.callTool("team_task_detail", { taskId: "t_free" }, noSession, deps)
  assert.equal(freeDetail.isError, undefined, JSON.stringify(freeDetail))
  const freeWait = await toolsMod.callTool("team_wait", { taskIds: ["t_free"], timeoutMs: 1000 }, noSession, deps)
  assert.equal(freeWait.isError, undefined, JSON.stringify(freeWait))
})

test("V02: team_snapshot 不因历史跨会话任务拒绝，仅拒绝 sessionId 与请求会话不一致", async (t) => {
  const { store, deps } = await createDeps("snapshot-all")
  t.after(() => store.releaseWriterLock())
  store.addTask(makeTask({ id: "t_old_cross_session", sessionId: "sess_other" }))
  for (let index = 0; index < 105; index += 1) {
    store.addTask(makeTask({ id: `t_pad_${index}` }))
  }
  await store.flushAll()
  const current = await toolsMod.callTool(
    "team_snapshot",
    {},
    { additionalDirectories: [], sessionId: "sess_current" },
    deps,
  )
  assert.equal(current.isError, undefined, JSON.stringify(current).slice(0, 300))
  const other = await toolsMod.callTool(
    "team_snapshot",
    {},
    { additionalDirectories: [], sessionId: "sess_other" },
    deps,
  )
  assert.equal(other.isError, undefined, JSON.stringify(other).slice(0, 300))
  const sessionless = await toolsMod.callTool("team_snapshot", {}, { additionalDirectories: [] }, deps)
  assert.equal(sessionless.isError, undefined, JSON.stringify(sessionless).slice(0, 300))
  const mismatch = await toolsMod.callTool(
    "team_snapshot",
    { sessionId: "sess_other" },
    { additionalDirectories: [], sessionId: "sess_current" },
    deps,
  )
  assert.equal(mismatch.isError, true)
  assert.match(mismatch.content[0].text, /跨会话校验失败/)
})

test("team_delegate: 宿主仅给出插件安装目录作为根时，回退到任务 cwd 而不是插件目录", { timeout: 30000 }, async (t) => {
  const repo = await mkdtemp(path.join(tmpDir, "delegate-plugin-root-"))
  const { store, deps } = await createDeps("delegate-plugin-root")
  t.after(() => store.releaseWriterLock())
  const cfg = store.config
  const disabled = Object.fromEntries(Object.keys(cfg.providers).map((id) => [id, { enabled: false }]))
  await store.setConfig({
    ...cfg,
    providers: {
      ...disabled,
      fakewrite: {
        name: "Fake Write CLI",
        executable: process.execPath,
        enabled: true,
        model: "",
        color: "#123456",
        custom: {
          name: "Fake Write CLI",
          executable: process.execPath,
          args: [path.join(root, "tests/fixtures/fake-cli.mjs")],
          promptMode: "arg",
          outputFormat: "ndjson",
          color: "#123456",
        },
      },
    },
  })
  // CLI_TEAM_PLUGIN_ROOT=root 时 root 即插件根目录，模拟 Qoder 把插件目录当作宿主根返回。
  const delegated = await toolsMod.callTool(
    "team_delegate",
    { tasks: [{ providerId: "fakewrite", title: "plugin-root", prompt: "hello", mode: "read", worktree: false, cwd: repo }] },
    { cwd: root, additionalDirectories: [], workspaceRoots: [root] },
    deps,
  )
  assert.equal(delegated.isError, undefined, JSON.stringify(delegated).slice(0, 400))
  const task = store.getTask(delegated.structuredContent.tasks[0].id)
  assert.equal(path.resolve(task.cwd), path.resolve(repo))
  await waitFor(() => {
    const current = store.getTask(task.id)
    return current && ["succeeded", "failed", "cancelled", "interrupted"].includes(current.status) ? current : null
  }, 20_000, "plugin-root delegate task")
})

test("team_playbook_run 与 team_delegate cwd 兜底口径一致（无有效宿主根时允许显式 cwd）", { timeout: 30000 }, async (t) => {
  const repo = await mkdtemp(path.join(tmpDir, "playbook-cwd-"))
  const { store, deps } = await createDeps("playbook-cwd")
  t.after(() => store.releaseWriterLock())
  const cfg = store.config
  const disabled = Object.fromEntries(Object.keys(cfg.providers).map((id) => [id, { enabled: false }]))
  await store.setConfig({
    ...cfg,
    providers: {
      ...disabled,
      fakewrite: {
        name: "Fake Write CLI",
        executable: process.execPath,
        enabled: true,
        model: "",
        color: "#123456",
        custom: {
          name: "Fake Write CLI",
          executable: process.execPath,
          args: [path.join(root, "tests/fixtures/fake-cli.mjs")],
          promptMode: "arg",
          outputFormat: "ndjson",
          color: "#123456",
        },
      },
    },
  })
  const ran = await toolsMod.callTool(
    "team_playbook_run",
    { playbookId: "code-review-panel", prompt: "review", cwd: repo, providerIds: ["fakewrite"] },
    { additionalDirectories: [], workspaceRoots: [] },
    deps,
  )
  assert.equal(ran.isError, undefined, JSON.stringify(ran).slice(0, 400))
  const taskIds = ran.structuredContent.tasks.map((item) => item.id)
  assert.ok(taskIds.length >= 1)
  for (const id of taskIds) {
    assert.equal(path.resolve(store.getTask(id).cwd), path.resolve(repo))
    await waitFor(() => {
      const current = store.getTask(id)
      return current && ["succeeded", "failed", "cancelled", "interrupted"].includes(current.status) ? current : null
    }, 20_000, "playbook task")
  }
})
