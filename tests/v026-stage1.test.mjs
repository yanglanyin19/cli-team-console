/**
 * v0.26.0 — Stage 1 acceptance / regression test (OpenCode / LineSplitter /
 * StoreWriterLock / DirWatcher).
 *
 * The sources are bundled with esbuild into a temp dir so the test exercises
 * the real TypeScript modules (no re-implementation). Node 26 only.
 *
 * Coverage (maps to roadmap-0.26 stage-1 gate):
 *  - OpenCode 2.6.7 captured fixture (success + error frames) +
 *    representative pre-2.6 "wrapped/properties" legacy frames (1.19.x shape)
 *    + AI-SDK `error.name/data.{message,ref,statusCode,isRetryable}` handling:
 *    ref truncated <=64, 500/401/403/429 never mis-classified as retryable/timeout.
 *  - LineSplitter: a 10MB single line with no newline does not OOM, returns
 *    within 1s and is safely truncated to the byte bound.
 *  - StoreWriterLock (real named-pipe mutex across processes): SIGKILL frees the
 *    lock for the parent within 2s; two concurrent children over 50 rounds each
 *    produce zero double-writes; CLI_TEAM_LOCK_BACKEND=legacy still works.
 *  - DirWatcher under CLI_TEAM_STORE_WATCH=poll never mounts fs.watch and
 *    `isDirty(true)` still detects directory changes.
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const fixturePath = path.join(root, "tests/fixtures/protocol/opencode-2.6.7.jsonl")
const holdWorker = path.join(root, "tests/fixtures/lock-hold-worker.mjs")
const contendWorker = path.join(root, "tests/fixtures/lock-contend-worker.mjs")

let temp
let adapters
let cliError
let processMod
let lockMod
let dirWatcherMod
let lockBundlePath

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function bundle(entry, name) {
  const outfile = path.join(temp, name)
  await build({
    entryPoints: [path.join(root, entry)],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    logLevel: "silent",
  })
  return { module: await import(pathToFileURL(outfile).href), outfile }
}

test.before(async () => {
  temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-v026-s1-"))
  adapters = (await bundle("src/server/adapters.ts", "adapters.mjs")).module
  cliError = (await bundle("src/shared/cli-error.ts", "cli-error.mjs")).module
  processMod = (await bundle("src/server/process.ts", "process.mjs")).module
  const lock = await bundle("src/server/store-writer-lock.ts", "lock.mjs")
  lockMod = lock.module
  lockBundlePath = lock.outfile
  dirWatcherMod = (await bundle("src/server/core/dir-watcher.ts", "dir-watcher.mjs")).module
})

test.after(async () => {
  if (temp) await rm(temp, { recursive: true, force: true }).catch(() => undefined)
})

function openCodeProvider() {
  return {
    id: "opencode",
    name: "OpenCode",
    executable: "opencode",
    enabled: true,
    model: "opencode/deepseek-v4.1-flash-free",
    color: "#fff",
    installUrl: "",
    homepageUrl: "",
    updateUrl: "",
    commands: { version: [], auth: [], update: [] },
  }
}

async function fixtureLines() {
  const raw = await readFile(fixturePath, "utf8")
  return raw.split(/\r?\n/).filter((line) => line.trim())
}

// ---------------------------------------------------------------------------
// OpenCode frames
// ---------------------------------------------------------------------------

test("OpenCode 2.6.7 fixture: success frames parse into message/status/usage", async () => {
  const adapter = adapters.adapterFor(openCodeProvider())
  const state = adapters.createParseState()
  const lines = await fixtureLines()
  const successLines = lines.filter((line) => JSON.parse(line).type !== "error")
  const events = []
  for (const line of successLines) events.push(...adapter.parseLine(line, state))
  assert.ok(events.some((event) => event.type === "message" && event.text === "OK"), "captures assistant text 'OK'")
  assert.ok(events.some((event) => event.type === "status"), "captures status frames")
  assert.equal(events.some((event) => event.type === "error"), false, "no error on success frames")
  assert.ok(Array.isArray(state.usageSamples) && state.usageSamples.length >= 1, "records a usage sample from step_finish")
})

test("OpenCode 2.6.7 fixture: captured error frames surface as structured non-retryable CLI errors", async () => {
  const adapter = adapters.adapterFor(openCodeProvider())
  const lines = await fixtureLines()
  const errorLines = lines.filter((line) => JSON.parse(line).type === "error")
  assert.equal(errorLines.length, 2)
  const messages = []
  for (const line of errorLines) {
    const state = adapters.createParseState()
    const events = adapter.parseLine(line, state)
    assert.equal(events[0].type, "error")
    assert.ok(events[0].cliError, "captured error frame must produce a structured cliError")
    assert.equal(events[0].cliError.retryable, false)
    messages.push(events[0].text)
  }
  assert.ok(messages.some((text) => /Invalid model reference/.test(text)))
  assert.ok(messages.some((text) => /Variant unavailable/.test(text)))
})

test("OpenCode 1.19.x legacy frames: wrapped/properties envelopes still parse without throwing", async () => {
  // 1.19.x emitted older envelopes than 2.6.7: text/result sometimes flat at the
  // top level and errors/step data wrapped under `properties` (2.6.7 moved these
  // into `part`). The adapter must stay backward-compatible with both.
  const adapter = adapters.adapterFor(openCodeProvider())
  const state = adapters.createParseState()
  const legacyFrames = [
    { type: "text", text: "旧版：模型可用" },
    { type: "step_finish", properties: { tokens: { input: 100, output: 5, cache: { read: 10, write: 0 } } } },
    { type: "result", result: "旧版结果完成" },
    { type: "session.error", properties: { error: { name: "APIError", data: { message: "旧版上游 503", statusCode: 503 } } } },
  ]
  const collected = []
  for (const frame of legacyFrames) collected.push(...adapter.parseLine(JSON.stringify(frame), state))

  assert.ok(collected.some((event) => event.type === "message" && /旧版：模型可用/.test(event.text)), "flat text frame")
  assert.ok(collected.some((event) => event.type === "result" && /旧版结果完成/.test(event.text)), "flat result frame")
  const errEvent = collected.find((event) => event.type === "error")
  assert.ok(errEvent && errEvent.cliError, "properties-wrapped session.error still yields a structured cliError")
  assert.equal(errEvent.cliError.category, "unknown", "upstream 503 is a server failure, not a timeout")
  assert.equal(errEvent.cliError.retryable, false)
  assert.ok(state.usageSamples.length >= 1, "properties-wrapped step_finish still records usage")
})

test("AI-SDK error.name/data is whitelisted; 401/403/429/500 are neither timeout nor retryable", () => {
  const cases = [
    { statusCode: 401, name: "ProviderAuthError", category: "auth" },
    { statusCode: 403, name: "ProviderAuthError", category: "auth" },
    { statusCode: 429, name: "APIError", category: "quota_exhausted" },
    { statusCode: 500, name: "APIError", category: "unknown" },
    { statusCode: 503, name: "APIError", category: "unknown" },
  ]
  for (const item of cases) {
    const parsed = cliError.parseCliInvocationError({
      type: "error",
      error: { name: item.name, data: { message: `boom ${item.statusCode}`, ref: "req_redacted_0001", statusCode: item.statusCode } },
    })
    assert.ok(parsed, `status ${item.statusCode} must parse`)
    assert.equal(parsed.httpStatus, item.statusCode)
    assert.equal(parsed.category, item.category, `status ${item.statusCode} → ${item.category}`)
    assert.equal(parsed.retryable, false, `status ${item.statusCode} must never be retryable`)
    assert.notEqual(parsed.category, "timeout", `status ${item.statusCode} must not be classified as timeout`)
    assert.match(parsed.rawSummary, /ref=req_redacted_0001/)
  }
})

test("AI-SDK data.isRetryable=true can never promote a 5xx into an automatic retry", () => {
  const parsed = cliError.parseCliInvocationError({
    type: "error",
    error: { name: "APIError", data: { message: "Gateway Timeout", statusCode: 503, isRetryable: true } },
  })
  assert.ok(parsed)
  assert.equal(parsed.category, "unknown")
  assert.equal(parsed.retryable, false, "upstream isRetryable is auxiliary only, never an auto-retry trigger")
})

test("AI-SDK error.data.ref is hard-truncated to <=64 chars in rawSummary", () => {
  const longRef = "r".repeat(200)
  const parsed = cliError.parseCliInvocationError({
    type: "error",
    error: { name: "APIError", data: { message: "boom", ref: longRef, statusCode: 500 } },
  })
  assert.ok(parsed)
  const match = /ref=(r+)/.exec(parsed.rawSummary)
  assert.ok(match, "rawSummary keeps a truncated ref")
  assert.ok(match[1].replace(/…/g, "").length <= 64, "ref must be truncated to <=64 chars")
})

// ---------------------------------------------------------------------------
// LineSplitter
// ---------------------------------------------------------------------------

test("LineSplitter: a 10MB single line with no newline does not OOM and is bounded in <1s", () => {
  const splitter = new processMod.LineSplitter(256 * 1024)
  const big = "a".repeat(10 * 1024 * 1024) // 10 MB, no "\n"
  const started = performance.now()
  const complete = splitter.push(big)
  const flushed = splitter.flush()
  const elapsed = performance.now() - started
  assert.ok(elapsed < 1000, `10MB no-newline processing took ${elapsed.toFixed(1)}ms (must be < 1000ms)`)
  assert.equal(complete.length, 0, "no newline → no complete line")
  assert.equal(flushed.length, 0, "oversized line must be dropped, not buffered")
  assert.ok(Buffer.byteLength([...complete, ...flushed].join(""), "utf8") <= 256 * 1024, "never emits more than the byte bound")
  // The splitter recovers cleanly for the next line.
  assert.deepEqual(splitter.push("after\n"), ["after"])
})

test("LineSplitter: an overlong newline-terminated line is truncated to the byte bound", () => {
  const max = 256 * 1024
  const splitter = new processMod.LineSplitter(max)
  const lines = splitter.push(`${"a".repeat(10 * 1024 * 1024)}\n`)
  assert.equal(lines.length, 1, "one newline-terminated line is emitted")
  assert.ok(Buffer.byteLength(lines[0], "utf8") <= max, "emitted line is truncated to <= maxBytes")
  assert.ok(lines[0].length > 0, "truncation keeps a non-empty prefix")
})

// ---------------------------------------------------------------------------
// StoreWriterLock (real cross-process named-pipe mutex)
// ---------------------------------------------------------------------------

async function waitForFile(file, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const info = await stat(file)
      if (info.size > 0) return true
    } catch {
      /* not there yet */
    }
    await sleep(20)
  }
  return false
}

