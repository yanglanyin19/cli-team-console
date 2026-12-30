import type { ProviderConfig, TaskEvent, TeamTask } from "../../shared/types.js"
import type { App } from "../app.js"
import { confirmAction } from "./confirm.js"
import { contextStats } from "../context.js"
import { asString, el, fmtTime, icon, isRecord, mkDiv, onEvt, type IconName } from "../dom.js"
import { errorText } from "../bridge.js"
import { STATUS_META } from "../status.js"
import { computeDeliveryVerdict } from "../../shared/receipt-copy.js"
import {
  buildHostIsolationBanner,
  buildReceiptBar,
  buildTokenHud,
  cliErrorNote,
  eventTypeLabel,
  isHostOwnedInStandalone,
  isRateLimitTask,
  providerAvatar,
} from "./shared.js"

export type EventFilter = "all" | "content" | "tool" | "approval" | "error" | "system"

export const EVENT_FILTERS: ReadonlyArray<{ value: EventFilter; label: string }> = [
  { value: "all", label: "全部" },
  { value: "content", label: "正文" },
  { value: "tool", label: "工具" },
  { value: "approval", label: "审批" },
  { value: "error", label: "错误" },
  { value: "system", label: "系统" },
]

const APPROVAL_EVENT_KINDS: ReadonlySet<string> = new Set([
  "acp_permission", "permission_denied", "acp_broad_deny", "acp_rule_denied", "approval", "approval_requested", "approval_resolved",
])

const QUIET = "btn btn-quiet btn-small", PRIMARY = "btn btn-primary btn-small", DANGER = "btn btn-danger-quiet btn-small", INOTE = "inline-approval-note"
const optStr = (v: unknown): string | undefined => asString(v) || undefined
const btn = (cls: string, label: string, onClick: () => void, ic?: IconName): HTMLButtonElement => {
  const b = el("button", cls)
  b.type = "button"
  if (ic) b.append(icon(ic, 11))
  b.append(label)
  return onEvt(b, "click", onClick)
}
const timeSpan = (at?: string): HTMLSpanElement => el("span", "is-tabular", fmtTime(at))

export function classifyEventFilter(event: TaskEvent): Exclude<EventFilter, "all"> {
  const data = event.data
  if (event.type === "error" || event.cliError) return "error"
  if (data && (asString(data.approvalDecision) || APPROVAL_EVENT_KINDS.has(String(data.kind)))) return "approval"
  if (event.type === "tool") return "tool"
  return event.type === "message" || event.type === "result" ? "content" : "system"
}

export function matchesEventFilter(event: TaskEvent, filter: EventFilter): boolean {
  return filter === "all" || classifyEventFilter(event) === filter
}

const ROLES: Record<string, string> = { assistant: "CLI", user: "用户", tool: "工具" }

function eventText(event: TaskEvent): string {
  const text = event.text.replace(/\s+/g, " ").trim()
  return text.length > 1600 ? text.slice(0, 1600) + "…" : text || "（空事件）"
}

function approvalDecisionLabel(value: string): string {
  if (/^(allow|allowed|approved)$/i.test(value)) return "已允许"
  if (/^(host_deny|host_reject|host_denied|host_blocked)$/i.test(value)) return "宿主驳回"
  if (/^(high_risk|blocked|blocked_high_risk)$/i.test(value)) return "高危阻断"
  if (/^(deny|denied|rejected|reject)$/i.test(value)) return "已拒绝"
  return value
}

function eventFlags(event: TaskEvent): HTMLElement | null {
  const data = event.data
  if (!data) return null
  const chips: HTMLElement[] = [], deg = isRecord(data.degraded) ? data.degraded : undefined
  const flagChip = (text: string, tone: string, title?: string): void => {
    const chip = el("span", `session-event-flag is-${tone}`, text)
    if (title) chip.title = title
    chips.push(chip)
  }
  if (data.degraded) {
    const from = asString(deg ? deg.from : data.from), to = asString(deg ? deg.to : data.to), field = deg ? asString(deg.field) : "", reason = asString(deg ? deg.reason : data.degradeReason)
    flagChip(`${field ? `参数降级（${field}）` : "参数降级"}：${from || to ? `${from || "默认"} → ${to || "省略"}` : "已降级"}`, "warn", reason ? `原因：${reason}` : undefined)
  }
  const decisionRaw = asString(data.approvalDecision)
  if (decisionRaw) {
    const label = approvalDecisionLabel(decisionRaw)
    flagChip(`审批：${label}`, /宿主驳回|高危阻断|拒绝/.test(label) ? "danger" : "ok", optStr(data.approvalId))
  }
  if (!chips.length) return null
  const box = mkDiv("session-event-flags", ...chips)
  box.dataset.eventFlags = ""
  return box
}

