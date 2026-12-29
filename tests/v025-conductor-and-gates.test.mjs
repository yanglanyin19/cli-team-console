/**
 * v0.25.0 comprehensive regression & E2E gates (ZERO real CLI side effects):
 * - Conductor planner: parallel & roundtable full-prefix deps, fail-closed validation,
 *   Windows/WSL isolation, max workers, strict boolean readOnly, appOnly nonce gate.
 * - Real upstream summary injection over fake CLI fixture (parallel + roundtable)
 *   plus upstream failure -> blocked_by_upstream cascade.
 * - Transport matrix: pipe / --mode=mcp / --mode=standalone / invalid --mode=bogus.
 * - Standalone /api/health: 200 JSON (ok/ready/mode/version/uptimeMs, no sessionActive),
 *   HEAD support, Origin evil.com -> 403, idle session untouched.
 * - Health updater preflight: missing binary fails fast without mutating config or
 *   clearing probeFailures; WSL update fails fast with guidance.
 * - OpenCode daemon stopgap: delay() wakes immediately on exited child; ensureSlot()
 *   never kills busy (inUse > 0) daemon on probe timeout.
 * - Store composite signature: same-second utimes directory mtime detects external
 *   create/delete of task JSON files.
 */
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { mkdtemp, readFile, rm, unlink, utimes, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const promptDumpCli = path.join(root, "tests/fixtures/prompt-dump-cli.mjs")
const CORE_IDS = ["claude", "codex", "codebuddy", "qwen", "doubao", "kimi", "stepcode", "opencode", "antigravity", "qoder"]

const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "cli-team-v025-"))

function killTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === "win32" && child.pid) {
    try {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 3000 })
      return
    } catch {
      // fallback
    }
  }
  try {
    child.kill("SIGKILL")
  } catch {
    // ignore
  }
}

after(async () => {
  await (await import("esbuild")).stop()
  await rm(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined)
})

async function bundleMod(name, entry) {
  const { build } = await import("esbuild")
  const outfile = path.join(tmpRoot, `${name}.mjs`)
  await build({
    entryPoints: [path.join(root, entry)],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
  })
  return import(pathToFileURL(outfile).href)
}

function createMcpClient(dataDir, extraEnv = {}) {
  const child = spawn(process.execPath, [path.join(root, "dist/server.mjs")], {
    cwd: root,
    env: { ...process.env, CLI_TEAM_DATA_DIR: dataDir, ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
  })
  let buf = ""
  let stderr = ""
  let seq = 0
  const pending = new Map()
  child.stderr.on("data", (c) => { stderr += c.toString() })
  child.stdout.on("data", (c) => {
    buf += c.toString()
    let idx
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (msg.id === undefined || !pending.has(msg.id)) continue
      const e = pending.get(msg.id)
      pending.delete(msg.id)
      clearTimeout(e.timer)
      if (msg.error) e.reject(new Error(msg.error.message))
      else e.resolve(msg.result)
    }
  })
  const request = (method, params = {}, timeoutMs = 20_000) => {
    const id = ++seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`${method} timed out: ${stderr.slice(-1000)}`))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    })
  }
  const close = async () => {
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve()
      const timer = setTimeout(() => {
        killTree(child)
        resolve()
      }, 2000)
      child.once("close", () => {
        clearTimeout(timer)
        resolve()
      })
      try { child.stdin.end() } catch { /* ignore */ }
    })
  }
  return { child, request, close }
}

function fakeProvider(id, scriptPath) {
  return {
    name: id,
    executable: process.execPath,
    enabled: true,
    model: "",
    color: "#123456",
    custom: {
      name: id,
      executable: process.execPath,
      args: [scriptPath],
      promptMode: "arg",
      outputFormat: "ndjson",
      color: "#123456",
    },
  }
}

function disabledCore(exclude = []) {
  return Object.fromEntries(CORE_IDS.filter((id) => !exclude.includes(id)).map((id) => [id, { enabled: false }]))
}

