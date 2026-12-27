/**
 * Embedded team participant bar for the chat composer (v0.28.0, OD-10).
 * Solid inner surface: member chips, parallel/roundtable switch, per-member
 * override popovers, and the conductor CLI selector (no backdrop-filter).
 */
import { PROVIDER_CATALOG } from "../../shared/providers.js"
import { CONTEXT_WINDOW_LABELS, resolveProviderCapabilities } from "../../shared/capabilities.js"
import type { ProviderConfig, ProviderHealth, ProviderModels, TeamSnapshot } from "../../shared/types.js"
import { el } from "../dom.js"

const CATALOG_ORDER: string[] = PROVIDER_CATALOG.map((entry) => entry.id)
const COMPACT = "input input-compact"

export type WorkerOverridePatch = { model?: string; reasoningEffort?: string; contextWindow?: string }

export interface TeamComposerBarState {
  mode: "parallel" | "roundtable"
  selectedWorkerIds: string[]
  workerOverrides: Record<string, WorkerOverridePatch>
}

export interface TeamComposerBarOptions {
  onConductorChange?: (providerId: string) => void
  onOpenPopover?: (providerId: string) => void
  onStateChange?: (state: TeamComposerBarState) => void
  initialMode?: "parallel" | "roundtable"
  initialSelectedWorkerIds?: string[]
  initialWorkerOverrides?: Record<string, WorkerOverridePatch>
}

export interface TeamComposerBarController {
  root: HTMLElement
  sync(snapshot: TeamSnapshot, providerModels: Record<string, ProviderModels>): void
  getMode(): "parallel" | "roundtable"
  setMode(mode: "parallel" | "roundtable"): void
  selectedWorkerIds(): string[]
  getWorkerOverrides(): Record<string, WorkerOverridePatch>
  getConductorId(): string
  closePopovers(): void
}

