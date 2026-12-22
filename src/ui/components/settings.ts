import type {
  AntigravityPermissionProfile,
  ProviderConfig,
  ProviderHealth,
  ProviderInstallJob,
  ProviderModelOption,
  TeamContextScope,
  TeamMember,
  TeamSnapshot,
} from "../../shared/types.js"
import { PROVIDER_CATALOG, providerCatalogEntry } from "../../shared/providers.js"
import { canonicalContextWindowValue, CONTEXT_WINDOW_LABELS, resolveProviderCapabilities } from "../../shared/capabilities.js"
import {
  buildGlobalRulesSnippet,
  builtinDenyRules,
  validateExtraAllowCommands,
} from "../../shared/antigravity-policy.js"
import type { App } from "../app.js"
import {
  assetPathLabel,
  BUILTIN_AVATAR_CHOICES,
  BUILTIN_AVATAR_LIBRARY,
  isUploadMime,
  providerColor,
  resolveCatSource,
  safeAssetSource,
} from "../assets.js"
import { errorIsTimeout, errorText, extractCallToolError } from "../bridge.js"
import { copyButton, modeLabel, providerAvatar, statusPill } from "./shared.js"
import { el, icon, prefersReducedMotion, skillLabel, truncateMiddle, type IconName } from "../dom.js"
import { confirmAction } from "./confirm.js"
import { healthFromToolResult, UI_USER_SWITCHES } from "../model.js"
import { STATUS_META } from "../status.js"
import { THEME_OPTIONS } from "../theme.js"
import "../styles-hub.css"

/**
 * Unified Settings Hub (0.24.0 Phase 3B): single-page Master-Detail layout.
 * The six anchors below drive both the sticky sidebar nav and the panel stack.
 * Themed preview swatches stay ahead of theme.ts: when the 3A merge adds
 * liquid-glass / frosted-glass / parchment / prism, the matching cards light up
 * automatically because we iterate THEME_OPTIONS dynamically.
 */
interface HubSection { key: string; label: string; icon: IconName }
const HUB_SECTIONS: ReadonlyArray<HubSection> = [
  { key: "providers", label: "CLI 与模型", icon: "cpu" }, { key: "appearance", label: "外观与主题", icon: "sparkle" },
  { key: "execution", label: "调度与并发", icon: "branch" }, { key: "safety", label: "安全与审批", icon: "shield" },
  { key: "runtime", label: "看门狗与运行", icon: "clock" }, { key: "environment", label: "环境与诊断", icon: "terminal" },
]
const HUB_SEARCH_ALIAS: Record<string, string> = {
  providers: "providers provider cli model 模型 提供商 启用 安装 自定义 头像 思考 上下文",
  appearance: "appearance theme color 外观 主题 配色 强调色 背景色 表面色 动效 透明",
  execution: "execution concurrency scheduler parallel routing 调度 并发 路由 工作模式 视图",
  safety: "safety approval worktree trust 安全 审批 合并 信任 目录 成员 权限",
  runtime: "runtime watchdog 看门狗 运行 开关 阈值 静默 多信号 专家覆盖",
  environment: "environment wsl doctor 环境 诊断 桥接 扫描 windows linux",
}
interface ThemeSwatch { bg: string; surface: string; line: string; accent: string; ink: string }
const THEME_SWATCH: Record<string, ThemeSwatch> = {
  system: { bg: "#141517", surface: "#1e2023", line: "#2c2f33", accent: "#5fd6ae", ink: "#e8eee9" }, dark: { bg: "#141517", surface: "#1e2023", line: "#2c2f33", accent: "#5fd6ae", ink: "#e8eee9" },
  light: { bg: "#f6f1e7", surface: "#fffdf8", line: "#e4dccb", accent: "#2f8f6b", ink: "#241f18" }, midnight: { bg: "#0d1b2a", surface: "#152a3e", line: "#1f3a54", accent: "#4fd1c5", ink: "#e2edf5" },
  forest: { bg: "#0f1f17", surface: "#16301f", line: "#24402e", accent: "#e0a63c", ink: "#e7f0e6" }, sand: { bg: "#efe6d6", surface: "#faf3e6", line: "#e0d2b8", accent: "#b8813f", ink: "#2c2417" },
  sakura: { bg: "#fbeef1", surface: "#fff6f8", line: "#f2d7dd", accent: "#d6517e", ink: "#2e1b21" },
  "liquid-glass": { bg: "#0b1220", surface: "rgba(140,180,255,0.18)", line: "rgba(160,190,255,0.28)", accent: "#7cc4ff", ink: "#eaf2ff" }, "frosted-glass": { bg: "#eef1f5", surface: "rgba(255,255,255,0.55)", line: "rgba(255,255,255,0.7)", accent: "#5b8def", ink: "#1e2733" },
  parchment: { bg: "#efe4c9", surface: "#f7efdb", line: "#ddcda6", accent: "#8a6d3b", ink: "#332a1b" }, prism: { bg: "#12101c", surface: "#1d1930", line: "#2f2a46", accent: "#b07cff", ink: "#efe9ff" },
}
function themeSwatch(id: string): ThemeSwatch { return THEME_SWATCH[id] ?? THEME_SWATCH.dark }
let cleanupSettingsScroll: (() => void) | null = null
const hubDirtySections = new Set<string>()
try { if (typeof document !== "undefined" && window.localStorage.getItem("cli-team-reduced-effects") === "true") document.documentElement.dataset.reducedEffects = "true" } catch { /* storage may be blocked in sandboxed webviews */ }

const EFFORT_OPTION_LABEL: Record<string, string> = {
  none: "无",
  minimal: "最小",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最大",
}

const CONTEXT_OPTION_LABEL: Record<string, string> = CONTEXT_WINDOW_LABELS
function fmtCtx(n: number): string { const tiers: Array<[number, string]> = [[1048576, "1M"], [524288, "512K"], [262144, "256K"], [204800, "200K"], [131072, "128K"], [65536, "64K"], [32768, "32K"]]; for (const [v, t] of tiers) { if (Math.abs(n - v) <= v * 0.01) return t } return n >= 1_000_000 ? `${Math.round(n / 100_000) / 10}M` : `${Math.round(n / 1000)}K` }

function capabilityOptionLabel(value: string, labels: Record<string, string>): string {
  return labels[value] ?? value
}

/**
 * 按能力矩阵裁剪下拉选项：只保留「默认」与当前 CLI 支持的取值。
 * 已保存但不被支持的旧值仍追加为可见选项并标记非法，避免静默丢弃用户配置。
 * 返回非法取值，调用方据此在该字段下方渲染红色提示。
 */
function fillCapabilityOptions(
  select: HTMLSelectElement,
  supported: readonly string[],
  saved: string,
  labels: Record<string, string>,
  normalize: (value: string) => string = (value) => value.trim(),
): string | undefined {
  const current = saved.trim()
  const canonical = normalize(current)
  const options = [...new Set(supported)]
  const defaultLabel = options.length === 0 ? "默认（当前 CLI 不支持覆盖）" : "默认"
  const nodes: HTMLOptionElement[] = []
  const addOption = (value: string, text: string): HTMLOptionElement => {
    const option = document.createElement("option")
    option.value = value
    option.textContent = text
    nodes.push(option)
    return option
  }
  addOption("", defaultLabel)
  for (const value of options) addOption(value, capabilityOptionLabel(value, labels))
  const unsupported = Boolean(current) && !options.includes(canonical)
  if (unsupported) {
    const option = addOption(current, `${capabilityOptionLabel(current, labels)}（不支持）`)
    option.dataset.invalid = "true"
  } else if (current && canonical !== current) {
    // Keep the saved human form (e.g. qoder "1m") visible without rewriting user config.
    addOption(current, `${capabilityOptionLabel(current, labels)}（等价 ${canonical}）`)
  }
  select.replaceChildren(...nodes)
  select.value = current
  if (unsupported) select.dataset.invalid = "true"
  return unsupported ? current : undefined
}

function fieldInvalidWarning(field: string, value: string): HTMLElement {
  const warn = el("p", "field-invalid-warn")
  warn.setAttribute("role", "alert")
  warn.textContent = `当前 CLI 不支持${field}「${value}」，派发时将显式降级或省略`
  return warn
}

function sectionHead(title: string, hint: string, iconName?: IconName): HTMLElement {
  const head = el("div", "settings-section-head")
  if (iconName) {
    const mark = el("span", "section-mark")
    mark.appendChild(icon(iconName, 14))
    head.appendChild(mark)
  }
  const text = document.createElement("div")
  const h = document.createElement("h2")
  h.textContent = title
  const p = document.createElement("p")
  p.textContent = hint
  text.append(h, p)
  head.appendChild(text)
  return head
}

type ModelSourceKind = "realtime" | "user" | "custom" | "builtin"

const MODEL_SOURCE_LABEL: Record<ModelSourceKind, string> = {
  realtime: "CLI 实时",
  user: "用户配置",
  custom: "自定义",
  builtin: "内置回退",
}

/** Collapse a model's raw source string into the four user-facing categories. */
function modelSourceKind(model: ProviderModelOption): ModelSourceKind {
  // custom-local: ids are user-defined CodeBuddy models, even when the CLI
  // repeats them in its help output.
  if (model.id.startsWith("custom-local:")) return "custom"
  if (/CLI 实时|CLI help/i.test(model.source)) return "realtime"
  if (model.origin === "configured" || /TeamConfig|当前 TeamConfig/.test(model.source)) return "custom"
  if (model.origin === "vendor" || /内置|快照|厂商缓存/.test(model.source)) return "builtin"
  return "user"
}

function statusLine(parent: HTMLElement, text: string, tone: "info" | "error" | "warn" | "success" = "info"): HTMLParagraphElement {
  const node = document.createElement("p")
  node.className = `settings-status tone-${tone}`
  node.setAttribute("role", tone === "error" ? "alert" : "status")
  node.textContent = text
  parent.appendChild(node)
  return node
}

type ConfigAutoSaveState = "idle" | "dirty" | "saving" | "saved" | "error"

const AUTOSAVE_TEXT: Record<ConfigAutoSaveState, string> = {
  idle: "自动保存已就绪",
  dirty: "待保存…",
  saving: "保存中…",
  saved: "已保存",
  error: "保存失败",
}

function autosavePill(app: App, scope = "global"): HTMLElement {
  const pill = el("span", "autosave-pill")
  const current = app.getAutoSaveStatus(scope)
  pill.dataset.autosaveScope = scope
  pill.dataset.autosaveState = current.state
  pill.setAttribute("role", "status")
  pill.textContent = current.text || AUTOSAVE_TEXT[current.state]
  return pill
}

function scopeNote(): HTMLParagraphElement {
  const note = el("p", "settings-scope-note")
  const strong = document.createElement("strong")
  strong.textContent = "仅对新派发任务生效"
  note.append(strong, document.createTextNode("，不追溯运行中任务"))
  return note
}

function authLabel(health: ProviderHealth | undefined): string {
  if (!health) return "未检测"
  if (health.auth === "logged_in") return "已登录"
  if (health.auth === "logged_out") return "未登录"
  if (health.auth === "unsupported") return "无需登录"
  return "未知"
}

function updateLabel(health: ProviderHealth | undefined): string {
  if (!health?.update) return "未检查更新"
  const update = health.update
  const suffix = [update.current && `当前 ${update.current}`, update.latest && `最新 ${update.latest}`]
    .filter(Boolean)
    .join(" · ")
  const base =
    update.status === "checking"
      ? "检查中"
      : update.status === "available"
        ? "有可用更新"
        : update.status === "current"
          ? "已是最新"
          : update.status === "unsupported"
            ? "不支持检查"
            : update.status === "failed"
              ? "检查失败"
              : "未检查"
  const source = update.source
    ? ` · 检测源 ${update.source}${update.channelMismatch ? "（与安装渠道可能不同）" : ""}`
    : ""
  return `${base}${suffix ? `（${suffix}）` : ""}${source}${update.detail ? ` · ${update.detail}` : ""}`
}

function formatArgv(argv: string[]): string {
  return argv
    .map((arg) => (/^[A-Za-z0-9_./:@=+,-]+$/.test(arg) ? arg : JSON.stringify(arg)))
    .join(" ")
}

function integrationLabel(entry: ReturnType<typeof providerCatalogEntry>): { text: string; tone: string; title: string } | null {
  if (!entry) return null
  if (entry.integration === "unverified") {
    return { text: "未联调", tone: "unverified", title: "通用非交互约定，尚未在本机联调；请按本机 CLI 版本确认参数" }
  }
  if (entry.integration === "deprecated") {
    return { text: "已停服", tone: "deprecated", title: "官方已停止服务，保留配置仅用于迁移或兼容" }
  }
  return null
}

function installState(job: ProviderInstallJob | undefined, health: ProviderHealth | undefined): {
  text: string
  tone: string
  title: string
} {
  if (job?.status === "running") {
    return {
      text: job.kind === "install" ? "安装中" : "更新中",
      tone: "busy",
      title: `${job.command} · 实时输出见下方日志`,
    }
  }
  if (job?.status === "failed") {
    return { text: job.kind === "install" ? "安装失败" : "更新失败", tone: "error", title: job.error || "命令执行失败" }
  }
  if (health?.installState === "broken" || health?.repairable) {
    return {
      text: "安装损坏 · 可修复",
      tone: "error",
      title: health.detectionNote || "可执行启动器不可用，一键安装可修复",
    }
  }
  if (health?.installed) {
    return {
      text: health.version ? `已安装 v${health.version}` : "已安装",
      tone: "ok",
      title: health.executablePath || "已检测到可执行文件",
    }
  }
  if (health) return { text: "未安装", tone: "warn", title: health.detectionNote || "未检测到可执行文件" }
  return { text: "未检测", tone: "muted", title: "尚未执行检测" }
}

function installPanel(app: App, job: ProviderInstallJob | undefined): HTMLElement | null {
  if (!job) return null
  const panel = document.createElement("section")
  panel.className = `install-panel is-${job.status}`
  panel.dataset.installJobId = job.id
  const head = el("div", "install-panel-head")
  const title = document.createElement("strong")
  title.textContent = job.kind === "install" ? "安装输出" : "更新输出"
  const state = document.createElement("span")
  state.className = `install-state is-${job.status}`
  state.textContent = job.status === "running" ? "执行中" : job.status === "succeeded" ? "已完成" : "失败"
  head.append(title, state)
  panel.appendChild(head)

  const command = el("div", "install-command")
  const code = document.createElement("code")
  code.textContent = job.command
  command.appendChild(code)
  command.appendChild(copyButton("复制手动安装命令", job.command, app, "icon-btn tiny"))
  panel.appendChild(command)

  const log = el("pre", "install-log")
  log.setAttribute("aria-label", "安装或更新命令的流式输出")
  const lines = job.lines.slice(-120)
  log.textContent = lines.length
    ? lines.map((line) => `${line.stream === "stderr" ? "!" : line.stream === "system" ? "·" : ">"} ${line.text}`).join("\n")
    : "等待命令输出…"
  panel.appendChild(log)
  requestAnimationFrame(() => {
    log.scrollTop = log.scrollHeight
  })

  if (job.error) {
    const error = el("p", "install-error")
    error.setAttribute("role", "alert")
    error.textContent = `失败原因：${job.error}。可复制上方命令在终端手动执行。`
    panel.appendChild(error)
  }
  if (job.status === "running") {
    const hint = el("p", "install-hint")
    hint.textContent = "命令仍在运行，日志每秒刷新；关闭设置页不会终止命令。"
    panel.appendChild(hint)
  }
  return panel
}

function quotaPanel(health: ProviderHealth | undefined): HTMLElement {
  const panel = document.createElement("section")
  const quota = health?.quota
  panel.className = `quota-panel quota-${quota?.kind ?? "unknown"}`
  panel.setAttribute("aria-label", "额度可视化")

  const head = el("div", "quota-head")
  const label = document.createElement("strong")
  label.textContent = quota?.label ?? "额度未上报"
  const badge = el("span", "quota-badge")
  badge.textContent = quota?.kind === "official" ? "官方" : quota?.kind === "local_usage" ? "本地" : "未知"
  head.append(label, badge)
  panel.appendChild(head)

  const value = el("p", "quota-value")
  value.textContent = quota?.value ?? "等待检测"
  panel.appendChild(value)

  if (quota?.remainingPercent !== undefined || quota?.usedPercent !== undefined) {
    const remaining = quota.remainingPercent
    const used = quota.usedPercent ?? (remaining !== undefined ? 100 - remaining : undefined)
    const track = el("div", "quota-track")
    track.setAttribute("role", "progressbar")
    track.setAttribute("aria-label", remaining !== undefined ? "剩余额度" : "已用额度")
    track.setAttribute("aria-valuemin", "0")
    track.setAttribute("aria-valuemax", "100")
    track.setAttribute("aria-valuenow", String(remaining ?? used ?? 0))
    const fill = document.createElement("span")
    fill.className = `quota-fill ${(remaining ?? used ?? 0) <= 20 ? "is-low" : ""}`
    fill.style.width = `${remaining ?? used ?? 0}%`
    track.appendChild(fill)
    panel.appendChild(track)
    const scale = el("div", "quota-scale")
    const usedText = document.createElement("span")
    usedText.textContent = used !== undefined ? `已用 ${used}%` : "已用未知"
    const remainingText = document.createElement("span")
    remainingText.textContent = remaining !== undefined ? `剩余 ${remaining}%` : "剩余未知"
    scale.append(usedText, remainingText)
    panel.appendChild(scale)
  } else if (quota?.local) {
    const local = quota.local
    const track = el("div", "quota-track quota-local-track")
    track.setAttribute("role", "img")
    track.setAttribute("aria-label", `本地任务 ${local.total} 个：进行中 ${local.active}，成功 ${local.succeeded}，失败 ${local.failed}，取消 ${local.cancelled}`)
    const segments = [
      ["active", local.active],
      ["succeeded", local.succeeded],
      ["failed", local.failed],
      ["cancelled", local.cancelled],
    ] as const
    for (const [key, count] of segments) {
      if (count <= 0 || local.total <= 0) continue
      const segment = document.createElement("span")
      segment.className = `quota-segment segment-${key}`
      segment.style.width = `${(count / local.total) * 100}%`
      segment.title = `${key}: ${count}`
      track.appendChild(segment)
    }
    panel.appendChild(track)
    const legend = el("div", "quota-legend")
    for (const [key, text] of [
      ["active", `进行中 ${local.active}`],
      ["succeeded", `成功 ${local.succeeded}`],
      ["failed", `失败 ${local.failed}`],
      ["cancelled", `取消 ${local.cancelled}`],
    ] as const) {
      const item = document.createElement("span")
      item.className = `quota-legend-item legend-${key}`
      item.textContent = text
      legend.appendChild(item)
    }
    panel.appendChild(legend)
  } else {
    const empty = el("div", "quota-empty")
    empty.textContent = "无可视化百分比"
    panel.appendChild(empty)
  }

  if (quota?.detail) {
    const detail = el("p", "quota-detail")
    detail.textContent = quota.detail
    panel.appendChild(detail)
  }
  return panel
}

