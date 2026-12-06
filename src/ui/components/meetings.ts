import type { Meeting, MeetingParticipant, MeetingUtterance, ProviderConfig, ServerIdentity, TeamSnapshot } from "../../shared/types.js"
import { providerCatalogEntry } from "../../shared/providers.js"
import { appendSelection, moveBy, moveToIndex, removeSelection } from "../../shared/meeting-order.js"
import { governanceSummaryLine, governanceView, type GovernanceView } from "../../shared/meeting-governance.js"
import type { App } from "../app.js"
import { fmtDateTime, fmtTime, icon, isRecord } from "../dom.js"
import { cliErrorNote, copyButton, providerAvatar } from "./shared.js"

const MEETING_STATUS_LABEL: Record<Meeting["status"], string> = {
  created: "已创建",
  running: "进行中",
  stopping: "停止中",
  stopped: "已停止",
  finished: "已结束",
  failed: "失败",
}

const MEETING_STATUS_TONE: Record<Meeting["status"], string> = {
  created: "queued",
  running: "running",
  stopping: "waiting",
  stopped: "muted",
  finished: "done",
  failed: "failed",
}

let workspacePreviewCache: { at: number; dir: string; source?: string } | null = null
let workspacePreviewInflight = false

/**
 * Explicit click order of the create form. Kept at module scope because the
 * page re-renders on every snapshot poll; the order must survive re-renders.
 */
let selectedOrder: string[] = []
/** Bumped on every order mutation; sent as the optimistic-lock version. */
let orderVersion = 1

const WORKSPACE_SOURCE_LABEL: Record<NonNullable<Meeting["workspaceSource"]>, string> = {
  explicit: "显式指定的纪要目录",
  roots: "MCP roots（宿主会话工作空间）",
  data: "插件数据目录（兜底）",
}

const UTTERANCE_STATUS_LABEL: Record<MeetingUtterance["status"], string> = {
  waiting: "等待",
  speaking: "发言中",
  done: "已完成",
  failed: "失败",
  skipped: "已跳过",
}

function isActive(meeting: Meeting): boolean {
  return meeting.status === "running" || meeting.status === "stopping" || meeting.status === "created"
}

/** 仅当会议来源与当前 Server 进程身份均存在，且 PID 或进程启动时间任一不同时判定为他进程（防止 PID 复用误判）。 */
function isForeignMeeting(meeting: Meeting, serverIdentity?: ServerIdentity): boolean {
  if (!meeting.origin || !serverIdentity) return false
  return meeting.origin.pid !== serverIdentity.pid || meeting.origin.pidStartTime !== serverIdentity.pidStartTime
}

/** 他进程正在运行或停止中的会议（当前进程无法直接控制，需在界面明确标注）。 */
function isForeignRunning(meeting: Meeting, serverIdentity?: ServerIdentity): boolean {
  return isForeignMeeting(meeting, serverIdentity)
    && (meeting.status === "running" || meeting.status === "stopping")
}

/** Providers that can take part in a meeting: installed, not broken, headless-capable. */
function eligibleProviders(app: App, snapshot: TeamSnapshot): ProviderConfig[] {
  return app.providers.filter((provider) => {
    if (!provider.enabled) return false
    const health = snapshot.health[provider.id]
    if (health && !health.installed) return false
    if (health && health.installState === "broken") return false
    if (provider.custom) return true
    const entry = providerCatalogEntry(provider.id)
    return !!entry && entry.headless !== false
  })
}

function participantReason(app: App, snapshot: TeamSnapshot, provider: ProviderConfig): string | null {
  const health = snapshot.health[provider.id]
  if (!provider.enabled) return "已停用"
  if (health && health.installState === "broken") return "安装损坏，请先一键安装修复"
  if (health && !health.installed) return "未安装"
  if (!provider.custom) {
    const entry = providerCatalogEntry(provider.id)
    if (entry && entry.headless === false) return "不支持非交互调用"
  }
  return null
}

/** Non-blocking hint shown when health has not been probed yet. */
function participantHint(snapshot: TeamSnapshot, provider: ProviderConfig): string | null {
  if (provider.id === "doubao") return "豆包 CLI 无 plan/只读模式，会议发言仅靠提示词约束，不保证零工具调用"
  if (!snapshot.health[provider.id] && !provider.custom) return "尚未检测，创建时会再次校验安装状态"
  return null
}

function statusPill(meeting: Meeting): HTMLElement {
  const pill = document.createElement("span")
  pill.className = `status-pill tone-${MEETING_STATUS_TONE[meeting.status]}`
  pill.appendChild(icon(meeting.status === "failed" ? "alert" : meeting.status === "finished" ? "check" : "users", 12))
  pill.appendChild(document.createTextNode(MEETING_STATUS_LABEL[meeting.status]))
  return pill
}

