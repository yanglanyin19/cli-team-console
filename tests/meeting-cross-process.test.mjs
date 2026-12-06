// P0-A Wave 2 — cross-process meeting consistency (server core) reproduction tests.
//
// Every case runs real `dist/server.mjs` processes against a mkdtemp data dir
// passed through CLI_TEAM_DATA_DIR. The real plugin data directory is never
// touched.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const meetingCli = path.join(root, "tests/fixtures/meeting-cli.mjs")
const SERVER = path.join(root, "dist/server.mjs")

/** Must match src/server/meeting-lease.ts. */
const LEASE_TTL_MS = 15_000
const DATA_DIR_SOURCES = ["env_cli_team", "env_qoder", "qoder_home", "xdg"]

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function cleanup(dir) {
  return rm(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
}

/** Full child env: a fresh data dir plus the current environment. */
function baseEnv(dataDir, extra = {}) {
  return { ...process.env, CLI_TEAM_DATA_DIR: dataDir, ...extra }
}

function createClient(env) {
  const child = spawn(process.execPath, [SERVER], { env, stdio: ["pipe", "pipe", "pipe"] })
  let buffer = ""
  let stderr = ""
  let sequence = 0
  const pending = new Map()
  child.stderr.on("data", (chunk) => { stderr += chunk.toString() })
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString()
    let index
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      let message
      try { message = JSON.parse(line) } catch { continue }
      if (message.id === undefined || !pending.has(message.id)) continue
      const entry = pending.get(message.id)
      pending.delete(message.id)
      clearTimeout(entry.timer)
      if (message.error) entry.reject(new Error(message.error.message))
      else entry.resolve(message.result)
    }
  })
  function request(method, params = {}, timeout = 30000) {
    const id = ++sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`${method} timed out: ${stderr.slice(-1500)}`))
      }, timeout)
      pending.set(id, { resolve, reject, timer })
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    })
  }
  return { child, request, getStderr: () => stderr }
}

async function initClient(client) {
  await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "meeting-cross-process", version: "1.0.0" },
  })
  client.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)
}

async function closeClient(client) {
  await new Promise((resolve) => {
    if (client.child.exitCode !== null || client.child.signalCode !== null) return resolve()
    client.child.once("close", resolve)
    client.child.stdin.end()
    client.child.kill()
  })
}

/** Hard kill: no graceful shutdown, so nothing gets a chance to release state. */
async function killHard(client) {
  if (client.child.exitCode !== null || client.child.signalCode !== null) return
  const closed = new Promise((resolve) => client.child.once("close", resolve))
  client.child.kill()
  const timer = setTimeout(() => {
    try { client.child.kill("SIGKILL") } catch { /* already gone */ }
  }, 2000)
  await closed
  clearTimeout(timer)
}

async function call(client, name, args = {}) {
  return client.request("tools/call", { name, arguments: args })
}

/** Raw error text of a tool result (JSON.stringify would escape the paths). */
function errorText(result) {
  return (result?.content ?? []).map((item) => item?.text ?? "").join("\n")
}

async function identity(client) {
  const snapshot = await call(client, "team_snapshot")
  assert.equal(snapshot.isError, undefined, `team_snapshot failed: ${JSON.stringify(snapshot)}`)
  return snapshot.structuredContent.serverIdentity
}

const CORE_PROVIDER_IDS = [
  "claude", "codex", "codebuddy", "qwen", "doubao", "kimi", "stepcode", "opencode", "antigravity", "qoder",
]

function disabledCore() {
  return Object.fromEntries(CORE_PROVIDER_IDS.map((id) => [id, { enabled: false }]))
}

function meetingProvider(id, slow = false) {
  return {
    name: id,
    executable: process.execPath,
    enabled: true,
    model: "",
    color: "#123456",
    custom: {
      name: id,
      executable: process.execPath,
      args: slow ? [meetingCli, "--slow"] : [meetingCli],
      promptMode: "arg",
      outputFormat: "ndjson",
      color: "#123456",
    },
  }
}

/** Two enabled, probed, headless-capable providers backed by the fixture CLI. */
async function configureMeetingProviders(client, ids = ["m_alpha", "m_beta"], slow = false) {
  const providers = { ...disabledCore() }
  for (const id of ids) providers[id] = meetingProvider(id, slow)
  const configured = await call(client, "team_config_set", { patch: { providers } })
  assert.equal(configured.isError, undefined, `team_config_set failed: ${JSON.stringify(configured)}`)
  for (const id of ids) {
    const probed = await call(client, "team_provider_probe", { providerId: id, checkUpdate: false })
    assert.equal(probed.isError, undefined, `team_provider_probe(${id}) failed: ${JSON.stringify(probed)}`)
  }
}

function meetingRecord(overrides = {}) {
  return {
    id: "meeting_fixture_0001",
    topic: "fixture 议题",
    participants: [{ providerId: "m_alpha", providerName: "m_alpha" }],
    summarizerProviderId: "m_alpha",
    rounds: 1,
    status: "finished",
    createdAt: new Date().toISOString(),
    utterances: [],
    revision: 1,
    ...overrides,
  }
}

/** *.json files in the meetings dir that are real meeting records (not the lock file). */
async function meetingFilesOnDisk(dataDir) {
  const dir = path.join(dataDir, "meetings")
  let entries = []
  try {
    entries = await readdir(dir)
  } catch {
    return []
  }
  return entries.filter((entry) => entry.endsWith(".json") && !entry.startsWith(".")).sort()
}

async function listedMeetingIds(client) {
  const listed = await call(client, "team_meeting_list")
  assert.equal(listed.isError, undefined, `team_meeting_list failed: ${JSON.stringify(listed)}`)
  return (listed.structuredContent.meetings ?? []).map((entry) => entry.id).sort()
}

/** Atomic-write scratch files (`<name>.<pid>.<uuid8>.tmp`) are transient, not data. */
const ATOMIC_TMP = /\.\d+\.[0-9a-f]{8}\.tmp$/

