import type { PlaybookSpec } from "../../shared/playbooks.js"
import type { TeamRun, TeamTask } from "../../shared/types.js"
import type { App } from "../app.js"
import { el, icon } from "../dom.js"
import { errorText, extractCallToolError } from "../bridge.js"

function unwrapStructured<T>(res: unknown): T {
  const rec = (res && typeof res === "object" ? res : {}) as Record<string, unknown>
  const sc = (rec.structuredContent && typeof rec.structuredContent === "object"
    ? rec.structuredContent
    : rec) as T
  const err = extractCallToolError(res)
  if (err) throw new Error(err)
  return sc
}

function renderConclusionCard(run: TeamRun, tasks: TeamTask[]): HTMLElement {
  const card = el("div", "conclusion-card")
  card.dataset.conclusionCard = run.id
  card.appendChild(el("strong", "", `共享结论卡 · ${run.title}`))
  card.appendChild(
    el(
      "p",
      "muted-note",
      `Run ${run.id} · ${run.executionMode === "serial" ? "串行依赖" : "并行执行"} · 状态：${run.status}`,
    ),
  )
  const list = el("div", "conclusion-grid")
  for (const t of tasks) {
    const item = el("div", "conclusion-item")
    item.append(
      el("strong", "", `${t.providerName || t.providerId}（${t.mode} · ${t.status}）`),
      el("p", "muted-note", (t.result || t.error || t.events.at(-1)?.text || "等待执行输出…").slice(0, 240)),
    )
    list.appendChild(item)
  }
  card.appendChild(list)
  return card
}