function metaRow(label: string, value: string, toneClass = ""): HTMLElement {
  const row = el("div", "health-row")
  const dt = document.createElement("dt")
  dt.textContent = label
  const dd = document.createElement("dd")
  dd.className = toneClass
  dd.textContent = value
  row.append(dt, dd)
  return row
}

const AVATAR_UPLOAD_MIMES = ["image/png", "image/jpeg", "image/webp", "image/svg+xml"]

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error("读取文件失败"))
    reader.onload = () => {
      const value = reader.result
      if (typeof value === "string") resolve(value)
      else reject(new Error("文件读取结果不是 data URL"))
    }
    reader.readAsDataURL(file)
  })
}

/** Per-CLI avatar editor: built-in animal library, custom upload, reset. */
function avatarEditor(app: App, provider: ProviderConfig): HTMLElement {
  const section = el("section", "provider-avatar-editor")

  const head = el("div", "provider-avatar-head")
  const title = document.createElement("strong")
  title.textContent = "头像"
  const current = el("span", "settings-note")
  const avatar = provider.avatar
  current.textContent = avatar?.source === "custom"
    ? "当前：自定义图片"
    : `当前：内置动物 ${avatar?.builtinId ?? provider.id}`
  head.append(title, current)
  section.appendChild(head)

  const status = el("p", "settings-status")
  status.setAttribute("role", "status")
  status.hidden = true
  const setStatus = (text: string, tone: "info" | "error" | "success" = "info"): void => {
    status.hidden = false
    status.className = `settings-status tone-${tone}`
    status.textContent = text
  }

  const library = el("div", "avatar-library")
  const activeBuiltin = avatar?.source === "builtin" ? avatar.builtinId : undefined
  for (const id of BUILTIN_AVATAR_CHOICES) {
    const option = document.createElement("button")
    option.type = "button"
    option.className = `avatar-choice${activeBuiltin === id ? " is-active" : ""}`
    option.title = `使用内置动物 ${id}`
    option.setAttribute("aria-label", `使用内置动物 ${id}`)
    option.disabled = app.configBusy
    const img = document.createElement("img")
    img.src = BUILTIN_AVATAR_LIBRARY[id]
    img.alt = ""
    img.width = 28
    img.height = 28
    option.appendChild(img)
    option.addEventListener("click", () => {
      if (option.disabled) return
      setStatus("正在切换内置动物形象…")
      void app
        .tool<unknown>("team_avatar_select", { providerId: provider.id, builtinId: id }, "write")
        .then(async () => {
          setStatus(`已切换为内置动物 ${id}`, "success")
          app.notify(`${provider.name} 头像已更新`, "success")
          await app.refreshNow(true)
        })
        .catch((error) => {
          setStatus(errorText(error), "error")
        })
    })
    library.appendChild(option)
  }
  section.appendChild(library)

  if (app.snapshot?.features?.avatarCustomUpload === false) {
    const disabled = el("p", "settings-note")
    disabled.textContent = "自定义头像上传已关闭（avatar.customUpload），统一显示内置动物形象。"
    section.append(disabled, status)
    return section
  }

  const actions = el("div", "asset-actions")
  const input = document.createElement("input")
  input.type = "file"
  input.id = `avatar-upload-${provider.id}`
  input.accept = AVATAR_UPLOAD_MIMES.join(",")
  input.className = "sr-only"
  const label = el("label", "btn btn-quiet btn-small")
  label.htmlFor = input.id
  label.appendChild(icon("upload", 12))
  label.appendChild(document.createTextNode("上传自定义头像"))
  const reset = document.createElement("button")
  reset.type = "button"
  reset.className = "btn btn-quiet btn-small"
  reset.textContent = "恢复默认动物形象"
  reset.disabled = app.configBusy
  actions.append(label, input, reset)

  const notice = el("p", "settings-note")
  notice.textContent =
    "插件不内置厂商 Logo，自定义图片由用户自行负责版权与合规，插件仅做基本安全校验（PNG/JPEG/WebP ≤2MB、≤1024×1024；SVG ≤256KB 且必须为无脚本无外链的静态图形）。"

  input.addEventListener("change", () => {
    const file = input.files?.[0]
    if (!file) return
    if (!AVATAR_UPLOAD_MIMES.includes(file.type)) {
      setStatus("只接受 PNG、JPEG、WebP 或静态 SVG 图片。", "error")
      input.value = ""
      return
    }
    if (file.size > 2 * 1024 * 1024) {
      setStatus("图片不能超过 2MB（Server 上限）。", "error")
      input.value = ""
      return
    }
    setStatus("正在读取并上传图片…")
    void readFileAsDataUrl(file)
      .then((dataUrl) =>
        app.tool<unknown>(
          "team_avatar_upload",
          { providerId: provider.id, dataBase64: dataUrl, fileName: file.name, mime: file.type },
          "write",
        ),
      )
      .then(async () => {
        setStatus("自定义头像已保存", "success")
        app.notify(`${provider.name} 头像已更新`, "success")
        await app.refreshNow(true)
      })
      .catch((error) => {
        setStatus(errorText(error), "error")
        app.notify(`${provider.name} 头像上传失败`, "error")
      })
      .finally(() => {
        input.value = ""
      })
  })

  reset.addEventListener("click", () => {
    if (reset.disabled) return
    // 恢复默认形象会删除用户上传的自定义文件，属于不可逆操作，必须二次确认。
    void confirmAction({
      title: "恢复默认动物形象？",
      message: `将清除 ${provider.name} 的自定义头像并回退到内置动物形象，旧自定义文件会被删除。`,
      confirmLabel: "恢复默认",
      danger: true,
    }).then((accepted) => {
      if (!accepted) return
      setStatus("正在恢复默认动物形象…")
      void app
        .tool<unknown>("team_avatar_select", { providerId: provider.id }, "write")
        .then(async () => {
          setStatus("已恢复默认动物形象，旧自定义文件已清理", "success")
          app.notify(`${provider.name} 已恢复默认头像`, "success")
          await app.refreshNow(true)
        })
        .catch((error) => {
          setStatus(errorText(error), "error")
        })
    })
  })

  section.append(actions, notice, status)
  return section
}

const AGY_PROFILE_HINT: Record<AntigravityPermissionProfile, string> = {
  strict: "严格：不自动放行",
  scoped: "受控：仅编辑白名单",
  unrestricted: "高权限：跳过全部权限检查",
}

/** 服务端校验原因 → 设置页定稿文案（行号按用户原文行计算）。 */
function agyRejectText(reason: string, line: number, rule: string): string {
  if (reason === "应为 action(target)") {
    return `第 ${line} 行格式无效：应为 action(target)，例如 command(git status)`
  }
  if (reason === "不允许全局通配") {
    return `第 ${line} 行 ${rule} 被拒绝：不允许全局通配（如 command(*)）`
  }
  if (reason === "包含高危模式") {
    return `第 ${line} 行 ${rule} 被拒绝：包含高危模式（git push / rm -rf / sudo 等）`
  }
  return `第 ${line} 行 ${rule} 被拒绝：${reason}`
}

/**
 * Antigravity-only permission editor: a 3-tier profile selector with a sandbox
 * badge and an explicit save, plus one collapsed drawer holding extra allow
 * rules (validated exactly like the server), read-only builtin Deny rules and
 * the read-only ACP snippet. It never auto-saves this policy; the server turns
 * saved data into session `--settings`.
 */
function antigravityPermissionEditor(app: App, provider: ProviderConfig): HTMLElement {
  const policy = provider.permissionPolicy
  const section = el("section", "provider-permission-editor")

  const head = el("h3", "settings-subhead")
  head.textContent = "权限策略（Antigravity）"
  section.appendChild(head)

  let pendingProfile: AntigravityPermissionProfile = policy?.profile ?? "scoped"
  let confirmedAt = policy?.unrestrictedConfirmedAt

  const segmented = el("div", "agy-profile-segmented")
  segmented.setAttribute("role", "radiogroup")
  segmented.dataset.agyProfile = ""
  segmented.setAttribute("aria-label", "权限配置（profile）")

  const warning = el("p", "settings-status tone-error")
  warning.dataset.agyHighPermission = ""
  warning.setAttribute("role", "alert")
  warning.textContent = "unrestricted 会跳过全部权限检查，仅用于隔离 worktree 内的 edit 任务。"
  warning.hidden = pendingProfile !== "unrestricted"

  const profileButtons: HTMLButtonElement[] = []
  const syncSelection = (): void => {
    for (const button of profileButtons) {
      const active = button.dataset.agyProfileOption === pendingProfile
      button.setAttribute("aria-checked", String(active))
    }
    warning.hidden = pendingProfile !== "unrestricted"
  }
  for (const value of ["strict", "scoped", "unrestricted"] as AntigravityPermissionProfile[]) {
    const button = document.createElement("button")
    button.type = "button"
    button.className = "agy-profile-option"
    button.setAttribute("role", "radio")
    button.dataset.agyProfileOption = value
    button.textContent = value
    button.title = AGY_PROFILE_HINT[value]
    button.setAttribute("aria-label", `${value}（${AGY_PROFILE_HINT[value]}）`)
    button.classList.toggle("is-danger", value === "unrestricted")
    button.addEventListener("click", () => {
      if (value === "unrestricted") {
        const noSandboxNote = sandbox?.available === false ? "（本机无沙箱，风险更高）" : ""
        void confirmAction({
          title: "开启高权限免审模式？",
          message: `我了解这会跳过全部权限检查，仅用于隔离 worktree 内的 edit 任务${noSandboxNote}`,
          confirmLabel: "开启 unrestricted",
          danger: true,
        }).then((confirmed) => {
          if (!confirmed) {
            pendingProfile = "scoped"
            confirmedAt = undefined
            syncSelection()
            return
          }
          confirmedAt = new Date().toISOString()
          pendingProfile = value
          syncSelection()
        })
        return
      } else {
        confirmedAt = undefined
      }
      pendingProfile = value
      syncSelection()
    })
    profileButtons.push(button)
    segmented.appendChild(button)
  }
  section.append(segmented, warning)

  // Prefer the probed health capability. Fall back to the last Antigravity task
  // event that recorded `sandboxAvailable` instead of guessing silently.
  let sandbox = app.snapshot?.health?.antigravity?.capabilities?.sandbox
  if (!sandbox) {
    const recorded = app.tasks
      .filter((task) => task.providerId === "antigravity")
      .flatMap((task) => task.events)
      .filter((event) => event.data && typeof event.data.sandboxAvailable === "boolean")
    const latest = recorded.at(-1)
    const available = latest?.data?.sandboxAvailable
    if (latest && typeof available === "boolean") {
      sandbox = {
        available,
        platform: typeof latest.data?.platform === "string" ? latest.data.platform : "unknown",
        reason: typeof latest.data?.reason === "string" ? latest.data.reason : undefined,
        checkedAt: latest.at,
      }
    }
  }

  syncSelection()

  // Everything secondary (extra rules, builtin deny, ACP snippet) lives in one
  // drawer so the main view stays a single decision plus one explicit save.
  const advanced = el("details", "agy-advanced-drawer")
  advanced.dataset.agyAdvanced = ""
  const advancedSummary = document.createElement("summary")
  advancedSummary.textContent = "高级权限与 ACP"
  const advancedBody = el("div", "agy-advanced-body")
  advanced.append(advancedSummary, advancedBody)
  const openAcpSnippet = app.settingsOpenAgySnippet
  if (app.features.antigravityAcpTransport || openAcpSnippet) advanced.open = true
  if (openAcpSnippet) app.settingsOpenAgySnippet = false

  const extraField = el("div", "field")
  const extraLabel = el("label", "field-label")
  extraLabel.htmlFor = "agy-extra-commands"
  extraLabel.textContent = "额外放行规则（一行一条，例如 command(git status)）"
  const extraArea = el("textarea", "input textarea")
  extraArea.id = "agy-extra-commands"
  extraArea.rows = 4
  extraArea.spellcheck = false
  extraArea.dataset.agyExtraCommands = ""
  extraArea.value = (policy?.extraAllowCommands ?? []).join("\n")
  extraField.append(extraLabel, extraArea)
  advancedBody.appendChild(extraField)

  const rejectedList = el("ul", "agy-rejected")
  rejectedList.dataset.agyRejected = ""
  advancedBody.appendChild(rejectedList)

  const parseRules = (): Array<{ line: number; rule: string }> =>
    extraArea.value
      .split(/\r?\n/)
      .map((raw, index) => ({ line: index + 1, rule: raw.trim() }))
      .filter((entry) => entry.rule.length > 0)

  let accepted: string[] = [...(policy?.extraAllowCommands ?? [])]
  const validate = (): string[] => {
    const entries = parseRules()
    const result = validateExtraAllowCommands(entries.map((entry) => entry.rule))
    accepted = result.accepted
    rejectedList.replaceChildren()
    for (const item of result.rejected) {
      if (item.reason === "超出上限（最多 32 条）") continue
      const line = entries[item.index - 1]?.line ?? item.index
      const li = document.createElement("li")
      li.textContent = agyRejectText(item.reason, line, item.rule)
      rejectedList.appendChild(li)
    }
    if (result.overflowFrom !== undefined) {
      const line = entries[result.overflowFrom - 1]?.line ?? result.overflowFrom
      const li = document.createElement("li")
      li.textContent = `最多允许 32 条额外规则，已忽略第 ${line} 条及之后`
      rejectedList.appendChild(li)
    }
    return accepted
  }
  extraArea.addEventListener("blur", () => {
    validate()
  })

  const denyDetails = el("details", "agy-builtin-deny")
  denyDetails.dataset.agyBuiltinDeny = ""
  const denySummary = document.createElement("summary")
  const denyPlatform = sandbox?.platform && sandbox.platform !== "unknown" ? sandbox.platform : "win32"
  const denyRules = builtinDenyRules(denyPlatform, { homeDir: "~", taskCwd: "." })
  denySummary.textContent = `内置 Deny 规则（${denyRules.length}，只读）`
  const denyBody = el("pre", "agy-builtin-deny-rules")
  denyBody.textContent = denyRules.join("\n")
  const denyNote = el("p", "settings-note")
  denyNote.textContent = "内置 Deny 不可移除；规则冲突时 Deny 优先"
  denyDetails.append(denySummary, denyBody, denyNote)
  advancedBody.appendChild(denyDetails)

  const sandboxBadge = el("span", "settings-status")
  sandboxBadge.dataset.agySandbox = ""
  sandboxBadge.setAttribute("role", "status")
  if (sandbox?.available === true) {
    sandboxBadge.classList.add("tone-success")
    sandboxBadge.textContent = "沙箱可用"
  } else if (sandbox?.available === false) {
    sandboxBadge.classList.add("tone-warn")
    sandboxBadge.textContent = `沙箱不可用（${sandbox.reason || "未提供原因"}）`
  } else {
    sandboxBadge.classList.add("tone-info")
    sandboxBadge.textContent = "沙箱能力待探测"
  }
  section.insertBefore(sandboxBadge, warning.nextSibling)

  const status = el("p", "settings-status")
  status.setAttribute("role", "status")
  status.textContent = "此页不会自动保存，修改后需点击「保存权限策略」。"
  const save = document.createElement("button")
  save.type = "button"
  save.className = "btn btn-primary btn-small"
  save.dataset.agySave = ""
  save.textContent = "保存权限策略"
  const agyReadOnly = (app.snapshot?.scheduler as { readOnlyMode?: boolean } | undefined)?.readOnlyMode === true
  save.disabled = app.configBusy || agyReadOnly
  if (agyReadOnly) save.title = "只读模式：保存权限策略已禁用"
  save.addEventListener("click", () => {
    if (save.disabled) return
    const acceptedRules = validate()
    save.disabled = true
    save.textContent = "保存中…"
    status.hidden = false
    status.className = "settings-status tone-info"
    status.textContent = "正在保存权限策略…"
    void app
      .saveConfig(
        {
          providers: {
            antigravity: {
              permissionPolicy: {
                profile: pendingProfile,
                extraAllowCommands: acceptedRules,
                unrestrictedConfirmedAt: confirmedAt,
              },
            },
          },
        },
        "已保存，将在下一个任务生效",
      )
      .then((ok) => {
        save.disabled = false
        save.textContent = "保存权限策略"
        status.hidden = false
        if (ok) {
          status.className = "settings-status tone-success"
          status.textContent = "已保存，将在下一个任务生效"
          return
        }
        status.className = "settings-status tone-error"
        status.textContent = "保存失败：服务端返回错误，原文见右上角提示"
      })
  })
  section.append(save, status, advanced)

  // §7.10 ACP first-time configuration: read-only snippet + copy button only.
  // Never provides an auto-write/apply button or writes global settings.json.
  const acpSnippetDetails = el("details", "agy-acp-snippet")
  acpSnippetDetails.dataset.agyAcpSnippet = ""
  if (openAcpSnippet) acpSnippetDetails.open = true
  const acpSnippetSummary = document.createElement("summary")
  acpSnippetSummary.textContent = "ACP 首次配置（只读规则片段）"
  const acpSnippetIntro = el("p", "settings-note")
  acpSnippetIntro.textContent =
    "agy acp 不支持会话级 --settings；插件永不写入全局配置文件。请手动复制下面只读规则片段，合并粘贴到 ~/.gemini/antigravity-cli/settings.json 的 permissions 中。"

  const snippet = buildGlobalRulesSnippet(denyPlatform, sandbox?.available ?? "probe")
  const acpSnippetTime = el("p", "settings-note")
  acpSnippetTime.textContent = `片段生成时间：${snippet.generatedAt}`

  const staleWarn = el("p", "settings-status tone-warn")
  staleWarn.dataset.agyAcpSnippetStale = ""
  staleWarn.hidden = true
  staleWarn.textContent = "片段可能已过期，请重新复制"
  try {
    const prevJson = window.localStorage.getItem("cli-team-agy-snippet-json")
    if (prevJson && prevJson !== snippet.json) staleWarn.hidden = false
  } catch {
    // Ignore storage access restriction in sandboxed webviews.
  }

  const snippetLinesTitle = el("p", "field-label")
  snippetLinesTitle.textContent = `规则行清单（allow ${snippet.allow.length} 条 / deny ${snippet.deny.length} 条）`
  const snippetLinesPre = el("pre", "agy-acp-snippet-lines")
  snippetLinesPre.textContent = [
    "// allow:",
    ...snippet.allow,
    "",
    "// deny:",
    ...snippet.deny,
  ].join("\n")

  const snippetJsonTitle = el("p", "field-label")
  snippetJsonTitle.textContent = "完整只读 JSON 片段"
  const snippetJsonPre = el("pre", "agy-acp-snippet-json")
  snippetJsonPre.dataset.agyAcpSnippetJson = ""
  snippetJsonPre.textContent = snippet.json

  const copySnippetBtn = document.createElement("button")
  copySnippetBtn.type = "button"
  copySnippetBtn.className = "btn btn-small"
  copySnippetBtn.dataset.agyCopySnippet = ""
  copySnippetBtn.textContent = "复制规则片段"
  const copySnippetStatus = el("p", "settings-status tone-success")
  copySnippetStatus.setAttribute("role", "status")
  copySnippetStatus.hidden = true
  copySnippetBtn.addEventListener("click", () => {
    void app.copyText(snippet.json, "Antigravity 全局规则片段")
    try {
      window.localStorage.setItem("cli-team-agy-snippet-json", snippet.json)
    } catch {
      // Ignore storage failures.
    }
    staleWarn.hidden = true
    copySnippetStatus.hidden = false
    copySnippetStatus.textContent =
      "已复制，请粘贴到 ~/.gemini/antigravity-cli/settings.json 的 permissions 中（合并，勿整体覆盖）"
  })

  acpSnippetDetails.append(
    acpSnippetSummary,
    acpSnippetIntro,
    acpSnippetTime,
    staleWarn,
    snippetLinesTitle,
    snippetLinesPre,
    snippetJsonTitle,
    snippetJsonPre,
    copySnippetBtn,
    copySnippetStatus,
  )
  advancedBody.appendChild(acpSnippetDetails)
  return section
}