function buildCreateForm(app: App, snapshot: TeamSnapshot): HTMLElement {
  const form = document.createElement("form")
  form.className = "meeting-create"
  form.noValidate = true

  const topicField = document.createElement("div")
  topicField.className = "field field-wide"
  const topicLabel = document.createElement("label")
  topicLabel.className = "field-label"
  topicLabel.htmlFor = "meeting-topic"
  topicLabel.textContent = "会议主题"
  const topicInput = document.createElement("textarea")
  topicInput.id = "meeting-topic"
  topicInput.className = "input textarea"
  topicInput.rows = 2
  topicInput.placeholder = "例如：为 CLI 团队控制台设计 0.11.0 的会议功能，讨论交互与风险"
  topicInput.spellcheck = false
  topicField.append(topicLabel, topicInput)

  const participantsField = document.createElement("div")
  participantsField.className = "field field-wide"
  const participantsLabel = document.createElement("span")
  participantsLabel.className = "field-label"
  participantsLabel.textContent = "参与 CLI（至少 2 个，仅列已安装且支持非交互；勾选顺序即发言顺序）"
  const list = document.createElement("div")
  list.className = "meeting-participants"
  const eligible = eligibleProviders(app, snapshot)
  const eligibleIds = new Set(eligible.map((provider) => provider.id))
  // A CLI that became ineligible can no longer take part: drop it from the order.
  selectedOrder = selectedOrder.filter((id) => eligibleIds.has(id))
  /** A running meeting keeps its frozen order; edits only affect the next one. */
  const locked = !!snapshot.activeMeetingId
  const checkboxes: Array<{ id: string; input: HTMLInputElement; badge: HTMLSpanElement }> = []
  for (const provider of app.providers) {
    const reason = participantReason(app, snapshot, provider)
    const hint = reason ? null : participantHint(snapshot, provider)
    const row = document.createElement("label")
    row.className = `meeting-participant${reason ? " is-disabled" : ""}`
    const input = document.createElement("input")
    input.type = "checkbox"
    input.value = provider.id
    input.disabled = !!reason || locked
    input.checked = selectedOrder.includes(provider.id)
    input.setAttribute("aria-label", `选择 ${provider.name}`)
    const badge = document.createElement("span")
    badge.className = "meeting-order-badge"
    badge.hidden = true
    row.appendChild(input)
    row.appendChild(providerAvatar(app, provider, 22))
    const text = document.createElement("span")
    text.className = "meeting-participant-text"
    const name = document.createElement("strong")
    name.textContent = provider.name
    text.appendChild(name)
    const noteText = reason ?? hint
    if (noteText) {
      const note = document.createElement("span")
      note.className = "meeting-participant-note"
      note.textContent = noteText
      text.appendChild(note)
    }
    row.appendChild(text)
    row.appendChild(badge)
    list.appendChild(row)
    checkboxes.push({ id: provider.id, input, badge })
  }

  const orderField = document.createElement("div")
  orderField.className = "field field-wide"
  const orderLabel = document.createElement("span")
  orderLabel.className = "field-label"
  const orderEnabled = app.features.meetingOrder
  orderLabel.textContent = orderEnabled
    ? "发言顺序（可上移/下移，或选中后按 ↑/↓ 键重排）"
    : "发言顺序（顺序开关已关闭：服务端按 providerId 目录序发言）"
  const orderList = document.createElement("ol")
  orderList.className = "meeting-order"
  orderList.setAttribute("aria-label", "发言顺序")
  const orderNote = document.createElement("span")
  orderNote.className = "model-source-hint"
  orderNote.textContent = !orderEnabled
    ? "会议顺序开关已关闭：勾选仍决定参会名单，但发言顺序由服务端回退为确定性目录序。"
    : locked
      ? "当前会议进行中，顺序已冻结；这里的变更仅对下一场生效。"
      : "未勾选的 CLI 不参会；顺序在创建时冻结。"
  orderField.append(orderLabel, orderList, orderNote)

  if (eligible.length < 2) {
    const warn = document.createElement("p")
    warn.className = "settings-status tone-warn"
    warn.textContent = `当前只有 ${eligible.length} 个可用 CLI；会议至少需要 2 个已安装且支持非交互的 CLI。请先安装或登录。`
    participantsField.append(participantsLabel, warn, list, orderField)
  } else {
    participantsField.append(participantsLabel, list, orderField)
  }

  const minutesField = document.createElement("div")
  minutesField.className = "field field-wide"
  const minutesLabel = document.createElement("label")
  minutesLabel.className = "field-label"
  minutesLabel.htmlFor = "meeting-minutes-dir"
  minutesLabel.textContent = "纪要目录（可选，留空自动解析）"
  const minutesInput = document.createElement("input")
  minutesInput.type = "text"
  minutesInput.id = "meeting-minutes-dir"
  minutesInput.className = "input input-compact"
  minutesInput.placeholder = "留空 = 自动解析（宿主 roots → 插件数据目录）"
  minutesInput.spellcheck = false
  minutesInput.autocomplete = "off"
  minutesInput.dataset.minutesDir = "1"
  const minutesHint = document.createElement("span")
  minutesHint.className = "model-source-hint"
  minutesHint.dataset.minutesHint = "1"
  const activeMeeting = snapshot.meetings.find((item) => item.id === snapshot.activeMeetingId)
  const resolvedDir = activeMeeting?.workspaceDir ?? app.scopedTasks.at(-1)?.cwd ?? ""
  const resolvedSource = activeMeeting?.workspaceSource
  const sourceLabel = (source?: string): string =>
    source === "roots" ? "MCP roots（宿主会话工作空间）" : source === "explicit" ? "显式目录" : "插件数据目录（兜底）"
  let resolvedWorkspace: { dir: string; source?: string } | null = null
  minutesHint.textContent = resolvedDir
    ? `自动解析预览：${resolvedDir}${resolvedSource ? `（来源：${sourceLabel(resolvedSource)}）` : ""}`
    : "自动解析预览：解析中…"
  // Ask the server for the authoritative resolution (explicit cwd / MCP roots /
  // data fallback) so the form shows the real target and its source. Cached for
  // 15s because the page re-renders on every snapshot poll.
  const applyPreview = (preview: { dir: string; source?: string }): void => {
    resolvedWorkspace = preview
    minutesHint.textContent = `自动解析预览：${preview.dir}（来源：${sourceLabel(preview.source)}）`
  }
  if (workspacePreviewCache && Date.now() - workspacePreviewCache.at < 15_000) {
    applyPreview(workspacePreviewCache)
  } else if (!workspacePreviewInflight) {
    workspacePreviewInflight = true
    void app
      .tool<unknown>("team_meeting_workspace", {}, "read")
      .then((result) => {
        const structured = isRecord(result) && isRecord(result.structuredContent) ? result.structuredContent : null
        const workspace = structured && isRecord(structured.workspace) ? structured.workspace : null
        if (!workspace || typeof workspace.dir !== "string") return
        const preview = {
          at: Date.now(),
          dir: workspace.dir,
          source: typeof workspace.source === "string" ? workspace.source : undefined,
        }
        workspacePreviewCache = preview
        applyPreview(preview)
      })
      .catch(() => {
        minutesHint.textContent = "自动解析预览失败：请在「纪要目录」中手动填写一个存在且可写的目录"
      })
      .finally(() => {
        workspacePreviewInflight = false
      })
  }
  minutesField.append(minutesLabel, minutesInput, minutesHint)

  const optionsRow = document.createElement("div")
  optionsRow.className = "meeting-options"
  const roundsField = document.createElement("div")
  roundsField.className = "field"
  const roundsLabel = document.createElement("label")
  roundsLabel.className = "field-label"
  roundsLabel.htmlFor = "meeting-rounds"
  roundsLabel.textContent = "轮数"
  const roundsSelect = document.createElement("select")
  roundsSelect.className = "input input-compact"
  roundsSelect.id = "meeting-rounds"
  for (let value = 1; value <= 6; value += 1) {
    const option = document.createElement("option")
    option.value = String(value)
    option.textContent = `${value} 轮`
    if (value === 2) option.selected = true
    roundsSelect.appendChild(option)
  }
  roundsField.append(roundsLabel, roundsSelect)

  const summarizerField = document.createElement("div")
  summarizerField.className = "field"
  const summarizerLabel = document.createElement("label")
  summarizerLabel.className = "field-label"
  summarizerLabel.htmlFor = "meeting-summarizer"
  summarizerLabel.textContent = "总结者"
  const summarizerSelect = document.createElement("select")
  summarizerSelect.className = "input input-compact"
  summarizerSelect.id = "meeting-summarizer"
  summarizerField.append(summarizerLabel, summarizerSelect)

  const chairField = document.createElement("div")
  chairField.className = "field"
  const chairLabel = document.createElement("label")
  chairLabel.className = "field-label"
  chairLabel.htmlFor = "meeting-chair"
  chairLabel.textContent = "主席（可选）"
  const chairSelect = document.createElement("select")
  chairSelect.className = "input input-compact"
  chairSelect.id = "meeting-chair"
  chairField.append(chairLabel, chairSelect)
  const governanceEnabled = app.features.chairGovernance
  chairLabel.hidden = !governanceEnabled
  chairSelect.hidden = !governanceEnabled
  chairSelect.disabled = !governanceEnabled
  if (!governanceEnabled) {
    const offNote = document.createElement("span")
    offNote.className = "model-source-hint"
    offNote.textContent = "主席治理开关已关闭：会议退化为普通顺序讨论，不设主席、不做裁决。"
    chairField.appendChild(offNote)
  }
  optionsRow.append(roundsField, summarizerField, chairField)

  function providerName(id: string): string {
    return app.providers.find((item) => item.id === id)?.name ?? id
  }

  function syncRoleOptions(): void {
    const ids = [...selectedOrder]
    const previousSummarizer = summarizerSelect.value
    const previousChair = chairSelect.value
    summarizerSelect.replaceChildren()
    chairSelect.replaceChildren()
    const none = document.createElement("option")
    none.value = ""
    none.textContent = "（不设主席）"
    chairSelect.appendChild(none)
    for (const id of ids) {
      const summarizerOption = document.createElement("option")
      summarizerOption.value = id
      summarizerOption.textContent = providerName(id)
      summarizerSelect.appendChild(summarizerOption)
      const chairOption = document.createElement("option")
      chairOption.value = id
      chairOption.textContent = providerName(id)
      chairSelect.appendChild(chairOption)
    }
    if (ids.includes(previousSummarizer)) summarizerSelect.value = previousSummarizer
    else if (ids[0]) summarizerSelect.value = ids[0]
    chairSelect.value = ids.includes(previousChair) ? previousChair : ""
  }

  function renderOrder(focusId?: string): void {
    for (const item of checkboxes) {
      const index = selectedOrder.indexOf(item.id)
      item.input.checked = index >= 0
      item.badge.hidden = index < 0
      item.badge.textContent = index >= 0 ? String(index + 1) : ""
      item.badge.setAttribute("aria-label", index >= 0 ? `发言顺序第 ${index + 1} 位` : "")
    }
    orderList.replaceChildren()
    if (!selectedOrder.length) {
      const empty = document.createElement("li")
      empty.className = "meeting-order-empty"
      empty.textContent = "尚未选择参与者。"
      orderList.appendChild(empty)
      return
    }
    selectedOrder.forEach((id, index) => {
      const item = document.createElement("li")
      item.className = "meeting-order-item"
      item.dataset.orderId = id
      const frozen = locked || !orderEnabled
      item.tabIndex = frozen ? -1 : 0
      item.setAttribute("aria-label", `第 ${index + 1} 位：${providerName(id)}`)
      const badge = document.createElement("span")
      badge.className = "meeting-order-badge"
      badge.textContent = String(index + 1)
      const name = document.createElement("strong")
      name.textContent = providerName(id)
      item.append(badge, name)
      if (orderEnabled) {
        const up = document.createElement("button")
        up.type = "button"
        up.className = "meeting-order-move"
        up.textContent = "上移"
        up.disabled = frozen || index === 0
        up.title = `上移 ${providerName(id)}`
        up.setAttribute("aria-label", `上移 ${providerName(id)}`)
        up.addEventListener("click", () => applyMove(id, moveBy(selectedOrder, id, "up")))
        const down = document.createElement("button")
        down.type = "button"
        down.className = "meeting-order-move"
        down.textContent = "下移"
        down.disabled = frozen || index === selectedOrder.length - 1
        down.title = `下移 ${providerName(id)}`
        down.setAttribute("aria-label", `下移 ${providerName(id)}`)
        down.addEventListener("click", () => applyMove(id, moveBy(selectedOrder, id, "down")))
        item.append(up, down)
      }
      item.addEventListener("keydown", (event) => {
        if (frozen) return
        if (event.target !== item) return
        if (event.key === "ArrowUp") {
          event.preventDefault()
          applyMove(id, moveBy(selectedOrder, id, "up"))
        } else if (event.key === "ArrowDown") {
          event.preventDefault()
          applyMove(id, moveBy(selectedOrder, id, "down"))
        } else if (event.key === "Home") {
          event.preventDefault()
          applyMove(id, moveToIndex(selectedOrder, id, 0))
        } else if (event.key === "End") {
          event.preventDefault()
          applyMove(id, moveToIndex(selectedOrder, id, selectedOrder.length - 1))
        }
      })
      orderList.appendChild(item)
    })
    if (focusId) {
      orderList.querySelector<HTMLElement>(`[data-order-id="${CSS.escape(focusId)}"]`)?.focus({ preventScroll: true })
    }
  }

  /** Applying the same target twice is a no-op, so repeated moves stay idempotent. */
  function applyMove(id: string, next: string[]): void {
    if (locked || !orderEnabled) return
    if (next.join("\u0000") === selectedOrder.join("\u0000")) {
      renderOrder(id)
      return
    }
    selectedOrder = next
    orderVersion += 1
    syncRoleOptions()
    renderOrder(id)
  }

  for (const item of checkboxes) {
    item.input.addEventListener("change", () => {
      if (locked) {
        item.input.checked = selectedOrder.includes(item.id)
        return
      }
      selectedOrder = item.input.checked ? appendSelection(selectedOrder, item.id) : removeSelection(selectedOrder, item.id)
      orderVersion += 1
      syncRoleOptions()
      renderOrder()
    })
  }
  syncRoleOptions()
  renderOrder()

  const error = document.createElement("p")
  error.className = "inline-error"
  error.setAttribute("role", "alert")
  error.hidden = true

  const actions = document.createElement("div")
  actions.className = "meeting-create-actions"
  const hint = document.createElement("span")
  hint.className = "settings-note"
  hint.textContent = "各 CLI 按冻结顺序轮流发言，每轮携带完整发言记录；结束由总结者生成纪要。"
  const submit = document.createElement("button")
  submit.type = "submit"
  submit.className = "btn btn-primary"
  submit.appendChild(icon("play", 12))
  submit.appendChild(document.createTextNode("创建并开始"))
  submit.disabled = eligible.length < 2 || locked
  actions.append(hint, submit)

  form.addEventListener("submit", (event) => {
    event.preventDefault()
    error.hidden = true
    const topic = topicInput.value.trim()
    const ids = [...selectedOrder]
    if (!topic) {
      error.textContent = "请填写会议主题。"
      error.hidden = false
      topicInput.focus()
      return
    }
    if (ids.length < 2) {
      error.textContent = "请至少选择 2 个参与 CLI。"
      error.hidden = false
      return
    }
    const rounds = Number(roundsSelect.value) || 2
    const summarizerProviderId = summarizerSelect.value || ids[0]
    const chairProviderId = governanceEnabled ? chairSelect.value || undefined : undefined
    const explicitCwd = minutesInput.value.trim() || resolvedWorkspace?.dir || ""
    if (!explicitCwd) {
      error.textContent = "无法解析纪要目录：请等待自动解析完成，或手动填写一个存在且可写的目录。"
      error.hidden = false
      minutesInput.focus()
      return
    }
    submit.disabled = true
    submit.textContent = "创建中…"
    void app
      .createMeeting({
        topic,
        participantIds: ids,
        rounds,
        summarizerProviderId,
        chairProviderId,
        orderVersion,
        cwd: explicitCwd,
      })
      .then((ok) => {
        if (ok) {
          topicInput.value = ""
          minutesInput.value = ""
          selectedOrder = []
          orderVersion = 1
          syncRoleOptions()
          renderOrder()
        }
        submit.disabled = false
        submit.replaceChildren()
        submit.appendChild(icon("play", 12))
        submit.appendChild(document.createTextNode("创建并开始"))
      })
  })

  form.append(topicField, participantsField, minutesField, optionsRow, error, actions)
  return form
}

