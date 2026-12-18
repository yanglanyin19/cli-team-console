import type { CliInvocationError, ProviderConfig, TaskEvent, TeamTask } from "../../shared/types.js"
import { cliErrorHeadline } from "../../shared/cli-error.js"
import { tokenHudText } from "../../shared/usage-hud.js"
import type { App } from "../app.js"
import { icon, iconButton, skillLabel, fmtTime, type IconName } from "../dom.js"
import { avatarFallbackChain, providerColor } from "../assets.js"
import { PHASE_STEPS, STATUS_META, phaseIndex, progressTone } from "../status.js"

const STATUS_ICONS: Record<TeamTask["status"], IconName> = {
  queued: "clock",
  running: "terminal",
  waiting_approval: "coffee",
  succeeded: "check",
  failed: "alert",
  cancelled: "close",
  interrupted: "close",
  blocked_by_upstream: "alert",
}

export function statusPill(task: TeamTask): HTMLSpanElement {
  const meta = STATUS_META[task.status]
  const pill = document.createElement("span")
  pill.className = `status-pill tone-${meta.tone}`
  pill.style.animation = "none"
  const statusIcon = icon(STATUS_ICONS[task.status], 12)
  statusIcon.setAttribute("aria-hidden", "true")
  pill.appendChild(statusIcon)
  pill.appendChild(document.createTextNode(meta.label))
  return pill
}

/**
 * Unified avatar renderer used by every view.
 *
 * Fallback chain: validated custom avatar → this CLI's built-in animal →
 * team-wide default animal → generic animal → neutral text badge. Sources are
 * always rendered through `<img>`; SVG is never injected into the DOM.
 */
export function providerAvatar(app: App, provider: ProviderConfig | undefined, size = 28): HTMLSpanElement {
  const wrap = document.createElement("span")
  wrap.className = "provider-avatar"
  if (provider) wrap.style.setProperty("--provider-color", providerColor(provider.id, provider.color))
  wrap.style.width = `${size}px`
  wrap.style.height = `${size}px`
  const providerId = provider?.id ?? "custom"
  const chain = avatarFallbackChain(
    providerId,
    provider,
    app.snapshot?.config,
    app.snapshot,
    app.customAvatarSource(providerId),
  )
  const label = (provider?.name || providerId).trim()
  const img = document.createElement("img")
  img.alt = ""
  img.width = size
  img.height = size
  img.loading = "eager"
  img.decoding = "async"
  let index = 0
  img.addEventListener("error", () => {
    index += 1
    if (index < chain.length) {
      img.src = chain[index]
      return
    }
    // Nothing left to show: fall back to a neutral text badge.
    img.remove()
    const badge = document.createElement("span")
    badge.className = "provider-avatar-badge"
    badge.textContent = [...label][0]?.toUpperCase() ?? "?"
    wrap.appendChild(badge)
  })
  if (chain.length > 0) img.src = chain[0]
  wrap.appendChild(img)
  return wrap
}

export function skillChips(app: App, ids: string[], max = 4): HTMLSpanElement {
  const wrap = document.createElement("span")
  wrap.className = "skill-chips"
  const seen = new Set<string>()
  for (const id of ids) {
    if (!id || seen.has(id)) continue
    seen.add(id)
    if (seen.size > max) break
    const chip = document.createElement("span")
    chip.className = "skill-chip"
    chip.textContent = skillLabel(id, app.skillNames)
    chip.title = id
    wrap.appendChild(chip)
  }
  return wrap
}

export function modelLabel(task: TeamTask, provider: ProviderConfig | undefined): string {
  return task.model.trim() || provider?.model.trim() || "CLI 默认模型"
}

export function modeLabel(task: TeamTask): string {
  return task.mode === "edit" ? "可写" : "只读"
}

/** Compact token count for HUD text (never an estimate; purely formats reported values). */
function compactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0"
  if (value >= 1_000_000) {
    const n = value / 1_000_000
    return `${Number.isInteger(n) ? n : n.toFixed(1)}M`
  }
  if (value >= 1000) {
    const n = value / 1000
    return `${Number.isInteger(n) ? n : n.toFixed(1)}K`
  }
  return String(Math.round(value))
}

/**
 * Lightweight pure-text Token HUD (D1/D2).
 *
 * Three-state honesty contract:
 * - verified: terminal summary, normal display.
 * - partial: live/intermediate, explicitly labelled 实时/未终态.
 * - unreported (or legacy task with no `usage`): shows 未上报, never an estimate.
 */
export function buildTokenHud(task: TeamTask): HTMLElement {
  const hud = document.createElement("span")
  hud.className = "token-hud"
  hud.dataset.tokenHud = ""
  const usage = task.usage
  const status = !usage || usage.status === "unreported" ? "unreported" : usage.status
  hud.dataset.usageStatus = status
  if (status === "unreported") hud.classList.add("is-unreported")
  else if (status === "partial") hud.classList.add("is-partial")
  hud.textContent = tokenHudText(usage)
  hud.title =
    status === "partial"
      ? "实时中间累计，任务未终态。"
      : status === "verified"
        ? "终态汇总，已与流中累计核对。"
        : "该任务或该 CLI 未提供 token 用量；不显示估算值。"
  return hud
}

