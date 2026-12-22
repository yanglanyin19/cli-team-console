import type { ProviderConfig, TaskEvent, TeamTask } from "../../shared/types.js"
import type { App } from "../app.js"
import { confirmAction } from "./confirm.js"
import { contextStats } from "../context.js"
import { el, fmtTime, icon } from "../dom.js"
import { STATUS_META } from "../status.js"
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

/** 会话事件分类过滤（借鉴 Zed / GitHub PR 结构化事件过滤器）。 */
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
  "acp_permission",
  "permission_denied",
  "acp_broad_deny",
  "acp_rule_denied",
  "approval",
  "approval_requested",
  "approval_resolved",
])

function isApprovalEvent(event: TaskEvent): boolean {
  const data = event.data
  if (!data) return false
  if (typeof data.approvalDecision === "string" && data.approvalDecision) return true
  return typeof data.kind === "string" && APPROVAL_EVENT_KINDS.has(data.kind)
}

/**
 * 将单条事件归类到唯一的展示过滤类别，保证「正文/工具/审批/错误/系统」互斥、不重叠。
 * 优先级：错误 > 审批 > 工具 > 正文 > 系统。
 */
export function classifyEventFilter(event: TaskEvent): Exclude<EventFilter, "all"> {
  if (event.type === "error" || event.cliError) return "error"
  if (isApprovalEvent(event)) return "approval"
  if (event.type === "tool") return "tool"
  if (event.type === "message" || event.type === "result") return "content"
  return "system"
}

/** 纯辅助：事件是否命中指定分类过滤（供过滤栏即时切换与纯 Node 单测）。 */
export function matchesEventFilter(event: TaskEvent, filter: EventFilter): boolean {
  if (filter === "all") return true
  return classifyEventFilter(event) === filter
}

function roleLabel(role: TaskEvent["role"]): string {
  if (role === "assistant") return "CLI"
  if (role === "user") return "用户"
  if (role === "tool") return "工具"
  return "系统"
}

function eventClass(event: TaskEvent): string {
  const tone = event.type === "error" ? "error" : event.type === "result" ? "result" : event.type === "tool" ? "tool" : event.role === "user" ? "user" : "normal"
  return `session-row session-row-${tone}`
}

function eventText(event: TaskEvent): string {
  const text = event.text.replace(/\s+/g, " ").trim()
  if (text.length > 1600) return `${text.slice(0, 1600)}…`
  return text || "（空事件）"
}

function readString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key]
  return typeof value === "string" && value ? value : undefined
}

function approvalDecisionLabel(value: string): string {
  if (/^(allow|allowed|approved)$/i.test(value)) return "已允许"
  if (/^(host_deny|host_reject|host_denied|host_blocked)$/i.test(value)) return "宿主驳回"
  if (/^(high_risk|blocked|blocked_high_risk)$/i.test(value)) return "高危阻断"
  if (/^(deny|denied|rejected|reject)$/i.test(value)) return "已拒绝"
  return value
}

/**
 * 把结构化事件里的「参数降级」与「审批结果」渲染成可读标签：
 * 降级展示 字段 A → B，审批展示 已允许 / 宿主驳回 / 高危阻断。
 */
function eventFlags(event: TaskEvent): HTMLElement | null {
  const data = event.data
  if (!data) return null
  const chips: HTMLElement[] = []

  const degradedRaw = data.degraded
  const degradedObject =
    degradedRaw && typeof degradedRaw === "object" ? (degradedRaw as Record<string, unknown>) : undefined
  const degradedFrom = degradedObject ? readString(degradedObject, "from") : readString(data, "from")
  const degradedTo = degradedObject ? readString(degradedObject, "to") : readString(data, "to")
  const degradedField = degradedObject ? readString(degradedObject, "field") : undefined
  const degradedReason = degradedObject
    ? readString(degradedObject, "reason")
    : readString(data, "degradeReason")
  if (degradedRaw || degradedObject) {
    const pair = degradedFrom || degradedTo ? `${degradedFrom ?? "默认"} → ${degradedTo ?? "省略"}` : "已降级"
    const label = [degradedField ? `参数降级（${degradedField}）` : "参数降级", pair]
    chips.push(flagChip(label.join("："), "warn", degradedReason ? `原因：${degradedReason}` : undefined))
  }

  const decisionRaw = readString(data, "approvalDecision")
  if (decisionRaw) {
    const label = approvalDecisionLabel(decisionRaw)
    const tone = /宿主驳回|高危阻断|拒绝/.test(label) ? "danger" : "ok"
    chips.push(flagChip(`审批：${label}`, tone, readString(data, "approvalId")))
  }

  if (chips.length === 0) return null
  const box = el("div", "session-event-flags")
  box.dataset.eventFlags = ""
  box.append(...chips)
  return box
}

