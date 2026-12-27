import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const capturePath = path.join(root, "tests/fixtures/acp-permission-capture.json")
const CORE_IDS = ["claude", "codex", "codebuddy", "qwen", "doubao", "kimi", "stepcode", "opencode", "antigravity", "qoder"]

function disabledCore(enableId) {
  const out = Object.fromEntries(CORE_IDS.map((id) => [id, { enabled: false }]))
  if (enableId) out[enableId] = { enabled: true, model: "" }
  return out
}

function withPrependedBin(baseEnv, binDir) {
  const clean = { ...baseEnv }
  const currentPath = clean.PATH || clean.Path || process.env.PATH || process.env.Path || ""
  delete clean.Path
  clean.PATH = `${binDir}${path.delimiter}${currentPath}`
  if (process.platform === "win32") clean.Path = clean.PATH
  return clean
}

/** 构造模拟双槽 ACP permission + 多场景的临时 CLI 脚本。 */
async function createMockAcpScript(dir) {
  const scriptPath = path.join(dir, "mock-acp-cli.mjs")
  const capture = JSON.parse(await readFile(capturePath, "utf8"))
  const script = `
import fs from "node:fs";
import readline from "node:readline";
const capture = ${JSON.stringify(capture)};
const recordFile = process.env.MOCK_ACP_RECORD;
const scenario = process.env.MOCK_ACP_SCENARIO || "two_slots";
const args = process.argv.slice(2);
if (args.includes("--version")) { process.stdout.write("1.5.25\\n"); process.exit(0); }
if (args[0] === "auth") { process.stdout.write("logged in\\n"); process.exit(0); }
if (args[0] !== "acp") { process.exit(0); }
function send(m) { process.stdout.write(JSON.stringify(m) + "\\n"); }
let permCount = 0;
let promptId = null;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));
process.stdin.on("end", () => process.exit(0));
process.stdin.on("error", () => process.exit(0));
rl.on("line", (line) => {
  const t = line.trim();
  if (!t) return;
  let msg;
  try { msg = JSON.parse(t); } catch { return; }
  if (recordFile && msg.id && msg.result) {
    fs.appendFileSync(recordFile, JSON.stringify({ responseId: msg.id, result: msg.result }) + "\\n");
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "MockACP", version: "1.5.25" }, authMethods: [{ id: "oauth-personal", name: "Log in with Google" }] } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-s1" } });
    return;
  }
  if (msg.method === "session/set_mode" || msg.method === "session/set_model" || msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    setTimeout(() => process.exit(0), 20);
    return;
  }
  if (msg.method === "session/prompt") {
    promptId = msg.id;
    if (scenario === "two_slots") {
      send({
        jsonrpc: "2.0",
        id: "perm-1",
        method: "session/request_permission",
        params: {
          sessionId: "acp-s1",
          toolCall: { sessionUpdate: "tool_call", toolCallId: "call_1", name: "run_command", status: "pending", title: "npm test", kind: "execute", rawInput: { CommandLine: "npm test" } },
          options: capture.requestPermission.params.options,
        },
      });
      send({
        jsonrpc: "2.0",
        id: "perm-2",
        method: "session/request_permission",
        params: {
          sessionId: "acp-s1",
          toolCall: { sessionUpdate: "tool_call", toolCallId: "call_2", name: "run_command", status: "pending", title: "git push origin main", kind: "execute", rawInput: { CommandLine: "git push origin main" } },
          options: capture.requestPermission.params.options,
        },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: "perm-1",
      method: "session/request_permission",
      params: {
        sessionId: "acp-s1",
        toolCall: { sessionUpdate: "tool_call", toolCallId: "call_1", name: "run_command", status: "pending", title: "npm test", kind: "execute", rawInput: { CommandLine: "npm test" } },
        options: capture.requestPermission.params.options,
      },
    });
    return;
  }
  if (msg.id === "perm-1" || msg.id === "perm-2") {
    permCount += 1;
    const expected = scenario === "two_slots" ? 2 : 1;
    if (permCount >= expected && promptId !== null) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done-acp" } } } });
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
    }
  }
});
`
  await writeFile(scriptPath, script, "utf8")
  return scriptPath
}