/** Recursive { relativePath: sha256 } map of every file below dir. */
async function snapshotTree(dir) {
  const out = {}
  async function walk(current, prefix) {
    let entries = []
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name)
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        await walk(full, rel)
        continue
      }
      if (ATOMIC_TMP.test(entry.name)) continue
      let bytes
      try {
        bytes = await readFile(full)
      } catch {
        // The file vanished between readdir and readFile.
        continue
      }
      out[rel] = createHash("sha256").update(bytes).digest("hex")
    }
  }
  await walk(dir, "")
  return out
}

/** Wait until the data dir stops changing (background probes settling). */
async function waitForStableTree(dir, attempts = 25, gap = 400) {
  let previous = await snapshotTree(dir)
  for (let index = 0; index < attempts; index += 1) {
    await sleep(gap)
    const current = await snapshotTree(dir)
    if (JSON.stringify(current) === JSON.stringify(previous)) return current
    previous = current
  }
  return previous
}

// ---------------------------------------------------------------------------
// A-T1a — process identity is observable
// ---------------------------------------------------------------------------

test("A-T1a: team_snapshot exposes a complete serverIdentity and two processes differ only by pid", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-xproc-t1a-"))
  const a = createClient(baseEnv(temp))
  const b = createClient(baseEnv(temp))
  t.after(async () => {
    await closeClient(a)
    await closeClient(b)
    await cleanup(temp)
  })
  await initClient(a)
  await initClient(b)

  const idA = await identity(a)
  const idB = await identity(b)

  assert.ok(idA, `A-T1a: structuredContent.serverIdentity 缺失（进程 A），实际 snapshot 键=${JSON.stringify(Object.keys(idA ?? {}))}`)
  assert.ok(idB, "A-T1a: structuredContent.serverIdentity 缺失（进程 B）")
  for (const key of ["pid", "pidStartTime", "dataDir", "dataDirSource", "meetingsDir", "pluginRoot"]) {
    assert.notEqual(idA[key], undefined, `A-T1a: serverIdentity.${key} 缺失，期望非 undefined，实际 ${JSON.stringify(idA)}`)
    assert.notEqual(idA[key], null, `A-T1a: serverIdentity.${key} 为 null，期望有值`)
  }
  assert.equal(typeof idA.pid, "number", `A-T1a: serverIdentity.pid 类型错误，期望 number，实际 ${typeof idA.pid}`)
  assert.equal(typeof idA.pidStartTime, "string", `A-T1a: serverIdentity.pidStartTime 类型错误，期望 string，实际 ${typeof idA.pidStartTime}`)
  assert.ok(DATA_DIR_SOURCES.includes(idA.dataDirSource), `A-T1a: dataDirSource 不可枚举，期望 ${DATA_DIR_SOURCES.join("|")} 之一，实际 ${idA.dataDirSource}`)
  assert.equal(idA.dataDirSource, "env_cli_team", `A-T1a: 显式 CLI_TEAM_DATA_DIR 应解析为 env_cli_team，实际 ${idA.dataDirSource}`)
  assert.equal(idA.meetingsDir, path.join(idA.dataDir, "meetings"), `A-T1a: meetingsDir 应为 dataDir/meetings，期望 ${path.join(idA.dataDir, "meetings")}，实际 ${idA.meetingsDir}`)

  assert.notEqual(idA.pid, idB.pid, `A-T1a: 两个进程实例 pid 应不同，实际都是 ${idA.pid}`)
  assert.equal(idA.dataDir, idB.dataDir, `A-T1a: 两个进程 dataDir 应相同，期望 ${idA.dataDir}，实际 A=${idA.dataDir} B=${idB.dataDir}`)
  assert.notEqual(idA.pidStartTime, undefined, "A-T1a: pidStartTime 必须存在（不能只存 PID）")
})

// ---------------------------------------------------------------------------
// A-T1b — data dir resolution is stable and its source is explainable
// ---------------------------------------------------------------------------

test("A-T1b: dataDirSource is enumerable and a resolution change is self-reported by serverIdentity", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "cli-team-xproc-t1b-home-"))
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  // Force the resolution to fall through the env layers so the home layers decide.
  delete env.CLI_TEAM_DATA_DIR
  delete env.QODER_PLUGIN_DATA
  delete env.XDG_DATA_HOME

  const a = createClient(env)
  t.after(async () => {
    await closeClient(a)
    await cleanup(home)
  })
  await initClient(a)
  const idA = await identity(a)

  assert.ok(idA, "A-T1b: 进程 A 的 serverIdentity 缺失")
  assert.ok(DATA_DIR_SOURCES.includes(idA.dataDirSource), `A-T1b: dataDirSource 不可枚举，期望 ${DATA_DIR_SOURCES.join("|")} 之一，实际 ${idA.dataDirSource}`)
  assert.equal(idA.dataDirSource, "xdg", `A-T1b: 不存在 ~/.qoder-cn 时应解析为 xdg，实际 ${idA.dataDirSource}`)
  assert.ok(
    idA.dataDir.startsWith(home),
    `A-T1b: 临时 HOME 下进程 A 的 dataDir 必须落在临时目录内，期望以 ${home} 开头，实际 ${idA.dataDir}`,
  )

  // Now the qoder home appears; a second process must resolve differently and
  // say so through its own serverIdentity (never silently).
  await mkdir(path.join(home, ".qoder-cn"), { recursive: true })
  const b = createClient(env)
  t.after(async () => { await closeClient(b) })
  await initClient(b)
  const idB = await identity(b)

  assert.ok(idB, "A-T1b: 进程 B 的 serverIdentity 缺失")
  assert.ok(DATA_DIR_SOURCES.includes(idB.dataDirSource), `A-T1b: 进程 B dataDirSource 不可枚举，实际 ${idB.dataDirSource}`)
  assert.equal(idB.dataDirSource, "qoder_home", `A-T1b: 存在 ~/.qoder-cn 时应解析为 qoder_home，实际 ${idB.dataDirSource}`)
  assert.notEqual(idA.dataDir, idB.dataDir, `A-T1b: 两种解析应不同，期望 A≠B，实际都是 ${idA.dataDir}`)
  // The difference must be fully self-reported: both identities carry the
  // directory and the source, so a caller can compare them without guessing.
  for (const id of [idA, idB]) {
    assert.equal(typeof id.dataDir, "string", `A-T1b: serverIdentity.dataDir 必须可比较，实际 ${JSON.stringify(id.dataDir)}`)
    assert.equal(typeof id.dataDirSource, "string", `A-T1b: serverIdentity.dataDirSource 必须可比较，实际 ${JSON.stringify(id.dataDirSource)}`)
  }
  assert.ok(idB.dataDir.startsWith(home), `A-T1b: 临时 HOME 下进程 B 的 dataDir 必须落在临时目录内，实际 ${idB.dataDir}`)
})