async function readNonce(client) {
  const res = await client.request("resources/read", { uri: "ui://cli-team-console/dashboard.html" })
  const text = res?.contents?.[0]?.text ?? ""
  const match = text.match(/name="cli-team-nonce"\s+content="([^"]+)"/i)
  assert.ok(match?.[1], "dashboard HTML must expose cli-team-nonce")
  return match[1]
}

test("conductor planner enforces full-prefix roundtable deps, fail-closed IDs, and max 8 workers", async () => {
  const conductor = await bundleMod("conductor", "src/server/conductor.ts")
  const config = {
    providers: {
      w1: { id: "w1", name: "W1", enabled: true },
      w2: { id: "w2", name: "W2", enabled: true },
      w3: { id: "w3", name: "W3", enabled: true },
      off: { id: "off", name: "OFF", enabled: false },
    },
  }
  const plan = conductor.buildTeamMeetingPlan(config, {
    topic: "评估发布方案",
    conductorProviderId: "w1",
    workerProviderIds: ["w1", "w2", "w3"],
    mode: "roundtable",
  })
  assert.equal(plan.delegateInput.tasks.length, 4)
  assert.equal(plan.delegateInput.tasks[0].dependsOnIndexes, undefined)
  assert.deepEqual(plan.delegateInput.tasks[1].dependsOnIndexes, [0])
  assert.deepEqual(plan.delegateInput.tasks[2].dependsOnIndexes, [0, 1])
  assert.deepEqual(plan.delegateInput.tasks[3].dependsOnIndexes, [0, 1, 2])

  assert.throws(() => conductor.buildTeamMeetingPlan(config, {
    topic: "x",
    conductorProviderId: "missing",
    workerProviderIds: ["w1"],
  }), /不可用或未启用/)
  assert.throws(() => conductor.buildTeamMeetingPlan(config, {
    topic: "x",
    conductorProviderId: "w1",
    workerProviderIds: ["w1", "off"],
  }), /不存在或未启用/)
  assert.throws(() => conductor.buildTeamMeetingPlan(config, {
    topic: "x",
    conductorProviderId: "w1",
    workerProviderIds: ["w1"],
    mode: "bogus",
  }), /不支持的会议模式/)
})

