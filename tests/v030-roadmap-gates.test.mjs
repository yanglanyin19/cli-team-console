/**
 * v0.30.0 roadmap regression gates (W2).
 *
 * Covers 10 real behavioral gates:
 *  1. P0-0 sweepOrphans exclusion & default no-global-byName
 *  2. ChildLedger dead-owner / PID-reuse / exclude / permissions / rollback
 *  3. OpenCode 2.6.7 ACP contract
 *  4. Shutdown raceDeadline / hardTimeout timers (no unref, bounded)
 *  5. startParentWatchdog D1 contract
 *  6. playbooks role-independence
 *  7. app.ts safeRun offscreen atomic swap & dataset.material
 *  8. markdown.ts pure-DOM pipe table
 *  9. Dead opencode-daemon removal
 * 10. reaperEpoch & computeDeliveryVerdict
 *
 * Zero real process killing; all process probes are injected mocks for this module.
 * Scratch files live strictly under os.tmpdir() and are removed in after().
 */
import assert from "node:assert/strict"
import { access, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test, { after } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const tempRoot = await mkdtemp(path.join(os.tmpdir(), "ctc-v030-gates-"))
after(async () => {
  await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

const bundleCache = new Map()
async function loadBundle(name, entry) {
  if (bundleCache.has(name)) return bundleCache.get(name)
  const outfile = path.join(tempRoot, `${name}.mjs`)
  await build({
    entryPoints: [path.join(root, entry)],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    logLevel: "silent",
  })
  const mod = await import(pathToFileURL(outfile).href)
  bundleCache.set(name, mod)
  return mod
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\r\n]*/g, "$1")
}

test("Gate 1 (P0-0): sweepOrphans respects excludePids, no global byName default, and startedAt guards", async () => {
  const mod = await loadBundle("process", "src/server/process.ts")
  const prevLegacy = process.env.CLI_TEAM_ORPHAN_SWEEP_LEGACY
  delete process.env.CLI_TEAM_ORPHAN_SWEEP_LEGACY
  try {
    const since = Date.now() - 5000
    const runSweep = async (rows, options) => {
      const killedCalls = []
      const killed = await mod.sweepOrphans({
        since,
        windowMs: 200,
        intervalMs: 50,
        listProcesses: async () => rows,
        killPid: async (pid) => {
          killedCalls.push(pid)
          return true
        },
        ...options,
      })
      return { killed, killedCalls }
    }

    // (a) Active whitelisted agy.exe in excludePids is NEVER killed even if parentPid matches rootPids.
    {
      const rows = [
        { pid: 110100, parentPid: 1, startedAt: since, name: "node.exe" },
        { pid: 110200, parentPid: 110100, startedAt: since + 10, name: "agy.exe" },
      ]
      const { killed, killedCalls } = await runSweep(rows, { rootPids: [110100], excludePids: [110200] })
      assert.deepEqual(killed, [], "(a) excluded active agy.exe must never be killed")
      assert.deepEqual(killedCalls, [], "(a) killPid must not even be invoked for excluded pid")
    }

    // (b) Sibling live agy.exe excluded during another task's finally sweep is NEVER killed;
    //     the finished task's own descendant IS killed.
    {
      const rows = [
        { pid: 110300, parentPid: 1, startedAt: since, name: "node.exe" },
        { pid: 110400, parentPid: 110300, startedAt: since + 10, name: "agy.exe" },
        { pid: 110500, parentPid: 110300, startedAt: since + 20, name: "agy.exe" },
      ]
      const { killed, killedCalls } = await runSweep(rows, {
        rootPids: [110500],
        excludePids: [110400],
      })
      // 110500 is also a root so it is never treated as a kill target; add child 110600 under it.
      assert.equal(killed.includes(110400), false, "(b) excluded live sibling must never be killed")
      assert.equal(killedCalls.includes(110400), false)

      const rows2 = [
        { pid: 110400, parentPid: 110300, startedAt: since + 10, name: "agy.exe" },
        { pid: 110600, parentPid: 110500, startedAt: since + 30, name: "agy.exe" },
      ]
      const res2 = await runSweep(rows2, {
        rootPids: [110500],
        excludePids: [110400],
      })
      assert.deepEqual(res2.killed, [110600], "(b) orphan of finished task still swept")
      assert.deepEqual(res2.killedCalls, [110600])
    }

    // (c) External user-launched agy.exe (unrelated parentPid, not in rootPids) is NEVER killed by default.
    {
      const rows = [
        { pid: 110700, parentPid: 1, startedAt: since, name: "node.exe" },
        { pid: 110800, parentPid: 999999, startedAt: since + 2000, name: "agy.exe" },
      ]
      const { killed, killedCalls } = await runSweep(rows, {
        rootPids: [110700],
        imageNames: ["agy.exe"],
        // allowGlobalByName omitted => default OFF
      })
      assert.deepEqual(killed, [], "(c) external agy.exe must not be swept without allowGlobalByName")
      assert.deepEqual(killedCalls, [])
    }

    // (d) startedAt 0 / NaN is NEVER killed even when allowGlobalByName is explicitly true.
    {
      const rows = [
        { pid: 110900, parentPid: 1, startedAt: 0, name: "agy.exe" },
        { pid: 111000, parentPid: 1, startedAt: NaN, name: "agy.exe" },
        { pid: 111100, parentPid: 1, startedAt: since + 2000, name: "agy.exe" },
      ]
      const { killed, killedCalls } = await runSweep(rows, {
        imageNames: ["agy.exe"],
        allowGlobalByName: true,
      })
      assert.equal(killed.includes(110900), false, "startedAt=0 must never be killed")
      assert.equal(killed.includes(111000), false, "startedAt=NaN must never be killed")
      assert.equal(killedCalls.includes(110900), false)
      assert.equal(killedCalls.includes(111000), false)
      assert.deepEqual(killed, [111100], "valid byName opt-in control row is killed")
    }

    // (e) Direct child of rootPids not excluded with startedAt >= since - 1000 IS killed.
    {
      const rows = [
        { pid: 111200, parentPid: 1, startedAt: since, name: "node.exe" },
        { pid: 111300, parentPid: 111200, startedAt: since - 1000, name: "agy.exe" },
      ]
      const { killed, killedCalls } = await runSweep(rows, { rootPids: [111200], excludePids: [] })
      assert.deepEqual(killed, [111300], "(e) boundary startedAt === since - 1000 is eligible and killed")
      assert.deepEqual(killedCalls, [111300])
    }
  } finally {
    if (prevLegacy === undefined) delete process.env.CLI_TEAM_ORPHAN_SWEEP_LEGACY
    else process.env.CLI_TEAM_ORPHAN_SWEEP_LEGACY = prevLegacy
  }
})

test("Gate 2 (ChildLedger): dead-owner sweep requires matching identity, honors excludePids, clean perms & rollback", async () => {
  const mod = await loadBundle("child-ledger", "src/server/runtime/child-ledger.ts")
  const prevLedgerEnv = process.env.CLI_TEAM_CHILD_LEDGER
  delete process.env.CLI_TEAM_CHILD_LEDGER
  try {
    const startedAtIso = new Date(Date.now() - 60_000).toISOString()
    const exePath = path.join(tempRoot, "fake-bin", "opencode.exe")
    const otherExePath = path.join(tempRoot, "fake-bin", "notepad.exe")
    const pid = 920500
    const ownerPid = 920400
    const makeEntry = () => ({
      pid,
      exePath,
      startedAtIso,
      ownerPid,
      ownerStartToken: "owner-token-abc",
      providerId: "opencode",
      taskId: "t-gate2",
    })
    const makeDir = async (label) => await mkdtemp(path.join(tempRoot, `ledger-${label}-`))

    // (a1) PID-reused dead-owner entry with mismatched startedAtIso is NEVER killed.
    {
      const dir = await makeDir("start-mismatch")
      const ledger = new mod.ChildLedger({ dataDir: dir, debounceMs: 10 })
      ledger.register(makeEntry())
      const killCalls = []
      const killed = await ledger.sweepDeadOwnerChildren({
        listProcesses: async () => [{ pid, startedAt: Date.parse(startedAtIso) + 60_000, exePath }],
        killPid: (target) => {
          killCalls.push(target)
          return true
        },
        isOwnerAlive: () => false,
        resolveOwnerStartTime: async () => null,
      })
      assert.deepEqual(killed, [], "(a) mismatched startedAtIso must never be killed")
      assert.deepEqual(killCalls, [])
      await ledger.flush()
    }

    // (a2) PID-reused dead-owner entry with mismatched exePath is NEVER killed.
    {
      const dir = await makeDir("exe-mismatch")
      const ledger = new mod.ChildLedger({ dataDir: dir, debounceMs: 10 })
      ledger.register(makeEntry())
      const killCalls = []
      const killed = await ledger.sweepDeadOwnerChildren({
        listProcesses: async () => [{ pid, startedAt: Date.parse(startedAtIso), exePath: otherExePath }],
        killPid: (target) => {
          killCalls.push(target)
          return true
        },
        isOwnerAlive: () => false,
        resolveOwnerStartTime: async () => null,
      })
      assert.deepEqual(killed, [], "(a) mismatched exePath must never be killed")
      assert.deepEqual(killCalls, [])
      await ledger.flush()
    }

    // (b) Dead owner + matching startedAtIso + matching exePath (not excluded) IS cleaned.
    {
      const dir = await makeDir("matching")
      const ledger = new mod.ChildLedger({ dataDir: dir, debounceMs: 10 })
      ledger.register(makeEntry())
      const killCalls = []
      const killed = await ledger.sweepDeadOwnerChildren({
        listProcesses: async () => [{ pid, startedAt: Date.parse(startedAtIso), exePath }],
        killPid: (target) => {
          killCalls.push(target)
          return true
        },
        isOwnerAlive: () => false,
        resolveOwnerStartTime: async () => null,
      })
      assert.deepEqual(killed, [pid], "(b) verified dead-owner child is cleaned")
      assert.deepEqual(killCalls, [pid])
      assert.equal(ledger.list().length, 0, "stale ledger entry removed")
      await ledger.flush()
    }

    // (c) Entry in excludePids is NEVER killed even if owner is dead.
    {
      const dir = await makeDir("excluded")
      const ledger = new mod.ChildLedger({ dataDir: dir, debounceMs: 10 })
      ledger.register(makeEntry())
      const killCalls = []
      const killed = await ledger.sweepDeadOwnerChildren({
        excludePids: [pid],
        listProcesses: async () => [{ pid, startedAt: Date.parse(startedAtIso), exePath }],
        killPid: (target) => {
          killCalls.push(target)
          return true
        },
        isOwnerAlive: () => false,
        resolveOwnerStartTime: async () => null,
      })
      assert.deepEqual(killed, [], "(c) excluded child never killed even when owner dead")
      assert.deepEqual(killCalls, [])
      await ledger.flush()
    }

    // (d) Writes <data>/runtime/children.json with 0o600 on POSIX; respects CLI_TEAM_CHILD_LEDGER=0.
    {
      const dir = await makeDir("perm")
      const ledger = new mod.ChildLedger({ dataDir: dir, debounceMs: 10 })
      ledger.register(makeEntry())
      await ledger.flush()
      const file = path.join(dir, "runtime", "children.json")
      const payload = JSON.parse(await readFile(file, "utf8"))
      assert.equal(payload.version, 1)
      assert.ok(Array.isArray(payload.children) && payload.children.some((c) => c.pid === pid), "children.json records registered child")
      if (process.platform !== "win32") {
        assert.equal((await stat(file)).mode & 0o777, 0o600, "children.json mode must be 0o600")
      }

      process.env.CLI_TEAM_CHILD_LEDGER = "0"
      const offDir = path.join(tempRoot, "ledger-rollback-off")
      const offLedger = new mod.ChildLedger({ dataDir: offDir, debounceMs: 10 })
      offLedger.register(makeEntry())
      await offLedger.flush()
      assert.deepEqual(offLedger.list(), [], "rollback disables registration")
      await assert.rejects(() => readFile(path.join(offDir, "runtime", "children.json"), "utf8"), /ENOENT/)
      const rolledBack = await offLedger.sweepDeadOwnerChildren({
        listProcesses: async () => [{ pid, startedAt: Date.parse(startedAtIso), exePath }],
        killPid: () => true,
        isOwnerAlive: () => false,
        resolveOwnerStartTime: async () => null,
      })
      assert.deepEqual(rolledBack, [], "rollback disables sweep")
      delete process.env.CLI_TEAM_CHILD_LEDGER
    }
  } finally {
    if (prevLedgerEnv === undefined) delete process.env.CLI_TEAM_CHILD_LEDGER
    else process.env.CLI_TEAM_CHILD_LEDGER = prevLedgerEnv
  }
})

test("Gate 3 (OpenCode 2.6.7 ACP): fail-closed edit mode, set_config_option model, configOptions derivation, silent metadata, auth", async () => {
  const acp = await loadBundle("acp", "src/server/acp-runner.ts")
  const makeRunner = () => acp.AcpSessionRunner.create({ providerProfile: "opencode", executable: "opencode", cwd: root })

  // (a1) edit mode: switching to build fails => throws, never swallowed as warning.
  {
    const runner = makeRunner()
    const calls = []
    runner.sReq = async (method) => {
      calls.push(method)
      throw new Error("rpc boom")
    }
    const session = {
      sessionId: "s1",
      currentModeId: "plan",
      availableModeIds: ["plan", "build"],
      configOptions: [{ id: "mode", category: "mode", currentValue: "plan", values: ["plan", "build"] }],
    }
    await assert.rejects(
      () => runner.applySessionPreferences(session, { mode: "edit" }),
      (err) => err instanceof Error && /OpenCode ACP 编辑模式切换未生效|已拒绝以只读 plan 模式继续/.test(err.message),
      "(a) edit switch failure must throw fail-closed error",
    )
    assert.ok(calls.includes("session/set_mode"), "attempted switching to build")
    await runner.close()
  }

  // (a2) edit mode: switch RPC resolves but server remains in plan mode => throws.
  {
    const runner = makeRunner()
    const calls = []
    runner.sReq = async (method) => {
      calls.push(method)
      if (method === "session/set_mode") {
        runner.hLine(JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "s1", update: { sessionUpdate: "current_mode_update", modeId: "plan" } },
        }))
      }
      return {}
    }
    const session = {
      sessionId: "s1",
      currentModeId: "plan",
      availableModeIds: ["plan", "build"],
      configOptions: [{ id: "mode", category: "mode", currentValue: "plan", values: ["plan", "build"] }],
    }
    await assert.rejects(
      () => runner.applySessionPreferences(session, { mode: "edit" }),
      (err) => err instanceof Error && /模式仍为 plan|OpenCode ACP 编辑模式切换未生效/.test(err.message),
      "(a) mode remaining plan must throw",
    )
    assert.ok(calls.includes("session/set_mode"))
    await runner.close()
  }

  // (b) model configOption present => set_config_option directly, skip session/set_model.
  {
    const runner = makeRunner()
    const calls = []
    runner.sReq = async (method, params) => {
      calls.push({ method, params })
      return {}
    }
    const session = {
      sessionId: "s1",
      currentModeId: "build",
      availableModeIds: ["plan", "build"],
      availableModelIds: ["local/m1", "local/m2"],
      configOptions: [
        { id: "mode", category: "mode", currentValue: "build", values: ["plan", "build"] },
        { id: "model", category: "model", currentValue: "local/m1", values: ["local/m1", "local/m2"] },
      ],
    }
    const result = await runner.applySessionPreferences(session, { model: "local/m2" })
    assert.ok(result.applied.includes("model=local/m2"), "model applied via config option")
    assert.ok(
      calls.some((c) => c.method === "session/set_config_option" && c.params.configId === "model" && c.params.value === "local/m2"),
      "must call session/set_config_option for model",
    )
    assert.equal(calls.some((c) => c.method === "session/set_model"), false, "must skip session/set_model when configOptions has model")
    await runner.close()
  }

  // (c) pSess preserves currentValue and derives mode/model ids when top-level modes/models absent.
  {
    const runner = makeRunner()
    runner.sReq = async () => ({
      sessionId: "sess_derived",
      configOptions: [
        { id: "mode", category: "mode", currentValue: "plan", options: [{ value: "plan" }, { value: "build" }] },
        { id: "model", category: "model", currentValue: "local/m2", options: [{ value: "local/m1" }, { value: "local/m2" }] },
      ],
    })
    const info = await runner.newSession({ cwd: root })
    assert.equal(info.sessionId, "sess_derived")
    assert.equal(info.currentModeId, "plan", "currentModeId derived from configOptions.currentValue")
    assert.deepEqual(info.availableModeIds, ["plan", "build"], "availableModeIds derived from mode option values")
    assert.deepEqual(info.availableModelIds, ["local/m1", "local/m2"], "availableModelIds derived from model option values")
    const modeOpt = info.configOptions?.find((o) => o.id === "mode")
    const modelOpt = info.configOptions?.find((o) => o.id === "model")
    assert.equal(modeOpt?.currentValue, "plan", "mode option preserves currentValue")
    assert.equal(modelOpt?.currentValue, "local/m2", "model option preserves currentValue")
    await runner.close()
  }

  // (d) metadata notification frames are silenced (no update/raw emission), map returns [].
  {
    const runner = makeRunner()
    let updates = 0
    let stales = 0
    runner.on("update", () => { updates += 1 })
    runner.on("stale", () => { stales += 1 })
    runner.beginTurn()
    for (const update of [
      { sessionUpdate: "available_commands_update", availableCommands: [] },
      { sessionUpdate: "config_option_update", configOptions: [] },
      { sessionUpdate: "current_mode_update", modeId: "plan" },
    ]) {
      const frame = { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update } }
      runner.hLine(JSON.stringify(frame))
      const mapped = acp.mapAcpSessionUpdate(frame.params)
      assert.deepEqual(mapped.events, [], `${update.sessionUpdate} must map to zero events (no raw)` )
    }
    assert.equal(updates, 0, "metadata frames must not emit update")
    assert.equal(stales, 0, "metadata frames must not emit stale")
    // control: real chunk still emits update
    runner.hLine(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } } },
    }))
    assert.equal(updates, 1, "control chunk emits update")
    await runner.close()
  }

  // (e) authMethods [] allowed for opencode + word-bound auth regex ignores "author".
  {
    const acpSrc = await readFile(path.join(root, "src/server/acp-runner.ts"), "utf8")
    assert.match(
      acpSrc,
      /if\s*\(\s*authMethods\.length\s*===\s*0\s*&&\s*this\.opts\.providerProfile\s*!==\s*["']opencode["']\s*\)/,
      "empty authMethods must be allowed for opencode (guard excludes opencode)",
    )
    assert.ok(
      acpSrc.includes("/\\b(?:auth(?:entication|orization)?|login|unauthenticated|unauthorized)\\b/i"),
      "auth error regex must be word-bound and match authentication/authorization",
    )

    const runner = makeRunner()
    const sent = []
    runner.child = {
      stdin: {
        destroyed: false,
        writable: true,
        write(chunk) {
          sent.push(JSON.parse(chunk))
          return true
        },
      },
      exitCode: null,
      signalCode: null,
    }
    const p1 = runner.sReq("test/echo", {})
    const id1 = sent.at(-1).id
    runner.hLine(JSON.stringify({ jsonrpc: "2.0", id: id1, error: { code: -32603, message: "author mismatch" } }))
    await assert.rejects(
      p1,
      (err) => !(err instanceof acp.AcpAuthError) && /author mismatch/.test(err.message),
      '"author" must not be classified as an AcpAuthError',
    )
    const p2 = runner.sReq("test/echo", {})
    const id2 = sent.at(-1).id
    runner.hLine(JSON.stringify({ jsonrpc: "2.0", id: id2, error: { code: -32603, message: "login required" } }))
    await assert.rejects(
      p2,
      (err) => err instanceof acp.AcpAuthError && /opencode auth login/.test(err.message),
      "word-bound auth/login message must still raise AcpAuthError with opencode hint",
    )
    runner.child = null
    await runner.close()
  }
})