// ---------------------------------------------------------------------------
// A-T1c — visibility and deletion
// ---------------------------------------------------------------------------

test("A-T1c: a foreign meeting file is visible, and deleting it removes it from team_meeting_list", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-xproc-t1c-"))
  const b = createClient(baseEnv(temp))
  t.after(async () => {
    await closeClient(b)
    await cleanup(temp)
  })
  await initClient(b)
  const meetingsDir = path.join(temp, "meetings")
  await mkdir(meetingsDir, { recursive: true })

  // ① A meeting JSON written by another process while B is running is visible.
  const file = path.join(meetingsDir, "meeting_fixture_0001.json")
  await writeFile(file, `${JSON.stringify(meetingRecord({ id: "meeting_fixture_0001" }), null, 2)}\n`, "utf8")
  const visible = await listedMeetingIds(b)
  assert.ok(
    visible.includes("meeting_fixture_0001"),
    `A-T1c①: 其它进程写入的会议应可见，期望包含 meeting_fixture_0001，实际 ${JSON.stringify(visible)}`,
  )

  // ② Deleting the file must remove it from the list.
  await rm(file, { force: true })
  const afterDelete = await listedMeetingIds(b)
  assert.equal(
    afterDelete.includes("meeting_fixture_0001"),
    false,
    `A-T1c②: 文件删除后 team_meeting_list 不应再包含它，期望不含 meeting_fixture_0001，实际 ${JSON.stringify(afterDelete)}`,
  )

  // ③ The list is exactly the set of meeting JSON files on disk.
  const disk = (await meetingFilesOnDisk(temp)).map((entry) => entry.replace(/\.json$/, "")).sort()
  assert.deepEqual(
    afterDelete,
    disk,
    `A-T1c③: team_meeting_list 结果集合应等于磁盘 *.json 集合，期望 ${JSON.stringify(disk)}，实际 ${JSON.stringify(afterDelete)}`,
  )
})

// ---------------------------------------------------------------------------
// A-T1c2 — a same-revision terminal change from another process is adopted
// ---------------------------------------------------------------------------

test("A-T1c2: a same-revision terminal change from another process is adopted", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-xproc-t1c2-"))
  const meetingsDir = path.join(temp, "meetings")
  await mkdir(meetingsDir, { recursive: true })
  const meetingId = "meeting_fixture_t1c2"
  const file = path.join(meetingsDir, `${meetingId}.json`)

  const b = createClient(baseEnv(temp))
  t.after(async () => {
    await closeClient(b)
    await cleanup(temp)
  })
  await initClient(b)

  // ① Baseline: the external process wrote `stopped` at revision 5.
  await writeFile(
    file,
    `${JSON.stringify(meetingRecord({ id: meetingId, status: "stopped", revision: 5, finishedAt: new Date().toISOString() }), null, 2)}\n`,
    "utf8",
  )
  const before = await call(b, "team_snapshot")
  assert.equal(before.isError, undefined, `A-T1c2: 基线 team_snapshot 失败：${JSON.stringify(before).slice(0, 600)}`)
  const baseline = before.structuredContent.meetings.find((entry) => entry.id === meetingId)
  assert.ok(baseline, `A-T1c2: 基线快照应看到外部写入的会议，实际 ${JSON.stringify(before.structuredContent.meetings)}`)
  assert.equal(baseline.status, "stopped", `A-T1c2: 基线状态应为 stopped，实际 ${baseline.status}`)
  const baselineStoreRevision = before.structuredContent.revision

  // ② The other process changes the terminal state without bumping revision.
  await writeFile(
    file,
    `${JSON.stringify(meetingRecord({ id: meetingId, status: "failed", revision: 5, finishedAt: new Date().toISOString() }), null, 2)}\n`,
    "utf8",
  )

  // ③ A refresh adopts the new terminal state even though revision is unchanged.
  const detail = await call(b, "team_meeting_detail", { meetingId })
  assert.equal(detail.isError, undefined, `A-T1c2: team_meeting_detail 失败：${JSON.stringify(detail).slice(0, 600)}`)
  const meeting = detail.structuredContent.meeting
  assert.equal(meeting.status, "failed", `A-T1c2: 同 revision 的终态变化应被采纳，期望 failed，实际 ${meeting.status}`)
  assert.equal(meeting.revision, 5, `A-T1c2: 同 revision 变化不得改写内存 revision，期望 5，实际 ${meeting.revision}`)

  // ④ The store revision counter must have observed the change.
  const after = await call(b, "team_snapshot")
  assert.equal(after.isError, undefined, `A-T1c2: 结束 team_snapshot 失败：${JSON.stringify(after).slice(0, 600)}`)
  assert.ok(
    after.structuredContent.revision > baselineStoreRevision,
    `A-T1c2: store.revision 应因采纳终态变化而增加，期望 > ${baselineStoreRevision}，实际 ${after.structuredContent.revision}`,
  )
})

// ---------------------------------------------------------------------------
// A-T2 — two processes creating the same meeting: exactly one wins
// ---------------------------------------------------------------------------

