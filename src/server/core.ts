/**
 * Core server graph (store / health / tasks / tools) loaded lazily by index.ts.
 *
 * Keeping this graph out of the entry module lets initialize/ping and a cached
 * first-screen snapshot reply before the full task/tool graph is parsed, which
 * is the main source of the 0.21.0 startup P50 reduction.
 */
import { HealthService } from "./health.js"
import { RootsRequester } from "./roots.js"
import { freezeDataDirInfo, isPluginRootPath, pluginRoot, serverPaths, type ServerPaths } from "./paths.js"
import { recordSessionId, serverIdentity } from "./process-identity.js"
import { prewarmCommandCache } from "./process.js"
import { Store } from "./store.js"
import { TaskManager, type RequestContext } from "./tasks.js"
import { callTool, resourcesListResult, resourcesReadResult, toolDefinitions, type ToolCallResult } from "./tools.js"
import { readAvatarFile } from "./avatars.js"
import { isRecord, nowIso } from "./util.js"
import { flushMetrics, recordMetric } from "./metrics.js"
import { flushSnapshotCache } from "./snapshot-cache.js"

const STARTUP_HEALTH_TTL_MS = 5 * 60_000

/**
 * Read-only tools that answer from the store snapshot / config and never need
 * resolved workspace roots on the hot path. They must not block a request on a
 * possibly-pending `roots/list` round-trip: we only kick off a background
 * refresh and proceed with the (possibly empty) cached roots. Write tools and
 * tools that validate paths/working directories (team_delegate, team_send,
 * team_playbook_run, team_chat_resources, …) still await the refresh.
 */
const READ_ONLY_NO_ROOTS_TOOLS = new Set([
  "team_snapshot",
  "team_settings",
  "team_playbook_list",
  "team_skill_catalog",
])

export interface CoreInitOptions {
  standaloneMode: boolean
  serverVersion: string
  writeMessage: (message: Record<string, unknown>) => void
  getBroadcaster: () => ((message: Record<string, unknown>) => void) | null
  timings: { processStartAt: number; mainEvalAt?: number }
}