function buildParticipantStrip(app: App, meeting: Meeting): HTMLElement {
  const strip = document.createElement("div")
  strip.className = "meeting-speakers"
  // Show the frozen order when the meeting has a snapshot; legacy records keep
  // their original participant order.
  const order = meeting.orderSnapshot?.orderedParticipantIds ?? meeting.participants.map((item) => item.providerId)
  const byId = new Map(meeting.participants.map((participant) => [participant.providerId, participant]))
  for (const id of order) {
    const participant = byId.get(id)
    if (!participant) continue
    const provider = app.providers.find((item) => item.id === participant.providerId)
    const speaking = meeting.currentProviderId === participant.providerId && isActive(meeting)
    const isChair = meeting.chairProviderId === participant.providerId
    const chip = document.createElement("div")
    chip.className = `meeting-speaker${speaking ? " is-speaking" : ""}${participant.isSummarizer ? " is-summarizer" : ""}${isChair ? " is-chair" : ""}`
    chip.dataset.providerId = participant.providerId
    if (provider) chip.style.setProperty("--provider-color", provider.color)
    const badge = document.createElement("span")
    badge.className = "meeting-order-badge"
    badge.textContent = String(order.indexOf(id) + 1)
    chip.appendChild(badge)
    chip.appendChild(providerAvatar(app, provider, 26))
    const text = document.createElement("span")
    text.className = "meeting-speaker-text"
    const name = document.createElement("strong")
    name.textContent = participant.providerName
    const role = document.createElement("span")
    const roles = [isChair ? "主席" : "", participant.isSummarizer ? "总结者" : "参与者"].filter(Boolean)
    role.textContent = speaking ? "发言中…" : roles.join(" · ")
    text.append(name, role)
    chip.appendChild(text)
    if (isChair) {
      // Chair identity badge: the chair is never replaced by another CLI.
      const chairBadge = document.createElement("span")
      chairBadge.className = "meeting-chair-badge"
      chairBadge.textContent = "主席"
      chairBadge.title = "本次会议主席：负责开场与最终裁决；主席失败时不会被其他 CLI 顶替"
      chip.appendChild(chairBadge)
    }
    if (speaking) {
      const pulse = document.createElement("i")
      pulse.className = "meeting-speaker-pulse"
      chip.appendChild(pulse)
    }
    strip.appendChild(chip)
  }
  return strip
}