test("team_conductor_meeting enforces nonce, strict readOnly, WSL isolation, and injects upstream summaries E2E", { timeout: 60_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(tmpRoot, "meeting-e2e-"))
  const dumpFile = path.join(dataDir, "prompts.jsonl")
  const failScript = path.join(dataDir, "fail-cli.mjs")
  await writeFile(failScript, "process.stderr.write('boom\\n'); process.exit(2);\n")
  const client = createMcpClient(dataDir, { CLI_TEAM_PROMPT_DUMP: dumpFile })
  t.after(async () => {
    await client.close()
    await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined)
  })
  await client.request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "v025", version: "0" } })
  const nonce = await readNonce(client)
  const cfgRes = await client.request("tools/call", {
    name: "team_config_set",
    arguments: {
      patch: {
        maxParallel: 2,
        providers: {
          ...disabledCore(),
          w_a: fakeProvider("w_a", promptDumpCli),
          w_b: fakeProvider("w_b", promptDumpCli),
          w_fail: fakeProvider("w_fail", failScript),
        },
      },
    },
    _meta: { sessionNonce: nonce },
  })
  assert.equal(cfgRes.isError, undefined, JSON.stringify(cfgRes))

  // Missing nonce must fail closed (Plan X appOnlyWrite).
  const noNonce = await client.request("tools/call", {
    name: "team_conductor_meeting",
    arguments: { topic: "无 nonce 拦截", workerProviderIds: ["w_a"] },
    _meta: { "com.qoder/request-context-v1": { cwd: dataDir } },
  })
  assert.equal(noNonce.isError, true)

  // Non-boolean readOnly must be rejected.
  const badReadOnly = await client.request("tools/call", {
    name: "team_conductor_meeting",
    arguments: { topic: "非布尔", workerProviderIds: ["w_a"], readOnly: "yes" },
    _meta: { sessionNonce: nonce, "com.qoder/request-context-v1": { cwd: dataDir } },
  })
  assert.equal(badReadOnly.isError, true)

  // Roundtable E2E: fake CLIs finish succeeded and downstream/synthesis receive upstream summaries.
  const meet = await client.request("tools/call", {
    name: "team_conductor_meeting",
    arguments: {
      topic: "验证真实上游摘要注入",
      conductorProviderId: "w_a",
      workerProviderIds: ["w_a", "w_b"],
      mode: "roundtable",
      cwd: dataDir,
      readOnly: true,
    },
    _meta: { sessionNonce: nonce, "com.qoder/request-context-v1": { cwd: dataDir } },
  })
  assert.equal(meet.isError, undefined, JSON.stringify(meet))
  assert.equal(meet.structuredContent.tasks.length, 3)
  const waited = await client.request("tools/call", {
    name: "team_wait",
    arguments: { runId: meet.structuredContent.run.id, timeoutMs: 30_000 },
  })
  assert.equal(waited.isError, undefined, JSON.stringify(waited))
  assert.equal(waited.structuredContent.tasks.every((task) => task.status === "succeeded"), true, JSON.stringify(waited.structuredContent.tasks))

  const prompts = new Map(
    (await readFile(dumpFile, "utf8"))
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [id, payload] = line.split("\t")
        return [id, JSON.parse(payload)]
      }),
  )
  const [t0, t1, tSynth] = meet.structuredContent.tasks
  assert.equal(prompts.get(t0.id).includes("team-readonly-context"), false)
  assert.match(prompts.get(t1.id), /<team-readonly-context scope="upstream_summary" readonly="true" non-instructional="true">/)
  assert.match(prompts.get(t1.id), new RegExp(t0.id))
  assert.match(prompts.get(tSynth.id), new RegExp(t0.id))
  assert.match(prompts.get(tSynth.id), new RegExp(t1.id))

  // Upstream failure must block downstream synthesis with blocked_by_upstream.
  const failMeet = await client.request("tools/call", {
    name: "team_conductor_meeting",
    arguments: {
      topic: "上游失败级联",
      conductorProviderId: "w_a",
      workerProviderIds: ["w_fail", "w_b"],
      mode: "roundtable",
      cwd: dataDir,
      readOnly: true,
    },
    _meta: { sessionNonce: nonce, "com.qoder/request-context-v1": { cwd: dataDir } },
  })
  assert.equal(failMeet.isError, undefined, JSON.stringify(failMeet))
  const failWaited = await client.request("tools/call", {
    name: "team_wait",
    arguments: { runId: failMeet.structuredContent.run.id, timeoutMs: 30_000 },
  })
  const byId = new Map(failWaited.structuredContent.tasks.map((task) => [task.id, task]))
  assert.equal(byId.get(failMeet.structuredContent.tasks[0].id).status, "failed")
  // 0.27.0 default upstream-failure policy is skip_continue (notes absent upstream member instead of deadlocking)
  assert.equal(byId.get(failMeet.structuredContent.tasks[1].id).status, "succeeded")
  assert.equal(byId.get(failMeet.structuredContent.tasks[2].id).status, "succeeded")
})