export interface CoreApi {
  paths: ServerPaths
  store: Store
  bootstrap: () => Promise<void>
  shutdown: (reason: string) => Promise<void>
  callToolWithMeta: (
    name: string,
    args: unknown,
    meta: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<ToolCallResult>
  toolDefinitions: () => unknown[]
  resourcesList: () => Record<string, unknown>
  resourcesRead: (uri: string) => Promise<Record<string, unknown>>
  isStoreReady: () => boolean
  handleRootsResponse: (message: unknown) => boolean
  readAvatar: (fileName: string) => Promise<{ mime: string; bytes: Buffer; headers: Record<string, string> }>
  setRootsSupported: (supported: boolean) => void
  onInitialized: () => void
  markInitializeServedAt: (at: number) => void
}

export function createCore(options: CoreInitOptions): CoreApi {
  const { standaloneMode, serverVersion } = options
  freezeDataDirInfo()
  const paths = serverPaths()
  const store = new Store(paths)
  const health = new HealthService(store)
  const tasks = new TaskManager(store, health)
  const roots = new RootsRequester((message) => options.writeMessage(message))
  let closing = false
  let readyPromise: Promise<void> | null = null
  let cachedWorkspaceRoots: string[] = []
  let rootsFetchPromise: Promise<string[]> | null = null

  const timings: Record<string, number | null> = {
    mainEvalMs: options.timings.mainEvalAt !== undefined ? Number(options.timings.mainEvalAt.toFixed(2)) : null,
    coreLoadedMs: Number((performance.now() - options.timings.processStartAt).toFixed(2)),
    initializeServedMs: null,
    storeInitMs: null,
    bootstrapMs: null,
  }
  recordMetric(paths, "core_loaded", { coreLoadedMs: timings.coreLoadedMs, standaloneMode })

  function refreshWorkspaceRoots(): Promise<string[]> {
    if (!roots.isSupported) return Promise.resolve(cachedWorkspaceRoots)
    if (rootsFetchPromise) return rootsFetchPromise
    rootsFetchPromise = roots
      .list(1500)
      .then((items) => {
        const resolved = items
          .map((item) => item.path)
          .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        if (resolved.length) cachedWorkspaceRoots = [...new Set(resolved)]
        return cachedWorkspaceRoots
      })
      .catch(() => cachedWorkspaceRoots)
      .finally(() => {
        rootsFetchPromise = null
      })
    return rootsFetchPromise
  }

  async function ensureReady(): Promise<void> {
    if (readyPromise) await readyPromise
  }

  function toolContext(params: Record<string, unknown>, signal?: AbortSignal): RequestContext & { signal?: AbortSignal } {
    const meta = isRecord(params._meta) ? params._meta : {}
    const rawContext =
      (isRecord(meta["host/request-context-v1"]) && meta["host/request-context-v1"]) ||
      (isRecord(meta["mcp/request-context-v1"]) && meta["mcp/request-context-v1"]) ||
      (isRecord(meta["com.qoder/request-context-v1"]) && meta["com.qoder/request-context-v1"]) ||
      (isRecord(meta["qoder/request-context-v1"]) && meta["qoder/request-context-v1"]) ||
      (isRecord(meta.requestContext) && meta.requestContext) ||
      (isRecord(meta.context) && meta.context) ||
      {}
    const rawCwd = typeof rawContext.cwd === "string" && rawContext.cwd.trim() && !rawContext.cwd.includes("\u0000")
      ? rawContext.cwd.trim().slice(0, 2048)
      : undefined
    const cwd = rawCwd && !isPluginRootPath(rawCwd) ? rawCwd : undefined
    const additionalDirectories = Array.isArray(rawContext.additionalDirectories)
      ? rawContext.additionalDirectories
          .filter((item): item is string => typeof item === "string" && !!item.trim() && !item.includes("\u0000"))
          .slice(0, 32)
          .map((item) => item.trim().slice(0, 2048))
          .filter((item) => !isPluginRootPath(item))
      : []
    const turnContext = isRecord(meta["host/turnContext"])
      ? meta["host/turnContext"]
      : isRecord(meta.turnContext)
        ? meta.turnContext
        : isRecord(meta["com.qoder/turnContext"])
          ? meta["com.qoder/turnContext"]
          : {}
    const sessionId =
      typeof turnContext.sessionId === "string"
        ? turnContext.sessionId.slice(0, 200)
        : typeof rawContext.sessionId === "string"
          ? rawContext.sessionId.slice(0, 200)
          : undefined
    recordSessionId(sessionId)
    const sessionNonce = typeof meta.sessionNonce === "string" ? meta.sessionNonce.trim().slice(0, 128) : undefined
    const workspaceRoots = cachedWorkspaceRoots.filter((item) => !isPluginRootPath(item))
    const existing: RequestContext = {
      cwd,
      additionalDirectories,
      sessionId,
      standalone: standaloneMode,
      ...(sessionNonce ? { sessionNonce } : {}),
      workspaceRoots: workspaceRoots.length ? workspaceRoots : undefined,
    }
    return { ...existing, ...(signal ? { signal } : {}) } as RequestContext & { signal?: AbortSignal }
  }

  async function callToolWithMeta(
    name: string,
    args: unknown,
    meta: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolCallResult> {
    await ensureReady()
    if (roots.isSupported && cachedWorkspaceRoots.length === 0) {
      if (READ_ONLY_NO_ROOTS_TOOLS.has(name)) {
        // Fire-and-forget: a read-only query must never wait on a slow or
        // pending `roots/list`. refreshWorkspaceRoots() dedupes in-flight work.
        void refreshWorkspaceRoots()
      } else {
        // Write / path-validating tools need resolved roots before they run.
        await refreshWorkspaceRoots()
      }
    }
    const context: RequestContext & {
      signal?: AbortSignal
      onProgress?: (update: { progress: number; total: number; message: string }) => void
    } = toolContext({ _meta: meta }, signal)
    const rawToken = meta.progressToken
    const progressToken =
      typeof rawToken === "string" || (typeof rawToken === "number" && Number.isFinite(rawToken)) ? rawToken : undefined
    // Strictly opt-in: only emit when client sent _meta.progressToken and env gate is not "0".
    if (progressToken !== undefined && process.env.CLI_TEAM_PROGRESS_NOTIFY !== "0") {
      type ProgressPayload = { progress: number; total: number; message: string }
      const keyOf = (u: ProgressPayload): string => `${u.progress}:${u.total}:${u.message}`
      let lastSentAt = 0
      let lastSentKey = ""
      let pending: ProgressPayload | null = null
      let closed = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const sendNow = (payload: ProgressPayload): void => {
        lastSentAt = Date.now()
        lastSentKey = keyOf(payload)
        pending = null
        try {
          options.writeMessage({
            method: "notifications/progress",
            params: { progressToken, progress: payload.progress, total: payload.total, message: payload.message },
          })
        } catch {
          // Progress notifications are best-effort and must never break team_wait.
        }
      }
      context.onProgress = (payload) => {
        if (closed || (keyOf(payload) === lastSentKey && !pending)) return
        pending = payload
        const elapsed = Date.now() - lastSentAt
        if (elapsed >= 800) {
          if (timer) clearTimeout(timer)
          timer = undefined
          sendNow(payload)
        } else if (!timer) {
          timer = setTimeout(() => {
            timer = undefined
            if (!closed && pending && keyOf(pending) !== lastSentKey) sendNow(pending)
          }, 800 - elapsed)
          timer.unref?.()
        }
      }
      try {
        return await callTool(name, args, context, { store, tasks, health })
      } finally {
        closed = true
        if (timer) clearTimeout(timer)
        // Flush latest pending progress before the tool response is written.
        if (pending && keyOf(pending) !== lastSentKey) sendNow(pending)
      }
    }
    return await callTool(name, args, context, { store, tasks, health })
  }

  function readResourcesReadResult(uri: string): Promise<Record<string, unknown>> {
    return resourcesReadResult(uri, paths, store)
  }

  async function bootstrap(): Promise<void> {
    const identity = serverIdentity()
    const storeInitStart = performance.now()
    try {
      await store.init()
    } catch (error) {
      const msg = (error as Error).message
      store.markReadOnly(`存储初始化失败，当前实例 fail-closed 降级为只读模式: ${msg}`)
      process.stderr.write(`cli-team-console: store init failed: ${msg}\n`)
    }
    // HD-02: run boot ledger sweep only after store.init() settles (writer lock decided).
    if (!store.isReadOnly()) await tasks.runBootLedgerSweep()
    timings.storeInitMs = Number((performance.now() - storeInitStart).toFixed(2))
    process.once("exit", () => {
      try {
        store.flushAllSync()
      } catch {
        // exit hook must never throw
      }
    })
    if (standaloneMode) {
      store.onRevision((revision) => {
        const broadcaster = options.getBroadcaster()
        if (!broadcaster) return
        try {
          broadcaster({ jsonrpc: "2.0", method: "ui/notifications/cli-team-changed", params: { revision } })
        } catch {
          // broadcaster failures must never affect store writes
        }
      })
    }
    process.stderr.write(
      `cli-team-console ${serverVersion} started; root=${pluginRoot()} data=${paths.data} protocol=2025-11-25\n`,
    )
    process.stderr.write(
      `cli-team-console identity: pid=${identity.pid} pidStartTime=${identity.pidStartTime} startedAt=${identity.startedAt} dataDirSource=${identity.dataDirSource}\n`,
    )

    // Only probe enabled providers missing a recent persisted health snapshot.
    // Cache first, background refresh second: the UI never waits for these probes.
    const now = Date.now()
    const staleIds = Object.values(store.config.providers)
      .filter((provider) => {
        if (!provider.enabled) return false
        const cached = store.health[provider.id]
        const checkedAt = cached?.checkedAt ? Date.parse(cached.checkedAt) : NaN
        return !cached || !Number.isFinite(checkedAt) || now - checkedAt > STARTUP_HEALTH_TTL_MS
      })
      .map((provider) => provider.id)
    if (staleIds.length) {
      const probeTimer = setTimeout(() => {
        if (closing) return
        void health.probeMany(staleIds, { force: false, lightweight: true }).catch((error) => {
          process.stderr.write(`cli-team-console: background health probe failed: ${(error as Error).message}\n`)
        })
      }, standaloneMode ? 500 : 1500)
      probeTimer.unref()
    }
    timings.bootstrapMs = Number((performance.now() - options.timings.processStartAt).toFixed(2))
    // Warm the task-runtime chunks after the first screen so the first real
    // dispatch does not pay the lazy module parse cost (does not block startup).
    const preloadTimer = setTimeout(() => {
      if (closing) return
      // skills/adapters are already in core's static graph; warm only lazy runtime chunks.
      void Promise.all([
        import("./task-headless.js"),
        import("./models.js"),
        import("./task-acp.js"),
      ]).catch(() => undefined)
    }, 0)
    preloadTimer.unref()
    // Prewarm executable lookups and Windows .cmd shim parsing off the hot
    // path; initialize and the first snapshot never wait for this.
    const prewarmTimer = setTimeout(() => {
      if (closing) return
      const commands = Object.values(store.config.providers)
        .filter((provider) => provider.enabled)
        .map((provider) => provider.custom?.executable?.trim() || provider.executable?.trim() || "")
        .filter(Boolean)
      if (!commands.length) return
      const prewarmStartedAt = performance.now()
      void prewarmCommandCache(commands)
        .then(() => {
          if (closing) return
          recordMetric(store.paths, "command_prewarm", {
            count: new Set(commands).size,
            durationMs: Number((performance.now() - prewarmStartedAt).toFixed(2)),
          })
        })
        .catch(() => undefined)
    }, 100)
    prewarmTimer.unref()
    recordMetric(paths, "server_started", {
      coldOrWarm: "start",
      totalMs: Number((performance.now() - options.timings.processStartAt).toFixed(2)),
      mainEvalMs: timings.mainEvalMs,
      coreLoadedMs: timings.coreLoadedMs,
      storeInitMs: timings.storeInitMs,
      initializeServedMs: timings.initializeServedMs,
      bootstrapMs: timings.bootstrapMs,
    })
  }

  async function shutdown(reason: string): Promise<void> {
    if (closing) return
    closing = true
    process.stderr.write(`cli-team-console: shutting down (${reason}) at ${nowIso()}\n`)
    await ensureReady().catch(() => undefined)
    try {
      await tasks.shutdown()
    } catch (error) {
      process.stderr.write(`cli-team-console: task shutdown failed: ${(error as Error).message}\n`)
    }
    try {
      await store.flushAll()
      await flushSnapshotCache(paths)
    } catch (error) {
      process.stderr.write(`cli-team-console: store flush failed: ${(error as Error).message}\n`)
    }
    try {
      await store.releaseWriterLock()
    } catch (error) {
      process.stderr.write(`cli-team-console: writer lock release failed: ${(error as Error).message}\n`)
    }
    await flushMetrics()
  }

  // V11: standalone / programmatic use has no entry stdout handler; route
  // stdout errors through the same idempotent graceful shutdown + flush.
  if (standaloneMode) {
    process.stdout.on("error", (error: Error) => {
      process.stderr.write(`cli-team-console: stdout error: ${error.message}\n`)
      void shutdown("stdout error")
    })
  }

  readyPromise = bootstrap()

  return {
    paths,
    store,
    bootstrap: async () => {
      await readyPromise
    },
    shutdown,
    callToolWithMeta,
    toolDefinitions: () => toolDefinitions(),
    resourcesList: () => resourcesListResult(),
    resourcesRead: readResourcesReadResult,
    isStoreReady: () => store.isLoaded(),
    handleRootsResponse: (message) => roots.handleMessage(message),
    readAvatar: (fileName) => readAvatarFile(paths, fileName),
    setRootsSupported: (supported) => roots.setSupported(supported),
    onInitialized: () => {
      // Kick off the roots refresh in the background immediately on
      // notifications/initialized; never block the handshake. The helper no-ops
      // internally when the host did not advertise roots support.
      void refreshWorkspaceRoots()
    },
    markInitializeServedAt: (at) => {
      timings.initializeServedMs = Number((at - options.timings.processStartAt).toFixed(2))
    },
  }
}