/** 根据会议解析告警判断主席原始终裁正文的清洗与截断状态文案。 */
function chairFinalTextStatus(meeting: Meeting): string {
  const warnings = meeting.parseWarnings ?? []
  const truncated = warnings.some((warning) => warning.includes("截断"))
  const filtered = warnings.some((warning) => warning.includes("过滤"))
  if (truncated && filtered) return "已清洗 · 已截断至 32KB"
  if (truncated) return "已截断至 32KB"
  if (filtered) return "已清洗 · 未截断"
  return "未截断"
}

function buildUtterance(app: App, meeting: Meeting, utterance: MeetingUtterance): HTMLElement {
  const provider = app.providers.find((item) => item.id === utterance.providerId)
  const expanded = app.isUtteranceExpanded(meeting.id, utterance.id)
  const chairFinal =
    utterance.phase === "final" && typeof meeting.chairFinalText === "string" && meeting.chairFinalText.trim().length > 0
      ? meeting.chairFinalText
      : undefined
  const card = document.createElement("article")
  card.className = `meeting-utterance is-${utterance.status}${expanded ? " is-expanded" : ""}`
  card.dataset.utteranceId = utterance.id
  card.dataset.providerId = utterance.providerId
  if (utterance.status === "speaking") card.dataset.speaking = "true"
  if (provider) card.style.setProperty("--provider-color", provider.color)
  const head = document.createElement("div")
  head.className = "meeting-utterance-head"
  head.appendChild(providerAvatar(app, provider, 22))
  const who = document.createElement("strong")
  who.textContent = utterance.providerName
  const meta = document.createElement("span")
  meta.className = "meeting-utterance-meta"
  const phaseLabel =
    utterance.phase === "chair_opening" ? "主席开场" : utterance.phase === "final" ? "最终裁决" : `第 ${utterance.round} 轮`
  meta.textContent = `${phaseLabel} · ${UTTERANCE_STATUS_LABEL[utterance.status]}${utterance.finishedAt ? ` · ${fmtTime(utterance.finishedAt)}` : ""}`
  head.append(who, meta)
  card.appendChild(head)

  const body = document.createElement("p")
  body.className = "meeting-utterance-text"
  const displayText = chairFinal && expanded
    ? chairFinal
    : utterance.text.trim()
      ? utterance.text
      : chairFinal ?? ""
  if (displayText.trim()) {
    body.textContent = displayText
    if (chairFinal && expanded) {
      body.style.whiteSpace = "pre-wrap"
      body.style.overflowWrap = "anywhere"
    }
  } else if (utterance.status === "speaking") {
    body.classList.add("is-pending")
    body.textContent = "等待 CLI 输出…"
  } else if (utterance.status === "skipped") {
    body.classList.add("is-pending")
    body.textContent = utterance.error ?? "已跳过"
  } else {
    body.classList.add("is-pending")
    body.textContent = "（无文本输出）"
  }
  card.appendChild(body)
  if (chairFinal && expanded) {
    const statusNote = document.createElement("p")
    statusNote.className = "muted-note meeting-utterance-chair-status"
    statusNote.dataset.chairFinalStatus = "true"
    statusNote.style.margin = "4px 0 0"
    statusNote.textContent = `主席原始终裁状态：${chairFinalTextStatus(meeting)}（${chairFinal.length} 字符）`
    card.appendChild(statusNote)
  }
  const expandable =
    (chairFinal ? Math.max(utterance.text.trim().length, chairFinal.trim().length) : utterance.text.trim().length) > 140
    || (!!chairFinal && chairFinal !== utterance.text)
  if (expandable) {
    const toggle = document.createElement("button")
    toggle.type = "button"
    toggle.className = "meeting-utterance-expand"
    toggle.textContent = expanded ? "收起" : "展开全文"
    toggle.addEventListener("click", (event) => {
      event.stopPropagation()
      app.toggleUtterance(meeting.id, utterance.id)
    })
    card.appendChild(toggle)
    card.addEventListener("click", () => app.toggleUtterance(meeting.id, utterance.id))
  }
  if (utterance.error && utterance.status === "failed") {
    const err = document.createElement("p")
    err.className = "meeting-utterance-error"
    err.setAttribute("role", "alert")
    err.textContent = `失败：${utterance.error}`
    card.appendChild(err)
    const reason = cliErrorNote(utterance.cliError, "meeting-utterance-error")
    if (reason) card.appendChild(reason)
  }
  return card
}

function buildSyncConversation(app: App, meeting: Meeting): HTMLElement {
  const wrap = document.createElement("section")
  wrap.className = "meeting-sync"
  wrap.dataset.meetingSync = meeting.id
  wrap.tabIndex = 0
  wrap.setAttribute("role", "log")
  wrap.setAttribute("aria-live", "polite")
  wrap.setAttribute("aria-label", "会议同步会话")
  if (meeting.utterances.length === 0) {
    const empty = document.createElement("p")
    empty.className = "meeting-empty"
    empty.textContent = isActive(meeting) ? "会议刚开始，等待第一位 CLI 发言…" : "该会议没有发言记录。"
    wrap.appendChild(empty)
  } else {
    let currentRound = -1
    let currentPhase: MeetingUtterance["phase"]
    for (const utterance of meeting.utterances) {
      if (utterance.round !== currentRound || utterance.phase !== currentPhase) {
        currentRound = utterance.round
        currentPhase = utterance.phase
        const roundHead = document.createElement("div")
        roundHead.className = "meeting-round-head"
        roundHead.textContent =
          utterance.phase === "chair_opening"
            ? "主席开场"
            : utterance.phase === "final"
              ? "最终裁决"
              : `第 ${utterance.round} 轮`
        wrap.appendChild(roundHead)
      }
      wrap.appendChild(buildUtterance(app, meeting, utterance))
    }
  }
  const scrollState = app.getMeetingScroll(meeting.id)
  requestAnimationFrame(() => {
    if (!scrollState || scrollState.atBottom) {
      wrap.scrollTop = wrap.scrollHeight
    } else {
      wrap.scrollTop = scrollState.top
    }
    // Only follow the live speaker when the user is already at the bottom;
    // never yank the viewport away from someone reading history (MINOR-6).
    const atBottom = !scrollState || scrollState.atBottom
    if (isActive(meeting) && atBottom) {
      const speaking = wrap.querySelector<HTMLElement>('[data-speaking="true"]')
      if (speaking) {
        const cardBottom = speaking.offsetTop + speaking.offsetHeight
        if (cardBottom > wrap.scrollTop + wrap.clientHeight - 8) {
          wrap.scrollTop = Math.max(0, cardBottom - wrap.clientHeight + 8)
        }
      }
    }
  })
  wrap.addEventListener("scroll", () => {
    app.setMeetingScroll(meeting.id, {
      top: wrap.scrollTop,
      atBottom: wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 32,
    })
  })
  return wrap
}