export async function openPlaybooksDrawer(app: App, opener?: HTMLElement): Promise<void> {
  document.querySelector(".diff-drawer-backdrop")?.remove()

  const backdrop = el("div", "diff-drawer-backdrop")
  backdrop.dataset.playbooksDrawer = "1"
  const drawer = el("section", "diff-drawer")
  drawer.setAttribute("role", "dialog")
  drawer.setAttribute("aria-modal", "true")
  drawer.setAttribute("aria-label", "多 CLI Playbooks 协作模板")
  drawer.tabIndex = -1

  const head = el("div", "diff-drawer-head")
  const titleWrap = document.createElement("div")
  titleWrap.append(
    el("strong", "", "多 CLI Playbooks 协作模板"),
    el("p", "diff-drawer-sub", "一键启动评审席、方案 PK 或 DAG 流水线，并在下方对比共享结论卡。"),
  )
  const closeBtn = document.createElement("button")
  closeBtn.type = "button"
  closeBtn.className = "btn btn-quiet btn-small"
  closeBtn.append(icon("close", 12), document.createTextNode("关闭"))
  let disposeSnapshotListener = (): void => undefined
  const close = (): void => {
    disposeSnapshotListener()
    backdrop.remove()
    document.removeEventListener("keydown", onKeydown)
    if (opener?.isConnected) opener.focus({ preventScroll: true })
  }
  const onKeydown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      event.preventDefault()
      close()
    }
  }
  closeBtn.addEventListener("click", close)
  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) close()
  })
  document.addEventListener("keydown", onKeydown)
  head.append(titleWrap, closeBtn)

  const body = el("div", "diff-drawer-body")
  body.appendChild(el("p", "muted-note", "正在加载内置 Playbooks…"))
  drawer.append(head, body)
  backdrop.appendChild(drawer)
  document.body.appendChild(backdrop)
  drawer.focus()

  try {
    const res = await app.tool<unknown>("team_playbook_list", {}, "read")
    const data = unwrapStructured<{ playbooks?: PlaybookSpec[] }>(res)
    const playbooks = Array.isArray(data.playbooks) ? data.playbooks : []
    body.replaceChildren()

    let selectedId = playbooks[0]?.id ?? "code-review-panel"
    const enabledProviders = Object.values(app.snapshot?.config.providers ?? {}).filter((p) => p.enabled)
    const selectedProviders = new Set<string>(enabledProviders.slice(0, 3).map((p) => p.id))

    const cards = el("div", "playbook-list")
    const renderCards = (): void => {
      cards.replaceChildren()
      for (const spec of playbooks) {
        const card = document.createElement("button")
        card.type = "button"
        card.className = `playbook-card${selectedId === spec.id ? " is-active" : ""}`
        card.dataset.playbookCard = spec.id
        card.append(
          el("strong", "", spec.title),
          el("span", "muted-note", spec.description),
          el("span", "muted-note mono", spec.stepLabels.join(" · ")),
        )
        card.addEventListener("click", () => {
          selectedId = spec.id
          renderCards()
        })
        cards.appendChild(card)
      }
    }
    renderCards()

    const form = el("div", "playbook-form")
    const cliRow = el("div", "playbook-cli-row")
    for (const p of enabledProviders) {
      const label = el("label", "diff-remove-confirm")
      const cb = document.createElement("input")
      cb.type = "checkbox"
      cb.checked = selectedProviders.has(p.id)
      cb.dataset.playbookProvider = p.id
      cb.addEventListener("change", () => {
        if (cb.checked) selectedProviders.add(p.id)
        else selectedProviders.delete(p.id)
      })
      label.append(cb, document.createTextNode(p.name || p.id))
      cliRow.appendChild(label)
    }

    const promptInput = document.createElement("textarea")
    promptInput.className = "input textarea"
    promptInput.rows = 3
    promptInput.placeholder = "输入协作目标，例如：审查 src/server/worktree-merge.ts 的并发与 Git 回退安全性"
    promptInput.dataset.playbookPrompt = ""

    const launchBtn = document.createElement("button")
    launchBtn.type = "button"
    launchBtn.className = "btn btn-primary btn-small"
    launchBtn.dataset.playbookLaunch = ""
    launchBtn.textContent = "一键启动模板"

    const conclusionSlot = el("div", "playbook-conclusion-slot")
    let activeRunId: string | undefined
    const renderRunConclusion = (snap = app.snapshot, fallbackRun?: TeamRun, fallbackTasks?: TeamTask[]): void => {
      if (!snap && !fallbackRun) return
      const run = activeRunId
        ? snap?.runs.find((r) => r.id === activeRunId) ?? fallbackRun
        : [...(snap?.runs ?? [])].reverse().find((r) => r.taskIds.length >= 2)
      if (!run) return
      activeRunId = run.id
      const runTasks = (snap?.tasks ?? fallbackTasks ?? []).filter((t) => run.taskIds.includes(t.id))
      conclusionSlot.replaceChildren(renderConclusionCard(run, runTasks.length ? runTasks : (fallbackTasks ?? [])))
    }
    renderRunConclusion()
    disposeSnapshotListener = app.onSnapshot((snap) => renderRunConclusion(snap))

    launchBtn.addEventListener("click", () => {
      const prompt = promptInput.value.trim()
      if (!prompt) {
        app.notify("请先输入协作目标提示词", "warn")
        promptInput.focus()
        return
      }
      launchBtn.disabled = true
      launchBtn.textContent = "派发中…"
      void (async () => {
        try {
          const runRes = await app.tool<unknown>(
            "team_playbook_run",
            {
              playbookId: selectedId,
              prompt,
              providerIds: [...selectedProviders],
            },
            "write",
          )
          const launched = unwrapStructured<{ run: TeamRun; tasks: TeamTask[] }>(runRes)
          activeRunId = launched.run.id
          app.notify(`已启动模板 ${selectedId}（${launched.tasks.length} 个任务）`, "success")
          await app.refreshNow?.(true)
          renderRunConclusion(app.snapshot, launched.run, launched.tasks)
        } catch (error) {
          conclusionSlot.replaceChildren(el("p", "settings-status tone-error", `启动失败：${errorText(error)}`))
        } finally {
          launchBtn.disabled = false
          launchBtn.textContent = "一键启动模板"
        }
      })()
    })

    form.append(el("span", "chat-field-label", "参与 CLI"), cliRow, promptInput, launchBtn)
    body.append(cards, form, conclusionSlot)
  } catch (error) {
    body.replaceChildren(el("p", "settings-status tone-error", `加载 Playbooks 失败：${errorText(error)}`))
  }
}
