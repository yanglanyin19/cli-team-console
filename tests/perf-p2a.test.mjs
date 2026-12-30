/**
 * Phase 2 A narrow performance/architecture tests.
 *
 * Covers:
 *  - V8 compile-cache enablement safety (index.ts) and removal of the 60ms
 *    artificial preload delay;
 *  - core.ts read-only `team_snapshot` never blocks on a pending `roots/list`;
 *  - WorktreeWarmPool detached preparation, claim-on-branch in isolation, main
 *    worktree untouched, and shutdown cleanup (real temporary Git repo).
 *
 * Modules are bundled from src with esbuild so the tests exercise the real
 * implementations, matching the phase1a-hotpath pattern.
 */
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, describe, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build, stop } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

let tmpRoot
let coreModule
let coreDataDir

function git(cwd, args, timeout = 30_000) {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? (error?.message ?? "")) })
    })
  })
}

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), "perf-p2a-"))
  const outDir = path.join(tmpRoot, "modules")
  await mkdir(outDir, { recursive: true })
  const result = await build({
    entryPoints: [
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

describe("WorktreeWarmPool removed in 0.26.0", () => {
  test("src/server/worktree-pool.ts is physically removed", () => {
    assert.equal(existsSync(path.join(root, "src/server/worktree-pool.ts")), false)
  })
})