function summaryPreview(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const preview = lines.slice(0, 3).join("\n")
  return preview.length > 180 ? `${preview.slice(0, 177)}…` : preview
}

function buildConclusion(app: App, meeting: Meeting): HTMLElement {
  const section = document.createElement("section")
  const summary = meeting.summary
  section.className = `meeting-conclusion${summary && !summary.byCli ? " is-fallback" : ""}`
  const head = document.createElement("div")
  head.className = "meeting-conclusion-head"
  head.appendChild(icon("book", 15))
  const title = document.createElement("strong")
  title.textContent = "结论"
  head.appendChild(title)
  if (summary) {
    const badge = document.createElement("span")
    badge.className = `mini-badge ${summary.byCli ? "is-ok" : "is-unverified"}`
    badge.textContent = summary.byCli ? `由 ${summary.providerName ?? "总结者"} 生成` : "未经 CLI 总结"
    head.appendChild(badge)
    const meta = document.createElement("span")
    meta.className = "meeting-conclusion-meta"
    meta.textContent = `生成时间 ${fmtDateTime(summary.createdAt)}`
    head.appendChild(meta)
  }
  section.appendChild(head)

  if (!summary) {
    const empty = document.createElement("p")
    empty.className = "meeting-empty"
    empty.textContent = isActive(meeting) ? "会议结束后由总结者生成结论…" : "本次会议已停止，未生成结论。"
    section.appendChild(empty)
    // A stopped/failed meeting still writes a transcript-only minutes file.
    section.appendChild(buildMinutesFileRow(app, meeting))
    if (meeting.workspaceSource === "data") {
      const fallback = document.createElement("p")
      fallback.className = "meeting-summary-note"
      fallback.setAttribute("role", "status")
      fallback.textContent = "未能解析会话工作空间，已降级到插件数据目录。"
      section.appendChild(fallback)
    }
    return section
  }

  const fullText = summary.text.trim()
  const preview = summaryPreview(fullText)
  const expanded = app.isMeetingSummaryExpanded(meeting.id)
  const canExpand = preview !== fullText
  const body = document.createElement("pre")
  body.className = "meeting-summary-text"
  body.textContent = expanded ? fullText : preview
  section.appendChild(body)
  if (canExpand) {
    const toggle = document.createElement("button")
    toggle.type = "button"
    toggle.className = "meeting-summary-toggle"
    toggle.setAttribute("aria-expanded", String(expanded))
    toggle.textContent = expanded ? "收起" : "展开全文"
    toggle.addEventListener("click", () => app.toggleMeetingSummary(meeting.id))
    section.appendChild(toggle)
  }
  if (summary.error && !summary.byCli) {
    const note = document.createElement("p")
    note.className = "meeting-summary-note"
    note.textContent = `降级原因：${summary.error}`
    section.appendChild(note)
  }
  section.appendChild(buildMinutesFileRow(app, meeting))
  if (meeting.workspaceSource === "data") {
    const fallback = document.createElement("p")
    fallback.className = "meeting-summary-note"
    fallback.setAttribute("role", "status")
    fallback.textContent = "未能解析会话工作空间，已降级到插件数据目录。"
    section.appendChild(fallback)
  }
  return section
}

/**
 * Minutes file status. Distinguishes four real situations instead of always
 * blaming workspace resolution:
 * - written (any ending): absolute path + copy button
 * - write failed: the actual error
 * - stopped/failed with a summary but no file info
 * - 0.10.0 historical records that predate this feature
 */
function buildMinutesFileRow(app: App, meeting: Meeting): HTMLElement {
  const row = document.createElement("div")
  row.className = "meeting-conclusion-file"
  const summary = meeting.summary
  const filePath = meeting.minutesFile?.path ?? summary?.filePath
  const fileError = meeting.minutesFile?.error ?? summary?.fileError
  if (filePath) {
    row.appendChild(icon("folder", 12))
    const path = document.createElement("code")
    path.textContent = filePath
    path.title = filePath
    row.appendChild(path)
    row.appendChild(copyButton("复制纪要路径", filePath, app, "icon-btn tiny"))
    return row
  }
  row.classList.add("is-missing")
  row.appendChild(icon("alert", 12))
  const note = document.createElement("span")
  if (fileError) {
    note.textContent = fileError
  } else if (meeting.status === "stopped") {
    note.textContent = "会议被停止；纪要文件未生成（结论仍保留在上方）。"
  } else if (meeting.status === "failed") {
    note.textContent = "会议失败；纪要文件未生成（结论仍保留在上方）。"
  } else if (meeting.status === "finished" && !meeting.minutesFile && !meeting.workspaceDir) {
    note.textContent = "该会议在 0.11.0 之前结束，未生成纪要文件。"
  } else {
    note.textContent = "纪要文件未生成（未记录原因）。"
  }
  row.appendChild(note)
  return row
}

function governanceList(title: string, items: readonly string[], empty: string): HTMLElement {
  const block = document.createElement("div")
  block.className = "meeting-governance-block"
  const heading = document.createElement("h4")
  heading.textContent = title
  block.appendChild(heading)
  if (!items.length) {
    const note = document.createElement("p")
    note.className = "meeting-governance-empty"
    note.textContent = empty
    block.appendChild(note)
    return block
  }
  const list = document.createElement("ul")
  list.className = "meeting-governance-list"
  for (const item of items) {
    const li = document.createElement("li")
    li.textContent = item
    list.appendChild(li)
  }
  block.appendChild(list)
  return block
}