function buildProviderCard(app: App, provider: ProviderConfig, health: ProviderHealth | undefined, removable = false): HTMLElement {
  const card = document.createElement("article")
  const expanded = app.expandedProviders.has(provider.id)
  const entry = providerCatalogEntry(provider.id)
  const job = app.snapshot?.installJobs.find((item) => item.providerId === provider.id)
  const state = installState(job, health)
  card.className = `provider-card${expanded ? " is-expanded" : ""}`
  card.dataset.providerId = provider.id
  card.dataset.installStatus = job?.status === "running"
    ? "installing"
    : health?.installState === "broken"
      ? "broken"
      : health?.installed
        ? "installed"
        : health
          ? "missing"
          : "unknown"
  card.tabIndex = -1
  card.style.setProperty("--provider-color", providerColor(provider.id, provider.color))

  const head = el("div", "provider-head")
  const expand = document.createElement("button")
  expand.type = "button"
  expand.className = "provider-head-toggle"
  expand.setAttribute("aria-expanded", String(expanded))
  expand.appendChild(providerAvatar(app, provider, 32))
  const identity = el("div", "provider-identity")
  const nameRow = document.createElement("div")
  const name = document.createElement("strong")
  name.textContent = provider.name
  nameRow.appendChild(name)
  if (provider.custom) {
    const badge = el("span", "mini-badge")
    badge.textContent = "自定义"
    nameRow.appendChild(badge)
  }
  const integration = integrationLabel(entry)
  if (integration) {
    const badge = document.createElement("span")
    badge.className = `mini-badge is-${integration.tone}`
    badge.textContent = integration.text
    badge.title = integration.title
    nameRow.appendChild(badge)
  }
  if (entry?.individualUse && entry.individualUse !== "yes") {
    const availability = el("span", "mini-badge is-availability")
    availability.textContent = entry.individualUse === "no" ? "个人不可用" : "有条件可用"
    availability.title = entry.individualUseNotice ?? "个人可用性受限"
    nameRow.appendChild(availability)
  }
  const installBadge = document.createElement("span")
  installBadge.className = `mini-badge install-badge is-${state.tone}`
  installBadge.textContent = state.text
  installBadge.title = state.title
  nameRow.appendChild(installBadge)
  if (health?.source?.startsWith("wsl:")) {
    const distro = health.source.slice(4)
    const wslPill = document.createElement("span")
    wslPill.className = "wsl-source-pill"
    wslPill.dataset.wslSource = distro
    wslPill.textContent = `WSL · ${distro}`
    wslPill.title = `CLI 运行于 WSL 发行版：${distro}`
    nameRow.appendChild(wslPill)
  }
  if (health?.update?.status === "available") {
    const updateBadge = el("span", "mini-badge is-update")
    updateBadge.textContent = health.update.latest ? `可更新 v${health.update.latest}` : "可更新"
    updateBadge.title = "检测到新版本，可展开后一键更新"
    nameRow.appendChild(updateBadge)
  }
  const id = el("span", "provider-id mono")
  id.textContent = provider.id
  identity.append(nameRow, id)
  const chevron = el("span", "provider-chevron")
  chevron.setAttribute("aria-hidden", "true")
  chevron.appendChild(icon("chevronDown", 12))
  expand.append(identity, chevron)
  head.appendChild(expand)

  const toggleLabel = el("label", "switch")
  const enableToggle = document.createElement("input")
  enableToggle.type = "checkbox"
  enableToggle.checked = provider.enabled
  enableToggle.disabled = app.configBusy
  enableToggle.setAttribute("aria-label", `启用 ${provider.name}`)
  const track = el("span", "switch-track")
  const thumb = el("span", "switch-thumb")
  track.appendChild(thumb)
  toggleLabel.append(enableToggle, track)
  head.appendChild(toggleLabel)
  enableToggle.addEventListener("change", () => {
    const next = enableToggle.checked
    app.queueConfigPatch(
      { providers: { [provider.id]: { enabled: next } } },
      `已${next ? "启用" : "停用"} ${provider.name}`,
    )
  })

  const body = el("div", "provider-body")
  body.id = `provider-body-${provider.id}`
  body.hidden = !expanded
  expand.setAttribute("aria-controls", body.id)
  expand.setAttribute("aria-label", `${expanded ? "收起" : "展开"} ${provider.name} 配置`)
  const setExpanded = (next: boolean): void => {
    if (next) app.expandedProviders.add(provider.id)
    else app.expandedProviders.delete(provider.id)
    card.classList.toggle("is-expanded", next)
    body.hidden = !next
    expand.setAttribute("aria-expanded", String(next))
    expand.setAttribute("aria-label", `${next ? "收起" : "展开"} ${provider.name} 配置`)
  }
  expand.addEventListener("click", () => setExpanded(body.hidden))
  card.append(head, body)

  const modelForm = el("form", "provider-model")
  const modelLabel = el("label", "field-label")
  modelLabel.htmlFor = `model-${provider.id}`
  modelLabel.textContent = "模型"

  const discovered = app.providerModels[provider.id]?.models ?? []
  const models: ProviderModelOption[] = [...discovered]
  if (provider.model && !models.some((model) => model.id === provider.model)) {
    models.unshift({ id: provider.model, source: "当前 TeamConfig", origin: "configured", isDefault: true })
  }
  const modelListId = `models-${provider.id}`
  const combobox = el("div", "model-combobox")
  const modelInput = document.createElement("input")
  modelInput.type = "text"
  modelInput.className = "input input-compact"
  modelInput.id = `model-${provider.id}`
  modelInput.value = provider.model
  modelInput.placeholder = "选择或手动输入模型"
  modelInput.maxLength = 200
  modelInput.spellcheck = false
  modelInput.autocomplete = "off"
  modelInput.setAttribute("role", "combobox")
  modelInput.setAttribute("aria-autocomplete", "list")
  modelInput.setAttribute("aria-expanded", "false")
  modelInput.setAttribute("aria-controls", modelListId)
  const caret = el("span", "model-combobox-caret")
  caret.setAttribute("aria-hidden", "true")
  caret.appendChild(icon("chevronDown", 11))
  const modelMenu = el("div", "model-options")
  modelMenu.id = modelListId
  modelMenu.setAttribute("role", "listbox")
  modelMenu.hidden = true

  const sourceCounts: Record<ModelSourceKind, number> = { realtime: 0, user: 0, custom: 0, builtin: 0 }
  for (const model of models) sourceCounts[modelSourceKind(model)] += 1
  const sourceBreakdown = (["realtime", "user", "custom", "builtin"] as ModelSourceKind[])
    .filter((kind) => sourceCounts[kind] > 0)
    .map((kind) => `${MODEL_SOURCE_LABEL[kind]} ${sourceCounts[kind]}`)
  const discovery = app.providerModels[provider.id]
  const modelHint = el("span", "model-source-hint")
  modelHint.textContent = models.length
    ? `共 ${models.length} 个${sourceBreakdown.length ? ` · ${sourceBreakdown.join(" · ")}` : ""}`
    : discovery
      ? "未检测到本机 CLI 或配置"
      : "自动读取配置文件"
  if (discovery?.detail) {
    modelHint.title = discovery.detail
    if (/实时模型命令失败/.test(discovery.detail)) {
      modelHint.textContent += " · 实时列表失败，已回退配置/缓存"
    }
  }
  const effortField = el("div", "field")
  const effortLabel = el("label", "field-label")
  effortLabel.htmlFor = `effort-${provider.id}`
  effortLabel.textContent = "思考强度"
  const effortSelect = el("select", "input input-compact")
  effortSelect.id = `effort-${provider.id}`
  const capabilities = resolveProviderCapabilities(provider.id, health?.version)
  const effortInvalid = fillCapabilityOptions(
    effortSelect,
    capabilities.reasoningEfforts,
    provider.reasoningEffort ?? "",
    EFFORT_OPTION_LABEL,
  )
  effortField.append(effortLabel, effortSelect)
  if (capabilities.reasoningEfforts.length === 0 && !effortInvalid) {
    effortSelect.hidden = true
    const note = el("span", "field-unsupported-note", "CLI 自动管理（无外部覆盖参数）")
    note.dataset.unsupportedParam = "reasoningEffort"
    effortField.appendChild(note)
  }
  if (effortInvalid) {
    effortField.appendChild(fieldInvalidWarning("思考强度", effortInvalid))
  }

  const contextField = el("div", "field")
  const contextLabel = el("label", "field-label")
  contextLabel.htmlFor = `context-${provider.id}`
  contextLabel.textContent = "上下文长度"
  const contextSelect = el("select", "input input-compact")
  contextSelect.id = `context-${provider.id}`
  const contextInvalid = fillCapabilityOptions(
    contextSelect,
    capabilities.contextWindows,
    provider.contextWindow ?? "",
    CONTEXT_OPTION_LABEL,
    (value) => canonicalContextWindowValue(provider.id, value),
  )
  contextField.append(contextLabel, contextSelect)
  if (capabilities.contextWindows.length === 0 && !contextInvalid) {
    contextSelect.hidden = true
    const note = el("span", "field-unsupported-note", "CLI 自动管理（不支持覆盖）")
    note.dataset.unsupportedParam = "contextWindow"
    contextField.appendChild(note)
  }
  if (contextInvalid) {
    contextField.appendChild(fieldInvalidWarning("上下文长度", contextInvalid))
  }

  const advancedRow = el("div", "provider-advanced")
  advancedRow.append(effortField, contextField)
  let refreshOpenCodeMeta: (() => void) | undefined
  if (provider.id === "opencode") {
    const standaloneWrap = el("label", "provider-standalone-toggle")
    const standaloneBox = document.createElement("input")
    standaloneBox.type = "checkbox"
    standaloneBox.id = "opencode-standalone"
    standaloneBox.checked = provider.opencodeStandalone === true
    standaloneBox.addEventListener("change", () => {
      app.queueConfigPatch(
        { providers: { [provider.id]: { opencodeStandalone: standaloneBox.checked } } },
        `OpenCode --standalone 已${standaloneBox.checked ? "开启" : "关闭"}`,
        `provider:${provider.id}`,
      )
    })
    standaloneWrap.append(standaloneBox, document.createTextNode("独立私密服务（--standalone）"))
    advancedRow.appendChild(standaloneWrap)
    const ctxOverrideField = el("div", "field")
    const ctxOverrideLabel = document.createElement("label")
    ctxOverrideLabel.className = "field-label"
    ctxOverrideLabel.htmlFor = `opencode-context-override-${provider.id}`
    ctxOverrideLabel.textContent = "自定义模型上下文档位"
    const ctxOverrideSelect = document.createElement("select")
    ctxOverrideSelect.className = "input input-compact"
    ctxOverrideSelect.id = `opencode-context-override-${provider.id}`
    ctxOverrideSelect.dataset.opencodeContextOverride = ""
    const tiers: Array<[string, string]> = [
      ["", "不覆盖（配置 limit.context / 未知）"],
      ["32768", "32K"], ["65536", "64K"], ["131072", "128K"],
      ["204800", "200K"], ["262144", "256K"], ["524288", "512K"], ["1048576", "1M"],
    ]
    for (const [value, text] of tiers) {
      const opt = document.createElement("option")
      opt.value = value
      opt.textContent = text
      ctxOverrideSelect.appendChild(opt)
    }
    const ctxMeta = el("p", "settings-note opencode-model-meta")
    ctxMeta.dataset.opencodeModelMeta = ""
    const selectedModelId = (): string => modelInput.value.trim() || provider.model || ""
    refreshOpenCodeMeta = () => {
      const id = selectedModelId()
      const meta = models.find((item) => item.id === id)
      const override = provider.modelContextOverrides?.[id]
      const overrideValue = override ? String(override) : ""
      if (!Array.from(ctxOverrideSelect.options).some((o) => o.value === overrideValue)) {
        const opt = document.createElement("option")
        opt.value = overrideValue
        opt.textContent = `${Math.round(override! / 1024)}K（当前覆盖）`
        ctxOverrideSelect.appendChild(opt)
      }
      ctxOverrideSelect.value = overrideValue
      const billing = meta?.billing === "free" ? "免费" : meta?.billing === "paid" ? "付费" : "计费未知"
      const ctx = meta?.contextMax ? `${fmtCtx(meta.contextMax)}（${meta.contextSource === "user" ? "用户覆盖" : meta.contextSource === "config" ? "opencode.json limit.context" : "未知"}）` : "未知（不猜测）"
      ctxMeta.textContent = `模型 ${id || "（未选择）"}：${billing} · 上下文 ${ctx}。用户覆盖优先于 OpenCode 配置；注入仅用于 standalone 独立会话，不修改 opencode.json。`
      ctxMeta.title = [meta?.billingSource, meta?.source].filter(Boolean).join(" | ")
    }
    ctxOverrideSelect.addEventListener("change", () => {
      const id = selectedModelId()
      if (!id) {
        app.notify("请先选择或填写模型 ID，再设置上下文档位", "warn")
        return
      }
      const next = { ...(provider.modelContextOverrides ?? {}) }
      if (ctxOverrideSelect.value) next[id] = Number(ctxOverrideSelect.value)
      else delete next[id]
      app.queueConfigPatch(
        { providers: { [provider.id]: { modelContextOverrides: next } } },
        `${provider.name} 模型上下文档位已保存`,
        `provider:${provider.id}`,
      )
    })
    ctxOverrideField.append(ctxOverrideLabel, ctxOverrideSelect, ctxMeta)
    advancedRow.appendChild(ctxOverrideField)
    refreshOpenCodeMeta()
  }

  const modelWarning = el("p", "settings-status tone-warn model-warning")
  modelWarning.setAttribute("role", "status")
  modelWarning.hidden = true

  const queueModelPatch = (): void => {
    app.queueConfigPatch(
      {
        providers: {
          [provider.id]: {
            model: modelInput.value.trim(),
            reasoningEffort: effortSelect.value,
            contextWindow: contextSelect.value,
          },
        },
      },
      `${provider.name} 模型设置已保存`,
      `provider:${provider.id}`,
    )
  }
  const syncModelWarning = (): void => {
    refreshOpenCodeMeta?.()
    const candidate = modelInput.value.trim()
    const unknown = Boolean(candidate) && models.length > 0 && !models.some((model) => model.id === candidate)
    modelWarning.hidden = !unknown
    modelWarning.textContent = unknown
      ? `警告：${candidate} 不在本机发现的模型列表中。自动保存后派发会明确失败并提示，不会静默改用其他模型。`
      : ""
  }
  effortSelect.addEventListener("change", () => {
    syncModelWarning()
    queueModelPatch()
  })
  contextSelect.addEventListener("change", () => {
    syncModelWarning()
    queueModelPatch()
  })

  let visibleModels: ProviderModelOption[] = []
  let activeIndex = -1
  let menuOpen = false
  let filterActive = false
  const updateActive = (): void => {
    const options = Array.from(modelMenu.querySelectorAll<HTMLElement>(".model-option"))
    options.forEach((option, index) => {
      const active = index === activeIndex
      option.classList.toggle("is-active", active)
      option.setAttribute("aria-selected", String(active))
    })
    const active = options[activeIndex]
    if (active) modelInput.setAttribute("aria-activedescendant", active.id)
    else modelInput.removeAttribute("aria-activedescendant")
  }
  const renderMenu = (): void => {
    const query = filterActive ? modelInput.value.trim().toLowerCase() : ""
    visibleModels = models.filter((model) => {
      if (!query) return true
      return model.id.toLowerCase().includes(query) || model.name?.toLowerCase().includes(query) || model.source.toLowerCase().includes(query)
    })
    modelMenu.replaceChildren()
    if (visibleModels.length === 0) {
      const empty = el("div", "model-empty")
      empty.textContent = query ? "没有匹配模型，可保留手动输入" : "未发现模型，可手动输入"
      modelMenu.appendChild(empty)
      activeIndex = -1
      updateActive()
      return
    }
    visibleModels.forEach((model, index) => {
      const option = el("div", "model-option")
      option.id = `${modelListId}-option-${index}`
      option.setAttribute("role", "option")
      option.dataset.modelId = model.id
      const main = el("span", "model-option-main")
      const id = el("span", "model-option-id")
      id.textContent = model.id
      const meta = el("span", "model-option-meta")
      const kind = modelSourceKind(model)
      const billingLabel = model.billing === "free" ? "免费" : model.billing === "paid" ? "付费" : model.billing === "unknown" ? "计费未知" : ""
      const ctxLabel = model.contextMax ? `${fmtCtx(model.contextMax)} 上下文` : ""
      meta.textContent = [model.name, MODEL_SOURCE_LABEL[kind], billingLabel, ctxLabel, model.isDefault ? "默认" : ""].filter(Boolean).join(" · ")
      meta.title = [model.source, model.billingSource, model.contextSource ? `上下文来源:${model.contextSource}` : ""].filter(Boolean).join(" | ")
      main.append(id, meta)
      option.appendChild(main)
      const origin = document.createElement("span")
      const originKind = kind === "custom" ? "configured" : kind === "realtime" || kind === "builtin" ? "vendor" : "user"
      origin.className = `model-origin origin-${originKind}`
      origin.textContent = MODEL_SOURCE_LABEL[kind]
      option.appendChild(origin)
      modelMenu.appendChild(option)
    })
    activeIndex = 0
    updateActive()
  }
  const positionMenu = (): void => {
    if (!menuOpen) return
    modelMenu.classList.remove("open-up")
    const rect = modelInput.getBoundingClientRect()
    const below = window.innerHeight - rect.bottom
    const above = rect.top
    modelMenu.classList.toggle("open-up", below < 220 && above > below)
  }
  const setMenuOpen = (open: boolean): void => {
    menuOpen = open
    modelInput.setAttribute("aria-expanded", String(open))
    modelMenu.hidden = !open
    if (open) {
      renderMenu()
      window.addEventListener("resize", positionMenu)
      requestAnimationFrame(positionMenu)
    } else {
      window.removeEventListener("resize", positionMenu)
      modelInput.removeAttribute("aria-activedescendant")
    }
  }
  const selectModel = (model: ProviderModelOption): void => {
    modelInput.value = model.id
    filterActive = false
    syncModelWarning()
    queueModelPatch()
    setMenuOpen(false)
    modelInput.focus()
  }
  const openAllModels = (): void => {
    filterActive = false
    setMenuOpen(true)
  }

  modelInput.addEventListener("focus", openAllModels)
  modelInput.addEventListener("click", openAllModels)
  modelInput.addEventListener("input", () => {
    filterActive = true
    syncModelWarning()
    setMenuOpen(true)
  })
  // Commit the typed value on blur; typing itself only filters the menu.
  modelInput.addEventListener("change", () => {
    syncModelWarning()
    queueModelPatch()
  })
  modelInput.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      if (!menuOpen) setMenuOpen(true)
      if (visibleModels.length === 0) return
      activeIndex = event.key === "ArrowDown"
        ? (activeIndex + 1) % visibleModels.length
        : (activeIndex - 1 + visibleModels.length) % visibleModels.length
      updateActive()
      modelMenu.querySelector<HTMLElement>(".model-option.is-active")?.scrollIntoView({ block: "nearest" })
      return
    }
    if (event.key === "Enter" && menuOpen && visibleModels[activeIndex]) {
      event.preventDefault()
      selectModel(visibleModels[activeIndex])
      return
    }
    if (event.key === "Escape") {
      event.preventDefault()
      setMenuOpen(false)
      return
    }
    if (event.key === "Tab") setMenuOpen(false)
  })
  modelInput.addEventListener("blur", () => {
    window.setTimeout(() => {
      if (!combobox.contains(document.activeElement)) setMenuOpen(false)
    }, 0)
  })
  modelMenu.addEventListener("pointerdown", (event) => {
    if ((event.target as HTMLElement).closest(".model-option")) event.preventDefault()
  })
  modelMenu.addEventListener("click", (event) => {
    const option = (event.target as HTMLElement).closest<HTMLElement>(".model-option")
    const model = visibleModels.find((entry) => entry.id === option?.dataset.modelId)
    if (model) selectModel(model)
  })
  combobox.append(modelInput, caret, modelMenu)

  const reloadModels = document.createElement("button")
  reloadModels.type = "button"
  reloadModels.className = "icon-btn tiny"
  reloadModels.title = "重新读取 CLI 模型配置"
  reloadModels.setAttribute("aria-label", `重新读取 ${provider.name} 模型配置`)
  reloadModels.appendChild(icon("refresh", 11))
  reloadModels.addEventListener("click", () => {
    if (reloadModels.disabled) return
    reloadModels.disabled = true
    void app.loadProviderModels(provider.id, { force: true }).finally(() => {
      reloadModels.disabled = false
    })
  })
  modelForm.addEventListener("submit", (event) => {
    event.preventDefault()
    syncModelWarning()
    queueModelPatch()
    void app.flushPendingConfig()
  })
  const policy = el("p", "settings-note model-policy")
  policy.textContent = "模型优先级：显式任务参数 > 这里保存的默认模型 > CLI 默认。"
  const autosaveMeta = el("div", "model-autosave")
  autosaveMeta.append(autosavePill(app, `provider:${provider.id}`), scopeNote())
  modelForm.append(modelLabel, autosaveMeta, combobox, modelHint, reloadModels, advancedRow, modelWarning, policy)
  syncModelWarning()
  body.appendChild(modelForm)
  if (provider.id === "antigravity") body.appendChild(antigravityPermissionEditor(app, provider))
  const avatarFold = el("details", "avatar-fold")
  const avatarSummary = document.createElement("summary")
  avatarSummary.textContent = "形象与头像（内置动物 / 自定义上传）"
  avatarFold.append(avatarSummary, avatarEditor(app, provider))
  body.appendChild(avatarFold)

  const healthGrid = el("dl", "health-grid")
  const installedLabel = health?.installState === "broken"
    ? "启动器损坏"
    : health
      ? (health.installed ? "已安装" : "未安装")
      : "未检测"
  const version = health?.version || (health ? "未获取" : "—")
  healthGrid.append(
    metaRow("安装", installedLabel, health?.installState === "broken" ? "is-warn" : health?.installed ? "is-ok" : health ? "is-warn" : ""),
    metaRow("版本", version, version !== "未获取" && version !== "—" ? "mono" : ""),
    metaRow("登录", `${authLabel(health)}${health?.authDetail ? ` · ${health.authDetail}` : ""}`, health?.auth === "logged_in" ? "is-ok" : ""),
    metaRow("更新", updateLabel(health), health?.update?.status === "available" ? "is-warn" : ""),
  )
  body.appendChild(healthGrid)
  if (entry?.individualUse && entry.individualUse !== "yes" && entry.individualUseNotice) {
    const availabilityNote = el("p", "provider-availability-note")
    availabilityNote.setAttribute("role", "status")
    availabilityNote.textContent = `个人可用性提示：${entry.individualUseNotice}`
    body.appendChild(availabilityNote)
  }
  if (health?.detectionNote) {
    const note = el("p", "settings-status tone-warn provider-detection-note")
    note.setAttribute("role", "status")
    note.textContent = health.detectionNote
    body.appendChild(note)
  }
  body.appendChild(quotaPanel(health))

  if (health?.executablePath) {
    const path = el("div", "provider-path")
    path.title = health.executablePath
    path.appendChild(icon("folder", 11))
    const text = document.createElement("span")
    text.textContent = truncateMiddle(health.executablePath, 30, 18)
    path.appendChild(text)
    path.appendChild(copyButton("复制可执行文件路径", health.executablePath, app, "icon-btn tiny"))
    body.appendChild(path)
  }
  if (health?.checkedAt) {
    const checked = el("p", "provider-checked")
    checked.textContent = `上次检测：${new Date(health.checkedAt).toLocaleString("zh-CN", { hour12: false })}`
    body.appendChild(checked)
  }

  const actions = el("div", "provider-actions")
  const status = el("p", "provider-action-status")
  status.setAttribute("role", "status")
  status.hidden = true

  const setStatus = (text: string, tone: "info" | "error" | "success" | "warn" = "info"): void => {
    status.hidden = false
    status.className = `provider-action-status tone-${tone}`
    status.textContent = text
  }

  const runDetect = async (trigger: HTMLButtonElement): Promise<void> => {
    if (trigger.disabled) return
    trigger.disabled = true
    trigger.setAttribute("aria-busy", "true")
    setStatus("正在检测版本、登录与额度…")
    try {
      const result = await app.tool<unknown>("team_provider_probe", { providerId: provider.id, checkUpdate: false }, "read")
      const nextHealth = healthFromToolResult(result, provider.id)
      if (nextHealth) app.setHealth(provider.id, nextHealth)
      setStatus("检测完成", "success")
      app.notify(`${provider.name} 检测完成`, "success")
      app.render()
    } catch (error) {
      trigger.disabled = false
      trigger.removeAttribute("aria-busy")
      setStatus(errorText(error), errorIsTimeout(error) ? "warn" : "error")
      app.notify(`${provider.name} 检测失败：${errorText(error)}`, errorIsTimeout(error) ? "warn" : "error")
    }
  }

  const runUpdateCheck = async (trigger: HTMLButtonElement): Promise<void> => {
    if (trigger.disabled) return
    trigger.disabled = true
    trigger.setAttribute("aria-busy", "true")
    setStatus("正在执行只读的更新检查…")
    try {
      const result = await app.tool<unknown>("team_provider_probe", { providerId: provider.id, checkUpdate: true }, "read")
      const nextHealth = healthFromToolResult(result, provider.id)
      if (nextHealth) app.setHealth(provider.id, nextHealth)
      setStatus(updateLabel(nextHealth ?? health), "success")
      app.render()
    } catch (error) {
      trigger.disabled = false
      trigger.removeAttribute("aria-busy")
      setStatus(errorText(error), errorIsTimeout(error) ? "warn" : "error")
      app.notify(`${provider.name} 更新检查失败：${errorText(error)}`, errorIsTimeout(error) ? "warn" : "error")
    }
  }

  const runInstall = async (kind: "install" | "update", trigger: HTMLButtonElement): Promise<void> => {
    if (trigger.disabled) return
    trigger.disabled = true
    trigger.setAttribute("aria-busy", "true")
    const actionLabel = kind === "install" ? "安装" : "更新"
    setStatus(`已启动${actionLabel}命令，流式输出会显示在下方；不自动重试。`)
    try {
      const result = await app.tool<unknown>(
        kind === "install" ? "team_provider_install" : "team_provider_update",
        { providerId: provider.id },
        "write",
      )
      const toolError = extractCallToolError(result)
      if (toolError) throw new Error(toolError)
      setStatus(`${actionLabel}命令已启动，正在等待 CLI 输出…`, "success")
      app.notify(`${provider.name} ${actionLabel}命令已启动`, "success")
      await app.refreshNow(true)
    } catch (error) {
      trigger.removeAttribute("aria-busy")
      trigger.disabled = false
      const message = errorText(error)
      const hostBlocked = /permission|denied|blocked|rejected|forbidden|not allowed|授权|批准|拦截|MCP Apps/i.test(message)
      setStatus(
        hostBlocked
          ? `${message}。这可能是宿主对 MCP App 写操作的授权拦截；插件不能绕过。请允许该操作，或复制下方命令在终端执行。`
          : message,
        "error",
      )
      app.notify(`${provider.name} ${actionLabel}启动失败：${message}`, "error")
    }
  }

  const installCommand = formatArgv(provider.commands.install ?? [])
  const updateCommand = formatArgv(provider.commands.update)
  const broken = health?.installState === "broken" || health?.repairable === true
  const running = job?.status === "running"
  const updateAvailable = health?.update?.status === "available"
  const primaryKind: "install" | "update" | "detect" = broken
    ? installCommand
      ? "install"
      : "detect"
    : updateAvailable
      ? updateCommand
        ? "update"
        : "detect"
      : health?.installed
        ? "detect"
        : installCommand
          ? "install"
          : "detect"

  const primary = document.createElement("button")
  primary.type = "button"
  primary.className = "btn btn-primary btn-small provider-primary-action"
  primary.appendChild(icon(primaryKind === "detect" ? "search" : "download", 12))
  primary.appendChild(
    document.createTextNode(
      running
        ? primaryKind === "install"
          ? "安装中…"
          : primaryKind === "update"
            ? "更新中…"
            : "检测中…"
        : primaryKind === "install"
          ? broken
            ? "一键修复安装"
            : job?.status === "failed"
              ? "重试安装"
              : "一键安装"
          : primaryKind === "update"
            ? job?.status === "failed"
              ? "重试更新"
              : "一键更新"
            : "检测",
    ),
  )
  primary.title = primaryKind === "detect"
    ? "以只读方式检测版本、登录与额度"
    : `单击直接执行：${primaryKind === "install" ? installCommand : updateCommand}`
  primary.disabled = running || app.configBusy
  primary.addEventListener("click", () => {
    if (primaryKind === "detect") void runDetect(primary)
    else void runInstall(primaryKind, primary)
  })

  const more = el("details", "provider-more-menu")
  const moreSummary = el("summary", "btn btn-quiet btn-small")
  moreSummary.textContent = "…"
  moreSummary.setAttribute("aria-label", "更多操作")
  moreSummary.title = "更多操作"
  const moreList = el("div", "provider-more-list")
  more.append(moreSummary, moreList)

  const menuItem = (
    iconName: IconName,
    text: string,
    onClick: (button: HTMLButtonElement) => void,
    className = "",
  ): HTMLButtonElement => {
    const item = document.createElement("button")
    item.type = "button"
    if (className) item.className = className
    item.append(icon(iconName, 12), document.createTextNode(text))
    item.addEventListener("click", () => onClick(item))
    return item
  }

  moreList.appendChild(menuItem("search", "检测", (item) => void runDetect(item)))
  moreList.appendChild(menuItem("refresh", "检查更新", (item) => void runUpdateCheck(item)))
  if (installCommand) {
    moreList.appendChild(menuItem("copy", "复制安装命令", () => void app.copyText(installCommand, "安装命令")))
  }
  if (updateCommand) {
    moreList.appendChild(menuItem("copy", "复制更新命令", () => void app.copyText(updateCommand, "更新命令")))
  }
  const installDocUrl = provider.installUrl || entry?.installUrl || ""
  const homepageUrl = provider.homepageUrl || entry?.homepageUrl || ""
  if (installDocUrl) {
    moreList.appendChild(
      menuItem("book", "安装文档", () => void app.openExternal(installDocUrl, `${provider.name} 安装文档`)),
    )
  }
  if (homepageUrl) {
    moreList.appendChild(menuItem("external", "官网", () => void app.openExternal(homepageUrl, `${provider.name} 官网`)))
  }
  if (provider.commands.auth.length > 0) {
    moreList.appendChild(
      menuItem("key", "复制登录命令", () => void app.copyText(provider.commands.auth.join("\n"), "登录命令")),
    )
  }
  if (removable) {
    const remove = menuItem(
      "close",
      "移除可选 CLI",
      (item) => {
        item.disabled = true
        void confirmAction({
          title: `移除 ${provider.name}？`,
          message: "仅从 TeamConfig 移除该可选 CLI 的配置，不会卸载本机程序或删除任务记录。",
          confirmLabel: "移除",
          danger: true,
        }).then((accepted) => {
          if (!accepted) { item.disabled = false; return }
          void app.removeOptionalProvider(provider.id, provider.name).then((ok) => {
            if (!ok) item.disabled = false
          })
        })
      },
      "is-danger",
    )
    moreList.appendChild(remove)
  }

  moreList.addEventListener("click", (event) => {
    if ((event.target as HTMLElement).closest("button")) more.open = false
  })
  const onDocPointerDown = (event: PointerEvent): void => {
    if (!more.isConnected) {
      document.removeEventListener("pointerdown", onDocPointerDown)
      return
    }
    if (!more.contains(event.target as Node)) more.open = false
  }
  more.addEventListener("toggle", () => {
    document.removeEventListener("pointerdown", onDocPointerDown)
    if (more.open) document.addEventListener("pointerdown", onDocPointerDown)
  })

  actions.append(primary, more)

  body.append(actions, status)
  const panel = installPanel(app, job)
  if (panel) body.appendChild(panel)

  const commands: string[] = []
  if (installCommand) commands.push(`安装命令：${installCommand}`)
  if (updateCommand) commands.push(`更新命令：${updateCommand}`)
  if (provider.commands.auth.length) commands.push(`登录命令：${provider.commands.auth.join(" && ")}`)
  if (commands.length) {
    const hint = el("p", "provider-command-hint")
    hint.textContent = commands.join(" · ")
    body.appendChild(hint)
  }
  return card
}

