import assert from "node:assert/strict"
import fs from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const abs = (rel) => path.resolve(root, rel).replace(/\\/g, "/")

let bundleDir
let fixtureScript
let mod

// Custom provider child fixture: logs start/end to record file, writes received
// full prompt per task for inspection, supports SLEEP=ms and FAIL_ME markers.
const CUSTOM_FIXTURE_SOURCE = `
import fs from "node:fs"
const recordFile = process.argv[2]
const promptDir = process.argv[3]
const prompt = process.argv[process.argv.length - 1] || ""
const taskId = process.env.CLI_TEAM_TASK_ID || "unknown-task"
const sleepMs = Number(/SLEEP=(\\d+)/.exec(prompt)?.[1] || 0)
const note = (kind) => fs.appendFileSync(recordFile, kind + "\\t" + taskId + "\\t" + Date.now() + "\\n")
if (promptDir) fs.writeFileSync(promptDir + "/" + taskId + ".prompt.txt", prompt, "utf8")
note("start")
await new Promise((resolve) => setTimeout(resolve, sleepMs))
if (prompt.includes("FAIL_ME")) {
  const reason = "UPSTREAM_BOOM_REASON_0x27"
  process.stderr.write(reason + "\\n")
  process.stdout.write(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: reason }) + "\\n")
  note("end")
  process.exit(1)
}
const body = "FIXTURE_OK_" + taskId
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: body }) + "\\n")
note("end")
`

function pathsFor(dataDir) {
  return {
    root,
    data: dataDir,
    config: path.join(dataDir, "config.json"),
    runs: path.join(dataDir, "runs.json"),
    health: path.join(dataDir, "health.json"),
    modelsCache: path.join(dataDir, "models-cache.json"),
    tasks: path.join(dataDir, "tasks"),
    threads: path.join(dataDir, "threads"),
    logs: path.join(dataDir, "logs"),
    bundles: path.join(dataDir, "bundles"),
    assets: path.join(dataDir, "assets"),
    avatars: path.join(dataDir, "avatars"),
    auditDir: path.join(dataDir, "audit"),
    approvalAudit: path.join(dataDir, "audit", "approvals.jsonl"),
    writerLock: path.join(dataDir, "writer.lock.json"),
    tmp: path.join(dataDir, "tmp"),
  }
}

function addCustomProvider(store, id, recordFile, promptDir) {
  const template = Object.values(store.config.providers)[0]
  store.config.providers[id] = {
    ...template,
    id,
    name: `Member ${id}`,
    enabled: true,
    model: "",
    reasoningEffort: "medium",
    contextWindow: "128k",
    commands: { ...template.commands },
    custom: {
      id,
      name: `Member ${id}`,
      executable: process.execPath,
      args: [fixtureScript, recordFile, promptDir || ""],
      promptMode: "arg",
      outputFormat: "ndjson",
      color: "#667788",
    },
  }
}

function healthStub(store) {
  return {
    health: store.health,
    markAntigravitySandboxUnavailable() {},
    probeProvider: async () => undefined,
  }
}

async function createFixture(label, providerIds) {
  const temp = await mkdtemp(path.join(os.tmpdir(), `ctc-makespan-${label}-`))
  const recordFile = path.join(temp, "record.log")
  const promptDir = path.join(temp, "prompts")
  fs.mkdirSync(promptDir, { recursive: true })
  fs.writeFileSync(recordFile, "", "utf8")
  const store = new mod.Store(pathsFor(path.join(temp, "data")))
  await store.init()
  for (const id of providerIds) addCustomProvider(store, id, recordFile, promptDir)
  store.config.selectionMode = "manual"
  const manager = new mod.TaskManager(store, healthStub(store), { startOrphanReaper: false })
  const context = { cwd: temp, additionalDirectories: [], workspaceRoots: [temp] }
  const dispose = async () => {
    try { await manager.shutdown() } catch { /* best effort */ }
    try { await store.releaseWriterLock?.() } finally {
      await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined)
    }
  }
  const readRecords = () => fs.readFileSync(recordFile, "utf8")
    .trim().split(/\r?\n/).filter(Boolean)
    .map((line) => {
      const [kind, taskId, at] = line.split("\t")
      return { kind, taskId, at: Number(at) }
    })
  return { temp, store, manager, context, recordFile, promptDir, readRecords, dispose }
}

