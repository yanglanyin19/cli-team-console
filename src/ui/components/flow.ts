import type { FlowProjection, ProviderConfig, TeamSnapshot, TeamTask } from "../../shared/types.js"
import { legacyStatusRank, selectFlowProjection } from "../../shared/flow-projection.js"
import { CYCLIC_LANE, IMPLICIT_ROOT_LANE } from "../../shared/task-dag.js"
import {
  FLOW_CANVAS_DEFAULT_NODE_HEIGHT,
  FLOW_CANVAS_NODE_OVERHANG,
  FLOW_CANVAS_NODE_WIDTH,
  clampFlowScale,
  defaultViewport,
  fitViewport,
  flowCanvasEdgePath,
  layoutFlowCanvas,
  nearestNodeInDirection,
  normalizeViewport,
  panIntoView,
  panViewport,
  placementInViewport,
  viewportTransform,
  zoomViewportAt,
  type FlowCanvasLaneInput,
  type FlowCanvasLayout,
  type FlowViewport,
} from "../../shared/flow-canvas.js"

/** Lane prefix used by the legacy status projection (`status:<status>`). */
const LEGACY_LANE_PREFIX = "status:"
import type { App } from "../app.js"
import { el, icon } from "../dom.js"
import { isTaskActive, sessionScope, taskForProvider } from "../model.js"
import { PHASE_STEPS, STATUS_META, phaseIndex } from "../status.js"
import {
  cliErrorNote,
  emptyState,
  latestCliError,
  modelLabel,
  modeLabel,
  providerAvatar,
  statusPill,
} from "./shared.js"
import { approvalRiskBadge, renderTaskApproval } from "./task-session.js"

interface FlowRun {
  id: string
  title: string
  tasks: TeamTask[]
  createdAt: string
  lanes: FlowLane[]
}

interface FlowLane {
  id: string
  label: string
  hint: string
  tasks: TeamTask[]
}

function taskPercent(task: TeamTask): number {
  if (task.status === "succeeded" || task.status === "failed" || task.status === "cancelled" || task.status === "interrupted" || task.status === "blocked_by_upstream") return 100
  if (task.status === "queued") return 0
  const index = phaseIndex(task)
  return Math.max(4, Math.round(((index + 1) / PHASE_STEPS.length) * 100))
}