function imageMime(file: File): string {
  if (isUploadMime(file.type)) return file.type
  const name = file.name.toLowerCase()
  if (name.endsWith(".png")) return "image/png"
  if (name.endsWith(".webp")) return "image/webp"
  return ""
}

interface UploadSlot {
  kind: "office" | "cat"
  providerId?: string
  providerName?: string
  input: HTMLInputElement
  label: HTMLLabelElement
  status: HTMLElement
}

async function uploadImage(app: App, slot: UploadSlot, file: File): Promise<void> {
  const mime = imageMime(file)
  if (!mime) {
    slot.status.textContent = "只接受 PNG 或 WebP 图片。"
    slot.status.className = "settings-status tone-error"
    slot.input.value = ""
    return
  }
  if (file.size > 2 * 1024 * 1024) {
    slot.status.textContent = "图片不能超过 2MB（Server 上限）。"
    slot.status.className = "settings-status tone-error"
    slot.input.value = ""
    return
  }
  slot.label.classList.add("is-busy")
  slot.status.textContent = "正在读取图片…"
  slot.status.className = "settings-status tone-info"
  let dataUrl = ""
  try {
    dataUrl = await readFileAsDataUrl(file)
    if (!/^data:image\/(?:png|webp);base64,/i.test(dataUrl)) {
      throw new Error("读取结果不是 PNG/WebP data URL")
    }
  } catch (error) {
    slot.label.classList.remove("is-busy")
    slot.status.textContent = errorText(error)
    slot.status.className = "settings-status tone-error"
    slot.input.value = ""
    return
  }
  slot.status.textContent = "正在上传并更新 appearance…"
  try {
    await app.tool<unknown>(
      "team_asset_upload",
      {
        kind: slot.kind,
        ...(slot.kind === "cat" ? { providerId: slot.providerId } : {}),
        dataBase64: dataUrl,
        fileName: file.name,
      },
      "write",
    )
    app.notify(slot.kind === "office" ? "办公室素材已更新" : "猫咪素材已更新", "success")
    await app.refreshNow(true)
  } catch (error) {
    slot.label.classList.remove("is-busy")
    slot.status.textContent = `${errorText(error)}${errorIsTimeout(error) ? " 未自动重试，请刷新核对。" : ""}`
    slot.status.className = `settings-status ${errorIsTimeout(error) ? "tone-warn" : "tone-error"}`
    slot.input.value = ""
    app.notify("素材上传失败或未确认，未自动重试", errorIsTimeout(error) ? "warn" : "error")
    return
  }
  slot.input.value = ""
  slot.label.classList.remove("is-busy")
  app.render()
}