function flagChip(text: string, tone: "warn" | "danger" | "ok", title?: string): HTMLElement {
  const chip = document.createElement("span")
  chip.className = `session-event-flag is-${tone}`
  chip.textContent = text
  if (title) chip.title = title
  return chip
}

/** 单条待审请求的最小视图：兼容 0.14 新增的多槽队列与风险研判字段。 */
interface ApprovalSlot {
  id: string
  question: string
  command?: string
  requestedAt?: string
  riskLevel?: string
  hostAssessment?: string
}

/**
 * 读取任务面板要展示的待审请求：优先用 `pendingApprovals` 多槽队列，
 * 老任务缺失该字段时回退到单槽 `approval`。
 */
function approvalSlots(task: TeamTask): ApprovalSlot[] {
  if (task.status !== "waiting_approval") return []
  const rawQueue = (task as { pendingApprovals?: unknown }).pendingApprovals
  const queue: unknown[] = Array.isArray(rawQueue) ? rawQueue : task.approval ? [task.approval] : []
  const slots: ApprovalSlot[] = []
  for (const entry of queue) {
    if (!entry || typeof entry !== "object") continue
    const approval = entry as Record<string, unknown>
    if (approval.status !== "pending") continue
    slots.push({
      id: typeof approval.id === "string" && approval.id ? approval.id : `slot-${slots.length + 1}`,
      question: typeof approval.question === "string" ? approval.question : "CLI 请求授权",
      command: typeof approval.command === "string" && approval.command ? approval.command : undefined,
      requestedAt: typeof approval.requestedAt === "string" ? approval.requestedAt : undefined,
      riskLevel: typeof approval.riskLevel === "string" ? approval.riskLevel : undefined,
      hostAssessment: typeof approval.hostAssessment === "string" ? approval.hostAssessment : undefined,
    })
  }
  return slots
}

/**
 * 风险等级徽章：只有明确 `low_risk` 才展示低危，其余（`high_risk` 或未定级）
 * 一律按高危展示，宁严不宽。
 */
export function approvalRiskBadge(riskLevel?: string): HTMLElement {
  const low = (riskLevel ?? "").toLowerCase() === "low_risk"
  const badge = document.createElement("span")
  badge.className = `approval-risk-badge ${low ? "is-low" : "is-high"}`
  badge.textContent = low ? "低危" : "高危"
  badge.setAttribute("role", "status")
  badge.title = low ? "宿主研判为低风险操作" : "宿主研判为高风险或尚未定级，请逐条确认"
  return badge
}