function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s"
  const totalSeconds = Math.floor(ms / 1000)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${hours}h${minutes.toString().padStart(2, "0")}m`
  if (minutes > 0) return `${minutes}m${seconds.toString().padStart(2, "0")}s`
  return `${seconds}s`
}

function elapsed(task: TeamTask): string {
  const started = task.startedAt ? new Date(task.startedAt).getTime() : NaN
  if (!Number.isFinite(started)) return "未启动"
  const stopped = task.finishedAt ? new Date(task.finishedAt).getTime() : Date.now()
  return fmtDuration((Number.isFinite(stopped) ? stopped : Date.now()) - started)
}

function snapshotForNode(app: App): TeamSnapshot {
  return app.snapshot as TeamSnapshot
}

function buildExecutionIndicator(snapshot: TeamSnapshot, tasks: TeamTask[]): HTMLElement {
  const mode = executionMode(snapshot, tasks)
  const scheduler = snapshot.scheduler
  const node = document.createElement("div")
  node.className = `flow-exec-mode is-${mode.tone}`
  node.dataset.execMode = mode.tone
  node.setAttribute("role", "status")
  node.title = "由配置 maxParallel、当前运行/排队数与同目录互斥实时推导"
  const dot = document.createElement("i")
  dot.className = "flow-exec-dot"
  const text = document.createElement("span")
  text.className = "flow-exec-text is-tabular"
  text.textContent = mode.text
  node.append(dot, text)
  if (scheduler?.readOnlyMode) {
    // 只读模式：调度器拒绝一切写入派发，这里给出常驻醒目标签。
    const readonlyTag = document.createElement("span")
    readonlyTag.className = "flow-chip is-readonly"
    readonlyTag.dataset.readonlyMode = "true"
    readonlyTag.setAttribute("role", "alert")
    readonlyTag.textContent = "只读模式"
    readonlyTag.title = scheduler.readOnlyReason ?? "只读模式下不派发写入任务"
    node.appendChild(readonlyTag)
  }
  return node
}

function cwdSerialDetected(tasks: TeamTask[], max: number): boolean {
  if (max <= 1) return false
  const now = Date.now()
  const groups = new Map<string, TeamTask[]>()
  for (const task of tasks) {
    if (!task.startedAt) continue
    const key = task.cwd.toLowerCase()
    const list = groups.get(key) ?? []
    list.push(task)
    groups.set(key, list)
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue
    const sorted = [...group].sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""))
    let overlaps = false
    for (let index = 1; index < sorted.length; index += 1) {
      const previousEnd = sorted[index - 1].finishedAt ? new Date(sorted[index - 1].finishedAt as string).getTime() : now
      const started = new Date(sorted[index].startedAt as string).getTime()
      if (Number.isFinite(previousEnd) && Number.isFinite(started) && started < previousEnd) {
        overlaps = true
        break
      }
    }
    if (overlaps) continue
    for (let index = 1; index < sorted.length; index += 1) {
      const previousEnd = sorted[index - 1].finishedAt
      if (!previousEnd) continue
      if (new Date(sorted[index].createdAt).getTime() < new Date(previousEnd).getTime()) return true
    }
  }
  return false
}

function executionMode(snapshot: TeamSnapshot, tasks: TeamTask[]): { text: string; tone: string } {
  const scheduler = snapshot.scheduler
  const max = Math.max(1, Math.min(32, scheduler?.maxParallel ?? snapshot.config.maxParallel ?? 1))
  const running = scheduler?.runningCount ?? tasks.filter((task) => task.status === "running" || task.status === "waiting_approval").length
  const queued = scheduler?.queuedCount ?? tasks.filter((task) => task.status === "queued").length
  const perMax = Math.max(1, Math.min(16, scheduler?.maxParallelPerProvider ?? 2))
  const per = running > 0 ? ` · 单CLI ${perMax}` : ""
  if (running === 0 && queued === 0) {
    const finished = tasks.length > 0 && tasks.every((task) => task.status === "succeeded" || task.status === "failed" || task.status === "cancelled" || task.status === "interrupted")
    return { text: `${finished ? "已结束" : "空闲"} · 上限 ${max}`, tone: "idle" }
  }
  if (max <= 1) return { text: `串行 · 上限 1${per}${queued ? ` · ${queued} 个排队` : ""}`, tone: "serial" }
  if ((scheduler?.cwdBlockedQueued ?? 0) > 0 || cwdSerialDetected(tasks, max)) {
    return { text: `实际串行（同目录互斥）${per}${queued ? ` · ${queued} 个排队` : ""}`, tone: "cwd" }
  }
  if (running === 0 && queued > 0) return { text: `等待执行 · ${queued} 个排队`, tone: "waiting" }
  if (running <= 1 && queued > 0) return { text: `并行派发 · 当前 ${running} 个执行中${per} · ${queued} 个排队`, tone: "parallel" }
  return { text: `并行 · 上限 ${max} · 当前 ${running} 个执行中${per}`, tone: "parallel" }
}

function executionBadge(snapshot: TeamSnapshot, task: TeamTask): { text: string; tone: string } | null {
  const scheduler = snapshot.scheduler
  const max = Math.max(1, Math.min(32, scheduler?.maxParallel ?? snapshot.config.maxParallel ?? 1))
  if (task.status === "running" || task.status === "waiting_approval") {
    return max > 1 ? { text: "并行中", tone: "parallel" } : { text: "串行执行", tone: "serial" }
  }
  if (task.status === "queued") {
    const sameCwdRunning = (scheduler?.activeCwds ?? []).some((cwd) => cwd.toLowerCase() === task.cwd.toLowerCase())
    return max <= 1 || sameCwdRunning ? { text: "排队（等待前序）", tone: "waiting" } : { text: "排队", tone: "waiting" }
  }
  return null
}

function buildLegend(): HTMLElement {
  const legend = document.createElement("div")
  legend.className = "flow-legend"
  legend.setAttribute("aria-label", "任务状态图例")
  const items: Array<[TeamTask["status"], string]> = [
    ["running", "执行中"],
    ["waiting_approval", "等授权"],
    ["queued", "排队"],
    ["succeeded", "已完成"],
    ["failed", "失败"],
  ]
  for (const [status, label] of items) {
    const item = document.createElement("span")
    item.className = `flow-legend-item tone-${STATUS_META[status].tone}`
    const dot = document.createElement("i")
    dot.className = "flow-legend-dot"
    item.append(dot, document.createTextNode(label))
    legend.appendChild(item)
  }
  return legend
}

function laneMeta(laneId: string): { label: string; hint: string } {
  if (laneId === IMPLICIT_ROOT_LANE) {
    return {
      label: "无显式依赖",
      hint: "这些任务没有 dependsOn：历史任务或独立派发，插件不会按状态排序为它们伪造因果连线。",
    }
  }
  if (laneId === CYCLIC_LANE) {
    return {
      label: "依赖成环（未分层）",
      hint: "这些任务的依赖无法分层，仅作诊断展示；派发时成环依赖会被服务端拒绝。",
    }
  }
  if (laneId.startsWith(LEGACY_LANE_PREFIX)) {
    const status = laneId.slice(LEGACY_LANE_PREFIX.length) as TeamTask["status"]
    return {
      label: STATUS_META[status]?.label ?? status,
      hint: "旧读投影（flow.dataSource 已关闭）：按状态分组排序，不表达任何依赖因果；写路径与增量字段不受影响。",
    }
  }
  const layer = Number.parseInt(laneId.replace("layer:", ""), 10)
  return {
    label: `第 ${(Number.isFinite(layer) ? layer : 0) + 1} 层`,
    hint: "按 dependsOn 拓扑分层：同层任务之间没有互相依赖。",
  }
}

function laneRank(laneId: string): number {
  if (laneId === IMPLICIT_ROOT_LANE) return -1
  if (laneId === CYCLIC_LANE) return Number.MAX_SAFE_INTEGER
  if (laneId.startsWith(LEGACY_LANE_PREFIX)) {
    return 1000 + legacyStatusRank(laneId.slice(LEGACY_LANE_PREFIX.length) as TeamTask["status"])
  }
  const layer = Number.parseInt(laneId.replace("layer:", ""), 10)
  return Number.isFinite(layer) ? layer : 0
}

function buildLanes(tasks: TeamTask[], projection: FlowProjection): FlowLane[] {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const lanes = new Map<string, FlowLane>()
  for (const item of projection.nodes) {
    const task = byId.get(item.taskId)
    if (!task) continue
    const meta = laneMeta(item.lane)
    const lane = lanes.get(item.lane) ?? { id: item.lane, label: meta.label, hint: meta.hint, tasks: [] }
    lane.tasks.push(task)
    lanes.set(item.lane, lane)
  }
  return [...lanes.values()].sort((a, b) => laneRank(a.id) - laneRank(b.id))
}

function buildRoot(run: FlowRun, active: number, waiting: number): HTMLElement {
  const root = document.createElement("article")
  root.className = `flow-root${active > 0 ? " is-live" : ""}`
  const mark = document.createElement("span")
  mark.className = "flow-root-mark"
  mark.style.animation = "none"
  mark.appendChild(icon("sparkle", 18))
  const copy = document.createElement("div")
  copy.className = "flow-root-copy"
  const eyebrow = document.createElement("span")
  eyebrow.className = "eyebrow"
  eyebrow.textContent = "主控 AGENT"
  const title = document.createElement("h2")
  title.textContent = run.title
  title.title = run.title
  const meta = document.createElement("p")
  meta.className = "is-tabular"
  const providers = new Set(run.tasks.map((task) => task.providerId)).size
  meta.textContent = `主控 → ${providers} 个 CLI · ${run.tasks.length} 个任务${active ? ` · ${active} 个子任务运行中` : ""}${waiting ? ` · ${waiting} 个等待授权` : ""}`
  copy.append(eyebrow, title, meta)
  root.append(mark, copy)
  const state = document.createElement("span")
  state.className = `flow-root-state${waiting ? " is-waiting" : active ? " is-running" : ""}`
  state.textContent = waiting ? "等待授权" : active ? "派发中" : "已结束"
  root.appendChild(state)
  return root
}

function taskSignal(task: TeamTask): string {
  const explicit = task.error || task.result
  if (explicit) return explicit.replace(/\s+/g, " ").trim()
  for (let index = task.events.length - 1; index >= 0; index -= 1) {
    const event = task.events[index]
    if (event.role !== "assistant" && event.type !== "error" && event.type !== "result") continue
    const text = event.text.replace(/\s+/g, " ").trim()
    if (text) return text
  }
  return ""
}

function instanceNumberFor(app: App, task: TeamTask): number | null {
  const own = task.instanceNumber
  if (typeof own === "number" && Number.isInteger(own) && own > 0) return own
  // 旧快照没有 instanceNumber：同 Provider 多实例时按创建时间派生，绝不复用画布位置。
  const peers = snapshotForNode(app).tasks.filter((item) => item.providerId === task.providerId)
  if (peers.length < 2) return null
  const ordered = [...peers].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
  const index = ordered.findIndex((item) => item.id === task.id)
  return index >= 0 ? index + 1 : null
}

function buildNode(app: App, task: TeamTask, provider: ProviderConfig | undefined, selected: boolean): HTMLElement {
  const meta = STATUS_META[task.status]
  const node = document.createElement("article")
  node.className = `flow-node tone-${meta.tone}${selected ? " is-selected" : ""}`
  node.dataset.taskId = task.id
  node.dataset.providerId = task.providerId
  node.dataset.focusKey = `flow-task-${task.id}`
  if (provider) node.style.setProperty("--flow-accent", provider.color)

  const avatar = document.createElement("span")
  avatar.className = "flow-node-avatar"
  avatar.appendChild(providerAvatar(app, provider, 42))
  const live = document.createElement("i")
  live.className = "flow-node-live"
  live.style.animation = "none"
  live.setAttribute("aria-hidden", "true")
  avatar.appendChild(live)
  node.appendChild(avatar)

  const head = document.createElement("div")
  head.className = "flow-node-head"
  const identity = document.createElement("div")
  identity.className = "flow-node-identity"
  const name = document.createElement("strong")
  name.textContent = provider?.name || task.providerName || task.providerId
  const cli = document.createElement("span")
  cli.className = "mono"
  cli.textContent = task.providerId
  identity.append(name, cli)
  head.append(identity, statusPill(task))
  // 独立实例号：同一 CLI 的并发实例各占一卡，编号来自任务字段而非画布位置。
  const instanceNumber = instanceNumberFor(app, task)
  if (instanceNumber) {
    const tag = document.createElement("span")
    tag.className = "flow-instance-tag is-tabular"
    tag.dataset.instanceNumber = String(instanceNumber)
    tag.textContent = `#${instanceNumber}`
    tag.title = `instanceNumber: ${instanceNumber}`
    head.insertBefore(tag, head.children[1] ?? null)
  }
  const exec = executionBadge(snapshotForNode(app), task)
  if (exec) {
    const badge = document.createElement("span")
    badge.className = `flow-node-exec is-${exec.tone}`
    badge.textContent = exec.text
    head.appendChild(badge)
  }
  node.appendChild(head)

  const chips = document.createElement("div")
  chips.className = "flow-node-meta"
  const model = document.createElement("span")
  model.className = "flow-chip"
  model.appendChild(icon("cpu", 10))
  model.appendChild(document.createTextNode(modelLabel(task, provider)))
  model.title = model.textContent
  const mode = document.createElement("span")
  mode.className = "flow-chip"
  mode.textContent = modeLabel(task)
  const time = document.createElement("span")
  time.className = "flow-chip is-tabular"
  time.dataset.flowElapsed = "true"
  time.appendChild(icon("clock", 10))
  time.appendChild(document.createTextNode(elapsed(task)))
  chips.append(model, mode, time)

  const execMode = document.createElement("span")
  execMode.className = "flow-chip"
  execMode.textContent = task.executionMode === "serial" ? "串行" : task.executionMode === "parallel" ? "并行" : "独立"
  execMode.title = `executionMode: ${task.executionMode}`
  chips.appendChild(execMode)

  const attempt = document.createElement("span")
  attempt.className = "flow-chip is-tabular"
  attempt.textContent = `第 ${task.attempt} 次尝试`
  attempt.title = `attempt: ${task.attempt}`
  chips.appendChild(attempt)

  // Frozen member facts of the dispatch: later member edits never rewrite them.
  // With `team.memberView` off the UI falls back to the plain provider view.
  if (task.memberSnapshot && app.features.memberView) {
    const member = document.createElement("span")
    member.className = "flow-chip is-member"
    member.textContent = `成员 ${task.memberSnapshot.displayName} · ${task.memberSnapshot.role}`
    member.title = `memberId: ${task.memberSnapshot.memberId} · contextScope: ${task.memberSnapshot.contextScope}`
    chips.appendChild(member)
  }

  if (task.dependsOn.length) {
    const deps = document.createElement("span")
    deps.className = "flow-chip is-tabular"
    deps.appendChild(icon("branch", 10))
    deps.appendChild(document.createTextNode(`依赖 ${task.dependsOn.length}`))
    deps.title = `dependsOn: ${task.dependsOn.join(", ")}`
    chips.appendChild(deps)
  } else {
    const implicit = document.createElement("span")
    implicit.className = "flow-chip is-implicit"
    implicit.textContent = "无显式依赖"
    chips.appendChild(implicit)
  }
  node.appendChild(chips)

  const title = document.createElement("h3")
  title.className = "flow-node-title"
  title.textContent = task.title
  title.title = task.title
  title.tabIndex = 0
  title.addEventListener("click", (event) => {
    event.stopPropagation()
    app.openTaskSession(task.id)
  })
  title.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault()
      app.openTaskSession(task.id)
    }
  })
  node.appendChild(title)

  const percent = taskPercent(task)
  const progress = document.createElement("div")
  progress.className = "flow-progress"
  const track = document.createElement("div")
  track.className = "flow-progress-track"
  const fill = document.createElement("i")
  fill.style.width = `${percent}%`
  track.appendChild(fill)
  const percentLabel = document.createElement("strong")
  percentLabel.className = "is-tabular"
  percentLabel.textContent = `${percent}%`
  progress.append(track, percentLabel)
  node.appendChild(progress)

  const signalText = taskSignal(task)
  if (signalText) {
    const signal = document.createElement("div")
    signal.className = "flow-node-event"
    signal.textContent = signalText.length > 180 ? `${signalText.slice(0, 179)}…` : signalText
    signal.title = signalText
    node.appendChild(signal)
  }
  const reason = cliErrorNote(latestCliError(task), "flow-node-reason")
  if (reason) node.appendChild(reason)

  if (task.blockedByUpstream?.length) {
    const blocked = document.createElement("p")
    blocked.className = "flow-node-blocked"
    blocked.setAttribute("role", "alert")
    blocked.textContent = `blocked_by_upstream：${task.blockedByUpstream.join(", ")}`
    blocked.title = task.error ?? blocked.textContent
    node.appendChild(blocked)
  }

  // 交叉修改预警：其它实例已改动本任务作用域内的文件，派发前提示覆盖风险。
  const crossModified = (task as { crossModifiedFiles?: string[] }).crossModifiedFiles
  if (crossModified?.length) {
    const names = crossModified.slice(0, 3).map((file) => file.split(/[\\/]/).pop() || file)
    const warn = document.createElement("p")
    warn.className = "flow-node-cross"
    warn.dataset.crossModified = "true"
    warn.setAttribute("role", "alert")
    warn.textContent = `交叉修改 ${names.join("、")}${crossModified.length > 3 ? ` 等 ${crossModified.length} 个文件` : ""}`
    warn.title = crossModified.join("\n")
    node.appendChild(warn)
  }

  const approval = renderTaskApproval(app, task)
  if (approval) node.appendChild(approval)

  const footer = document.createElement("div")
  footer.className = "flow-node-footer"
  const actions = document.createElement("div")
  actions.className = "flow-node-actions"
  const open = document.createElement("button")
  open.type = "button"
  open.className = "btn btn-quiet btn-small"
  open.setAttribute("aria-haspopup", "dialog")
  open.appendChild(icon("arrowUpRight", 11))
  open.appendChild(document.createTextNode("打开会话"))
  open.addEventListener("click", (event) => {
    event.stopPropagation()
    app.openTaskSession(task.id)
  })
  actions.appendChild(open)
  if (isTaskActive(task)) {
    const stop = document.createElement("button")
    stop.type = "button"
    stop.className = "btn btn-danger-quiet btn-small"
    stop.appendChild(icon("stop", 10))
    stop.appendChild(document.createTextNode("停止"))
    stop.addEventListener("click", (event) => {
      event.stopPropagation()
      void app.confirmCancelTask(task, stop)
    })
    actions.appendChild(stop)
  }
  footer.appendChild(actions)
  node.appendChild(footer)

  node.addEventListener("click", (event) => {
    if ((event.target as HTMLElement).closest("button, textarea, .inline-approval")) return
    app.openTaskSession(task.id)
  })
  node.setAttribute("role", "group")
  node.setAttribute("aria-label", nodeAriaLabel(task, provider, percent))
  return node
}