function buildConcurrencySection(app: App, snapshot: TeamSnapshot): HTMLElement {
  const section = el("section", "settings-section concurrency-section")
  section.appendChild(sectionHead("并发与调度", "单宿主进程单写入者内并发；非 Git 同目录写任务串行。", "branch"))

  const row = el("div", "provider-advanced")
  const addField = (
    id: string,
    label: string,
    value: number,
    min: number,
    max: number,
    key: "maxParallel" | "maxParallelPerProvider",
    toast: string,
  ): void => {
    const field = el("div", "field")
    const name = el("label", "field-label")
    name.htmlFor = id
    name.textContent = label
    const input = document.createElement("input")
    input.type = "number"
    input.className = "input input-compact"
    input.id = id
    input.min = String(min)
    input.max = String(max)
    input.step = "1"
    input.value = String(value)
    input.addEventListener("change", () => {
      const parsed = Math.round(Number(input.value))
      const next = Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : value
      input.value = String(next)
      app.queueConfigPatch({ [key]: next }, toast)
    })
    field.append(name, input)
    row.appendChild(field)
  }

  addField(
    "setting-max-parallel",
    "全局并发上限（1–32）",
    snapshot.config.maxParallel,
    1,
    32,
    "maxParallel",
    "全局并发上限已保存",
  )
  addField(
    "setting-max-parallel-per-provider",
    "单 CLI 并发上限（1–16）",
    snapshot.config.maxParallelPerProvider ?? 2,
    1,
    16,
    "maxParallelPerProvider",
    "单 CLI 并发上限已保存",
  )
  section.appendChild(row)

  // 自动路由策略 & 默认工作模式（白话文案，直接写回 TeamConfig）。
  const routeRow = el("div", "provider-advanced")
  const selectField = (
    id: string,
    label: string,
    current: string,
    options: Array<[string, string]>,
    key: "selectionMode" | "defaultView",
    toast: string,
  ): void => {
    const field = el("div", "field")
    const name = el("label", "field-label")
    name.htmlFor = id
    name.textContent = label
    const sel = document.createElement("select")
    sel.className = "input input-compact"
    sel.id = id
    for (const [value, text] of options) sel.append(new Option(text, value))
    sel.value = current
    sel.addEventListener("change", () => app.queueConfigPatch({ [key]: sel.value }, toast))
    field.append(name, sel)
    routeRow.appendChild(field)
  }
  selectField(
    "setting-selection-mode",
    "自动路由策略",
    snapshot.config.selectionMode === "manual" ? "manual" : "auto",
    [["auto", "自动挑选已启用的 CLI"], ["manual", "每次手动指定 CLI"]],
    "selectionMode",
    "路由策略已保存",
  )
  selectField(
    "setting-default-view",
    "默认工作模式",
    snapshot.config.defaultView === "chat" ? "chat" : "flow",
    [["flow", "任务流程图"], ["chat", "对话工作台"]],
    "defaultView",
    "默认工作模式已保存",
  )
  section.appendChild(routeRow)
  return section
}

/** 看门狗阈值与运行开关入口（0.21.0）：默认 notify-only，危险项显式开启。 */
function buildWatchdogSection(app: App, snapshot: TeamSnapshot): HTMLElement {
  const section = el("section", "settings-section watchdog-section")
  section.appendChild(sectionHead("看门狗与运行开关", "默认只提示不自动杀；硬上限与强制判活需显式开启。开关改动写入 TeamConfig，环境变量仍然优先。", "shield"))
  const watchdog = snapshot.config.watchdog ?? { mode: "notify" as const, idleTimeoutMs: 120_000, autoKillAfterMs: 0, acpIdleTimeoutMs: 300_000 }
  const row = el("div", "provider-advanced")

  const modeField = el("div", "field")
  const modeLabel = el("label", "field-label", "看门狗模式")
  const modeSelect = document.createElement("select")
  modeSelect.className = "input input-compact"
  modeSelect.dataset.watchdogMode = ""
  modeSelect.append(new Option("只提示（推荐）", "notify"), new Option("到达阈值自动终止", "auto"))
  modeSelect.value = watchdog.mode === "auto" ? "auto" : "notify"
  modeSelect.addEventListener("change", () => {
    const next = modeSelect.value === "auto" ? "auto" : "notify"
    if (next === "auto") {
      void confirmAction({
        title: "开启自动终止？",
        message: "自动模式会在 CLI 长时无输出时直接终止进程组，不再等待你确认。建议保留只提示模式。",
        confirmLabel: "开启自动终止",
        danger: true,
      }).then((accepted) => {
        if (!accepted) {
          modeSelect.value = "notify"
          return
        }
        app.queueConfigPatch({ watchdog: { mode: "auto" } }, "看门狗已切换为自动终止")
      })
      return
    }
    app.queueConfigPatch({ watchdog: { mode: "notify" } }, "看门狗已切换为只提示")
  })
  modeField.append(modeLabel, modeSelect)
  row.appendChild(modeField)

  const watchdogInputs: Partial<Record<"idleTimeoutMs" | "autoKillAfterMs" | "acpIdleTimeoutMs", HTMLInputElement>> = {}
  const secondsField = (key: "idleTimeoutMs" | "autoKillAfterMs" | "acpIdleTimeoutMs", label: string, value: number, allowZero: boolean): void => {
    const field = el("div", "field")
    const name = el("label", "field-label", label)
    const input = document.createElement("input")
    input.type = "number"
    input.className = "input input-compact"
    input.min = allowZero ? "0" : "5"
    input.step = "5"
    input.value = String(Math.round(value / 1000))
    input.dataset.watchdogField = key
    watchdogInputs[key] = input
    input.addEventListener("change", () => {
      const seconds = Math.max(allowZero ? 0 : 5, Math.round(Number(input.value) || 0))
      const idleSec = key === "idleTimeoutMs" ? seconds : Math.max(5, Math.round(Number(watchdogInputs.idleTimeoutMs?.value) || 120))
      const autoSec = key === "autoKillAfterMs" ? seconds : Math.max(0, Math.round(Number(watchdogInputs.autoKillAfterMs?.value) || 0))
      if (autoSec > 0 && autoSec <= idleSec) {
        const prev = key === "idleTimeoutMs" ? (watchdog.idleTimeoutMs ?? 120_000) : (watchdog.autoKillAfterMs ?? 0)
        input.value = String(Math.round(prev / 1000))
        app.notify("自动硬上限必须为 0（关闭）或严格大于无输出提示阈值", "warn")
        return
      }
      input.value = String(seconds)
      app.queueConfigPatch({ watchdog: { [key]: seconds * 1000 } }, `${label}已保存`)
    })
    field.append(name, input)
    row.appendChild(field)
  }
  secondsField("idleTimeoutMs", "无输出提示阈值（秒）", watchdog.idleTimeoutMs ?? 120_000, false)
  secondsField("autoKillAfterMs", "自动硬上限（秒，0=关闭）", watchdog.autoKillAfterMs ?? 0, true)
  secondsField("acpIdleTimeoutMs", "ACP 热会话空闲（秒）", watchdog.acpIdleTimeoutMs ?? 300_000, false)
  section.appendChild(row)

  // 多信号判活模式（off / shadow / enforce），底层写入两个灰度开关。
  const multiField = el("div", "field")
  const multiLabel = el("label", "field-label", "多信号判活模式")
  const multiSelect = document.createElement("select")
  multiSelect.className = "input input-compact"
  multiSelect.dataset.watchdogMultiSignal = ""
  multiSelect.append(new Option("关闭（仅单信号）", "off"), new Option("影子（只记录）", "shadow"), new Option("强制执行", "enforce"))
  const featFlags = app.features as unknown as Record<string, boolean>
  multiSelect.value = featFlags.watchdogMultiSignalEnforce === true ? "enforce" : featFlags.watchdogMultiSignalShadow !== false ? "shadow" : "off"
  multiSelect.addEventListener("change", () => {
    const mode = multiSelect.value
    app.queueConfigPatch({ featureOverrides: { watchdogMultiSignalShadow: mode !== "off", watchdogMultiSignalEnforce: mode === "enforce" } }, "多信号判活模式已保存")
  })
  multiField.append(multiLabel, multiSelect)
  section.appendChild(multiField)

  const switchHead = el("p", "settings-note", "常用运行开关（仅展示用户级开关；关闭只降级对应能力，不改变写路径。Worktree 合并审查已上移到「安全与审批」）")
  section.appendChild(switchHead)
  const grid = el("div", "settings-switch-grid")
  const overrides = snapshot.config.featureOverrides ?? {}
  for (const descriptor of UI_USER_SWITCHES) {
    // 合并审查开关在安全分区以白话文案单独呈现，避免重复控件。
    if (descriptor.name === "mergeWorktreeReview") continue
    const current = app.features[descriptor.name] !== false
    const item = el("label", "settings-switch")
    const box = document.createElement("input")
    box.type = "checkbox"
    box.checked = current
    box.dataset.featureSwitch = descriptor.name
    box.addEventListener("change", () => {
      app.queueConfigPatch({ featureOverrides: { [descriptor.name]: box.checked } }, `已${box.checked ? "开启" : "关闭"} ${descriptor.label}`)
    })
    const envForced = overrides[descriptor.name] === undefined && current !== descriptor.defaultEnabled
    const text = el("span", "settings-switch-text")
    text.append(
      el("strong", "", envForced ? `${descriptor.label}（环境变量覆盖）` : descriptor.label),
      el("span", "settings-switch-desc", descriptor.description),
    )
    item.append(box, text)
    if (envForced) {
      item.classList.add("is-overridden")
      box.disabled = true
    }
    grid.appendChild(item)
  }
  section.appendChild(grid)
  return section
}

function isActiveCli(provider: ProviderConfig, health: ProviderHealth | undefined): boolean {
  return provider.enabled && health?.installed !== false && health?.installState !== "missing"
}

function isWslCli(provider: ProviderConfig, health?: ProviderHealth): boolean {
  const exec = provider.custom?.executable?.trim() || provider.executable
  return exec.startsWith("/") || Boolean(health?.source?.startsWith("wsl:"))
}

function buildWslSection(app: App, snapshot: TeamSnapshot): HTMLElement {
  const section = el("section", "settings-section wsl-section")
  section.dataset.wslSettings = ""
  section.appendChild(sectionHead("WSL 桥接", "Windows 与 WSL 目录彻底隔离；开关与扫描管理 WSL 内 CLI。", "terminal"))

  const wsl = snapshot.config.wsl ?? { enabled: false, distro: "", defaultCwd: "" }
  const enabled = snapshot.config.wsl !== undefined ? wsl.enabled : app.features.wslCliBridge
  const distro = wsl.distro || app.wslDiscovery.distro || ""

  const toggleRow = el("label", "wsl-toggle-row")
  const checkbox = document.createElement("input")
  checkbox.type = "checkbox"
  checkbox.id = "setting-wsl-enabled"
  checkbox.checked = enabled
  const toggleText = document.createElement("span")
  toggleText.textContent = "启用 WSL CLI 桥接"
  toggleRow.append(checkbox, toggleText)
  section.appendChild(toggleRow)

  const distroField = el("div", "field")
  const distroLabel = el("label", "field-label")
  distroLabel.htmlFor = "setting-wsl-distro"
  distroLabel.textContent = "WSL 发行版（留空自动取默认）"
  const distroInput = document.createElement("input")
  distroInput.type = "text"
  distroInput.id = "setting-wsl-distro"
  distroInput.className = "input input-compact"
  distroInput.placeholder = "例如 Ubuntu-24.04"
  distroInput.value = wsl.distro
  distroInput.setAttribute("list", "wsl-distro-options")
  const distroList = document.createElement("datalist")
  distroList.id = "wsl-distro-options"
  for (const name of app.wslDiscovery.distros) {
    const opt = document.createElement("option")
    opt.value = name
    distroList.appendChild(opt)
  }
  distroField.append(distroLabel, distroInput, distroList)
  section.appendChild(distroField)

  const cwdField = el("div", "field")
  const cwdLabel = el("label", "field-label")
  cwdLabel.htmlFor = "setting-wsl-default-cwd"
  cwdLabel.textContent = "WSL 默认工作目录（Linux 路径，拒绝 /mnt）"
  const cwdInput = document.createElement("input")
  cwdInput.type = "text"
  cwdInput.id = "setting-wsl-default-cwd"
  cwdInput.className = "input input-compact"
  cwdInput.placeholder = "例如 /root 或 /home/user/work"
  cwdInput.spellcheck = false
  cwdInput.value = wsl.defaultCwd ?? ""
  cwdField.append(cwdLabel, cwdInput)
  section.appendChild(cwdField)

  const saveWsl = (): void => {
    app.queueConfigPatch(
      { wsl: { enabled: checkbox.checked, distro: distroInput.value.trim(), defaultCwd: cwdInput.value.trim() } },
      checkbox.checked ? "WSL 设置已保存" : "WSL 桥接已关闭",
    )
  }
  checkbox.addEventListener("change", saveWsl)
  distroInput.addEventListener("change", saveWsl)
  cwdInput.addEventListener("change", saveWsl)

  const scanRow = el("div", "wsl-scan-row")
  const scanBtn = document.createElement("button")
  scanBtn.type = "button"
  scanBtn.className = "btn btn-quiet btn-small"
  scanBtn.dataset.wslScan = ""
  scanBtn.disabled = app.wslDiscovery.loading
  scanBtn.append(icon("search", 12), document.createTextNode(app.wslDiscovery.loading ? "扫描中…" : "扫描 WSL 内 CLI"))
  scanBtn.addEventListener("click", () => void app.discoverWsl(distroInput.value.trim() || undefined))
  scanRow.appendChild(scanBtn)
  if (app.wslDiscovery.distro) {
    const badge = el("span", "muted-note")
    badge.textContent = `发行版：${app.wslDiscovery.distro}`
    scanRow.appendChild(badge)
  }
  section.appendChild(scanRow)

  if (app.wslDiscovery.error) {
    statusLine(section, app.wslDiscovery.error, "warn")
  } else if (app.wslDiscovery.available) {
    const fold = el("details", "settings-fold wsl-discover-fold")
    fold.dataset.wslDiscoverFold = ""
    fold.open = true
    const foldSum = document.createElement("summary")
    foldSum.className = "settings-fold-summary"
    foldSum.textContent = `已发现 CLI（${app.wslDiscovery.commands.length}）`
    fold.appendChild(foldSum)
    const list = el("div", "wsl-discover-list")
    if (app.wslDiscovery.commands.length === 0) {
      const empty = el("p", "muted-note")
      empty.textContent = `${app.wslDiscovery.distro} 内未发现支持的 CLI。`
      list.appendChild(empty)
    } else {
      for (const cmd of app.wslDiscovery.commands) {
        const row = el("div", "wsl-discover-item")
        const meta = el("div", "wsl-discover-meta")
        const name = document.createElement("strong")
        name.textContent = cmd.name
        const pathEl = el("span", "mono muted-note wsl-discover-path")
        pathEl.textContent = cmd.path
        pathEl.title = cmd.path
        meta.append(name, pathEl)
        const addBtn = document.createElement("button")
        addBtn.type = "button"
        addBtn.className = "btn btn-quiet btn-small"
        addBtn.disabled = cmd.alreadyAdded || app.configBusy
        addBtn.textContent = cmd.alreadyAdded ? "已加入" : "加入团队"
        addBtn.addEventListener("click", () => void app.addWslCli(cmd, distro || app.wslDiscovery.distro))
        row.append(meta, addBtn)
        list.appendChild(row)
      }
    }
    fold.appendChild(list)
    section.appendChild(fold)
  }
  return section
}