function parseLines(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

/**
 * 解析人工覆写表单中的未采纳异议：每行必须按「异议：理由」分隔，
 * 且异议内容（point）与未采纳理由（reason）均不可为空，不自动补填默认理由。
 */
function parseRejectedDissents(value: string): {
  items: Array<{ point: string; reason: string }>
  errors: string[]
} {
  const items: Array<{ point: string; reason: string }> = []
  const errors: string[] = []
  parseLines(value).forEach((line, idx) => {
    const lineNo = idx + 1
    const index = line.search(/[：:]/)
    if (index < 0) {
      errors.push(`第 ${lineNo} 条异议缺少「异议：理由」分隔符，请按「异议：理由」格式填写。`)
      return
    }
    const point = line.slice(0, index).trim()
    const reason = line.slice(index + 1).trim()
    if (!point || !reason) {
      errors.push(
        !point && !reason
          ? `第 ${lineNo} 条异议的异议内容（point）与理由（reason）均为空，请按「异议：理由」完整填写。`
          : !point
            ? `第 ${lineNo} 条异议缺少异议内容（point 为空），请按「异议：理由」格式填写。`
            : `第 ${lineNo} 条异议缺少未采纳理由（reason 为空），请按「异议：理由」格式填写。`,
      )
      return
    }
    items.push({ point, reason })
  })
  return { items, errors }
}

function buildHumanReviewEntry(app: App, meeting: Meeting, view: GovernanceView): HTMLElement {
  const wrap = document.createElement("div")
  wrap.className = "meeting-governance-review"
  wrap.dataset.humanReview = meeting.id

  const status = document.createElement("p")
  status.className = "meeting-governance-review-status"
  if (view.humanReview) {
    status.textContent = `${view.humanReview.label}（${fmtDateTime(view.humanReview.at)}）${view.humanReview.note ? `：${view.humanReview.note}` : ""}`
    wrap.appendChild(status)
  } else if (!view.reviewable) {
    status.textContent = view.reviewBlockedReason ?? "当前不可确认或覆写"
    wrap.appendChild(status)
    return wrap
  } else if (view.final?.requiresHumanApproval) {
    status.textContent = "该裁决要求人工确认：可确认现状，或用人工内容覆写。"
    wrap.appendChild(status)
  }

  if (!view.reviewable) return wrap

  const noteField = document.createElement("div")
  noteField.className = "field field-wide"
  const noteLabel = document.createElement("label")
  noteLabel.className = "field-label"
  noteLabel.htmlFor = `meeting-review-note-${meeting.id}`
  noteLabel.textContent = "人工确认/覆写说明（可选）"
  const noteInput = document.createElement("input")
  noteInput.type = "text"
  noteInput.id = `meeting-review-note-${meeting.id}`
  noteInput.className = "input input-compact"
  noteInput.maxLength = 1000
  noteInput.placeholder = "例如：已与业务确认，按此执行"
  noteField.append(noteLabel, noteInput)

  const actions = document.createElement("div")
  actions.className = "meeting-governance-actions"
  const approve = document.createElement("button")
  approve.type = "button"
  approve.className = "btn btn-primary btn-small"
  approve.dataset.reviewAction = "approved"
  approve.appendChild(icon("check", 11))
  approve.appendChild(document.createTextNode("确认裁决"))
  const overrideToggle = document.createElement("button")
  overrideToggle.type = "button"
  overrideToggle.className = "btn btn-quiet btn-small"
  overrideToggle.dataset.reviewAction = "override"
  overrideToggle.appendChild(icon("flag", 11))
  overrideToggle.appendChild(document.createTextNode("人工覆写"))
  actions.append(approve, overrideToggle)

  const form = document.createElement("div")
  form.className = "meeting-governance-override"
  form.hidden = true
  const makeArea = (label: string, placeholder: string, name: string): HTMLTextAreaElement => {
    const field = document.createElement("div")
    field.className = "field field-wide"
    const labelEl = document.createElement("span")
    labelEl.className = "field-label"
    labelEl.textContent = label
    const area = document.createElement("textarea")
    area.className = "input textarea"
    area.rows = 3
    area.placeholder = placeholder
    area.dataset.overrideField = name
    field.append(labelEl, area)
    form.appendChild(field)
    return area
  }
  const adoptedArea = makeArea("采纳要点（每行一条）", "例如：统一走 DAG 读投影", "adoptedPoints")
  const rejectedArea = makeArea("未采纳异议（每行「异议：理由」）", "例如：保留状态排序：与现有大屏不一致", "rejectedDissents")
  const risksArea = makeArea("残余风险（每行一条）", "例如：灰度期间需人工复核", "openRisks")
  const submit = document.createElement("button")
  submit.type = "button"
  submit.className = "btn btn-primary btn-small"
  submit.textContent = "提交人工覆写"
  form.appendChild(submit)

  const error = document.createElement("p")
  error.className = "inline-error"
  error.setAttribute("role", "alert")
  error.hidden = true
  form.appendChild(error)

  approve.addEventListener("click", () => {
    approve.disabled = true
    void app
      .reviewMeeting(meeting.id, { action: "approved", note: noteInput.value.trim() || undefined })
      .finally(() => {
        if (approve.isConnected) approve.disabled = false
      })
  })
  overrideToggle.addEventListener("click", () => {
    form.hidden = !form.hidden
    overrideToggle.setAttribute("aria-expanded", String(!form.hidden))
  })
  submit.addEventListener("click", () => {
    error.hidden = true
    const adoptedPoints = parseLines(adoptedArea.value)
    const parsedDissents = parseRejectedDissents(rejectedArea.value)
    if (parsedDissents.errors.length) {
      error.textContent = parsedDissents.errors[0]
      error.hidden = false
      rejectedArea.focus()
      return
    }
    const rejectedDissents = parsedDissents.items
    const openRisks = parseLines(risksArea.value)
    if (!adoptedPoints.length && !rejectedDissents.length && !openRisks.length) {
      error.textContent = "人工覆写至少需要填写采纳要点、未采纳异议或残余风险中的一项。"
      error.hidden = false
      return
    }
    submit.disabled = true
    void app
      .reviewMeeting(meeting.id, {
        action: "override",
        note: noteInput.value.trim() || undefined,
        adoptedPoints,
        rejectedDissents,
        openRisks,
      })
      .finally(() => {
        if (submit.isConnected) submit.disabled = false
      })
  })

  wrap.append(noteField, actions, form)
  return wrap
}

/**
 * Governance read panel: chair identity, decision status, quorum, dissent
 * records, the final decision and the human confirm/override entry plus the
 * read-only ADR export. Everything is projected from recorded meeting facts.
 */
function buildGovernance(app: App, meeting: Meeting): HTMLElement | null {
  const view = governanceView(meeting, app.features)
  if (!view.hasGovernance) return null

  const section = document.createElement("section")
  section.className = "meeting-governance"
  section.dataset.governance = meeting.id
  section.setAttribute("aria-label", "会议治理")

  const head = document.createElement("div")
  head.className = "meeting-governance-head"
  head.appendChild(icon("shield", 15))
  const title = document.createElement("strong")
  title.textContent = "治理裁决"
  head.appendChild(title)
  if (view.chairProviderId) {
    const chair = document.createElement("span")
    chair.className = "meeting-chair-badge"
    chair.textContent = `主席 ${view.chairName ?? view.chairProviderId}`
    chair.title = `chairProviderId: ${view.chairProviderId}`
    head.appendChild(chair)
  }
  const decision = document.createElement("span")
  decision.className = `status-pill tone-${view.decisionTone}`
  decision.dataset.decisionStatus = view.decisionStatus ?? "unrecorded"
  decision.textContent = view.decisionLabel
  head.appendChild(decision)
  const exportBtn = document.createElement("button")
  exportBtn.type = "button"
  exportBtn.className = "btn btn-quiet btn-small"
  exportBtn.dataset.adrExport = meeting.id
  exportBtn.appendChild(icon("download", 11))
  exportBtn.appendChild(document.createTextNode("导出 ADR"))
  exportBtn.title = "只读导出 ADR Markdown 并复制到剪贴板"
  exportBtn.addEventListener("click", () => void app.exportMeetingAdr(meeting.id, exportBtn))
  head.appendChild(exportBtn)
  section.appendChild(head)

  if (view.quorum) {
    const quorum = document.createElement("p")
    quorum.className = `meeting-governance-quorum${view.quorum.met ? " is-met" : " is-unmet"}`
    quorum.dataset.quorumMet = String(view.quorum.met)
    quorum.textContent = view.quorum.text
    section.appendChild(quorum)
  }

  if (!view.reviewable && app.features.chairGovernance === false) {
    const readonly = document.createElement("p")
    readonly.className = "meeting-governance-note"
    readonly.setAttribute("role", "status")
    readonly.textContent = "主席治理开关已关闭：历史治理字段只读展示。"
    section.appendChild(readonly)
  }

  // Stage statuses: three always-present, mutually distinct assertable nodes.
  // The decision pill lives in the head above; summary/chair stages are added
  // here so tests can distinguish each stage by its own data attribute + text.
  const stages = document.createElement("div")
  stages.className = "meeting-governance-stages"
  const summaryStage = document.createElement("span")
  summaryStage.className = `status-pill tone-${view.summaryStatus === "ok" ? "ok" : view.summaryStatus ? "warn" : "muted"}`
  summaryStage.dataset.summaryStatus = view.summaryStatus ?? "unrecorded"
  summaryStage.textContent = `总结阶段：${view.summaryStatusLabel}`
  const chairStage = document.createElement("span")
  chairStage.className = `status-pill tone-${view.chairDecisionStatus === "ok" ? "ok" : view.chairDecisionStatus === "failed" ? "failed" : view.chairDecisionStatus ? "warn" : "muted"}`
  chairStage.dataset.chairStatus = view.chairDecisionStatus ?? "unrecorded"
  chairStage.textContent = `主席阶段：${view.chairDecisionStatusLabel}`
  stages.append(summaryStage, chairStage)
  section.appendChild(stages)

  section.appendChild(
    governanceList("采纳要点", view.final?.adoptedPoints ?? [], "（无采纳要点）"),
  )
  section.appendChild(
    governanceList(
      "未采纳异议",
      (view.final?.rejectedDissents ?? []).map((item) =>
        `${item.point ? `${item.point}：` : ""}${item.reason}${item.providerId ? `（${item.providerId}）` : ""}`,
      ),
      "（无未采纳异议）",
    ),
  )
  section.appendChild(governanceList("残余风险", view.final?.openRisks ?? [], "（无残余风险）"))

  const chairFinalBlock = document.createElement("div")
  chairFinalBlock.className = "meeting-governance-block"
  const chairFinalHeading = document.createElement("h4")
  chairFinalHeading.textContent = "主席原始终裁"
  chairFinalBlock.appendChild(chairFinalHeading)
  const rawChairFinal =
    typeof meeting.chairFinalText === "string" && meeting.chairFinalText.trim().length > 0
      ? meeting.chairFinalText
      : ""
  if (rawChairFinal) {
    const statusNote = document.createElement("p")
    statusNote.className = "meeting-governance-note"
    statusNote.dataset.chairFinalStatus = "true"
    statusNote.textContent = `原文状态：${chairFinalTextStatus(meeting)}（${rawChairFinal.length} 字符）`
    chairFinalBlock.appendChild(statusNote)
    const pre = document.createElement("pre")
    pre.className = "meeting-adr-preview"
    pre.dataset.chairFinalText = "true"
    pre.textContent = rawChairFinal
    chairFinalBlock.appendChild(pre)
  } else {
    const empty = document.createElement("p")
    empty.className = "meeting-governance-empty"
    empty.dataset.chairFinalText = "true"
    empty.textContent = "（未记录主席原始终裁正文）"
    chairFinalBlock.appendChild(empty)
  }
  section.appendChild(chairFinalBlock)

  if (view.final?.requiresHumanApproval) {
    const flag = document.createElement("p")
    flag.className = "meeting-governance-flag"
    flag.dataset.requiresApproval = "true"
    flag.textContent = "需要人工确认"
    section.appendChild(flag)
  }

  if (meeting.parseWarnings?.length) {
    const warnBlock = document.createElement("div")
    warnBlock.className = "meeting-governance-block meeting-parse-warnings"
    warnBlock.dataset.parseWarnings = "true"
    const warnTitle = document.createElement("h4")
    warnTitle.textContent = "解析告警"
    warnBlock.appendChild(warnTitle)
    const warnList = document.createElement("ul")
    warnList.className = "meeting-governance-list"
    for (const warning of meeting.parseWarnings) {
      const li = document.createElement("li")
      li.textContent = warning
      warnList.appendChild(li)
    }
    warnBlock.appendChild(warnList)
    section.appendChild(warnBlock)
  }

  const dissent = document.createElement("div")
  dissent.className = "meeting-governance-block"
  const dissentTitle = document.createElement("h4")
  dissentTitle.textContent = "缺席与异议记录"
  dissent.appendChild(dissentTitle)
  if (!view.dissent.length) {
    const empty = document.createElement("p")
    empty.className = "meeting-governance-empty"
    empty.textContent = "（无缺席记录）"
    dissent.appendChild(empty)
  } else {
    const list = document.createElement("ul")
    list.className = "meeting-governance-list"
    for (const record of view.dissent) {
      const item = document.createElement("li")
      item.dataset.dissentProvider = record.providerId
      const who = document.createElement("strong")
      who.textContent = `${record.providerName}（${record.providerId}）`
      const reason = document.createElement("span")
      reason.textContent = `：${record.reason}`
      item.append(who, reason)
      const note = cliErrorNote(record.cliError, "meeting-governance-error")
      if (note) item.appendChild(note)
      list.appendChild(item)
    }
    dissent.appendChild(list)
  }
  section.appendChild(dissent)

  section.appendChild(buildHumanReviewEntry(app, meeting, view))

  const adr = app.meetingAdr(meeting.id)
  if (adr) {
    const preview = document.createElement("pre")
    preview.className = "meeting-adr-preview"
    preview.dataset.adrPreview = meeting.id
    preview.textContent = adr
    section.appendChild(preview)
    section.appendChild(copyButton("复制 ADR", adr, app, "icon-btn tiny"))
  }
  return section
}

function buildActiveMeeting(app: App, meeting: Meeting, serverIdentity?: ServerIdentity): HTMLElement {
  const section = document.createElement("section")
  section.className = "meeting-active"
  section.dataset.meetingId = meeting.id

  const head = document.createElement("div")
  head.className = "meeting-active-head"
  const titleWrap = document.createElement("div")
  const eyebrow = document.createElement("span")
  eyebrow.className = "eyebrow"
  eyebrow.textContent = `会议 · ${meeting.rounds} 轮 · ${meeting.participants.length} 位参与者 · 纪要目录 ${meeting.workspaceDir ?? "未解析"}${meeting.workspaceSource ? `（来源：${WORKSPACE_SOURCE_LABEL[meeting.workspaceSource]}）` : ""}`
  const title = document.createElement("h2")
  title.textContent = meeting.topic
  title.title = meeting.topic
  const originLine = document.createElement("p")
  originLine.className = "meeting-origin muted-note"
  originLine.style.margin = "4px 0 0"
  originLine.style.fontSize = "11px"
  originLine.style.overflowWrap = "anywhere"
  const foreign = isForeignMeeting(meeting, serverIdentity)
  originLine.dataset.foreign = String(foreign)
  if (meeting.origin) {
    originLine.dataset.serverPid = String(meeting.origin.pid)
    const scopeLabel = !serverIdentity ? "来源进程" : foreign ? "他进程" : "本进程"
    originLine.textContent = `来源：${scopeLabel} · PID ${meeting.origin.pid} · 数据目录 ${meeting.origin.dataDir}`
  } else {
    originLine.textContent = "来源未知（旧记录）"
  }
  titleWrap.append(eyebrow, title, originLine)
  head.append(titleWrap, statusPill(meeting))

  const actions = document.createElement("div")
  actions.className = "meeting-active-actions"
  if (meeting.currentRound) {
    const round = document.createElement("span")
    round.className = "meeting-round-badge"
    round.textContent = `第 ${meeting.currentRound} / ${meeting.rounds} 轮`
    actions.appendChild(round)
  }
  if (isActive(meeting)) {
    const stop = document.createElement("button")
    stop.type = "button"
    stop.className = "btn btn-danger-quiet btn-small"
    stop.appendChild(icon("stop", 11))
    stop.appendChild(document.createTextNode("停止会议"))
    if (isForeignMeeting(meeting, serverIdentity)) {
      stop.disabled = true
      stop.title = `该会议由其他 Server 进程（PID ${meeting.origin?.pid ?? "未知"}）主持，本进程无法停止`
    } else {
      stop.addEventListener("click", () => void app.stopMeeting(meeting.id, stop))
    }
    actions.appendChild(stop)
  }
  head.appendChild(actions)
  section.appendChild(head)
  if (isForeignRunning(meeting, serverIdentity)) {
    const notice = document.createElement("p")
    notice.className = "meeting-foreign-running settings-status tone-warn"
    notice.setAttribute("role", "status")
    notice.style.margin = "8px 0 0"
    notice.textContent = `他进程进行中（PID ${meeting.origin?.pid ?? "未知"}）：该会议正由其他 Server 进程执行，界面仅同步其磁盘状态。`
    section.appendChild(notice)
  }
  section.appendChild(buildParticipantStrip(app, meeting))
  section.appendChild(buildSyncConversation(app, meeting))
  section.appendChild(buildConclusion(app, meeting))
  const governance = buildGovernance(app, meeting)
  if (governance) section.appendChild(governance)

  if (meeting.error) {
    const err = document.createElement("p")
    err.className = "meeting-error"
    err.setAttribute("role", "alert")
    err.textContent = meeting.error
    section.appendChild(err)
  }
  return section
}

function buildHistory(app: App, meetings: Meeting[], selectedId: string | null, serverIdentity?: ServerIdentity): HTMLElement {
  const aside = document.createElement("aside")
  aside.className = "meeting-history"
  const head = document.createElement("div")
  head.className = "meeting-history-head"
  const title = document.createElement("h2")
  title.textContent = "会议记录"
  const count = document.createElement("span")
  count.textContent = `${meetings.length} 场`
  head.append(title, count)
  aside.appendChild(head)

  if (meetings.length === 0) {
    const empty = document.createElement("p")
    empty.className = "muted-note"
    empty.textContent = "还没有会议记录。"
    aside.appendChild(empty)
    return aside
  }
  const list = document.createElement("div")
  list.className = "meeting-history-list"
  for (const meeting of meetings) {
    const item = document.createElement("button")
    item.type = "button"
    item.className = `meeting-history-item${meeting.id === selectedId ? " is-selected" : ""}`
    item.dataset.meetingId = meeting.id
    const top = document.createElement("div")
    top.className = "meeting-history-top"
    const topic = document.createElement("strong")
    topic.textContent = meeting.topic
    topic.title = meeting.topic
    top.appendChild(topic)
    item.appendChild(top)
    const meta = document.createElement("div")
    meta.className = "meeting-history-meta"
    const pill = document.createElement("span")
    pill.className = `status-pill tone-${MEETING_STATUS_TONE[meeting.status]}`
    pill.textContent = MEETING_STATUS_LABEL[meeting.status]
    const time = document.createElement("span")
    time.textContent = fmtDateTime(meeting.createdAt)
    const count = document.createElement("span")
    count.textContent = `${meeting.utterances.filter((u) => u.status === "done").length} 发言`
    meta.append(pill, time, count)
    if (meeting.summary) {
      const sum = document.createElement("span")
      sum.className = "meeting-history-sum"
      sum.textContent = meeting.summary.byCli ? "有纪要" : "自动摘要"
      meta.appendChild(sum)
    }
    const originBadge = document.createElement("span")
    originBadge.className = "meeting-origin-badge"
    originBadge.style.fontSize = "10.5px"
    originBadge.style.opacity = "0.85"
    const foreign = isForeignMeeting(meeting, serverIdentity)
    originBadge.dataset.foreign = String(foreign)
    if (meeting.origin) {
      originBadge.dataset.serverPid = String(meeting.origin.pid)
      if (!serverIdentity) originBadge.textContent = `PID ${meeting.origin.pid}`
      else if (foreign) originBadge.textContent = `他进程 PID ${meeting.origin.pid}`
      else originBadge.textContent = "本进程"
      originBadge.title = `数据目录：${meeting.origin.dataDir}`
    } else {
      originBadge.textContent = "旧记录"
    }
    meta.appendChild(originBadge)
    if (isForeignRunning(meeting, serverIdentity)) {
      const foreignRunning = document.createElement("span")
      foreignRunning.className = "meeting-foreign-running status-pill tone-waiting"
      foreignRunning.textContent = "他进程进行中"
      meta.appendChild(foreignRunning)
    }
    item.appendChild(meta)
    const governance = governanceSummaryLine(meeting)
    if (governance) {
      const line = document.createElement("span")
      line.className = "meeting-history-governance"
      line.textContent = governance
      item.appendChild(line)
    }
    item.addEventListener("click", () => app.openMeeting(meeting.id))
    list.appendChild(item)
  }
  aside.appendChild(list)
  return aside
}

export function renderMeetings(app: App, snapshot: TeamSnapshot, container: HTMLElement): void {
  const head = document.createElement("div")
  head.className = "flow-head meeting-head"
  const titles = document.createElement("div")
  const eyebrow = document.createElement("span")
  eyebrow.className = "eyebrow"
  eyebrow.textContent = "MULTI-CLI · ROUND TABLE"
  const title = document.createElement("h1")
  title.textContent = "会议"
  const sub = document.createElement("p")
  const active = snapshot.meetings.find((meeting) => meeting.id === snapshot.activeMeetingId)
    ?? snapshot.meetings.find((meeting) => isActive(meeting) && !isForeignMeeting(meeting, snapshot.serverIdentity))
  sub.textContent = active
    ? `「${active.topic}」正在进行，各 CLI 轮流发言。`
    : "创建一个多 CLI 会议：设定主题、选择参与者，各 CLI 轮流发言，结束生成纪要并可回看。"
  titles.append(eyebrow, title, sub)
  head.appendChild(titles)
  container.appendChild(head)

  const layout = document.createElement("div")
  layout.className = "meeting-layout"

  const main = document.createElement("div")
  main.className = "meeting-main"

  const meetings = snapshot.meetings
  const selected = meetings.find((meeting) => meeting.id === app.selectedMeetingId)
    ?? active
    ?? meetings[0]

  if (selected) {
    main.appendChild(buildActiveMeeting(app, selected, snapshot.serverIdentity))
  } else {
    const empty = document.createElement("div")
    empty.className = "meeting-empty-panel"
    empty.appendChild(icon("users", 22))
    const h = document.createElement("h2")
    h.textContent = "还没有会议"
    const p = document.createElement("p")
    p.textContent = "在右侧填写主题并选择至少 2 个已安装、支持非交互的 CLI，即可开始第一场会议。"
    empty.append(h, p)
    main.appendChild(empty)
  }
  layout.appendChild(main)

  const side = document.createElement("div")
  side.className = "meeting-side"
  const createSection = document.createElement("section")
  createSection.className = "meeting-create-section"
  const createHead = document.createElement("div")
  createHead.className = "settings-section-head"
  const createTitle = document.createElement("div")
  const h2 = document.createElement("h2")
  h2.textContent = active ? "新建会议（需先结束当前会议）" : "新建会议"
  const hint = document.createElement("p")
  hint.textContent = "同一时刻只允许一场进行中的会议。"
  createTitle.append(h2, hint)
  createHead.appendChild(createTitle)
  createSection.appendChild(createHead)
  if (active) {
    const busy = document.createElement("p")
    busy.className = "settings-status tone-warn"
    busy.textContent = "当前有会议进行中；请先停止或等待其结束，再创建新会议。"
    createSection.appendChild(busy)
  }
  createSection.appendChild(buildCreateForm(app, snapshot))
  side.appendChild(createSection)

  layout.appendChild(side)
  container.appendChild(layout)

  container.appendChild(buildHistory(app, meetings, selected?.id ?? null, snapshot.serverIdentity))

  const foot = document.createElement("p")
  foot.className = "flow-footnote"
  foot.textContent =
    "会议通过各 CLI 的非交互调用轮流发言，参与者之间以完整发言记录互相通信；单个参与者失败不会中断会议，会记录失败并继续。纪要不含未出现的编造内容。"
  container.appendChild(foot)
}