function spawnHoldWorker(lockFile, readyFile, backend) {
  return spawn(process.execPath, [holdWorker, lockBundlePath, lockFile, readyFile], {
    env: { ...process.env, CLI_TEAM_LOCK_BACKEND: backend },
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  })
}

async function runSigkillRelease(backend) {
  const dir = path.join(temp, `lock-kill-${backend || "pipe"}`)
  await mkdir(dir, { recursive: true })
  const lockFile = path.join(dir, "writer.lock.json")
  const readyFile = path.join(dir, "ready.txt")
  const child = spawnHoldWorker(lockFile, readyFile, backend)
  let stderr = ""
  child.stderr?.on("data", (chunk) => { stderr += chunk })
  try {
    assert.ok(await waitForFile(readyFile, 15_000), `child never acquired the lock (stderr: ${stderr})`)

    const parent = new lockMod.StoreWriterLock(lockFile)
    const blocked = await parent.acquire()
    assert.equal(blocked.readOnly, true, "parent must be read-only while the child holds the lock")

    child.kill("SIGKILL")
    const killAt = Date.now()
    let acquired = false
    while (Date.now() - killAt < 2000) {
      const result = await parent.acquire()
      if (!result.readOnly && parent.holdsWriterLock) {
        acquired = true
        break
      }
      await sleep(40)
    }
    const elapsed = Date.now() - killAt
    assert.ok(acquired, `parent did not re-acquire the lock within 2s after SIGKILL (waited ${elapsed}ms)`)
    assert.ok(elapsed <= 2000, `re-acquire took ${elapsed}ms (>2000ms)`)
    await parent.release()
  } finally {
    try { child.kill("SIGKILL") } catch { /* already gone */ }
  }
}

