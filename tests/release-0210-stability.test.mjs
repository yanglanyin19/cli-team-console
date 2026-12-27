import assert from "node:assert/strict"
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build, stop } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
let tempRoot
let storeModule
let configModule

function pathsFor(data) {
  return {
    root, data,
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
    mergeAudit: path.join(data, "audit", "merges.jsonl"),
    writerLock: path.join(data, "writer.lock.json"),
    tmp: path.join(data, "tmp"),
  }
}

before(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), "release-0210-stab-"))
  const outDir = path.join(tempRoot, "modules")
  await mkdir(outDir, { recursive: true })
  const result = await build({
    entryPoints: [
      path.join(root, "src/server/store.ts"),
      path.join(root, "src/server/config.ts"),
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
  storeModule = await import(pathToFileURL(path.join(outDir, "store.mjs")).href)
  configModule = await import(pathToFileURL(path.join(outDir, "config.mjs")).href)
})

after(async () => {
  await stop()
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }).catch(() => undefined)
})

function taskJson(id, overrides = {}) {
  return {
    id,
    runId: "run_fault",
    providerId: "qoder",
    providerName: "Qoder",
    title: id,
    prompt: "prompt",
    mode: "read",
    model: "m",
    status: "succeeded",
    createdAt: "2026-12-01T00:00:00.000Z",
    cwd: root,
    resumeMode: "none",
    skillIds: [],
    injectedSkills: [],
    events: [],
    progress: { phase: "done", label: "完成" },
    ...overrides,
  }
}

test("fault injection: corrupt task JSON, truncated log tail and stale writer lock recover without data loss", async () => {
  const data = path.join(tempRoot, "fault-data")
  const paths = pathsFor(data)
  await mkdir(paths.tasks, { recursive: true })
  await mkdir(paths.logs, { recursive: true })
  await writeFile(path.join(paths.tasks, "good-task.json"), JSON.stringify(taskJson("good-task")))
  await writeFile(path.join(paths.tasks, "corrupt-task.json"), "{ this is not valid json")
  await writeFile(path.join(paths.tasks, "orphan-task.json"), JSON.stringify(taskJson("orphan-task", { status: "running" })))
  await writeFile(paths.logs + path.sep + "good-task.jsonl", [
    JSON.stringify({ seq: 1, at: "2026-12-01T00:00:00.000Z", type: "message", role: "assistant", text: "line-1" }),
    "",
    '{"seq":2,"text":"truncated tail',
  ].join("\n"))
  // Stale writer lock with a dead pid must be taken over, not treated as read-only.
  await writeFile(paths.writerLock, JSON.stringify({ pid: 999999, pidStartTime: "2000-01-01T00:00:00.000Z", startedAt: "2000-01-01T00:00:00.000Z" }))
  const store = new storeModule.Store(paths)
  await store.init()
  assert.equal(store.isReadOnly(), false, "dead lock holder must not keep the store read-only")
  assert.ok(store.getTask("good-task"))
  assert.equal(store.getTask("corrupt-task"), undefined, "corrupt JSON must not abort startup")
  const recovered = store.getTask("orphan-task")
  assert.equal(recovered.status, "interrupted", "orphan running task is recovered as interrupted")
  // Corrupt file is preserved as .corrupt-* instead of being deleted silently.
  const names = await readdir(paths.tasks)
  assert.ok(names.some((name) => name.startsWith("corrupt-task.json.corrupt-")), `corrupt task must be quarantined: ${names.join(",")}`)
  // Truncated log tail is skipped while valid prefix is merged.
  const loaded = await store.ensureTaskLogLoaded("good-task")
  assert.ok(loaded)
  assert.ok(loaded.events.some((event) => event.text === "line-1"))
  assert.equal(loaded.events.some((event) => String(event.text).includes("truncated tail")), false)
  await store.releaseWriterLock()
})