test.before(async () => {
  bundleDir = await mkdtemp(path.join(os.tmpdir(), "ctc-makespan-bundle-"))
  fixtureScript = path.join(bundleDir, "custom-fixture.mjs")
  await writeFile(fixtureScript, CUSTOM_FIXTURE_SOURCE, "utf8")
  await build({
    stdin: {
      loader: "ts",
      resolveDir: root,
      contents: [
        `export { TaskManager } from ${JSON.stringify(abs("src/server/tasks.ts"))};`,
        `export { Store } from ${JSON.stringify(abs("src/server/store.ts"))};`,
        `export { computeCriticalPathScores, resolveBlockedTasks, buildUpstreamContextBlocks, prepareDelegateBatch, DEFAULT_UPSTREAM_FAILURE_POLICY, upstreamFailurePolicyFor } from ${JSON.stringify(abs("src/server/task-scheduler.ts"))};`,
        `export { buildTeamMeetingPlan } from ${JSON.stringify(abs("src/server/conductor.ts"))};`,
        `export { handleTeamMeetingStart } from ${JSON.stringify(abs("src/server/tools/dispatch-meeting.ts"))};`,
        `export { toolDefinitions } from ${JSON.stringify(abs("src/server/tools/schemas.ts"))};`,
      ].join("\n"),
    },
    outfile: path.join(bundleDir, "mod.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    logLevel: "silent",
  })
  mod = await import(pathToFileURL(path.join(bundleDir, "mod.mjs")).href)
})

test.after(async () => {
  if (bundleDir) await rm(bundleDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined)
})

test("4-member fixture: 0.27.0 critical-path + per-provider ready queues beats serial baseline by >=40% makespan", async () => {
  const providerIds = ["pm1", "pm2", "pm3", "pm4"]

  const runScenario = async (executionMode, label) => {
    const fx = await createFixture(label, providerIds)
    try {
      fx.store.config.maxParallel = 4
      fx.store.config.maxParallelPerProvider = 1
      const delegated = await fx.manager.delegate({
        title: `makespan-${executionMode}`,
        executionMode,
        tasks: providerIds.map((providerId, index) => ({
          providerId,
          title: `member-${index + 1}`,
          prompt: `SLEEP=500 member ${index + 1}`,
          mode: "read",
        })),
      }, fx.context)
      const ids = delegated.tasks.map((task) => task.id)
      const wallStart = Date.now()
      const waited = await fx.manager.wait(ids, undefined, 30_000, "all")
      const wallMs = Date.now() - wallStart
      assert.equal(waited.timedOut, false)
      for (const task of waited.tasks) assert.equal(task.status, "succeeded", JSON.stringify(task))

      const records = fx.readRecords().filter((r) => ids.includes(r.taskId))
      const starts = ids.map((id) => records.find((r) => r.taskId === id && r.kind === "start")?.at)
      const ends = ids.map((id) => records.find((r) => r.taskId === id && r.kind === "end")?.at)
      assert.equal(starts.every((v) => Number.isFinite(v)), true)
      assert.equal(ends.every((v) => Number.isFinite(v)), true)
      const execSpanMs = Math.max(...ends) - Math.min(...starts)
      return { wallMs, execSpanMs }
    } finally {
      await fx.dispose()
    }
  }

  const serial = await runScenario("serial", "serial")
  const parallel = await runScenario("parallel", "parallel")
  const reductionPct = ((serial.execSpanMs - parallel.execSpanMs) / serial.execSpanMs) * 100
  const wallReductionPct = ((serial.wallMs - parallel.wallMs) / serial.wallMs) * 100
  console.log(
    `[conductor-makespan] 4 members x 500ms: serial execSpan=${serial.execSpanMs}ms wall=${serial.wallMs}ms; ` +
    `0.27.0 parallel+critical-path per-provider queues execSpan=${parallel.execSpanMs}ms wall=${parallel.wallMs}ms; ` +
    `execSpan speedup=${reductionPct.toFixed(2)}%, wall speedup=${wallReductionPct.toFixed(2)}%`,
  )
  assert.ok(reductionPct >= 40, `expected >=40% makespan reduction vs serial baseline, got ${reductionPct.toFixed(2)}%`)
})

test("critical-path root is chosen before non-critical root on the same provider, and provider queues run independently", async () => {
  const fx = await createFixture("queue-order", ["pq1", "pq2"])
  try {
    const manager = fx.manager
    const originalExecute = manager.execute.bind(manager)
    const started = []
    manager.execute = async (id) => {
      started.push(id)
      return originalExecute(id)
    }

    // Critical-path priority: non-critical leaf submitted first (order 0), critical root second.
    fx.store.config.maxParallel = 1
    fx.store.config.maxParallelPerProvider = 1
    const cpBatch = await manager.delegate({
      executionMode: "parallel",
      tasks: [
        { providerId: "pq1", title: "leaf-first-submitted", prompt: "SLEEP=30 leaf", mode: "read" },
        { providerId: "pq1", title: "critical-root", prompt: "SLEEP=30 critical", mode: "read" },
        { providerId: "pq2", title: "downstream-child", prompt: "SLEEP=20 child", mode: "read", dependsOnIndexes: [1] },
      ],
    }, fx.context)
    const scores = mod.computeCriticalPathScores(fx.store.listTasks())
    const leafId = cpBatch.tasks[0].id
    const criticalId = cpBatch.tasks[1].id
    assert.ok(scores.get(criticalId).descendants > scores.get(leafId).descendants)
    assert.ok(scores.get(criticalId).depth > scores.get(leafId).depth)
    await manager.wait(cpBatch.tasks.map((t) => t.id), undefined, 15_000, "all")
    assert.equal(started[0], criticalId, `critical root must start before non-critical sibling on same provider; order=${started.join(",")}`)

    // Per-provider independent ready queues: global limit 2, per-provider limit 1,
    // with 2 tasks queued on pq1 and 1 on pq2 -> pq2 task is NOT starved by pq1's queue.
    started.length = 0
    fx.store.config.maxParallel = 2
    fx.store.config.maxParallelPerProvider = 1
    const perProviderBatch = await manager.delegate({
      executionMode: "parallel",
      tasks: [
        { providerId: "pq1", title: "p1-a", prompt: "SLEEP=80 a", mode: "read" },
        { providerId: "pq1", title: "p1-b", prompt: "SLEEP=80 b", mode: "read" },
        { providerId: "pq2", title: "p2-a", prompt: "SLEEP=80 c", mode: "read" },
      ],
    }, fx.context)
    await manager.wait(perProviderBatch.tasks.map((t) => t.id), undefined, 15_000, "all")
    const firstTwo = started.slice(0, 2).map((id) => fx.store.getTask(id).providerId).sort()
    assert.deepEqual(firstTwo, ["pq1", "pq2"], `independent provider queues should each start one task in first wave, got ${JSON.stringify(started)}`)
  } finally {
    await fx.dispose()
  }
})

test("team_conductor_meeting and buildTeamMeetingPlan support single-member overrides with inherited defaults and additionalProperties:false", async () => {
  const fx = await createFixture("meeting", ["mw1", "mw2", "mw3"])
  const prevTaskEnv = process.env.CLI_TEAM_TASK_ID
  delete process.env.CLI_TEAM_TASK_ID
  try {
    fx.store.config.providers.mw1.model = "w1-default-model"
    fx.store.config.providers.mw1.reasoningEffort = "low"
    fx.store.config.providers.mw1.contextWindow = "128k"
    fx.store.config.providers.mw2.model = "w2-default-model"
    fx.store.config.providers.mw2.reasoningEffort = "medium"
    fx.store.config.providers.mw2.contextWindow = "128k"

    const plan = mod.buildTeamMeetingPlan(fx.store.config, {
      topic: "0.27.0 架构决策评审",
      conductorProviderId: "mw3",
      workerProviderIds: ["mw1", "mw2"],
      workerOverrides: { mw1: { model: "w1-override-model", reasoningEffort: "high" } },
    })
    const [w1Task, w2Task] = plan.delegateInput.tasks
    assert.equal(w1Task.model, "w1-override-model")
    assert.equal(w1Task.reasoningEffort, "high")
    assert.equal(w1Task.contextWindow, undefined, "unmentioned override field is left unset so settings default is inherited")
    assert.equal(w2Task.model, undefined)
    assert.equal(w2Task.reasoningEffort, undefined)

    // Verify real task preparation inherits settings-page defaults for non-overridden fields.
    const { prepared } = await mod.prepareDelegateBatch({
      store: fx.store,
      request: plan.delegateInput,
      context: fx.context,
      validateCwd: async (cwd) => cwd,
    })
    assert.equal(prepared[0].task.model, "w1-override-model")
    assert.equal(prepared[0].task.reasoningEffort, "high")
    assert.equal(prepared[0].task.contextWindow, "128k", "inherited contextWindow from settings page")
    assert.equal(prepared[1].task.model, "w2-default-model")
    assert.equal(prepared[1].task.reasoningEffort, "medium")
    assert.equal(prepared[1].task.contextWindow, "128k")

    // Schema contract: top-level and nested override objects are closed.
    const tools = mod.toolDefinitions()
    const meetingTool = tools.find((tool) => tool.name === "team_conductor_meeting")
    assert.ok(meetingTool)
    assert.equal(meetingTool.inputSchema.additionalProperties, false)
    const workerOverridesSchema = meetingTool.inputSchema.properties.workerOverrides
    assert.equal(workerOverridesSchema.additionalProperties.additionalProperties, false)
    const inlineObj = meetingTool.inputSchema.properties.workerProviderIds.items.anyOf.find((s) => s.type === "object")
    assert.equal(inlineObj.additionalProperties, false)

    // handleTeamMeetingStart workerOverrides map path for single-member override.
    const captured = []
    const deps = {
      store: fx.store,
      tasks: {
        delegate: async (input) => {
          captured.push(input)
          const batch = await mod.prepareDelegateBatch({ store: fx.store, request: input, context: fx.context, validateCwd: async (cwd) => cwd })
          return { run: batch.run, tasks: batch.prepared.map((p) => p.task) }
        },
      },
    }
    const result = await mod.handleTeamMeetingStart({
      topic: "单成员临时覆写测试",
      conductorProviderId: "mw3",
      workerProviderIds: ["mw1", "mw2"],
      workerOverrides: { mw2: { model: "w2-map-model", contextWindow: "256k" } },
    }, { cwd: fx.temp, workspaceRoots: [fx.temp] }, deps)
    assert.equal(result.isError, undefined, JSON.stringify(result))
    assert.equal(captured.length, 1)
    assert.equal(captured[0].tasks[0].model, undefined, "mw1 inherits settings default model")
    assert.equal(captured[0].tasks[1].model, "w2-map-model")
    assert.equal(captured[0].tasks[1].contextWindow, "256k")

    await assert.rejects(
      mod.handleTeamMeetingStart({
        topic: "拒绝未知字段",
        workerProviderIds: [{ providerId: "mw1", model: "x", unexpectedKey: "bad" }],
      }, { cwd: fx.temp }, deps),
      /不支持的字段|unknown|additional/i,
    )
    await assert.rejects(
      mod.handleTeamMeetingStart({
        topic: "拒绝未知 workerOverrides 字段",
        workerProviderIds: ["mw1"],
        workerOverrides: { mw1: { temperature: 0.5 } },
      }, { cwd: fx.temp }, deps),
      /不支持的字段|unknown|additional/i,
    )
    assert.throws(() => mod.buildTeamMeetingPlan(fx.store.config, {
      topic: "reject extra",
      workerProviderIds: [{ providerId: "mw1", model: "m", extra: true }],
    }), /不支持字段/)
  } finally {
    if (prevTaskEnv === undefined) delete process.env.CLI_TEAM_TASK_ID
    else process.env.CLI_TEAM_TASK_ID = prevTaskEnv
    await fx.dispose()
  }
})

test("team_conductor_meeting inline workerProviderIds object override works as declared by inputSchema.anyOf", async () => {
  const fx = await createFixture("meeting-inline", ["miw1", "miw2"])
  const prevTaskEnv = process.env.CLI_TEAM_TASK_ID
  delete process.env.CLI_TEAM_TASK_ID
  try {
    let capturedInput
    const deps = {
      store: fx.store,
      tasks: {
        delegate: async (input) => {
          capturedInput = input
          const tasks = input.tasks.map((item, index) => ({
            id: `inline-task-${index}`,
            runId: "run-inline",
            sessionId: "s-inline",
            threadId: `inline-task-${index}`,
            providerId: item.providerId,
            providerName: item.providerId,
            title: item.title || item.providerId,
            prompt: item.prompt,
            mode: "read",
            model: item.model || "",
            reasoningEffort: item.reasoningEffort || "",
            contextWindow: item.contextWindow || "",
            status: "queued",
            createdAt: new Date().toISOString(),
            cwd: fx.temp,
            resumeMode: "none",
            skillIds: [],
            injectedSkills: [],
            events: [],
            progress: { phase: "queued", label: "queued" },
          }))
          return { run: { id: "run-inline", taskIds: tasks.map((t) => t.id) }, tasks }
        },
      },
    }
    await mod.handleTeamMeetingStart({
      topic: "内联单成员覆写",
      conductorProviderId: "miw2",
      workerProviderIds: ["miw1", { providerId: "miw2", model: "miw2-inline-model" }],
    }, { cwd: fx.temp, workspaceRoots: [fx.temp] }, deps)
    assert.ok(capturedInput, "delegate must be called for schema-valid inline override")
    assert.equal(capturedInput.tasks[1].model, "miw2-inline-model")
    assert.equal(capturedInput.tasks[0].model, undefined)
  } finally {
    if (prevTaskEnv === undefined) delete process.env.CLI_TEAM_TASK_ID
    else process.env.CLI_TEAM_TASK_ID = prevTaskEnv
    await fx.dispose()
  }
})

test("upstream failure defaults to skip_continue: downstream receives absence + reason, finishes without deadlock, and block_downstream still works", async () => {
  assert.equal(mod.DEFAULT_UPSTREAM_FAILURE_POLICY, "skip_continue")
  const prevPolicy = process.env.CLI_TEAM_UPSTREAM_FAILURE_POLICY
  delete process.env.CLI_TEAM_UPSTREAM_FAILURE_POLICY
  const fx = await createFixture("skip-continue", ["ps-fail", "ps-ok"])
  try {
    assert.equal(mod.upstreamFailurePolicyFor({ id: "any" }), "skip_continue")

    const delegated = await fx.manager.delegate({
      title: "skip-continue default verification",
      executionMode: "parallel",
      tasks: [
        { providerId: "ps-fail", title: "boom member", prompt: "FAIL_ME SLEEP=20", mode: "read" },
        { providerId: "ps-ok", title: "surviving downstream", prompt: "continue without absent member", mode: "read", dependsOnIndexes: [0] },
      ],
    }, fx.context)
    const [upstreamId, downstreamId] = delegated.tasks.map((t) => t.id)
    const waited = await fx.manager.wait([upstreamId, downstreamId], undefined, 20_000, "all")
    assert.equal(waited.timedOut, false, JSON.stringify(waited))
    const upstream = fx.store.getTask(upstreamId)
    const downstream = fx.store.getTask(downstreamId)
    assert.equal(upstream.status, "failed", "failed upstream remains failed for manual takeover")
    assert.equal(downstream.status, "succeeded", `downstream must continue and finish instead of deadlocking: ${JSON.stringify(downstream)}`)
    assert.ok(!downstream.blockedByUpstream?.length)

    const skipEvent = downstream.events.find((ev) => ev.data?.kind === "upstream_skip_continue")
    assert.ok(skipEvent, "expected upstream_skip_continue status event on downstream")
    assert.deepEqual(skipEvent.data.upstreamIds, [upstreamId])
    assert.equal(skipEvent.data.manualTakeoverAvailable, true)
    assert.match(skipEvent.text, /上游成员未成功或缺席/)
    assert.match(skipEvent.text, /手动接盘/)

    // Failure reason + absence fact are present in both the context builder and the actual CLI prompt.
    const blocks = mod.buildUpstreamContextBlocks(fx.store, downstream)
    const blockText = blocks.join("\n")
    assert.match(blockText, /成员缺席/)
    assert.match(blockText, /UPSTREAM_BOOM_REASON_0x27/)
    const actualPrompt = fs.readFileSync(path.join(fx.promptDir, `${downstreamId}.prompt.txt`), "utf8")
    assert.match(actualPrompt, /成员缺席/)
    assert.match(actualPrompt, /UPSTREAM_BOOM_REASON_0x27/)
    assert.equal(downstream.result?.startsWith("FIXTURE_OK_"), true, "downstream fixture produced real result")

    // Safety boundary: explicit block_downstream policy is NOT relaxed.
    const explicitBlock = await fx.manager.delegate({
      title: "explicit block_downstream",
      executionMode: "parallel",
      tasks: [
        { providerId: "ps-fail", title: "fail again", prompt: "FAIL_ME SLEEP=10", mode: "read" },
        {
          providerId: "ps-ok",
          title: "explicitly blocked",
          prompt: "must stay blocked",
          mode: "read",
          dependsOnIndexes: [0],
          upstreamFailurePolicy: "block_downstream",
        },
      ],
    }, fx.context)
    const blockedWait = await fx.manager.wait(explicitBlock.tasks.map((t) => t.id), undefined, 15_000, "all")
    assert.equal(blockedWait.timedOut, false)
    const blockedDownstream = fx.store.getTask(explicitBlock.tasks[1].id)
    assert.equal(blockedDownstream.status, "blocked_by_upstream", JSON.stringify(blockedDownstream))
    assert.deepEqual(blockedDownstream.blockedByUpstream, [explicitBlock.tasks[0].id])
    assert.equal(fs.existsSync(path.join(fx.promptDir, `${blockedDownstream.id}.prompt.txt`)), false, "blocked task must never execute")
  } finally {
    if (prevPolicy === undefined) delete process.env.CLI_TEAM_UPSTREAM_FAILURE_POLICY
    else process.env.CLI_TEAM_UPSTREAM_FAILURE_POLICY = prevPolicy
    await fx.dispose()
  }
})