function buildAppearance(app: App, snapshot: TeamSnapshot): HTMLElement {
  const section = el("section", "settings-section appearance-section")
  section.appendChild(sectionHead("外观与形象", "主题、配色与全局形象素材；这些偏好写入 TeamConfig，不改变 CLI 权限。", "branch"))

  const themeField = el("div", "field")
  const themeLabel = el("label", "field-label")
  themeLabel.htmlFor = "setting-theme"
  themeLabel.textContent = "主题预设（点击卡片即时切换）"
  // 隐藏但保留的 <select id="setting-theme">：兼容旧脚本、无障碍与键盘操作。
  const themeSelect = el("select", "input sr-only")
  themeSelect.id = "setting-theme"
  themeSelect.setAttribute("aria-label", "主题预设")
  for (const theme of THEME_OPTIONS) {
    const option = document.createElement("option")
    option.value = theme.id
    option.textContent = `${theme.label} · ${theme.hint}`
    option.selected = snapshot.config.appearance.theme === theme.id
    themeSelect.appendChild(option)
  }
  themeField.append(themeLabel, themeSelect)
  section.appendChild(themeField)

  // 可视化主题卡片网格：动态遍历 THEME_OPTIONS，迷你预览缩略图 + 中文名 + 点击切换。
  const activeTheme = snapshot.config.appearance.theme
  const themeGrid = el("div", "theme-card-grid")
  themeGrid.setAttribute("role", "radiogroup")
  themeGrid.setAttribute("aria-label", "主题预设")
  const themeCards: Array<{ id: string; card: HTMLButtonElement }> = []
  const syncThemeCards = (id: string): void => {
    for (const entry of themeCards) {
      const on = entry.id === id
      entry.card.classList.toggle("is-active", on)
      entry.card.setAttribute("aria-checked", String(on))
    }
  }
  for (const theme of THEME_OPTIONS) {
    const sw = themeSwatch(theme.id)
    const card = document.createElement("button")
    card.type = "button"
    card.className = "theme-card"
    card.dataset.themeCard = theme.id
    card.setAttribute("role", "radio")
    card.setAttribute("aria-checked", String(theme.id === activeTheme))
    card.title = `${theme.label} · ${theme.hint}`
    const preview = el("span", "theme-card-preview")
    preview.style.setProperty("--sw-bg", sw.bg)
    preview.style.setProperty("--sw-surface", sw.surface)
    preview.style.setProperty("--sw-line", sw.line)
    preview.style.setProperty("--sw-accent", sw.accent)
    preview.style.setProperty("--sw-ink", sw.ink)
    preview.append(el("span", "theme-swatch-bar"), el("span", "theme-swatch-bar short"), el("span", "theme-swatch-dot"))
    const name = el("span", "theme-card-name", theme.label)
    const check = el("span", "theme-card-check")
    check.appendChild(icon("check", 12))
    card.append(preview, name, check)
    if (theme.id === activeTheme) card.classList.add("is-active")
    card.addEventListener("click", () => {
      if (themeSelect.value === theme.id) return
      themeSelect.value = theme.id
      syncThemeCards(theme.id)
      app.queueConfigPatch({ appearance: { theme: theme.id } }, "主题已保存")
    })
    themeGrid.appendChild(card)
    themeCards.push({ id: theme.id, card })
  }
  themeSelect.addEventListener("change", () => {
    syncThemeCards(themeSelect.value)
    app.queueConfigPatch({ appearance: { theme: themeSelect.value } }, "主题已保存")
  })
  section.appendChild(themeGrid)

  const colors = el("div", "theme-colors")
  type ThemeColorKey = "accentColor" | "backgroundColor" | "surfaceColor"
  const colorRefs: Array<{ key: ThemeColorKey; picker: HTMLInputElement; text: HTMLInputElement; fallback: string }> = []
  const queueColors = (): void => {
    const values = Object.fromEntries(colorRefs.map((ref) => [ref.key, ref.text.value.trim()]))
    app.queueConfigPatch({ appearance: values }, "自定义配色已保存")
  }
  const makeColor = (key: ThemeColorKey, label: string, fallback: string): void => {
    const value = snapshot.config.appearance[key]
    const field = el("div", "field")
    const name = el("label", "field-label")
    name.textContent = label
    const row = el("div", "color-input-wrap")
    const picker = document.createElement("input")
    picker.type = "color"
    picker.value = value || fallback
    const text = el("input", "input input-compact")
    text.value = value
    text.placeholder = "留空使用预设"
    text.spellcheck = false
    text.maxLength = 7
    text.dataset.themeColor = key
    picker.addEventListener("input", () => {
      text.value = picker.value
    })
    picker.addEventListener("change", () => {
      text.value = picker.value
      queueColors()
    })
    text.addEventListener("input", () => {
      if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(text.value.trim())) picker.value = text.value.trim()
    })
    text.addEventListener("change", queueColors)
    row.append(picker, text)
    field.append(name, row)
    colors.appendChild(field)
    colorRefs.push({ key, picker, text, fallback })
  }
  makeColor("accentColor", "主色", "#5fd6ae")
  makeColor("backgroundColor", "背景色", "#141517")
  makeColor("surfaceColor", "面板色", "#1e2023")
  const colorActions = el("div", "theme-color-actions")
  const resetColors = document.createElement("button")
  resetColors.type = "button"
  resetColors.className = "btn btn-quiet btn-small"
  resetColors.textContent = "恢复预设配色"
  resetColors.disabled = app.configBusy
  resetColors.addEventListener("click", () => {
    for (const ref of colorRefs) {
      ref.text.value = ""
      ref.picker.value = ref.fallback
    }
    queueColors()
  })
  colorActions.append(resetColors)
  colors.appendChild(colorActions)
  section.appendChild(colors)

  const note = el("p", "settings-note")
  note.textContent = "主题与配色立即生效。自定义颜色留空时使用当前主题预设。"
  section.appendChild(note)

  // 动效/透明降级开关：纯客户端偏好，写入 <html data-reduced-effects> 并由 localStorage 记忆。
  const effectsRow = el("label", "settings-switch settings-reduced-effects")
  const effectsBox = document.createElement("input")
  effectsBox.type = "checkbox"
  effectsBox.dataset.reducedEffects = ""
  let reducedPref = document.documentElement.dataset.reducedEffects === "true"
  try {
    reducedPref = reducedPref || window.localStorage.getItem("cli-team-reduced-effects") === "true"
  } catch {
    /* ignore storage blocks */
  }
  effectsBox.checked = reducedPref
  effectsBox.addEventListener("change", () => {
    const on = effectsBox.checked
    document.documentElement.dataset.reducedEffects = on ? "true" : ""
    try {
      window.localStorage.setItem("cli-team-reduced-effects", on ? "true" : "")
    } catch {
      /* ignore storage blocks */
    }
    app.notify(on ? "已开启动效与透明降级" : "已恢复默认动效", "info")
  })
  const effectsText = el("span", "settings-switch-text")
  effectsText.append(
    el("strong", "", "动效与透明降级"),
    el("span", "settings-switch-desc", "降低渐变、模糊与透明动效；弱机或视觉敏感时更舒适。仅影响本机界面。"),
  )
  effectsRow.append(effectsBox, effectsText)
  section.appendChild(effectsRow)

  const cats = el("div", "asset-block")
  const catHead = el("div", "asset-head")
  const catTitle = document.createElement("div")
  const catName = document.createElement("strong")
  catName.textContent = "猫咪素材"
  const catSub = document.createElement("span")
  catSub.textContent = "可按 provider 替换，默认使用内置原创 SVG 猫"
  catTitle.append(catName, catSub)
  catHead.appendChild(catTitle)
  cats.appendChild(catHead)

  const catControls = el("div", "cat-asset-controls")
  const picker = el("select", "input input-compact")
  picker.setAttribute("aria-label", "选择要替换素材的 provider")
  for (const provider of app.providers) {
    const option = document.createElement("option")
    option.value = provider.id
    option.textContent = `${provider.name}（${provider.id}）`
    picker.appendChild(option)
  }
  catControls.appendChild(picker)

  const catPreviewWrap = el("div", "cat-preview-wrap")
  const catImg = el("img", "asset-preview cat-preview")
  catImg.alt = ""
  catPreviewWrap.appendChild(catImg)
  const catMeta = el("span", "cat-asset-meta")
  catPreviewWrap.appendChild(catMeta)
  cats.appendChild(catPreviewWrap)

  const catActions = el("div", "asset-actions")
  const catInput = document.createElement("input")
  catInput.type = "file"
  catInput.id = "upload-cat"
  catInput.accept = "image/png,image/webp"
  catInput.className = "sr-only"
  const catLabel = el("label", "btn btn-quiet btn-small")
  catLabel.htmlFor = catInput.id
  catLabel.appendChild(icon("upload", 12))
  catLabel.appendChild(document.createTextNode("上传此猫"))
  const catStatus = el("p", "settings-status")
  catStatus.setAttribute("role", "status")
  catStatus.hidden = true

  const refreshCat = (): void => {
    const provider = app.providers.find((entry) => entry.id === picker.value)
    if (!provider) return
    catImg.src = resolveCatSource(provider.id, provider, snapshot.config, snapshot)
    catImg.alt = `${provider.name} 当前猫咪素材`
    catMeta.textContent = `${assetPathLabel(snapshot.config.appearance.catAssets[provider.id])} · ${provider.id}`
  }
  picker.addEventListener("change", refreshCat)
  refreshCat()
  catInput.addEventListener("change", () => {
    const file = catInput.files?.[0]
    if (!file) return
    catStatus.hidden = false
    const provider = app.providers.find((entry) => entry.id === picker.value)
    if (!provider) return
    const slot: UploadSlot = {
      kind: "cat",
      providerId: provider.id,
      providerName: provider.name,
      input: catInput,
      label: catLabel,
      status: catStatus,
    }
    void uploadImage(app, slot, file)
  })
  catActions.append(catLabel, catInput)
  const resetCat = document.createElement("button")
  resetCat.type = "button"
  resetCat.className = "btn btn-quiet btn-small"
  resetCat.textContent = "恢复内置猫"
  resetCat.disabled = app.configBusy
  resetCat.addEventListener("click", () => {
    const provider = app.providers.find((entry) => entry.id === picker.value)
    if (!provider) return
    resetCat.disabled = true
    void app
      .saveConfig({ appearance: { catAssets: { [provider.id]: "" } } }, `${provider.name} 猫咪已恢复内置`)
      .then((ok) => {
        if (!ok) resetCat.disabled = false
      })
  })
  catActions.appendChild(resetCat)
  const catSize = el("span", "asset-limit")
  catSize.textContent = "PNG/WebP，服务端校验 magic bytes"
  catActions.appendChild(catSize)
  cats.append(catControls, catActions, catStatus)
  const catFold = el("details", "settings-fold cat-asset-fold")
  const catSummary = document.createElement("summary")
  catSummary.className = "settings-fold-summary"
  catSummary.textContent = "全局猫咪素材（进阶）"
  catFold.append(catSummary, cats)
  section.appendChild(catFold)
  const avatarNote = el("p", "settings-note")
  avatarNote.textContent = "每个 CLI 的形象与头像在对应 CLI 卡片内统一设置；此处仅管理全局猫咪素材。"
  section.appendChild(avatarNote)
  return section
}

function buildCustomForm(app: App): HTMLElement {
  const details = el("details", "settings-fold settings-custom-fold")
  const summary = document.createElement("summary")
  summary.className = "settings-fold-summary"
  summary.append(icon("terminal", 13), document.createTextNode("添加自定义 CLI"))
  details.appendChild(summary)
  const section = el("section", "settings-section custom-section")
  section.appendChild(
    sectionHead("添加自定义 CLI", "添加本机或 WSL 可执行文件（/ 开头走 WSL）；不读取凭证。", "terminal"),
  )
  const form = el("form", "custom-form")
  form.noValidate = true

  const fields = el("div", "form-grid two")
  const addField = (
    key: string,
    label: string,
    placeholder: string,
    required = true,
    type = "text",
  ): HTMLInputElement => {
    const wrap = el("div", "field")
    const labelNode = el("label", "field-label")
    labelNode.htmlFor = `custom-${key}`
    labelNode.textContent = label
    const input = document.createElement("input")
    input.type = type
    input.id = `custom-${key}`
    input.className = "input"
    input.placeholder = placeholder
    input.required = required
    input.autocomplete = "off"
    input.spellcheck = false
    if (key === "id") input.pattern = "[A-Za-z0-9][A-Za-z0-9._:-]{0,79}"
    if (key === "args") input.placeholder = "--flag 或路径，每行一个参数"
    wrap.append(labelNode, input)
    fields.appendChild(wrap)
    return input
  }

  const idInput = addField("id", "ID", "my-cli")
  const nameInput = addField("name", "名称", "My CLI")
  const executableInput = addField("executable", "可执行文件", "mycli 或绝对路径")
  const modelFlagInput = addField("modelFlag", "模型参数", "--model")
  const colorField = el("div", "field")
  const colorLabel = el("label", "field-label")
  colorLabel.htmlFor = "custom-color"
  colorLabel.textContent = "代表色"
  const colorWrap = el("div", "color-input-wrap")
  const colorInput = document.createElement("input")
  colorInput.type = "color"
  colorInput.id = "custom-color"
  colorInput.value = "#8a8479"
  const colorText = el("span", "mono")
  colorText.textContent = colorInput.value
  colorInput.addEventListener("input", () => {
    colorText.textContent = colorInput.value
  })
  colorWrap.append(colorInput, colorText)
  colorField.append(colorLabel, colorWrap)
  fields.appendChild(colorField)

  const installField = el("div", "field")
  const installLabel = el("label", "field-label")
  installLabel.htmlFor = "custom-installUrl"
  installLabel.textContent = "安装地址（可选）"
  const installInput = document.createElement("input")
  installInput.type = "url"
  installInput.id = "custom-installUrl"
  installInput.className = "input"
  installInput.placeholder = "https://"
  installInput.autocomplete = "off"
  installInput.spellcheck = false
  installField.append(installLabel, installInput)
  fields.appendChild(installField)

  const argsField = el("div", "field field-wide")
  const argsLabel = el("label", "field-label")
  argsLabel.htmlFor = "custom-args"
  argsLabel.textContent = "启动参数（可选，每行一个）"
  const argsInput = document.createElement("textarea")
  argsInput.id = "custom-args"
  argsInput.className = "input textarea"
  argsInput.rows = 3
  argsInput.placeholder = "--print\n--output-format\njson"
  argsInput.spellcheck = false
  argsField.append(argsLabel, argsInput)
  fields.appendChild(argsField)

  const promptField = el("div", "field")
  const promptLabel = el("label", "field-label")
  promptLabel.htmlFor = "custom-promptMode"
  promptLabel.textContent = "提示词传递"
  const promptSelect = el("select", "input")
  promptSelect.id = "custom-promptMode"
  for (const [value, text] of [
    ["arg", "命令行参数"],
    ["stdin", "标准输入"],
  ]) {
    const option = document.createElement("option")
    option.value = value
    option.textContent = text
    promptSelect.appendChild(option)
  }
  promptField.append(promptLabel, promptSelect)
  fields.appendChild(promptField)

  const outputField = el("div", "field")
  const outputLabel = el("label", "field-label")
  outputLabel.htmlFor = "custom-outputFormat"
  outputLabel.textContent = "输出格式"
  const outputSelect = el("select", "input")
  outputSelect.id = "custom-outputFormat"
  for (const [value, text] of [
    ["text", "纯文本"],
    ["ndjson", "NDJSON"],
  ]) {
    const option = document.createElement("option")
    option.value = value
    option.textContent = text
    outputSelect.appendChild(option)
  }
  outputField.append(outputLabel, outputSelect)
  fields.appendChild(outputField)

  const error = el("p", "inline-error")
  error.setAttribute("role", "alert")
  error.hidden = true
  const actions = el("div", "custom-actions")
  const note = el("span", "settings-note")
  note.textContent = "新 CLI 默认启用；不会执行额外探测，可在上方卡片手动检测。"
  const submit = document.createElement("button")
  submit.type = "submit"
  submit.className = "btn btn-primary"
  submit.textContent = "添加 CLI"
  actions.append(note, submit)

  form.addEventListener("submit", (event) => {
    event.preventDefault()
    error.hidden = true
    const id = idInput.value.trim()
    const name = nameInput.value.trim()
    const executable = executableInput.value.trim()
    const installUrl = installInput.value.trim()
    const color = colorInput.value.trim()
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/.test(id)) {
      error.textContent = "ID 需以字母或数字开头，只能包含字母、数字、点、下划线、冒号、短横线（≤80）。"
      error.hidden = false
      idInput.focus()
      return
    }
    if (app.providers.some((provider) => provider.id === id)) {
      error.textContent = `ID 已存在：${id}。请换一个 ID。`
      error.hidden = false
      idInput.focus()
      return
    }
    if (!name || !executable) {
      error.textContent = "名称和可执行文件不能为空。"
      error.hidden = false
      ;(!name ? nameInput : executableInput).focus()
      return
    }
    if (installUrl) {
      try {
        const parsed = new URL(installUrl)
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("bad protocol")
      } catch {
        error.textContent = "安装地址必须是 http(s) URL。"
        error.hidden = false
        installInput.focus()
        return
      }
    }
    const args = argsInput.value
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 40)
    const modelFlag = modelFlagInput.value.trim() || "--model"
    const custom = {
      id,
      name,
      executable,
      args,
      promptMode: promptSelect.value === "stdin" ? "stdin" : "arg",
      outputFormat: outputSelect.value === "ndjson" ? "ndjson" : "text",
      modelFlag,
      color,
      installUrl,
    }
    const patch = {
      providers: {
        [id]: {
          name,
          executable,
          enabled: true,
          model: "",
          color,
          installUrl,
          custom,
        },
      },
    }
    submit.disabled = true
    submit.textContent = "添加中…"
    void app.saveConfig(patch, `已添加自定义 CLI ${name}`).then((ok) => {
      if (!ok) {
        submit.disabled = false
        submit.textContent = "添加 CLI"
      }
    })
  })

  form.append(fields, error, actions)
  section.appendChild(form)
  details.appendChild(section)
  return details
}

