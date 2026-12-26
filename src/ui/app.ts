import type { ChatSendKey, FeatureFlags, ProviderConfig, ProviderHealth, ProviderModels, TeamConfig, TeamSnapshot, TeamTask, ThemePreset } from "../shared/types.js"
import { avatarResourceUri } from "../shared/avatars.js"
import { normalizeViewport, type FlowViewport } from "../shared/flow-canvas.js"
import { providerCatalogEntry } from "../shared/providers.js"
import { HostBridge, configFailureLabel, errorIsTimeout, errorText, extractCallToolError, unwrapStructured, type ConnectionState, type HostContext } from "./bridge.js"
import { ENTRY_ICONS } from "./assets.js"
import {
  copyText as copyToClipboard,
  el,
  fmtTime,
  icon,
  iconButton,
  isRecord,
  asString,
  type IconName,
} from "./dom.js"
import {
  DEFAULT_UI_FEATURES,
  DataError,
  applySnapshotDelta,
  normalizeSnapshot,
  providerList,
  providerModelsFromToolResult,
  sessionScope,
  snapshotFromToolResult,
  summaryCounts,
  taskDetailFromToolResult,
} from "./model.js"
import { renderFlow, type FlowCanvasController } from "./components/flow.js"
import { renderChat, type ChatHost, type ChatMcpItem, type ChatResources, type ChatSkillItem, type ChatViewController } from "./components/chat.js"
import { renderSettings } from "./components/settings.js"
import { buildWatchdogPromptBar, renderTaskSession } from "./components/task-session.js"
import { confirmAction } from "./components/confirm.js"
import { bindCommandPaletteShortcut, type CommandItem } from "./components/command-palette.js"
import { applyTheme, isLightTheme, THEME_OPTIONS } from "./theme.js"
import { buildSessionExportBundle } from "../shared/export-bundle.js"

type ToastTone = "success" | "warn" | "error" | "info"
type AppView = "flow" | "chat"
type AutoSaveState = "idle" | "dirty" | "saving" | "saved" | "error"

const AUTOSAVE_SCOPE_HINT = "仅新任务生效"
const AUTOSAVE_DEBOUNCE_MS = 450

export interface WslDiscoveryState {
  loading: boolean
  error?: string
  available?: boolean
  distros: string[]
  distro: string
  commands: Array<{ id: string; name: string; executable: string; path: string; alreadyAdded: boolean }>
}

function mergeConfigPatch(
  base: Record<string, unknown> | null,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  const next: Record<string, unknown> = base ? { ...base } : {}
  for (const [key, value] of Object.entries(incoming)) {
    if (key === "providers" && isRecord(value)) {
      const existingProviders = isRecord(next.providers) ? { ...(next.providers as Record<string, unknown>) } : {}
      for (const [pid, pval] of Object.entries(value)) {
        if (isRecord(pval) && isRecord(existingProviders[pid])) {
          existingProviders[pid] = { ...(existingProviders[pid] as Record<string, unknown>), ...pval }
        } else {
          existingProviders[pid] = isRecord(pval) ? { ...pval } : pval
        }
      }
      next.providers = existingProviders
    } else if (key === "appearance" && isRecord(value)) {
      const existingAppearance = isRecord(next.appearance) ? (next.appearance as Record<string, unknown>) : {}
      next.appearance = { ...existingAppearance, ...value }
    } else {
      next[key] = value
    }
  }
  return next
}

interface StatRef {
  node: HTMLElement
  value: HTMLElement
}

const POLL_ACTIVE_INTERVAL_MS = 1000
const POLL_IDLE_INTERVAL_MS = 4000
const EVENT_POLL_ACTIVE_INTERVAL_MS = 5000
const EVENT_POLL_IDLE_INTERVAL_MS = 15000
const EVENT_CHANGE_DEBOUNCE_MS = 60
const EVENT_CHANGE_MAX_WAIT_MS = 500
const SNAPSHOT_POLL_EVENT_LIMIT = 20
const CLIENT_SNAPSHOT_CACHE_KEY = "cli_team_snapshot_cache_v1"
const CLIENT_SNAPSHOT_CACHE_MAX_BYTES = 600_000

export class App implements ChatHost {
  readonly root: HTMLElement
  readonly bridge: HostBridge
  snapshot: TeamSnapshot | null = null
  settingsOpen = false
  view: AppView = "flow"
  private viewSelectedByUser = false
  chatResources: ChatResources | null = null
  activeChatTaskId: string | null = null
  chatController: ChatViewController | null = null
  private chatResourcesLoading = false
  selectedTaskId: string | null = null
  fullTaskId: string | null = null
  /**
   * Persisted flow-canvas viewport. It lives outside the rendered tree so a
   * poll that rebuilds the view can restore it, and an explicit user move
   * (`userAdjusted`) is never overwritten by an auto-fit.
   */
  readonly flowViewport: FlowViewport = normalizeViewport(null)
  /** Node that owns the keyboard focus inside the canvas, restored after a poll. */
  flowFocusTaskId: string | null = null
  /** True while the user is dragging/pinching the canvas; polls must not rebuild it. */
  flowCanvasInteracting = false
  /** Canvas DOM kept across renders so node layers are patched, never rebuilt. */
  flowCanvas: FlowCanvasController | null = null
  /** Signature of the currently rendered dialog; avoids rebuilding every poll. */
  private dialogSignature = ""
  private dialogOpener: HTMLElement | null = null
  private dialogScrollTop = 0
  settingsFocusProviderId: string | null = null
  settingsFocusFeatureSwitch: string | null = null
  /** Hub section key the command palette asked to scroll to (consumed by renderSettings). */
  settingsFocusSection: string | null = null
  /** Active settings hub tab key kept per App instance (no module-level global). */
  activeSettingsSection = "providers"
  private readonly seenInstallJobStatus = new Map<string, string>()
  settingsOpenAgySnippet = false
  get isStandalone(): boolean {
    return this.bridge.isStandalone
  }
  get sessionExpired(): boolean {
    return this.bridge.sessionExpired
  }
  providerModels: Record<string, ProviderModels> = {}
  readonly expandedProviders = new Set<string>()
  /** Loaded custom avatar data URLs, keyed by providerId. */
  private readonly avatarSources = new Map<string, { hash: string; src: string }>()
  private readonly avatarFailed = new Set<string>()
  private readonly avatarLoading = new Set<string>()

  /**
   * Data URL of a CLI's validated custom avatar, or null when there is none,
   * the switch is off, the file is missing/corrupt or it is still loading.
   * A failed load is remembered so the built-in animal stays visible.
   */
  customAvatarSource(providerId: string): string | null {
    const avatar = this.snapshot?.config.providers[providerId]?.avatar ?? this.snapshot?.assets?.avatars?.[providerId]
    if (!avatar || avatar.source !== "custom" || !avatar.customFile) {
      this.avatarSources.delete(providerId)
      return null
    }
    if (this.snapshot?.config.providers[providerId]?.avatar?.source !== "custom" && !this.snapshot?.assets?.avatars?.[providerId]) return null
    if (this.bridge.isStandalone) {
      return `/avatars/${encodeURIComponent(avatar.customFile)}${avatar.contentHash ? `?v=${avatar.contentHash}` : ""}`
    }
    if (!avatar.contentHash) {
      this.avatarSources.delete(providerId)
      return null
    }
    const cached = this.avatarSources.get(providerId)
    if (cached && cached.hash === avatar.contentHash) return cached.src
    if (this.avatarFailed.has(`${providerId}:${avatar.contentHash}`)) return null
    void this.loadCustomAvatar(providerId, avatar.contentHash, avatar.customFile)
    return null
  }

  private async readAvatarResource(providerId: string, contentHash: string, fileOverride?: string): Promise<{ mime: string; base64: string } | null> {
    const customFile =
      fileOverride ??
      this.snapshot?.config.providers[providerId]?.avatar?.customFile ??
      this.snapshot?.assets?.avatars?.[providerId]?.customFile
    if (!customFile) return null
    try {
      const uri = avatarResourceUri(customFile, contentHash)
      const result = await this.bridge.request<unknown>("resources/read", { uri }, { timeoutMs: 10_000, label: "resources/read avatar" })
      if (!isRecord(result) || !Array.isArray(result.contents)) return null
      const entry = result.contents.find((item) => isRecord(item) && typeof item.blob === "string")
      if (!isRecord(entry)) return null
      return { mime: asString(entry.mimeType), base64: asString(entry.blob) }
    } catch {
      return null
    }
  }

  private async loadCustomAvatar(providerId: string, contentHash: string, customFile?: string): Promise<void> {
    const key = `${providerId}:${contentHash}`
    if (this.avatarLoading.has(key)) return
    this.avatarLoading.add(key)
    try {
      const resource = await this.readAvatarResource(providerId, contentHash, customFile)
      let mime = resource?.mime ?? ""
      let base64 = resource?.base64 ?? ""
      if (!base64) {
        const result = await this.tool<unknown>("team_avatar_read", { providerId }, "read")
        const structured = unwrapStructured(result)
        const data = isRecord(structured) ? structured : {}
        mime = asString(data.mime)
        base64 = asString(data.dataBase64)
      }
      if (!/^image\/(?:png|jpeg|webp|gif|svg\+xml)$/.test(mime) || !/^[A-Za-z0-9+/=]+$/.test(base64)) {
        throw new Error("头像响应无效")
      }
      if (this.disposed) return
      this.avatarSources.set(providerId, { hash: contentHash, src: `data:${mime};base64,${base64}` })
      this.render()
    } catch {
      this.avatarFailed.add(key)
    } finally {
      this.avatarLoading.delete(key)
    }
  }
  /** Runtime switches; every flag falls back to its documented default. */
  get features(): FeatureFlags {
    return this.snapshot?.features ?? DEFAULT_UI_FEATURES
  }

  private readonly mainEl: HTMLElement
  private readonly connectionEl: HTMLElement
  private readonly connectionText: HTMLElement
  private readonly noticeEl: HTMLElement
  private readonly watchdogStripEl: HTMLElement
  private readonly statusbarEl: HTMLElement
  private readonly pollEl: HTMLElement
  private readonly viewTabsEl: HTMLElement
  private readonly refreshBtn: HTMLButtonElement
  private readonly settingsBtn: HTMLButtonElement
  private readonly brandIcon: HTMLImageElement
  private readonly stats: Record<"running" | "queued" | "done" | "failed", StatRef>
  private readonly toastEl: HTMLElement
  private readonly liveEl: HTMLElement
  private readonly themeQuery: MediaQueryList | null
  private readonly onVisibility: () => void
  private readonly onKeydown: (event: KeyboardEvent) => void
  private readonly onThemeChange: () => void

  private pollTimer: number | null = null
  private pollInFlight = false
  private bootstrapping = false
  private bridgeReady = false
  private initialized = false
  private disposed = false
  private loading = true
  private refreshing = false
  private snapshotError = ""
  private connection: ConnectionState = "connecting"
  private connectionDetail = ""
  private lastSyncAt: Date | null = null
  private hostTheme: "light" | "dark" | null = null
  private sessionExpiredShown = false
  private configBusyFlag = false
  configAutoSaveState: AutoSaveState = "idle"
  configAutoSaveText = "自动保存已就绪"
  private readonly autosaveByScope = new Map<string, { state: AutoSaveState; text: string }>()
  settingsTab: "basic" | "intermediate" | "advanced" = "basic"
  /** 设置页搜索词：持久化在 App 上，1s 轮询整页重建后不会丢失。 */
  settingsSearch = ""
  wslDiscovery: WslDiscoveryState = { loading: false, distros: [], distro: "", commands: [] }
  private pendingConfigPatch: Record<string, unknown> | null = null
  private pendingConfigLabel = "设置已自动保存"
  private pendingConfigScope = "global"
  private readonly pendingConfigScopes = new Set<string>()
  private readonly snapshotListeners = new Set<(snapshot: TeamSnapshot) => void>()
  private autoSaveTimer: number | null = null
  private autoSavePromise: Promise<boolean> | null = null
  private modelsAllLoading = false
  private readonly modelsLoadingProviders = new Set<string>()
  private readonly taskDetailLoading = new Set<string>()
  private readonly taskDetails = new Map<string, TeamTask>()
  private updateCheckInFlight = false
  private pollingActive = false
  private readonly toastTimers = new Set<number>()
  private readonly cancelPending = new Set<string>()
  private readonly approvalPending = new Set<string>()
  private readonly recoveryPending = new Set<string>()
  flowRenderCount = 0
  private readonly sessionScrollStates = new Map<string, { top: number; atBottom: boolean }>()
  private lastTaskFingerprint = ""
  private announceTimer: number | null = null
  private eventChangeTimer: number | null = null
  /** SSE 事件在 60ms 窗口内连续到达时，用最长等待上限保证不会一直饿死刷新。 */
  private eventChangeFirstAt = 0
  private eventRefreshQueued = false
  private chatPatchFrame: number | null = null
  private pendingChatSnapshot: TeamSnapshot | null = null
  private fullReconcileNeeded = false
  private clientCacheWriteTimer: number | null = null
  /** Ctrl/Cmd+K command palette teardown; unsubscribed on teardown. */
  private commandPaletteUnsubscribe: (() => void) | null = null