function nodeAriaLabel(task: TeamTask, provider: ProviderConfig | undefined, percent: number): string {
  return `${provider?.name ?? task.providerName}，${STATUS_META[task.status].label}。任务：${task.title}。进度 ${percent}%。`
}

function buildLane(app: App, lane: FlowLane, selectedTaskId: string | undefined): HTMLElement {
  const wrap = document.createElement("div")
  wrap.className = `flow-lane${lane.id === IMPLICIT_ROOT_LANE ? " is-implicit" : ""}`
  wrap.dataset.lane = lane.id
  const head = document.createElement("div")
  head.className = "flow-lane-head"
  const title = document.createElement("h3")
  title.textContent = lane.label
  const hint = document.createElement("p")
  hint.textContent = lane.hint
  head.append(title, hint)
  wrap.appendChild(head)
  const grid = document.createElement("div")
  grid.className = lane.tasks.length === 1 ? "flow-grid is-single" : "flow-grid"
  for (const task of lane.tasks) {
    grid.appendChild(
      buildNode(
        app,
        task,
        app.providers.find((provider) => provider.id === task.providerId),
        task.id === selectedTaskId,
      ),
    )
  }
  wrap.appendChild(grid)
  return wrap
}

function buildRun(app: App, run: FlowRun, selectedTaskId: string | undefined): HTMLElement {
  const section = document.createElement("section")
  section.className = "flow-run"
  const active = run.tasks.filter((task) => task.status === "running").length
  const waiting = run.tasks.filter((task) => task.status === "waiting_approval").length
  section.appendChild(buildRoot(run, active, waiting))
  const connector = document.createElement("div")
  connector.className = "flow-connector"
  connector.setAttribute("aria-hidden", "true")
  connector.append(document.createElement("i"), document.createElement("i"))
  section.appendChild(connector)
  for (const lane of run.lanes) {
    section.appendChild(buildLane(app, lane, selectedTaskId))
  }
  return section
}

