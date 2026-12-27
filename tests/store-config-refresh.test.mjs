import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

async function loadStore() {
  const temp = await mkdtemp(path.join(os.tmpdir(), "store-config-refresh-module-"))
  const result = await build({
    entryPoints: [path.join(root, "src/server/store.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    write: false,
  })
  const modulePath = path.join(temp, "store.mjs")
  await writeFile(modulePath, result.outputFiles[0].contents)
  const { Store } = await import(pathToFileURL(modulePath).href)
  return { Store, cleanup: () => rm(temp, { recursive: true, force: true }) }
}

function pathsFor(data) {
  return {
    root,
    data,
    config: path.join(data, "config.json"),
    runs: path.join(data, "runs.json"),
    health: path.join(data, "health.json"),
    modelsCache: path.join(data, "models-cache.json"),
    tasks: path.join(data, "tasks"),
    logs: path.join(data, "logs"),
    worktrees: path.join(data, "worktrees"),
    bundles: path.join(data, "bundles"),
    assets: path.join(data, "assets"),
    avatars: path.join(data, "avatars"),
    auditDir: path.join(data, "audit"),
    approvalAudit: path.join(data, "audit", "approvals.jsonl"),
    writerLock: path.join(data, "writer.lock.json"),
    tmp: path.join(data, "tmp"),
  }
}

test("reader reloads a config replaced while Store.init is still loading tasks", async (t) => {
  const { Store, cleanup } = await loadStore()
  t.after(cleanup)
  const temp = await mkdtemp(path.join(os.tmpdir(), "store-config-refresh-"))
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }))
  const paths = pathsFor(path.join(temp, "data"))

  const writer = new Store(paths)
  await writer.init()
  t.after(() => writer.releaseWriterLock())

  let pausedResolve
  const paused = new Promise((resolve) => { pausedResolve = resolve })
  let releaseResolve
  const release = new Promise((resolve) => { releaseResolve = resolve })
  class PausedStore extends Store {
    async loadTasks() {
      pausedResolve()
      await release
      return super.loadTasks()
    }
  }

  const reader = new PausedStore(paths)
  t.after(() => reader.releaseWriterLock())
  const readerInit = reader.init()
  await paused

  const config = writer.getConfig()
  config.providers.cross = {
    id: "cross",
    name: "Cross CLI",
    executable: process.execPath,
    enabled: true,
    model: "model-from-ui",
    color: "#123456",
    custom: {
      id: "cross",
      name: "Cross CLI",
      executable: process.execPath,
      args: [],
      promptMode: "arg",
      outputFormat: "ndjson",
      color: "#123456",
    },
  }
  await writer.setConfig(config)
  releaseResolve()
  await readerInit

  // The reader read config.json before the writer replaced it; init() must not
  // stamp the newer mtime onto that stale in-memory config.
  assert.equal(reader.getConfig().providers.cross, undefined)
  await reader.refreshFromDisk(true)
  assert.equal(reader.getConfig().providers.cross?.model, "model-from-ui")
})