async function installLauncher(binDir, name, targetScript) {
  await mkdir(binDir, { recursive: true })
  if (process.platform === "win32") {
    const file = path.join(binDir, `${name}.cmd`)
    await writeFile(file, ["@ECHO off", "SETLOCAL", `endLocal & node "${targetScript}" %*`].join("\r\n"))
    return file
  }
  const file = path.join(binDir, name)
  await writeFile(file, `#!/bin/sh\nexec "${process.execPath}" "${targetScript}" "$@"\n`, { mode: 0o755 })
  return file
}

function createMcpClient(dataDir, homeDir, binDir, extraEnv = {}) {
  const child = spawn(process.execPath, [path.join(root, "dist/server.mjs")], {
    env: withPrependedBin(
      {
        ...process.env,
        CLI_TEAM_DATA_DIR: dataDir,
        HOME: homeDir,
        USERPROFILE: homeDir,
        ...extraEnv,
      },
      binDir,
    ),
    stdio: ["pipe", "pipe", "pipe"],
  })
  let buffer = ""
  let stderr = ""
  let seq = 0
  const pending = new Map()
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString()
  })
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString()
    let index
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        continue
      }
      if (msg.id === undefined || !pending.has(msg.id)) continue
      const entry = pending.get(msg.id)
      pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error) {
        const err = new Error(msg.error.message)
        err.code = msg.error.code
        entry.reject(err)
      } else {
        entry.resolve(msg.result)
      }
    }
  })
  function request(method, params = {}, timeout = 25000) {
    const id = ++seq
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`${method} timed out: ${stderr.slice(-1500)}`))
      }, timeout)
      pending.set(id, { resolve, reject, timer })
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    })
    promise.requestId = id
    return promise
  }
  function notify(method, params = {}) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`)
  }
  let sessionNonce = ""
  async function callTool(name, args, extraMeta = {}) {
    return await request("tools/call", {
      name,
      arguments: args,
      _meta: { ...extraMeta, ...(sessionNonce ? { sessionNonce } : {}) },
    })
  }
  async function init() {
    await request("initialize", { protocolVersion: "2025-11-25", capabilities: {} })
    notify("notifications/initialized", {})
    const uiRes = await request("resources/read", { uri: "ui://cli-team-console/dashboard.html" })
    const match = /<meta\s+name="cli-team-nonce"\s+content="([^"]+)"/i.exec(uiRes?.contents?.[0]?.text ?? "")
    if (match?.[1]) sessionNonce = match[1]
  }
  async function close() {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise((resolve) => {
        const killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill()
        }, 2500)
        killTimer.unref?.()
        child.once("close", () => {
          clearTimeout(killTimer)
          resolve()
        })
        child.stdin.end()
      })
    }
  }
  return { request, notify, callTool, init, close }
}

async function waitUntil(fn, timeoutMs = 8000, label = "waitUntil") {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const result = await fn()
    if (result) return result
    await new Promise((r) => setTimeout(r, 80))
  }
  throw new Error(`${label} timed out after ${timeoutMs}ms`)
}

test("1. audit failure blocks approval: 独立审计写盘失败时绝不向外部进程写入放行", async (t) => {
  const { build } = await import("esbuild")
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-audit-fail-"))
  let managerRef = null
  const prevAcpSwitch = process.env.CLI_TEAM_AGY_ACP_TRANSPORT
  const prevScenario = process.env.MOCK_ACP_SCENARIO
  const prevRec = process.env.MOCK_ACP_RECORD
  const prevPath = process.env.PATH
  const prevWinPath = process.env.Path
  t.after(async () => {
    if (managerRef) await managerRef.shutdown().catch(() => undefined)
    if (prevAcpSwitch === undefined) delete process.env.CLI_TEAM_AGY_ACP_TRANSPORT
    else process.env.CLI_TEAM_AGY_ACP_TRANSPORT = prevAcpSwitch
    if (prevScenario === undefined) delete process.env.MOCK_ACP_SCENARIO
    else process.env.MOCK_ACP_SCENARIO = prevScenario
    if (prevRec === undefined) delete process.env.MOCK_ACP_RECORD
    else process.env.MOCK_ACP_RECORD = prevRec
    if (prevPath === undefined) delete process.env.PATH
    else process.env.PATH = prevPath
    if (prevWinPath === undefined) delete process.env.Path
    else process.env.Path = prevWinPath
    await rm(temp, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 }).catch(() => undefined)
  })

  const bundleFile = path.join(temp, "bundle.mjs")
  await build({
    stdin: {
      contents: `
        export { Store } from ${JSON.stringify(path.join(root, "src/server/store.ts"))};
        export { TaskManager } from ${JSON.stringify(path.join(root, "src/server/tasks.ts"))};
        export { HealthService } from ${JSON.stringify(path.join(root, "src/server/health.ts"))};
      `,
      resolveDir: root,
      loader: "ts",
    },
    outfile: bundleFile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
  })
  const mod = await import(pathToFileURL(bundleFile).href)
  const dataDir = path.join(temp, "data")
  const paths = {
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
    tmp: path.join(dataDir, "tmp"),
  }
  // 故意把 approvalAudit 建为目录，触发 appendFile EISDIR/EPERM 失败。
  await mkdir(paths.approvalAudit, { recursive: true })
  const store = new mod.Store(paths)
  await store.init()
  t.after(() => store.releaseWriterLock())
  const health = new mod.HealthService(store)
  const manager = new mod.TaskManager(store, health)
  managerRef = manager

  const acpRecord = path.join(temp, "acp-record.jsonl")
  const binDir = path.join(temp, "bin")
  const mockScript = await createMockAcpScript(temp)
  await installLauncher(binDir, "agy", mockScript)
  await store.patchConfig({ providers: disabledCore("antigravity") })

  process.env.CLI_TEAM_AGY_ACP_TRANSPORT = "1"
  process.env.MOCK_ACP_SCENARIO = "low_risk"
  process.env.MOCK_ACP_RECORD = acpRecord
  process.env.PATH = `${binDir}${path.delimiter}${prevPath ?? ""}`
  if (process.platform === "win32") process.env.Path = process.env.PATH

  const { tasks } = await manager.delegate(
    { tasks: [{ providerId: "antigravity", title: "audit fail test", prompt: "test", mode: "read", cwd: temp }] },
    { cwd: temp, additionalDirectories: [] },
  )
  await waitUntil(() => {
    const task = store.getTask(tasks[0].id)
    if (task && ["failed", "succeeded", "cancelled", "interrupted"].includes(task.status)) {
      throw new Error("task ended prematurely: " + JSON.stringify({ status: task.status, error: task.error, events: task.events }))
    }
    return task?.status === "waiting_approval" ? task : null
  }, 8000, "test1-waiting")

  await assert.rejects(
    () => manager.approve(tasks[0].id, "allow", { actor: "host", hostAssessment: "低风险构建命令" }),
    /EISDIR|EPERM|EACCES|ENOENT|operation/i,
  )
  const recExists = await readFile(acpRecord, "utf8").catch(() => "")
  assert.equal(recExists.trim(), "", "审计写盘失败时绝不能向 ACP 写入任何授权响应")
})

test("2. 分级两级审批、不可绕过高危栅栏、多槽队列与批量摘要校验", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-tiered-"))
  let client = null
  t.after(async () => {
    if (client) await client.close().catch(() => undefined)
    await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  const dataDir = path.join(temp, "data")
  const homeDir = path.join(temp, "home")
  const binDir = path.join(temp, "bin")
  await mkdir(path.join(homeDir, ".gemini", "antigravity-cli"), { recursive: true })
  await writeFile(path.join(homeDir, ".gemini", "antigravity-cli", "settings.json"), JSON.stringify({ permissions: { deny: [], ask: [] } }))
  const acpRecord = path.join(temp, "acp-record.jsonl")
  const mockScript = await createMockAcpScript(temp)
  await installLauncher(binDir, "agy", mockScript)

  client = createMcpClient(dataDir, homeDir, binDir, {
    CLI_TEAM_AGY_ACP_TRANSPORT: "1",
    MOCK_ACP_SCENARIO: "two_slots",
    MOCK_ACP_RECORD: acpRecord,
  })
  await client.init()
  await client.callTool("team_config_set", { patch: { providers: disabledCore("antigravity") } })

  const del = await client.callTool("team_delegate", {
    tasks: [{ providerId: "antigravity", title: "two-slots", prompt: "run", mode: "read", cwd: temp }],
  }, { "com.qoder/request-context-v1": { cwd: temp, additionalDirectories: [] } })
  assert.equal(del.isError, undefined, JSON.stringify(del))
  const taskId = del.structuredContent.tasks[0].id
  const waitingTask = await waitUntil(async () => {
    const detail = await client.callTool("team_task_detail", { taskId })
    const t0 = detail.structuredContent.task
    if (["failed", "succeeded", "cancelled", "interrupted"].includes(t0.status)) {
      throw new Error("test2 task ended prematurely: " + JSON.stringify({ status: t0.status, error: t0.error, events: t0.events }))
    }
    return t0.status === "waiting_approval" && (t0.pendingApprovals?.length ?? 0) === 2 ? t0 : null
  }, 8000, "test2-waiting")
  const slot1 = waitingTask.pendingApprovals[0]
  const slot2 = waitingTask.pendingApprovals[1]
  assert.equal(slot1.riskLevel, "low_risk")
  assert.equal(slot2.riskLevel, "high_risk")

  // (a) 宿主尝试越权放行 slot 2 (git push) -> 必须被服务端高危栅栏拦截，并写 blockedByGuard=true 审计。
  const blockedRes = await client.callTool("team_host_review_approval", {
    taskId,
    approvalId: slot2.id,
    action: "allow",
    hostAssessment: "误判试图放行",
  })
  assert.equal(blockedRes.isError, true)
  assert.match(blockedRes.content[0].text, /高危或权限外操作禁止宿主代理自动放行/)

  // (b) 宿主合法一审放行低风险 slot 1 -> 成功并推进队头到 slot 2。
  const hostLowRes = await client.callTool("team_host_review_approval", {
    taskId,
    approvalId: slot1.id,
    action: "allow",
    hostAssessment: "工作区内常规 npm test，安全放行",
  })
  assert.equal(hostLowRes.isError, undefined)
  assert.equal(hostLowRes.structuredContent.task.status, "waiting_approval")
  assert.equal(hostLowRes.structuredContent.task.approval.id, slot2.id)

  // (c) 宿主对高危 slot 2 调用 escalate 升级给用户（附中文风险研判）。
  const escRes = await client.callTool("team_host_review_approval", {
    taskId,
    approvalId: slot2.id,
    action: "escalate",
    hostAssessment: "涉及 git push origin main 远端写入，请用户确认是否推送",
  })
  assert.equal(escRes.isError, undefined)
  assert.equal(escRes.structuredContent.task.approval.escalatedToUser, true)
  assert.match(escRes.structuredContent.task.approval.hostAssessment, /git push/)

  // (d) 批量审批：传入篡改过的 batchDigest 必须被拒绝；再使用快照里真实的 batchDigest 放行 slot 2。
  const badBatch = await client.callTool("team_approve_batch", {
    decision: "allow",
    batchDigest: "000000000000dead",
    items: [{ taskId, approvalId: slot2.id }],
  })
  assert.equal(badBatch.isError, true)
  assert.match(badBatch.content[0].text, /摘要不匹配/)

  const snap = await client.callTool("team_snapshot", {})
  const snapTask = snap.structuredContent.tasks.find((item) => item.id === taskId)
  const realDigest = snapTask.approval.batchDigest
  assert.ok(realDigest && realDigest.length === 16)

  const okBatch = await client.callTool("team_approve_batch", {
    decision: "allow",
    batchDigest: realDigest,
    items: [{ taskId, approvalId: slot2.id }],
    note: "用户已核验推送",
  })
  assert.equal(okBatch.isError, undefined)

  const waited = await client.callTool("team_wait", { taskIds: [taskId], timeoutMs: 15000 })
  assert.equal(waited.structuredContent.tasks[0].status, "succeeded")

  const auditRaw = await readFile(path.join(dataDir, "audit", "approvals.jsonl"), "utf8")
  const audits = auditRaw.trim().split(/\r?\n/).map((l) => JSON.parse(l))
  assert.ok(audits.some((a) => a.actor === "host" && a.blockedByGuard === true && a.approvalId === slot2.id))
  assert.ok(audits.some((a) => a.actor === "host" && a.action === "allow" && a.approvalId === slot1.id))
  assert.ok(audits.some((a) => a.actor === "host" && a.action === "escalate" && a.approvalId === slot2.id))
  assert.ok(audits.some((a) => a.actor === "user" && a.action === "allow" && a.batchDigest === realDigest))
})

test("3. 无副作用启动参数报错触发单次去参数重试（不换模型），有工具副作用时不重试", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-arg-retry-"))
  let clientA = null
  let clientB = null
  t.after(async () => {
    if (clientA) await clientA.close().catch(() => undefined)
    if (clientB) await clientB.close().catch(() => undefined)
    await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  const homeDir = path.join(temp, "home")
  await mkdir(homeDir, { recursive: true })
  const binDirA = path.join(temp, "binA")
  const invLog = path.join(temp, "qoder-invocations.jsonl")
  const scriptPath = path.join(temp, "fake-qoder.mjs")
  await writeFile(
    scriptPath,
    `
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) { process.stdout.write("1.1.106\\n"); process.exit(0); }
if (args.includes("--list-models")) { process.stdout.write("kept-model\\n"); process.exit(0); }
if (args.includes("whoami") || args[0] === "status") { process.stdout.write("Auth Source: local\\nLogin Method: browser\\n"); process.exit(0); }
fs.appendFileSync(${JSON.stringify(invLog)}, JSON.stringify(args) + "\\n");
if (process.env.RETRY_MODE === "side_effect") {
  process.stdout.write(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { cmd: "ls" } }] } }) + "\\n");
  process.stderr.write("error: unknown option '--reasoning-effort'\\n");
  process.exit(1);
}
if (args.includes("--reasoning-effort")) {
  process.stderr.write("error: unknown option '--reasoning-effort'\\n");
  process.exit(1);
}
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "retried-ok" }) + "\\n");
`,
    "utf8",
  )
  await installLauncher(binDirA, "qodercli", scriptPath)

  const dataDirA = path.join(temp, "dataA")
  await mkdir(dataDirA, { recursive: true })
  // 写入最小 models-cache 让测试自定义模型 kept-model 合法通过 dispatch 门禁。
  await writeFile(
    path.join(dataDirA, "models-cache.json"),
    JSON.stringify({
      version: 1,
      providers: {
        qoder: {
          fetchedAt: new Date().toISOString(),
          models: [{ id: "kept-model", name: "Kept Model", origin: "realtime", source: "CLI 实时" }],
        },
      },
    }),
  )
  clientA = createMcpClient(dataDirA, homeDir, binDirA)
  await clientA.init()
  await clientA.callTool("team_config_set", {
    patch: {
      providers: {
        ...disabledCore("qoder"),
        qoder: { enabled: true, model: "kept-model", reasoningEffort: "high", contextWindow: "400k" },
      },
    },
  })
  const delA = await clientA.callTool("team_delegate", {
    tasks: [{ providerId: "qoder", title: "retry-clean", prompt: "hello", mode: "read", cwd: temp }],
  }, { "com.qoder/request-context-v1": { cwd: temp, additionalDirectories: [] } })
  assert.equal(delA.isError, undefined, JSON.stringify(delA))
  const waitedA = await clientA.callTool("team_wait", { taskIds: [delA.structuredContent.tasks[0].id], timeoutMs: 15000 })
  assert.equal(waitedA.structuredContent.tasks[0].status, "succeeded")
  const invocationsA = (await readFile(invLog, "utf8")).trim().split(/\r?\n/).map((l) => JSON.parse(l))
  assert.equal(invocationsA.length, 2, "无副作用参数错误必须精确触发 1 次去参数重试")
  assert.equal(invocationsA[0].includes("--reasoning-effort"), true)
  assert.equal(invocationsA[1].includes("--reasoning-effort"), false)
  assert.equal(invocationsA[1].includes("--context-window"), false)
  assert.equal(invocationsA[1][invocationsA[1].indexOf("--model") + 1], "kept-model")
  await clientA.close()

  // 第二场景：已经有 tool 副作用输出时，即使命中参数关键词也绝不重试。
  const invLog2 = path.join(temp, "qoder-invocations-2.jsonl")
  const scriptPath2 = path.join(temp, "fake-qoder-2.mjs")
  await writeFile(scriptPath2, (await readFile(scriptPath, "utf8")).replace(JSON.stringify(invLog), JSON.stringify(invLog2)), "utf8")
  const binDirB = path.join(temp, "binB")
  await installLauncher(binDirB, "qodercli", scriptPath2)
  const dataDirB = path.join(temp, "dataB")
  await mkdir(dataDirB, { recursive: true })
  await writeFile(
    path.join(dataDirB, "models-cache.json"),
    JSON.stringify({
      version: 1,
      providers: {
        qoder: {
          fetchedAt: new Date().toISOString(),
          models: [{ id: "kept-model", name: "Kept Model", origin: "realtime", source: "CLI 实时" }],
        },
      },
    }),
  )
  clientB = createMcpClient(dataDirB, homeDir, binDirB, { RETRY_MODE: "side_effect" })
  await clientB.init()
  await clientB.callTool("team_config_set", {
    patch: {
      providers: {
        ...disabledCore("qoder"),
        qoder: { enabled: true, model: "kept-model", reasoningEffort: "high" },
      },
    },
  })
  const delB = await clientB.callTool("team_delegate", {
    tasks: [{ providerId: "qoder", title: "no-retry-side-effect", prompt: "hello", mode: "read", cwd: temp }],
  }, { "com.qoder/request-context-v1": { cwd: temp, additionalDirectories: [] } })
  assert.equal(delB.isError, undefined, JSON.stringify(delB))
  const waitedB = await clientB.callTool("team_wait", { taskIds: [delB.structuredContent.tasks[0].id], timeoutMs: 15000 })
  assert.equal(waitedB.structuredContent.tasks[0].status, "failed")
  const invocationsB = (await readFile(invLog2, "utf8")).trim().split(/\r?\n/).map((l) => JSON.parse(l))
  assert.equal(invocationsB.length, 1, "已有 tool 副作用时严禁自动重试")
})

test("4. MCP notifications/cancelled 立即中断正在等待的 team_wait", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-cancel-"))
  let client = null
  t.after(async () => {
    if (client) await client.close().catch(() => undefined)
    await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  const homeDir = path.join(temp, "home")
  await mkdir(homeDir, { recursive: true })
  const binDir = path.join(temp, "bin")
  const scriptPath = path.join(temp, "slow-cli.mjs")
  await writeFile(
    scriptPath,
    `