function buildProviderStrip(app: App, tasks: TeamTask[]): HTMLElement {
  const strip = document.createElement("section")
  strip.className = "flow-providers"
  strip.setAttribute("aria-label", "CLI 待命状态")
  const head = document.createElement("div")
  head.className = "flow-providers-head"
  const title = document.createElement("h2")
  title.textContent = "CLI 状态"
  const hint = document.createElement("span")
  hint.textContent = "点击查看任务或设置"
  head.append(title, hint)
  strip.appendChild(head)
  const list = document.createElement("div")
  list.className = "flow-provider-list"
  for (const provider of app.providers) {
    const task = taskForProvider(tasks, provider.id)
    const chip = document.createElement("button")
    chip.type = "button"
    chip.className = "flow-provider"
    chip.style.setProperty("--provider-color", provider.color)
    chip.appendChild(providerAvatar(app, provider, 28))
    const text = document.createElement("span")
    text.className = "flow-provider-text"
    const name = document.createElement("strong")
    name.textContent = provider.name
    const state = document.createElement("span")
    const active = task && isTaskActive(task)
    if (!provider.enabled) state.textContent = "已停用"
    else if (task?.status === "running") state.textContent = "工作中"
    else if (task?.status === "waiting_approval") state.textContent = "等授权"
    else if (task?.status === "queued") state.textContent = "排队"
    else state.textContent = "空闲 · 摸鱼"
    text.append(name, state)
    chip.appendChild(text)
    chip.dataset.providerId = provider.id
    chip.addEventListener("click", () => {
      if (task && (active || task.status === "succeeded" || task.status === "failed")) app.openTaskSession(task.id)
      else app.openProviderSettings(provider.id)
    })
    list.appendChild(chip)
  }
  strip.appendChild(list)
  return strip
}

/* ------------------------------------------------------------------ *
 * 3b: lightweight native canvas (SVG edges + DOM transform node layer)
 * ------------------------------------------------------------------ */

const SVG_NS = "http://www.w3.org/2000/svg"
const ZOOM_KEY_FACTOR = 1.2
const PAN_KEY_STEP = 80
const DRAG_THRESHOLD = 4

export interface FlowCanvasController {
  /** Toolbar + viewport wrapper; re-attached to the view on every render. */
  root: HTMLElement
  viewport: HTMLElement
  stage: HTMLElement
  edges: SVGSVGElement
  laneLayer: HTMLElement
  nodeLayer: HTMLElement
  scaleLabel: HTMLElement
  /** Node elements keyed by stable taskId: patched, never rebuilt wholesale. */
  nodes: Map<string, HTMLElement>
  paths: Map<string, SVGPathElement>
  laneLabels: Map<string, HTMLElement>
  layout: FlowCanvasLayout | null
  /** Measured node sizes keyed by taskId, invalidated by the node signature. */
  nodeSizes: Map<string, { signature: string; width: number; height: number }>
  /** Layout key of the most recent relayout; skips redundant work when unchanged. */
  lastLayoutKey: string
}

function canvasButton(label: string, text: string, action: string): HTMLButtonElement {
  const button = document.createElement("button")
  button.type = "button"
  button.className = "btn btn-quiet btn-small"
  button.textContent = text
  button.title = label
  button.setAttribute("aria-label", label)
  button.dataset.canvasAction = action
  return button
}

function createFlowCanvas(app: App): FlowCanvasController {
  const root = el("div", "flow-canvas-wrap")

  const toolbar = el("div", "flow-canvas-toolbar")
  toolbar.setAttribute("role", "toolbar")
  toolbar.setAttribute("aria-label", "画布视图控制")
  const scaleLabel = el("span", "flow-canvas-scale is-tabular")
  scaleLabel.dataset.canvasScale = "true"
  scaleLabel.setAttribute("role", "status")
  const hint = el("span", "flow-canvas-hint")
  hint.textContent = "滚轮缩放 · 拖拽平移 · 方向键移动焦点 · + / - 缩放 · 0 重置 · f 适配"
  toolbar.append(
    canvasButton("放大画布", "放大", "zoom-in"),
    canvasButton("缩小画布", "缩小", "zoom-out"),
    canvasButton("适配视图", "适配视图", "fit"),
    canvasButton("重置视图", "重置", "reset"),
    scaleLabel,
    hint,
  )

  const viewport = el("div", "flow-canvas")
  viewport.tabIndex = 0
  viewport.dataset.focusKey = "flow-canvas"
  viewport.setAttribute("role", "group")
  viewport.setAttribute(
    "aria-label",
    "任务流程画布：滚轮缩放，拖拽平移，方向键在节点之间移动焦点，加号与减号缩放，0 重置，f 适配视图。",
  )
  const stage = el("div", "flow-canvas-stage")
  const edges = document.createElementNS(SVG_NS, "svg")
  edges.setAttribute("class", "flow-canvas-edges")
  edges.setAttribute("aria-hidden", "true")
  edges.setAttribute("focusable", "false")
  const laneLayer = el("div", "flow-canvas-lanes")
  const nodeLayer = el("div", "flow-canvas-nodes")
  stage.append(edges, laneLayer, nodeLayer)
  viewport.appendChild(stage)
  root.append(toolbar, viewport)

  const canvas: FlowCanvasController = {
    root,
    viewport,
    stage,
    edges,
    laneLayer,
    nodeLayer,
    scaleLabel,
    nodes: new Map(),
    paths: new Map(),
    laneLabels: new Map(),
    layout: null,
    nodeSizes: new Map(),
    lastLayoutKey: "",
  }
  attachCanvasEvents(app, canvas)
  return canvas
}

export function ensureFlowCanvas(app: App): FlowCanvasController {
  if (!app.flowCanvas) app.flowCanvas = createFlowCanvas(app)
  return app.flowCanvas
}

function storeViewport(app: App, next: FlowViewport): void {
  const viewport = normalizeViewport(next)
  app.flowViewport.x = viewport.x
  app.flowViewport.y = viewport.y
  app.flowViewport.scale = viewport.scale
  app.flowViewport.userAdjusted = viewport.userAdjusted
}

function paintViewport(app: App, canvas: FlowCanvasController): void {
  const viewport = app.flowViewport
  canvas.stage.style.transform = viewportTransform(viewport)
  canvas.viewport.dataset.scale = String(Math.round(viewport.scale * 1000) / 1000)
  canvas.viewport.dataset.viewportX = String(Math.round(viewport.x))
  canvas.viewport.dataset.viewportY = String(Math.round(viewport.y))
  canvas.viewport.dataset.userAdjusted = String(viewport.userAdjusted)
  canvas.scaleLabel.textContent = `${Math.round(viewport.scale * 100)}%`
}

function applyViewport(app: App, canvas: FlowCanvasController, next: FlowViewport): void {
  storeViewport(app, next)
  paintViewport(app, canvas)
}

function viewSize(canvas: FlowCanvasController): { width: number; height: number } {
  const rect = canvas.viewport.getBoundingClientRect()
  return {
    width: rect.width || canvas.viewport.clientWidth,
    height: rect.height || canvas.viewport.clientHeight,
  }
}

function fitCanvas(app: App, canvas: FlowCanvasController, userAdjusted: boolean): void {
  const layout = canvas.layout
  if (!layout) return
  const { width, height } = viewSize(canvas)
  if (!width || !height) {
    paintViewport(app, canvas)
    return
  }
  const fitted = fitViewport(layout.width, layout.height, width, height)
  applyViewport(app, canvas, { ...fitted, userAdjusted })
}

function zoomAtCenter(app: App, canvas: FlowCanvasController, factor: number): void {
  const { width, height } = viewSize(canvas)
  applyViewport(app, canvas, zoomViewportAt(app.flowViewport, factor, width / 2, height / 2))
}