test("A-T2: concurrent team_meeting_create from two processes yields exactly one success", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-xproc-t2-"))
  const workspace = path.join(temp, "workspace")
  await mkdir(workspace, { recursive: true })

  const a = createClient(baseEnv(temp))
  let b
  t.after(async () => {
    await closeClient(a)
    if (b) await closeClient(b)
    await cleanup(temp)
  })
  await initClient(a)
  await configureMeetingProviders(a, ["m_alpha", "m_beta"], true)
  b = createClient(baseEnv(temp))
  await initClient(b)
  await configureMeetingProviders(b, ["m_alpha", "m_beta"], true)

  // The PIDs come from the spawned child handles, so this case exercises the
  // race itself instead of depending on the identity projection.
  const pidA = a.child.pid
  const pidB = b.child.pid
  assert.ok(pidA && pidB && pidA !== pidB, `A-T2: 两个进程 pid 应不同，实际 A=${pidA} B=${pidB}`)

  const args = {
    topic: "[[SLOW]] 并发创建",
    participantIds: ["m_alpha", "m_beta"],
    rounds: 3,
    summarizerProviderId: "m_alpha",
    cwd: workspace,
  }
  const [ra, rb] = await Promise.all([
    call(a, "team_meeting_create", args),
    call(b, "team_meeting_create", args),
  ])

  const results = [ra, rb]
  const successes = results.filter((result) => result.isError !== true)
  const failures = results.filter((result) => result.isError === true)
  assert.equal(
    successes.length,
    1,
    `A-T2: 应恰好一个进程创建成功，期望 1，实际 ${successes.length}；A=${JSON.stringify(ra).slice(0, 400)} B=${JSON.stringify(rb).slice(0, 400)}`,
  )
  assert.equal(failures.length, 1, `A-T2: 应恰好一个进程被拒绝，期望 1，实际 ${failures.length}`)

  const winnerPid = ra.isError !== true ? pidA : pidB
  const loserText = errorText(failures[0])
  assert.ok(
    loserText.includes(String(winnerPid)),
    `A-T2: 失败方错误文本应包含对方 PID ${winnerPid}，实际 ${loserText.slice(0, 600)}`,
  )
  assert.ok(
    loserText.includes(path.resolve(temp)),
    `A-T2: 失败方错误文本应包含对方数据目录 ${path.resolve(temp)}，实际 ${loserText.slice(0, 600)}`,
  )

  const onDisk = await meetingFilesOnDisk(temp)
  assert.equal(
    onDisk.length,
    1,
    `A-T2: 磁盘上应只有一个会议文件，期望 1，实际 ${onDisk.length}：${JSON.stringify(onDisk)}`,
  )
})

// ---------------------------------------------------------------------------
// A-T3 — a hard-killed lease holder recovers after the TTL expires
// ---------------------------------------------------------------------------

test("A-T3: after a hard kill, create is refused inside the TTL and succeeds once the TTL expires", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-xproc-t3-"))
  const workspace = path.join(temp, "workspace")
  await mkdir(workspace, { recursive: true })

  const a = createClient(baseEnv(temp))
  let b
  t.after(async () => {
    await closeClient(a)
    if (b) await closeClient(b)
    await cleanup(temp)
  })
  await initClient(a)
  await configureMeetingProviders(a, ["m_alpha", "m_beta"], true)
  b = createClient(baseEnv(temp))
  await initClient(b)
  await configureMeetingProviders(b, ["m_alpha", "m_beta"], true)

  const idAPid = a.child.pid
  const args = {
    topic: "[[SLOW]] 租约回收",
    participantIds: ["m_alpha", "m_beta"],
    rounds: 6,
    summarizerProviderId: "m_alpha",
    cwd: workspace,
  }
  const created = await call(a, "team_meeting_create", args)
  assert.equal(created.isError, undefined, `A-T3: 进程 A 创建会议失败：${JSON.stringify(created).slice(0, 600)}`)
  const aMeetingId = created.structuredContent.meeting.id
  const aMeetingFile = path.join(temp, "meetings", `${aMeetingId}.json`)

  // Wait until A really is running and holding the lease.
  const leaseFile = path.join(temp, "meetings", ".lease.json")
  const startedAt = Date.now()
  let beforeKill
  while (Date.now() - startedAt < 20000) {
    if (existsSync(leaseFile)) {
      try {
        beforeKill = JSON.parse(await readFile(aMeetingFile, "utf8"))
        if (beforeKill.status === "running") break
      } catch { /* not written yet */ }
    }
    await sleep(100)
  }
  assert.ok(existsSync(leaseFile), `A-T3: 进程 A 创建会议后应持有租约文件 ${leaseFile}，实际不存在`)
  assert.ok(beforeKill, `A-T3: 无法读取 A 的会议文件 ${aMeetingFile}`)
  assert.equal(beforeKill.status, "running", `A-T3: 强杀前 A 的会议应为 running，实际 ${beforeKill.status}`)

  await killHard(a)
  assert.ok(existsSync(leaseFile), "A-T3: 强杀后租约文件应仍然存在（没有优雅释放）")

  // ① Inside the TTL another process must be refused.
  const early = await call(b, "team_meeting_create", args)
  assert.equal(early.isError, true, `A-T3①: TTL 内应拒绝创建，期望 isError=true，实际 ${JSON.stringify(early).slice(0, 600)}`)
  const earlyText = errorText(early)
  assert.ok(earlyText.includes("租约"), `A-T3①: 拒绝原因应说明他进程租约存活，实际 ${earlyText.slice(0, 600)}`)
  assert.ok(earlyText.includes(String(idAPid)), `A-T3①: 拒绝原因应包含持锁进程 PID ${idAPid}，实际 ${earlyText.slice(0, 600)}`)
  assert.ok(earlyText.includes(path.resolve(temp)), `A-T3①: 拒绝原因应包含持锁进程数据目录 ${path.resolve(temp)}，实际 ${earlyText.slice(0, 600)}`)

  // ② After the TTL expires the create must succeed.
  await sleep(LEASE_TTL_MS + 2500)
  const late = await call(b, "team_meeting_create", args)
  assert.equal(late.isError, undefined, `A-T3②: TTL 到期后应创建成功，期望无错误，实际 ${JSON.stringify(late).slice(0, 600)}`)

  // ③ A's leftover meeting must end in an explainable terminal state and must
  // not have been silently rewritten by B's init().
  const afterTakeover = JSON.parse(await readFile(aMeetingFile, "utf8"))
  assert.equal(
    afterTakeover.status,
    "stopped",
    `A-T3③: A 遗留会议最终状态应为 stopped，实际 ${afterTakeover.status}`,
  )
  assert.ok(
    typeof afterTakeover.error === "string" && afterTakeover.error.includes("租约过期"),
    `A-T3③: A 遗留会议 error 应明确说明「持有进程已退出（租约过期）」，实际 ${JSON.stringify(afterTakeover.error)}`,
  )
  assert.notEqual(
    afterTakeover.error,
    "MCP Server 重启，会议中断（不会自动恢复）",
    "A-T3③: 不得被 B 的 init() 静默改写为「MCP Server 重启，会议中断」",
  )
  assert.ok(afterTakeover.finishedAt, `A-T3③: finishedAt 应补齐，实际 ${JSON.stringify(afterTakeover.finishedAt)}`)
  assert.ok(
    afterTakeover.revision >= beforeKill.revision + 1,
    `A-T3③: revision 应 +1，期望 >= ${beforeKill.revision + 1}，实际 ${afterTakeover.revision}`,
  )
})