const args = process.argv.slice(2);
if (args.includes("--version")) { process.stdout.write("1.1.106\\n"); process.exit(0); }
if (args.includes("--list-models")) { process.stdout.write("kept-model\\n"); process.exit(0); }
if (args.includes("whoami") || args[0] === "status") { process.stdout.write("Auth Source: local\\nLogin Method: browser\\n"); process.exit(0); }
setTimeout(() => {
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "slow-done" }) + "\\n");
}, 8000);
`,
    "utf8",
  )
  await installLauncher(binDir, "qodercli", scriptPath)
  client = createMcpClient(path.join(temp, "data"), homeDir, binDir)
  await client.init()
  await client.callTool("team_config_set", { patch: { providers: disabledCore("qoder") } })
  const del = await client.callTool("team_delegate", {
    tasks: [{ providerId: "qoder", title: "slow-wait", prompt: "wait", mode: "read", cwd: temp }],
  }, { "com.qoder/request-context-v1": { cwd: temp, additionalDirectories: [] } })
  const taskId = del.structuredContent.tasks[0].id

  const waitPromise = client.request("tools/call", {
    name: "team_wait",
    arguments: { taskIds: [taskId], timeoutMs: 30000 },
  }, 15000)
  const startedAt = Date.now()
  await new Promise((r) => setTimeout(r, 200))
  client.notify("notifications/cancelled", { requestId: waitPromise.requestId, reason: "caller_cancelled" })

  await assert.rejects(waitPromise, (err) => {
    const elapsed = Date.now() - startedAt
    assert.ok(elapsed < 4000, `team_wait 应在取消后立即结束，实际耗时 ${elapsed}ms`)
    assert.match(err.message, /取消/)
    return true
  })
  await client.callTool("team_cancel", { taskId, reason: "test_cleanup" })
})

test("5. team_wait 遇到未升级的 waiting_approval 立即唤醒宿主一审，不空等 timeout", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-wait-approval-"))
  let client = null
  t.after(async () => {
    if (client) await client.close().catch(() => undefined)
    await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  const dataDir = path.join(temp, "data")
  const homeDir = path.join(temp, "home")
  await mkdir(dataDir, { recursive: true })
  await mkdir(homeDir, { recursive: true })
  client = createMcpClient(dataDir, homeDir, path.join(temp, "bin"))
  await client.init()
  await client.callTool("team_config_set", {
    patch: {
      providers: {
        ...disabledCore(),
        approvalprobe: {
          name: "Approval Probe",
          executable: process.execPath,
          enabled: true,
          model: "",
          color: "#123456",
          custom: {
            name: "Approval Probe",
            executable: process.execPath,
            args: [path.join(root, "tests/fixtures/approval-cli.mjs")],
            promptMode: "arg",
            outputFormat: "ndjson",
            keepStdinOpen: true,
            color: "#123456",
          },
        },
      },
    },
  })
  const del = await client.callTool("team_delegate", {
    tasks: [{ providerId: "approvalprobe", title: "wait-approval-fast", prompt: "go", mode: "read", cwd: temp }],
  }, { "com.qoder/request-context-v1": { cwd: temp, additionalDirectories: [] } })
  const taskId = del.structuredContent.tasks[0].id
  const startedAt = Date.now()
  const waited = await client.callTool("team_wait", { taskIds: [taskId], timeoutMs: 15000 })
  const elapsed = Date.now() - startedAt
  assert.equal(waited.isError, undefined, JSON.stringify(waited))
  assert.equal(waited.structuredContent.waitingApproval, true)
  assert.equal(waited.structuredContent.timedOut, false)
  assert.ok(elapsed < 4000, `team_wait should wake promptly on waiting_approval, got ${elapsed}ms`)
  assert.match(waited.content[0].text, /team_host_review_approval/)
  const approvalId = waited.structuredContent.tasks[0].approval?.id
  const reviewed = await client.callTool("team_host_review_approval", {
    taskId,
    approvalId,
    action: "allow",
    hostAssessment: "工作区内安全 npm test，立即放行",
  })
  assert.equal(reviewed.isError, undefined, JSON.stringify(reviewed))
  const done = await client.callTool("team_wait", { taskIds: [taskId], timeoutMs: 10000 })
  assert.equal(done.structuredContent.tasks[0].status, "succeeded")
})