const EFFORT_TEXT: Record<string, string> = {
  none: "无思考", minimal: "极低", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最大",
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

function fillSelect(select: HTMLSelectElement, options: Array<[string, string]>, value: string): void {
  const opts = value && !options.some(([v]) => v === value) ? [...options, [value, value] as [string, string]] : options
  select.replaceChildren(...opts.map(([v, t]) => new Option(t, v)))
  select.value = value && opts.some(([v]) => v === value) ? value : ""
}

interface TeamMemberPart {
  wrap: HTMLElement
  chip: HTMLButtonElement
  gear: HTMLButtonElement
  dot: HTMLElement
  pop: HTMLElement
  provider: ProviderConfig
  useDefault: HTMLInputElement
  ms: HTMLSelectElement
  es: HTMLSelectElement
  cs: HTMLSelectElement
}
interface OverrideState { useDefault: boolean; model: string; effort: string; context: string }

/**
 * Team-mode participant capsule bar embedded at the top of `.chat-composer`.
 * Inherits provider defaults from Settings; overrides only affect the current
 * meeting and light the amber dot (memory state lifted to `app.chatState`).
 */
export function createTeamComposerBar(opts: TeamComposerBarOptions = {}): TeamComposerBarController {
  const root = el("section", "team-chips")
  root.dataset.teamBar = ""
  sa(root, "aria-label", "团队会议参会 CLI 与临时覆盖")
  const head = el("div", "team-chips-row")
  const conductorSelect = el("select", `${COMPACT} team-conductor-select`)
  conductorSelect.dataset.conductorProvider = ""
  sa(conductorSelect, "aria-label", "主控 CLI")
  conductorSelect.onchange = () => { if (conductorSelect.value) opts.onConductorChange?.(conductorSelect.value) }
  const conductorField = el("label", "team-conductor-field")
  conductorField.append(el("span", "chat-field-label", "主控"), conductorSelect)
  head.append(conductorField, el("span", "chat-field-label", "参会 CLI"))

  const modeWrap = el("div", "team-chips-row")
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
    b.onclick = () => { setMode(id); notifyState() }
    modeWrap.append(b)
  }
  head.append(modeWrap)
  const list = el("div", "team-chips-row")
  root.append(head, list)

  let mode: "parallel" | "roundtable" = opts.initialMode === "roundtable" ? "roundtable" : "parallel"
  let lastKey = ""
  let lastConductorKey = ""
  let autoPicked = false
  let snap: TeamSnapshot | null = null
  const selected = new Set<string>(opts.initialSelectedWorkerIds ?? [])
  const overridden = new Set<string>()
  const parts = new Map<string, TeamMemberPart>()
  const overrideState = new Map<string, OverrideState>()
  for (const [pid, patch] of Object.entries(opts.initialWorkerOverrides ?? {})) {
    if (patch && typeof patch === "object") overrideState.set(pid, { useDefault: false, model: patch.model ?? "", effort: patch.reasoningEffort ?? "", context: patch.contextWindow ?? "" })
  }

  function setMode(next: "parallel" | "roundtable"): void {
    mode = next === "roundtable" ? "roundtable" : "parallel"
    for (const id of ["parallel", "roundtable"] as const) {
      const on = id === mode
      mbtns[id].classList.toggle("is-selected", on)
      mbtns[id].classList.toggle("is-active", on)
      sa(mbtns[id], "aria-checked", on)
    }
  }
  setMode(mode)

  function syncOverride(pid: string): void {
    const part = parts.get(pid)
    if (!part) return
    const on = overridden.has(pid)
    part.wrap.dataset.overridden = String(on)
    part.wrap.classList.toggle("is-overridden", on)
    part.dot.hidden = !on
    part.gear.classList.toggle("has-override", on)
  }

  function paintPopovers(only?: string, open?: boolean): void {
    for (const [id, part] of parts) {
      const show = id === only && open === true
      part.pop.hidden = !show
      sa(part.gear, "aria-expanded", show)
      part.gear.classList.toggle("is-active", show)
    }
  }

  const getWorkerOverrides = (): Record<string, WorkerOverridePatch> => {
    const out: Record<string, WorkerOverridePatch> = {}
    for (const [pid, part] of parts) {
      if (part.useDefault.checked) continue
      const patch: WorkerOverridePatch = {}
      if (part.ms.value) patch.model = part.ms.value
      if (part.es.value) patch.reasoningEffort = part.es.value
      if (part.cs.value) patch.contextWindow = part.cs.value
      if (Object.keys(patch).length) out[pid] = patch
    }
    return out
  }

  function notifyState(): void {
    opts.onStateChange?.({ mode, selectedWorkerIds: [...selected], workerOverrides: getWorkerOverrides() })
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
      autoPicked = true
      paintChip()
      notifyState()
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
    const saved = overrideState.get(pid)
    const defaultLabel = el("label", "chat-cwd-carry")
    const useDefault = el("input")
    useDefault.type = "checkbox"
    useDefault.checked = saved ? saved.useDefault : true
    useDefault.dataset.memberUseDefault = pid
    defaultLabel.append(useDefault, "使用设置里的默认配置")
    pop.append(defaultLabel)
    const caps = resolveProviderCapabilities(pid, snap?.health?.[pid]?.version)
    const makeSelect = (label: string, key: string, options: Array<[string, string]>, value: string): HTMLSelectElement => {
      const s = el("select", COMPACT)
      s.dataset[key] = pid
      sa(s, "aria-label", `${name} 本轮${label}`)
      fillSelect(s, options, value)
      s.disabled = useDefault.checked
      const row = el("label", "chat-field team-override-field")
      row.append(label, s)
      pop.append(row)
      return s
    }
    const modelList = models[pid]?.models ?? []
    const modelOpts: Array<[string, string]> = [["", "跟随 CLI 默认"], ...modelList.map((m) => [m.id, m.name || m.id] as [string, string])]
    if (p.model && !modelList.some((m) => m.id === p.model)) modelOpts.push([p.model, p.model])
    const ms = makeSelect("模型", "memberModel", modelOpts, saved ? saved.model : p.model ?? "")
    const es = makeSelect("强度", "memberEffort", [["", "默认强度"], ...caps.reasoningEfforts.map((v) => [v, EFFORT_TEXT[v] ?? v] as [string, string])], saved ? saved.effort : p.reasoningEffort ?? "")
    const cs = makeSelect("上下文", "memberContext", [["", "默认上下文"], ...caps.contextWindows.map((v) => [v, CONTEXT_WINDOW_LABELS[v] ?? v] as [string, string])], saved ? saved.context : p.contextWindow ?? "")
    es.disabled = es.disabled || caps.reasoningEfforts.length === 0
    cs.disabled = cs.disabled || caps.contextWindows.length === 0
    const record = (): void => {
      overrideState.set(pid, { useDefault: useDefault.checked, model: ms.value, effort: es.value, context: cs.value })
      if (useDefault.checked) overridden.delete(pid)
      else overridden.add(pid)
      syncOverride(pid)
      notifyState()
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
      if (pop.hidden) {
        opts.onOpenPopover?.(pid)
        paintPopovers(pid, true)
      } else paintPopovers()
    }
    wrap.append(chip, gear, dot, pop)
    list.append(wrap)
    parts.set(pid, { wrap, chip, gear, dot, pop, provider: p, useDefault, ms, es, cs })
    if (!useDefault.checked) overridden.add(pid)
    syncOverride(pid)
  }

  function sync(snapshot: TeamSnapshot, providerModels: Record<string, ProviderModels>): void {
    try {
      snap = snapshot
      const enabled = sortProviders(Object.values(snapshot?.config?.providers ?? {}), snapshot?.health ?? {})
      const ids = enabled.map((p) => p.id)
      for (const id of [...selected]) if (!ids.includes(id)) selected.delete(id)
      for (const id of [...overridden]) if (!ids.includes(id)) overridden.delete(id)
      for (const id of [...overrideState.keys()]) if (!ids.includes(id)) overrideState.delete(id)
      if (!autoPicked && selected.size === 0) {
        for (const p of enabled.slice(0, 2)) selected.add(p.id)
        autoPicked = true
      }
      const cKey = ids.join(",")
      if (cKey !== lastConductorKey) {
        lastConductorKey = cKey
        conductorSelect.replaceChildren(...enabled.map((p) => new Option(p.name || p.id, p.id)))
      }
      const wantConductor = snapshot?.config?.conductorProviderId || ""
      if (ids.includes(wantConductor)) conductorSelect.value = wantConductor
      else if (!ids.includes(conductorSelect.value)) conductorSelect.value = enabled[0]?.id ?? ""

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
      notifyState()
    } catch {
      // Never let the team bar break the composer sync chain.
    }
  }

  return {
    root,
    sync,
    getMode: () => mode,
    setMode: (m) => setMode(m),
    selectedWorkerIds: () => [...selected],
    getWorkerOverrides,
    getConductorId: () => conductorSelect.value,
    closePopovers: () => paintPopovers(),
  }
}