function approvalSlots(task: TeamTask): Array<Record<string, unknown>> {
  if (task.status !== "waiting_approval") return []
  const queue: unknown[] = Array.isArray(task.pendingApprovals) ? task.pendingApprovals : task.approval ? [task.approval] : []
  return queue.filter((a): a is Record<string, unknown> => isRecord(a) && a.status === "pending")
}

export function approvalRiskBadge(riskLevel?: string): HTMLElement {
  const low = riskLevel?.toLowerCase() === "low_risk"
  const badge = el("span", `approval-risk-badge ${low ? "is-low" : "is-high"}`, low ? "低危" : "高危")
  badge.setAttribute("role", "status")
  badge.title = low ? "宿主研判为低风险操作" : "宿主研判为高风险或尚未定级，请逐条确认"
  return badge
}

export function renderTaskApproval(app: App, task: TeamTask): HTMLElement | null {
  const slots = approvalSlots(task), first = slots[0]
  if (!first) return null
  const command = optStr(first.command), requestedAt = optStr(first.requestedAt), hostAssessment = optStr(first.hostAssessment), approvalId = asString(first.id) || "slot-1"
  const panel = el("section", "inline-approval"), head = mkDiv("inline-approval-head")
  head.append(icon("shield", 14), el("strong", "", "CLI 请求授权"), approvalRiskBadge(optStr(first.riskLevel)))
  if (requestedAt) head.append(timeSpan(requestedAt))
  panel.append(head, el("p", "inline-approval-question", asString(first.question) || "CLI 请求授权"))
  if (hostAssessment) {
    const assessment = el("p", "inline-approval-assessment", `宿主研判：${hostAssessment}`)
    assessment.dataset.hostAssessment = ""
    panel.append(assessment)
  }
  if (slots.length > 1) {
    const queueNote = el("p", "inline-approval-queue is-tabular", `还有 ${slots.length - 1} 项待批请求`)
    queueNote.dataset.approvalQueue = String(slots.length)
    panel.append(queueNote)
  }
  let suggestedAllowRule: string | undefined
  for (let i = task.events.length - 1; i >= 0; i -= 1) {
    const d = task.events[i].data
    if (d?.kind === "acp_permission" && typeof d.suggestedAllowRule === "string") { suggestedAllowRule = d.suggestedAllowRule; break }
  }
  if (suggestedAllowRule) {
    const hint = el("p", INOTE, `可在全局 allow 中加入 ${suggestedAllowRule} 以减少弹窗（需手动粘贴到全局 settings.json）`)
    hint.dataset.acpSuggestedAllow = ""
    panel.append(hint)
  }
  let commandInput: HTMLTextAreaElement | undefined
  if (command) {
    commandInput = el("textarea", "input textarea inline-approval-command")
    commandInput.rows = 2
    commandInput.value = command
    commandInput.spellcheck = false
    const label = el("label", "field-label", "命令（可修改后批准；仅支持命令输入的 CLI 生效）")
    label.append(commandInput)
    panel.append(label)
  } else panel.append(el("p", INOTE, "该提示未包含可编辑命令，批准会向 CLI 发送确认输入。"))
  const hostOwned = isHostOwnedInStandalone(app, task), readOnly = app.snapshot?.scheduler.readOnlyMode === true || hostOwned
  if (readOnly) {
    const roNote = el("p", INOTE, hostOwned ? "此任务归原宿主管理，请回原窗口操作。" : "只读模式：审批已禁用，请由终端恢复可写后重试。")
    roNote.dataset.readonlyApproval = ""
    panel.append(roNote)
  }
  const respond = (decision: "allow" | "deny"): void => {
    if (!readOnly) void app.respondApproval(task, decision, decision === "allow" ? allow : deny, commandInput?.value, approvalId)
  }
  const allow = btn(PRIMARY, "批准", () => respond("allow"), "check")
  const deny = btn(DANGER, "拒绝", () => respond("deny"), "close")
  allow.disabled = readOnly
  deny.disabled = readOnly
  panel.append(mkDiv("inline-approval-actions", allow, deny))
  return panel
}

