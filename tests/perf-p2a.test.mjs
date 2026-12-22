/**
 * Phase 2 A narrow performance/architecture tests.
 *
 * Covers:
 *  - V8 compile-cache enablement safety (index.ts) and removal of the 60ms
 *    artificial preload delay;
 *  - core.ts read-only `team_snapshot` never blocks on a pending `roots/list`;
 *  - OpenCodeDaemonPool reuse / idle reaping / LRU eviction / startup failure
 *    fallback / shutdown cleanup (local mock HTTP child, zero external network);
 *  - WorktreeWarmPool detached preparation, claim-on-branch in isolation, main
 *    worktree untouched, and shutdown cleanup (real temporary Git repo).
 *
 * Modules are bundled from src with esbuild so the tests exercise the real
 * implementations, matching the phase1a-hotpath pattern.
 */
import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, describe, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build, stop } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

let tmpRoot
let daemonModule
let worktreePoolModule
let coreModule
let coreDataDir

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate, timeoutMs = 5000, label = "condition") {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(25)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function git(cwd, args, timeout = 30_000) {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? (error?.message ?? "")) })
    })
  })
}

/** Inline mock `opencode serve` HTTP child (loopback only, zero external network). */
function mockDaemonCode(port) {
  return [
    'import http from "node:http";',
    `const port = ${Number(port)};`,
    'const server = http.createServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, pid: process.pid })); });',
    'server.listen(port, "127.0.0.1", () => {});',
    'const stop = () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 500).unref(); };',
    'process.on("SIGTERM", stop); process.on("SIGINT", stop);',
  ].join("\n")
}

/** Mock spawn: real local node child serving HTTP on the pool-provided port. */
function makeMockSpawn() {
  const spawned = []
  const spawnFn = (executable, args, context) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", mockDaemonCode(context.port)], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    child.__args = args
    child.__exited = false
    child.on("exit", () => {
      child.__exited = true
    })
    spawned.push(child)
    return child
  }
  return { spawnFn, spawned }
}

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), "perf-p2a-"))
  const outDir = path.join(tmpRoot, "modules")
  await mkdir(outDir, { recursive: true })
  const result = await build({
    entryPoints: [
      path.join(root, "src/server/opencode-daemon.ts"),
      path.join(root, "src/server/worktree-pool.ts"),
      path.join(root, "src/server/core.ts"),
    ],
    outdir: outDir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    write: false,
  })
  for (const file of result.outputFiles) await writeFile(file.path, file.contents)
  daemonModule = await import(pathToFileURL(path.join(outDir, "opencode-daemon.mjs")).href)
  worktreePoolModule = await import(pathToFileURL(path.join(outDir, "worktree-pool.mjs")).href)

  // Set up the core data dir BEFORE importing core so freezeDataDirInfo latches it.
  coreDataDir = path.join(tmpRoot, "core-data")
  await mkdir(path.join(coreDataDir, "tasks"), { recursive: true })
  await writeFile(
    path.join(coreDataDir, "config.json"),
    JSON.stringify({ version: 1, providers: {}, members: {}, selectionMode: "auto", maxParallel: 3 }),
  )
  process.env.CLI_TEAM_DATA_DIR = coreDataDir
  coreModule = await import(pathToFileURL(path.join(outDir, "core.mjs")).href)
  await stop()
})

after(async () => {
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }).catch(() => undefined)
})

describe("V8 compile cache + cold-start path", () => {
  test("index.ts enables a guarded V8 compile cache and preserves the emptySnapshot preload window", async () => {
    const source = await readFile(path.join(root, "src", "server", "index.ts"), "utf8")
    assert.match(source, /import \* as nodeModule from "node:module"/, "must statically import node:module")
    assert.match(source, /typeof nodeModule\.enableCompileCache === "function"/, "must feature-detect enableCompileCache")
    assert.match(source, /enableCompileCache\(path\.join\(entryPaths\.tmp, "v8-cache"\)\)/, "must cache under entryPaths.tmp/v8-cache")
    assert.match(source, /CLI_TEAM_DISABLE_COMPILE_CACHE/, "must honor the disable env")
    assert.match(source, /setTimeout\(\(\) => void loadCore\(\), 60\)/, "must leave the cold emptySnapshot window open before eager core.js parse")
  })

  test("compile-cache guard degrades safely when the API is missing or throws", async () => {
    // Directly exercise the guard shape used in index.ts: a missing API and a
    // throwing API must both be swallowed rather than crashing startup.
    const guard = (mod, dir) => {
      try {
        if (typeof mod.enableCompileCache === "function") mod.enableCompileCache(dir)
      } catch {
        // swallowed by design
      }
    }
    const osModule = await import("node:os")
    const dir = path.join(osModule.tmpdir ? osModule.tmpdir() : tmpRoot, "p2a-cc-guard")
    assert.doesNotThrow(() => guard({}, dir), "missing enableCompileCache must not throw")
    assert.doesNotThrow(
      () =>
        guard(
          {
            enableCompileCache: () => {
              throw new Error("boom")
            },
          },
          dir,
        ),
      "a throwing enableCompileCache must be swallowed",
    )
    // And the real Node API accepts a temp dir without throwing.
    const nodeModule = await import("node:module")
    if (typeof nodeModule.enableCompileCache === "function") {
      assert.doesNotThrow(() => nodeModule.enableCompileCache(dir))
    }
  })
})