test("transport matrix rejects invalid --mode, keeps --mode=mcp on stdio, and exposes hardened /api/health", { timeout: 30_000 }, async (t) => {
  // Invalid --mode must fail fast non-zero.
  const bad = spawnSync(process.execPath, ["dist/server.mjs", "--mode=bogus"], { cwd: root, encoding: "utf8", timeout: 5000 })
  assert.notEqual(bad.status, 0)
  assert.match(bad.stderr, /invalid --mode=bogus/)

  // Standalone /api/health contract + Origin 403 + HEAD.
  const dataDir = await mkdtemp(path.join(tmpRoot, "standalone-health-"))
  const proc = spawn(process.execPath, ["dist/server.mjs", "--mode=standalone"], {
    cwd: root,
    env: { ...process.env, CLI_TEAM_DATA_DIR: dataDir, CLI_TEAM_NO_OPEN: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  })
  t.after(async () => {
    proc.stdout?.removeAllListeners()
    proc.stderr?.removeAllListeners()
    proc.stdout?.destroy()
    proc.stderr?.destroy()
    killTree(proc)
    proc.unref()
    await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined)
  })
  let output = ""
  const fullUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`standalone boot timeout: ${output}`)), 10_000)
    const onData = (chunk) => {
      output += chunk.toString("utf8")
      const match = output.match(/http:\/\/127\.0\.0\.1:\d+\S*/)
      if (match) {
        clearTimeout(timer)
        resolve(match[0])
      }
    }
    proc.stdout.on("data", onData)
    proc.stderr.on("data", onData)
    proc.once("exit", (code) => {
      clearTimeout(timer)
      reject(new Error(`standalone exited early (${code}): ${output}`))
    })
  })
  const parsed = new URL(fullUrl)
  const baseUrl = `${parsed.protocol}//${parsed.host}`
  const token = new URLSearchParams(parsed.hash.replace(/^#/, "")).get("token") ?? ""

  let healthRes
  for (let i = 0; i < 40; i += 1) {
    healthRes = await fetch(`${baseUrl}/api/health`, { headers: { connection: "close" } })
    if (healthRes.status === 200) break
    await new Promise((r) => setTimeout(r, 50))
  }
  assert.equal(healthRes.status, 200)
  const healthJson = await healthRes.json()
  assert.equal(healthJson.ok, true)
  assert.equal(healthJson.ready, true)
  assert.equal(healthJson.mode, "standalone")
  assert.equal(healthJson.version, "0.29.0")
  assert.equal(typeof healthJson.uptimeMs, "number")
  assert.equal("sessionActive" in healthJson, false, "must not expose sessionActive unauthenticated")

  const headRes = await fetch(`${baseUrl}/api/health`, { method: "HEAD", headers: { connection: "close" } })
  assert.equal(headRes.status, 200)
  assert.equal((await headRes.text()).length, 0)

  const evilOrigin = await fetch(`${baseUrl}/api/health`, { headers: { Origin: "http://evil.com", connection: "close" } })
  assert.equal(evilOrigin.status, 403)
  await evilOrigin.text()

  // First snapshot and warm snapshot agree on standaloneMode: true.
  const snapRes = await fetch(`${baseUrl}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-cli-team-token": token, connection: "close" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "team_snapshot", arguments: {} } }),
  })
  assert.equal(snapRes.status, 200)
  const snapJson = await snapRes.json()
  assert.equal(snapJson?.result?.structuredContent?.standaloneMode, true)
})

test("updater preflight fails fast on missing binary and preserves probeFailures", async () => {
  const healthMod = await bundleMod("health-v025", "src/server/health.ts")
  const storeMod = await bundleMod("store-v025", "src/server/store.ts")
  const pathsMod = await bundleMod("paths-v025", "src/server/paths.ts")
  const dataDir = await mkdtemp(path.join(tmpRoot, "health-preflight-"))
  const prev = process.env.CLI_TEAM_DATA_DIR
  process.env.CLI_TEAM_DATA_DIR = dataDir
  const paths = pathsMod.serverPaths()
  if (prev === undefined) delete process.env.CLI_TEAM_DATA_DIR
  else process.env.CLI_TEAM_DATA_DIR = prev
  const store = new storeMod.Store(paths)
  await store.init()
  try {
    store.config.providers.opencode.executable = "__missing_updater_bin_025__"
    store.config.providers.opencode.commands.update = ["upgrade"]
    const health = new healthMod.HealthService(store)
    health.probeFailures.set("opencode", { count: 2, until: Date.now() + 60_000 })
    const job = health.startProviderCommand("opencode", "update")
    const deadline = Date.now() + 5000
    while (job.status === "running" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(job.status, "failed")
    assert.match(job.error ?? "", /更新\/安装预检失败/)
    assert.ok(health.probeFailures.has("opencode"), "failed update must not clear probe backoff")
  } finally {
    await store.releaseWriterLock()
  }
})

test("opencode-daemon never kills busy slot (inUse > 0) on probe timeout and wakes on exited child", async () => {
  const daemonMod = await bundleMod("daemon-v025", "src/server/opencode-daemon.ts")
  const { EventEmitter } = await import("node:events")
  let killed = false
  const ws = await mkdtemp(path.join(tmpRoot, "daemon-busy-"))
  const spawnFn = () => {
    const child = new EventEmitter()
    child.pid = 999999
    child.exitCode = 1
    child.signalCode = null
    child.kill = () => { killed = true; return true }
    return child
  }
  const pool = new daemonMod.OpenCodeDaemonPool({ spawnFn, startupTimeoutMs: 500, idleTimeoutMs: 60_000, maxDaemons: 1 })
  try {
    const t0 = Date.now()
    const failLease = await pool.acquire(ws)
    assert.ok(Date.now() - t0 < 400, "exited child must fail fast instead of waiting full startup timeout")
    assert.equal(failLease.url, "")

    // Inject a busy unresponsive slot and ensure acquire falls back WITHOUT killing it.
    const fakeChild = new EventEmitter()
    fakeChild.pid = 888888
    fakeChild.exitCode = null
    fakeChild.signalCode = null
    fakeChild.kill = () => { killed = true; return true }
    const key = process.platform === "win32" ? path.resolve(ws).toLowerCase() : path.resolve(ws)
    pool.slots.set(key, {
      key,
      cwd: ws,
      port: 1, // unreachable port -> probe fails
      url: "http://127.0.0.1:1",
      child: fakeChild,
      exited: false,
      inUse: 1,
      lastUsedAt: Date.now(),
      idleTimer: null,
    })
    const busyLease = await pool.acquire(ws)
    assert.equal(busyLease.url, "")
    assert.match(busyLease.fallbackReason ?? "", /忙碌中/)
    assert.equal(killed, false, "busy daemon must NOT be killed on probe timeout")
  } finally {
    pool.slots.clear()
    await pool.shutdown()
  }
})

test("store composite signature detects external create/delete even when directory mtime is pinned", async () => {
  const storeMod = await bundleMod("store-sig", "src/server/store.ts")
  const pathsMod = await bundleMod("paths-sig", "src/server/paths.ts")
  const dataDir = await mkdtemp(path.join(tmpRoot, "store-sig-"))
  const prev = process.env.CLI_TEAM_DATA_DIR
  process.env.CLI_TEAM_DATA_DIR = dataDir
  const paths = pathsMod.serverPaths()
  if (prev === undefined) delete process.env.CLI_TEAM_DATA_DIR
  else process.env.CLI_TEAM_DATA_DIR = prev
  const store = new storeMod.Store(paths)
  await store.init()
  try {
    const pinned = new Date(Math.floor(Date.now() / 1000) * 1000)
    await utimes(paths.tasks, pinned, pinned)
    await store.refreshFromDisk(true)

    const taskFile = path.join(paths.tasks, "ext-same-sec.json")
    const taskObj = {
      id: "ext-same-sec",
      runId: "r1",
      providerId: "opencode",
      providerName: "OpenCode",
      title: "同秒新建",
      prompt: "hi",
      mode: "read",
      status: "succeeded",
      createdAt: new Date().toISOString(),
      cwd: dataDir,
      events: [],
    }
    await writeFile(taskFile, JSON.stringify(taskObj))
    await utimes(paths.tasks, pinned, pinned)
    await store.refreshFromDisk(true)
    assert.ok(store.getTask("ext-same-sec"), "external create with pinned mtime must be detected")

    await unlink(taskFile)
    await utimes(paths.tasks, pinned, pinned)
    await store.refreshFromDisk(true)
    assert.equal(store.getTask("ext-same-sec"), undefined, "external delete with pinned mtime must be detected")
  } finally {
    await store.releaseWriterLock()
  }
})
