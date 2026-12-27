import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build, stop } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
let tmpDir
let playbooksMod
let acpMod
let taskAcpMod
let doctorMod
let storeMod
let healthMod
let toolsMod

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

before(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), "cli-team-phase-c-"))
  playbooksMod = await bundle("src/shared/playbooks.ts", "playbooks")
  acpMod = await bundle("src/server/acp-runner.ts", "acp-runner")
  taskAcpMod = await bundle("src/server/task-acp.ts", "task-acp")
  doctorMod = await bundle("src/server/doctor.ts", "doctor")
  storeMod = await bundle("src/server/store.ts", "store")
  healthMod = await bundle("src/server/health.ts", "health")
  toolsMod = await bundle("src/server/tools.ts", "tools")
})

after(async () => {
  delete process.env.CLI_TEAM_DOUBAO_ACP_TRANSPORT
  await stop()
  await rm(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }).catch(() => undefined)
})

test("3 套内置 Playbook 模板能装配正确拓扑与权限", () => {
  const specs = playbooksMod.listPlaybooks()
  assert.deepEqual(
    specs.map((s) => s.id),
    ["code-review-panel", "plan-pk", "pipeline"],
  )

  const review = playbooksMod.buildPlaybookDelegateInput("code-review-panel", {
    prompt: "检查并发与安全问题",
    providerIds: ["qoder", "claude", "codex"],
  })
  assert.equal(review.executionMode, "parallel")
  assert.equal(review.tasks.length, 3)
  assert.equal(review.tasks.every((t) => t.mode === "read"), true)

  const pk = playbooksMod.buildPlaybookDelegateInput("plan-pk", {
    prompt: "设计状态持久化迁移方案",
    providerIds: ["qoder", "claude"],
  })
  assert.equal(pk.executionMode, "parallel")
  assert.equal(pk.tasks.length, 2)
  assert.equal(pk.tasks.every((t) => t.mode === "read"), true)

  const pipeline = playbooksMod.buildPlaybookDelegateInput("pipeline", {
    prompt: "实现模块导出并审查",
    providerIds: ["qoder", "claude", "codex"],
  })
  assert.equal(pipeline.executionMode, "serial")
  assert.equal(pipeline.tasks.length, 3)
  assert.equal(pipeline.tasks[0].mode, "read")
  assert.equal(pipeline.tasks[1].mode, "edit")
  assert.equal("worktree" in pipeline.tasks[1], false)
  assert.deepEqual(pipeline.tasks[1].dependsOnIndexes, [0])
  assert.equal(pipeline.tasks[2].mode, "read")
  assert.deepEqual(pipeline.tasks[2].dependsOnIndexes, [1])
})

test("Doubao ACP 参数生成合规，不跳过权限且受 doubaoAcpTransport 默认关闭门控", async () => {
  const editArgs = acpMod.buildAcpArgs({
    providerProfile: "doubao",
    cwd: "D:/repo",
    model: "doubao-code",
    reasoningEffort: "high",
    mode: "edit",
  })
  assert.deepEqual(editArgs, [
    "acp",
    "serve",
    "-C",
    "D:/repo",
    "--model",
    "doubao-code",
    "--effort",
    "high",
    "--permission-mode",
    "auto",
  ])
  assert.equal(editArgs.includes("bypass_permissions"), false)
  assert.equal(editArgs.includes("--dangerously-skip-permissions"), false)

  const readArgs = acpMod.buildAcpArgs({
    providerProfile: "doubao",
    cwd: "D:/repo",
    mode: "read",
  })
  assert.equal(readArgs[readArgs.length - 1], "plan")

  // Antigravity 默认行为零回归
  const agyArgs = acpMod.buildAcpArgs({ mode: "read", addDirs: ["D:/a"] })
  assert.deepEqual(agyArgs, ["acp", "--stdio", "--add-dir", "D:/a"])

  delete process.env.CLI_TEAM_DOUBAO_ACP_TRANSPORT
  const outcome = await taskAcpMod.tryRunDoubaoAcp({
    task: { id: "t_db", mode: "read", skillIds: [] },
    provider: { id: "doubao", executable: "doubao" },
  })
  assert.equal(outcome, "fallback")
})

test("runDoctorDiagnostics 与 team_doctor 严格过滤敏感信息并可通过 MCP 工具调用", async (t) => {
  const data = path.join(tmpDir, "doctor-data")
  const store = new storeMod.Store(makePaths(data))
  await store.init()
  t.after(() => store.releaseWriterLock())

  const dirtyText = [
    "Auth Source: local",
    "Username: alice_secret",
    "Email: alice@secret.invalid",
    "Avatar: https://example.com/avatar.png",
    "Token: sk-1234567890abcdef",
    "Login Method: browser",
  ].join("\n")
  assert.equal(doctorMod.sanitizeDoctorDetail(dirtyText), "Auth Source: local | Login Method: browser")

  // 仅保留一个本地 node 伪造 CLI，避免探测真实外部网络或慢 CLI
  for (const p of Object.values(store.config.providers)) {
    p.enabled = p.id === "qoder"
  }
  store.config.providers.qoder.executable = process.execPath
  store.config.providers.qoder.commands.version = [process.execPath, "-e", "console.log('1.1.111')"]
  store.config.providers.qoder.commands.auth = [process.execPath, "-e", `console.log(${JSON.stringify(dirtyText)})`]

  const health = new healthMod.HealthService(store)
  const report = await doctorMod.runDoctorDiagnostics({ store, health, providerId: "qoder" })
  assert.equal(report.providers.length, 1)
  assert.equal(report.providers[0].installed, true)
  assert.equal(report.providers[0].auth, "logged_in")
  const dumped = JSON.stringify(report)
  assert.equal(dumped.includes("alice_secret"), false)
  assert.equal(dumped.includes("alice@secret.invalid"), false)
  assert.equal(dumped.includes("sk-1234567890abcdef"), false)

  const pbListRes = await toolsMod.callTool("team_playbook_list", {}, { additionalDirectories: [] }, {
    store,
    tasks: { delegate: async () => ({}) },
    health,
  })
  assert.equal(pbListRes.isError, undefined)
  assert.equal(pbListRes.structuredContent.playbooks.length, 3)

  const doctorToolRes = await toolsMod.callTool("team_doctor", { providerId: "qoder" }, { additionalDirectories: [] }, {
    store,
    tasks: { delegate: async () => ({}) },
    health,
  })
  assert.equal(doctorToolRes.isError, undefined)
  assert.ok(doctorToolRes.structuredContent.sanitizedTextSummary.includes("环境诊断"))
})