function focusNodeInDirection(
  app: App,
  canvas: FlowCanvasController,
  fromTaskId: string,
  key: string,
): void {
  const layout = canvas.layout
  if (!layout) return
  const direction = key === "ArrowLeft" ? "left" : key === "ArrowRight" ? "right" : key === "ArrowUp" ? "up" : "down"
  const nextId = nearestNodeInDirection(layout.placements, fromTaskId, direction)
  if (!nextId) return
  const node = canvas.nodes.get(nextId)
  if (!node) return
  app.flowFocusTaskId = nextId
  node.focus({ preventScroll: true })
  const placement = layout.placements.find((item) => item.taskId === nextId)
  if (!placement) return
  const { width, height } = viewSize(canvas)
  if (!width || !height) return
  const box = placementInViewport(
    {
      x: placement.x,
      y: placement.y - FLOW_CANVAS_NODE_OVERHANG,
      width: placement.width,
      height: placement.height + FLOW_CANVAS_NODE_OVERHANG,
    },
    app.flowViewport,
  )
  applyViewport(app, canvas, panIntoView(app.flowViewport, box, width, height))
}

function attachCanvasEvents(app: App, canvas: FlowCanvasController): void {
  const view = canvas.viewport
  const pointers = new Map<number, { x: number; y: number }>()
  let drag: { pointerId: number; startX: number; startY: number; originX: number; originY: number; moved: boolean } | null = null
  let pinch: { distance: number; scale: number } | null = null
  let suppressClick = false

  view.addEventListener(
    "wheel",
    (event: WheelEvent) => {
      // The canvas owns the gesture: never let it scroll the page underneath.
      event.preventDefault()
      const rect = view.getBoundingClientRect()
      const anchorX = event.clientX - rect.left
      const anchorY = event.clientY - rect.top
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height || 1 : 1
      const deltaX = event.deltaX * unit
      const deltaY = event.deltaY * unit
      // Trackpad two-finger horizontal swipe pans; every other wheel zooms.
      if (!event.ctrlKey && Math.abs(deltaX) > Math.abs(deltaY) * 1.2 && deltaX !== 0) {
        applyViewport(app, canvas, panViewport(app.flowViewport, -deltaX, 0))
        return
      }
      const sensitivity = event.ctrlKey ? 0.01 : 0.0015
      const factor = Math.min(4, Math.max(0.25, Math.exp(-deltaY * sensitivity)))
      applyViewport(app, canvas, zoomViewportAt(app.flowViewport, factor, anchorX, anchorY))
    },
    { passive: false },
  )

  view.addEventListener("pointerdown", (event: PointerEvent) => {
    if (event.button !== 0) return
    const target = event.target instanceof HTMLElement ? event.target : null
    if (target?.closest("button, textarea, input, select, a, .inline-approval")) return
    suppressClick = false
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    try {
      view.setPointerCapture(event.pointerId)
    } catch {
      /* synthetic pointer: capture is unavailable, listeners still fire */
    }
    app.flowCanvasInteracting = true
    if (pointers.size >= 2) {
      const [first, second] = [...pointers.values()]
      pinch = {
        distance: Math.max(1, Math.hypot(first.x - second.x, first.y - second.y)),
        scale: app.flowViewport.scale,
      }
      drag = null
      return
    }
    drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: app.flowViewport.x,
      originY: app.flowViewport.y,
      moved: false,
    }
    view.classList.add("is-panning")
  })

  view.addEventListener("pointermove", (event: PointerEvent) => {
    if (!pointers.has(event.pointerId)) return
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (pinch && pointers.size >= 2) {
      const [first, second] = [...pointers.values()]
      const distance = Math.max(1, Math.hypot(first.x - second.x, first.y - second.y))
      const rect = view.getBoundingClientRect()
      const anchorX = (first.x + second.x) / 2 - rect.left
      const anchorY = (first.y + second.y) / 2 - rect.top
      const base = { ...app.flowViewport, scale: pinch.scale }
      const factor = clampFlowScale((pinch.scale * distance) / pinch.distance) / pinch.scale
      applyViewport(app, canvas, zoomViewportAt(base, factor, anchorX, anchorY))
      return
    }
    if (!drag || drag.pointerId !== event.pointerId) return
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return
    drag.moved = true
    applyViewport(app, canvas, {
      x: drag.originX + dx,
      y: drag.originY + dy,
      scale: app.flowViewport.scale,
      userAdjusted: true,
    })
  })

  const endPointer = (event: PointerEvent): void => {
    pointers.delete(event.pointerId)
    try {
      view.releasePointerCapture(event.pointerId)
    } catch {
      /* never captured */
    }
    if (pointers.size < 2) pinch = null
    if (drag && drag.pointerId === event.pointerId) {
      if (drag.moved) suppressClick = true
      drag = null
      view.classList.remove("is-panning")
    }
    if (pointers.size === 0) app.flowCanvasInteracting = false
  }
  view.addEventListener("pointerup", endPointer)
  view.addEventListener("pointercancel", endPointer)

  // A completed pan must not also open the session of the card under the pointer.
  view.addEventListener(
    "click",
    (event: MouseEvent) => {
      if (!suppressClick) return
      suppressClick = false
      event.stopPropagation()
      event.preventDefault()
    },
    true,
  )

  view.addEventListener("keydown", (event: KeyboardEvent) => {
    const target = event.target instanceof HTMLElement ? event.target : null
    if (target?.closest("textarea, input, select")) return
    const node = target?.closest<HTMLElement>(".flow-node") ?? null
    const key = event.key
    if (key === "ArrowLeft" || key === "ArrowRight" || key === "ArrowUp" || key === "ArrowDown") {
      event.preventDefault()
      if (node?.dataset.taskId) {
        focusNodeInDirection(app, canvas, node.dataset.taskId, key)
        return
      }
      const step = event.shiftKey ? PAN_KEY_STEP * 3 : PAN_KEY_STEP
      const dx = key === "ArrowLeft" ? step : key === "ArrowRight" ? -step : 0
      const dy = key === "ArrowUp" ? step : key === "ArrowDown" ? -step : 0
      applyViewport(app, canvas, panViewport(app.flowViewport, dx, dy))
      return
    }
    if (key === "+" || key === "=") {
      event.preventDefault()
      zoomAtCenter(app, canvas, ZOOM_KEY_FACTOR)
      return
    }
    if (key === "-" || key === "_") {
      event.preventDefault()
      zoomAtCenter(app, canvas, 1 / ZOOM_KEY_FACTOR)
      return
    }
    if (key === "0") {
      event.preventDefault()
      applyViewport(app, canvas, defaultViewport())
      return
    }
    if (key === "f" || key === "F" || key === "Home") {
      event.preventDefault()
      fitCanvas(app, canvas, true)
    }
  })

  view.addEventListener("focusin", (event: FocusEvent) => {
    const target = event.target instanceof HTMLElement ? event.target : null
    const node = target?.closest<HTMLElement>(".flow-node")
    if (node?.dataset.taskId) app.flowFocusTaskId = node.dataset.taskId
  })

  canvas.root.addEventListener("click", (event: MouseEvent) => {
    const target = event.target instanceof HTMLElement ? event.target : null
    const action = target?.closest<HTMLElement>("[data-canvas-action]")?.dataset.canvasAction
    if (!action) return
    if (action === "zoom-in") zoomAtCenter(app, canvas, ZOOM_KEY_FACTOR)
    else if (action === "zoom-out") zoomAtCenter(app, canvas, 1 / ZOOM_KEY_FACTOR)
    else if (action === "fit") fitCanvas(app, canvas, true)
    else if (action === "reset") applyViewport(app, canvas, defaultViewport())
  })
}

function approvalKey(task: TeamTask): string {
  const approval = task.approval
  if (task.status !== "waiting_approval" || !approval || approval.status !== "pending") return ""
  return `${approval.id}:${approval.status}:${approval.command ?? ""}:${approval.question}`
}

/**
 * Structural fingerprint of a node card. While it is unchanged the card keeps
 * its DOM, so a poll never interrupts a drag, a focus or a typed approval.
 */
