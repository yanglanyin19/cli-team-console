/**
 * Conductor Shell & 1-Click Team Meeting bar for the Chat workbench (v0.25.0).
 * Pure bridge UI: lets the user pick a Conductor CLI ("借壳主控") and launch a
 * parallel or roundtable multi-CLI Team Meeting directly from Standalone or MCP mode.
 */
import { PROVIDER_CATALOG } from "../../shared/providers.js"
import { CONTEXT_WINDOW_LABELS, resolveProviderCapabilities } from "../../shared/capabilities.js"
import type { ProviderConfig, ProviderHealth, ProviderModels, TeamSnapshot } from "../../shared/types.js"
import { el, icon } from "../dom.js"

const CATALOG_ORDER: string[] = PROVIDER_CATALOG.map((entry) => entry.id)
const COMPACT = "input input-compact"

export interface ConductorBarHost {
  providers: ProviderConfig[]
  setConductorProvider?(providerId: string): Promise<void>
  startTeamMeeting?(input: {
    topic: string
    conductorProviderId: string
    workerProviderIds: string[]
    mode: "parallel" | "roundtable"
    cwd?: string
  }): Promise<boolean>
  notify(message: string, tone?: "success" | "warn" | "error" | "info"): void
}

export interface ConductorBarController {
  root: HTMLElement
  sync(snapshot: TeamSnapshot, currentCwd: string): void
}

const sa = (n: Element, k: string, v: unknown): void => { n.setAttribute(k, String(v)) }
const btn = (cls: string, text: string): HTMLButtonElement => {
  const b = el("button", cls, text)
  b.type = "button"
  return b
}
const sortProviders = (
  providers: ProviderConfig[],
  health: Record<string, ProviderHealth | undefined>,
): ProviderConfig[] => {
  const rank = (id: string): number => (health[id]?.installed === true ? 0 : 1000) + ((CATALOG_ORDER.indexOf(id) + 1 || 501) - 1)
  return [...providers]
    .filter((p) => p && p.enabled)
    .sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name))
}

