import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test, { after, before } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const fixture = path.join(root, "tests", "fixtures", "antigravity-acp-cli.mjs")

let workDir
let runnerModule
let tasksModule

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function bundle(entryFile, outfile) {
  const { build } = await import("esbuild")
  await build({
    entryPoints: [entryFile],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
  })
  return import(pathToFileURL(outfile).href)
}

before(async () => {
  workDir = await mkdtemp(path.join(os.tmpdir(), "cli-team-acp-hot-"))
  runnerModule = await bundle(
    path.join(root, "src", "server", "acp-runner.ts"),
    path.join(workDir, "acp-runner.mjs"),
  )
  const entry = path.join(workDir, "tasks-entry.mjs")
  const asImport = (file) => JSON.stringify(file.replace(/\\/g, "/"))
  await writeFile(
    entry,
    [
      `export { TaskManager, validateCwd, buildAcpBaselineKey } from ${asImport(path.join(root, "src", "server", "tasks.ts"))};`,
      `export { Store } from ${asImport(path.join(root, "src", "server", "store.ts"))};`,
    ].join("\n"),
  )
  tasksModule = await bundle(entry, path.join(workDir, "tasks-bundle.mjs"))
})

after(async () => {
  await rm(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

/** Create a temp launcher that starts the fixture through the current Node. */
async function createLauncher(dir) {
  const target = path.join(dir, "agy-fixture")
  if (process.platform === "win32") {
    const shim = `${target}.cmd`
    await writeFile(shim, `@echo off\r\n"${process.execPath}" "${fixture}" %*\r\n`)
    return shim
  }
  await writeFile(target, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`)
  await chmod(target, 0o755)
  return target
}

function serverPaths(dataDir) {
  return {
    root: workDir,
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

/**
 * Boot a real TaskManager over a temp Store pointed at the ACP fixture.
 * `read` mode plus `worktree: false` keeps every turn out of git worktrees.
 */
async function createManager(t) {
  const dir = await mkdtemp(path.join(workDir, "case-"))
  const repo = path.join(dir, "repo")
  const data = path.join(dir, "data")
  await mkdir(repo, { recursive: true })
  await mkdir(data, { recursive: true })
  const executable = await createLauncher(dir)
  const store = new tasksModule.Store(serverPaths(data))
  await store.init()
  const provider = store.config.providers.antigravity
  provider.enabled = true
  provider.executable = executable
  provider.custom = undefined
  provider.model = ""
  provider.commands = { ...provider.commands, models: [] }
  provider.permissionPolicy = { profile: "scoped" }
  store.config.selectionMode = "manual"
  store.config.maxParallel = 1
  store.config.maxParallelPerProvider = 1
  const health = {
    health: store.health,
    markAntigravitySandboxUnavailable() {},
    probeProvider: async () => undefined,
  }
  const manager = new tasksModule.TaskManager(store, health)
  t.after(async () => {
    await manager.shutdown().catch(() => undefined)
    await store.releaseWriterLock().catch(() => undefined)
  })
  const context = { cwd: repo, additionalDirectories: [], workspaceRoots: [repo] }
  return { dir, repo, data, store, manager, executable, context }
}

async function waitFor(predicate, timeoutMs = 15_000, label = "condition") {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = await predicate()
    if (value) return value
    await delay(25)
  }
  throw new Error(`timeout waiting for ${label}`)
}

function eventKinds(task) {
  return (task?.events ?? []).map((event) => event.data?.kind).filter(Boolean)
}

test("same session is hot-reused across follow-up turns (same pid)", async (t) => {
  process.env.CLI_TEAM_AGY_ACP_TRANSPORT = "1"
  process.env.CLI_TEAM_ACP_SCENARIO = "hot-reuse"
  delete process.env.CLI_TEAM_ACP_IDLE_TIMEOUT_MS
  const { manager, repo, context, store } = await createManager(t)

  const delegated = await manager.delegate(
    {
      executionMode: "standalone",
      tasks: [{ providerId: "antigravity", title: "warm", prompt: "turn one", mode: "read", worktree: false }],
    },
    context,
  )
  const taskId = delegated.tasks[0].id
  const first = await waitFor(
    () => {
      const task = store.getTask(taskId)
      return task?.status === "succeeded" ? task : null
    },
    20_000,
    "first ACP turn",
  )
  const firstPid = /pid=(\d+)/.exec(first.result ?? "")?.[1]
  assert.ok(firstPid, `first result should identify the pid: ${first.result}`)
  assert.ok(!eventKinds(first).includes("acp_hot_reused"), "the first turn has nothing to reuse yet")

  await manager.send(taskId, "turn two", context)
  const second = await waitFor(
    () => {
      const task = store.getTask(taskId)
      return task?.status === "succeeded" && task.attempt >= 2 ? task : null
    },
    20_000,
    "second ACP turn",
  )
  const secondPid = /pid=(\d+)/.exec(second.result ?? "")?.[1]
  assert.equal(secondPid, firstPid, "second turn must reuse the same child process")
  assert.match(second.result ?? "", /turn=2/)
  assert.ok(eventKinds(second).includes("acp_hot_reused"))
  assert.equal(second.acpWarmActive, true)
  assert.equal(repo, context.cwd)
})

test("model and profile changes force a rebuilt process", async (t) => {
  process.env.CLI_TEAM_AGY_ACP_TRANSPORT = "1"
  process.env.CLI_TEAM_ACP_SCENARIO = "hot-reuse"
  delete process.env.CLI_TEAM_ACP_IDLE_TIMEOUT_MS
  const { manager, context, store } = await createManager(t)

  const delegated = await manager.delegate(
    {
      executionMode: "standalone",
      tasks: [{ providerId: "antigravity", title: "rebuild", prompt: "one", mode: "read", worktree: false }],
    },
    context,
  )
  const taskId = delegated.tasks[0].id
  const first = await waitFor(
    () => {
      const task = store.getTask(taskId)
      return task?.status === "succeeded" ? task : null
    },
    20_000,
    "first turn",
  )
  const pid1 = /pid=(\d+)/.exec(first.result ?? "")?.[1]

  await manager.send(taskId, "two", context, { model: "gemini-3.5-flash" })
  const second = await waitFor(
    () => {
      const task = store.getTask(taskId)
      return task?.status === "succeeded" && task.attempt >= 2 ? task : null
    },
    20_000,
    "model-override turn",
  )
  const pid2 = /pid=(\d+)/.exec(second.result ?? "")?.[1]
  assert.notEqual(pid2, pid1, "model override must spawn a new process")
  assert.equal(second.model, "gemini-3.5-flash")

  store.config.providers.antigravity.permissionPolicy = { profile: "strict" }
  await manager.send(taskId, "three", context)
  const third = await waitFor(
    () => {
      const task = store.getTask(taskId)
      return task?.status === "succeeded" && task.attempt >= 3 ? task : null
    },
    20_000,
    "profile-change turn",
  )
  const pid3 = /pid=(\d+)/.exec(third.result ?? "")?.[1]
  assert.notEqual(pid3, pid2, "profile change must spawn a new process")
  const rebuildReasons = (third.events ?? [])
    .filter((event) => event.data?.kind === "acp_rebuilt")
    .map((event) => event.data.reason)
  assert.ok(rebuildReasons.includes("baseline_changed"), "acp_rebuilt event must explain the rebuild")
})

test("late frames after cancel are dropped by generation", async (t) => {
  process.env.CLI_TEAM_ACP_SCENARIO = "late-after-cancel"
  const { repo } = await createManager(t)
  const executable = await createLauncher(await mkdtemp(path.join(workDir, "late-")))
  const runner = runnerModule.AcpSessionRunner.create({ executable, cwd: repo, idleTimeoutMs: 10_000 })
  t.after(() => runner.close().catch(() => undefined))

  await runner.start()
  const session = await runner.newSession({ cwd: repo })
  const permissions = []
  const stale = []
  runner.on("permission", (request) => permissions.push(request))
  runner.on("stale", (frame) => stale.push(frame))

  const turnGen = runner.beginTurn()
  const prompt = runner.prompt(session.sessionId, "run")
  prompt.catch(() => undefined)
  await delay(80)
  await runner.cancel(session.sessionId)
  await prompt.catch(() => undefined)
  await delay(400)

  assert.equal(permissions.length, 0, "stale permission requests must not reach listeners")
  assert.ok(stale.some((frame) => frame.method === "session/update"), "late update must be stale")
  assert.ok(stale.some((frame) => frame.method === "session/request_permission"), "late permission must be stale")
  assert.ok(runner.getStaleDroppedCount() >= 2)
  assert.ok(runner.getGeneration() > turnGen)
  assert.throws(
    () => runner.respondPermission("late", "allow", [], turnGen),
    /过期/,
    "responding with an old generation must throw",
  )
})

test("cancelled warm turn leaves no waiting_approval behind", async (t) => {
  process.env.CLI_TEAM_AGY_ACP_TRANSPORT = "1"
  process.env.CLI_TEAM_ACP_SCENARIO = "late-after-cancel"
  delete process.env.CLI_TEAM_ACP_IDLE_TIMEOUT_MS
  const { manager, context, store } = await createManager(t)

  const delegated = await manager.delegate(
    {
      executionMode: "standalone",
      tasks: [{ providerId: "antigravity", title: "cancel", prompt: "hold", mode: "read", worktree: false }],
    },
    context,
  )
  const taskId = delegated.tasks[0].id
  await waitFor(
    () => {
      const task = store.getTask(taskId)
      return task?.status === "running" ? task : null
    },
    15_000,
    "turn to start",
  )
  await delay(120)
  await manager.cancel(taskId, "test cancel")
  const cancelled = await waitFor(
    () => {
      const task = store.getTask(taskId)
      return task?.status === "cancelled" ? task : null
    },
    15_000,
    "cancelled task",
  )
  await delay(300)
  const settled = store.getTask(taskId)
  assert.equal(settled.status, "cancelled")
  assert.equal(settled.pendingApprovals, undefined)
  assert.equal(settled.approval, undefined)
  assert.ok(!eventKinds(settled).includes("acp_permission"), "late permission must not enter approval queue")
  assert.ok(!cancelled.acpWarmActive)
})

test("idle timeout closes the warm process; closeChatSession closes on demand", async (t) => {
  process.env.CLI_TEAM_AGY_ACP_TRANSPORT = "1"
  process.env.CLI_TEAM_ACP_SCENARIO = "default"
  process.env.CLI_TEAM_ACP_IDLE_TIMEOUT_MS = "300"
  const { manager, context, store } = await createManager(t)

  const first = await manager.delegate(
    {
      executionMode: "standalone",
      tasks: [{ providerId: "antigravity", title: "idle", prompt: "hello", mode: "read", worktree: false }],
    },
    context,
  )
  const idleTaskId = first.tasks[0].id
  await waitFor(
    () => {
      const task = store.getTask(idleTaskId)
      return task?.status === "succeeded" && eventKinds(task).includes("acp_warm_closed") ? task : null
    },
    10_000,
    "idle warm close",
  )
  const idleTask = store.getTask(idleTaskId)
  assert.equal(idleTask.acpWarmActive, false)
  const idleClose = (idleTask.events ?? []).find((event) => event.data?.kind === "acp_warm_closed")
  assert.equal(idleClose.data.reason, "idle")

  delete process.env.CLI_TEAM_ACP_IDLE_TIMEOUT_MS
  const second = await manager.delegate(
    {
      executionMode: "standalone",
      tasks: [{ providerId: "antigravity", title: "close", prompt: "hello", mode: "read", worktree: false }],
    },
    context,
  )
  const closeTaskId = second.tasks[0].id
  await waitFor(
    () => {
      const task = store.getTask(closeTaskId)
      return task?.status === "succeeded" && task.acpWarmActive === true ? task : null
    },
    15_000,
    "warm handle kept",
  )
  const closed = await manager.closeChatSession(closeTaskId)
  assert.equal(closed.closed, true)
  assert.equal(closed.task.acpWarmActive, false)
  assert.ok(eventKinds(closed.task).includes("acp_session_closed"))
  const again = await manager.closeChatSession(closeTaskId)
  assert.equal(again.closed, false)
})

test("validateCwd enforces the workspace whitelist", async (t) => {
  const dir = await mkdtemp(path.join(workDir, "cwd-"))
  const repo = path.join(dir, "repo")
  const sub = path.join(repo, "sub")
  const outside = path.join(dir, "outside")
  await mkdir(sub, { recursive: true })
  await mkdir(outside, { recursive: true })
  const context = { cwd: repo, additionalDirectories: [], workspaceRoots: [repo] }

  assert.equal(await tasksModule.validateCwd(sub, context), sub)
  assert.equal(await tasksModule.validateCwd(`${repo}${path.sep}sub${path.sep}..`, context), repo)
  await assert.rejects(() => tasksModule.validateCwd(path.join(dir, "missing"), context), /不存在/)
  await assert.rejects(() => tasksModule.validateCwd(outside, context), /范围/)
  await assert.rejects(() => tasksModule.validateCwd("../outside", context), /穿越/)
  await assert.rejects(() => tasksModule.validateCwd(`${repo}\u0000x`, context), /非法/)
  await assert.rejects(() => tasksModule.validateCwd("   ", context), /不能为空/)

  // An additional root is accepted even when it is not the primary cwd.
  assert.equal(
    await tasksModule.validateCwd(outside, { cwd: repo, additionalDirectories: [outside] }),
    outside,
  )

  const link = path.join(repo, "escape")
  try {
    await symlink(outside, link, "junction")
    await assert.rejects(() => tasksModule.validateCwd(link, context), /范围/, "symlink escape must be rejected")
  } catch (error) {
    if (error?.code !== "EPERM" && error?.code !== "EACCES" && error?.code !== "EEXIST") throw error
  }
})

test("buildAcpBaselineKey is stable and sensitive to every launch input", () => {
  const base = {
    cwd: path.join(root, "repo"),
    profile: "scoped",
    unrestricted: false,
    mode: "read",
    model: "m1",
    reasoningEffort: "high",
    skillIds: ["b", "a", "a"],
    addDirs: ["z", "a", "a"],
  }
  const key = tasksModule.buildAcpBaselineKey(base)
  assert.equal(
    key,
    tasksModule.buildAcpBaselineKey({
      ...base,
      skillIds: ["a", "b"],
      addDirs: ["a", "z"],
    }),
    "order and duplicates must not change the key",
  )
  for (const patch of [
    { model: "m2" },
    { mode: "edit" },
    { profile: "strict" },
    { unrestricted: true },
    { reasoningEffort: "low" },
    { skillIds: ["a"] },
    { addDirs: ["a"] },
    { cwd: path.join(root, "other") },
  ]) {
    assert.notEqual(tasksModule.buildAcpBaselineKey({ ...base, ...patch }), key)
  }
})

test("send() overrides model/effort/context and rejects unknown models", async (t) => {
  process.env.CLI_TEAM_AGY_ACP_TRANSPORT = "1"
  process.env.CLI_TEAM_ACP_SCENARIO = "default"
  delete process.env.CLI_TEAM_ACP_IDLE_TIMEOUT_MS
  const { manager, context, store } = await createManager(t)

  const delegated = await manager.delegate(
    {
      executionMode: "standalone",
      tasks: [{ providerId: "antigravity", title: "override", prompt: "one", mode: "read", worktree: false }],
    },
    context,
  )
  const taskId = delegated.tasks[0].id
  await waitFor(
    () => {
      const task = store.getTask(taskId)
      return task?.status === "succeeded" ? task : null
    },
    20_000,
    "first turn",
  )

  const sent = await manager.send(taskId, "two", context, {
    model: "gemini-3.5-flash",
    reasoningEffort: "high",
    contextWindow: "200000",
  })
  assert.equal(sent.model, "gemini-3.5-flash")
  assert.equal(sent.reasoningEffort, "high")
  assert.equal(sent.contextWindow, "200000")
  const overrideEvent = (sent.events ?? []).find((event) => event.data?.kind === "chat_param_override")
  assert.ok(overrideEvent, "an explicit chat_param_override event is required")
  assert.equal(overrideEvent.data.model, "gemini-3.5-flash")
  assert.equal(overrideEvent.data.reasoningEffort, "high")
  assert.equal(overrideEvent.data.contextWindow, "200000")
  await waitFor(
    () => {
      const task = store.getTask(taskId)
      return task?.status === "succeeded" && task.attempt >= 2 ? task : null
    },
    20_000,
    "override turn",
  )

  await assert.rejects(
    () => manager.send(taskId, "three", context, { model: "definitely-not-a-model" }),
    /不在 .*模型列表/,
    "unknown model must hard-fail instead of silently switching",
  )
  assert.equal(store.getTask(taskId).model, "gemini-3.5-flash")
})