test("Gate 4 (shutdown deadlines): no unref() on shutdown timers and hanging promise bounded by budget", async () => {
  const tasksSrc = await readFile(path.join(root, "src/server/tasks.ts"), "utf8")
  const shIdx = tasksSrc.indexOf("async shutdown()")
  assert.ok(shIdx > 0, "tasks.ts must define async shutdown()")
  const shutdownBody = tasksSrc.slice(shIdx)
  assert.ok(shutdownBody.includes("const shutdownDeadline = Date.now() + 1700"), "unified 1700ms shutdown sub-budget present")
  assert.ok(shutdownBody.includes("const raceDeadline"), "raceDeadline helper present")
  assert.equal(/\.unref\s*\(/.test(shutdownBody), false, "shutdown raceDeadline timers must NOT be unref()'d")

  const indexSrc = await readFile(path.join(root, "src/server/index.ts"), "utf8")
  const iStart = indexSrc.indexOf("async function shutdown(")
  const iEnd = indexSrc.indexOf("async function main(")
  assert.ok(iStart > 0 && iEnd > iStart, "index.ts shutdown function present")
  const indexShutdown = indexSrc.slice(iStart, iEnd)
  assert.ok(indexShutdown.includes("const hardTimeout = new Promise"), "hardTimeout promise present")
  assert.equal(/\.unref\s*\(/.test(indexShutdown), false, "shutdown hardTimeout timer must NOT be unref()'d")
  assert.ok(indexShutdown.includes("clearTimeout(timer)"), "hardTimeout timer cleared after race")

  const tasksMod = await loadBundle("tasks", "src/server/tasks.ts")
  let flushCalls = 0
  let closeAllCalls = 0
  const store = {
    listTasks: () => [],
    flushAll: () => {
      flushCalls += 1
      return new Promise(() => {}) // hanging promise: proves raceDeadline timeout resolves
    },
    isReadOnly: () => true,
    paths: { data: path.join(tempRoot, "tasks-shutdown-data") },
    config: { providers: {} },
  }
  const fakeAcpPool = {
    closeAll: async () => {
      closeAllCalls += 1
    },
    evictForTask: async () => {},
    forget: () => {},
    activePids: () => [],
  }
  const fakeLedger = {
    flush: async () => {},
    sweepDeadOwnerChildren: async () => [],
    register: () => {},
    unregister: () => {},
    list: () => [],
    load: async () => [],
  }
  const tm = new tasksMod.TaskManager(store, {}, {
    startOrphanReaper: false,
    acpPool: fakeAcpPool,
    childLedger: fakeLedger,
  })
  const started = Date.now()
  await tm.shutdown()
  const elapsed = Date.now() - started
  assert.ok(flushCalls >= 1, "shutdown attempted store.flushAll")
  assert.ok(closeAllCalls >= 1, "shutdown continued past hanging stage to acpPool.closeAll")
  assert.ok(elapsed >= 1500, `hanging promise must exercise the 1700ms budget (elapsed ${elapsed}ms)`)
  assert.ok(elapsed <= 2600, `shutdown must finish within budget + slack (elapsed ${elapsed}ms)`)
})

test("Gate 5 (startParentWatchdog D1): 2x ESRCH, EPERM alive, standalone opt-in gate", async () => {
  const idMod = await loadBundle("process-identity", "src/server/process-identity.ts")

  // (a1) Alternating ESRCH/alive (never 2 consecutive) never fires.
  {
    const calls = []
    let fired = 0
    const w = idMod.startParentWatchdog({
      ppid: 9001,
      intervalMs: 10,
      isPidAlive: async () => {
        const alive = calls.length % 2 === 0
        calls.push(alive)
        return alive
      },
      resolveStartTime: async () => null,
      onParentExited: () => {
        fired += 1
      },
    })
    try {
      await waitFor(() => calls.length >= 8, 2000, "alternating watchdog ticks")
      assert.equal(fired, 0, "(a) single transient ESRCH must not trigger onParentExited")
    } finally {
      w.stop()
    }
  }

  // (a2) 2 consecutive ESRCH triggers onParentExited exactly once.
  {
    const seq = [true, false, true, false, false]
    let idx = 0
    let calls = 0
    let fired = 0
    const w = idMod.startParentWatchdog({
      ppid: 9002,
      intervalMs: 10,
      isPidAlive: async () => {
        const alive = seq[idx] ?? true
        idx += 1
        calls += 1
        return alive
      },
      resolveStartTime: async () => null,
      onParentExited: () => {
        fired += 1
      },
    })
    try {
      await waitFor(() => fired > 0, 2000, "watchdog 2x ESRCH callback")
      assert.equal(calls, 5, "(a) fires only on the 2nd consecutive ESRCH (5th tick)")
      assert.equal(fired, 1)
      await sleep(40)
      assert.equal(fired, 1, "callback fires only once and timer stops")
    } finally {
      w.stop()
    }
  }

  // (b) EPERM stays alive and resets the ESRCH streak (ESRCH, EPERM, ESRCH, EPERM never reaches 2).
  {
    const originalKill = process.kill
    const codes = ["ESRCH", "EPERM", "ESRCH", "EPERM", "ESRCH", "EPERM"]
    let killCalls = 0
    let fired = 0
    try {
      process.kill = () => {
        const code = codes[killCalls % codes.length]
        killCalls += 1
        const err = new Error(`mock ${code}`)
        err.code = code
        throw err
      }
      const w = idMod.startParentWatchdog({
        ppid: 9003,
        intervalMs: 10,
        resolveStartTime: async () => null,
        onParentExited: () => {
          fired += 1
        },
      })
      try {
        await waitFor(() => killCalls >= 4, 2000, "watchdog EPERM ticks")
        await sleep(30)
        assert.equal(fired, 0, "(b) EPERM is treated as alive and resets ESRCH streak")
      } finally {
        w.stop()
      }
    } finally {
      process.kill = originalKill
    }
  }

  // (c) Standalone default OFF unless --watch-ppid=<pid> or CTC_PARENT_PID is set.
  {
    const indexSrc = await readFile(path.join(root, "src/server/index.ts"), "utf8")
    const mainStart = indexSrc.indexOf("async function main(")
    assert.ok(mainStart > 0, "main() located in index.ts")
    const start = indexSrc.indexOf("if (standaloneMode) {", mainStart)
    const end = indexSrc.indexOf("// Attach stdin listeners immediately", start)
    assert.ok(start > 0 && end > start, "standalone branch found in index.ts")
    const standaloneBlock = indexSrc.slice(start, end)
    assert.ok(standaloneBlock.includes("--watch-ppid="), "standalone opt-in flag parsed")
    assert.ok(standaloneBlock.includes("CTC_PARENT_PID"), "standalone opt-in env parsed")
    assert.match(
      standaloneBlock,
      /if\s*\(\s*rawWatchPid\s*&&\s*rawWatchPid\.trim\(\)\s*\)\s*installParentWatchdog\(\s*Number\(rawWatchPid\.trim\(\)\)\s*\)/,
      "standalone installs parent watchdog only behind the opt-in gate",
    )
    const calls = standaloneBlock.match(/installParentWatchdog\(/g) ?? []
    assert.equal(calls.length, 1, "standalone has exactly one gated watchdog install")
    assert.ok(indexSrc.includes("installParentWatchdog(process.ppid)"), "stdio mode keeps watchdog enabled by default")
  }
})

test("Gate 6 (playbooks): single CLI blocked, reviewer != author, perspective focuses, provider dedupe", async () => {
  const pb = await loadBundle("playbooks", "src/shared/playbooks.ts")
  const prompt = "核查 v0.30 变更"

  // (a) Single CLI blocked on all three playbooks with Chinese errors.
  for (const [id, re] of [
    ["code-review-panel", /已阻止单 CLI 自审/],
    ["plan-pk", /已阻止单 CLI 自比/],
    ["pipeline", /已阻止实现者自审/],
  ]) {
    assert.throws(
      () => pb.buildPlaybookDelegateInput(id, { prompt, providerIds: ["claude"] }),
      (err) => err instanceof Error && /至少需要 2 个不同 CLI/.test(err.message) && re.test(err.message),
      `${id} must block single CLI`,
    )
  }

  // (b) pipeline with >= 2 distinct CLIs guarantees reviewer p2 !== p1 (author).
  {
    const two = pb.buildPlaybookDelegateInput("pipeline", { prompt, providerIds: ["claude", "opencode"] })
    assert.equal(two.executionMode, "serial")
    assert.equal(two.tasks.length, 3)
    assert.deepEqual(two.tasks.map((t) => t.mode), ["read", "edit", "read"])
    assert.equal(two.tasks[1].providerId, "opencode")
    assert.notEqual(two.tasks[2].providerId, two.tasks[1].providerId, "2-provider pipeline reviewer must differ from author")
    assert.equal(two.tasks[2].providerId, "claude")

    const three = pb.buildPlaybookDelegateInput("pipeline", { prompt, providerIds: ["claude", "opencode", "codex"] })
    assert.equal(three.tasks[2].providerId, "codex")
    assert.notEqual(three.tasks[2].providerId, three.tasks[1].providerId)
  }

  // (c) code-review-panel differentiates focus prompts across perspectives.
  {
    const panel = pb.buildPlaybookDelegateInput("code-review-panel", { prompt, providerIds: ["claude", "opencode", "codex"] })
    assert.equal(panel.tasks.length, 3)
    assert.equal(new Set(panel.tasks.map((t) => t.providerId)).size, 3, "never duplicate same CLI across seats")
    const focuses = [
      "正确性、边界条件与安全漏洞",
      "架构边界、并发/生命周期与资源泄漏风险",
      "可维护性、测试覆盖与回归风险",
    ]
    const prompts = panel.tasks.map((t) => t.prompt)
    assert.equal(new Set(prompts).size, 3, "focus prompts must differ across perspectives")
    focuses.forEach((focus, i) => {
      assert.ok(prompts[i].includes(focus), `perspective ${i + 1} prompt includes ${focus}`)
      assert.ok(panel.tasks[i].title.includes(`视角 ${i + 1}`), `perspective ${i + 1} title labeled`)
    })
  }

  // (d) Duplicate providerIds are deduplicated before checking < 2.
  {
    assert.throws(
      () => pb.buildPlaybookDelegateInput("code-review-panel", { prompt, providerIds: ["claude", "claude", "claude"] }),
      /至少需要 2 个不同 CLI/,
    )
    assert.throws(
      () => pb.buildPlaybookDelegateInput("plan-pk", { prompt, providerIds: ["claude", "claude"] }),
      /至少需要 2 个不同 CLI/,
    )
    assert.throws(
      () => pb.buildPlaybookDelegateInput("pipeline", { prompt, providerIds: ["claude", " claude "] }),
      /至少需要 2 个不同 CLI/,
    )
    const dedup = pb.buildPlaybookDelegateInput("code-review-panel", { prompt, providerIds: ["claude", "claude", "opencode"] })
    assert.equal(dedup.tasks.length, 2)
    assert.deepEqual(dedup.tasks.map((t) => t.providerId), ["claude", "opencode"])
    const dedupPipeline = pb.buildPlaybookDelegateInput("pipeline", { prompt, providerIds: ["claude", "claude", "opencode"] })
    assert.deepEqual(dedupPipeline.tasks.map((t) => t.providerId), ["claude", "opencode", "claude"])
    assert.notEqual(dedupPipeline.tasks[2].providerId, dedupPipeline.tasks[1].providerId)
  }
})

test("Gate 7 (app.ts): safeRun offscreen atomic swap, visible fallback, wrapped constructor renders, dataset.material", async () => {
  const src = await readFile(path.join(root, "src/ui/app.ts"), "utf8")
  const code = stripComments(src)

  // render() builds offscreen, then atomically swaps and assigns chatController only after swap.
  const rStart = code.indexOf("render(){")
  const rEnd = code.indexOf("renderFullTaskDialog(){", rStart)
  assert.ok(rStart > 0 && rEnd > rStart, "render() method located")
  const renderBody = code.slice(rStart, rEnd)
  assert.match(renderBody, /const off\s*=\s*document\.createElement\(\s*["']div["']\s*\)/, "render builds into offscreen div")
  assert.match(renderBody, /renderSettings\(\s*this\s*,\s*s\s*,\s*off\s*\)/, "renderSettings targets offscreen")
  assert.match(renderBody, /renderChat\(\s*this\s*,\s*s\s*,\s*off\s*\)/, "renderChat targets offscreen")
  assert.match(renderBody, /renderFlow\(\s*this\s*,\s*s\s*,\s*off\s*\)/, "renderFlow targets offscreen")
  assert.match(renderBody, /safeRun\(\s*["']view["']/, "view build wrapped in safeRun")
  assert.ok(renderBody.includes('renderFallback("view"'), "view error shows fallback")
  assert.match(renderBody, /if\s*\(\s*!built\s*\)\s*return/, "failed build aborts before swap")
  const replaceIdx = renderBody.indexOf("m.replaceChildren(...Array.from(off.childNodes))")
  const ctrlIdx = renderBody.indexOf("this.chatController=ctrl")
  assert.ok(replaceIdx > 0 && ctrlIdx > replaceIdx, "chatController assigned only after atomic swap")
  assert.match(renderBody, /safeRun\(\s*["']swap["']/, "swap wrapped in safeRun")
  assert.ok(renderBody.includes('renderFallback("swap"'), "swap error shows fallback")
  assert.equal(/this\.chatController\s*=\s*null/.test(renderBody), false, "render must not blank chatController before build succeeds")

  // visible fallback panel with error text + retry button.
  const fStart = code.indexOf("renderFallback(")
  const fEnd = code.indexOf("customAvatarSource", fStart)
  assert.ok(fStart > 0 && fEnd > fStart, "renderFallback method located")
  const fallbackBody = code.slice(fStart, fEnd)
  assert.ok(fallbackBody.includes("state-panel fatal-panel"), "fallback panel uses visible state-panel fatal-panel")
  assert.ok(fallbackBody.includes("界面渲染失败"), "fallback shows readable heading")
  assert.ok(fallbackBody.includes("errorText(err)"), "fallback contains error text")
  assert.ok(fallbackBody.includes("重试"), "fallback contains retry button")
  assert.match(fallbackBody, /this\.mainEl\.replaceChildren\(/, "fallback mounts into mainEl")

  // constructor render calls wrapped with guard/safeRun; renderHeader wraps paintHeader.
  const cStart = code.indexOf("constructor(root:HTMLElement){")
  const cEnd = code.indexOf("private guard(", cStart)
  assert.ok(cStart > 0 && cEnd > cStart, "constructor located")
  const ctorBody = code.slice(cStart, cEnd)
  for (const label of ["theme", "header", "notice", "rail"]) {
    assert.match(ctorBody, new RegExp(`this\\.guard\\(\\s*["']${label}["']`), `constructor wraps ${label} render call`)
  }
  assert.match(
    code,
    /renderHeader\(\)\s*:\s*void\s*\{\s*this\.guard\(\s*["']header["']\s*,\s*\(\)\s*=>\s*this\.paintHeader\(\)\s*\)\s*\}/,
    "renderHeader call sites wrapped via guard",
  )

  // correct material attribute, zero dataset.optics.
  assert.match(code, /dataset\.material\s*=\s*["']solid["']/, 'fallback sets dataset.material = "solid"')
  assert.equal(/dataset\.optics/.test(code), false, "zero dataset.optics references in app.ts")
  assert.equal(/dataset\.optics/.test(await readFile(path.join(root, "src/ui/theme.ts"), "utf8")), false, "zero dataset.optics references in theme.ts")
})

test("Gate 8 (markdown.ts): pure-DOM pipe table renders md-table-wrap/md-table/thead/tbody with zero innerHTML and no <a>", async () => {
  const markdownSrc = await readFile(path.join(root, "src/ui/components/markdown.ts"), "utf8")
  const code = stripComments(markdownSrc)
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML/.test(code), false, "markdown renderer must never touch innerHTML/outerHTML/insertAdjacentHTML")
  assert.equal(/createElement\(\s*["']a["']\s*\)/.test(code), false, "markdown renderer must not create anchor elements automatically")
  assert.ok(code.includes("md-table-wrap"), "source references md-table-wrap")
  assert.ok(code.includes("md-table"), "source references md-table")

  class FakeNode {
    constructor(tag, text) {
      this.nodeType = tag ? 1 : 3
      this.tagName = tag ? String(tag).toUpperCase() : undefined
      this.className = ""
      this.dataset = {}
      this.attributes = {}
      this.childNodes = []
      this._text = text ?? ""
    }
    get textContent() {
      if (this.nodeType === 3) return this._text
      if (this.childNodes.length) return this.childNodes.map((child) => child.textContent ?? "").join("")
      return this._text
    }
    set textContent(value) {
      this._text = String(value ?? "")
      if (this.nodeType === 1) this.childNodes = []
    }
    append(...nodes) {
      for (const node of nodes) {
        if (typeof node === "string") this.childNodes.push(new FakeNode(null, node))
        else if (node) this.childNodes.push(node)
      }
    }
    appendChild(node) {
      this.childNodes.push(node)
      return node
    }
    setAttribute(name, value) {
      this.attributes[name] = String(value)
      if (name === "class") this.className = String(value)
    }
    getAttribute(name) {
      return this.attributes[name]
    }
  }

  const previousDocument = globalThis.document
  globalThis.document = {
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    createDocumentFragment: () => new FakeNode("#fragment"),
    createTextNode: (text) => new FakeNode(null, text),
  }
  try {
    const md = await loadBundle("markdown", "src/ui/components/markdown.ts")
    const tableText = [
      "| 名称 | 状态 | 备注 |",
      "| --- | :---: | ---: |",
      "| 任务A | 完成 | https://example.com |",
      "| 任务B | `待定` | 无 |",
      "",
      "表格之后段落",
    ].join("\n")
    const frag = md.renderSafeMarkdown(tableText)
    const allNodes = []
    const walk = (node) => {
      allNodes.push(node)
      for (const child of node.childNodes ?? []) walk(child)
    }
    for (const child of frag.childNodes) walk(child)

    const wrap = allNodes.find((n) => n.nodeType === 1 && n.tagName === "DIV" && String(n.className).includes("md-table-wrap"))
    assert.ok(wrap, "renders div.md-table-wrap")
    const table = allNodes.find((n) => n.nodeType === 1 && n.tagName === "TABLE" && String(n.className).includes("md-table"))
    assert.ok(table, "renders table.md-table inside wrapper")
    const thead = allNodes.find((n) => n.nodeType === 1 && n.tagName === "THEAD")
    const tbody = allNodes.find((n) => n.nodeType === 1 && n.tagName === "TBODY")
    assert.ok(thead, "renders thead")
    assert.ok(tbody, "renders tbody")
    const ths = []
    const collect = (node, tag, out) => {
      for (const child of node.childNodes ?? []) {
        if (child.nodeType === 1 && child.tagName === tag) out.push(child)
        if (child.nodeType === 1) collect(child, tag, out)
      }
    }
    collect(thead, "TH", ths)
    assert.deepEqual(ths.map((th) => th.textContent.trim()), ["名称", "状态", "备注"], "thead cells match header row")

    const bodyRows = (tbody.childNodes ?? []).filter((n) => n.nodeType === 1 && n.tagName === "TR")
    assert.equal(bodyRows.length, 2, "tbody has two rows")
    const rowCells = bodyRows.map((tr) => {
      const tds = []
      collect(tr, "TD", tds)
      return tds.map((td) => td.textContent.trim())
    })
    assert.deepEqual(rowCells[0], ["任务A", "完成", "https://example.com"], "row 1 cells parsed; URL stays plain text")
    assert.deepEqual(rowCells[1], ["任务B", "待定", "无"], "row 2 cells parsed with inline code text")
    const inlineCode = allNodes.find((n) => n.nodeType === 1 && n.tagName === "CODE")
    assert.ok(inlineCode && inlineCode.textContent === "待定", "inline code inside cell reuses appendInline")
    const links = allNodes.filter((n) => n.nodeType === 1 && n.tagName === "A")
    assert.equal(links.length, 0, "no <a> auto-link creation")
    const paragraphs = frag.childNodes.filter((n) => n.nodeType === 1 && n.tagName === "P")
    assert.ok(paragraphs.some((p) => p.textContent.includes("表格之后段落")), "paragraph after table still rendered")
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})

test("Gate 9 (dead code): opencode-daemon.ts removed and zero opencode-daemon/OpenCodeDaemonPool references", async () => {
  await assert.rejects(
    () => access(path.join(root, "src/server/opencode-daemon.ts")),
    (err) => err && err.code === "ENOENT",
    "src/server/opencode-daemon.ts must be deleted",
  )

  const walkFiles = async (dir) => {
    const out = []
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) out.push(...(await walkFiles(full)))
      else if (entry.isFile()) out.push(full)
    }
    return out
  }
  const scanDir = async (dir) => {
    const exists = await stat(dir).then(() => true).catch(() => false)
    if (!exists) return []
    const hits = []
    for (const file of await walkFiles(dir)) {
      const text = await readFile(file, "utf8")
      if (/opencode-daemon|OpenCodeDaemonPool/.test(text)) hits.push(path.relative(root, file))
    }
    return hits.sort()
  }
  const srcHits = await scanDir(path.join(root, "src"))
  assert.deepEqual(srcHits, [], `src/ must contain zero opencode-daemon/OpenCodeDaemonPool references: ${srcHits.join(", ")}`)
  const distHits = await scanDir(path.join(root, "dist"))
  assert.deepEqual(distHits, [], `dist/ must contain zero opencode-daemon/OpenCodeDaemonPool references: ${distHits.join(", ")}`)
})

test("Gate 10 (reaperEpoch & computeDeliveryVerdict): stale circuit records dropped, verdict derived from observed evidence", async () => {
  const cb = await loadBundle("circuit-breaker", "src/server/runtime/circuit-breaker.ts")
  const copy = await loadBundle("receipt-copy", "src/shared/receipt-copy.ts")

  // (a) REAPER_EPOCH exported; stale persisted records without matching reaperEpoch ignored on load.
  assert.equal(typeof cb.REAPER_EPOCH, "string")
  assert.ok(cb.REAPER_EPOCH.length > 0)
  assert.equal(cb.REAPER_EPOCH, "v0.30.0-p0-reaper-fix")
  {
    const dir = await mkdtemp(path.join(tempRoot, "circuit-"))
    const staleFile = path.join(dir, "stale.json")
    await writeFile(
      staleFile,
      JSON.stringify({
        version: 1,
        states: {
          antigravity: { state: "open", failures: [1, 2, 3, 4, 5], retryAtMs: Date.now() + 60_000, reaperEpoch: "old-epoch" },
        },
      }),
    )
    const stale = new cb.CircuitBreaker({ stateFile: staleFile })
    assert.deepEqual(stale.snapshot(), {}, "stale records without matching reaperEpoch are ignored on load")
    assert.equal(stale.check("antigravity").state, "closed", "provider starts closed after stale record dropped")

    const mismatchTopFile = path.join(dir, "mismatch-top.json")
    await writeFile(
      mismatchTopFile,
      JSON.stringify({
        version: 1,
        reaperEpoch: "old-top-epoch",
        states: { antigravity: { state: "open", failures: [1, 2, 3, 4, 5], retryAtMs: Date.now() + 60_000, reaperEpoch: cb.REAPER_EPOCH } },
      }),
    )
    const mismatch = new cb.CircuitBreaker({ stateFile: mismatchTopFile })
    assert.deepEqual(mismatch.snapshot(), {}, "top-level mismatched reaperEpoch drops all persisted records")

    const freshFile = path.join(dir, "fresh.json")
    const writer = new cb.CircuitBreaker({ stateFile: freshFile, threshold: 1, now: () => 1_000_000 })
    writer.recordFailure("antigravity", { category: "runtime_exit_1" })
    const exported = writer.exportState()
    assert.equal(exported.reaperEpoch, cb.REAPER_EPOCH, "exportState stamps top-level reaperEpoch")
    assert.equal(exported.states.antigravity.reaperEpoch, cb.REAPER_EPOCH, "exported per-provider state carries reaperEpoch")
    const restored = new cb.CircuitBreaker({ stateFile: freshFile, now: () => 1_000_000 })
    assert.equal(restored.snapshot().antigravity?.state, "open", "matching reaperEpoch record is restored")
  }

  // (b) computeDeliveryVerdict classification.
  assert.equal(copy.computeDeliveryVerdict(null), null)
  assert.equal(copy.computeDeliveryVerdict(undefined), null)
  for (const status of ["queued", "running", "waiting_approval"]) {
    assert.equal(copy.computeDeliveryVerdict({ status, result: "partial" }), null, `non-terminal ${status} -> null`)
  }
  for (const status of ["failed", "cancelled", "interrupted"]) {
    const verdict = copy.computeDeliveryVerdict({ status, result: "self-reported success text", exitCode: 1 })
    assert.ok(verdict, `terminal failure ${status} returns verdict`)
    assert.equal(verdict.verdict, "FAIL")
    assert.equal(verdict.label, "FAIL")
    assert.equal(verdict.observedOk, false)
    assert.ok(verdict.reason.includes(status))
  }
  for (const [label, task] of [
    ["blank result", { status: "succeeded", result: "   \n\t " }],
    ["empty result", { status: "succeeded", result: "" }],
    ["permission_denied event", { status: "succeeded", result: "done", events: [{ data: { kind: "permission_denied" } }] }],
    ["permission_denied denial record", { status: "succeeded", result: "done", permissionDenials: [{ kind: "permission_denied" }] }],
    ["driftedSessionId", { status: "succeeded", result: "done", driftedSessionId: "ses_new" }],
    ["sessionDrifted receipt", { status: "succeeded", result: "done", executionReceipt: { sessionDrifted: true } }],
    ["failureAttribution", { status: "succeeded", result: "done", executionReceipt: { failureAttribution: "permission_denied" } }],
  ]) {
    const verdict = copy.computeDeliveryVerdict(task)
    assert.ok(verdict, `${label} returns verdict`)
    assert.equal(verdict.verdict, "UNCERTAIN", `${label} -> UNCERTAIN`)
    assert.equal(verdict.label, "UNCERTAIN")
    assert.equal(verdict.observedOk, false)
  }
  const clean = copy.computeDeliveryVerdict({ status: "succeeded", result: "交付已完成，全部检查通过。" })
  assert.ok(clean)
  assert.equal(clean.verdict, "DONE")
  assert.equal(clean.label, "DONE")
  assert.equal(clean.observedOk, true)
  assert.equal(clean.reason, "已观察到终态成功与非空结果，无拒绝或漂移信号")
})