export function buildWatchdogPromptBar(
  host: { decideWatchdog?(taskId: string, action: "continue" | "extend" | "terminate", extendMs?: number): Promise<boolean> },
  task: TeamTask,
): HTMLElement | null {
  const prompt = task.watchdogPrompt
  if (!prompt) return null
  const bar = mkDiv("chat-recovery-bar watchdog-prompt"), text = el("span", "watchdog-prompt-text", `看门狗：CLI 已 ${Math.round(prompt.idleMs / 1000)} 秒无输出（进程仍存活，未自动终止${prompt.snapshot?.signals?.shadowActive ? " · 多信号影子判活=活跃" : ""}）。请选择：`)
  bar.dataset.watchdogPrompt = task.id
  bar.dataset.watchdogPromptId = prompt.id
  text.title = `最后输出 ${prompt.snapshot?.lastOutputAt ?? ""} · PID ${prompt.snapshot?.childPid ?? "-"} · CPU ${prompt.snapshot?.cpuMs ?? 0}ms`
  const watchReadOnly =
    (host as unknown as { snapshot?: { scheduler?: { readOnlyMode?: boolean } } }).snapshot?.scheduler?.readOnlyMode === true ||
    isHostOwnedInStandalone(host as { isStandalone?: boolean; bridge?: { isStandalone?: boolean } }, task)
  const decideBtn = (label: string, cls: string, action: "continue" | "extend" | "terminate", ic: IconName): HTMLButtonElement => {
    const run = (): void => {
      b.disabled = true
      void host.decideWatchdog?.(task.id, action, action === "extend" ? 300_000 : undefined).finally(() => { if (b.isConnected) b.disabled = false })
    }
    const b = btn(cls, label, () => {
      if (action !== "terminate") { run(); return }
      void confirmAction({
        title: "终止静默任务？",
        message: "将终止该任务的整个进程组，并保留完整日志与现场。插件不承诺断点续跑：仅当 CLI 原生支持续接时可接着跑，否则请换 CLI 或重开。",
        confirmLabel: "终止进程",
        danger: true,
      }).then((ok) => { if (ok) run() })
    }, ic)
    b.dataset.watchdogAction = action
    b.disabled = watchReadOnly
    return b
  }
  bar.append(text, decideBtn("继续等待", QUIET, "continue", "clock"), decideBtn("延长 5 分钟", QUIET, "extend", "plus"), decideBtn("终止", DANGER, "terminate", "stop"))
  return bar
}

export { computeDeliveryVerdict }

export function buildDeliveryVerdictBadge(task: TeamTask): HTMLElement | null {
  const v = computeDeliveryVerdict(task)
  if (!v) return null
  const tone = v.verdict === "DONE" ? "done" : v.verdict === "FAIL" ? "failed" : "warn"
  const badge = el("span", `delivery-verdict-badge tone-${tone}`, `交付裁决 ${v.label}`)
  badge.dataset.deliveryVerdict = v.verdict
  badge.setAttribute("role", "status")
  badge.title = v.reason
  return badge
}

export function hasCrashRecoveryEvent(task: TeamTask): boolean {
  return task.events.some((e) => e.data?.recoveredOnStartup === true)
}

export interface TakeoverPreviewData {
  text: string
  contextDigest: string
  includedTaskIds?: string[]
  redactionCount?: number
  truncated?: boolean
  charCount?: number
  canTakeover?: boolean
  reason?: string
}

export interface RecoveryHost {
  providers: ProviderConfig[]
  isStandalone?: boolean
  bridge?: { isStandalone?: boolean }
  snapshot?: { scheduler?: { readOnlyMode?: boolean }; standaloneMode?: boolean } | null
  retryTask?(task: TeamTask, opener?: HTMLButtonElement): Promise<boolean>
  takeoverTask?(task: TeamTask, providerId: string, opener?: HTMLButtonElement, contextDigest?: string): Promise<boolean>
  previewTakeover?(taskId: string, providerId: string): Promise<TakeoverPreviewData>
}

