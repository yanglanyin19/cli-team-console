/**
 * Conductor Shell & 1-Click Team Meeting bar for the Chat workbench (v0.25.0).
 * Pure bridge UI: lets the user pick a Conductor CLI ("借壳主控") and launch a
 * parallel or roundtable multi-CLI Team Meeting directly from Standalone or MCP mode.
 */
import { PROVIDER_CATALOG } from "../../shared/providers.js"
import type { ProviderConfig, ProviderHealth, TeamSnapshot } from "../../shared/types.js"
import { el, icon } from "../dom.js"

const CATALOG_ORDER: string[] = PROVIDER_CATALOG.map((entry) => entry.id)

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

function sortProviders(
  providers: ProviderConfig[],
  health: Record<string, ProviderHealth | undefined>,
): ProviderConfig[] {
  const rank = (id: string): number => {
    const installed = health[id]?.installed === true ? 0 : 1000
    const idx = CATALOG_ORDER.indexOf(id)
    return installed + (idx >= 0 ? idx : 500)
  }
  return [...providers]
    .filter((p) => p && p.enabled)
    .sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name))
}

export function createConductorBar(host: ConductorBarHost): ConductorBarController {
  const root = el("section", "conductor-bar")
  root.dataset.conductorBar = ""
  root.setAttribute("aria-label", "借壳主控与团队会议指挥栏")

  const row = el("div", "conductor-bar-row")
  const badge = el("span", "conductor-badge", "外置桥梁 · 借壳指挥")
  const conductorLabel = el("label", "conductor-field")
  conductorLabel.appendChild(el("span", "conductor-field-label", "主控壳"))
  const conductorSelect = document.createElement("select")
  conductorSelect.className = "input input-compact conductor-select"
  conductorSelect.setAttribute("aria-label", "主控借壳 CLI")
  conductorLabel.appendChild(conductorSelect)

  const statusDot = el("span", "conductor-status")
  statusDot.setAttribute("role", "status")
  statusDot.setAttribute("aria-live", "polite")

  const drawerId = "conductor-meeting-drawer"
  const meetingToggle = document.createElement("button")
  meetingToggle.type = "button"
  meetingToggle.className = "btn btn-small btn-primary conductor-meeting-btn"
  meetingToggle.setAttribute("aria-controls", drawerId)
  meetingToggle.setAttribute("aria-expanded", "false")
  meetingToggle.append(icon("plus", 12), document.createTextNode("拉起团队会议"))

  row.append(badge, conductorLabel, statusDot, meetingToggle)

  // Collapsible 1-click Team Meeting composer
  const drawer = el("div", "conductor-meeting-drawer")
  drawer.id = drawerId
  drawer.hidden = true

  const workersRow = el("div", "conductor-workers")
  const modeRow = el("div", "conductor-mode-row")
  const modeSelect = document.createElement("select")
  modeSelect.className = "input input-compact"
  modeSelect.setAttribute("aria-label", "会议模式")
  const optPar = document.createElement("option")
  optPar.value = "parallel"
  optPar.textContent = "并行会诊（各 CLI 独立发言 + 主控拍板）"
  const optRnd = document.createElement("option")
  optRnd.value = "roundtable"
  optRnd.textContent = "圆桌接力（依次评审 + 主控汇总）"
  modeSelect.append(optPar, optRnd)

  const topicInput = document.createElement("input")
  topicInput.type = "text"
  topicInput.className = "input conductor-topic-input"
  topicInput.placeholder = "输入团队会议议题，例如：评估重构方案并指出风险..."

  const launchBtn = document.createElement("button")
  launchBtn.type = "button"
  launchBtn.className = "btn btn-primary btn-small"
  launchBtn.textContent = "发起会议"

  const cancelBtn = document.createElement("button")
  cancelBtn.type = "button"
  cancelBtn.className = "btn btn-quiet btn-small"
  cancelBtn.textContent = "收起"

  modeRow.append(modeSelect, topicInput, launchBtn, cancelBtn)
  drawer.append(workersRow, modeRow)
  root.append(row, drawer)

  const selectedWorkers = new Set<string>()
  let lastCwd = ""
  let lastProviderIdsKey = ""
  let busy = false

  const syncDrawerToggle = (): void => {
    meetingToggle.setAttribute("aria-expanded", String(!drawer.hidden))
  }

  meetingToggle.addEventListener("click", () => {
    drawer.hidden = !drawer.hidden
    syncDrawerToggle()
    if (!drawer.hidden) topicInput.focus()
  })
  cancelBtn.addEventListener("click", () => {
    drawer.hidden = true
    syncDrawerToggle()
  })

  conductorSelect.addEventListener("change", () => {
    const next = conductorSelect.value
    if (!next || !host.setConductorProvider) return
    void host.setConductorProvider(next)
  })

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
        drawer.hidden = true
        syncDrawerToggle()
      }
    } finally {
      busy = false
      launchBtn.disabled = false
      launchBtn.textContent = "发起会议"
    }
  }

  launchBtn.addEventListener("click", () => void submitMeeting())
  topicInput.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault()
      void submitMeeting()
    }
  })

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
        conductorSelect.replaceChildren()
        for (const p of enabled) {
          const opt = document.createElement("option")
          opt.value = p.id
          const readyTag = healthMap[p.id]?.installed ? "" : "（未检出）"
          opt.textContent = `${p.name}${readyTag}`
          conductorSelect.appendChild(opt)
        }
        if (selectedWorkers.size === 0) {
          for (const p of enabled.slice(0, 2)) selectedWorkers.add(p.id)
        }
        workersRow.replaceChildren(el("span", "conductor-field-label", "参会成员"))
        for (const p of enabled) {
          const chip = document.createElement("button")
          chip.type = "button"
          chip.className = "conductor-worker-chip"
          chip.dataset.workerId = p.id
          chip.textContent = p.name
          const active = selectedWorkers.has(p.id)
          chip.classList.toggle("is-selected", active)
          chip.setAttribute("aria-pressed", String(active))
          chip.addEventListener("click", () => {
            if (selectedWorkers.has(p.id)) selectedWorkers.delete(p.id)
            else selectedWorkers.add(p.id)
            const nowSelected = selectedWorkers.has(p.id)
            chip.classList.toggle("is-selected", nowSelected)
            chip.setAttribute("aria-pressed", String(nowSelected))
          })
          workersRow.appendChild(chip)
        }
      }

      if (savedConductor && enabledIdSet.has(savedConductor)) {
        conductorSelect.value = savedConductor
      }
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