function nodeSignature(app: App, task: TeamTask, provider: ProviderConfig | undefined): string {
  return [
    task.id,
    task.status,
    task.title,
    task.providerId,
    provider?.name ?? "",
    provider?.color ?? "",
    modelLabel(task, provider),
    task.mode,
    task.executionMode,
    task.attempt,
    task.dependsOn.join(","),
    (task.blockedByUpstream ?? []).join(","),
    task.memberSnapshot?.memberId ?? "",
    app.features.memberView ? "member" : "provider",
    executionBadge(snapshotForNode(app), task)?.text ?? "",
    taskSignal(task),
    latestCliError(task)?.rawSummary ?? "",
    task.error ?? "",
    task.result ?? "",
    approvalKey(task),
    isTaskActive(task) ? "active" : "idle",
  ].join("|")
}

function createCanvasNode(
  app: App,
  task: TeamTask,
  provider: ProviderConfig | undefined,
  selected: boolean,
): HTMLElement {
  const node = buildNode(app, task, provider, selected)
  node.classList.add("flow-canvas-node")
  node.tabIndex = 0
  // Fixed card width: the layout must not depend on shrink-to-fit measurement.
  node.style.width = `${FLOW_CANVAS_NODE_WIDTH}px`
  node.dataset.flowNode = "true"
  node.dataset.signature = nodeSignature(app, task, provider)
  node.dataset.approvalKey = approvalKey(task)
  node.addEventListener("focusin", () => {
    app.flowFocusTaskId = task.id
  })
  return node
}

/**
 * Incremental update of one card: cheap attributes are always patched, the
 * inner DOM is only rebuilt when the structural signature actually changed and
 * never while the user is typing into an approval command that is still pending.
 */
function patchCanvasNode(
  app: App,
  node: HTMLElement,
  task: TeamTask,
  provider: ProviderConfig | undefined,
  selected: boolean,
): void {
  const meta = STATUS_META[task.status]
  node.className = `flow-node flow-canvas-node tone-${meta.tone}${selected ? " is-selected" : ""}`
  node.dataset.taskId = task.id
  node.dataset.providerId = task.providerId
  node.dataset.focusKey = `flow-task-${task.id}`
  node.tabIndex = 0
  if (provider) node.style.setProperty("--flow-accent", provider.color)
  if (selected) node.setAttribute("aria-current", "true")
  else node.removeAttribute("aria-current")

  const percent = taskPercent(task)
  const fill = node.querySelector<HTMLElement>(".flow-progress-track i")
  if (fill) fill.style.width = `${percent}%`
  const percentLabel = node.querySelector<HTMLElement>(".flow-progress strong")
  if (percentLabel) percentLabel.textContent = `${percent}%`
  const elapsedChip = node.querySelector<HTMLElement>('[data-flow-elapsed="true"]')
  // Only the text node is patched so the chip keeps its icon.
  const elapsedText = elapsedChip?.lastChild
  if (elapsedText && elapsedText.nodeType === Node.TEXT_NODE) elapsedText.textContent = elapsed(task)
  node.setAttribute("aria-label", nodeAriaLabel(task, provider, percent))

  const signature = nodeSignature(app, task, provider)
  if (node.dataset.signature === signature) return
  const nextApprovalKey = approvalKey(task)
  const active = document.activeElement
  const editing =
    active instanceof HTMLElement &&
    node.contains(active) &&
    (active instanceof HTMLTextAreaElement ||
      active instanceof HTMLInputElement ||
      active instanceof HTMLSelectElement)
  // Keep the user's unsaved command text; a resolved approval always refreshes.
  if (editing && node.dataset.approvalKey === nextApprovalKey) return
  const fresh = buildNode(app, task, provider, selected)
  node.replaceChildren(...Array.from(fresh.childNodes))
  node.dataset.signature = signature
  node.dataset.approvalKey = nextApprovalKey
}

function syncLaneLabels(canvas: FlowCanvasController, layout: FlowCanvasLayout): void {
  const seen = new Set<string>()
  for (const lane of layout.lanes) {
    seen.add(lane.lane)
    let label = canvas.laneLabels.get(lane.lane)
    if (!label) {
      label = el("div", "flow-canvas-lane")
      label.dataset.lane = lane.lane
      label.append(el("strong"), el("span"))
      canvas.laneLayer.appendChild(label)
      canvas.laneLabels.set(lane.lane, label)
    }
    const title = label.firstElementChild as HTMLElement
    const hint = label.lastElementChild as HTMLElement
    if (title.textContent !== lane.label) title.textContent = lane.label
    if (hint.textContent !== lane.hint) hint.textContent = lane.hint
    label.style.left = `${lane.x}px`
    label.style.top = `${lane.y}px`
    label.classList.toggle("is-implicit", lane.lane === IMPLICIT_ROOT_LANE)
  }
  for (const [laneId, label] of canvas.laneLabels) {
    if (seen.has(laneId)) continue
    label.remove()
    canvas.laneLabels.delete(laneId)
  }
}

function syncEdges(
  canvas: FlowCanvasController,
  projection: FlowProjection,
  layout: FlowCanvasLayout,
  tasksById: Map<string, TeamTask>,
): void {
  const placements = new Map(layout.placements.map((item) => [item.taskId, item]))
  const seen = new Set<string>()
  for (const edge of projection.edges) {
    const from = placements.get(edge.from)
    const to = placements.get(edge.to)
    if (!from || !to) continue
    const key = `${edge.from}->${edge.to}`
    seen.add(key)
    let path = canvas.paths.get(key)
    if (!path) {
      path = document.createElementNS(SVG_NS, "path")
      path.dataset.edge = key
      canvas.edges.appendChild(path)
      canvas.paths.set(key, path)
    }
    path.setAttribute("d", flowCanvasEdgePath(from, to))
    const source = tasksById.get(edge.from)
    const target = tasksById.get(edge.to)
    const blocked = (target?.blockedByUpstream ?? []).includes(edge.from)
    const tone = blocked
      ? " is-blocked"
      : source?.status === "failed"
        ? " is-failed"
        : source?.status === "succeeded"
          ? " is-done"
          : ""
    path.setAttribute("class", `flow-canvas-edge${tone}`)
  }
  for (const [key, path] of canvas.paths) {
    if (seen.has(key)) continue
    path.remove()
    canvas.paths.delete(key)
  }
}