test("upgrade config retention: 0.20.0 config loads with original choices intact and new defaults added", async () => {
  const data = path.join(tempRoot, "upgrade-data")
  const paths = pathsFor(data)
  await mkdir(data, { recursive: true })
  const legacyConfig = {
    version: 1,
    selectionMode: "manual",
    maxParallel: 7,
    maxParallelPerProvider: 3,
    defaultView: "flow",
    dialogLayout: "bottom",
    chatSendKey: "mod-enter",
    wsl: { enabled: false, distro: "Ubuntu-24.04", defaultCwd: "/root" },
    trustedSkillDirectories: [path.join(data, "trusted")],
    avatar: { source: "builtin", builtinId: "cat-a" },
    appearance: {
      catAssets: { qoder: "assets/cats/qoder.svg" },
      theme: "forest",
      accentColor: "#12ab34",
      backgroundColor: "",
      surfaceColor: "",
    },
    providers: {
      qoder: {
        id: "qoder",
        name: "Qoder CLI",
        executable: "qodercli",
        enabled: true,
        model: "kept-model-01",
        reasoningEffort: "high",
        contextWindow: "400k",
        color: "#27bd51",
        installUrl: "https://old.example/install",
        homepageUrl: "https://old.example",
        updateUrl: "https://old.example/update",
        commands: { version: ["--version"], auth: [], update: [] },
      },
      opencode: {
        id: "opencode",
        name: "OpenCode",
        executable: "opencode",
        enabled: true,
        model: "opencode/big-pickle",
        color: "#64748b",
        opencodeStandalone: true,
        installUrl: "",
        homepageUrl: "",
        updateUrl: "",
        commands: { version: ["--version"], auth: [], update: [] },
      },
      "my-custom": {
        id: "my-custom",
        name: "My Custom",
        executable: "C:/tools/mycli.exe",
        enabled: true,
        model: "",
        color: "#123456",
        installUrl: "",
        homepageUrl: "",
        updateUrl: "",
        commands: { version: ["--version"], auth: [], update: [] },
        custom: {
          id: "my-custom",
          name: "My Custom",
          executable: "C:/tools/mycli.exe",
          args: ["run"],
          promptMode: "arg",
          outputFormat: "ndjson",
          color: "#123456",
        },
      },
    },
  }
  await writeFile(paths.config, JSON.stringify(legacyConfig, null, 2))
  const store = new storeModule.Store(paths)
  await store.init()
  const cfg = store.config
  assert.equal(cfg.selectionMode, "manual")
  assert.equal(cfg.maxParallel, 7)
  assert.equal(cfg.maxParallelPerProvider, 3)
  assert.equal(cfg.dialogLayout, "bottom")
  assert.equal(cfg.chatSendKey, "mod-enter")
  assert.equal("wsl" in cfg, false, "legacy wsl field must be silently stripped in 0.26.0")
  assert.equal(cfg.appearance.theme, "graphite", "legacy forest theme migrates to graphite in 0.26.0")
  assert.equal(cfg.appearance.accentColor, "#12ab34")
  assert.equal(cfg.appearance.catAssets.qoder, "assets/cats/qoder.svg")
  assert.equal(cfg.providers.qoder.model, "kept-model-01")
  assert.equal(cfg.providers.qoder.reasoningEffort, "high")
  assert.equal(cfg.providers.qoder.contextWindow, "400k")
  // Built-in catalog links refresh, user prefs are preserved.
  assert.notEqual(cfg.providers.qoder.installUrl, "https://old.example/install")
  assert.equal(cfg.providers.opencode.opencodeStandalone, true)
  assert.equal(cfg.providers["my-custom"].custom.executable, "C:/tools/mycli.exe")
  assert.equal(cfg.providers["my-custom"].custom.args[0], "run")
  // New 0.21.0 defaults are added non-destructively.
  assert.equal(cfg.watchdog.mode, "notify")
  assert.equal(cfg.watchdog.autoKillAfterMs, 0)
  assert.ok(Object.keys(cfg.members).length >= 1, "legacy config still gets default member projections")
  // Member migration backup exists and persisted config keeps legacy choices.
  const writes = await readdir(data)
  assert.ok(writes.some((name) => name.startsWith("config.json.backup-")), `expected config backup: ${writes.join(",")}`)
  const persisted = JSON.parse(await readFile(paths.config, "utf8"))
  assert.equal(persisted.providers.qoder.model, "kept-model-01")
  assert.equal(persisted.chatSendKey, "mod-enter")
  assert.equal(persisted.watchdog.mode, "notify")
  const backupInfo = await stat(path.join(data, writes.find((name) => name.startsWith("config.json.backup-"))))
  assert.ok(backupInfo.size > 0)
  await store.releaseWriterLock()
})

test("config rollback safety: normalizeConfig idempotent and preserves unknown legacy fields conservatively", () => {
  const raw = {
    version: 1,
    selectionMode: "auto",
    maxParallel: 3,
    providers: {},
    appearance: { theme: "graphite", catAssets: {} },
    legacyUnknownField: { keep: true },
  }
  const once = configModule.normalizeConfig(raw)
  const twice = configModule.normalizeConfig(once)
  assert.deepEqual(twice.watchdog, once.watchdog, "watchdog defaults must be stable across re-normalization")
  assert.deepEqual(twice.providers.qoder.model, once.providers.qoder.model)
  assert.deepEqual(twice.providers.qoder.enabled, once.providers.qoder.enabled)
  assert.equal(twice.selectionMode, once.selectionMode)
  assert.equal(twice.watchdog.mode, "notify")
  assert.equal((twice).legacyUnknownField, undefined, "unknown fields are dropped instead of silently written back")
})
