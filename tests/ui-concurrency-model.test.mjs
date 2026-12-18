import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, describe, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

let tmpDir
let normalizeSnapshot

function snapshotFixture(overrides = {}) {
  return {
    revision: 1,
    config: { providers: { qoder: { name: "Qoder" } }, maxParallel: 3, ...(overrides.config ?? {}) },
    tasks: overrides.tasks ?? [],
    scheduler: { maxParallel: 3, runningCount: 0, queuedCount: 0, ...(overrides.scheduler ?? {}) },
    ...overrides.rest,
  }
}

before(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), "ui-concurrency-model-"))
  const outfile = path.join(tmpDir, "model.mjs")
  await build({
    entryPoints: [path.join(root, "src/ui/model.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    sourcemap: false,
    loader: { ".svg": "dataurl", ".png": "dataurl", ".webp": "dataurl" },
  })
  normalizeSnapshot = (await import(pathToFileURL(outfile).href)).normalizeSnapshot
})

after(async () => {
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true })
})

describe("global concurrency clamp", () => {
  test("accepts 16 instead of truncating at 8", () => {
    const snapshot = normalizeSnapshot(snapshotFixture({ config: { maxParallel: 16 }, scheduler: { maxParallel: 16 } }))
    assert.equal(snapshot.config.maxParallel, 16)
    assert.equal(snapshot.scheduler.maxParallel, 16)
  })

  test("clamps 99 to the 32 hard cap", () => {
    const snapshot = normalizeSnapshot(snapshotFixture({ config: { maxParallel: 99 }, scheduler: { maxParallel: 99 } }))
    assert.equal(snapshot.config.maxParallel, 32)
    assert.equal(snapshot.scheduler.maxParallel, 32)
  })

  test("falls back to 3 for legacy snapshots without maxParallel", () => {
    const snapshot = normalizeSnapshot(snapshotFixture({ config: { maxParallel: undefined }, scheduler: { maxParallel: undefined } }))
    assert.equal(snapshot.config.maxParallel, 3)
  })
})

describe("per-provider concurrency", () => {
  test("defaults to 2 when the field is absent", () => {
    const snapshot = normalizeSnapshot(snapshotFixture())
    assert.equal(snapshot.config.maxParallelPerProvider, 2)
    assert.equal(snapshot.scheduler.maxParallelPerProvider, 2)
  })

  test("keeps 4 and clamps out-of-range values into 1..16", () => {
    const kept = normalizeSnapshot(
      snapshotFixture({ config: { maxParallelPerProvider: 4 }, scheduler: { maxParallelPerProvider: 4 } }),
    )
    assert.equal(kept.config.maxParallelPerProvider, 4)
    assert.equal(kept.scheduler.maxParallelPerProvider, 4)

    const high = normalizeSnapshot(
      snapshotFixture({ config: { maxParallelPerProvider: 32 }, scheduler: { maxParallelPerProvider: 32 } }),
    )
    assert.equal(high.config.maxParallelPerProvider, 16)
    assert.equal(high.scheduler.maxParallelPerProvider, 16)

    const low = normalizeSnapshot(
      snapshotFixture({ config: { maxParallelPerProvider: 0 }, scheduler: { maxParallelPerProvider: 0 } }),
    )
    assert.equal(low.config.maxParallelPerProvider, 1)
    assert.equal(low.scheduler.maxParallelPerProvider, 1)
  })
})

describe("task instance and write scope", () => {
  test("normalizes instanceNumber, scope paths and cross-modified files", () => {
    const snapshot = normalizeSnapshot(
      snapshotFixture({
        tasks: [
          {
            id: "task_2",
            providerId: "qoder",
            instanceNumber: 2,
            scopePaths: ["src/ui", "src/server"],
            modifiedFiles: ["src/ui/model.ts"],
            crossModifiedFiles: ["src/ui/app.ts", "src/ui/styles.css", "src/shared/types.ts", "docs/a.md"],
          },
        ],
        scheduler: { maxParallelPerProvider: 4, activeByProvider: { qoder: 2 }, readOnlyMode: true, readOnlyReason: "只读模式：拒绝写派发" },
      }),
    )
    const task = snapshot.tasks[0]
    assert.equal(task.instanceNumber, 2)
    assert.deepEqual(task.scopePaths, ["src/ui", "src/server"])
    assert.deepEqual(task.modifiedFiles, ["src/ui/model.ts"])
    assert.deepEqual(task.crossModifiedFiles, [
      "src/ui/app.ts",
      "src/ui/styles.css",
      "src/shared/types.ts",
      "docs/a.md",
    ])
    assert.deepEqual(snapshot.scheduler.activeByProvider, { qoder: 2 })
    assert.equal(snapshot.scheduler.readOnlyMode, true)
    assert.match(snapshot.scheduler.readOnlyReason, /只读模式/)
  })

  test("drops invalid instance numbers and keeps legacy tasks lean", () => {
    const snapshot = normalizeSnapshot(
      snapshotFixture({
        tasks: [
          { id: "task_a", providerId: "qoder", instanceNumber: 0 },
          { id: "task_b", providerId: "qoder", instanceNumber: 1.5 },
        ],
        scheduler: { readOnlyMode: false, activeByProvider: { qoder: -1 } },
      }),
    )
    for (const task of snapshot.tasks) {
      assert.equal(task.instanceNumber, undefined)
      assert.equal(task.scopePaths, undefined)
      assert.equal(task.modifiedFiles, undefined)
      assert.equal(task.crossModifiedFiles, undefined)
    }
    assert.equal(snapshot.scheduler.readOnlyMode, undefined)
    assert.deepEqual(snapshot.scheduler.activeByProvider, { qoder: 0 })
  })
})

describe("flow view source", () => {
  test("no longer clamps the canvas execution mode at 8", async () => {
    const source = await readFile(path.join(root, "src/ui/components/flow.ts"), "utf8")
    assert.equal(source.includes("Math.min(8"), false)
    assert.equal(source.includes("Math.min(32"), true)
  })
})
