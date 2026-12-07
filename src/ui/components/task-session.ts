import type { ProviderConfig, TaskEvent, TeamTask } from "../../shared/types.js"
import type { App } from "../app.js"
import { contextStats, formatTokens } from "../context.js"
import { fmtTime, icon } from "../dom.js"
import { STATUS_META } from "../status.js"
import { cliErrorNote, eventTypeLabel, providerAvatar } from "./shared.js"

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

export function renderTaskApproval(app: App, task: TeamTask): HTMLElement | null {
  const approval = task.approval
  if (task.status !== "waiting_approval" || !approval || approval.status !== "pending") return null
  const panel = document.createElement("section")
  panel.className = "inline-approval"
  const head = document.createElement("div")
  head.className = "inline-approval-head"
  head.appendChild(icon("shield", 14))
  const title = document.createElement("strong")
  title.textContent = "CLI 请求授权"
  const time = document.createElement("span")
  time.className = "is-tabular"
  time.textContent = fmtTime(approval.requestedAt)
  head.append(title, time)
  const question = document.createElement("p")
  question.className = "inline-approval-question"
  question.textContent = approval.question
  panel.append(head, question)

  const latestAcpPermission = [...task.events]
    .reverse()
    .find((event) => event.data?.kind === "acp_permission" && typeof event.data?.suggestedAllowRule === "string")
  const suggestedAllowRule = typeof latestAcpPermission?.data?.suggestedAllowRule === "string"
    ? latestAcpPermission.data.suggestedAllowRule
    : undefined
  if (suggestedAllowRule) {
    const hint = document.createElement("p")
    hint.className = "inline-approval-note"
    hint.dataset.acpSuggestedAllow = ""
    hint.textContent = `可在全局 allow 中加入 ${suggestedAllowRule} 以减少弹窗（需手动粘贴到全局 settings.json）`
    panel.appendChild(hint)
  }

  let commandInput: HTMLTextAreaElement | null = null
  if (approval.command) {
    const label = document.createElement("label")
    label.className = "field-label"
    label.textContent = "命令（可修改后批准；仅支持命令输入的 CLI 生效）"
    commandInput = document.createElement("textarea")
    commandInput.className = "input textarea inline-approval-command"
    commandInput.rows = 2
    commandInput.value = approval.command
    commandInput.spellcheck = false
    label.appendChild(commandInput)
    panel.appendChild(label)
  } else {
    const note = document.createElement("p")
    note.className = "inline-approval-note"
    note.textContent = "该提示未包含可编辑命令，批准会向 CLI 发送确认输入。"
    panel.appendChild(note)
  }

  const actions = document.createElement("div")
  actions.className = "inline-approval-actions"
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
  const respond = (decision: "allow" | "deny"): void => {
    if (busy) return
    busy = true
    allow.disabled = true
    deny.disabled = true
    void app
      .respondApproval(task, decision, decision === "allow" ? allow : deny, commandInput?.value)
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
  const section = document.createElement("section")
  section.className = "task-session"
  section.dataset.sessionTask = task.id
  section.setAttribute("aria-label", `CLI 会话流：${task.title}`)

  const head = document.createElement("div")
  head.className = "task-session-head"
  const left = document.createElement("div")
  left.className = "task-session-title"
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
  const meta = document.createElement("span")
  meta.className = "task-session-meta is-tabular"
  meta.textContent = `${task.events.length} 事件 · ${stats.rounds} 轮 · 估算 ${formatTokens(stats.tokens)} tokens · 自动刷新`
  head.append(left)
  if (sessionInit) {
    const permission = document.createElement("span")
    permission.className = "task-session-permission"
    permission.textContent = `权限模式：${String(sessionInit.data?.permissionMode)}`
    head.appendChild(permission)
  }
  head.appendChild(meta)
  section.appendChild(head)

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
    const bar = document.createElement("p")
    bar.className = "session-downgrade"
    bar.dataset.modeDowngraded = ""
    bar.setAttribute("role", "status")
    bar.textContent = `请求 ${from} 但本机无沙箱，已降级为 ${to}（原因：${reason}）`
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
    const box = document.createElement("div")
    box.className = "session-permission-denials"
    box.dataset.permissionDenials = ""
    box.style.background = "rgba(191, 135, 0, 0.12)"
    box.style.borderRadius = "6px"
    box.style.padding = "4px 10px"
    box.style.margin = "8px 0"
    const details = document.createElement("details")
    const summary = document.createElement("summary")
    summary.className = "is-tabular"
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
    const bar = document.createElement("p")
    bar.className = "session-acp-broad-deny"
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
    const bar = document.createElement("div")
    bar.className = "session-acp-rule-denied"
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

  const scroller = document.createElement("div")
  scroller.className = "session-scroll"
  scroller.tabIndex = 0
  scroller.setAttribute("role", "log")
  scroller.setAttribute("aria-live", "polite")
  scroller.setAttribute("aria-label", `会话内容，共 ${task.events.length + 1} 条`)

  const promptRow = document.createElement("article")
  promptRow.className = "session-row session-row-user"
  const promptHead = document.createElement("div")
  promptHead.className = "session-row-head"
  const promptRole = document.createElement("span")
  promptRole.className = "session-row-role"
  promptRole.textContent = "用户"
  const promptTime = document.createElement("span")
  promptTime.className = "is-tabular"
  promptTime.textContent = fmtTime(task.createdAt)
  promptHead.append(promptRole, promptTime)
  const promptText = document.createElement("p")
  promptText.className = "session-row-text"
  promptText.textContent = task.prompt
  promptRow.append(promptHead, promptText)
  scroller.appendChild(promptRow)

  for (const event of task.events) {
    const row = document.createElement("article")
    row.className = eventClass(event)
    if (event.data?.kind === "unrestricted_enabled") {
      row.dataset.unrestricted = "true"
      row.style.borderLeft = "3px solid #e5484d"
      row.style.background = "rgba(229, 72, 77, 0.08)"
    }
    const rowHead = document.createElement("div")
    rowHead.className = "session-row-head"
    const type = document.createElement("span")
    type.className = "session-row-type"
    type.textContent = eventTypeLabel(event.type)
    const role = document.createElement("span")
    role.className = "session-row-role"
    role.textContent = roleLabel(event.role)
    const time = document.createElement("span")
    time.className = "is-tabular"
    time.textContent = fmtTime(event.at)
    rowHead.append(type, role, time)
    const text = document.createElement("p")
    text.className = "session-row-text"
    text.textContent = eventText(event)
    text.title = event.text
    row.append(rowHead, text)
    const reason = cliErrorNote(event.cliError, "session-row-reason")
    if (reason) row.appendChild(reason)
    scroller.appendChild(row)
  }

  if (task.events.length === 0) {
    const empty = document.createElement("p")
    empty.className = "session-empty"
    empty.textContent = "CLI 还没有输出，等待第一条事件。"
    scroller.appendChild(empty)
  }
  section.appendChild(scroller)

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