const CONTEXT_SCOPE_LABEL: Record<TeamContextScope, string> = {
  none: "不共享上下文",
  current_session: "仅当前会话摘要",
  upstream_summary: "仅上游任务摘要",
}

/**
 * Member avatar: the member's own built-in animal when it declares one,
 * otherwise the CLI avatar. Always rendered through `<img>`.
 */
function memberAvatar(app: App, member: TeamMember, provider: ProviderConfig | undefined, size = 36): HTMLElement {
  const builtinId = member.avatarConfig?.source === "builtin" ? member.avatarConfig.builtinId : undefined
  const source = builtinId ? BUILTIN_AVATAR_LIBRARY[builtinId] : undefined
  if (!source) return providerAvatar(app, provider, size)
  const wrap = el("span", "provider-avatar")
  if (provider) wrap.style.setProperty("--provider-color", providerColor(provider.id, provider.color))
  wrap.style.width = `${size}px`
  wrap.style.height = `${size}px`
  const img = document.createElement("img")
  img.alt = ""
  img.width = size
  img.height = size
  img.loading = "eager"
  img.decoding = "async"
  img.addEventListener("error", () => {
    wrap.replaceWith(providerAvatar(app, provider, size))
  })
  img.src = source
  wrap.appendChild(img)
  return wrap
}

/** Read-only member card: identity, role, capabilities and collaboration visibility. */
function buildMemberCard(app: App, member: TeamMember, provider: ProviderConfig | undefined): HTMLElement {
  const card = el("article", "member-card")
  card.dataset.memberId = member.memberId
  card.dataset.providerId = member.providerId

  const head = el("div", "member-card-head")
  head.appendChild(memberAvatar(app, member, provider))
  const identity = el("div", "member-card-identity")
  const name = document.createElement("strong")
  name.textContent = member.displayName
  const role = el("span", "member-role")
  role.textContent = member.role
  identity.append(name, role)
  head.appendChild(identity)
  card.appendChild(head)

  const cli = el("p", "member-cli")
  cli.textContent = `映射 CLI：${provider?.name ?? member.providerId}（${member.providerId}）`
  card.appendChild(cli)

  const caps = el("div", "skill-chips")
  if (member.capabilities.length === 0) {
    const none = el("span", "skill-chip")
    none.textContent = "未声明能力标签"
    caps.appendChild(none)
  } else {
    for (const capability of member.capabilities) {
      const chip = el("span", "skill-chip")
      chip.textContent = capability
      chip.title = capability
      caps.appendChild(chip)
    }
  }
  card.appendChild(caps)

  const scope = el("p", "member-scope")
  scope.textContent = `协作可见性：${CONTEXT_SCOPE_LABEL[member.contextScope]}（白名单字段 + 二次脱敏 + 只读数据块）`
  scope.title = `contextScope: ${member.contextScope}`
  card.appendChild(scope)

  if (member.defaultSkillIds.length) {
    const skills = el("p", "member-skills")
    skills.textContent = `推荐技能（不会自动注入）：${member.defaultSkillIds.join("、")}`
    card.appendChild(skills)
  }
  return card
}

function buildMembers(app: App, snapshot: TeamSnapshot): HTMLElement {
  const allMembers = Object.values(snapshot.config.members ?? {})
  const activeMembers = allMembers.filter((m) => {
    const provider = app.providers.find((p) => p.id === m.providerId)
    return provider ? isActiveCli(provider, snapshot.health[provider.id]) : false
  })
  const details = el("details", "settings-fold members-section")
  const summary = document.createElement("summary")
  summary.className = "settings-fold-summary"
  summary.append(icon("users", 13), document.createTextNode(`团队成员（${activeMembers.length}）`))
  details.appendChild(summary)

  const section = el("section", "settings-section")
  section.appendChild(
    sectionHead(
      `团队成员（${activeMembers.length}）`,
      "成员只是已安装并启用 CLI 的只读投影；不会扩大审批或沙箱范围。",
      "users",
    ),
  )
  if (!app.features.memberView) {
    // Switch off: fall back to the plain provider view. Member facts stay in
    // the config but are neither shown nor assembled into dispatched prompts.
    const off = el("p", "settings-status tone-warn")
    off.dataset.memberView = "off"
    off.textContent = "团队成员视图已关闭（team.memberView）：这里回退为 Provider 基础视图，任务派发不再装配成员 brief 与协作上下文。"
    section.appendChild(off)
    details.appendChild(section)
    return details
  }
  if (activeMembers.length === 0) {
    const empty = el("p", "muted-note")
    empty.textContent = "当前没有已安装并启用的成员。"
    section.appendChild(empty)
    details.appendChild(section)
    return details
  }
  const grid = el("div", "member-grid")
  for (const member of activeMembers) {
    grid.appendChild(buildMemberCard(app, member, app.providers.find((provider) => provider.id === member.providerId)))
  }
  section.appendChild(grid)
  details.appendChild(section)
  return details
}

function buildTrust(app: App, snapshot: TeamSnapshot): HTMLElement {
  const details = el("details", "settings-fold trust-section")
  const summary = document.createElement("summary")
  summary.className = "settings-fold-summary"
  summary.append(icon("shield", 13), document.createTextNode(`技能与信任边界（${snapshot.skillCatalog.length}）`))
  details.appendChild(summary)
  const section = el("section", "settings-section")
  section.appendChild(
    sectionHead(
      "技能与信任边界",
      "只列出内置技能与受信任目录中的 SKILL.md。设置页展示实际注入记录，不扫描其他路径。",
      "shield",
    ),
  )

  const trustBox = el("div", "trust-box")
  trustBox.appendChild(icon("shield", 15))
  const trustText = document.createElement("div")
  const trustTitle = document.createElement("strong")
  trustTitle.textContent = "信任说明"
  const trustBody = document.createElement("p")
  trustBody.textContent =
    "内置技能随插件提供；受信任目录由 TeamConfig 指定。技能文件只作为指令上下文注入，不会在设置页执行。CLI 仍受其自身权限系统约束，控制台不会自动批准或绕过。"
  trustText.append(trustTitle, trustBody)
  trustBox.appendChild(trustText)
  section.appendChild(trustBox)

  const dirsHead = el("h3", "settings-subhead")
  dirsHead.textContent = `受信任目录（${snapshot.config.trustedSkillDirectories.length}）`
  section.appendChild(dirsHead)
  if (snapshot.config.trustedSkillDirectories.length === 0) {
    const none = el("p", "muted-note")
    none.textContent = "未配置受信任目录。仅内置技能可用。"
    section.appendChild(none)
  } else {
    const dirs = el("ul", "trust-dirs")
    for (const dir of snapshot.config.trustedSkillDirectories) {
      const li = document.createElement("li")
      li.appendChild(icon("folder", 12))
      const path = document.createElement("span")
      path.textContent = dir
      path.title = dir
      li.appendChild(path)
      li.appendChild(copyButton(`复制目录 ${dir}`, dir, app, "icon-btn tiny"))
      dirs.appendChild(li)
    }
    section.appendChild(dirs)
  }

  const catalogHead = el("h3", "settings-subhead")
  catalogHead.textContent = `技能目录（${snapshot.skillCatalog.length}）`
  section.appendChild(catalogHead)
  if (snapshot.skillCatalog.length === 0) {
    const none = el("p", "muted-note")
    none.textContent = "技能目录为空，或读取失败。"
    section.appendChild(none)
  } else {
    const list = el("ul", "catalog-list")
    for (const skill of snapshot.skillCatalog) {
      const li = document.createElement("li")
      const top = document.createElement("div")
      const name = document.createElement("strong")
      name.textContent = skill.name
      const badge = document.createElement("span")
      badge.className = `mini-badge ${skill.source === "trusted" ? "is-trusted" : ""}`
      badge.textContent = skill.source === "trusted" ? "受信任" : "内置"
      top.append(name, badge)
      const desc = document.createElement("p")
      desc.textContent = skill.description || "无描述"
      const id = el("span", "catalog-id mono")
      id.textContent = skill.id
      li.append(top, desc, id)
      list.appendChild(li)
    }
    section.appendChild(list)
  }

  const injectedHead = el("h3", "settings-subhead")
  injectedHead.textContent = "实际注入记录"
  section.appendChild(injectedHead)
  const injected = app.tasks
    .filter((task) => task.injectedSkills.length > 0 || task.skillIds.length > 0)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 8)
  if (injected.length === 0) {
    const none = el("p", "muted-note")
    none.textContent = "还没有任务注入技能。派发任务后，这里会显示实际注入清单。"
    section.appendChild(none)
  } else {
    const list = el("ul", "injection-list")
    for (const task of injected) {
      const li = document.createElement("li")
      const provider = app.providers.find((entry) => entry.id === task.providerId)
      li.appendChild(providerAvatar(app, provider, 24))
      const info = el("div", "injection-info")
      const top = document.createElement("div")
      const button = document.createElement("button")
      button.type = "button"
      button.className = "link-button"
      button.textContent = task.title
      button.title = task.title
      button.addEventListener("click", () => app.openTaskSession(task.id))
      top.appendChild(button)
      const status = statusPill(task)
      top.appendChild(status)
      const meta = el("span", "injection-meta")
      meta.textContent = `${task.providerName || task.providerId} · ${STATUS_META[task.status].label} · ${modeLabel(task)}`
      const skills = [...new Set([...task.injectedSkills, ...task.skillIds])]
      const skillText = el("span", "injection-skills")
      skillText.textContent = skills.map((id) => skillLabel(id, app.skillNames)).join("、")
      info.append(top, meta, skillText)
      li.appendChild(info)
      list.appendChild(li)
    }
    section.appendChild(list)
  }
  details.appendChild(section)
  return details
}

/** Safety panel: two-tier approval explainer + plain-language worktree merge switch. */
function buildApprovalSafety(app: App): HTMLElement {
  const section = el("section", "settings-section safety-approval-section")
  section.dataset.settingsSection = "approval"
  section.appendChild(sectionHead("安全与审批", "两级审批：低风险只读自动放行；高风险写操作必须由你显式确认。", "shield"))
  const box = el("div", "trust-box")
  box.appendChild(icon("shield", 15))
  const text = document.createElement("div")
  const title = document.createElement("strong")
  title.textContent = "两级审批策略"
  const body = el("p")
  body.textContent = "第一级（低风险）：只读探测、列目录、查看版本等由宿主自动放行，不打断工作流。第二级（高风险）：写入、删除、运行外部命令等一律暂停，等你逐次确认；每次批准仅对当次生效，不会扩大沙箱或复用给其它任务。"
  text.append(title, body)
  box.appendChild(text)
  section.appendChild(box)
  // Worktree 合并开关（白话文案）；写入 featureOverrides.mergeWorktreeReview。
  const overrides = app.snapshot?.config.featureOverrides ?? {}
  const current = app.features.mergeWorktreeReview !== false
  const mergeItem = el("label", "settings-switch settings-merge-switch")
  const mergeBox = document.createElement("input")
  mergeBox.type = "checkbox"
  mergeBox.checked = current
  mergeBox.dataset.featureSwitch = "mergeWorktreeReview"
  mergeBox.addEventListener("change", () => app.queueConfigPatch({ featureOverrides: { mergeWorktreeReview: mergeBox.checked } }, `已${mergeBox.checked ? "开启" : "关闭"} Worktree 合并审查`))
  const mergeText = el("span", "settings-switch-text")
  mergeText.append(el("strong", "", "允许把任务分支合并回工作目录"), el("span", "settings-switch-desc", "默认关闭：只做只读差异预检，绝不自动合并。开启后可在差异审查里手动把改动合并回主目录，合并前始终有一次确认。"))
  mergeItem.append(mergeBox, mergeText)
  if (overrides["mergeWorktreeReview"] === undefined && current !== false) { mergeBox.disabled = true; mergeItem.classList.add("is-overridden") }
  section.appendChild(mergeItem)
  return section
}

/** Runtime panel footer: expert overrides fold holding every non-user-facing switch. */
function buildExpertOverrides(app: App): HTMLElement {
  const details = el("details", "settings-fold expert-overrides")
  details.dataset.expertOverrides = ""
  const userNames = new Set<string>((UI_USER_SWITCHES as ReadonlyArray<{ name: string }>).map((d) => d.name))
  const features = app.features as unknown as Record<string, boolean>
  // 多信号两项由运行分区的「多信号判活模式」下拉统一管理，专家区不再重复。
  const multiSignal = new Set<string>(["watchdogMultiSignalShadow", "watchdogMultiSignalEnforce"])
  const keys = Object.keys(features).filter((key) => !userNames.has(key) && !multiSignal.has(key))
  const summary = document.createElement("summary")
  summary.className = "settings-fold-summary"
  summary.textContent = `专家覆盖（其余运行开关 ${keys.length}）`
  details.append(summary, el("p", "settings-note", "进阶运行开关，默认值适合绝大多数用法；除非明确需要请保持默认，环境变量仍然优先。"))
  const grid = el("div", "settings-switch-grid")
  for (const name of keys) {
    const item = el("label", "settings-switch")
    const box = document.createElement("input")
    box.type = "checkbox"
    box.checked = features[name] !== false
    box.dataset.featureSwitch = name
    box.addEventListener("change", () => app.queueConfigPatch({ featureOverrides: { [name]: box.checked } }, `已${box.checked ? "开启" : "关闭"} ${name}`))
    const text = el("span", "settings-switch-text")
    text.append(el("strong", "", name), el("span", "settings-switch-desc", "进阶开关（默认即可）"))
    item.append(box, text)
    grid.appendChild(item)
  }
  details.appendChild(grid)
  return details
}