describe("core read-only roots hot path", () => {
  test("team_snapshot does not block on a pending roots/list", async () => {
    const rootsSent = []
    const writeMessage = (message) => {
      if (message && message.method === "roots/list") rootsSent.push(message)
      // Deliberately never respond: models a host that leaves roots/list pending.
    }
    const api = coreModule.createCore({
      standaloneMode: false,
      serverVersion: "test",
      writeMessage,
      getBroadcaster: () => null,
      timings: { processStartAt: 0 },
    })
    try {
      await api.bootstrap()
      api.setRootsSupported(true)
      api.onInitialized()
      assert.ok(rootsSent.length >= 1, "onInitialized must trigger a roots/list request")
      const started = performance.now()
      const result = await api.callToolWithMeta("team_snapshot", {}, {})
      const elapsed = performance.now() - started
      assert.ok(result, "team_snapshot resolves to a result")
      assert.ok(
        result.structuredContent !== undefined || Array.isArray(result.content),
        "team_snapshot returns snapshot content",
      )
      assert.ok(
        elapsed < 1000,
        `read-only team_snapshot must not wait for roots/list (took ${elapsed.toFixed(0)}ms, roots timeout is 1500ms)`,
      )
    } finally {
      await api.shutdown("test").catch(() => undefined)
    }
  })
})

describe("OpenCodeDaemonPool", () => {
  test("reuses a warm daemon for the same workspace and never binds 0.0.0.0", async () => {
    const cwd = await mkdtemp(path.join(tmpRoot, "ws-reuse-"))
    const { spawnFn, spawned } = makeMockSpawn()
    const pool = new daemonModule.OpenCodeDaemonPool({ spawnFn, startupTimeoutMs: 8000, idleTimeoutMs: 60_000, maxDaemons: 2 })
    try {
      const first = await pool.acquire(cwd)
      assert.ok(first, "first acquire returns a lease")
      assert.equal(first.reused, false)
      assert.match(first.url, /^http:\/\/127\.0\.0\.1:\d+$/, "url must be loopback with a port")
      assert.ok(spawned[0].__args.includes("serve"), "launches `opencode serve`")
      assert.ok(spawned[0].__args.includes("--hostname"), "passes --hostname")
      assert.ok(spawned[0].__args.includes("127.0.0.1"), "binds 127.0.0.1")
      assert.ok(!spawned[0].__args.includes("0.0.0.0"), "must never bind 0.0.0.0")
      pool.release(cwd)

      const second = await pool.acquire(cwd)
      assert.ok(second, "second acquire returns a lease")
      assert.equal(second.reused, true, "warm daemon is reused")
      assert.equal(second.url, first.url, "same daemon url")
      assert.equal(spawned.length, 1, "reuse must not spawn a second daemon")
      pool.release(cwd)
    } finally {
      await pool.shutdown()
    }
  })

  test("reaps an idle daemon after the TTL and respawns on demand", async () => {
    const cwd = await mkdtemp(path.join(tmpRoot, "ws-idle-"))
    const { spawnFn, spawned } = makeMockSpawn()
    const pool = new daemonModule.OpenCodeDaemonPool({ spawnFn, startupTimeoutMs: 8000, idleTimeoutMs: 120, maxDaemons: 2 })
    try {
      const first = await pool.acquire(cwd)
      assert.ok(first)
      pool.release(cwd)
      await waitFor(() => spawned[0].__exited, 8000, "idle daemon to be reaped")
      assert.equal(pool.stats().size, 0, "idle slot removed from the pool")

      const second = await pool.acquire(cwd)
      assert.ok(second)
      assert.equal(second.reused, false, "a new daemon is spawned after idle reap")
      assert.equal(spawned.length, 2, "exactly one fresh spawn")
      pool.release(cwd)
    } finally {
      await pool.shutdown()
    }
  })

  test("evicts the LRU idle daemon when maxDaemons is reached", async () => {
    const wsA = await mkdtemp(path.join(tmpRoot, "ws-a-"))
    const wsB = await mkdtemp(path.join(tmpRoot, "ws-b-"))
    const { spawnFn, spawned } = makeMockSpawn()
    const pool = new daemonModule.OpenCodeDaemonPool({ spawnFn, startupTimeoutMs: 8000, idleTimeoutMs: 60_000, maxDaemons: 1 })
    try {
      const a = await pool.acquire(wsA)
      assert.ok(a)
      pool.release(wsA) // A is now idle

      const b = await pool.acquire(wsB) // capacity 1 → evict idle A
      assert.ok(b)
      assert.equal(b.reused, false)
      assert.equal(spawned.length, 2, "a second daemon is spawned for the second workspace")
      await waitFor(() => spawned[0].__exited, 8000, "evicted idle daemon to be killed")
      assert.equal(pool.stats().size, 1, "only the new daemon remains")
      pool.release(wsB)
    } finally {
      await pool.shutdown()
    }
  })

  test("returns a fallbackReason instead of throwing when the daemon cannot start", async () => {
    const cwd = await mkdtemp(path.join(tmpRoot, "ws-fail-"))
    const spawnFn = () =>
      spawn(process.execPath, ["-e", "process.exit(1)"], {
        stdio: ["ignore", "ignore", "ignore"],
        windowsHide: true,
      })
    const pool = new daemonModule.OpenCodeDaemonPool({ spawnFn, startupTimeoutMs: 2000, idleTimeoutMs: 60_000, maxDaemons: 1 })
    try {
      const lease = await pool.acquire(cwd)
      assert.ok(lease, "acquire resolves (never throws a fatal error)")
      assert.equal(lease.url, "", "no url on failure")
      assert.ok(lease.fallbackReason && lease.fallbackReason.length > 0, "fallbackReason is provided")
      assert.equal(pool.stats().size, 0, "failed daemon is not retained")
    } finally {
      await pool.shutdown()
    }
  })

  test("shutdown kills every daemon and rejects further acquires", async () => {
    const wsA = await mkdtemp(path.join(tmpRoot, "ws-sd-a-"))
    const wsB = await mkdtemp(path.join(tmpRoot, "ws-sd-b-"))
    const { spawnFn, spawned } = makeMockSpawn()
    const pool = new daemonModule.OpenCodeDaemonPool({ spawnFn, startupTimeoutMs: 8000, idleTimeoutMs: 60_000, maxDaemons: 2 })
    const a = await pool.acquire(wsA)
    const b = await pool.acquire(wsB)
    assert.ok(a && b)
    assert.equal(pool.stats().size, 2)

    await pool.shutdown()
    await waitFor(() => spawned.every((child) => child.__exited), 8000, "all daemons to be killed")
    assert.equal(pool.stats().size, 0)
    const afterClosed = await pool.acquire(wsA)
    assert.equal(afterClosed, null, "acquire after shutdown returns null")
  })
})