// ---------------------------------------------------------------------------
// A-T4 — another process's meeting is never rewritten by init()
// ---------------------------------------------------------------------------

test("A-T4: init() does not rewrite a meeting it holds no lease for", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-xproc-t4-"))
  const meetingsDir = path.join(temp, "meetings")
  await mkdir(meetingsDir, { recursive: true })
  const file = path.join(meetingsDir, "meeting_foreign_0001.json")
  const preset = meetingRecord({
    id: "meeting_foreign_0001",
    topic: "他进程会议",
    status: "running",
    revision: 5,
    startedAt: new Date().toISOString(),
  })
  await writeFile(file, `${JSON.stringify(preset, null, 2)}\n`, "utf8")

  const b = createClient(baseEnv(temp))
  t.after(async () => {
    await closeClient(b)
    await cleanup(temp)
  })
  await initClient(b)
  // A snapshot forces init() + refreshFromDisk() to have run.
  const snapshot = await call(b, "team_snapshot")
  assert.equal(snapshot.isError, undefined, `A-T4: team_snapshot 失败：${JSON.stringify(snapshot).slice(0, 400)}`)
  await sleep(500)

  const onDisk = JSON.parse(await readFile(file, "utf8"))
  assert.equal(
    onDisk.status,
    "running",
    `A-T4: 本进程未持有租约的会议不得被 init() 改写，期望 status 仍为 running，实际 ${onDisk.status}`,
  )
  assert.equal(
    onDisk.revision,
    5,
    `A-T4: 本进程未持有租约的会议不得被 init() 改写，期望 revision 仍为 5，实际 ${onDisk.revision}`,
  )
})

// ---------------------------------------------------------------------------
// A-T6 — team_meeting_diagnostics is read-only
// ---------------------------------------------------------------------------

test("A-T6: team_meeting_diagnostics returns identity/lease/meetings and writes nothing", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-xproc-t6-"))
  let client
  t.after(async () => {
    if (client) await closeClient(client)
    await cleanup(temp)
  })

  // First process: disable every provider so the startup background health
  // probe has nothing to probe (and therefore nothing to write).
  const primer = createClient(baseEnv(temp))
  await initClient(primer)
  const initial = await call(primer, "team_snapshot")
  assert.equal(initial.isError, undefined, `A-T6: team_snapshot 失败：${JSON.stringify(initial).slice(0, 400)}`)
  const providerIds = Object.keys(initial.structuredContent.config.providers ?? {})
  const disabled = await call(primer, "team_config_set", {
    patch: { providers: Object.fromEntries(providerIds.map((id) => [id, { enabled: false }])) },
  })
  assert.equal(disabled.isError, undefined, `A-T6: team_config_set 失败：${JSON.stringify(disabled).slice(0, 400)}`)
  await closeClient(primer)

  // Second process on the same data dir: nothing is enabled, so it is quiet.
  client = createClient(baseEnv(temp))
  await initClient(client)
  await sleep(1200)

  const meetingsDir = path.join(temp, "meetings")
  await mkdir(meetingsDir, { recursive: true })
  await writeFile(
    path.join(meetingsDir, "meeting_diag_0001.json"),
    `${JSON.stringify(meetingRecord({ id: "meeting_diag_0001", status: "running", revision: 3 }), null, 2)}\n`,
    "utf8",
  )

  // Let any background write settle before the baseline.
  const before = await waitForStableTree(temp)
  const diagnostics = await call(client, "team_meeting_diagnostics")
  assert.equal(diagnostics.isError, undefined, `A-T6: team_meeting_diagnostics 失败：${JSON.stringify(diagnostics).slice(0, 600)}`)

  const payload = diagnostics.structuredContent
  assert.ok(payload, `A-T6: structuredContent 缺失，实际 ${JSON.stringify(diagnostics).slice(0, 600)}`)
  assert.ok(payload.serverIdentity, `A-T6: 返回值缺少 serverIdentity，实际键=${JSON.stringify(Object.keys(payload))}`)
  assert.ok("lease" in payload, `A-T6: 返回值缺少 lease 字段，实际键=${JSON.stringify(Object.keys(payload))}`)
  assert.ok(Array.isArray(payload.meetings), `A-T6: meetings 应为数组，实际 ${JSON.stringify(payload.meetings)}`)
  const diagMeeting = payload.meetings.find((entry) => entry.id === "meeting_diag_0001")
  assert.ok(diagMeeting, `A-T6: meetings 应包含磁盘上的会议，实际 ${JSON.stringify(payload.meetings)}`)
  for (const key of ["id", "origin", "onDisk", "revision", "status"]) {
    assert.ok(key in diagMeeting, `A-T6: meetings[] 条目缺少 ${key}，实际 ${JSON.stringify(diagMeeting)}`)
  }

  const after = await snapshotTree(temp)
  assert.deepEqual(
    after,
    before,
    `A-T6: team_meeting_diagnostics 必须是只读的，调用前后 dataDir 文件集合或内容发生变化；before=${JSON.stringify(before)} after=${JSON.stringify(after)}`,
  )
})

// ---------------------------------------------------------------------------
// B-3 — the data dir must not drift inside a running process
//
// The other cases in this file compare two processes. This one stays inside a
// single process: the first snapshot freezes whatever the process resolved at
// start, then `~/.qoder-cn` appears and a second snapshot is taken. Nothing may
// move — not the reported data dir, not its source, not the meetings dir and
// not the lease file the Manager actually protects.
//
// The three server modules are bundled together on purpose: a single bundle
// keeps ONE `paths.ts` instance for all three, exactly like `dist/server.mjs`.
// Bundling them separately would give each its own module state and would not
// exercise the shared, process-wide freeze at all.
// ---------------------------------------------------------------------------