export function createConductorBar(host: ConductorBarHost): ConductorBarController {
  const root = el("section", "conductor-bar")
  root.dataset.conductorBar = ""
  sa(root, "aria-label", "借壳主控与团队会议指挥栏")

  const badge = el("span", "conductor-badge", "外置桥梁 · 借壳指挥")
  const conductorSelect = el("select", `${COMPACT} conductor-select`)
  sa(conductorSelect, "aria-label", "主控借壳 CLI")
  const conductorLabel = el("label", "conductor-field")
  conductorLabel.append(el("span", "conductor-field-label", "主控壳"), conductorSelect)

  const statusDot = el("span", "conductor-status")
  sa(statusDot, "role", "status")
  sa(statusDot, "aria-live", "polite")

  const drawerId = "conductor-meeting-drawer"
  const meetingToggle = btn("btn btn-small btn-primary conductor-meeting-btn", "")
  sa(meetingToggle, "aria-controls", drawerId)
  sa(meetingToggle, "aria-expanded", "false")
  meetingToggle.append(icon("plus", 12), "拉起团队会议")

  const drawer = el("div", "conductor-meeting-drawer")
  drawer.id = drawerId
  drawer.hidden = true

  const workersRow = el("div", "conductor-workers")
  const modeRow = el("div", "conductor-mode-row")
  const modeSelect = el("select", COMPACT)
  sa(modeSelect, "aria-label", "会议模式")
  modeSelect.append(
    new Option("并行会诊（各 CLI 独立发言 + 主控拍板）", "parallel"),
    new Option("圆桌接力（依次评审 + 主控汇总）", "roundtable"),
  )

  const topicInput = el("input", "input conductor-topic-input")
  topicInput.type = "text"
  topicInput.placeholder = "输入团队会议议题，例如：评估重构方案并指出风险..."

  const launchBtn = btn("btn btn-primary btn-small", "发起会议")
  const cancelBtn = btn("btn btn-quiet btn-small", "收起")

  modeRow.append(modeSelect, topicInput, launchBtn, cancelBtn)
  drawer.append(workersRow, modeRow)
  const row = el("div", "conductor-bar-row")
  row.append(badge, conductorLabel, statusDot, meetingToggle)
  root.append(row, drawer)

  const selectedWorkers = new Set<string>()
  let lastCwd = ""
  let lastProviderIdsKey = ""
  let busy = false

  const setOpen = (open: boolean): void => {
    drawer.hidden = !open
    sa(meetingToggle, "aria-expanded", !drawer.hidden)
  }
  meetingToggle.onclick = () => {
    setOpen(drawer.hidden)
    if (!drawer.hidden) topicInput.focus()
  }
  cancelBtn.onclick = () => setOpen(false)
  conductorSelect.onchange = () => {
    if (conductorSelect.value && host.setConductorProvider) void host.setConductorProvider(conductorSelect.value)
  }

  const submitMeeting = async (): Promise<void> => {
    if (busy || !host.startTeamMeeting) return
    const topic = topicInput.value.trim()
    if (!topic) {
      host.notify("请先输入会议议题", "warn")
      topicInput.focus()
      return
    }
    const workers = [...selectedWorkers]
    if (workers.length === 0) {
      host.notify("请至少勾选 1 个参会 CLI", "warn")
      return
    }
    busy = true
    launchBtn.disabled = true
    launchBtn.textContent = "拉起中..."
    try {
      const ok = await host.startTeamMeeting({
        topic,
        conductorProviderId: conductorSelect.value,
        workerProviderIds: workers,
        mode: modeSelect.value === "roundtable" ? "roundtable" : "parallel",
        cwd: lastCwd || undefined,
      })
      if (ok) {
        topicInput.value = ""
        setOpen(false)
      }
    } finally {
      busy = false
      launchBtn.disabled = false
      launchBtn.textContent = "发起会议"
    }
  }

  launchBtn.onclick = () => void submitMeeting()
  topicInput.onkeydown = (event) => {
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault()
      void submitMeeting()
    }
  }

  const sync = (snapshot: TeamSnapshot, currentCwd: string): void => {
    try {
      lastCwd = currentCwd
      badge.textContent = snapshot?.standaloneMode ? "独立桥梁 · 借壳指挥" : "外置桥梁 · 借壳指挥"
      const providersMap = snapshot?.config?.providers
      const healthMap = snapshot?.health ?? {}
      if (!providersMap || typeof providersMap !== "object") {
        meetingToggle.disabled = true
        statusDot.textContent = "未选择 CLI"
        statusDot.classList.remove("is-ready")
        return
      }
      const enabled = sortProviders(Object.values(providersMap), healthMap)
      const enabledIdSet = new Set(enabled.map((p) => p.id))
      for (const id of [...selectedWorkers]) {
        if (!enabledIdSet.has(id)) selectedWorkers.delete(id)
      }
      const idsKey = enabled.map((p) => `${p.id}:${healthMap[p.id]?.installed ? 1 : 0}`).join(",")
      const savedConductor = snapshot.config.conductorProviderId || enabled[0]?.id || ""

      if (idsKey !== lastProviderIdsKey) {
        lastProviderIdsKey = idsKey
        conductorSelect.replaceChildren(...enabled.map((p) => new Option(`${p.name}${healthMap[p.id]?.installed ? "" : "（未检出）"}`, p.id)))
        if (selectedWorkers.size === 0) {
          for (const p of enabled.slice(0, 2)) selectedWorkers.add(p.id)
        }
        workersRow.replaceChildren(el("span", "conductor-field-label", "参会成员"))
        for (const p of enabled) {
          const chip = btn("conductor-worker-chip", p.name)
          chip.dataset.workerId = p.id
          const paint = (): void => {
            const active = selectedWorkers.has(p.id)
            chip.classList.toggle("is-selected", active)
            sa(chip, "aria-pressed", active)
          }
          paint()
          chip.onclick = () => {
            if (selectedWorkers.has(p.id)) selectedWorkers.delete(p.id)
            else selectedWorkers.add(p.id)
            paint()
          }
          workersRow.append(chip)
        }
      }

      if (savedConductor && enabledIdSet.has(savedConductor)) conductorSelect.value = savedConductor
      const activeId = conductorSelect.value
      const health = activeId ? healthMap[activeId] : undefined
      const ready = health?.installed === true && health?.auth !== "logged_out"
      statusDot.textContent = !activeId
        ? "未选择 CLI"
        : ready
          ? `已就绪${health?.version ? ` · ${health.version}` : ""}`
          : health?.installed
            ? "需登录授权"
            : "未安装/待检测"
      statusDot.classList.toggle("is-ready", ready)
      meetingToggle.disabled = enabled.length === 0
    } catch {
      // Defensive guard: never freeze the rest of chat.ts sync chain.
    }
  }

  return { root, sync }
}