/** Patch the persistent canvas to the current projection; never rebuilds it. */
function syncCanvas(
  app: App,
  canvas: FlowCanvasController,
  run: FlowRun,
  projection: FlowProjection,
  selectedTaskId: string | undefined,
): void {
  const tasksById = new Map(run.tasks.map((task) => [task.id, task]))
  const seen = new Set<string>()
  for (const lane of run.lanes) {
    for (const task of lane.tasks) {
      seen.add(task.id)
      const provider = app.providers.find((item) => item.id === task.providerId)
      const selected = task.id === selectedTaskId
      const existing = canvas.nodes.get(task.id)
      if (existing) patchCanvasNode(app, existing, task, provider, selected)
      else {
        const node = createCanvasNode(app, task, provider, selected)
        canvas.nodes.set(task.id, node)
        canvas.nodeLayer.appendChild(node)
      }
    }
  }
  for (const [taskId, node] of canvas.nodes) {
    if (seen.has(taskId)) continue
    node.remove()
    canvas.nodes.delete(taskId)
    canvas.nodeSizes.delete(taskId)
  }

  const sizes = new Map<string, { width: number; height: number }>()
  for (const [taskId, node] of canvas.nodes) {
    const signature = node.dataset.signature ?? ""
    const cached = canvas.nodeSizes.get(taskId)
    if (!cached || cached.signature !== signature) {
      const width = node.offsetWidth || FLOW_CANVAS_NODE_WIDTH
      const height = node.offsetHeight || FLOW_CANVAS_DEFAULT_NODE_HEIGHT
      canvas.nodeSizes.set(taskId, { signature, width, height })
      sizes.set(taskId, { width, height })
    } else {
      sizes.set(taskId, { width: cached.width, height: cached.height })
    }
  }

  const lanes: FlowCanvasLaneInput[] = run.lanes.map((lane) => ({
    lane: lane.id,
    label: lane.label,
    hint: lane.hint,
    taskIds: lane.tasks.map((task) => task.id),
  }))

  // Layout key: lane structure + each task's measured size. An unchanged key
  // means the geometry is still valid, so relayout and geometry writes can be
  // skipped on this poll; edges are always refreshed because they are cheap.
  const layoutKey = run.lanes
    .map((lane) => {
      const parts = lane.tasks
        .map((task) => {
          const size = sizes.get(task.id)
          const width = size?.width ?? FLOW_CANVAS_NODE_WIDTH
          const height = size?.height ?? FLOW_CANVAS_DEFAULT_NODE_HEIGHT
          return `${task.id}:${width}x${height}`
        })
        .join(",")
      return `${lane.id}[${parts}]`
    })
    .join("|")

  const canReuseLayout =
    canvas.layout !== null &&
    canvas.lastLayoutKey === layoutKey &&
    canvas.layout.placements.every((placement) => canvas.nodes.has(placement.taskId))

  let layout: FlowCanvasLayout
  if (canReuseLayout && canvas.layout) {
    layout = canvas.layout
  } else {
    layout = layoutFlowCanvas(lanes, sizes)
    canvas.layout = layout
    canvas.lastLayoutKey = layoutKey
    for (const placement of layout.placements) {
      const node = canvas.nodes.get(placement.taskId)
      if (!node) continue
      node.style.left = `${placement.x}px`
      node.style.top = `${placement.y}px`
      node.style.width = `${placement.width}px`
      node.dataset.lane = placement.lane
      node.dataset.canvasIndex = String(placement.index)
    }
    syncLaneLabels(canvas, layout)
  }
  syncEdges(canvas, projection, layout, tasksById)

  canvas.stage.style.width = `${layout.width}px`
  canvas.stage.style.height = `${layout.height}px`
  canvas.edges.setAttribute("width", String(layout.width))
  canvas.edges.setAttribute("height", String(layout.height))
  canvas.viewport.dataset.nodeCount = String(canvas.nodes.size)
  canvas.viewport.dataset.canvasReady = "true"

  // An untouched viewport keeps following the content; a viewport the user
  // moved is restored as-is and never re-fitted behind their back.
  if (app.flowViewport.userAdjusted) paintViewport(app, canvas)
  else fitCanvas(app, canvas, false)
}

function buildCanvasRun(app: App, run: FlowRun): HTMLElement {
  const section = el("section", "flow-run is-canvas")
  const active = run.tasks.filter((task) => task.status === "running").length
  const waiting = run.tasks.filter((task) => task.status === "waiting_approval").length
  section.appendChild(buildRoot(run, active, waiting))
  const connector = el("div", "flow-connector")
  connector.setAttribute("aria-hidden", "true")
  connector.append(document.createElement("i"), document.createElement("i"))
  section.appendChild(connector)
  section.appendChild(ensureFlowCanvas(app).root)
  return section
}

/** 置顶审批条里单条待审请求的最小视图（含 0.14 新增的风险研判字段）。 */
export interface StickyApprovalItem {
  task: TeamTask
  id: string
  question: string
  command?: string
  requestedAt?: string
  riskLevel?: string
  hostAssessment?: string
  batchDigest?: string
}

function readApprovalString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key]
  return typeof value === "string" && value ? value : undefined
}

/**
 * 汇总当前会话内所有 `waiting_approval` 任务的待审请求：
 * 优先读取多槽 `pendingApprovals`，缺失时回退到单槽 `approval`。
 */
export function collectStickyApprovalItems(tasks: TeamTask[]): StickyApprovalItem[] {
  const items: StickyApprovalItem[] = []
  for (const task of tasks) {
    if (task.status !== "waiting_approval") continue
    const rawQueue = (task as { pendingApprovals?: unknown }).pendingApprovals
    const queue: unknown[] = Array.isArray(rawQueue) ? rawQueue : task.approval ? [task.approval] : []
    for (const entry of queue) {
      if (!entry || typeof entry !== "object") continue
      const approval = entry as Record<string, unknown>
      if (approval.status !== "pending") continue
      const id = readApprovalString(approval, "id") ?? `${task.id}-${items.length + 1}`
      items.push({
        task,
        id,
        question: readApprovalString(approval, "question") ?? "CLI 请求授权",
        command: readApprovalString(approval, "command"),
        requestedAt: readApprovalString(approval, "requestedAt"),
        riskLevel: readApprovalString(approval, "riskLevel"),
        hostAssessment: readApprovalString(approval, "hostAssessment"),
        batchDigest: readApprovalString(approval, "batchDigest"),
      })
    }
  }
  return items
}

/** FNV-1a 32 位散列：用于在缺少 batchDigest 时构造确定性的批次摘要。 */
function digestOf(value: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, "0")
}

/** 批次摘要：优先沿用服务端下发的 batchDigest，否则按 `taskId:approvalId:command` 派生。 */
function resolveBatchDigest(items: StickyApprovalItem[]): string {
  const explicit = items.find((item) => item.batchDigest)?.batchDigest
  if (explicit) return explicit
  const seed = items.map((item) => `${item.task.id}:${item.id}:${item.command ?? item.question}`).join("|")
  return digestOf(seed)
}

function approvalTargetLabel(item: StickyApprovalItem): string {
  return item.task.providerName ? `${item.task.title} · ${item.task.providerName}` : item.task.title
}

function describeApprovalItem(item: StickyApprovalItem): string {
  return `· ${approvalTargetLabel(item)}：${item.command ?? item.question}`
}

function approvalActionButton(
  label: string,
  className: string,
  onClick: () => void,
): HTMLButtonElement {
  const button = el("button", className, label)
  button.type = "button"
  button.addEventListener("click", onClick)
  return button
}