export function renderTaskApproval(app: App, task: TeamTask): HTMLElement | null {
  const slots = approvalSlots(task)
  const approval = slots[0]
  if (!approval) return null
  const panel = el("section", "inline-approval")
  const head = el("div", "inline-approval-head")
  head.appendChild(icon("shield", 14))
  const title = document.createElement("strong")
  title.textContent = "CLI 请求授权"
  head.append(title, approvalRiskBadge(approval.riskLevel))
  if (approval.requestedAt) {
    const time = el("span", "is-tabular")
    time.textContent = fmtTime(approval.requestedAt)
    head.appendChild(time)
  }
  const question = el("p", "inline-approval-question")
  question.textContent = approval.question
  panel.append(head, question)
  if (approval.hostAssessment) {
    const assessment = el("p", "inline-approval-assessment")
    assessment.dataset.hostAssessment = ""
    assessment.textContent = `宿主研判：${approval.hostAssessment}`
    panel.appendChild(assessment)
  }
  if (slots.length > 1) {
    // 多槽队列提示：面板只展示队首，其余由置顶审批条统一处理。
    const queueNote = el("p", "inline-approval-queue is-tabular")
    queueNote.dataset.approvalQueue = String(slots.length)
    queueNote.textContent = `还有 ${slots.length - 1} 项待批请求`
    panel.appendChild(queueNote)
  }

  const latestAcpPermission = [...task.events]
    .reverse()
    .find((event) => event.data?.kind === "acp_permission" && typeof event.data?.suggestedAllowRule === "string")
  const suggestedAllowRule = typeof latestAcpPermission?.data?.suggestedAllowRule === "string"
    ? latestAcpPermission.data.suggestedAllowRule
    : undefined
  if (suggestedAllowRule) {
    const hint = el("p", "inline-approval-note")
    hint.dataset.acpSuggestedAllow = ""
    hint.textContent = `可在全局 allow 中加入 ${suggestedAllowRule} 以减少弹窗（需手动粘贴到全局 settings.json）`
    panel.appendChild(hint)
  }

  let commandInput: HTMLTextAreaElement | null = null
  if (approval.command) {
    const label = el("label", "field-label")
    label.textContent = "命令（可修改后批准；仅支持命令输入的 CLI 生效）"
    commandInput = document.createElement("textarea")
    commandInput.className = "input textarea inline-approval-command"
    commandInput.rows = 2
    commandInput.value = approval.command
    commandInput.spellcheck = false
    label.appendChild(commandInput)
    panel.appendChild(label)
  } else {
    const note = el("p", "inline-approval-note")
    note.textContent = "该提示未包含可编辑命令，批准会向 CLI 发送确认输入。"
    panel.appendChild(note)
  }

  const actions = el("div", "inline-approval-actions")
  const allow = document.createElement("button")
  allow.type = "button"
  allow.className = "btn btn-primary btn-small"
  allow.appendChild(icon("check", 11))
  allow.appendChild(document.createTextNode("批准"))
  const deny = document.createElement("button")
  deny.type = "button"
  deny.className = "btn btn-danger-quiet btn-small"
  deny.appendChild(icon("close", 11))
  deny.appendChild(document.createTextNode("拒绝"))
  let busy = false
  const readOnly =
    (app.snapshot?.scheduler as { readOnlyMode?: boolean } | undefined)?.readOnlyMode === true ||
    isHostOwnedInStandalone(app, task)
  if (readOnly) {
    allow.disabled = true
    deny.disabled = true
    const roNote = el("p", "inline-approval-note")
    roNote.dataset.readonlyApproval = ""
    roNote.textContent = isHostOwnedInStandalone(app, task)
      ? "此任务归原宿主管理，请回原窗口操作。"
      : "只读模式：审批已禁用，请由终端恢复可写后重试。"
    panel.appendChild(roNote)
  }
  const respond = (decision: "allow" | "deny"): void => {
    if (busy || readOnly) return
    busy = true
    allow.disabled = true
    deny.disabled = true
    // 第 5 个参数是审批槽 id：主控接线后用于精确回传指定请求，未接线时被忽略。
    void (app as unknown as {
      respondApproval: (
        task: TeamTask,
        decision: "allow" | "deny",
        opener?: HTMLButtonElement,
        command?: string,
        approvalId?: string,
      ) => Promise<boolean>
    })
      .respondApproval(task, decision, decision === "allow" ? allow : deny, commandInput?.value, approval.id)
      .finally(() => {
        busy = false
        if (allow.isConnected) allow.disabled = false
        if (deny.isConnected) deny.disabled = false
      })
  }
  allow.addEventListener("click", () => respond("allow"))
  deny.addEventListener("click", () => respond("deny"))
  actions.append(allow, deny)
  panel.appendChild(actions)
  return panel
}