describe("WorktreeWarmPool", () => {
  test("prepares a detached worktree, claims a branch in isolation, leaves the main worktree untouched, and cleans up on shutdown", async () => {
    const repo = await mkdtemp(path.join(tmpRoot, "warm-repo-"))
    let r = await git(repo, ["-c", "init.defaultBranch=main", "init"])
    assert.equal(r.code, 0, r.stderr)
    await writeFile(path.join(repo, "README.md"), "hello\n")
    r = await git(repo, ["add", "."])
    assert.equal(r.code, 0, r.stderr)
    r = await git(repo, ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "init"])
    assert.equal(r.code, 0, r.stderr)

    const headBefore = (await git(repo, ["rev-parse", "HEAD"])).stdout.trim()
    const branchBefore = (await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim()

    const pool = new worktreePoolModule.WorktreeWarmPool({ baseDir: path.join(tmpRoot, "warm-slots") })
    let claim = null
    try {
      await pool.warm(repo)
      const prepared = pool.debugState(repo)
      assert.equal(prepared.ready, 1, "one detached worktree is prepared")
      assert.equal(prepared.slots.length, 1)
      assert.ok(existsSync(prepared.slots[0]), "prepared slot dir exists")
      const slotBranch = (await git(prepared.slots[0], ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim()
      assert.equal(slotBranch, "HEAD", "prepared worktree is detached")

      claim = await pool.claim(repo, "cli-team/task-warm")
      assert.ok(claim, "claim returns a worktree")
      assert.equal(claim.branch, "cli-team/task-warm")
      assert.ok(existsSync(claim.worktreePath), "claimed worktree dir exists")
      const claimedBranch = (await git(claim.worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim()
      assert.equal(claimedBranch, "cli-team/task-warm", "claimed worktree is on the target branch")

      await pool.waitForReplenish(repo)
      await waitFor(() => pool.debugState(repo).ready === 1, 8000, "a replacement warm slot")

      // Main working tree must be completely untouched.
      const headAfter = (await git(repo, ["rev-parse", "HEAD"])).stdout.trim()
      const branchAfter = (await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim()
      const statusAfter = (await git(repo, ["status", "--porcelain"])).stdout.trim()
      assert.equal(headAfter, headBefore, "main HEAD unchanged")
      assert.equal(branchAfter, branchBefore, "main branch unchanged")
      assert.equal(statusAfter, "", "main working tree is clean")

      const unusedSlots = pool.debugState(repo).slots.slice()
      await pool.shutdown()
      for (const dir of unusedSlots) {
        assert.equal(existsSync(dir), false, "unused warm slot dir removed on shutdown")
      }
      assert.ok(existsSync(claim.worktreePath), "claimed worktree is not deleted by pool.shutdown()")
    } finally {
      await pool.shutdown().catch(() => undefined)
      if (claim) await git(repo, ["worktree", "remove", "--force", claim.worktreePath]).catch(() => undefined)
    }
  })
})