  constructor(root: HTMLElement) {
    this.root = root
    this.root.replaceChildren()
    const shell = el("div", "app-shell")
    const topbar = el("header", "topbar")
    const brand = el("div", "brand")
    const brandMark = el("div", "brand-mark")
    this.brandIcon = document.createElement("img")
    this.brandIcon.alt = ""
    this.brandIcon.width = 26
    this.brandIcon.height = 26
    this.brandIcon.src = ENTRY_ICONS.dark
    brandMark.appendChild(this.brandIcon)
    const brandText = el("div", "brand-text")
    const eyebrow = el("span", "eyebrow brand-eyebrow")
    eyebrow.textContent = "MCP APP · LOCAL AGENTS"
    const title = el("h1", "brand-title")
    title.textContent = "CLI 团队控制台"
    brandText.append(eyebrow, title)
    brand.append(brandMark, brandText)
    topbar.appendChild(brand)

    const actions = el("div", "top-actions")
    this.connectionEl = el("div", "connection-pill")
    const dot = el("span", "connection-dot")
    this.connectionText = el("span", "connection-text")
    this.connectionText.textContent = "连接中"
    this.connectionEl.append(dot, this.connectionText)
    this.connectionEl.setAttribute("role", "status")
    actions.appendChild(this.connectionEl)
    this.refreshBtn = iconButton("刷新快照", "refresh", "icon-btn refresh-btn")
    this.refreshBtn.addEventListener("click", () => void this.manualRefresh())
    this.settingsBtn = iconButton("团队设置", "settings", "icon-btn settings-btn")
    this.settingsBtn.setAttribute("aria-pressed", "false")
    this.settingsBtn.addEventListener("click", () => {
      if (this.settingsOpen) this.closeSettings()
      else this.openSettings()
    })
    actions.append(this.refreshBtn, this.settingsBtn)
    topbar.appendChild(actions)
    shell.appendChild(topbar)

    const controlbar = el("div", "controlbar")
    const summary = el("div", "summary")
    summary.setAttribute("aria-label", "任务统计")
    this.stats = {
      running: this.buildStat(summary, "运行", "running"),
      queued: this.buildStat(summary, "排队", "queued"),
      done: this.buildStat(summary, "完成", "done"),
      failed: this.buildStat(summary, "失败", "failed"),
    }
    controlbar.appendChild(summary)

    this.viewTabsEl = el("div", "view-tabs")
    this.viewTabsEl.setAttribute("role", "tablist")
    this.viewTabsEl.setAttribute("aria-label", "主视图切换")
    controlbar.appendChild(this.viewTabsEl)
    shell.appendChild(controlbar)
    this.noticeEl = el("div", "sync-notice")
    this.noticeEl.hidden = true
    this.noticeEl.setAttribute("role", "alert")
    shell.appendChild(this.noticeEl)

    // 全局看门狗提示条：覆盖所有会话（含非当前会话与自动化任务），避免其他
    // 会话的静默任务卡住还占并发槽却无人可见。
    this.watchdogStripEl = el("div", "watchdog-strip")
    this.watchdogStripEl.hidden = true
    this.watchdogStripEl.setAttribute("role", "region")
    this.watchdogStripEl.setAttribute("aria-label", "其他会话的看门狗提示")
    shell.appendChild(this.watchdogStripEl)

    this.mainEl = el("main", "main-view")
    this.mainEl.id = "view-panel"
    this.mainEl.dataset.flowRenders = "0"
    this.mainEl.setAttribute("role", "main")
    this.mainEl.tabIndex = -1
    shell.appendChild(this.mainEl)

    const statusbar = el("footer", "statusbar")
    this.statusbarEl = el("span", "statusbar-text")
    statusbar.appendChild(this.statusbarEl)
    this.pollEl = el("span", "statusbar-poll")
    this.pollEl.textContent = "空闲 4s 轮询 · 隐藏时暂停"
    statusbar.appendChild(this.pollEl)
    shell.appendChild(statusbar)

    this.toastEl = el("div", "toast-stack")
    this.toastEl.setAttribute("aria-label", "操作通知")
    this.liveEl = el("div", "sr-only")
    this.liveEl.setAttribute("role", "status")
    this.liveEl.setAttribute("aria-live", "polite")
    this.liveEl.setAttribute("aria-atomic", "true")
    shell.append(this.toastEl, this.liveEl)
    this.root.appendChild(shell)

    this.themeQuery = window.matchMedia ? window.matchMedia("(prefers-color-scheme: light)") : null
    this.onThemeChange = () => {
      if (!this.hostTheme) this.applyTheme()
    }
    this.themeQuery?.addEventListener?.("change", this.onThemeChange)
    this.onVisibility = () => this.handleVisibility()
    document.addEventListener("visibilitychange", this.onVisibility)
    this.onKeydown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && this.fullTaskId) this.closeFullTaskSession()
    }
    document.addEventListener("keydown", this.onKeydown)

    this.bridge = new HostBridge({
      onConnection: (state, detail) => {
        if (this.disposed) return
        this.connection = state
        this.connectionDetail = detail ?? ""
        this.renderHeader()
        this.renderStatusbar()
      },
      onHostContext: (context) => this.handleHostContext(context),
      onToolResult: (params) => this.handleToolResult(params),
      onToolCancelled: () => this.handleToolCancelled(),
      onTeamChanged: () => this.handleTeamChanged(),
      onTeardown: () => this.teardown(),
      onSessionExpired: (detail) => this.handleSessionExpired(detail),
    })
    this.restoreReducedEffectsPreference()
    this.applyTheme()
    this.renderHeader()
    this.renderStatusbar()
    this.renderNotice()
    this.commandPaletteUnsubscribe = bindCommandPaletteShortcut(() => this.commandItems())
  }

  private buildStat(parent: HTMLElement, label: string, tone: string): StatRef {
    const node = el("div", `stat stat-${tone}`)
    const value = el("span", "stat-value is-tabular")
    value.textContent = "0"
    const text = el("span", "stat-label")
    text.textContent = label
    node.append(value, text)
    parent.appendChild(node)
    return { node, value }
  }

  get config(): TeamConfig | null {
    return this.snapshot?.config ?? null
  }

  get providers(): ProviderConfig[] {
    return this.snapshot ? providerList(this.snapshot.config) : []
  }

  get tasks(): TeamTask[] {
    return this.snapshot?.tasks ?? []
  }

  get scopedTasks(): TeamTask[] {
    return sessionScope(this.snapshot).tasks
  }

  get configBusy(): boolean {
    return this.configBusyFlag
  }

  get skillNames(): Map<string, string> {
    const names = new Map<string, string>()
    for (const entry of this.snapshot?.skillCatalog ?? []) names.set(entry.id, entry.name)
    return names
  }

  async start(): Promise<void> {
    if (this.disposed || this.bootstrapping) return
    this.bootstrapping = true
    this.loading = true
    this.snapshotError = ""
    this.hydrateClientSnapshotCache()
    this.render()
    try {
      if (!this.bridgeReady) {
        this.connection = "connecting"
        this.connectionDetail = "正在与宿主建立连接"
        this.renderHeader()
        await this.bridge.initialize()
        if (this.disposed) return
        this.bridgeReady = true
      }
      const ok = await this.fetchSnapshot("initial", true)
      if (this.disposed) return
      this.loading = false
      if (ok) {
        this.initialized = true
        this.startPolling()
      }
      this.render()
    } catch (error) {
      if (this.disposed) return
      this.loading = false
      this.snapshotError = errorText(error)
      this.render()
    } finally {
      this.bootstrapping = false
      this.renderHeader()
    }
  }

  private async fetchSnapshot(reason: "initial" | "poll" | "manual" | "action", forceRender = false): Promise<boolean> {
    if (this.disposed || this.pollInFlight || this.bridge.sessionExpired) return false
    this.pollInFlight = true
    try {
      const args: Record<string, unknown> = { eventLimit: SNAPSHOT_POLL_EVENT_LIMIT }
      if (this.bridge.sessionId) args.sessionId = this.bridge.sessionId
      // 首屏缓存或旧快照不参与“无变化”判定：缓存可能来自上一个进程/工作区，
      // 其 revision 与本进程撞号时会被误判 unchanged，导致新任务被过滤。
      if (reason === "poll" && this.snapshot && !this.snapshot.cached) {
        args.sinceRevision = this.snapshot.revision
        if (this.snapshot.epoch) args.sinceEpoch = this.snapshot.epoch
        args.incremental = true
      }
      const result = await this.tool<unknown>("team_snapshot", args, "read")
      if (this.disposed) return false
      const structured = unwrapStructured(result)
      if (isRecord(structured) && structured.unchanged === true && this.snapshot) {
        const rev = typeof structured.revision === "number" ? structured.revision : this.snapshot.revision
        this.snapshot.revision = rev
        if (typeof structured.epoch === "string" && structured.epoch) this.snapshot.epoch = structured.epoch
        if (this.snapshot.cached) {
          this.snapshot.cached = undefined
          this.snapshot.cachedAt = undefined
        }
        this.lastSyncAt = new Date()
        this.snapshotError = ""
        this.loading = false
        this.renderNotice()
        this.renderStatusbar()
        this.bridge.markConnected("快照无变化")
        return true
      }
      let snapshot = snapshotFromToolResult(result)
      if (!snapshot) throw new DataError("team_snapshot 返回中没有可识别的快照")
      const previousForDelta = this.snapshot
      if (snapshot.delta) {
        const merged = applySnapshotDelta(previousForDelta, snapshot)
        if (merged) snapshot = merged
        else {
          // 增量无法安全合并时绝不能采用这份“只有变更任务”的残缺快照：
          // 它会被当成完整状态渲染并写进 localStorage。保留上一份完整快照，
          // 标记立即全量对账（在 finally 里以 0 延迟重排）。
          this.fullReconcileNeeded = true
          this.snapshotError = ""
          this.loading = false
          this.bridge.markConnected("增量失配，正在全量对账")
          return true
        }
      }
      let activeDetailNeedsRefresh = false
      for (let index = 0; index < snapshot.tasks.length; index += 1) {
        const task = snapshot.tasks[index]
        const detailed = this.taskDetails.get(task.id)
        if (!detailed) continue
        const detailedSeq = detailed.events.at(-1)?.seq ?? 0
        const snapSeq = task.events.at(-1)?.seq ?? 0
        if (snapSeq > detailedSeq) {
          this.taskDetails.delete(task.id)
          if (this.fullTaskId === task.id) activeDetailNeedsRefresh = true
        } else if (detailed.events.length > task.events.length) {
          snapshot.tasks[index] = { ...task, events: detailed.events }
        }
      }
      const previous = this.snapshot
      if ((!previous || previous.cached || previous.delta !== undefined) && !this.viewSelectedByUser) {
        if (snapshot.config.defaultView === "chat") this.view = "chat"
        else if (!previous || previous.cached) this.view = "flow"
      }
      for (const job of snapshot.installJobs) {
        const prevStatus = this.seenInstallJobStatus.get(job.id)
        this.seenInstallJobStatus.set(job.id, job.status)
        if (prevStatus === "running" && job.status === "failed") {
          const detail = job.error ? `：${job.error.slice(0, 120)}` : ""
          this.notify(`${job.providerId} ${job.kind === "install" ? "安装" : "更新"}失败${detail}`, "error")
        }
      }
      const fingerprint = this.taskFingerprint(snapshot)
      const changed = !previous || previous.revision !== snapshot.revision || fingerprint !== this.lastTaskFingerprint
      this.snapshot = snapshot
      this.lastTaskFingerprint = fingerprint
      this.lastSyncAt = new Date()
      this.snapshotError = ""
      this.loading = false
      for (const listener of this.snapshotListeners) listener(snapshot)
      const defer = this.shouldDeferRender(reason)
      this.renderNotice()
      if (changed || forceRender) this.persistClientSnapshot(snapshot)
      if (this.view === "chat" && !this.settingsOpen && this.chatController && this.chatController.root.isConnected) {
        if (changed || forceRender) {
          this.scheduleChatPatch(snapshot)
          this.renderHeader()
        }
        this.renderStatusbar()
      } else if (changed || forceRender) {
        if (!defer) {
          this.render()
        } else {
          this.renderHeader()
          this.renderStatusbar()
        }
      } else {
        this.renderStatusbar()
      }
      if (this.view === "chat" && !this.settingsOpen && (!this.chatResources || !previous)) {
        void this.loadChatResources()
        if (!previous) void this.loadProviderModels()
      }
      if (activeDetailNeedsRefresh && this.fullTaskId) {
        void this.loadTaskDetail(this.fullTaskId)
      }
      this.bridge.markConnected("快照已同步")
      return true
    } catch (error) {
      if (this.disposed) return false
      // Standalone idle expiry is terminal: do not paint a degraded banner or
      // schedule another poll; handleSessionExpired already showed the guide.
      if (this.bridge.sessionExpired) return false
      this.snapshotError = errorText(error)
      this.loading = false
      this.bridge.markDegraded(errorText(error))
      if (!this.snapshot) {
        this.render()
      } else {
        this.renderNotice()
        this.renderStatusbar()
      }
      return false
    } finally {
      this.pollInFlight = false
      if (this.pollingActive && !this.disposed && !document.hidden) {
        if (this.fullReconcileNeeded) {
          this.fullReconcileNeeded = false
          this.scheduleNextPoll(0, "action")
        } else if (this.eventRefreshQueued) {
          // 在途期间被丢掉的刷新/事件在这里补发，避免连续输出时停在旧状态。
          this.eventRefreshQueued = false
          this.scheduleNextPoll(0, "poll")
        } else {
          this.scheduleNextPoll()
        }
      }
    }
  }

  private taskFingerprint(snapshot: TeamSnapshot): string {
    return snapshot.tasks
      .map(
        (task) =>
          `${task.id}:${task.status}:${task.events.at(-1)?.seq ?? 0}:${task.approval?.status ?? ""}:${task.approval?.escalatedToUser ? "1" : "0"}:${task.pendingApprovals?.length ?? 0}`,
      )
      .join("|")
  }

  private shouldDeferRender(reason: string): boolean {
    if (reason !== "poll") return false
    // A drag or pinch in progress owns the DOM: rebuilding it would drop the
    // pointer capture and the viewport the user is steering.
    if (this.flowCanvasInteracting) return true
    const active = document.activeElement
    return (
      active instanceof HTMLElement &&
      this.mainEl.contains(active) &&
      (active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        active instanceof HTMLSelectElement ||
        active.isContentEditable)
    )
  }

  private eventDrivenActive(): boolean {
    return this.bridge.isStandalone &&
      this.bridge.connectionState === "connected" &&
      this.bridge.eventStreamHealthy
  }

  private computePollIntervalMs(): number {
    const snap = this.snapshot
    if (!snap) return POLL_ACTIVE_INTERVAL_MS
    const eventDriven = this.eventDrivenActive()
    const activeInterval = eventDriven ? EVENT_POLL_ACTIVE_INTERVAL_MS : POLL_ACTIVE_INTERVAL_MS
    const idleInterval = eventDriven ? EVENT_POLL_IDLE_INTERVAL_MS : POLL_IDLE_INTERVAL_MS
    const hasActiveTask = snap.tasks.some(
      (task) => task.status === "queued" || task.status === "running" || task.status === "waiting_approval",
    )
    if (hasActiveTask) return activeInterval
    const hasActiveInstall = snap.installJobs.some((job) => job.status === "running")
    return hasActiveInstall ? activeInterval : idleInterval
  }

  private scheduleNextPoll(delayOverrideMs?: number, reasonOverride?: "poll" | "action"): void {
    if (this.pollTimer !== null) {
      window.clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
    if (!this.pollingActive || this.disposed || document.hidden || this.bridge.sessionExpired) return
    const intervalMs = delayOverrideMs !== undefined ? delayOverrideMs : this.computePollIntervalMs()
    const eventDriven = this.eventDrivenActive()
    this.pollEl.textContent = eventDriven
      ? `事件驱动 · ${Math.round(this.computePollIntervalMs() / 1000)}s 兜底校验 · 隐藏时暂停`
      : intervalMs <= POLL_ACTIVE_INTERVAL_MS
        ? "活跃 1s 轮询 · 隐藏时暂停"
        : "空闲 4s 轮询 · 隐藏时暂停"
    this.pollTimer = window.setTimeout(() => {
      this.pollTimer = null
      if (!this.pollingActive || this.disposed || document.hidden) return
      if (this.pollInFlight) {
        // 轮询到点时还有请求在途：别直接丢弃这次刷新，补发一次。
        this.eventRefreshQueued = true
        this.scheduleNextPoll()
        return
      }
      void this.fetchSnapshot(reasonOverride ?? "poll", false)
    }, intervalMs)
  }

  private handleTeamChanged(): void {
    if (this.disposed || !this.initialized || document.hidden || this.bridge.sessionExpired) return
    const now = Date.now()
    if (this.eventChangeFirstAt === 0) this.eventChangeFirstAt = now
    // 连续输出时每个事件都会重置 debounce；如果只按 60ms 重置，刷新会被无限
    // 推迟（饿死）。用 500ms 上限保证最多等待这么久一定发出一次刷新。
    const elapsed = now - this.eventChangeFirstAt
    const delay = Math.min(EVENT_CHANGE_DEBOUNCE_MS, Math.max(0, EVENT_CHANGE_MAX_WAIT_MS - elapsed))
    if (this.eventChangeTimer !== null) window.clearTimeout(this.eventChangeTimer)
    this.eventChangeTimer = window.setTimeout(() => {
      this.eventChangeTimer = null
      this.eventChangeFirstAt = 0
      if (this.disposed || document.hidden) return
      if (this.pollInFlight) {
        // 刷新在途时不丢事件：标记一次补发，等本次请求结束后立刻再拉一次。
        this.eventRefreshQueued = true
        return
      }
      if (!this.pollingActive) this.startPolling()
      void this.fetchSnapshot("poll", false)
    }, delay)
  }

  private startPolling(): void {
    if (this.bridge.sessionExpired) return
    this.pollingActive = true
    this.scheduleNextPoll()
  }

  private stopPolling(): void {
    this.pollingActive = false
    if (this.pollTimer !== null) {
      window.clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
  }

  /**
   * Standalone idle session expired: stop every background loop and show a
   * blocking guide so the user reopens the terminal-issued link (D3 / V17).
   */
  private handleSessionExpired(detail?: string): void {
    if (this.disposed) return
    this.stopPolling()
    if (this.eventChangeTimer !== null) {
      window.clearTimeout(this.eventChangeTimer)
      this.eventChangeTimer = null
    }
    this.pollEl.textContent = "会话已过期 · 已停止自动刷新"
    this.chatController?.patch(this.snapshot ?? ({} as TeamSnapshot))
    if (this.sessionExpiredShown) return
    this.sessionExpiredShown = true
    const backdrop = el("div", "session-expired-backdrop")
    backdrop.dataset.sessionExpired = ""
    const dialog = el("section", "session-expired-dialog")
    dialog.setAttribute("role", "alertdialog")
    dialog.setAttribute("aria-modal", "true")
    dialog.setAttribute("aria-label", "会话已过期")
    const head = el("div", "session-expired-head")
    head.append(icon("alert", 20))
    head.appendChild(el("h2", "", "会话已过期"))
    const body = el("p", "session-expired-body", detail || "会话已过期，请从终端重新打开控制台链接")
    const hint = el(
      "p",
      "session-expired-hint",
      "当前链接已失效，已停止自动刷新与重连。请回到运行 CLI 团队控制台的终端，重新打开控制台链接。",
    )
    dialog.append(head, body, hint)
    backdrop.appendChild(dialog)
    this.root.appendChild(backdrop)
    this.announce("会话已过期，请从终端重新打开控制台链接")
  }

  private scheduleChatPatch(snapshot: TeamSnapshot): void {
    if (typeof window.requestAnimationFrame !== "function") {
      this.chatController?.patch(snapshot)
      this.renderWatchdogStrip()
      return
    }
    this.pendingChatSnapshot = snapshot
    if (this.chatPatchFrame !== null) return
    this.chatPatchFrame = window.requestAnimationFrame(() => {
      this.chatPatchFrame = null
      const next = this.pendingChatSnapshot
      this.pendingChatSnapshot = null
      if (this.disposed || !next) return
      this.chatController?.patch(next)
      this.renderHeader()
      this.renderWatchdogStrip()
      this.renderStatusbar()
    })
  }

  private hydrateClientSnapshotCache(): void {
    if (this.snapshot || typeof localStorage === "undefined") return
    try {
      const raw = localStorage.getItem(CLIENT_SNAPSHOT_CACHE_KEY)
      if (!raw) return
      const parsed: unknown = JSON.parse(raw)
      const snapshot = normalizeSnapshot(parsed)
      // 本地缓存可能是上一个进程/上一个工作区写下的：只作为“先画框架”的
      // 只读底稿，剥掉审批与看门狗提示，避免把旧按钮当实时态可点击。
      const safeTasks = snapshot.tasks.map((task) => {
        const { approval: _a, pendingApprovals: _p, watchdogPrompt: _w, ...rest } = task
        void _a
        void _p
        void _w
        return rest as TeamTask
      })
      this.snapshot = {
        ...snapshot,
        tasks: safeTasks,
        cached: true,
        cachedAt: snapshot.cachedAt ?? new Date().toISOString(),
      }
      this.loading = false
      if (!this.viewSelectedByUser && snapshot.config.defaultView === "chat") this.view = "chat"
      this.lastSyncAt = snapshot.cachedAt ? new Date(snapshot.cachedAt) : null
    } catch {
      // Ignore corrupt or unavailable local caches; the server snapshot follows.
    }
  }

  private persistClientSnapshot(snapshot: TeamSnapshot): void {
    if (snapshot.cached || typeof localStorage === "undefined") return
    if (this.clientCacheWriteTimer !== null) window.clearTimeout(this.clientCacheWriteTimer)
    this.clientCacheWriteTimer = window.setTimeout(() => {
      this.clientCacheWriteTimer = null
      this.scheduleIdleSnapshotWrite(snapshot)
    }, 30)
  }

  /**
   * 0.24.0 Phase 2 B5: move the cache serialize + localStorage write off the
   * critical path via requestIdleCallback({ timeout: 500 }) so it never competes
   * with a render frame; fall back to setTimeout where the API is missing.
   */
  private scheduleIdleSnapshotWrite(snapshot: TeamSnapshot): void {
    const write = (): void => {
      try {
        const compact = {
          ...snapshot,
          _perf: undefined,
          serverIdentity: undefined,
          delta: undefined,
          tasks: snapshot.tasks.slice(-50).map((task) => ({ ...task, events: task.events.slice(-20) })),
        }
        const text = JSON.stringify(compact)
        if (text.length <= CLIENT_SNAPSHOT_CACHE_MAX_BYTES) localStorage.setItem(CLIENT_SNAPSHOT_CACHE_KEY, text)
      } catch {
        // localStorage may be disabled or full; caching is best-effort.
      }
    }
    const win = window as Window & { requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number }
    if (typeof win.requestIdleCallback === "function") {
      win.requestIdleCallback(write, { timeout: 500 })
    } else {
      window.setTimeout(write, 0)
    }
  }

  private handleVisibility(): void {
    if (this.disposed) return
    if (document.hidden) {
      this.stopPolling()
      return
    }
    if (this.bridgeReady && this.initialized) {
      void this.fetchSnapshot("poll", false)
      this.startPolling()
    }
  }

  async manualRefresh(): Promise<void> {
    if (this.disposed || this.refreshing) return
    if (!this.bridgeReady) {
      await this.start()
      return
    }
    this.refreshing = true
    this.renderHeader()
    const ok = await this.fetchSnapshot("manual", false)
    this.refreshing = false
    this.renderHeader()
    if (ok) {
      this.notify(this.snapshot && this.initialized ? "快照已同步" : "已读取团队快照", "success")
      if (this.snapshot) this.startPolling()
      this.initialized = true
    } else {
      this.notify(`刷新失败：${this.snapshotError || "未知错误"}`, "warn")
    }
  }

  async refreshNow(force = true): Promise<boolean> {
    return this.fetchSnapshot("action", force)
  }

  async checkAllUpdates(silent = false): Promise<void> {
    if (this.disposed || this.updateCheckInFlight) return
    this.updateCheckInFlight = true
    try {
      await this.tool<unknown>("team_provider_probe", { checkUpdate: true, allProviders: true }, "read")
      await this.refreshNow(true)
      if (!silent) this.notify("更新检查完成", "success")
    } catch (error) {
      if (!silent) this.notify(`更新检查失败，已降级显示：${errorText(error)}`, "warn")
    } finally {
      this.updateCheckInFlight = false
    }
  }

  openTaskSession(taskId: string): void {
    if (this.disposed) return
    this.selectedTaskId = taskId
    this.dialogOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    this.fullTaskId = taskId
    this.settingsOpen = false
    this.view = "flow"
    this.render()
    void this.loadTaskDetail(taskId)
    this.announce("已打开完整任务会话")
  }

  async openWorktreeDiff(task: TeamTask, opener?: HTMLElement): Promise<void> {
    if (this.disposed) return
    try {
      const { openDiffDrawer } = await import("./components/diff-drawer.js")
      await openDiffDrawer(this, task, opener)
    } catch (error) {
      this.notify(`无法打开 Diff 抽屉：${errorText(error)}`, "error")
    }
  }

  onSnapshot(listener: (snapshot: TeamSnapshot) => void): () => void {
    this.snapshotListeners.add(listener)
    return () => {
      this.snapshotListeners.delete(listener)
    }
  }

  async openPlaybooks(opener?: HTMLElement): Promise<void> {
    if (this.disposed) return
    try {
      const { openPlaybooksDrawer } = await import("./components/playbooks.js")
      await openPlaybooksDrawer(this, opener)
    } catch (error) {
      this.notify(`无法打开 Playbooks 面板：${errorText(error)}`, "error")
    }
  }

  async loadTaskDetail(taskId: string): Promise<void> {
    if (this.disposed || this.taskDetailLoading.has(taskId)) return
    this.taskDetailLoading.add(taskId)
    try {
      const result = await this.tool<unknown>("team_task_detail", { taskId, eventLimit: 400 }, "read")
      if (this.disposed) return
      const fallback = this.snapshot?.tasks.find((item) => item.id === taskId)
      const detailed = taskDetailFromToolResult(result, fallback)
      if (!detailed) return
      this.taskDetails.set(taskId, detailed)
      this.mergeTaskIntoSnapshot(detailed)
      if (this.fullTaskId === taskId) {
        this.renderFullTaskDialog()
      }
    } catch {
      /* snapshot tail events remain visible */
    } finally {
      this.taskDetailLoading.delete(taskId)
    }
  }

  closeFullTaskSession(): void {
    if (this.disposed || !this.fullTaskId) return
    this.fullTaskId = null
    this.dialogSignature = ""
    this.render()
    const opener = this.dialogOpener
    this.dialogOpener = null
    if (opener?.isConnected) opener.focus({ preventScroll: true })
  }

  switchView(view: AppView): void {
    if (this.disposed) return
    this.viewSelectedByUser = true
    this.view = view
    this.settingsOpen = false
    if (view !== "chat") this.chatController = null
    this.render()
    if (view === "chat") {
      void this.loadProviderModels()
      void this.loadChatResources()
    }
    this.announce(view === "chat" ? "已切换到 CLI 对话" : "已切换到任务流程")
  }

  setActiveChatTask(taskId: string | null): void {
    this.activeChatTaskId = taskId
  }

  async loadChatResources(providerId?: string): Promise<void> {
    if (this.disposed || this.chatResourcesLoading) return
    this.chatResourcesLoading = true
    try {
      const args = providerId ? { providerId } : {}
      const result = await this.tool<unknown>("team_chat_resources", args, "read")
      if (this.disposed) return
      const structured = unwrapStructured(result)
      if (!isRecord(structured)) return
      const skills: ChatSkillItem[] = Array.isArray(structured.skills)
        ? structured.skills
            .filter((item): item is Record<string, unknown> => isRecord(item) && typeof item.id === "string")
            .map((item) => ({
              id: asString(item.id),
              name: asString(item.name, asString(item.id)),
              description: asString(item.description),
              source: asString(item.source, "builtin"),
              originLabel: asString(item.originLabel) || undefined,
              providerId: asString(item.providerId) || undefined,
            }))
        : []
      const mcpServers: ChatMcpItem[] = Array.isArray(structured.mcpServers)
        ? structured.mcpServers
            .filter((item): item is Record<string, unknown> => isRecord(item) && typeof item.name === "string")
            .map((item) => ({
              name: asString(item.name),
              transport: asString(item.transport, "unknown"),
              source: asString(item.source),
              snippet: asString(item.snippet),
            }))
        : []
      const workspaceRoots = Array.isArray(structured.workspaceRoots)
        ? structured.workspaceRoots.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        : []
      this.chatResources = { skills, mcpServers, workspaceRoots }
      if (this.view === "chat" && !this.settingsOpen && this.chatController && this.snapshot) {
        this.chatController.patch(this.snapshot)
      }
    } catch {
      /* 降级：保留已有或空清单，由 chat.ts 展示温和提示 */
    } finally {
      this.chatResourcesLoading = false
    }
  }

  async setConductorProvider(providerId: string): Promise<void> {
    if (this.disposed || !providerId) return
    try {
      await this.tool("team_config_set", { patch: { conductorProviderId: providerId } }, "write")
      const label = this.snapshot?.config.providers[providerId]?.name ?? providerId
      this.notify(`已切换借壳主控 CLI：${label}`, "success")
      await this.refreshNow(true)
    } catch (error) {
      this.notify(`切换主控 CLI 失败：${error instanceof Error ? error.message : String(error)}`, "error")
    }
  }

  async startTeamMeeting(input: {
    topic: string
    conductorProviderId: string
    workerProviderIds: string[]
    mode: "parallel" | "roundtable"
    cwd?: string
  }): Promise<boolean> {
    if (this.disposed) return false
    try {
      const result = await this.tool<{ tasks?: Array<{ id: string }> }>(
        "team_conductor_meeting",
        {
          topic: input.topic,
          conductorProviderId: input.conductorProviderId,
          workerProviderIds: input.workerProviderIds,
          mode: input.mode,
          cwd: input.cwd,
          readOnly: true,
        },
        "write",
      )
      const list = result.tasks ?? []
      const count = list.length || input.workerProviderIds.length
      this.notify(`团队会议已拉起（共 ${count} 个任务）`, "success")
      const focusTask = list.at(-1)
      if (focusTask?.id) this.activeChatTaskId = focusTask.id
      await this.refreshNow(true)
      return true
    } catch (error) {
      this.notify(`拉起团队会议失败：${error instanceof Error ? error.message : String(error)}`, "error")
      return false
    }
  }

  async startChatTurn(input: {
    providerId: string
    cwd: string
    mode: "read" | "edit"
    model?: string
    reasoningEffort?: string
    contextWindow?: string
    skillIds: string[]
    prompt: string
  }): Promise<void> {
    if (this.disposed) return
    const cleanTitle = input.prompt.replace(/\s+/g, " ").trim().slice(0, 60) || "CLI 对话"
    const taskArgs: Record<string, unknown> = {
      providerId: input.providerId,
      title: cleanTitle,
      prompt: input.prompt,
      mode: input.mode,
      cwd: input.cwd || undefined,
      worktree: input.mode === "edit",
      skillIds: input.skillIds,
      origin: "chat",
      ...(input.model ? { model: input.model } : {}),
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
      ...(input.contextWindow ? { contextWindow: input.contextWindow } : {}),
    }
    const result = await this.tool<unknown>(
      "team_delegate",
      {
        title: cleanTitle,
        executionMode: "standalone",
        tasks: [taskArgs],
      },
      "write",
    )
    const structured = unwrapStructured(result)
    const firstRaw =
      isRecord(structured) && Array.isArray(structured.tasks) && structured.tasks.length > 0
        ? structured.tasks[0]
        : isRecord(structured) && isRecord(structured.task)
          ? structured.task
          : undefined
    if (isRecord(firstRaw) && typeof firstRaw.id === "string" && firstRaw.id) {
      this.activeChatTaskId = firstRaw.id
    }
    await this.refreshNow(true)
  }

  async sendChatTurn(
    taskId: string,
    prompt: string,
    overrides?: {
      model?: string
      reasoningEffort?: string
      contextWindow?: string
      skillIds?: string[]
      mode?: "read" | "edit"
    },
  ): Promise<void> {
    if (this.disposed) return
    const result = await this.tool<unknown>(
      "team_send",
      {
        taskId,
        prompt,
        // 空串表示“清除任务级模型回到 CLI 默认”，因此用 !== undefined 判定而非真值。
        ...(overrides?.model !== undefined ? { model: overrides.model } : {}),
        ...(overrides?.reasoningEffort !== undefined && overrides.reasoningEffort !== ""
          ? { reasoningEffort: overrides.reasoningEffort }
          : {}),
        ...(overrides?.contextWindow !== undefined && overrides.contextWindow !== ""
          ? { contextWindow: overrides.contextWindow }
          : {}),
        ...(overrides?.skillIds !== undefined ? { skillIds: overrides.skillIds } : {}),
        ...(overrides?.mode ? { mode: overrides.mode } : {}),
      },
      "write",
    )
    const updated = taskDetailFromToolResult(result, this.snapshot?.tasks.find((item) => item.id === taskId))
    if (updated) this.mergeTaskIntoSnapshot(updated)
    await this.refreshNow(true)
  }

  async closeChatSession(taskId: string): Promise<void> {
    if (this.disposed) return
    const result = await this.tool<unknown>("team_chat_close", { taskId }, "write")
    const updated = taskDetailFromToolResult(result, this.snapshot?.tasks.find((item) => item.id === taskId))
    if (updated) this.mergeTaskIntoSnapshot(updated)
    this.notify("已关闭当前 ACP 热会话", "info")
    await this.refreshNow(true)
  }

  getSessionScroll(taskId: string): { top: number; atBottom: boolean } | undefined {
    return this.sessionScrollStates.get(taskId)
  }

  setSessionScroll(taskId: string, state: { top: number; atBottom: boolean }): void {
    this.sessionScrollStates.set(taskId, state)
  }

  openSettings(): void {
    if (this.disposed) return
    this.settingsOpen = true
    this.chatController = null
    this.render()
    void this.loadProviderModels()
    this.announce("已打开团队设置")
  }

  openProviderSettings(providerId: string): void {
    if (this.disposed) return
    this.settingsFocusProviderId = providerId
    this.expandedProviders.add(providerId)
    this.settingsOpen = true
    this.render()
    void this.loadProviderModels()
    this.announce("已打开 provider 设置")
  }

  openAntigravityAcpSnippet(): void {
    if (this.disposed) return
    this.fullTaskId = null
    this.settingsOpenAgySnippet = true
    this.openProviderSettings("antigravity")
  }

  openFeatureSettings(name: string): void {
    if (this.disposed) return
    this.fullTaskId = null
    this.settingsTab = "advanced"
    this.settingsFocusFeatureSwitch = name
    this.openSettings()
  }

  private shouldDeferSettingsRender(): boolean {
    if (!this.settingsOpen) return true
    const active = document.activeElement
    return (
      active instanceof HTMLElement &&
      this.mainEl.contains(active) &&
      (active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        active instanceof HTMLSelectElement ||
        active.isContentEditable)
    )
  }

  async loadProviderModels(providerId?: string, options: { force?: boolean } = {}): Promise<void> {
    if (this.disposed) return
    const force = options.force === true
    if (providerId) {
      if (this.modelsLoadingProviders.has(providerId)) return
      this.modelsLoadingProviders.add(providerId)
      try {
        const result = await this.tool<unknown>(
          "team_provider_models",
          force ? { providerId, force: true } : { providerId },
          "read",
        )
        if (this.disposed) return
        this.providerModels = { ...this.providerModels, ...providerModelsFromToolResult(result) }
        if (this.settingsOpen && !this.shouldDeferSettingsRender()) this.render()
      } catch (error) {
        if (!this.disposed) this.notify(`读取 CLI 模型配置失败：${errorText(error)}`, "warn")
      } finally {
        this.modelsLoadingProviders.delete(providerId)
      }
      return
    }
    if (this.modelsAllLoading) return
    this.modelsAllLoading = true
    try {
      if (force) {
        const result = await this.tool<unknown>("team_provider_models", { force: true }, "read")
        if (this.disposed) return
        this.providerModels = { ...this.providerModels, ...providerModelsFromToolResult(result) }
        if (this.settingsOpen && !this.shouldDeferSettingsRender()) this.render()
        return
      }
      const fastResult = await this.tool<unknown>("team_provider_models", { cachedOnly: true }, "read")
      if (this.disposed) return
      this.providerModels = { ...this.providerModels, ...providerModelsFromToolResult(fastResult) }
      if (this.settingsOpen && !this.shouldDeferSettingsRender()) this.render()
      const structured = unwrapStructured(fastResult)
      const staleIds =
        isRecord(structured) && Array.isArray(structured.staleProviderIds)
          ? structured.staleProviderIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
          : []
      if (!staleIds.length) return
      const CONCURRENCY = 2
      for (let index = 0; index < staleIds.length; index += CONCURRENCY) {
        if (this.disposed) break
        const batch = staleIds.slice(index, index + CONCURRENCY)
        await Promise.all(
          batch.map(async (id) => {
            if (this.disposed || this.modelsLoadingProviders.has(id)) return
            this.modelsLoadingProviders.add(id)
            try {
              const refreshed = await this.tool<unknown>("team_provider_models", { providerId: id }, "read")
              if (this.disposed) return
              this.providerModels = { ...this.providerModels, ...providerModelsFromToolResult(refreshed) }
              if (this.settingsOpen && !this.shouldDeferSettingsRender()) this.render()
            } catch {
              /* cached/local models already displayed */
            } finally {
              this.modelsLoadingProviders.delete(id)
            }
          }),
        )
      }
    } catch (error) {
      if (!this.disposed) this.notify(`读取 CLI 模型配置失败：${errorText(error)}`, "warn")
    } finally {
      this.modelsAllLoading = false
    }
  }

  closeSettings(): void {
    if (this.disposed) return
    if (this.pendingConfigPatch) void this.flushPendingConfig()
    this.settingsOpen = false
    this.render()
    this.announce("已返回团队视图")
  }

  async confirmCancelTask(task: TeamTask, opener?: HTMLButtonElement): Promise<boolean> {
    if (this.disposed || this.cancelPending.has(task.id)) return false
    const confirmed = await confirmAction({
      title: "停止这个任务？",
      message: `将向 ${task.providerName || task.providerId} 发送一次取消请求，终止进程树。已有 worktree 会保留，不会自动删除。`,
      detail: `${task.title}\n任务 ID：${task.id}\n状态：${task.status}`,
      confirmLabel: "发送取消请求",
      danger: true,
    })
    if (!confirmed || this.disposed) return false
    this.cancelPending.add(task.id)
    if (opener) opener.disabled = true
    try {
      const result = await this.tool<unknown>("team_cancel", { taskId: task.id, reason: "控制台用户取消" }, "write")
      const updated = taskDetailFromToolResult(result, task)
      if (updated) this.mergeTaskIntoSnapshot(updated)
      this.notify("取消请求已发送", "success")
      await this.refreshNow(true)
      return true
    } catch (error) {
      const timeout = errorIsTimeout(error)
      this.notify(
        timeout ? `取消请求未确认：${errorText(error)} 未自动重试，请刷新核对。` : `取消失败：${errorText(error)}`,
        "warn",
      )
      if (timeout) void this.refreshNow(true)
      return false
    } finally {
      this.cancelPending.delete(task.id)
      if (opener?.isConnected) opener.disabled = false
    }
  }

  async decideWatchdog(taskId: string, action: "continue" | "extend" | "terminate", extendMs?: number): Promise<boolean> {
    try {
      const result = await this.tool<unknown>(
        "team_watchdog_decision",
        { taskId, action, ...(extendMs !== undefined ? { extendMs } : {}) },
        "write",
      )
      if (extractCallToolError(result)) throw new Error(extractCallToolError(result) ?? "看门狗决定失败")
      this.notify(action === "terminate" ? "已确认终止任务并保留现场" : action === "extend" ? "已延长看门狗等待阈值" : "已继续等待", "success")
      await this.refreshNow(true)
      return true
    } catch (error) {
      this.notify(`看门狗决定失败：${errorText(error)}`, "error")
      return false
    }
  }

  async retryTask(task: TeamTask, opener?: HTMLButtonElement): Promise<boolean> {
    if (this.disposed || this.recoveryPending.has(task.id)) return false
    this.recoveryPending.add(task.id)
    if (opener) opener.disabled = true
    try {
      const result = await this.tool<unknown>("team_task_retry", { taskId: task.id, reason: "控制台用户原地重试" }, "write")
      const updated = taskDetailFromResult(result, task)
      if (updated) this.mergeTaskIntoSnapshot(updated)
      this.notify("已原地重试并重新排队", "success")
      await this.refreshNow(true)
      return true
    } catch (error) {
      this.notify(`原地重试失败：${errorText(error)}`, "warn")
      return false
    } finally {
      this.recoveryPending.delete(task.id)
      if (opener?.isConnected) opener.disabled = false
    }
  }

  async previewTakeover(taskId: string, providerId: string): Promise<import("./components/task-session.js").TakeoverPreviewData> {
    const result = await this.tool<unknown>(
      "team_task_detail",
      { taskId, takeoverPreview: true, takeoverProviderId: providerId },
      "read",
    )
    const sc = unwrapStructured(result)
    const rec = isRecord(sc) ? sc : {}
    const data = isRecord(rec.takeoverRelay) ? rec.takeoverRelay : rec
    const check = isRecord(rec.takeoverCheck) ? rec.takeoverCheck : undefined
    const text = asString(data.text)
    const contextDigest = asString(data.contextDigest)
    if (!contextDigest) throw new Error("接力预览缺少 contextDigest")
    return {
      text,
      contextDigest,
      includedTaskIds: Array.isArray(data.includedTaskIds) ? data.includedTaskIds.filter((x): x is string => typeof x === "string") : undefined,
      redactionCount: typeof data.redactionCount === "number" ? data.redactionCount : 0,
      truncated: data.truncated === true,
      charCount: typeof data.charCount === "number" ? data.charCount : text.length,
      ...(check ? { canTakeover: check.canTakeover !== false, reason: asString(check.reason) || undefined } : {}),
    }
  }

  async takeoverTask(task: TeamTask, providerId: string, opener?: HTMLButtonElement, contextDigest?: string): Promise<boolean> {
    if (this.disposed || !providerId || this.recoveryPending.has(task.id)) return false
    this.recoveryPending.add(task.id)
    if (opener) opener.disabled = true
    try {
      const args: Record<string, unknown> = { taskId: task.id, providerId, reason: `控制台用户改派 ${providerId} 接盘` }
      if (contextDigest) args.contextDigest = contextDigest
      const result = await this.tool<unknown>("team_task_takeover", args, "write")
      const updated = taskDetailFromResult(result, task)
      if (updated) this.mergeTaskIntoSnapshot(updated)
      this.notify(`已切换由 ${providerId} 接盘并重新排队`, "success")
      await this.refreshNow(true)
      return true
    } catch (error) {
      this.notify(`换人接盘失败：${errorText(error)}`, "warn")
      return false
    } finally {
      this.recoveryPending.delete(task.id)
      if (opener?.isConnected) opener.disabled = false
    }
  }

  async respondApproval(
    task: TeamTask,
    decision: "allow" | "deny",
    opener?: HTMLButtonElement,
    command?: string,
    approvalId?: string,
  ): Promise<boolean> {
    if (this.disposed || this.approvalPending.has(task.id)) return false
    this.approvalPending.add(task.id)
    if (opener) opener.disabled = true
    try {
      const result = await this.tool<unknown>(
        "team_approve",
        {
          taskId: task.id,
          ...(approvalId ? { approvalId } : {}),
          decision,
          ...(decision === "allow" && command?.trim() ? { command: command.trim() } : {}),
        },
        "write",
      )
      const updated = taskDetailFromToolResult(result, task)
      if (updated) this.mergeTaskIntoSnapshot(updated)
      this.notify(decision === "allow" ? "已允许 CLI 继续执行" : "已拒绝 CLI 授权请求", decision === "allow" ? "success" : "warn")
      await this.refreshNow(true)
      return true
    } catch (error) {
      this.notify(`授权回传失败：${errorText(error)}`, "warn")
      void this.refreshNow(false)
      return false
    } finally {
      this.approvalPending.delete(task.id)
      if (opener?.isConnected) opener.disabled = false
    }
  }

  async respondApprovalBatch(input: {
    items: Array<{ taskId: string; approvalId: string; command?: string }>
    decision: "allow" | "deny"
    batchDigest: string
    note?: string
  }): Promise<boolean> {
    if (this.disposed || !input.items.length) return false
    if (!input.batchDigest) {
      this.notify("批量审批摘要尚未就绪，正在刷新最新待审状态", "warn")
      void this.refreshNow(true)
      return false
    }
    if (input.items.some((item) => this.approvalPending.has(item.taskId))) return false
    for (const item of input.items) this.approvalPending.add(item.taskId)
    try {
      await this.tool<unknown>(
        "team_approve_batch",
        {
          decision: input.decision,
          batchDigest: input.batchDigest,
          items: input.items,
          ...(input.note ? { note: input.note } : {}),
        },
        "write",
      )
      this.notify(
        input.decision === "allow"
          ? `已批量允许 ${input.items.length} 项 CLI 授权请求`
          : `已批量拒绝 ${input.items.length} 项 CLI 授权请求`,
        input.decision === "allow" ? "success" : "warn",
      )
      await this.refreshNow(true)
      return true
    } catch (error) {
      this.notify(`批量审批失败：${errorText(error)}`, "warn")
      void this.refreshNow(true)
      return false
    } finally {
      for (const item of input.items) this.approvalPending.delete(item.taskId)
    }
  }

  async addOptionalProvider(providerId: string, label: string): Promise<boolean> {
    if (this.disposed || this.configBusyFlag) return false
    this.configBusyFlag = true
    try {
      await this.tool<unknown>("team_provider_add", { providerId }, "write")
      this.notify(`已添加 ${label}`, "success")
      await this.refreshNow(true)
      return true
    } catch (error) {
      this.notify(`添加 ${label} 失败：${errorText(error)}`, "error")
      return false
    } finally {
      this.configBusyFlag = false
      this.render()
    }
  }

  async removeOptionalProvider(providerId: string, label: string): Promise<boolean> {
    if (this.disposed || this.configBusyFlag) return false
    this.configBusyFlag = true
    try {
      await this.tool<unknown>("team_provider_remove", { providerId }, "write")
      this.expandedProviders.delete(providerId)
      this.notify(`已移除 ${label}`, "success")
      await this.refreshNow(true)
      return true
    } catch (error) {
      this.notify(`移除 ${label} 失败：${errorText(error)}`, "error")
      return false
    } finally {
      this.configBusyFlag = false
      this.render()
    }
  }

  get chatSendKey(): ChatSendKey {
    return this.snapshot?.config.chatSendKey === "mod-enter" ? "mod-enter" : "enter"
  }

  setChatSendKey(mode: ChatSendKey): void {
    this.queueConfigPatch({ chatSendKey: mode }, mode === "enter" ? "Enter 发送已保存" : "Ctrl/Cmd+Enter 发送已保存")
  }

  async discoverWsl(distro?: string): Promise<void> {
    if (this.disposed || this.wslDiscovery.loading) return
    this.wslDiscovery = { ...this.wslDiscovery, loading: true, error: undefined }
    if (this.settingsOpen) this.render()
    try {
      const result = await this.tool<unknown>("team_wsl_discover", distro ? { distro } : {}, "read")
      const structured = unwrapStructured(result)
      const data = isRecord(structured) ? structured : {}
      const distros = Array.isArray(data.distros) ? data.distros.filter((d): d is string => typeof d === "string") : []
      const commands = Array.isArray(data.commands)
        ? data.commands.filter(isRecord).map((c) => ({
            id: asString(c.id),
            name: asString(c.name),
            executable: asString(c.executable),
            path: asString(c.path),
            alreadyAdded: c.alreadyAdded === true,
          }))
        : []
      this.wslDiscovery = {
        loading: false,
        available: data.available === true,
        distros,
        distro: asString(data.distro),
        commands,
        error: asString(data.note) || undefined,
      }
    } catch (error) {
      this.wslDiscovery = { ...this.wslDiscovery, loading: false, error: errorText(error) }
      this.notify(`扫描 WSL 失败：${errorText(error)}`, "warn")
    }
    if (this.settingsOpen) this.render()
  }

  async addWslCli(item: { id: string; name: string; executable: string; path: string }, distro: string): Promise<boolean> {
    const providerId = `wsl-${item.id}`
    const catalog = providerCatalogEntry(item.id)
    const args = catalog?.promptArgs?.length ? catalog.promptArgs : ["-p"]
    const ok = await this.saveConfig(
      {
        wsl: { enabled: true, distro },
        providers: {
          [providerId]: {
            id: providerId,
            name: `${item.name} (WSL)`,
            executable: item.path,
            enabled: true,
            color: catalog?.color ?? "#6b7280",
            commands: { version: catalog?.commands.version ?? ["--version"] },
            custom: {
              id: providerId,
              name: `${item.name} (WSL)`,
              executable: item.path,
              args,
              promptMode: "arg",
              outputFormat: "text",
              color: catalog?.color ?? "#6b7280",
            },
          },
        },
      },
      `已加入 ${item.name} (WSL)`,
    )
    if (ok) {
      this.wslDiscovery = {
        ...this.wslDiscovery,
        commands: this.wslDiscovery.commands.map((c) => (c.path === item.path ? { ...c, alreadyAdded: true } : c)),
      }
      void this.tool("team_provider_probe", { providerId, checkUpdate: false }, "read")
        .then(() => this.refreshNow(false))
        .catch(() => undefined)
    }
    return ok
  }

  getAutoSaveStatus(scope = "global"): { state: AutoSaveState; text: string } {
    return this.autosaveByScope.get(scope) ?? { state: "idle", text: "自动保存已就绪" }
  }

  private setAutoSaveStatus(state: AutoSaveState, text: string, scope = "global"): void {
    this.autosaveByScope.set(scope, { state, text })
    if (scope === "global") {
      this.configAutoSaveState = state
      this.configAutoSaveText = text
    }
    this.root.querySelectorAll<HTMLElement>(".autosave-pill").forEach((pill) => {
      const pillScope = pill.dataset.autosaveScope || "global"
      if (pillScope !== scope) return
      pill.dataset.autosaveState = state
      pill.textContent = text
    })
  }

  private inferPatchScope(patch: Record<string, unknown>, explicitScope?: string): string {
    if (explicitScope) return explicitScope
    const providers = patch.providers
    if (isRecord(providers)) {
      const keys = Object.keys(providers)
      if (keys.length === 1) return `provider:${keys[0]}`
    }
    return "global"
  }

  queueConfigPatch(patch: Record<string, unknown>, label = "已自动保存", scope?: string): void {
    if (this.disposed) return
    const nextScope = this.inferPatchScope(patch, scope)
    this.pendingConfigScopes.add(nextScope)
    this.pendingConfigScope = this.pendingConfigScopes.size > 1 ? "global" : nextScope
    this.pendingConfigPatch = mergeConfigPatch(this.pendingConfigPatch, patch)
    this.pendingConfigLabel = label
    this.setAutoSaveStatus("dirty", "待保存…", nextScope)
    if (this.autoSaveTimer !== null) {
      window.clearTimeout(this.autoSaveTimer)
    }
    this.autoSaveTimer = window.setTimeout(() => {
      this.autoSaveTimer = null
      void this.flushPendingConfig()
    }, AUTOSAVE_DEBOUNCE_MS)
  }

  async flushPendingConfig(): Promise<boolean> {
    if (this.autoSaveTimer !== null) {
      window.clearTimeout(this.autoSaveTimer)
      this.autoSaveTimer = null
    }
    if (this.autoSavePromise) return this.autoSavePromise
    const run = async (): Promise<boolean> => {
      let ok = true
      while (this.pendingConfigPatch && !this.disposed) {
        if (this.configBusyFlag) {
          await new Promise((resolve) => window.setTimeout(resolve, 60))
          continue
        }
        const patch = this.pendingConfigPatch
        const label = this.pendingConfigLabel
        const scopes = [...this.pendingConfigScopes]
        if (!scopes.length) scopes.push(this.pendingConfigScope)
        this.pendingConfigPatch = null
        this.pendingConfigScopes.clear()
        for (const s of scopes) this.setAutoSaveStatus("saving", "保存中…", s)
        this.configBusyFlag = true
        try {
          const result = await this.tool<unknown>("team_config_set", { patch }, "write")
          this.configBusyFlag = false
          this.applyConfigResult(result)
          if (!this.pendingConfigPatch) {
            for (const s of scopes) this.setAutoSaveStatus("saved", label, s)
          }
          if (!this.shouldDeferSettingsRender()) this.render()
        } catch (error) {
          this.configBusyFlag = false
          ok = false
          const msg = `${configFailureLabel(label)}：${errorText(error)}`
          for (const s of scopes) this.setAutoSaveStatus("error", msg, s)
          this.notify(msg, errorIsTimeout(error) ? "warn" : "error")
          break
        }
      }
      if (ok && !this.disposed) {
        await this.refreshNow(false)
      }
      return ok
    }
    this.autoSavePromise = run().finally(() => {
      this.autoSavePromise = null
    })
    return this.autoSavePromise
  }

  async saveConfig(patch: Record<string, unknown>, label: string): Promise<boolean> {
    if (this.disposed || this.configBusyFlag) return false
    if (this.pendingConfigPatch) await this.flushPendingConfig()
    this.configBusyFlag = true
    try {
      const result = await this.tool<unknown>("team_config_set", { patch }, "write")
      this.configBusyFlag = false
      this.applyConfigResult(result)
      this.notify(label, "success")
      this.render()
      await this.refreshNow(false)
      return true
    } catch (error) {
      this.configBusyFlag = false
      const timeout = errorIsTimeout(error)
      this.notify(`${configFailureLabel(label)}：${errorText(error)}${timeout ? " 未自动重试。" : ""}`, timeout ? "warn" : "error")
      if (timeout) await this.refreshNow(true)
      return false
    }
  }

  async tool<T>(name: string, args: Record<string, unknown>, mode: "read" | "write" = "read"): Promise<T> {
    const result = await this.bridge.callTool<T>(name, args, mode)
    const error = extractCallToolError(result)
    if (error) throw new Error(error)
    return result
  }

  setHealth(providerId: string, health: ProviderHealth): void {
    if (!this.snapshot) return
    this.snapshot.health[providerId] = health
  }

  mergeTaskIntoSnapshot(task: TeamTask): void {
    if (!this.snapshot) return
    const index = this.snapshot.tasks.findIndex((entry) => entry.id === task.id)
    if (index >= 0) {
      this.snapshot.tasks[index] = { ...this.snapshot.tasks[index], ...task }
    } else {
      this.snapshot.tasks.push(task)
    }
  }

  private applyConfigResult(result: unknown): void {
    if (!this.snapshot) return
    const structured = result && isRecord(result) && isRecord(result.structuredContent) ? result.structuredContent : null
    if (!structured || !isRecord(structured.config)) return
    try {
      this.snapshot = normalizeSnapshot({ ...this.snapshot, config: structured.config })
    } catch {
      /* snapshot refresh will reconcile */
    }
  }

  async copyText(text: string, label: string): Promise<void> {
    const ok = await copyToClipboard(text)
    this.notify(ok ? `${label}已复制` : `${label}复制失败，请手动选择文本`, ok ? "success" : "error")
  }

  async openExternal(url: string, label: string): Promise<void> {
    if (!url) {
      this.notify("没有可打开的地址", "info")
      return
    }
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      this.notify("链接格式无效", "error")
      return
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      this.notify("只允许打开 http(s) 链接", "error")
      return
    }
    if (!this.bridge.hasCapability("openLinks")) {
      await this.copyText(url, `${label}链接（宿主不支持打开链接）`)
      return
    }
    try {
      const ok = await this.bridge.openLink(url)
      if (ok) {
        this.notify(`${label}已在宿主打开`, "success")
        return
      }
      await this.copyText(url, `${label}链接`)
    } catch (error) {
      this.notify(`打开链接未确认：${errorText(error)}`, "warn")
      await this.copyText(url, `${label}链接`)
    }
  }

  notify(message: string, tone: ToastTone = "info"): void {
    if (this.disposed) return
    const toast = el("div", `toast toast-${tone}`)
    const toastIcons: Record<ToastTone, IconName> = {
      success: "check",
      warn: "alert",
      error: "alert",
      info: "terminal",
    }
    toast.appendChild(icon(toastIcons[tone], 13))
    const text = el("span", "toast-text")
    text.textContent = message
    toast.appendChild(text)
    const close = document.createElement("button")
    close.type = "button"
    close.className = "toast-close"
    close.setAttribute("aria-label", "关闭通知")
    close.appendChild(icon("close", 11))
    toast.appendChild(close)
    this.toastEl.appendChild(toast)
    while (this.toastEl.childElementCount > 3) this.toastEl.firstElementChild?.remove()
    const timer = window.setTimeout(() => {
      this.toastTimers.delete(timer)
      toast.remove()
    }, tone === "warn" || tone === "error" ? 8000 : 4000)
    this.toastTimers.add(timer)
    close.addEventListener("click", () => {
      window.clearTimeout(timer)
      this.toastTimers.delete(timer)
      toast.remove()
    })
    this.announce(message)
  }

  announce(message: string): void {
    if (this.disposed) return
    if (this.announceTimer !== null) window.clearTimeout(this.announceTimer)
    this.liveEl.textContent = ""
    this.announceTimer = window.setTimeout(() => {
      this.announceTimer = null
      this.liveEl.textContent = message
    }, 40)
  }

  render(): void {
    if (this.disposed) return
    this.applyTheme()
    this.renderHeader()
    this.renderStatusbar()
    this.renderNotice()
    this.renderWatchdogStrip()
    this.renderViewTabs()
    if (this.view === "chat" && !this.settingsOpen && this.snapshot && this.chatController && this.chatController.root.isConnected) {
      this.chatController.patch(this.snapshot)
      this.renderFullTaskDialog()
      return
    }
    this.chatController = null
    const focusKey =
      document.activeElement instanceof HTMLElement && this.mainEl.contains(document.activeElement)
        ? document.activeElement.closest<HTMLElement>("[data-focus-key]")?.dataset.focusKey
        : undefined
    const scrollTop = this.mainEl.scrollTop
    this.mainEl.replaceChildren()
    if (this.settingsOpen && this.snapshot) {
      this.mainEl.setAttribute("aria-label", "团队设置")
      renderSettings(this, this.snapshot, this.mainEl)
    } else if (!this.snapshot && this.loading) {
      this.mainEl.setAttribute("aria-label", "正在连接")
      this.mainEl.appendChild(this.renderLoading())
    } else if (!this.snapshot) {
      this.mainEl.setAttribute("aria-label", "连接错误")
      this.mainEl.appendChild(this.renderFatal())
    } else if (this.view === "chat") {
      this.mainEl.setAttribute("aria-label", "CLI 对话")
      this.chatController = renderChat(this, this.snapshot, this.mainEl)
    } else {
      this.mainEl.setAttribute("aria-label", "任务流程")
      this.flowRenderCount += 1
      this.mainEl.dataset.flowRenders = String(this.flowRenderCount)
      renderFlow(this, this.snapshot, this.mainEl)
    }
    this.mainEl.scrollTop = scrollTop
    this.renderFullTaskDialog()
    if (focusKey) {
      const target = this.mainEl.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(focusKey)}"]`)
      if (target) target.focus({ preventScroll: true })
      else this.restoreFlowFocus()
    } else {
      this.restoreFlowFocus()
    }
  }

  /**
   * A poll rebuilds the view with `replaceChildren`, which drops the focus the
   * user had put on a canvas node. Restore it from the persisted node id.
   */
  private restoreFlowFocus(): void {
    if (this.disposed || !this.flowFocusTaskId) return
    if (this.settingsOpen || this.fullTaskId) return
    const active = document.activeElement
    if (active instanceof HTMLElement && this.mainEl.contains(active)) return
    const target = this.mainEl.querySelector<HTMLElement>(
      `.flow-canvas [data-task-id="${CSS.escape(this.flowFocusTaskId)}"]`,
    )
    target?.focus({ preventScroll: true })
  }

  private renderFullTaskDialog(): void {
    if (!this.fullTaskId || !this.snapshot) {
      this.root.querySelectorAll(".task-dialog-backdrop").forEach((node) => node.remove())
      this.dialogSignature = ""
      return
    }
    const task = this.snapshot.tasks.find((item) => item.id === this.fullTaskId)
    if (!task) {
      this.fullTaskId = null
      this.root.querySelectorAll(".task-dialog-backdrop").forEach((node) => node.remove())
      this.dialogSignature = ""
      return
    }
    // Reuse the existing dialog unless the task or its events actually changed.
    // Rebuilding on every poll would drop focus and unsaved approval input
    // (MINOR-10).
    const signature = `${task.id}|${task.status}|${task.events.length}|${task.events.at(-1)?.seq ?? 0}|${task.approval?.status ?? ""}`
    const existing = this.root.querySelector<HTMLElement>(".task-dialog-backdrop")
    if (existing && this.dialogSignature === signature) return
    const scroller = existing?.querySelector<HTMLElement>(".session-scroll")
    const previousScroll = scroller?.scrollTop ?? this.dialogScrollTop
    const previousFocusKey = document.activeElement instanceof HTMLElement
      ? document.activeElement.closest<HTMLElement>("[data-dialog-focus]")?.dataset.dialogFocus
      : undefined
    existing?.remove()

    const provider = this.providers.find((item) => item.id === task.providerId)
    const backdrop = el("div", "task-dialog-backdrop")
    backdrop.setAttribute("role", "presentation")
    const panel = el("section", "task-dialog")
    panel.setAttribute("role", "dialog")
    panel.setAttribute("aria-modal", "true")
    panel.setAttribute("aria-label", `完整会话：${task.title}`)
    const head = el("div", "task-dialog-head")
    const copy = el("div", "task-dialog-title")
    const eyebrow = el("span", "eyebrow")
    eyebrow.textContent = `完整会话 · ${task.providerName || task.providerId}`
    const title = el("h2")
    title.textContent = task.title
    title.title = task.title
    copy.append(eyebrow, title)
    const close = iconButton("关闭完整会话", "close", "icon-btn")
    close.dataset.dialogFocus = "close"
    close.addEventListener("click", () => this.closeFullTaskSession())
    head.append(copy, close)
    panel.appendChild(head)
    panel.appendChild(renderTaskSession(this, task, provider))
    // Simple focus trap: Tab cycles within the dialog.
    panel.addEventListener("keydown", (event) => {
      if (event.key !== "Tab") return
      const focusable = Array.from(panel.querySelectorAll<HTMLElement>(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
      )).filter((node) => !node.hasAttribute("disabled") && node.offsetParent !== null)
      if (focusable.length === 0) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    })
    backdrop.appendChild(panel)
    backdrop.addEventListener("click", (event) => {
      if (event.target === backdrop) this.closeFullTaskSession()
    })
    this.root.appendChild(backdrop)
    this.dialogSignature = signature
    requestAnimationFrame(() => {
      const nextScroller = panel.querySelector<HTMLElement>(".session-scroll")
      if (nextScroller) nextScroller.scrollTop = previousScroll
      if (previousFocusKey) {
        panel.querySelector<HTMLElement>(`[data-dialog-focus="${CSS.escape(previousFocusKey)}"]`)?.focus({ preventScroll: true })
      } else if (!existing) {
        close.focus({ preventScroll: true })
      }
    })
  }

  private renderViewTabs(): void {
    this.viewTabsEl.replaceChildren()
    this.viewTabsEl.hidden = false
    const tabs: Array<{ key: "flow" | "chat" | "settings"; label: string; icon: IconName }> = [
      { key: "flow", label: "流程", icon: "branch" },
      { key: "chat", label: "对话", icon: "dialogs" },
      { key: "settings", label: "设置", icon: "settings" },
    ]
    for (const tab of tabs) {
      const active = tab.key === "settings" ? this.settingsOpen : !this.settingsOpen && this.view === tab.key
      const button = el("button", `view-tab${active ? " is-active" : ""}`)
      button.type = "button"
      button.dataset.viewTab = tab.key
      button.setAttribute("role", "tab")
      button.setAttribute("aria-selected", String(active))
      if (tab.key !== "flow" && !this.snapshot) button.disabled = true
      button.appendChild(icon(tab.icon, 13))
      button.appendChild(document.createTextNode(tab.label))
      button.addEventListener("click", () => {
        if (tab.key === "settings") {
          if (this.snapshot) this.openSettings()
        } else {
          this.switchView(tab.key)
        }
      })
      this.viewTabsEl.appendChild(button)
    }
    const playbookBtn = el("button", "btn btn-quiet btn-small view-playbook-btn")
    playbookBtn.type = "button"
    playbookBtn.dataset.openPlaybooks = ""
    playbookBtn.disabled = !this.snapshot
    playbookBtn.title = "多 CLI Playbooks 协作模板"
    playbookBtn.appendChild(icon("book", 13))
    playbookBtn.appendChild(document.createTextNode("模板"))
    playbookBtn.addEventListener("click", () => {
      if (this.snapshot) void this.openPlaybooks(playbookBtn)
    })
    this.viewTabsEl.appendChild(playbookBtn)
  }

  private renderLoading(): HTMLElement {
    const panel = el("div", "state-panel loading-panel")
    panel.appendChild(icon("terminal", 24))
    const h2 = el("h2")
    h2.textContent = "正在连接 MCP Apps 宿主"
    const p = el("p")
    p.textContent = this.connectionDetail || "正在等待宿主完成连接初始化。"
    p.setAttribute("role", "status")
    const track = el("div", "loading-track")
    track.setAttribute("aria-hidden", "true")
    track.appendChild(document.createElement("span"))
    const steps = el("ol", "boot-steps")
    const items = [
      { text: "注册宿主消息监听", done: true },
      { text: "与宿主建立连接", done: this.bridgeReady, active: !this.bridgeReady },
      { text: "读取团队快照并渲染", done: this.snapshot !== null, active: this.bridgeReady && !this.snapshot },
    ]
    for (const item of items) {
      const li = el("li")
      if (item.done) li.classList.add("is-done")
      if (item.active) li.classList.add("is-active")
      const mark = el("span", "boot-mark")
      mark.appendChild(icon(item.done ? "check" : item.active ? "clock" : "terminal", 10))
      const text = el("span")
      text.textContent = item.text
      li.append(mark, text)
      steps.appendChild(li)
    }
    const hint = el("p", "state-hint")
    hint.textContent = "页面只能在兼容 MCP Apps 的宿主中读取团队状态；失败时不会自动重试写操作。"
    panel.append(h2, p, track, steps, hint)
    return panel
  }

  private renderFatal(): HTMLElement {
    const panel = el("div", "state-panel fatal-panel")
    panel.setAttribute("role", "alert")
    const mark = el("div", "fatal-mark")
    mark.appendChild(icon("alert", 22))
    const h2 = el("h2")
    h2.textContent = this.bridgeReady ? "暂时无法读取团队快照" : "无法连接 MCP Apps 宿主"
    const p = el("p")
    p.textContent = this.snapshotError || this.connectionDetail || "宿主桥接未就绪。"
    const guidance = el("p", "state-hint")
    guidance.textContent = /不在宿主 iframe|no_parent/i.test(p.textContent)
      ? "请从宿主中的 CLI 团队控制台入口打开；独立浏览器标签页无法使用 postMessage 桥接。"
      : "页面只通过标准 MCP Apps 桥接调用同一 Server，不读取本地文件、不自动重试写操作。"
    const actions = el("div", "state-actions")
    const retry = el("button", "btn btn-primary")
    retry.type = "button"
    retry.textContent = this.bridgeReady ? "重试读取快照" : "重试连接"
    retry.addEventListener("click", () => {
      retry.disabled = true
      if (this.bridgeReady) {
        void this.refreshNow(true).then((ok) => {
          retry.disabled = false
          if (!ok) this.notify(`重试失败：${this.snapshotError}`, "warn")
        })
      } else {
        void this.start()
      }
    })
    const settings = el("button", "btn btn-quiet")
    settings.type = "button"
    settings.textContent = "团队设置"
    settings.disabled = !this.snapshot
    settings.addEventListener("click", () => this.openSettings())
    actions.append(retry, settings)
    panel.append(mark, h2, p, guidance, actions)
    return panel
  }

  private renderHeader(): void {
    if (this.disposed) return
    this.markDirtyViewSlice("header")
    const labels: Record<ConnectionState, string> = {
      connecting: "连接中",
      connected: "已连接",
      degraded: "同步异常",
      disconnected: "未连接",
    }
    this.connectionEl.dataset.state = this.connection
    this.connectionText.textContent = labels[this.connection]
    this.connectionEl.title = this.connectionDetail || labels[this.connection]
    this.connectionEl.setAttribute("aria-label", `连接状态：${labels[this.connection]}。${this.connectionDetail}`)
    this.refreshBtn.disabled = !this.bridgeReady || this.refreshing || this.bootstrapping
    this.refreshBtn.classList.toggle("is-spinning", this.refreshing)
    this.settingsBtn.disabled = !this.snapshot
    this.settingsBtn.setAttribute("aria-pressed", String(this.settingsOpen))
    this.settingsBtn.classList.toggle("is-active", this.settingsOpen)
    const counts = summaryCounts(this.scopedTasks)
    const values = { running: counts.running, queued: counts.queued, done: counts.done, failed: counts.failed }
    for (const key of Object.keys(values) as Array<keyof typeof values>) {
      const stat = this.stats[key]
      const value = values[key]
      stat.value.textContent = String(value)
      stat.node.classList.toggle("is-quiet", value === 0)
      stat.node.title = `${stat.node.querySelector(".stat-label")?.textContent ?? key}：${value}`
      stat.node.setAttribute("aria-label", `${stat.node.querySelector(".stat-label")?.textContent ?? key} ${value}`)
    }
    const theme = document.documentElement.dataset.theme as ThemePreset | undefined
    const light = Boolean(theme && isLightTheme(theme))
    const nextIcon = light ? ENTRY_ICONS.light : ENTRY_ICONS.dark
    if (this.brandIcon.getAttribute("src") !== nextIcon) this.brandIcon.src = nextIcon
  }

  private renderStatusbar(): void {
    if (this.disposed) return
    this.markDirtyViewSlice("statusbar")
    const parts: string[] = []
    if (this.snapshot) parts.push(`第 ${this.snapshot.revision} 次同步`)
    if (this.snapshot?.cached) parts.push("缓存快照 · 后台刷新中")
    if (this.lastSyncAt) parts.push(`上次同步 ${fmtTime(this.lastSyncAt.toISOString())}`)
    parts.push(this.eventDrivenActive() ? "事件驱动刷新" : "页面隐藏时暂停轮询")
    this.statusbarEl.textContent = parts.join(" · ")
  }

  /** 跨会话看门狗提示：把非当前会话里带 watchdogPrompt 的任务汇总到顶部常驻条。 */
  private renderWatchdogStrip(): void {
    if (this.disposed) return
    const snapshot = this.snapshot
    if (!snapshot) {
      this.watchdogStripEl.hidden = true
      this.watchdogStripEl.replaceChildren()
      return
    }
    const scopedIds = new Set(sessionScope(snapshot).tasks.map((task) => task.id))
    const others = snapshot.tasks.filter((task) => task.watchdogPrompt && !scopedIds.has(task.id))
    if (others.length === 0) {
      this.watchdogStripEl.hidden = true
      this.watchdogStripEl.replaceChildren()
      return
    }
    const key = others.map((task) => `${task.id}:${task.watchdogPrompt?.id}`).join("|")
    if (this.watchdogStripEl.dataset.key === key) return
    this.watchdogStripEl.dataset.key = key
    this.watchdogStripEl.hidden = false
    this.watchdogStripEl.replaceChildren()
    const head = el("p", "watchdog-strip-head", `其他会话有 ${others.length} 个看门狗提示（占并发槽）`)
    this.watchdogStripEl.appendChild(head)
    for (const task of others) {
      const bar = buildWatchdogPromptBar(this, task)
      if (bar) this.watchdogStripEl.appendChild(bar)
    }
  }

  private renderNotice(): void {
    if (this.disposed) return
    if (!this.snapshotError || !this.snapshot) {
      this.noticeEl.hidden = true
      this.noticeEl.replaceChildren()
      return
    }
    this.noticeEl.hidden = false
    this.noticeEl.replaceChildren()
    this.noticeEl.appendChild(icon("alert", 14))
    const text = el("div", "sync-notice-text")
    const strong = el("strong")
    strong.textContent = "快照同步失败，正在显示最近一次成功数据"
    const p = el("p")
    const last = this.lastSyncAt ? `最近成功：${fmtTime(this.lastSyncAt.toISOString())}。` : ""
    p.textContent = `${last}${this.snapshotError}`
    text.append(strong, p)
    const retry = el("button", "btn btn-quiet btn-small")
    retry.type = "button"
    retry.textContent = "立即重试"
    retry.addEventListener("click", () => void this.manualRefresh())
    this.noticeEl.append(text, retry)
  }

  private handleHostContext(context: HostContext): void {
    if (this.disposed) return
    if (context.theme === "light" || context.theme === "dark") {
      this.hostTheme = context.theme
      this.applyTheme()
    }
  }

  private applyTheme(): void {
    applyTheme(this.snapshot?.config, this.hostTheme, this.themeQuery?.matches ?? false)
    const theme = document.documentElement.dataset.theme as import("../shared/types.js").ThemePreset | undefined
    this.brandIcon.src = theme && isLightTheme(theme) ? ENTRY_ICONS.light : ENTRY_ICONS.dark
  }

  /**
   * Qoder P2-1: restore the client-only "reduced effects" preference from
   * localStorage at startup (same key settings.ts writes). No stored value keeps
   * the attribute unset so prefers-reduced-motion / prefers-reduced-transparency
   * can still drive CSS.
   */
  private restoreReducedEffectsPreference(): void {
    try {
      if (typeof document === "undefined" || typeof window === "undefined") return
      if (window.localStorage.getItem("cli-team-reduced-effects") === "true") {
        document.documentElement.dataset.reducedEffects = "true"
      }
    } catch {
      // Storage may be blocked in sandboxed webviews; keep the attribute unset.
    }
  }

  /**
   * Coarse view-slice dirty markers for the local refresh paths. The expensive
   * full rebuilds are already guarded by shouldDeferRender() (focused input /
   * canvas drag) and scheduleChatPatch() (rAF-coalesced chat stream patch); this
   * set only records which slices last mutated so future partial refreshes can
   * stay minimal without a large refactor.
   */
  readonly dirtyViewSlices = new Set<string>()
  private markDirtyViewSlice(slice: "flow" | "chat" | "header" | "statusbar" | "settings"): void {
    this.dirtyViewSlices.add(slice)
  }

  /** Command palette item set (Ctrl/Cmd+K). Pure builder; safe to call repeatedly. */
  private commandItems(): CommandItem[] {
    const items: CommandItem[] = []
    // 视图：流程 / 对话 / 设置
    items.push({ id: "view-flow", title: "切换到流程视图", category: "视图", keywords: ["flow", "liucheng"], run: () => this.switchView("flow") })
    items.push({ id: "view-chat", title: "切换到对话视图", category: "视图", keywords: ["chat", "duihua"], run: () => this.switchView("chat") })
    items.push({ id: "view-settings", title: "打开设置中心", category: "视图", keywords: ["settings", "shezhi"], run: () => this.openSettings() })
    // 主题：全部 11 套（含跟随系统/新增 4 套材质）
    for (const option of THEME_OPTIONS) {
      items.push({
        id: `theme-${option.id}`,
        title: `切换主题：${option.label}`,
        category: "主题",
        hint: option.hint,
        keywords: ["theme", "zhuti", option.id],
        run: () => this.queueConfigPatch({ appearance: { theme: option.id } }, "主题已保存"),
      })
    }
    // 设置分区快捷入口
    for (const section of [
      { key: "providers", label: "CLI 与模型" },
      { key: "appearance", label: "外观与主题" },
      { key: "execution", label: "调度与并发" },
      { key: "safety", label: "安全与审批" },
      { key: "runtime", label: "看门狗与运行" },
      { key: "environment", label: "环境与诊断" },
    ] as const) {
      items.push({
        id: `settings-${section.key}`,
        title: `打开设置分区：${section.label}`,
        category: "设置",
        keywords: ["settings", "shezhi", section.key],
        run: () => this.openSettingsSection(section.key),
      })
    }
    // 操作
    items.push({ id: "refresh", title: "刷新快照", category: "操作", keywords: ["refresh", "shuaxin"], run: () => void this.manualRefresh() })
    items.push({ id: "open-diff", title: "打开活跃任务 Diff 抽屉", category: "操作", keywords: ["diff", "worktree"], run: () => this.openActiveTaskDiff() })
    items.push({ id: "doctor", title: "运行 Doctor 环境诊断", category: "操作", keywords: ["doctor", "diagnostic", "zhenduan"], run: () => void this.runDoctorFromCommand() })
    items.push({ id: "export-md", title: "导出脱敏复盘（Markdown）", category: "操作", keywords: ["export", "markdown", "fupan"], run: () => this.exportSessionBundle("markdown") })
    items.push({ id: "export-json", title: "导出脱敏复盘（JSON）", category: "操作", keywords: ["export", "json", "fupan"], run: () => this.exportSessionBundle("json") })
    return items
  }

  /** Open the settings hub and scroll to a section nav anchor (consumed by renderSettings). */
  private openSettingsSection(key: string): void {
    this.settingsFocusSection = key
    this.openSettings()
  }

  /** Open the worktree diff drawer for the current/active task if one exists. */
  private openActiveTaskDiff(): void {
    const preferredId = this.activeChatTaskId ?? this.selectedTaskId
    const task =
      (preferredId ? this.tasks.find((item) => item.id === preferredId) : undefined) ??
      this.tasks.find((item) => item.status === "running" || item.status === "waiting_approval") ??
      this.tasks[0]
    if (!task) {
      this.notify("当前没有可查看改动的任务", "warn")
      return
    }
    void this.openWorktreeDiff(task)
  }

  private async runDoctorFromCommand(): Promise<void> {
    try {
      const res = await this.tool<unknown>("team_doctor", {}, "read")
      const rec = (res && typeof res === "object" ? res : {}) as Record<string, unknown>
      const sc = (rec.structuredContent && typeof rec.structuredContent === "object" ? rec.structuredContent : rec) as Record<string, unknown>
      const summary = typeof sc.sanitizedTextSummary === "string" ? sc.sanitizedTextSummary : ""
      const headline = summary.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "环境诊断已完成"
      this.notify(headline.slice(0, 120), "success")
    } catch (error) {
      this.notify(`诊断失败：${errorText(error)}`, "warn")
    }
  }

  /** Build a redacted, server-free export bundle for the current session/run and download it. */
  private exportSessionBundle(format: "markdown" | "json"): void {
    const snapshot = this.snapshot
    if (!snapshot) {
      this.notify("暂无快照可导出", "warn")
      return
    }
    const tasks = this.scopedTasks
    if (!tasks.length) {
      this.notify("当前会话没有任务可导出", "warn")
      return
    }
    const runId = snapshot.currentSessionId || tasks[0]?.runId || "session"
    const bundle = buildSessionExportBundle({
      run: {
        id: runId,
        title: `会话 ${runId}`,
        executionMode: tasks[0]?.executionMode,
        taskIds: tasks.map((task) => task.id),
      },
      tasks: tasks.map((task) => ({
        id: task.id,
        title: task.title,
        providerName: task.providerName,
        providerId: task.providerId,
        status: task.status,
        createdAt: task.createdAt,
        startedAt: task.startedAt,
        finishedAt: task.finishedAt,
        attempt: task.attempt,
        dependsOn: task.dependsOn,
        result: task.result,
        error: task.error,
        events: task.events.map((event) => ({ seq: event.seq, at: event.at, type: event.type, role: event.role, text: event.text })),
      })),
      approvals: tasks.flatMap((task) => {
        const list = task.pendingApprovals?.length ? task.pendingApprovals : task.approval ? [task.approval] : []
        return list.map((approval) => ({
          id: approval.id,
          taskId: task.id,
          question: approval.question,
          status: approval.status,
          decision: approval.decision,
          riskLevel: approval.riskLevel,
          actor: approval.actor,
          requestedAt: approval.requestedAt,
          resolvedAt: approval.resolvedAt,
        }))
      }),
      format,
    })
    this.downloadText(bundle.filename, bundle.mimeType, bundle.content)
    this.notify(
      `已导出脱敏复盘：${bundle.filename}（脱敏 ${bundle.redactionCount} 处${bundle.truncated ? "，已截断" : ""}）`,
      "success",
    )
  }

  /** Trigger a Blob download without any server round-trip. */
  private downloadText(filename: string, mimeType: string, content: string): void {
    const blob = new Blob([content], { type: `${mimeType};charset=utf-8` })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement("a")
    anchor.href = url
    anchor.download = filename
    anchor.rel = "noopener"
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  private handleToolResult(params: unknown): void {
    if (this.disposed) return
    const candidates: unknown[] = [params]
    if (isRecord(params)) {
      if (isRecord(params.result)) candidates.push(params.result)
      if (isRecord(params.toolResult)) candidates.push(params.toolResult)
    }
    for (const candidate of candidates) {
      try {
        const rawSnapshot = snapshotFromToolResult(candidate)
        if (!rawSnapshot) continue
        const snapshot = rawSnapshot.delta?.incremental
          ? applySnapshotDelta(this.snapshot, rawSnapshot)
          : rawSnapshot
        if (!snapshot) {
          void this.refreshNow(true)
          return
        }
        // 仅当 epoch 相同（同一进程）时才用 revision 单调性丢弃过期推送；
        // 重启后 revision 又从 1 起，跨 epoch 直接采用新快照。
        const sameEpoch = !snapshot.epoch || !this.snapshot?.epoch || snapshot.epoch === this.snapshot.epoch
        if (this.snapshot && sameEpoch && snapshot.revision < this.snapshot.revision) return
        const previous = this.snapshot
        if ((!previous || previous.cached || previous.delta !== undefined) && !this.viewSelectedByUser) {
          if (snapshot.config.defaultView === "chat") this.view = "chat"
          else if (!previous || previous.cached) this.view = "flow"
        }
        const fingerprint = this.taskFingerprint(snapshot)
        const changed = !this.snapshot || this.snapshot.revision !== snapshot.revision || fingerprint !== this.lastTaskFingerprint
        this.snapshot = snapshot
        this.lastTaskFingerprint = fingerprint
        this.lastSyncAt = new Date()
        this.snapshotError = ""
        this.loading = false
        this.initialized = true
        for (const listener of this.snapshotListeners) listener(snapshot)
        if (changed) this.persistClientSnapshot(snapshot)
        if (this.view === "chat" && !this.settingsOpen && this.chatController && this.chatController.root.isConnected) {
          if (changed) {
            this.scheduleChatPatch(snapshot)
            this.renderHeader()
          }
          this.renderWatchdogStrip()
          this.renderStatusbar()
        } else if (changed && !this.shouldDeferRender("poll")) {
          this.render()
        }
        if (this.view === "chat" && !this.settingsOpen && (!this.chatResources || !previous)) {
          void this.loadChatResources()
          if (!previous) void this.loadProviderModels()
        }
        this.startPolling()
        return
      } catch {
        /* not a snapshot notification */
      }
    }
    this.bridge.markConnected("宿主推送了工具结果")
  }

  private handleToolCancelled(): void {
    if (this.disposed) return
    this.notify("宿主取消了一次工具调用；不会自动重试写操作", "warn")
    void this.refreshNow(false)
  }

  teardown(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopPolling()
    if (this.eventChangeTimer !== null) {
      window.clearTimeout(this.eventChangeTimer)
      this.eventChangeTimer = null
    }
    if (this.chatPatchFrame !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(this.chatPatchFrame)
      this.chatPatchFrame = null
    }
    if (this.clientCacheWriteTimer !== null) {
      window.clearTimeout(this.clientCacheWriteTimer)
      this.clientCacheWriteTimer = null
    }
    document.removeEventListener("visibilitychange", this.onVisibility)
    document.removeEventListener("keydown", this.onKeydown)
    this.themeQuery?.removeEventListener?.("change", this.onThemeChange)
    this.commandPaletteUnsubscribe?.()
    this.commandPaletteUnsubscribe = null
    for (const timer of this.toastTimers) window.clearTimeout(timer)
    this.toastTimers.clear()
    if (this.autoSaveTimer !== null) {
      window.clearTimeout(this.autoSaveTimer)
      this.autoSaveTimer = null
    }
    if (this.announceTimer !== null) {
      window.clearTimeout(this.announceTimer)
      this.announceTimer = null
    }
    document.querySelectorAll<HTMLDialogElement>("dialog.confirm-dialog").forEach((dialog) => dialog.close("teardown"))
    this.root.querySelectorAll(".task-dialog-backdrop").forEach((node) => node.remove())
    this.dialogSignature = ""
    this.bridge.dispose()
    this.root.replaceChildren()
    const panel = el("div", "teardown-panel")
    panel.appendChild(icon("terminal", 20))
    const title = el("h2")
    title.textContent = "控制台已关闭"
    const body = el("p")
    body.textContent = "宿主已拆除页面资源，轮询与桥接监听已停止。"
    panel.append(title, body)
    this.root.appendChild(panel)
  }
}

function taskDetailFromResult(result: unknown, fallback: TeamTask): TeamTask | null {
  try {
    return taskDetailFromToolResult(result, fallback)
  } catch {
    return null
  }
}