export function buildWatchdogPromptBar(
  host: { decideWatchdog?(taskId: string, action: "continue" | "extend" | "terminate", extendMs?: number): Promise<boolean> },
  task: TeamTask,
): HTMLElement | null {
  const prompt = task.watchdogPrompt
  if (!prompt) return null
  const bar = el("div", "chat-recovery-bar watchdog-prompt")
  bar.dataset.watchdogPrompt = task.id
  bar.dataset.watchdogPromptId = prompt.id
  const text = el("span", "watchdog-prompt-text")
  const shadow = prompt.snapshot?.signals?.shadowActive ? " · 多信号影子判活=活跃" : ""
  text.textContent = `看门狗：CLI 已 ${Math.round(prompt.idleMs / 1000)} 秒无输出（进程仍存活，未自动终止${shadow}）。请选择：`
  text.title = `最后输出 ${prompt.snapshot?.lastOutputAt ?? ""} · PID ${prompt.snapshot?.childPid ?? "-"} · CPU ${prompt.snapshot?.cpuMs ?? 0}ms`
  const wait = document.createElement("button")
  wait.type = "button"
  wait.className = "btn btn-quiet btn-small"
  wait.dataset.watchdogAction = "continue"
  wait.append(icon("clock", 11), document.createTextNode("继续等待"))
  wait.addEventListener("click", () => {
    wait.disabled = true
    void host.decideWatchdog?.(task.id, "continue").finally(() => { if (wait.isConnected) wait.disabled = false })
  })
  const extend = document.createElement("button")
  extend.type = "button"
  extend.className = "btn btn-quiet btn-small"
  extend.dataset.watchdogAction = "extend"
  extend.append(icon("plus", 11), document.createTextNode("延长 5 分钟"))
  extend.addEventListener("click", () => {
    extend.disabled = true
    void host.decideWatchdog?.(task.id, "extend", 300_000).finally(() => { if (extend.isConnected) extend.disabled = false })
  })
  const stop = document.createElement("button")
  stop.type = "button"
  stop.className = "btn btn-danger-quiet btn-small"
  stop.dataset.watchdogAction = "terminate"
  stop.append(icon("stop", 10), document.createTextNode("终止"))
  stop.addEventListener("click", () => {
    void confirmAction({
      title: "终止静默任务？",
      message: "将终止该任务的整个进程组，并保留完整日志与现场。插件不承诺断点续跑：仅当 CLI 原生支持续接时可接着跑，否则请换 CLI 或重开。",
      confirmLabel: "终止进程",
      danger: true,
    }).then((accepted) => {
      if (!accepted) return
      stop.disabled = true
      void host.decideWatchdog?.(task.id, "terminate").finally(() => { if (stop.isConnected) stop.disabled = false })
    })
  })
  const watchReadOnly =
    ((host as unknown as { snapshot?: { scheduler?: { readOnlyMode?: boolean } } }).snapshot?.scheduler?.readOnlyMode) === true ||
    isHostOwnedInStandalone(host as { isStandalone?: boolean; bridge?: { isStandalone?: boolean } }, task)
  if (watchReadOnly) {
    wait.disabled = true
    extend.disabled = true
    stop.disabled = true
  }
  bar.append(text, wait, extend, stop)
  return bar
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
  const bar = el("div", "chat-recovery-bar")
  bar.dataset.taskRecovery = ""
  const readOnly = host.snapshot?.scheduler?.readOnlyMode === true
  const hostOwned = isHostOwnedInStandalone(host, task)
  const blocked = readOnly || hostOwned
  const cancelled = task.status === "cancelled"

  const retry = document.createElement("button")
  retry.type = "button"
  retry.className = "btn btn-quiet btn-small"
  retry.dataset.taskRetry = task.id
  retry.append(icon("refresh", 11), document.createTextNode(cancelled ? "再试一次" : "原地重试"))
  retry.addEventListener("click", () => {
    if (host.retryTask) void host.retryTask(task, retry)
  })
  if (blocked) retry.disabled = true
  bar.appendChild(retry)

  const others = host.providers.filter((p) => p.enabled && p.id !== task.providerId)
  if (others.length > 0) {
    const select = el("select", "input input-compact")
    select.setAttribute("aria-label", "选择接盘 CLI")
    for (const p of others) {
      const opt = document.createElement("option")
      opt.value = p.id
      opt.textContent = p.name || p.id
      select.appendChild(opt)
    }
    const previewSlot = el("div", "takeover-preview-slot")
    previewSlot.hidden = true

    const takeover = document.createElement("button")
    takeover.type = "button"
    takeover.className = "btn btn-quiet btn-small"
    takeover.dataset.taskTakeover = task.id
    takeover.append(icon("users", 11), document.createTextNode(cancelled ? "换个 CLI" : "换人接盘"))
    takeover.addEventListener("click", () => {
      if (!select.value) return
      if (!host.previewTakeover) {
        if (!blocked && host.takeoverTask) void host.takeoverTask(task, select.value, takeover)
        return
      }
      // Show read-only takeover relay preview before confirming (never blocks read-only preview).
      previewSlot.hidden = false
      previewSlot.replaceChildren(el("p", "muted-note", "正在生成脱敏接力预览…"))
      const targetId = select.value
      void host.previewTakeover(task.id, targetId).then(
        (preview) => {
          const box = el("div", "takeover-preview")
          box.dataset.takeoverPreview = task.id
          const meta = el("div", "takeover-preview-meta")
          const parts = [
            `摘要 ${preview.contextDigest.slice(0, 10)}`,
            `脱敏 ${preview.redactionCount ?? 0} 处`,
            preview.truncated ? "已截断" : "未截断",
            `关联 ${preview.includedTaskIds?.length ?? 1} 条任务`,
          ]
          const metaText = el("span", "mono", parts.join(" · "))
          metaText.title = `contextDigest: ${preview.contextDigest}`
          meta.appendChild(metaText)
          const pre = el("pre", "takeover-preview-text", preview.text)
          const acts = el("div", "diff-actions")
          const confirmBtn = document.createElement("button")
          confirmBtn.type = "button"
          confirmBtn.className = "btn btn-primary btn-small"
          confirmBtn.dataset.takeoverConfirm = task.id
          confirmBtn.textContent = "确认换个 CLI 接盘"
          const targetBlocked = preview.canTakeover === false
          confirmBtn.disabled = blocked || targetBlocked
          confirmBtn.addEventListener("click", () => {
            if (blocked || targetBlocked || !host.takeoverTask) return
            confirmBtn.disabled = true
            void host.takeoverTask(task, targetId, confirmBtn, preview.contextDigest).then((ok) => {
              if (ok) previewSlot.hidden = true
              else if (confirmBtn.isConnected) confirmBtn.disabled = false
            })
          })
          const cancelBtn = document.createElement("button")
          cancelBtn.type = "button"
          cancelBtn.className = "btn btn-quiet btn-small"
          cancelBtn.textContent = "收起"
          cancelBtn.addEventListener("click", () => { previewSlot.hidden = true })
          acts.append(confirmBtn, cancelBtn)
          if (blocked || targetBlocked) {
            acts.appendChild(el("span", "muted-note", hostOwned ? "此任务归原宿主管理，仅可预览。" : targetBlocked ? (preview.reason || "目标 CLI 不可接管") : "只读模式：仅可预览，已禁用确认接盘。"))
          }
          box.append(meta, pre, acts)
          previewSlot.replaceChildren(box)
        },
        (error) => {
          previewSlot.replaceChildren(el("p", "settings-status tone-error", `预览失败：${error instanceof Error ? error.message : String(error)}`))
        },
      )
    })
    if (blocked && !host.previewTakeover) takeover.disabled = true
    bar.append(select, takeover, previewSlot)
  }
  const note = el("span", "chat-recovery-note")
  note.textContent = cancelled
    ? "任务已取消，现场已保留；可再试一次或换个 CLI 继续。"
    : "已保留完整日志与现场；不承诺断点续跑（仅 CLI 原生续接，否则换人接盘或重开）。"
  bar.appendChild(note)
  return bar
}