test("StoreWriterLock: SIGKILL releases the named-pipe lock for the parent within 2s", { timeout: 30_000 }, async () => {
  await runSigkillRelease("")
})

test("StoreWriterLock: CLI_TEAM_LOCK_BACKEND=legacy fallback acquires and recovers after SIGKILL", { timeout: 30_000 }, async () => {
  const prev = process.env.CLI_TEAM_LOCK_BACKEND
  process.env.CLI_TEAM_LOCK_BACKEND = "legacy"
  try {
    await runSigkillRelease("legacy")
  } finally {
    if (prev === undefined) delete process.env.CLI_TEAM_LOCK_BACKEND
    else process.env.CLI_TEAM_LOCK_BACKEND = prev
  }
})

test("StoreWriterLock: two concurrent children, 50 rounds each, produce zero double-writes", { timeout: 180_000 }, async () => {
  const dir = path.join(temp, "lock-contend")
  await mkdir(dir, { recursive: true })
  const lockFile = path.join(dir, "writer.lock.json")
  const seqFile = path.join(dir, "seq.txt")
  const logA = path.join(dir, "log-a.txt")
  const logB = path.join(dir, "log-b.txt")
  await writeFile(seqFile, "0", "utf8")
  await writeFile(logA, "", "utf8")
  await writeFile(logB, "", "utf8")

  const rounds = 50
  const spawnContend = (logFile, id) =>
    spawn(process.execPath, [contendWorker, lockBundlePath, lockFile, seqFile, logFile, String(rounds), id], {
      env: { ...process.env, CLI_TEAM_LOCK_BACKEND: "" },
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    })

  const children = [spawnContend(logA, "A"), spawnContend(logB, "B")]
  const codes = await Promise.all(
    children.map(
      (child) =>
        new Promise((resolve) => {
          let stderr = ""
          child.stderr?.on("data", (chunk) => { stderr += chunk })
          child.on("exit", (code) => resolve({ code, stderr }))
        }),
    ),
  )
  for (const entry of codes) assert.equal(entry.code, 0, `contend worker exited ${entry.code}: ${entry.stderr}`)

  const parse = (text) =>
    text
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [id, readSeq, writeSeq] = line.trim().split(/\s+/)
        return { id, read: Number(readSeq), write: Number(writeSeq) }
      })
  const rows = [...parse(await readFile(logA, "utf8")), ...parse(await readFile(logB, "utf8"))]
  assert.equal(rows.length, rounds * 2, "exactly rounds*2 critical sections were recorded")

  // Zero double-write ⇒ every read value 0..(rounds*2-1) is unique, and each
  // round increments by exactly one. An overlap would duplicate a read value.
  const reads = rows.map((row) => row.read).sort((a, b) => a - b)
  const expected = Array.from({ length: rounds * 2 }, (_, index) => index)
  assert.deepEqual(reads, expected, "every critical section observed a unique, gapless sequence value (no double-write)")
  for (const row of rows) assert.equal(row.write, row.read + 1, "each critical section writes read+1")

  const finalSeq = Number((await readFile(seqFile, "utf8")).trim())
  assert.equal(finalSeq, rounds * 2, "final sequence equals the total number of critical sections")
})