/** Bundle the three server modules into `temp` (never into `dist/`) and import them. */
async function loadFrozenBundle(temp) {
  const { build } = await import("esbuild")
  const outfile = path.join(temp, "b3-frozen-paths.mjs")
  await build({
    stdin: {
      contents:
        'export * as paths from "./src/server/paths.ts"\n' +
        'export * as identity from "./src/server/process-identity.ts"\n' +
        'export * as lease from "./src/server/meeting-lease.ts"\n',
      resolveDir: root,
      sourcefile: "b3-entry.ts",
      loader: "ts",
    },
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
  })
  return import(pathToFileURL(outfile).href)
}

test("B3: same-process data dir and lease path stay frozen after ~/.qoder-cn appears", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-b3-"))
  const home = path.join(temp, "home")
  await mkdir(home, { recursive: true })

  const savedEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    CLI_TEAM_DATA_DIR: process.env.CLI_TEAM_DATA_DIR,
    QODER_PLUGIN_DATA: process.env.QODER_PLUGIN_DATA,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
  }
  t.after(async () => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await cleanup(temp)
  })

  // The home layers must decide, so every env layer above them is removed
  // BEFORE the modules are imported.
  process.env.HOME = home
  process.env.USERPROFILE = home
  delete process.env.CLI_TEAM_DATA_DIR
  delete process.env.QODER_PLUGIN_DATA
  delete process.env.XDG_DATA_HOME

  const mod = await loadFrozenBundle(temp)
  const { dataDirInfo, serverPaths } = mod.paths
  const { serverIdentity } = mod.identity
  const { leaseFile } = mod.lease

  function snapshot() {
    const identity = serverIdentity()
    return {
      dataDir: dataDirInfo().dir,
      dataDirSource: dataDirInfo().source,
      identityDataDir: identity.dataDir,
      identityDataDirSource: identity.dataDirSource,
      meetingsDir: identity.meetingsDir,
      leaseFile: leaseFile(),
    }
  }

  // ① Snapshot before ~/.qoder-cn exists.
  const before = snapshot()
  assert.equal(
    before.dataDirSource,
    "xdg",
    `B3 前置条件: 临时 HOME 下不存在 ~/.qoder-cn 时应解析为 xdg，实际 ${before.dataDirSource}（dataDir=${before.dataDir}）`,
  )
  assert.ok(before.dataDir.startsWith(home), `B3 前置条件: dataDir 必须落在临时 HOME 内，实际 ${before.dataDir}`)
  assert.equal(
    before.identityDataDir,
    before.dataDir,
    `B3 前置条件: serverIdentity().dataDir 应等于 dataDirInfo().dir，期望 ${before.dataDir}，实际 ${before.identityDataDir}`,
  )
  assert.equal(
    before.leaseFile,
    path.join(serverPaths().meetings, ".lease.json"),
    `B3 前置条件: leaseFile 应位于 meetings 目录内，实际 ${before.leaseFile}`,
  )

  // ② The qoder home appears while this very process keeps running.
  await mkdir(path.join(home, ".qoder-cn"), { recursive: true })

  // ③ Snapshot again, same process, same module instances.
  const after = snapshot()

  // ④ Nothing may have moved.
  for (const key of ["dataDir", "dataDirSource", "identityDataDir", "identityDataDirSource", "meetingsDir", "leaseFile"]) {
    assert.equal(
      after[key],
      before[key],
      `B3: 进程运行中 ~/.qoder-cn 出现后 ${key} 不得漂移，期望 ${JSON.stringify(before[key])}，实际 ${JSON.stringify(after[key])}；before=${JSON.stringify(before)} after=${JSON.stringify(after)}`,
    )
  }
  assert.deepEqual(
    after,
    before,
    `B3: 前后两次快照必须完全相等，期望 ${JSON.stringify(before)}，实际 ${JSON.stringify(after)}`,
  )
})

// ---------------------------------------------------------------------------
// Shared helpers for the B-4 / B-9 / N-6 recovery cases
// ---------------------------------------------------------------------------

/** Poll a meeting JSON file until `predicate` accepts it (or fail loudly). */
async function waitForMeetingFile(file, predicate, timeout = 25000) {
  const startedAt = Date.now()
  let last
  while (Date.now() - startedAt < timeout) {
    try {
      last = JSON.parse(await readFile(file, "utf8"))
      if (predicate(last)) return last
    } catch {
      // Not written yet (or mid-rename on Windows); retry.
    }
    await sleep(100)
  }
  throw new Error(`meeting file did not reach the expected state: ${JSON.stringify(last)}`)
}

/** An already-expired lease record written by a process that is now gone. */
function expiredLease(dataDir, { pid, pidStartTime, meetingId } = {}) {
  const ttlMs = LEASE_TTL_MS
  const staleAt = new Date(Date.now() - ttlMs - 60_000).toISOString()
  return {
    pid: pid ?? 424242,
    pidStartTime: pidStartTime ?? "2000-01-01T00:00:00.000Z",
    ttlMs,
    heartbeatAt: staleAt,
    acquiredAt: staleAt,
    dataDir: path.resolve(dataDir),
    ...(meetingId ? { meetingId } : {}),
    token: "lease_fixture_expired",
  }
}

// ---------------------------------------------------------------------------
// B-4 — an already-running Server converges a dead holder's meeting
//
// The defect this guards against is a Server that is already running and is
// NOT restarted: startup-only recovery would never see the lease expire. So B
// is started (and its recovery loop primed) BEFORE A is killed, and B is never
// restarted and never issues a create after that point.
// ---------------------------------------------------------------------------

