import assert from "node:assert/strict"
import { chmod, writeFile } from "node:fs/promises"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const abs = (rel) => path.resolve(root, rel).replace(/\\/g, "/")

let bundleDir
let fixtureScript
let launcherPath
let mod

// Controlled ACP stdio fixture: speaks JSON-RPC, logs received prompt sizes AFTER
// emitting the response so recording never inflates measured first-event latency.
const FIXTURE_SOURCE = `
import fs from "node:fs"
import readline from "node:readline"

let sessionCounter = 0
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n")
const rl = readline.createInterface({ input: process.stdin })
rl.on("line", (line) => {
  if (!line.trim()) return
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "ctc-ab-fixture", version: "1.0.0" },
        agentCapabilities: { loadSession: false },
        authMethods: [{ id: "fixture-auth", name: "Fixture Auth" }],
      },
    })
    return
  }
  if (msg.method === "session/new") {
    sessionCounter += 1
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "ab-session-" + sessionCounter,
        modes: { currentModeId: "plan", availableModes: [{ id: "plan", name: "Plan" }] },
        configOptions: [],
      },
    })
    return
  }
  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} })
    return
  }
  if (msg.method === "session/prompt") {
    const parts = Array.isArray(msg.params?.prompt) ? msg.params.prompt : []
    const text = parts.map((part) => typeof part?.text === "string" ? part.text : "").join("")
    const sessionId = msg.params?.sessionId
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "AB_ECHO_PROMPT_CHARS=" + text.length + " TAIL=" + text.slice(-12) },
        },
      },
    })
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })
    if (process.env.AB_RECORD_FILE) {
      fs.appendFileSync(process.env.AB_RECORD_FILE, JSON.stringify({ pid: process.pid, promptChars: text.length, promptBytes: Buffer.byteLength(text, "utf8") }) + "\\n")
    }
    return
  }
  if (msg.id !== undefined && msg.method && !String(msg.method).startsWith("session/")) {
    send({ jsonrpc: "2.0", id: msg.id, result: {} })
  }
})
rl.on("close", () => process.exit(0))
`

async function createLauncher(workDir) {
  if (process.platform === "win32") {
    launcherPath = path.join(workDir, "ab-acp-launcher.cmd")
    const cmd = `@echo off\r\n"${process.execPath}" "${fixtureScript}" %*\r\n`
    return writeFile(launcherPath, cmd, "utf8")
  }
  // POSIX：生成带可执行权限的 shell 启动器，确保 ACP runner 能直接 spawn。
  launcherPath = path.join(workDir, "ab-acp-launcher.sh")
  const sh = `#!/bin/sh\nexec "${process.execPath}" "${fixtureScript}" "$@"\n`
  await writeFile(launcherPath, sh, "utf8")
  await chmod(launcherPath, 0o755)
}

async function startRunner(workDir, recordFile) {
  const runner = mod.AcpSessionRunner.create({
    executable: launcherPath,
    cwd: workDir,
    providerProfile: "antigravity",
    mode: "read",
    env: { ...process.env, AB_RECORD_FILE: recordFile },
  })
  await runner.start()
  const sessionInfo = await runner.newSession({ cwd: workDir })
  return { runner, sessionInfo }
}

function attachFirstEventProbe(runner) {
  const state = { active: null }
  const listener = (params, generation) => {
    const current = state.active
    if (!current || current.done) return
    const mapped = mod.mapAcpSessionUpdate(params)
    if (mapped.assistantDelta) {
      current.done = true
      current.firstParsedEventMs = performance.now() - current.startedAt
    }
  }
  runner.on("update", listener)
  return {
    state,
    dispose: () => runner.off("update", listener),
  }
}

async function measuredTurn(pool, entry, sessionInfo, promptText) {
  const { runner } = entry
  const probe = attachFirstEventProbe(runner)
  const turnGen = runner.beginTurn()
  try {
    const startedAt = performance.now()
    probe.state.active = { startedAt, firstParsedEventMs: null, done: false }
    const result = await runner.prompt(sessionInfo.sessionId, promptText, 15_000)
    // Allow microtask tail after prompt resolution to settle before reading.
    await Promise.resolve()
    const elapsed = probe.state.active.firstParsedEventMs
    assert.equal(result.stopReason, "end_turn")
    assert.ok(typeof elapsed === "number" && Number.isFinite(elapsed) && elapsed >= 0, `firstParsedEventMs not observed: ${JSON.stringify(probe.state.active)}`)
    return elapsed
  } finally {
    runner.endTurn(turnGen)
    probe.dispose()
  }
}

function percentile(sorted, ratio) {
  return sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1))]
}