export function buildTaskRecoveryBar(host: RecoveryHost, task: TeamTask): HTMLElement {
  const bar = mkDiv("chat-recovery-bar")
  bar.dataset.taskRecovery = ""
  const readOnly = host.snapshot?.scheduler?.readOnlyMode === true, hostOwned = isHostOwnedInStandalone(host, task)
  const blocked = readOnly || hostOwned, cancelled = task.status === "cancelled", crashed = hasCrashRecoveryEvent(task)
  if (crashed) {
    const receipt = el("p", "crash-recovery-note", "崩溃恢复回执：宿主重启后已找回事件记录，不承诺断点续跑；「重新运行」将从头执行，或预览脱敏接力后换 CLI 接盘。")
    receipt.dataset.crashRecovery = task.id
    receipt.setAttribute("role", "status")
    bar.append(receipt)
  }
  const retry = btn(QUIET, "重新运行", () => void host.retryTask?.(task, retry), "refresh")
  retry.dataset.taskRetry = task.id
  retry.disabled = blocked
  bar.append(retry)

  const others = host.providers.filter((p) => p.enabled && p.id !== task.providerId)
  if (others.length) {
    const select = el("select", "input input-compact")
    select.setAttribute("aria-label", "选择接盘 CLI")
    for (const p of others) select.append(new Option(p.name || p.id, p.id))
    const previewArea = mkDiv("takeover-preview-slot")
    previewArea.hidden = true
    const takeover = btn(QUIET, cancelled ? "换个 CLI" : "换人接盘", () => {
      const targetId = select.value
      if (!targetId) return
      if (!host.previewTakeover) {
        if (!blocked) void host.takeoverTask?.(task, targetId, takeover)
        return
      }
      previewArea.hidden = false
      previewArea.replaceChildren(el("p", "muted-note", "正在生成脱敏接力预览…"))
      void host.previewTakeover(task.id, targetId).then((preview) => {
        const box = mkDiv("takeover-preview"), metaText = el("span", "mono", `摘要 ${preview.contextDigest.slice(0, 10)} · 脱敏 ${preview.redactionCount ?? 0} 处 · ${preview.truncated ? "已截断" : "未截断"} · 关联 ${preview.includedTaskIds?.length ?? 1} 条任务`)
        box.dataset.takeoverPreview = task.id
        metaText.title = `contextDigest: ${preview.contextDigest}`
        const targetBlocked = preview.canTakeover === false
        const confirmBtn = btn(PRIMARY, "确认换个 CLI 接盘", () => {
          void host.takeoverTask?.(task, targetId, confirmBtn, preview.contextDigest).then((ok) => { if (ok) previewArea.hidden = true })
        })
        confirmBtn.dataset.takeoverConfirm = task.id
        confirmBtn.disabled = blocked || targetBlocked
        const cancelBtn = btn(QUIET, "收起", () => { previewArea.hidden = true }), acts = mkDiv("diff-actions", confirmBtn, cancelBtn)
        if (blocked || targetBlocked) acts.append(el("span", "muted-note", hostOwned ? "此任务归原宿主管理，仅可预览。" : targetBlocked ? (preview.reason || "目标 CLI 不可接管") : "只读模式：仅可预览，已禁用确认接盘。"))
        box.append(mkDiv("takeover-preview-meta", metaText), el("pre", "takeover-preview-text", preview.text), acts)
        previewArea.replaceChildren(box)
      }, (error) => { previewArea.replaceChildren(el("p", "settings-status tone-error", `预览失败：${errorText(error)}`)) })
    }, "users")
    takeover.dataset.taskTakeover = task.id
    if (blocked && !host.previewTakeover) takeover.disabled = true
    bar.append(select, takeover, previewArea)
  }
  bar.append(el("span", "chat-recovery-note", crashed ? "事件已恢复但无法确认续跑；请重新运行或换 CLI 接盘。" : cancelled ? "任务已取消，现场已保留；可重新运行或换个 CLI 继续。" : "已保留完整日志与现场；不承诺断点续跑（仅 CLI 原生续接，否则换人接盘或重开）。"))
  return bar
}