export function renderTaskSession(
  app: App,
  task: TeamTask,
  provider: ProviderConfig | undefined,
): HTMLElement {
  const stats = contextStats(task, provider)
  const unrestrictedEvent = task.events.find((event) => event.data?.kind === "unrestricted_enabled")
  const sessionInit = task.events.find(
    (event) => event.data?.kind === "session_init" && typeof event.data?.permissionMode === "string",
  )
  const downgrade = task.events.find((event) => event.data?.kind === "mode_downgraded")
  const section = el("section", "task-session")
  section.dataset.sessionTask = task.id
  section.setAttribute("aria-label", `CLI 会话流：${task.title}`)

  const head = el("div", "task-session-head")
  const left = el("div", "task-session-title")
  left.appendChild(providerAvatar(app, provider, 24))
  const title = document.createElement("strong")
  title.textContent = "会话流"
  const state = document.createElement("span")
  state.className = `task-session-state tone-${STATUS_META[task.status].tone}`
  state.style.animation = "none"
  state.textContent = STATUS_META[task.status].label
  const live = document.createElement("i")
  live.className = `session-live${task.status === "running" ? " is-live" : ""}`
  live.style.animation = "none"
  live.setAttribute("aria-hidden", "true")
  left.append(title, state, live)
  if (unrestrictedEvent) {
    // Persistent, non-collapsible reminder that this run bypasses approvals.
    const badge = document.createElement("span")
    badge.dataset.unrestrictedBadge = ""
    badge.textContent = "高权限免审"
    badge.style.color = "#e5484d"
    badge.style.fontWeight = "600"
    left.appendChild(badge)
  }
  const meta = el("span", "task-session-meta is-tabular")
  meta.textContent = `${task.events.length} 事件 · ${stats.rounds} 轮 · 自动刷新`
  head.append(left, buildTokenHud(task))
  if (task.worktreePath) {
    const diffBtn = document.createElement("button")
    diffBtn.type = "button"
    diffBtn.className = "btn btn-quiet btn-small"
    diffBtn.dataset.openDiff = task.id
    diffBtn.textContent = "查看改动"
    diffBtn.addEventListener("click", () => {
      void app.openWorktreeDiff(task, diffBtn)
    })
    head.appendChild(diffBtn)
  }
  if (sessionInit) {
    const permission = el("span", "task-session-permission")
    permission.textContent = `权限模式：${String(sessionInit.data?.permissionMode)}`
    head.appendChild(permission)
  }
  head.appendChild(meta)
  section.appendChild(head)

  const hostOwned = isHostOwnedInStandalone(app, task)
  if (hostOwned) section.appendChild(buildHostIsolationBanner())
  section.appendChild(buildReceiptBar(task, provider, app.snapshot?.health?.[task.providerId], { hostOwnedInStandalone: hostOwned }))

  if (task.status === "cancelled" || ((task.status === "failed" || task.status === "interrupted") && app.features.taskWatchdog)) {
    section.appendChild(buildTaskRecoveryBar(app, task))
    const wdPrompt = buildWatchdogPromptBar(app, task)
    if (wdPrompt) section.appendChild(wdPrompt)
  } else if (isRateLimitTask(task)) {
    section.appendChild(buildTaskRecoveryBar(app, task))
  }

  if (downgrade) {
    const from =
      typeof downgrade.data?.requested === "string"
        ? downgrade.data.requested
        : typeof downgrade.data?.from === "string"
          ? downgrade.data.from
          : "auto"
    const to =
      typeof downgrade.data?.effective === "string"
        ? downgrade.data.effective
        : typeof downgrade.data?.to === "string"
          ? downgrade.data.to
          : "default"
    const reason = typeof downgrade.data?.reason === "string" ? downgrade.data.reason : "sandbox_unavailable"
    const bar = el("p", "session-downgrade")
    bar.dataset.modeDowngraded = ""
    bar.setAttribute("role", "status")
    bar.textContent = `请求 ${from} 但本机无沙箱，已降级为 ${to}`
    bar.title = `原因：${reason}`
    bar.style.background = "#3a3a3a"
    bar.style.color = "#d0d0d0"
    bar.style.padding = "6px 10px"
    bar.style.borderRadius = "6px"
    bar.style.margin = "8px 0"
    section.appendChild(bar)
  }

  // Prefer the task's explicit denials. The UI model currently normalizes tasks
  // without `permissionDenials`, so fall back to the same-source `permission_denied`
  // events rather than dropping the warning entirely.
  const denials: Array<{ action: string; displayName?: string; suggestedRule?: string }> =
    task.permissionDenials && task.permissionDenials.length > 0
      ? task.permissionDenials
      : task.events
          .filter((event) => event.data?.kind === "permission_denied")
          .map((event) => ({
            action: typeof event.data?.action === "string" ? event.data.action : "unknown",
            displayName: typeof event.data?.displayName === "string" ? event.data.displayName : undefined,
            suggestedRule: typeof event.data?.suggestedRule === "string" ? event.data.suggestedRule : undefined,
          }))
  if (denials.length > 0) {
    const box = el("div", "session-permission-denials")
    box.dataset.permissionDenials = ""
    box.style.background = "rgba(191, 135, 0, 0.12)"
    box.style.borderRadius = "6px"
    box.style.padding = "4px 10px"
    box.style.margin = "8px 0"
    const details = document.createElement("details")
    const summary = el("summary", "is-tabular")
    summary.textContent = `本次执行有 ${denials.length} 项工具操作因权限限制被跳过（查看详情/建议规则）`
    details.appendChild(summary)
    const list = document.createElement("ul")
    for (const denial of denials) {
      const li = document.createElement("li")
      const action = [denial.action, denial.displayName].filter(Boolean).join(" · ") || "未知操作"
      li.textContent = `${action} — ${denial.suggestedRule ? `建议规则：${denial.suggestedRule}` : "无建议规则"}`
      list.appendChild(li)
    }
    details.appendChild(list)
    box.appendChild(details)
    section.appendChild(box)
  }

  const acpBroadDeny = task.events.find((event) => event.data?.kind === "acp_broad_deny")
  if (acpBroadDeny) {
    const bar = el("p", "session-acp-broad-deny")
    bar.dataset.acpBroadDeny = ""
    bar.setAttribute("role", "status")
    bar.textContent = "全局 deny 过于宽泛，ACP 审批不会触发"
    bar.style.background = "rgba(217, 119, 6, 0.14)"
    bar.style.color = "#f59e0b"
    bar.style.padding = "6px 10px"
    bar.style.borderRadius = "6px"
    bar.style.margin = "8px 0"
    section.appendChild(bar)
  }

  const acpRuleDenied = task.events.find((event) => event.data?.kind === "acp_rule_denied")
  if (acpRuleDenied) {
    const bar = el("div", "session-acp-rule-denied")
    bar.dataset.acpRuleDenied = ""
    bar.setAttribute("role", "status")
    bar.style.background = "rgba(234, 88, 12, 0.15)"
    bar.style.borderLeft = "3px solid #ea580c"
    bar.style.color = "#fdba74"
    bar.style.padding = "6px 10px"
    bar.style.borderRadius = "6px"
    bar.style.margin = "8px 0"
    bar.style.display = "flex"
    bar.style.alignItems = "center"
    bar.style.justifyContent = "space-between"
    bar.style.gap = "8px"
    const text = document.createElement("span")
    text.textContent = "命令被全局权限规则直接拒绝，未弹出审批，请检查全局 deny 或复制规则片段"
    const jump = document.createElement("button")
    jump.type = "button"
    jump.className = "btn btn-small"
    jump.dataset.acpCopyRulesJump = ""
    jump.textContent = "复制规则片段"
    jump.addEventListener("click", () => {
      app.openAntigravityAcpSnippet()
    })
    bar.append(text, jump)
    section.appendChild(bar)
  }

  const approval = renderTaskApproval(app, task)
  if (approval) section.appendChild(approval)

  const scroller = el("div", "session-scroll")
  scroller.tabIndex = 0
  scroller.setAttribute("role", "log")
  scroller.setAttribute("aria-live", "polite")
  scroller.setAttribute("aria-label", `会话内容，共 ${task.events.length + 1} 条`)

  // 紧凑分类过滤栏：纯原生 DOM 按钮，点击即时切换显示，不重建事件节点、不丢失滚动/展开状态。
  const filterBar = el("div", "event-filter-bar")
  filterBar.dataset.eventFilterBar = ""
  filterBar.setAttribute("role", "toolbar")
  filterBar.setAttribute("aria-label", "会话事件分类过滤")
  const filterEmpty = el("p", "session-filter-empty", "当前分类下没有事件。")
  filterEmpty.hidden = true
  const filterButtons: HTMLButtonElement[] = []
  const applyFilter = (next: EventFilter): void => {
    let visible = 0
    for (const btn of filterButtons) {
      const on = btn.dataset.eventFilter === next
      btn.classList.toggle("is-active", on)
      btn.setAttribute("aria-pressed", on ? "true" : "false")
    }
    for (const node of Array.from(scroller.children)) {
      const row = node as HTMLElement
      const kind = row.dataset.eventFilter as Exclude<EventFilter, "all"> | undefined
      if (!kind) continue
      const show = next === "all" || kind === next
      row.hidden = !show
      if (show) visible += 1
    }
    filterEmpty.hidden = !(visible === 0 && task.events.length > 0)
  }
  for (const spec of EVENT_FILTERS) {
    const btn = document.createElement("button")
    btn.type = "button"
    btn.className = "event-filter-btn"
    btn.dataset.eventFilter = spec.value
    btn.textContent = spec.label
    const active = spec.value === "all"
    btn.setAttribute("aria-pressed", active ? "true" : "false")
    if (active) btn.classList.add("is-active")
    btn.addEventListener("click", () => applyFilter(spec.value))
    filterButtons.push(btn)
    filterBar.appendChild(btn)
  }

  const promptRow = el("article", "session-row session-row-user")
  promptRow.dataset.eventFilter = "content"
  const promptHead = el("div", "session-row-head")
  const promptRole = el("span", "session-row-role")
  promptRole.textContent = "用户"
  const promptTime = el("span", "is-tabular")
  promptTime.textContent = fmtTime(task.createdAt)
  promptHead.append(promptRole, promptTime)
  const promptText = el("p", "session-row-text")
  promptText.textContent = task.prompt
  promptRow.append(promptHead, promptText)
  scroller.appendChild(promptRow)

  for (const event of task.events) {
    if (event.data?.internalNoise === true) {
      const row = el("article", "session-row session-row-raw session-row-noise")
      row.dataset.internalNoise = String(event.data.noiseGroup ?? "internal")
      row.dataset.eventFilter = "system"
      const rowHead = el("div", "session-row-head")
      const type = el("span", "session-row-type")
      type.textContent = "内部状态"
      const time = el("span", "is-tabular")
      time.textContent = fmtTime(event.at)
      rowHead.append(type, time)
      const text = el("p", "session-row-text")
      text.textContent = eventText(event)
      row.append(rowHead, text)
      scroller.appendChild(row)
      continue
    }
    const row = document.createElement("article")
    row.className = eventClass(event)
    row.dataset.eventFilter = classifyEventFilter(event)
    if (event.data?.kind === "unrestricted_enabled") {
      row.dataset.unrestricted = "true"
      row.style.borderLeft = "3px solid #e5484d"
      row.style.background = "rgba(229, 72, 77, 0.08)"
    }
    const rowHead = el("div", "session-row-head")
    const type = el("span", "session-row-type")
    type.textContent = eventTypeLabel(event.type)
    const role = el("span", "session-row-role")
    role.textContent = roleLabel(event.role)
    const time = el("span", "is-tabular")
    time.textContent = fmtTime(event.at)
    rowHead.append(type, role, time)
    const text = el("p", "session-row-text")
    text.textContent = eventText(event)
    text.title = event.text
    row.append(rowHead, text)
    const flags = eventFlags(event)
    if (flags) row.appendChild(flags)
    const reason = cliErrorNote(event.cliError, "session-row-reason")
    if (reason) row.appendChild(reason)
    scroller.appendChild(row)
  }

  if (task.events.length === 0) {
    const empty = el("p", "session-empty")
    empty.textContent = "CLI 还没有输出，等待第一条事件。"
    scroller.appendChild(empty)
  }
  section.appendChild(filterBar)
  section.appendChild(scroller)
  section.appendChild(filterEmpty)

  const scrollState = app.getSessionScroll(task.id)
  requestAnimationFrame(() => {
    if (!scrollState || scrollState.atBottom) scroller.scrollTop = scroller.scrollHeight
    else scroller.scrollTop = scrollState.top
  })
  scroller.addEventListener("scroll", () => {
    app.setSessionScroll(task.id, {
      top: scroller.scrollTop,
      atBottom: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 28,
    })
  })
  return section
}