test.before(async () => {
  bundleDir = await mkdtemp(path.join(os.tmpdir(), "ctc-ab-bundle-"))
  fixtureScript = path.join(bundleDir, "ab-acp-fixture.mjs")
  await writeFile(fixtureScript, FIXTURE_SOURCE, "utf8")
  await build({
    stdin: {
      loader: "ts",
      resolveDir: root,
      contents: [
        `export { AcpSessionRunner, mapAcpSessionUpdate } from ${JSON.stringify(abs("src/server/acp-runner.ts"))};`,
        `export { AcpHotPool } from ${JSON.stringify(abs("src/server/runtime/acp-pool.ts"))};`,
        `export { resolveContextBudgetTier, buildThreadContextBlock } from ${JSON.stringify(abs("src/shared/team-context.ts"))};`,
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

test("ACP hot reuse with same taskId + baselineKey has firstParsedEventMs <= 300ms and reuses identical runner/pid", async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), "ctc-ab-hot-"))
  const recordFile = path.join(workDir, "prompts.jsonl")
  await createLauncher(workDir)
  const pool = new mod.AcpHotPool({ idleTtlMs: 120_000 })
  let entry
  try {
    const task = { id: "task-hot-ab-1", providerId: "antigravity" }
    const baselineKey = "baseline-key-ab-fixed"
    const cold = await startRunner(workDir, recordFile)
    const pid = cold.runner.pid()
    assert.ok(Number.isInteger(pid) && pid > 0)
    // Baseline first turn on a fresh session (process already spawned; report for reference).
    const firstTurnMs = await measuredTurn(pool, { runner: cold.runner }, cold.sessionInfo, "cold baseline prompt turn 1")
    pool.release({
      taskId: task.id,
      providerId: task.providerId,
      baselineKey,
      runner: cold.runner,
      sessionId: cold.sessionInfo.sessionId,
      sessionInfo: cold.sessionInfo,
      generation: cold.runner.getGeneration(),
      approvedCache: new Set(),
      lastUsedAt: Date.now(),
    })
    const cachedEntry = pool.acquire({ id: task.id, providerId: task.providerId }, baselineKey, task.providerId)
    assert.ok(cachedEntry, "pool must offer cached entry for identical taskId + baselineKey")
    assert.equal(cachedEntry.runner, cold.runner, "pool returns the exact same runner object")
    pool.release(cachedEntry)

    // Strict scope: different taskId or different baselineKey must NOT reuse.
    assert.equal(pool.acquire({ id: "task-other", providerId: task.providerId }, baselineKey, task.providerId), undefined)
    assert.equal(pool.acquire({ id: task.id, providerId: task.providerId }, `${baselineKey}-changed`, task.providerId), undefined)

    const samples = []
    const hotRunners = []
    for (let i = 0; i < 10; i += 1) {
      entry = pool.acquire({ id: task.id, providerId: task.providerId }, baselineKey, task.providerId)
      assert.ok(entry, `turn ${i + 2} must acquire hot pool entry`)
      hotRunners.push(entry.runner)
      const ms = await measuredTurn(pool, entry, cold.sessionInfo, `hot reuse turn ${i + 2} - please continue`)
      samples.push(ms)
      pool.release(entry)
      entry = undefined
    }
    for (const runner of hotRunners) assert.equal(runner, cold.runner, "every hot turn must reuse the exact same runner instance")
    assert.equal(pool.activePids().length, 1)
    assert.deepEqual(pool.activePids(), [pid], "every hot turn shares one child pid")

    samples.sort((a, b) => a - b)
    const p50 = percentile(samples, 0.5)
    const p95 = percentile(samples, 0.95)
    console.log(`[context-budget-ab] hot reuse same taskId+baselineKey: firstTurn=${firstTurnMs.toFixed(2)}ms, n=10 hot firstParsedEventMs p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms max=${samples.at(-1).toFixed(2)}ms, pid=${pid} (reused ${hotRunners.length}/10)`)
    for (const ms of samples) assert.ok(ms <= 300, `hot firstParsedEventMs ${ms.toFixed(2)}ms must be <= 300ms`)
    assert.ok(p95 <= 300)
  } finally {
    if (entry) pool.release(entry)
    await pool.closeAll(2_000)
    await rm(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined)
  }
})

test("16K vs 32K context tier A/B comparison reports firstParsedEventMs p95, <=20% gate and explicit default recommendation", async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), "ctc-ab-ab-"))
  const recordFile = path.join(workDir, "prompts.jsonl")
  await createLauncher(workDir)
  const tier16 = mod.resolveContextBudgetTier("400k", false)
  const tier32 = mod.resolveContextBudgetTier("400k", true)
  assert.deepEqual([tier16.maxChars, tier16.maxTokens], [16_000, 4_800])
  assert.deepEqual([tier32.maxChars, tier32.maxTokens], [32_000, 9_600])

  // ASCII turns ~2600 chars each; last 16 exceed 32K chars so maxChars is the binding budget.
  const turns = Array.from({ length: 24 }, (_, i) => {
    const prefix = `turn-${String(i).padStart(2, "0")} role-${i % 2}: `
    const unit = `evidence_${String(i).padStart(2, "0")}_abcdefghijklmnop_`
    const filler = unit.repeat(Math.ceil(2700 / unit.length)).slice(0, 2700)
    return {
      turnId: `turn-${i}`,
      threadId: "thread-ab",
      taskId: "task-ab-context",
      role: i % 2 === 0 ? "user" : "assistant",
      providerId: "antigravity",
      content: prefix + filler,
      timestamp: new Date(Date.now() - (24 - i) * 1000).toISOString(),
    }
  })

  const block16 = mod.buildThreadContextBlock(turns, { maxChars: tier16.maxChars, maxTokens: tier16.maxTokens, maxTurns: 16 })
  const block32 = mod.buildThreadContextBlock(turns, { maxChars: tier32.maxChars, maxTokens: tier32.maxTokens, maxTurns: 16 })
  assert.ok(block16.length <= tier16.maxChars, `16K block length ${block16.length} must respect maxChars`)
  assert.ok(block32.length <= tier32.maxChars, `32K block length ${block32.length} must respect maxChars`)
  assert.ok(block32.length > block16.length * 1.6, `32K context block (${block32.length} chars) must be materially larger than 16K (${block16.length} chars)`)

  const prompt16 = `${block16}\n\n请基于上述上下文给出简洁结论 [TIER=16K]。`
  const prompt32 = `${block32}\n\n请基于上述上下文给出简洁结论 [TIER=32K]。`

  const { runner, sessionInfo } = await startRunner(workDir, recordFile)
  try {
    const probe = attachFirstEventProbe(runner)
    const runPrompt = async (promptText) => {
      const turnGen = runner.beginTurn()
      try {
        probe.state.active = { startedAt: performance.now(), firstParsedEventMs: null, done: false }
        await runner.prompt(sessionInfo.sessionId, promptText, 15_000)
        const ms = probe.state.active.firstParsedEventMs
        assert.ok(typeof ms === "number" && Number.isFinite(ms))
        return ms
      } finally {
        runner.endTurn(turnGen)
      }
    }
    try {
      // Warm-up round excluded from p95 statistics.
      await runPrompt(prompt16)
      await runPrompt(prompt32)

      const p16 = []
      const p32 = []
      // Interleave A/B pairs to avoid process warming / GC ordering bias.
      for (let i = 0; i < 20; i += 1) {
        if (i % 2 === 0) {
          p16.push(await runPrompt(prompt16))
          p32.push(await runPrompt(prompt32))
        } else {
          p32.push(await runPrompt(prompt32))
          p16.push(await runPrompt(prompt16))
        }
      }
      p16.sort((a, b) => a - b)
      p32.sort((a, b) => a - b)
      const p95_16 = percentile(p16, 0.95)
      const p95_32 = percentile(p32, 0.95)
      const p50_16 = percentile(p16, 0.5)
      const p50_32 = percentile(p32, 0.5)
      const degradationPct = ((p95_32 - p95_16) / p95_16) * 100
      const withinGate = degradationPct <= 20
      const recommendationCode = withinGate ? "enable_32k_9600" : "cap_16k_4800"
      const recommendationText = withinGate
        ? "建议 400K+ 档默认启用 32K/9600（受控 ACP fixture 下 p95 劣化 <=20%）"
        : "建议 400K+ 档封顶 16K/4800（受控 ACP fixture 下 p95 劣化 >20%）"

      console.log(
        `[context-budget-ab] 16K prompt=${prompt16.length} chars vs 32K prompt=${prompt32.length} chars; ` +
        `16K p50=${p50_16.toFixed(3)}ms p95=${p95_16.toFixed(3)}ms; ` +
        `32K p50=${p50_32.toFixed(3)}ms p95=${p95_32.toFixed(3)}ms; ` +
        `p95 degradation=${degradationPct.toFixed(2)}% (gate <=20%: ${withinGate ? "PASS" : "FAIL"}); ${recommendationText}`,
      )
      console.log("[context-budget-ab] boundary note: fixture measures plugin/stdio/JSON-RPC transport overhead, not external model prefill cost; current src/shared/team-context.ts default allow400k=false and task-execution.ts passes false.")

      assert.equal(p16.length, 20)
      assert.equal(p32.length, 20)
      assert.ok(Number.isFinite(degradationPct))
      assert.equal(withinGate ? "enable_32k_9600" : "cap_16k_4800", recommendationCode)
    } finally {
      probe.dispose()
    }
  } finally {
    await runner.close().catch(() => undefined)
    await rm(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined)
  }
})