// ---- Floating composer team bar (single-chat / team seamless switch) ------

export interface TeamMemberOverride {
  useDefault: boolean
  model?: string
  reasoningEffort?: string
  contextWindow?: string
}

export interface TeamComposerBarController {
  root: HTMLElement
  sync(snapshot: TeamSnapshot, providerModels: Record<string, ProviderModels>): void
  getMode(): "parallel" | "roundtable"
  selectedWorkerIds(): string[]
}

const EFFORT_TEXT: Record<string, string> = {
  none: "无思考", minimal: "极低", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最大",
}

function fillSelect(select: HTMLSelectElement, options: Array<[string, string]>, value: string): void {
  select.replaceChildren(...options.map(([v, t]) => new Option(t, v)))
  select.value = options.some(([v]) => v === value) ? value : ""
}

interface TeamMemberPart {
  wrap: HTMLElement
  chip: HTMLButtonElement
  gear: HTMLButtonElement
  dot: HTMLElement
  pop: HTMLElement
  provider: ProviderConfig
}

/**
 * Team-mode participant capsule bar above the chat composer.
 * Inherits provider defaults from Settings; overrides only affect the current
 * meeting and light the amber dot (never persisted).
 */
export function createTeamComposerBar(): TeamComposerBarController {
  const root = el("section", "team-chips conductor-bar")
  root.dataset.teamBar = ""
  sa(root, "aria-label", "团队会议参会 CLI 与临时覆盖")
  const head = el("div", "conductor-bar-row")
  head.append(el("span", "chat-field-label", "参会 CLI"))
  const modeWrap = el("div", "conductor-bar-row")
  sa(modeWrap, "role", "radiogroup")
  sa(modeWrap, "aria-label", "会议模式")
  const mbtns: Record<"parallel" | "roundtable", HTMLButtonElement> = {
    parallel: btn("conductor-worker-chip team-mode-btn", "并行会诊"),
    roundtable: btn("conductor-worker-chip team-mode-btn", "圆桌接力"),
  }
  mbtns.roundtable.dataset.teamMode = "roundtable"
  mbtns.parallel.dataset.teamMode = "parallel"
  for (const id of ["roundtable", "parallel"] as const) {
    const b = mbtns[id]
    sa(b, "role", "radio")
    b.onclick = () => setMode(id)
    modeWrap.append(b)
  }
  head.append(modeWrap)
  const list = el("div", "conductor-bar-row")
  root.append(head, list)

  let mode: "parallel" | "roundtable" = "parallel"
  let lastKey = ""
  let snap: TeamSnapshot | null = null
  const selected = new Set<string>()
  const overridden = new Set<string>()
  const parts = new Map<string, TeamMemberPart>()

  function setMode(next: "parallel" | "roundtable"): void {
    mode = next
    for (const id of ["parallel", "roundtable"] as const) {
      const on = id === mode
      mbtns[id].classList.toggle("is-selected", on)
      mbtns[id].classList.toggle("is-active", on)
      sa(mbtns[id], "aria-checked", on)
    }
  }
  setMode("parallel")

  function syncOverride(pid: string): void {
    const part = parts.get(pid)
    if (!part) return
    const on = overridden.has(pid)
    part.wrap.dataset.overridden = String(on)
    part.wrap.classList.toggle("is-overridden", on)
    part.dot.hidden = !on
    part.gear.classList.toggle("has-override", on)
  }

  function closePopovers(only?: string, open?: boolean): void {
    for (const [id, part] of parts) {
      const show = id === only && open === true
      part.pop.hidden = !show
      sa(part.gear, "aria-expanded", show)
      part.gear.classList.toggle("is-active", show)
    }
  }

  function buildPart(p: ProviderConfig, models: Record<string, ProviderModels>): void {
    const pid = p.id
    const name = p.name || pid
    const wrap = el("div", "team-member")
    wrap.dataset.teamMember = pid
    wrap.dataset.overridden = "false"
    const chip = btn("conductor-worker-chip", name)
    chip.dataset.teamChip = pid
    const paintChip = (): void => {
      const on = selected.has(pid)
      chip.classList.toggle("is-selected", on)
      sa(chip, "aria-pressed", on)
    }
    paintChip()
    chip.onclick = () => {
      if (selected.has(pid)) selected.delete(pid)
      else selected.add(pid)
      paintChip()
    }
    const gear = btn("icon-btn team-member-gear", "⚙")
    gear.dataset.memberSettings = pid
    sa(gear, "aria-label", `${name} 本轮参数覆盖`)
    sa(gear, "aria-expanded", "false")
    const dot = el("span", "team-override-dot")
    dot.dataset.overrideDot = pid
    dot.hidden = true

    const pop = el("div", "chat-more-panel team-override-popover")
    pop.id = `team-override-pop-${pid}`
    pop.dataset.memberOverride = pid
    pop.hidden = true
    const defaultLabel = el("label", "chat-cwd-carry")
    const useDefault = el("input")
    useDefault.type = "checkbox"
    useDefault.checked = true
    useDefault.dataset.memberUseDefault = pid
    defaultLabel.append(useDefault, "使用设置里的默认配置")
    pop.append(defaultLabel)
    const caps = resolveProviderCapabilities(pid, snap?.health?.[pid]?.version)
    const makeSelect = (label: string, key: string, options: Array<[string, string]>, value: string): HTMLSelectElement => {
      const s = el("select", COMPACT)
      s.dataset[key] = pid
      sa(s, "aria-label", `${name} 本轮${label}`)
      fillSelect(s, options, value)
      s.disabled = true
      const row = el("label", "chat-field team-override-field")
      row.append(label, s)
      pop.append(row)
      return s
    }
    const modelList = models[pid]?.models ?? []
    const modelOpts: Array<[string, string]> = [["", "跟随 CLI 默认"], ...modelList.map((m) => [m.id, m.name || m.id] as [string, string])]
    if (p.model && !modelList.some((m) => m.id === p.model)) modelOpts.push([p.model, p.model])
    const ms = makeSelect("模型", "memberModel", modelOpts, p.model ?? "")
    const es = makeSelect("强度", "memberEffort", [["", "默认强度"], ...caps.reasoningEfforts.map((v) => [v, EFFORT_TEXT[v] ?? v] as [string, string])], p.reasoningEffort ?? "")
    const cs = makeSelect("上下文", "memberContext", [["", "默认上下文"], ...caps.contextWindows.map((v) => [v, CONTEXT_WINDOW_LABELS[v] ?? v] as [string, string])], p.contextWindow ?? "")
    const record = (): void => {
      if (useDefault.checked) overridden.delete(pid)
      else overridden.add(pid)
      syncOverride(pid)
    }
    useDefault.onchange = () => {
      const use = useDefault.checked
      ms.disabled = use
      es.disabled = use || caps.reasoningEfforts.length === 0
      cs.disabled = use || caps.contextWindows.length === 0
      if (use) {
        ms.value = p.model ?? ""
        es.value = p.reasoningEffort ?? ""
        cs.value = p.contextWindow ?? ""
      }
      record()
    }
    for (const s of [ms, es, cs]) s.onchange = () => { if (!useDefault.checked) record() }
    gear.onclick = (event) => {
      event.stopPropagation()
      closePopovers(pid, pop.hidden)
    }
    wrap.append(chip, gear, dot, pop)
    list.append(wrap)
    parts.set(pid, { wrap, chip, gear, dot, pop, provider: p })
  }

  function sync(snapshot: TeamSnapshot, providerModels: Record<string, ProviderModels>): void {
    try {
      snap = snapshot
      const enabled = sortProviders(Object.values(snapshot?.config?.providers ?? {}), snapshot?.health ?? {})
      const ids = enabled.map((p) => p.id)
      for (const id of [...selected]) if (!ids.includes(id)) selected.delete(id)
      for (const id of [...overridden]) if (!ids.includes(id)) overridden.delete(id)
      if (selected.size === 0) for (const p of enabled.slice(0, 2)) selected.add(p.id)
      const key = ids.map((id) => `${id}:${enabled.find((p) => p.id === id)?.name ?? ""}:${(providerModels?.[id]?.models ?? []).map((m) => m.id).join(",")}`).join("|")
      if (key !== lastKey) {
        lastKey = key
        parts.clear()
        list.replaceChildren()
        for (const p of enabled) buildPart(p, providerModels ?? {})
      }
      for (const [pid, part] of parts) {
        part.chip.textContent = part.provider.name || pid
        const on = selected.has(pid)
        part.chip.classList.toggle("is-selected", on)
        sa(part.chip, "aria-pressed", on)
        syncOverride(pid)
      }
    } catch {
      // Never let the team bar break the composer sync chain.
    }
  }

  return { root, sync, getMode: () => mode, selectedWorkerIds: () => [...selected] }
}