/** 置顶吸顶审批条：汇总整个会话的待审请求，单条可决策，多条可二次确认后批量决策。 */
export function buildStickyApprovalBar(app: App, items: StickyApprovalItem[]): HTMLElement {
  const bar = el("section", "sticky-approval-bar")
  bar.dataset.stickyApproval = ""
  bar.setAttribute("aria-label", `待审授权请求，共 ${items.length} 项`)

  const highRisk = items.some((item) => (item.riskLevel ?? "").toLowerCase() !== "low_risk")
  const head = el("div", "sticky-approval-head")
  const mark = el("span", "sticky-approval-mark")
  mark.appendChild(icon("shield", 14))
  const title = el("strong", "sticky-approval-title is-tabular", `待审批 ${items.length} 项`)
  const hint = el(
    "span",
    "sticky-approval-hint",
    highRisk ? "含高危或未定级请求，请逐条确认后再放行" : "均为低危请求，可逐条或批量放行",
  )
  head.append(mark, title, approvalRiskBadge(highRisk ? "high_risk" : "low_risk"), hint)
  bar.appendChild(head)

  const list = el("ul", "sticky-approval-list")
  for (const item of items) {
    const row = el("li", "sticky-approval-item")
    const text = el("div", "sticky-approval-text")
    const target = el("span", "sticky-approval-target", approvalTargetLabel(item))
    target.title = item.hostAssessment ?? ""
    const assessment = el(
      "span",
      "sticky-approval-assessment",
      item.hostAssessment ?? "宿主尚未给出风险研判，按高危处理",
    )
    assessment.dataset.hostAssessment = item.hostAssessment ? "" : "absent"
    const detail = el("code", "sticky-approval-command", item.command ?? item.question)
    detail.title = item.question
    text.append(target, assessment, detail)
    const actions = el("div", "sticky-approval-actions")
    let busy = false
    const respond = (decision: "allow" | "deny", button: HTMLButtonElement): void => {
      if (busy) return
      busy = true
      button.disabled = true
      // 第 5 个参数是审批槽 id：主控接线后用于精确回传，未接线时被忽略。
      void (app as unknown as {
        respondApproval: (
          task: TeamTask,
          decision: "allow" | "deny",
          opener?: HTMLButtonElement,
          command?: string,
          approvalId?: string,
        ) => Promise<boolean>
      })
        .respondApproval(item.task, decision, button, undefined, item.id)
        .finally(() => {
          busy = false
          if (button.isConnected) button.disabled = false
        })
    }
    const allow = approvalActionButton("允许", "btn btn-primary btn-small", () => respond("allow", allow))
    const deny = approvalActionButton("拒绝", "btn btn-danger-quiet btn-small", () => respond("deny", deny))
    actions.append(allow, deny)
    row.append(text, actions)
    list.appendChild(row)
  }
  bar.appendChild(list)

  if (items.length >= 2) {
    const digest = resolveBatchDigest(items)
    const batch = el("div", "sticky-approval-batch")
    const digestText = el("span", "sticky-approval-digest is-tabular", `批次摘要 ${digest} · 共 ${items.length} 项`)
    digestText.dataset.batchDigest = digest
    digestText.title = "批量决策会把整批请求一次性回传；摘要用于事后核对"
    let busy = false
    const runBatch = (decision: "allow" | "deny"): void => {
      if (busy) return
      const verb = decision === "allow" ? "允许" : "拒绝"
      const confirmed = window.confirm(
        `确认批量${verb}全部 ${items.length} 项待审请求？\n批次摘要：${digest}\n${items.map(describeApprovalItem).join("\n")}`,
      )
      if (!confirmed) return
      busy = true
      allowAll.disabled = true
      denyAll.disabled = true
      const settle = (): void => {
        busy = false
        if (allowAll.isConnected) allowAll.disabled = false
        if (denyAll.isConnected) denyAll.disabled = false
      }
      const batchRespond = (app as {
        respondApprovalBatch?: (input: {
          items: Array<{ taskId: string; approvalId: string; command?: string }>
          decision: "allow" | "deny"
          batchDigest: string
        }) => Promise<unknown>
      }).respondApprovalBatch
      if (typeof batchRespond === "function") {
        void Promise.resolve(
          batchRespond.call(app, {
            items: items.map((item) => ({
              taskId: item.task.id,
              approvalId: item.id,
              command: item.command,
            })),
            decision,
            batchDigest: digest,
          }),
        ).finally(settle)
        return
      }
      // 主控尚未接线批量接口时降级为串行回传，保证吸顶条仍然可用。
      void (async () => {
        for (const item of items) {
          try {
            await (app as unknown as {
              respondApproval: (
                task: TeamTask,
                decision: "allow" | "deny",
                opener?: HTMLButtonElement,
                command?: string,
                approvalId?: string,
              ) => Promise<boolean>
            }).respondApproval(item.task, decision, undefined, undefined, item.id)
          } catch {
            // 单条失败不阻断后续请求，失败原因由 App 侧提示。
          }
        }
      })().finally(settle)
    }
    const allowAll = approvalActionButton("批量允许全部", "btn btn-primary btn-small", () => runBatch("allow"))
    const denyAll = approvalActionButton("批量拒绝全部", "btn btn-danger-quiet btn-small", () => runBatch("deny"))
    allowAll.dataset.batchDecision = "allow"
    denyAll.dataset.batchDecision = "deny"
    batch.append(digestText, allowAll, denyAll)
    bar.appendChild(batch)
  }

  return bar
}

export function renderFlow(app: App, snapshot: TeamSnapshot, container: HTMLElement): void {
  const head = document.createElement("div")
  head.className = "flow-head"
  const titles = document.createElement("div")
  const eyebrow = document.createElement("span")
  eyebrow.className = "eyebrow"
  eyebrow.textContent = "HOST → CLI · REALTIME FLOW"
  const title = document.createElement("h1")
  title.textContent = "任务流程"
  const sub = document.createElement("p")
  sub.className = "is-tabular"
  const scope = sessionScope(snapshot)
  const runId = scope.latestRunTasks[0]?.runId
  const run = snapshot.runs.find((item) => item.id === runId)
  // Order comes from run.taskIds / order / dependsOn — never from task status.
  // With `flow.dataSource` off the read path falls back to the legacy status
  // projection; the stored task facts and the single write path are untouched.
  const useDag = app.features.flowDataSource
  // 3b rendering switch, orthogonal to the read projection above: turning it
  // off only drops the interactive canvas back to the static lane view.
  const useCanvas = app.features.flowCanvas === true
  if (!useCanvas && app.flowCanvas) {
    app.flowCanvas = null
    app.flowCanvasInteracting = false
  }
  const projection = selectFlowProjection(scope.latestRunTasks, run?.taskIds, useDag)
  const byId = new Map(scope.latestRunTasks.map((task) => [task.id, task]))
  const runTasks = projection.order
    .map((id) => byId.get(id))
    .filter((task): task is TeamTask => !!task)
  const active = runTasks.filter((task) => task.status === "running").length
  const waiting = runTasks.filter((task) => task.status === "waiting_approval").length
  sub.textContent = scope.fallback
    ? "当前主控会话还没有任务，显示上一次任务的结束状态。"
    : `仅显示当前主控会话的最近一批任务。${active ? `${active} 个执行中。` : ""}${waiting ? `${waiting} 个等待授权。` : ""}`
  titles.append(eyebrow, title, sub)
  head.appendChild(titles)
  const tools = document.createElement("div")
  tools.className = "flow-head-tools"
  tools.append(buildExecutionIndicator(snapshot, runTasks), buildLegend())
  if (!useDag) {
    const note = document.createElement("p")
    note.className = "flow-projection-note"
    note.dataset.flowProjection = "legacy_status"
    note.textContent = "流程读投影已回退为旧的状态排序（flow.dataSource 关闭）；任务事实与写路径不变。"
    tools.appendChild(note)
  }
  head.appendChild(tools)
  container.appendChild(head)

  // 置顶吸顶审批条：head 之后、flow-board 之前，保证授权请求永远在视野顶端。
  const pendingApprovals = collectStickyApprovalItems(scope.tasks)
  if (pendingApprovals.length > 0) {
    container.appendChild(buildStickyApprovalBar(app, pendingApprovals))
  }

  if (scope.tasks.length === 0) {
    container.appendChild(
      emptyState({
        icon: "branch",
        title: "当前会话还没有任务",
        body: "通过主控 Agent 派发 CLI 任务后，这里只显示当前会话的主控节点、CLI 节点、实时阶段与授权请求。",
        actions: [
          { label: "打开设置", kind: "primary", onClick: () => app.openSettings() },
          { label: "刷新快照", onClick: () => void app.manualRefresh() },
        ],
      }),
    )
  } else if (runTasks.length > 0) {
    const selectedTaskId =
      app.selectedTaskId && runTasks.some((task) => task.id === app.selectedTaskId)
        ? app.selectedTaskId
        : undefined
    const board = document.createElement("div")
    board.className = "flow-board"
    const flowRun: FlowRun = {
      id: runId ?? runTasks[0].runId,
      title: run?.title || runTasks[0].providerName || "最近任务",
      tasks: runTasks,
      createdAt: run?.createdAt ?? runTasks[0].createdAt,
      lanes: buildLanes(runTasks, projection),
    }
    if (useCanvas) {
      const canvas = ensureFlowCanvas(app)
      board.appendChild(buildCanvasRun(app, flowRun))
      // Attach first: node sizes are measured from the live layout.
      container.appendChild(board)
      syncCanvas(app, canvas, flowRun, projection, selectedTaskId)
    } else {
      board.appendChild(buildRun(app, flowRun, selectedTaskId))
      container.appendChild(board)
    }
  }

  container.appendChild(buildProviderStrip(app, scope.tasks))
  const foot = document.createElement("p")
  foot.className = "flow-footnote"
  foot.textContent =
    "流程图只追踪通过本插件派发的任务。授权回传仅在 CLI 保持标准输入且输出可识别授权提示时生效；否则请回到 CLI 原终端完成授权。"
  container.appendChild(foot)
}