// ---------------------------------------------------------------------------
// DirWatcher (poll mode)
// ---------------------------------------------------------------------------

test("DirWatcher: CLI_TEAM_STORE_WATCH=poll skips fs.watch and isDirty(true) detects changes", { timeout: 20_000 }, async () => {
  const prev = process.env.CLI_TEAM_STORE_WATCH
  process.env.CLI_TEAM_STORE_WATCH = "poll"
  const dir = path.join(temp, "watch-poll")
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, "seed.txt"), "seed", "utf8")
  const watcher = new dirWatcherMod.DirWatcher({ dir, pollIntervalMs: 60, debounceMs: 10 })
  try {
    await sleep(150) // let initialize() capture the baseline stamp
    assert.equal(watcher.isWatching(), false, "poll mode must not mount fs.watch")

    const before = await watcher.isDirty(true)
    assert.equal(before, false, "no change yet")

    await writeFile(path.join(dir, "added.txt"), "changed", "utf8")
    const after = await watcher.isDirty(true)
    assert.equal(after, true, "isDirty(true) must detect the directory change under poll mode")
  } finally {
    watcher.close()
    if (prev === undefined) delete process.env.CLI_TEAM_STORE_WATCH
    else process.env.CLI_TEAM_STORE_WATCH = prev
  }
})
