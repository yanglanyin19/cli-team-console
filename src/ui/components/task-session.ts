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
  time.textContent = fmtTime(approval.requestedAt)
  head.append(title, time)
  const question = document.createElement("p")
  question.className = "inline-approval-question"
  question.textContent = approval.question
  panel.append(head, question)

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
  state.textContent = STATUS_META[task.status].label
  const live = document.createElement("i")
  live.className = `session-live${task.status === "running" ? " is-live" : ""}`
  left.append(title, state, live)
  const meta = document.createElement("span")
  meta.className = "task-session-meta"
  meta.textContent = `${task.events.length} 事件 · ${stats.rounds} 轮 · 估算 ${formatTokens(stats.tokens)} tokens · 自动刷新`
  head.append(left, meta)
  section.appendChild(head)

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
    const rowHead = document.createElement("div")
    rowHead.className = "session-row-head"
    const type = document.createElement("span")
    type.className = "session-row-type"
    type.textContent = eventTypeLabel(event.type)
    const role = document.createElement("span")
    role.className = "session-row-role"
    role.textContent = roleLabel(event.role)
    const time = document.createElement("span")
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