test("B4: after a hard kill the meeting converges once the TTL expires, without any new create", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-xproc-b4-"))
  const workspace = path.join(temp, "workspace")
  await mkdir(workspace, { recursive: true })

  const a = createClient(baseEnv(temp))
  let b
  t.after(async () => {
    await closeClient(a)
    if (b) await closeClient(b)
    await cleanup(temp)
  })
  await initClient(a)
  await configureMeetingProviders(a, ["m_alpha", "m_beta"], true)

  const aPid = a.child.pid
  const args = {
    topic: "[[SLOW]] 强杀后无需新建即可收敛",
    participantIds: ["m_alpha", "m_beta"],
    rounds: 6,
    summarizerProviderId: "m_alpha",
    cwd: workspace,
  }
  const created = await call(a, "team_meeting_create", args)
  assert.equal(created.isError, undefined, `B4: 进程 A 创建会议失败：${JSON.stringify(created).slice(0, 600)}`)
  const meetingId = created.structuredContent.meeting.id
  const meetingFile = path.join(temp, "meetings", `${meetingId}.json`)
  const leaseFile = path.join(temp, "meetings", ".lease.json")

  const beforeKill = await waitForMeetingFile(meetingFile, (meeting) => meeting.status === "running")
  assert.ok(beforeKill.revision >= 1, `B4 前置条件: running 记录应带 revision，实际 ${JSON.stringify(beforeKill.revision)}`)

  // ② Start B while A is still alive, then force its init() + recovery loop to
  // have run. A read (list/snapshot), never a create.
  b = createClient(baseEnv(temp))
  await initClient(b)
  const bPid = b.child.pid
  const seenByB = await call(b, "team_meeting_list")
  assert.equal(seenByB.isError, undefined, `B4: 进程 B 读取会议列表失败：${JSON.stringify(seenByB).slice(0, 600)}`)
  assert.ok(
    (seenByB.structuredContent.meetings ?? []).some((entry) => entry.id === meetingId && entry.status === "running"),
    `B4 前置条件: 未强杀的 B 应看到 A 的 running 会议，实际 ${JSON.stringify(seenByB.structuredContent.meetings)}`,
  )

  // ③ Kill A. B stays up and issues no create from here on.
  await killHard(a)
  assert.ok(existsSync(leaseFile), "B4 前置条件: 强杀后租约文件应仍存在")

  // ④ Wait out the TTL plus one recovery interval while only polling reads on B.
  const deadline = Date.now() + LEASE_TTL_MS + 6000
  let observedStatus
  while (Date.now() < deadline) {
    const listed = await call(b, "team_meeting_list")
    assert.equal(listed.isError, undefined, `B4: 轮询 team_meeting_list 失败：${JSON.stringify(listed).slice(0, 600)}`)
    const entry = (listed.structuredContent.meetings ?? []).find((item) => item.id === meetingId)
    observedStatus = entry?.status
    if (observedStatus === "stopped") break
    await sleep(500)
  }
  assert.equal(
    observedStatus,
    "stopped",
    `B4: 运行中的 B 必须在 TTL 后自行把会议收敛为 stopped，实际 ${observedStatus}（A pid=${aPid} B pid=${bPid}）`,
  )

  // ⑤ The convergence is the dead-holder path, and B was never restarted.
  const converged = JSON.parse(await readFile(meetingFile, "utf8"))
  assert.equal(converged.status, "stopped", `B4: 会议应收敛为 stopped，实际 ${converged.status}`)
  assert.ok(
    typeof converged.error === "string" && converged.error.includes("持有进程已退出"),
    `B4: error 应说明持有进程已退出，实际 ${JSON.stringify(converged.error)}`,
  )
  assert.ok(
    converged.error.includes(String(aPid)),
    `B4: error 应包含原持有进程 PID ${aPid}，实际 ${JSON.stringify(converged.error)}`,
  )
  assert.notEqual(
    converged.error,
    "MCP Server 重启，会议中断（不会自动恢复）",
    "B4: 不得退化为本进程重启提示",
  )
  assert.ok(
    converged.revision > beforeKill.revision,
    `B4: 收敛必须推进 revision，期望 > ${beforeKill.revision}，实际 ${converged.revision}`,
  )
  assert.equal(b.child.pid, bPid, `B4: 周期恢复期间 B 不得被重启，期望 pid ${bPid}，实际 ${b.child.pid}`)
})

// ---------------------------------------------------------------------------
// B-9 — a foreign process can neither stop nor overwrite a hosted meeting
// ---------------------------------------------------------------------------