export function renderSettings(app: App, snapshot: TeamSnapshot, container: HTMLElement): void {
  const view = el("div", "settings-view")

  const header = el("div", "settings-header")
  const back = document.createElement("button")
  back.type = "button"
  back.className = "btn btn-quiet btn-small settings-back"
  back.appendChild(icon("chevronLeft", 12))
  back.appendChild(document.createTextNode("返回团队"))
  back.addEventListener("click", () => app.closeSettings())
  const titleBlock = document.createElement("div")
  const eyebrow = el("span", "eyebrow")
  eyebrow.textContent = "SETTINGS · LOCAL ONLY"
  const h1 = document.createElement("h1")
  h1.textContent = "团队设置"
  const sub = document.createElement("p")
  sub.textContent = "管理 CLI 健康、会话布局与素材信任边界。常规设置自动保存；权限策略等高风险改动仍需显式确认。"
  titleBlock.append(eyebrow, h1, sub)
  const headerMeta = el("div", "settings-autosave")
  headerMeta.append(autosavePill(app, "global"), scopeNote())
  header.append(back, titleBlock, headerMeta)
  view.appendChild(header)

  if ((snapshot.scheduler as { readOnlyMode?: boolean } | undefined)?.readOnlyMode === true) {
    const ro = el("div", "settings-readonly-bar")
    ro.dataset.settingsReadonly = ""
    ro.setAttribute("role", "alert")
    const reason = (snapshot.scheduler as { readOnlyReason?: string } | undefined)?.readOnlyReason
    ro.textContent = `只读模式：${reason?.trim() || "写入已禁用"}，设置保存等写操作已禁用。`
    view.appendChild(ro)
  }

  // ── 顶部全局即时搜索 ──────────────────────────────────────────
  const toolbar = el("div", "settings-hub-toolbar")
  const searchWrap = el("div", "settings-hub-search")
  const searchIcon = el("span", "settings-hub-search-icon")
  searchIcon.appendChild(icon("search", 14))
  const searchInput = document.createElement("input")
  searchInput.type = "search"
  searchInput.className = "input input-compact settings-search"
  searchInput.dataset.settingsSearch = ""
  searchInput.placeholder = "搜索设置项（中/英文、Provider、开关名）…"
  searchInput.setAttribute("aria-label", "搜索设置项")
  // 从 App 上恢复搜索词：1s 轮询会整页重建，状态必须存在 App 而不是 DOM。
  searchInput.value = app.settingsSearch
  searchWrap.append(searchIcon, searchInput)
  toolbar.appendChild(searchWrap)
  view.appendChild(toolbar)
  const settingsEmpty = el("p", "muted-note settings-empty")
  settingsEmpty.dataset.settingsEmpty = ""
  settingsEmpty.hidden = true
  settingsEmpty.textContent = "没有匹配的设置项，请换个关键词试试。"
  view.appendChild(settingsEmpty)
  const providers = el("section", "settings-section providers-section")
  const activeProviders = app.providers.filter((provider) => isActiveCli(provider, snapshot.health[provider.id]))
  const inactiveProviders = app.providers
    .filter((provider) => !isActiveCli(provider, snapshot.health[provider.id]))
    .sort((a, b) => Number(isWslCli(a, snapshot.health[a.id])) - Number(isWslCli(b, snapshot.health[b.id])))
  const activeHost = activeProviders.filter((p) => !isWslCli(p, snapshot.health[p.id]))
  const activeWsl = activeProviders.filter((p) => isWslCli(p, snapshot.health[p.id]))
  providers.appendChild(
    sectionHead(
      `已启用 CLI（${activeProviders.length}）`,
      "Windows 本机与 WSL 分组展示且目录彻底隔离；未启用/未安装默认收起。",
      "cpu",
    ),
  )
  const hostHead = el("div", "provider-group-head")
  hostHead.append(el("strong", "", `Windows 本机（${activeHost.length}）`), el("span", "provider-group-note", "读写 Windows 工作目录"))
  providers.appendChild(hostHead)
  const grid = el("div", "provider-grid")
  grid.dataset.cliGroup = "host"
  for (const provider of activeHost) {
    const isOptional = providerCatalogEntry(provider.id)?.group === "optional" || Boolean(provider.custom)
    grid.appendChild(buildProviderCard(app, provider, snapshot.health[provider.id], isOptional))
  }
  if (activeHost.length === 0) {
    const empty = el("p", "muted-note")
    empty.textContent = "暂无已启用的 Windows CLI，可展开下方列表启用或安装。"
    grid.appendChild(empty)
  }
  providers.appendChild(grid)

  const wslEnabled = snapshot.config.wsl?.enabled ?? app.features.wslCliBridge
  if (activeWsl.length > 0 || wslEnabled) {
    const wslHead = el("div", "provider-group-head")
    wslHead.append(el("strong", "", `WSL（${activeWsl.length}）`), el("span", "provider-group-note", "独立 Linux 目录，与 Windows 隔离"))
    providers.appendChild(wslHead)
    const wslGrid = el("div", "provider-grid")
    wslGrid.dataset.cliGroup = "wsl"
    for (const provider of activeWsl) {
      const isOptional = providerCatalogEntry(provider.id)?.group === "optional" || Boolean(provider.custom)
      wslGrid.appendChild(buildProviderCard(app, provider, snapshot.health[provider.id], isOptional))
    }
    if (activeWsl.length === 0) {
      const empty = el("p", "muted-note")
      empty.textContent = "暂无已启用的 WSL CLI，可在右侧「WSL 桥接」扫描并加入。"
      wslGrid.appendChild(empty)
    }
    providers.appendChild(wslGrid)
  }

  const inactiveDrawer = el("details", "settings-fold provider-inactive-drawer")
  inactiveDrawer.dataset.inactiveCliDrawer = ""
  const inactiveSummary = document.createElement("summary")
  inactiveSummary.className = "settings-fold-summary"
  inactiveSummary.append(icon("plus", 12), document.createTextNode(`未启用 / 未安装 CLI（${inactiveProviders.length}）`))
  inactiveDrawer.appendChild(inactiveSummary)
  const inactiveGrid = el("div", "provider-grid provider-grid-inactive")
  for (const provider of inactiveProviders) {
    const isOptional = providerCatalogEntry(provider.id)?.group === "optional" || Boolean(provider.custom)
    inactiveGrid.appendChild(buildProviderCard(app, provider, snapshot.health[provider.id], isOptional))
  }
  if (inactiveProviders.length === 0) {
    const empty = el("p", "muted-note")
    empty.textContent = "全部 CLI 均已安装并启用。"
    inactiveGrid.appendChild(empty)
  }
  inactiveDrawer.appendChild(inactiveGrid)
  providers.appendChild(inactiveDrawer)

  const updateRow = el("div", "provider-update-row")
  const updateHint = el("span", "settings-note")
  updateHint.textContent = "启动时轻量检测版本；离线或查询失败仅降级提示。"
  const checkAll = document.createElement("button")
  checkAll.type = "button"
  checkAll.className = "btn btn-quiet btn-small"
  checkAll.appendChild(icon("refresh", 12))
  checkAll.appendChild(document.createTextNode("检查全部更新"))
  checkAll.addEventListener("click", () => void app.checkAllUpdates(false))
  updateRow.append(updateHint, checkAll)
  providers.appendChild(updateRow)

  const available = PROVIDER_CATALOG.filter(
    (entry) => entry.group === "optional" && !app.providers.some((provider) => provider.id === entry.id),
  )
  const addRow = el("div", "provider-add-row")
  if (available.length > 0) {
    const select = el("select", "input input-compact")
    select.setAttribute("aria-label", "选择要添加的其他 CLI 工具")
    for (const entry of available) {
      const option = document.createElement("option")
      option.value = entry.id
      option.textContent = entry.name
      option.title = entry.description
      select.appendChild(option)
    }
    const add = document.createElement("button")
    add.type = "button"
    add.className = "btn btn-quiet btn-small"
    add.appendChild(icon("plus", 11))
    add.appendChild(document.createTextNode("添加 CLI"))
    add.addEventListener("click", () => {
      add.disabled = true
      const entry = available.find((item) => item.id === select.value)
      void app.addOptionalProvider(select.value, entry?.name ?? select.value).then((ok) => {
        if (!ok) add.disabled = false
      })
    })
    const addLabel = el("span", "settings-note")
    addLabel.textContent = "其他 CLI 工具"
    addRow.append(addLabel, select, add)
  } else {
    const done = el("span", "muted-note")
    done.textContent = "所有内置可选 CLI 都已添加。"
    addRow.appendChild(done)
  }
  providers.appendChild(addRow)
  // ── 分区构建：沿用既有 section builder，重新组织为 6 大统一分区 ──
  const appearanceSec = buildAppearance(app, snapshot)
  const concurrencySec = buildConcurrencySection(app, snapshot)
  const wslSec = buildWslSection(app, snapshot)
  const customSec = buildCustomForm(app)
  const membersSec = buildMembers(app, snapshot)
  const trustSec = buildTrust(app, snapshot)
  const approvalSec = buildApprovalSafety(app)
  const watchdogSec = buildWatchdogSection(app, snapshot)
  const expertSec = buildExpertOverrides(app)

  const doctorSec = el("section", "settings-section")
  doctorSec.dataset.doctorSection = ""
  const doctorHead = el("div", "settings-section-head")
  doctorHead.append(el("h3", "", "环境诊断（Doctor）"), el("p", "settings-note", "一键检查 Node/Git/写锁与 CLI 认证健康，输出严格脱敏（不含邮箱、用户名或令牌）。"))
  const doctorActions = el("div", "provider-actions")
  const runDoctorBtn = document.createElement("button")
  runDoctorBtn.type = "button"
  runDoctorBtn.className = "btn btn-small btn-primary"
  runDoctorBtn.dataset.doctorRun = ""
  runDoctorBtn.textContent = "运行环境诊断"
  const copyDoctorBtn = document.createElement("button")
  copyDoctorBtn.type = "button"
  copyDoctorBtn.className = "btn btn-small btn-quiet"
  copyDoctorBtn.dataset.doctorCopy = ""
  copyDoctorBtn.textContent = "复制脱敏摘要"
  copyDoctorBtn.hidden = true
  const doctorOut = el("pre", "doctor-output")
  doctorOut.dataset.doctorOutput = ""
  doctorOut.textContent = "点击“运行环境诊断”获取当前环境健康检查摘要。"
  let lastDoctorSummary = ""
  runDoctorBtn.addEventListener("click", () => {
    runDoctorBtn.disabled = true
    runDoctorBtn.textContent = "诊断中…"
    void (async () => {
      try {
        const res = await app.tool<unknown>("team_doctor", {}, "read")
        const rec = (res && typeof res === "object" ? res : {}) as Record<string, unknown>
        const sc = (rec.structuredContent && typeof rec.structuredContent === "object"
          ? rec.structuredContent
          : rec) as Record<string, unknown>
        lastDoctorSummary = typeof sc.sanitizedTextSummary === "string" ? sc.sanitizedTextSummary : JSON.stringify(sc, null, 2)
        doctorOut.textContent = lastDoctorSummary
        copyDoctorBtn.hidden = !lastDoctorSummary
      } catch (error) {
        doctorOut.textContent = `诊断失败：${error instanceof Error ? error.message : String(error)}`
      } finally {
        runDoctorBtn.disabled = false
        runDoctorBtn.textContent = "运行环境诊断"
      }
    })()
  })
  copyDoctorBtn.addEventListener("click", () => {
    if (lastDoctorSummary) void app.copyText(lastDoctorSummary, "脱敏诊断摘要")
  })
  doctorActions.append(runDoctorBtn, copyDoctorBtn)
  doctorSec.append(doctorHead, doctorActions, doctorOut)

  // 兼容旧定位：保留内部 section dataset 键。
  providers.dataset.settingsSection = "providers"
  customSec.dataset.settingsSection = "custom"
  appearanceSec.dataset.settingsSection = "appearance"
  concurrencySec.dataset.settingsSection = "concurrency"
  trustSec.dataset.settingsSection = "trust"
  membersSec.dataset.settingsSection = "members"
  watchdogSec.dataset.settingsSection = "watchdog"
  wslSec.dataset.settingsSection = "wsl"
  doctorSec.dataset.settingsSection = "doctor"

  // 分区级「已保存」微提示（复用全局自动保存状态）。
  const attachSectionPill = (section: HTMLElement): void => {
    const head = section.querySelector(".settings-section-head")
    if (head) head.appendChild(autosavePill(app, "global"))
  }
  for (const sec of [providers, appearanceSec, concurrencySec, approvalSec, watchdogSec, wslSec]) attachSectionPill(sec)

  // ── Master-Detail 骨架：左侧锚点导航 + 右侧单页分区 ─────────────
  const hub = el("div", "settings-hub")
  const nav = el("nav", "settings-hub-nav")
  nav.setAttribute("aria-label", "设置分区导航")
  const content = el("div", "settings-hub-content")
  const panels: Array<{ key: string; node: HTMLElement }> = []
  const panelByKey = new Map<string, HTMLElement>()
  const navByKey = new Map<string, HTMLButtonElement>()
  const navDotByKey = new Map<string, HTMLElement>()
  const setActiveNav = (key: string): void => {
    for (const [k, item] of navByKey) item.classList.toggle("is-active", k === key)
  }
  const addPanel = (key: string, sections: HTMLElement[]): void => {
    const panel = el("section", "settings-hub-panel")
    panel.dataset.settingsPanel = key
    panel.dataset.searchAlias = HUB_SEARCH_ALIAS[key] ?? key
    for (const sec of sections) panel.appendChild(sec)
    content.appendChild(panel)
    panelByKey.set(key, panel)
    panels.push({ key, node: panel })
  }
  for (const s of HUB_SECTIONS) {
    const item = document.createElement("button")
    item.type = "button"
    item.className = "settings-hub-nav-item"
    item.dataset.settingsNav = s.key
    const mark = el("span", "settings-hub-nav-icon")
    mark.appendChild(icon(s.icon, 14))
    const label = el("span", "settings-hub-nav-label", s.label)
    const dot = el("span", "settings-hub-dot")
    dot.hidden = !hubDirtySections.has(s.key)
    item.append(mark, label, dot)
    item.addEventListener("click", () => {
      setActiveNav(s.key)
      panelByKey.get(s.key)?.scrollIntoView({ block: "start", behavior: prefersReducedMotion() ? "auto" : "smooth" })
    })
    nav.appendChild(item)
    navByKey.set(s.key, item)
    navDotByKey.set(s.key, dot)
  }
  addPanel("providers", [providers, customSec])
  addPanel("appearance", [appearanceSec])
  addPanel("execution", [concurrencySec])
  addPanel("safety", [approvalSec, trustSec, membersSec])
  addPanel("runtime", [watchdogSec, expertSec])
  addPanel("environment", [wslSec, doctorSec])
  hub.append(nav, content)
  view.appendChild(hub)

  // ── 跨分区即时搜索：自动展开命中的折叠卡片并保存展开前快照 ──────
  let prevOpenDetails: Set<HTMLDetailsElement> | null = null
  let prevExpandedProviders: Set<string> | null = null
  const setNavDim = (key: string, dim: boolean): void => { navByKey.get(key)?.classList.toggle("is-filtered-out", dim) }
  const expandMatches = (panel: HTMLElement, q: string): void => {
    panel.querySelectorAll("details").forEach((d) => { const det = d as HTMLDetailsElement; if ((det.textContent ?? "").toLowerCase().includes(q)) det.open = true })
    panel.querySelectorAll<HTMLElement>(".provider-card[data-provider-id]").forEach((card) => {
      if (!(card.textContent ?? "").toLowerCase().includes(q)) return
      const body = card.querySelector(".provider-body") as HTMLElement | null
      if (body && body.hidden) { body.hidden = false; card.classList.add("is-expanded"); card.querySelector(".provider-head-toggle")?.setAttribute("aria-expanded", "true"); app.expandedProviders.add(card.dataset.providerId ?? "") }
    })
  }
  const restoreExpansion = (): void => {
    if (prevOpenDetails) view.querySelectorAll("details").forEach((d) => { (d as HTMLDetailsElement).open = prevOpenDetails!.has(d as HTMLDetailsElement) })
    if (prevExpandedProviders) {
      app.expandedProviders.clear(); for (const pid of prevExpandedProviders) app.expandedProviders.add(pid)
      view.querySelectorAll<HTMLElement>(".provider-card[data-provider-id]").forEach((card) => {
        const on = prevExpandedProviders!.has(card.dataset.providerId ?? "")
        card.classList.toggle("is-expanded", on)
        const body = card.querySelector(".provider-body") as HTMLElement | null
        if (body) body.hidden = !on
        card.querySelector(".provider-head-toggle")?.setAttribute("aria-expanded", String(on))
      })
    }
    prevOpenDetails = null; prevExpandedProviders = null
  }
  const applyFilter = (): void => {
    const q = searchInput.value.trim().toLowerCase()
    if (!q) {
      settingsEmpty.hidden = true
      for (const p of panels) p.node.hidden = false
      for (const s of HUB_SECTIONS) setNavDim(s.key, false)
      restoreExpansion()
      return
    }
    if (!prevOpenDetails) {
      prevOpenDetails = new Set<HTMLDetailsElement>()
      view.querySelectorAll("details").forEach((d) => { if ((d as HTMLDetailsElement).open) prevOpenDetails!.add(d as HTMLDetailsElement) })
      prevExpandedProviders = new Set(app.expandedProviders)
    }
    let shown = 0
    for (const p of panels) {
      const hit = `${p.node.textContent ?? ""} ${p.node.dataset.searchAlias ?? ""}`.toLowerCase().includes(q)
      p.node.hidden = !hit; setNavDim(p.key, !hit)
      if (hit) { shown += 1; expandMatches(p.node, q) }
    }
    settingsEmpty.hidden = shown > 0
  }
  searchInput.addEventListener("input", () => { app.settingsSearch = searchInput.value; applyFilter() })

  // ── 导航小红点：改动过该分区时点亮，全局保存后复位 ─────────────
  const markDirty = (target: EventTarget | null): void => {
    if (!(target instanceof Element)) return
    const panel = target.closest("[data-settings-panel]") as HTMLElement | null
    if (!panel) return
    const key = panel.dataset.settingsPanel ?? ""
    hubDirtySections.add(key)
    const dot = navDotByKey.get(key); if (dot) dot.hidden = false
  }
  content.addEventListener("input", (event) => markDirty(event.target))
  content.addEventListener("change", (event) => markDirty(event.target))
  // ── 滚动高亮（滚动容器是 mainEl）：先移除旧监听避免累积 ─────────
  const onScroll = (): void => {
    if (!nav.isConnected || searchInput.value.trim()) return
    const cTop = container.getBoundingClientRect().top + 10
    let bestKey = ""; let bestDist = Infinity
    for (const s of HUB_SECTIONS) {
      const node = panelByKey.get(s.key); if (!node) continue
      const rect = node.getBoundingClientRect()
      if (rect.bottom < cTop + 12) continue
      const dist = Math.abs(rect.top - cTop)
      if (dist < bestDist) { bestDist = dist; bestKey = s.key }
    }
    if (bestKey) setActiveNav(bestKey)
  }
  container.addEventListener("scroll", onScroll, { passive: true })
  cleanupSettingsScroll = () => container.removeEventListener("scroll", onScroll)

  if (app.settingsSearch.trim()) applyFilter()
  setActiveNav(HUB_SECTIONS[0].key)
  requestAnimationFrame(onScroll)

  const foot = el("p", "settings-footnote")
  foot.textContent =
    "控制台只通过同一 Server 的 tools/call 读取与修改团队状态。不会展示 API key、OAuth token 或缓存内容，不会自动重试写操作。"
  view.appendChild(foot)

  container.appendChild(view)

  const focusSwitch = app.settingsFocusFeatureSwitch
  if (focusSwitch) {
    app.settingsFocusFeatureSwitch = null
    requestAnimationFrame(() => {
      const target = view.querySelector<HTMLElement>(`[data-feature-switch="${CSS.escape(focusSwitch)}"]`)
      target?.closest("details")?.setAttribute("open", "")
      target?.scrollIntoView({ block: "center", behavior: prefersReducedMotion() ? "auto" : "smooth" })
      target?.focus({ preventScroll: true })
    })
  }
  const focusId = app.settingsFocusProviderId
  if (focusId) {
    app.settingsFocusProviderId = null
    requestAnimationFrame(() => {
      const target = view.querySelector<HTMLElement>(`.provider-card[data-provider-id="${CSS.escape(focusId)}"]`)
      target?.scrollIntoView({ block: "center", behavior: prefersReducedMotion() ? "auto" : "smooth" })
      target?.focus({ preventScroll: true })
    })
  }
  const focusSection = app.settingsFocusSection
  if (focusSection) {
    app.settingsFocusSection = null
    requestAnimationFrame(() => {
      navByKey.get(focusSection)?.click()
    })
  }
}