export function latestEvent(task: TeamTask): TaskEvent | undefined {
  return task.events.at(-1)
}

export function eventTypeLabel(type: TaskEvent["type"]): string {
  switch (type) {
    case "status":
      return "状态"
    case "message":
      return "消息"
    case "tool":
      return "工具"
    case "result":
      return "结果"
    case "error":
      return "错误"
    case "raw":
      return "原始"
  }
}

export function phaseRail(task: TeamTask): HTMLDivElement {
  const rail = document.createElement("div")
  rail.className = "phase-rail"
  rail.setAttribute("role", "list")
  const current = phaseIndex(task)
  const terminalStopped = task.status === "cancelled" || task.status === "interrupted" || task.status === "blocked_by_upstream"
  rail.setAttribute(
    "aria-label",
    `真实阶段：${PHASE_STEPS.map((step, index) => (index === current ? `${step.label}（当前）` : step.label)).join("、")}`,
  )
  PHASE_STEPS.forEach((step, index) => {
    const item = document.createElement("div")
    item.className = "phase-step"
    item.setAttribute("role", "listitem")
    if (index < current) item.classList.add("is-done")
    if (index === current) {
      item.classList.add("is-current")
      item.setAttribute("aria-current", "step")
      if (terminalStopped) item.classList.add("is-stopped")
      else item.classList.add(`is-${progressTone(task)}`)
    }
    const dot = document.createElement("span")
    dot.className = "phase-dot"
    if (index < current) dot.appendChild(icon("check", 8))
    const label = document.createElement("span")
    label.className = "phase-label"
    label.textContent = step.label
    item.append(dot, label)
    rail.appendChild(item)
  })
  return rail
}

export function stationLabel(app: App, provider: ProviderConfig, task: TeamTask | undefined): string {
  if (task) {
    const meta = STATUS_META[task.status]
    return `${provider.name}：${meta.catLabel}。任务「${task.title}」，状态${meta.label}。按回车查看详情。`
  }
  if (!provider.enabled) return `${provider.name}：已停用。按回车查看设置。`
  return `${provider.name}：待命，暂无任务。按回车打开设置。`
}

export function emptyState(options: {
  icon: IconName
  title: string
  body: string
  actions?: Array<{ label: string; kind?: "primary" | "quiet"; onClick: () => void }>
}): HTMLElement {
  const panel = document.createElement("div")
  panel.className = "empty-state"
  const art = document.createElement("div")
  art.className = "empty-art"
  art.appendChild(icon(options.icon, 22))
  const title = document.createElement("h2")
  title.textContent = options.title
  const body = document.createElement("p")
  body.textContent = options.body
  panel.append(art, title, body)
  if (options.actions?.length) {
    const actions = document.createElement("div")
    actions.className = "empty-actions"
    for (const action of options.actions) {
      const btn = document.createElement("button")
      btn.type = "button"
      btn.className = action.kind === "primary" ? "btn btn-primary" : "btn btn-quiet"
      btn.textContent = action.label
      btn.addEventListener("click", action.onClick)
      actions.appendChild(btn)
    }
    panel.appendChild(actions)
  }
  return panel
}

export function copyButton(label: string, text: string, app: App, className = "icon-btn"): HTMLButtonElement {
  const btn = iconButton(label, "copy", className)
  btn.addEventListener("click", () => {
    void app.copyText(text, label)
  })
  return btn
}

export function sectionHeading(title: string, hint?: string): HTMLDivElement {
  const head = document.createElement("div")
  head.className = "section-heading"
  const h = document.createElement("h2")
  h.textContent = title
  head.appendChild(h)
  if (hint) {
    const p = document.createElement("p")
    p.textContent = hint
    head.appendChild(p)
  }
  return head
}

export function eventSummary(event: TaskEvent | undefined): string {
  if (!event) return ""
  const text = event.text.replace(/\s+/g, " ").trim()
  return text || `${eventTypeLabel(event.type)}事件`
}

export function relativeEventTime(at: string): string {
  return fmtTime(at)
}

/** Latest structured CLI failure recorded on a task (newest first). */
export function latestCliError(task: TeamTask): CliInvocationError | undefined {
  for (let index = task.events.length - 1; index >= 0; index -= 1) {
    const error = task.events[index].cliError
    if (error) return error
  }
  return undefined
}

/**
 * Readable reason for a structured CLI failure: HTTP status, category and the
 * converted cooldown. Falls back to nothing for legacy plain-text errors.
 */
export function cliErrorNote(error: CliInvocationError | undefined, className: string): HTMLParagraphElement | null {
  if (!error) return null
  const note = document.createElement("p")
  note.className = className
  note.setAttribute("role", "alert")
  note.textContent = cliErrorHeadline(error)
  note.title = error.rawSummary ?? error.message
  return note
}
