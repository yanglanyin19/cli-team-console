/** Isolated mock cold-probe performance fixture; no warmup/cache reuse. */
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build, stop } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const temp = await mkdtemp(path.join(os.tmpdir(), "phase1a-health-perf-"))

function p95(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)]
}

async function loadModule(entry, name) {
  const outDir = path.join(temp, "modules")
  await mkdir(outDir, { recursive: true })
  const result = await build({
    entryPoints: [path.join(root, entry)],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    write: false,
  })
  const file = path.join(outDir, `${name}.mjs`)
  await writeFile(file, result.outputFiles[0].contents)
  return import(pathToFileURL(file).href)
}

try {
  process.env.CLI_TEAM_HEALTH_PROBE_CACHE = "1"
  const { Store } = await loadModule("src/server/store.ts", "store")
  const { HealthService } = await loadModule("src/server/health.ts", "health")
  await stop()
  const data = path.join(temp, "data")
  const timingDir = path.join(temp, "timing")
  await mkdir(timingDir, { recursive: true })
  process.env.PHASE1A_FAKE_TIMING_DIR = timingDir
  const paths = {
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
  const store = new Store(paths)
  await store.init()
  const script = path.join(root, "tests", "fixtures", "phase1a-fake-cli.mjs")
  store.config.providers.fake = {
    id: "fake",
    name: "Fake",
    executable: process.execPath,
    enabled: true,
    model: "",
    color: "#123456",
    commands: {
      version: [process.execPath, script, "version"],
      auth: [process.execPath, script, "auth"],
      quota: [],
      install: [],
      update: [],
      checkUpdate: [],
      models: [],
    },
  }
  const service = new HealthService(store)
  const samples = []
  const sources = []
  const spawnToScriptMs = []
  const scriptToDoneMs = []
  for (let index = 0; index < 30; index += 1) {
    const startedWall = Date.now()
    const started = performance.now()
    const result = await service.probeProvider("fake", { force: true, fresh: true })
    const endedWall = Date.now()
    samples.push(performance.now() - started)
    sources.push(result.source ?? "unspecified")
    let versionStart
    let authStart
    try {
      versionStart = Number(await readFile(path.join(timingDir, "version.start"), "utf8"))
      authStart = Number(await readFile(path.join(timingDir, "auth.start"), "utf8"))
    } catch (error) {
      throw new Error(`missing fake timing files; probe=${JSON.stringify(result)}; ${String(error)}`)
    }
    spawnToScriptMs.push({ version: versionStart - startedWall, auth: authStart - startedWall })
    scriptToDoneMs.push(endedWall - Math.max(versionStart, authStart))
    await unlink(path.join(timingDir, "version.start"))
    await unlink(path.join(timingDir, "auth.start"))
  }
  const sourceCounts = sources.reduce((counts, source) => {
    counts[source] = (counts[source] ?? 0) + 1
    return counts
  }, {})
  process.stdout.write(`${JSON.stringify({
    samples: samples.length,
    p95: p95(samples),
    sourceCounts,
    coldProbeSamplesMs: samples,
    spawnToScriptMs: {
      version: { p50: [...spawnToScriptMs.map((item) => item.version)].sort((a,b)=>a-b)[15], p95: p95(spawnToScriptMs.map((item) => item.version)), samples: spawnToScriptMs.map((item) => item.version) },
      auth: { p50: [...spawnToScriptMs.map((item) => item.auth)].sort((a,b)=>a-b)[15], p95: p95(spawnToScriptMs.map((item) => item.auth)), samples: spawnToScriptMs.map((item) => item.auth) },
    },
    scriptToDoneMs: { p50: [...scriptToDoneMs].sort((a,b)=>a-b)[15], p95: p95(scriptToDoneMs), samples: scriptToDoneMs },
    host: { cpus: os.cpus().length, loadavg: os.loadavg(), pid: process.pid, ppid: process.ppid, resourceUsage: process.resourceUsage() },
    cachePolicy: "force+fresh; no warmup; no 15s/inflight reuse",
  })}\n`)
  await store.releaseWriterLock().catch(() => undefined)
} finally {
  await rm(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
}