export function renderTaskSession(app: App, task: TeamTask, provider: ProviderConfig | undefined): HTMLElement {
  const stats = contextStats(task, provider), findEvent = (kind: string): TaskEvent | undefined => task.events.find((e) => e.data?.kind === kind)
  const sessionInit = task.events.find((e) => e.data?.kind === "session_init" && typeof e.data?.permissionMode === "string"), downgrade = findEvent("mode_downgraded")
  const section = el("section", "task-session"), head = mkDiv("task-session-head"), left = mkDiv("task-session-title")
  section.dataset.sessionTask = task.id
  section.setAttribute("aria-label", `CLI 会话流：${task.title}`)
  left.append(providerAvatar(app, provider, 24), el("strong", "", "会话流"))
  const state = el("span", `task-session-state tone-${STATUS_META[task.status].tone}`, STATUS_META[task.status].label), live = el("i", `session-live${task.status === "running" ? " is-live" : ""}`)
  state.style.cssText = live.style.cssText = "animation:none"
  live.setAttribute("aria-hidden", "true")
  left.append(state, live)
  const verdict = buildDeliveryVerdictBadge(task)
  if (verdict) left.append(verdict)
  if (app.snapshot?.health?.[task.providerId]?.retestPending) {
    const retest = el("span", "retest-pending-pill", "待复测")
    retest.dataset.retestPending = task.providerId
    retest.title = "该 CLI 健康信息待复测，仍可正常选择使用"
    left.append(retest)
  }
  if (findEvent("unrestricted_enabled")) {
    const badge = el("span", "", "高权限免审")
    badge.dataset.unrestrictedBadge = ""
    badge.style.cssText = "color:#e5484d;font-weight:600"
    left.append(badge)
  }
  head.append(left, buildTokenHud(task))
  if (sessionInit) head.append(el("span", "task-session-permission", `权限模式：${String(sessionInit.data?.permissionMode)}`))
  head.append(el("span", "task-session-meta is-tabular", `${task.events.length} 事件 · ${stats.rounds} 轮 · 自动刷新`))
  section.append(head)

  const hostOwned = isHostOwnedInStandalone(app, task)
  if (hostOwned) section.append(buildHostIsolationBanner())
  section.append(buildReceiptBar(task, provider, app.snapshot?.health?.[task.providerId], { hostOwnedInStandalone: hostOwned }))
  const recovery = hasCrashRecoveryEvent(task) || task.status === "cancelled" || ((task.status === "failed" || task.status === "interrupted") && app.features.taskWatchdog)
  if (recovery || isRateLimitTask(task)) {
    section.append(buildTaskRecoveryBar(app, task))
    if (recovery) {
      const wdPrompt = buildWatchdogPromptBar(app, task)
      if (wdPrompt) section.append(wdPrompt)
    }
  }

  const PAD = "padding:6px 10px;border-radius:6px;margin:8px 0"
  const markBar = (tag: "p" | "div", cls: string, text: string, dataKey: string, cssText: string, role = "status"): HTMLElement => {
    const bar = el(tag, cls, text)
    bar.dataset[dataKey] = ""
    if (role) bar.setAttribute("role", role)
    bar.style.cssText = cssText
    section.append(bar)
    return bar
  }
  if (downgrade) {
    const from = asString(downgrade.data?.requested) || asString(downgrade.data?.from) || "auto", to = asString(downgrade.data?.effective) || asString(downgrade.data?.to) || "default"
    markBar("p", "session-downgrade", `请求 ${from} 但本机无沙箱，已降级为 ${to}`, "modeDowngraded", `background:#3a3a3a;color:#d0d0d0;${PAD}`).title = `原因：${asString(downgrade.data?.reason) || "sandbox_unavailable"}`
  }

  const denials = task.permissionDenials?.length ? task.permissionDenials : task.events.filter((e) => e.data?.kind === "permission_denied").map((e) => ({
    action: asString(e.data?.action) || "unknown", displayName: optStr(e.data?.displayName), suggestedRule: optStr(e.data?.suggestedRule),
  }))
  if (denials.length) {
    const box = markBar("div", "session-permission-denials", "", "permissionDenials", "background:rgba(191,135,0,0.12);border-radius:6px;padding:4px 10px;margin:8px 0", "")
    const details = el("details"), list = el("ul")
    details.append(el("summary", "is-tabular", `本次执行有 ${denials.length} 项工具操作因权限限制被跳过（查看详情/建议规则）`))
    list.append(...denials.map((d) => el("li", "", `${[d.action, d.displayName].filter(Boolean).join(" · ") || "未知操作"} — ${d.suggestedRule ? "建议规则：" + d.suggestedRule : "无建议规则"}`)))
    details.append(list)
    box.append(details)
  }
  if (findEvent("acp_broad_deny")) markBar("p", "session-acp-broad-deny", "全局 deny 过于宽泛，ACP 审批不会触发", "acpBroadDeny", `background:rgba(217,119,6,0.14);color:#f59e0b;${PAD}`)
  if (findEvent("acp_rule_denied")) {
    const bar = markBar("div", "session-acp-rule-denied", "", "acpRuleDenied", `background:rgba(234,88,12,0.15);border-left:3px solid #ea580c;color:#fdba74;${PAD}display:flex;align-items:center;justify-content:space-between;gap:8px`)
    const jump = btn("btn btn-small", "复制规则片段", () => app.openAntigravityAcpSnippet())
    jump.dataset.acpCopyRulesJump = ""
    bar.append(el("span", "", "命令被全局权限规则直接拒绝，未弹出审批，请检查全局 deny 或复制规则片段"), jump)
  }
  const approval = renderTaskApproval(app, task)
  if (approval) section.append(approval)

  const scroller = el("div", "session-scroll"), filterBar = mkDiv("event-filter-bar")
  scroller.tabIndex = 0
  scroller.setAttribute("role", "log")
  scroller.setAttribute("aria-live", "polite")
  scroller.setAttribute("aria-label", `会话内容，共 ${task.events.length + 1} 条`)
  filterBar.dataset.eventFilterBar = ""
  filterBar.setAttribute("role", "toolbar")
  filterBar.setAttribute("aria-label", "会话事件分类过滤")
  const filterEmpty = el("p", "session-filter-empty", "当前分类下没有事件。"), filterButtons: HTMLButtonElement[] = []
  filterEmpty.hidden = true
  const applyFilter = (next: EventFilter): void => {
    let visible = 0
    for (const b of filterButtons) {
      const on = b.dataset.eventFilter === next
      b.classList.toggle("is-active", on)
      b.setAttribute("aria-pressed", String(on))
    }
    for (const row of Array.from(scroller.children) as HTMLElement[]) {
      const kind = row.dataset.eventFilter
      if (!kind) continue
      const show = next === "all" || kind === next
      row.hidden = !show
      if (show) visible += 1
    }
    filterEmpty.hidden = !(visible === 0 && task.events.length > 0)
  }
  for (const spec of EVENT_FILTERS) {
    const b = btn("event-filter-btn", spec.label, () => applyFilter(spec.value))
    b.dataset.eventFilter = spec.value
    filterButtons.push(b)
  }
  filterBar.append(...filterButtons)
  applyFilter("all")

  const promptRow = el("article", "session-row session-row-user"), promptHead = mkDiv("session-row-head")
  promptRow.dataset.eventFilter = "content"
  promptHead.append(el("span", "session-row-role", "用户"), timeSpan(task.createdAt))
  promptRow.append(promptHead, el("p", "session-row-text", task.prompt))
  scroller.append(promptRow)

  for (const event of task.events) {
    const noise = event.data?.internalNoise === true, tone = event.type === "error" || event.type === "result" || event.type === "tool" ? event.type : event.role === "user" ? "user" : "normal"
    const row = el("article", noise ? "session-row session-row-raw session-row-noise" : `session-row session-row-${tone}`), rowHead = mkDiv("session-row-head")
    row.dataset.eventFilter = noise ? "system" : classifyEventFilter(event)
    if (noise) row.dataset.internalNoise = String(event.data?.noiseGroup ?? "internal")
    else if (event.data?.kind === "unrestricted_enabled") {
      row.dataset.unrestricted = "true"
      row.style.cssText = "border-left:3px solid #e5484d;background:rgba(229,72,77,0.08)"
    }
    rowHead.append(el("span", "session-row-type", noise ? "内部状态" : eventTypeLabel(event.type)))
    if (!noise) rowHead.append(el("span", "session-row-role", ROLES[event.role ?? ""] ?? "系统"))
    rowHead.append(timeSpan(event.at))
    const text = el("p", "session-row-text", eventText(event))
    text.title = event.text
    row.append(rowHead, text)
    if (!noise) {
      const flags = eventFlags(event), reason = cliErrorNote(event.cliError, "session-row-reason")
      if (flags) row.append(flags)
      if (reason) row.append(reason)
    }
    scroller.append(row)
  }
  if (!task.events.length) scroller.append(el("p", "session-empty", "CLI 还没有输出，等待第一条事件。"))
  section.append(filterBar, scroller, filterEmpty)

  const scrollState = app.getSessionScroll(task.id)
  requestAnimationFrame(() => { scroller.scrollTop = !scrollState || scrollState.atBottom ? scroller.scrollHeight : scrollState.top })
  onEvt(scroller, "scroll", () => {
    app.setSessionScroll(task.id, { top: scroller.scrollTop, atBottom: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 28 })
  })
  return section
}