test("B9: a foreign process cannot stop a running meeting and cannot overwrite its terminal state", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-xproc-b9-"))
  const workspace = path.join(temp, "workspace")
  await mkdir(workspace, { recursive: true })

  const a = createClient(baseEnv(temp))
  let b
  t.after(async () => {
    await closeClient(a)
    if (b) await closeClient(b)
    await cleanup(temp)
  })
  await initClient(a)
  await configureMeetingProviders(a, ["m_alpha", "m_beta"], true)
  b = createClient(baseEnv(temp))
  await initClient(b)

  const aPid = a.child.pid
  const args = {
    topic: "[[SLOW]] 他进程不得停止",
    participantIds: ["m_alpha", "m_beta"],
    rounds: 6,
    summarizerProviderId: "m_alpha",
    cwd: workspace,
  }
  const created = await call(a, "team_meeting_create", args)
  assert.equal(created.isError, undefined, `B9: 进程 A 创建会议失败：${JSON.stringify(created).slice(0, 600)}`)
  const meetingId = created.structuredContent.meeting.id
  const meetingFile = path.join(temp, "meetings", `${meetingId}.json`)

  const beforeStop = await waitForMeetingFile(meetingFile, (meeting) => meeting.status === "running")

  // B must first learn about the foreign meeting from disk.
  const listed = await call(b, "team_meeting_list")
  assert.equal(listed.isError, undefined, `B9 前置条件: 进程 B 读取会议列表失败：${JSON.stringify(listed).slice(0, 600)}`)
  assert.ok(
    (listed.structuredContent.meetings ?? []).some((entry) => entry.id === meetingId),
    `B9 前置条件: 进程 B 应从磁盘看到 A 的会议，实际 ${JSON.stringify(listed.structuredContent.meetings)}`,
  )

  const rejected = await call(b, "team_meeting_stop", { meetingId })
  assert.equal(rejected.isError, true, `B9: 他进程 stop 必须被拒绝，实际 ${JSON.stringify(rejected).slice(0, 600)}`)
  const rejectedText = errorText(rejected)
  assert.ok(
    rejectedText.includes(String(aPid)) || rejectedText.includes("其他进程"),
    `B9: 拒绝原因应指出会议由其他进程主持，实际 ${rejectedText.slice(0, 600)}`,
  )

  const afterReject = JSON.parse(await readFile(meetingFile, "utf8"))
  assert.equal(afterReject.status, "running", `B9: 被拒绝后 A 的会议状态不得被改写，实际 ${afterReject.status}`)
  assert.equal(afterReject.revision, beforeStop.revision, `B9: 被拒绝后 revision 不得被改写，实际 ${afterReject.revision}`)

  // A ends for real. Its terminal state must survive any stale view in B.
  const stopped = await call(a, "team_meeting_stop", { meetingId })
  assert.equal(stopped.isError, undefined, `B9: 持有者 A 自己停止会议失败：${JSON.stringify(stopped).slice(0, 600)}`)
  const terminal = await waitForMeetingFile(meetingFile, (meeting) => meeting.status === "stopped")
  assert.ok(
    terminal.revision > afterReject.revision,
    `B9: 持有者结束必须推进 revision，期望 > ${afterReject.revision}，实际 ${terminal.revision}`,
  )

  // Give B a chance to (wrongly) write its stale object back.
  await sleep(700)
  const finalRecord = JSON.parse(await readFile(meetingFile, "utf8"))
  assert.equal(finalRecord.status, "stopped", `B9: 终态不得被他进程旧对象覆盖，实际 ${finalRecord.status}`)
  assert.equal(finalRecord.revision, terminal.revision, `B9: 终态 revision 不得被他进程覆盖，实际 ${finalRecord.revision}`)

  const detail = await call(b, "team_meeting_detail", { meetingId })
  assert.equal(detail.isError, undefined, `B9: 进程 B 读取详情失败：${JSON.stringify(detail).slice(0, 600)}`)
  assert.equal(detail.structuredContent.meeting.status, "stopped", "B9: 进程 B 的视图应收敛到真实终态")
})

// ---------------------------------------------------------------------------
// N-6 — recovery matches origin by PID *and* start time, and by meetingId
// ---------------------------------------------------------------------------

test("N6a: recovery limited by lease.meetingId leaves other active meetings untouched", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-xproc-n6a-"))
  const meetingsDir = path.join(temp, "meetings")
  await mkdir(meetingsDir, { recursive: true })
  const pid = 424242
  const start = "2000-01-01T00:00:00.000Z"
  const targetId = "meeting_n6_target"
  const otherId = "meeting_n6_other"
  const origin = { pid, pidStartTime: start, dataDir: path.resolve(temp), pluginRoot: root, createdBy: "server" }
  await writeFile(
    path.join(meetingsDir, `${targetId}.json`),
    `${JSON.stringify(meetingRecord({
      id: targetId,
      status: "running",
      revision: 2,
      startedAt: new Date().toISOString(),
      origin,
    }), null, 2)}\n`,
    "utf8",
  )
  await writeFile(
    path.join(meetingsDir, `${otherId}.json`),
    `${JSON.stringify(meetingRecord({
      id: otherId,
      status: "running",
      revision: 2,
      startedAt: new Date().toISOString(),
      origin,
    }), null, 2)}\n`,
    "utf8",
  )
  await writeFile(
    path.join(meetingsDir, ".lease.json"),
    `${JSON.stringify(expiredLease(temp, { pid, pidStartTime: start, meetingId: targetId }), null, 2)}\n`,
    "utf8",
  )

  const b = createClient(baseEnv(temp))
  t.after(async () => {
    await closeClient(b)
    await cleanup(temp)
  })
  await initClient(b)

  const target = await waitForMeetingFile(path.join(meetingsDir, `${targetId}.json`), (meeting) => meeting.status === "stopped")
  assert.ok(
    typeof target.error === "string" && target.error.includes(String(pid)),
    `N6a: 被回收会议应带原持有进程 PID ${pid}，实际 ${JSON.stringify(target.error)}`,
  )
  const other = JSON.parse(await readFile(path.join(meetingsDir, `${otherId}.json`), "utf8"))
  assert.equal(
    other.status,
    "running",
    `N6a: lease.meetingId 存在时只能回收该会议，其他会议不得被改写，实际 ${other.status}`,
  )
  assert.equal(other.revision, 2, `N6a: 其他会议 revision 不得变化，实际 ${other.revision}`)
})

test("N6b: recovery does not treat a reused PID with a different start time as the same process", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-xproc-n6b-"))
  const meetingsDir = path.join(temp, "meetings")
  await mkdir(meetingsDir, { recursive: true })
  const pid = 424243
  const holderStart = "2000-01-01T00:00:00.000Z"
  const meetingStart = "2001-01-01T00:00:00.000Z"
  const meetingId = "meeting_n6_reused_pid"
  const file = path.join(meetingsDir, `${meetingId}.json`)
  await writeFile(
    file,
    `${JSON.stringify(meetingRecord({
      id: meetingId,
      status: "running",
      revision: 4,
      startedAt: new Date().toISOString(),
      origin: { pid, pidStartTime: meetingStart, dataDir: path.resolve(temp), pluginRoot: root, createdBy: "server" },
    }), null, 2)}\n`,
    "utf8",
  )
  await writeFile(
    path.join(meetingsDir, ".lease.json"),
    `${JSON.stringify(expiredLease(temp, { pid, pidStartTime: holderStart }), null, 2)}\n`,
    "utf8",
  )

  const b = createClient(baseEnv(temp))
  t.after(async () => {
    await closeClient(b)
    await cleanup(temp)
  })
  await initClient(b)

  // Recovery runs during init(); give it a moment to finish, then verify it
  // did not touch a meeting owned by the same PID but a different process.
  await sleep(1200)
  const record = JSON.parse(await readFile(file, "utf8"))
  assert.equal(
    record.status,
    "running",
    `N6b: PID 相同但 pidStartTime 不同不得视为同一进程，实际 status=${record.status}`,
  )
  assert.equal(record.revision, 4, `N6b: 该会议 revision 不得变化，实际 ${record.revision}`)
})
