import type {
  TeamTask,
  WorktreeDiffReview,
  WorktreeMergeApplyResult,
  WorktreeMergePreview,
  WorktreeMergeUndoResult,
} from "../../shared/types.js"
import type { App } from "../app.js"
import { el, icon } from "../dom.js"
import { extractCallToolError, errorText } from "../bridge.js"

function unwrapStructured<T>(res: unknown): T {
  const rec = (res && typeof res === "object" ? res : {}) as Record<string, unknown>
  const sc = (rec.structuredContent && typeof rec.structuredContent === "object"
    ? rec.structuredContent
    : rec) as T
  const err = extractCallToolError(res)
  if (err) throw new Error(err)
  return sc
}

/** 统一 Diff 中单个文件的解析结果（供文件级折叠区块渲染与纯 Node 单测）。 */
export interface DiffFileGroup {
  /** 归一化后的文件路径（去掉 a/ b/ 前缀）。 */
  path: string
  /** 变更状态：added / deleted / modified / renamed / binary。 */
  status: "added" | "deleted" | "modified" | "renamed" | "binary"
  /** 新增行数（不含 `+++` 文件头）。 */
  added: number
  /** 删除行数（不含 `---` 文件头）。 */
  deleted: number
  /** 该文件在原始 Diff 中的 `diff --git` 头（无前缀输入时为文件/块首行）。 */
  header: string
  /** 属于该文件的全部原始行（含文件头与 hunk）。 */
  lines: string[]
}

function stripPathPrefix(raw: string): string {
  const noTab = raw.split("\t")[0].trim()
  if (noTab === "/dev/null") return ""
  return noTab.replace(/^[ab]\//, "").replace(/\\/g, "/")
}

function pathFromGitHeader(header: string): string {
  const match = /^diff --git\s+(?:a\/)?(.+?)\s+(?:b\/)?(.+)$/.exec(header)
  if (match) return stripPathPrefix(match[2])
  return ""
}

/** 将统一 Diff 解析为按文件分组的数组；空输入返回空数组，绝不臆测内容。 */
export function splitUnifiedDiffByFile(diffText: string): DiffFileGroup[] {
  if (!diffText || !diffText.trim()) return []
  const allLines = diffText.split(/\r?\n/)
  const groups: DiffFileGroup[] = []
  let current: DiffFileGroup | null = null
  const start = (header: string): DiffFileGroup => {
    const group: DiffFileGroup = { path: "", status: "modified", added: 0, deleted: 0, header, lines: [header] }
    groups.push(group)
    return group
  }
  for (const line of allLines) {
    if (line.startsWith("diff --git ")) {
      current = start(line)
      continue
    }
    if (!current) {
      if (line.trim() === "") continue
      current = start(line)
    } else {
      current.lines.push(line)
    }
    if (line.startsWith("+++ ")) {
      const path = stripPathPrefix(line.slice(4))
      if (path) current.path = path
    } else if (line.startsWith("--- ")) {
      const path = stripPathPrefix(line.slice(4))
      if (path && !current.path) current.path = path
    } else if (line.startsWith("new file mode")) {
      current.status = "added"
    } else if (line.startsWith("deleted file mode")) {
      current.status = "deleted"
    } else if (line.startsWith("rename from ") || line.startsWith("rename to ")) {
      current.status = "renamed"
    } else if (line.startsWith("Binary files ")) {
      current.status = "binary"
    } else if (line.startsWith("+") && !line.startsWith("+++")) {
      current.added += 1
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      current.deleted += 1
    }
  }
  for (const group of groups) {
    if (!group.path) group.path = pathFromGitHeader(group.header)
  }
  return groups
}

function normalizeDiffPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.?\//, "").replace(/^[ab]\//, "").trim()
}

const DIFF_STATUS_LABEL: Record<DiffFileGroup["status"], string> = {
  added: "新增",
  deleted: "删除",
  modified: "修改",
  renamed: "重命名",
  binary: "二进制",
}

function renderDiffFileGroups(diffText: string, registry: Map<string, HTMLDetailsElement>): HTMLElement {
  const wrap = el("div", "diff-file-groups")
  const groups = splitUnifiedDiffByFile(diffText)
  if (groups.length === 0) {
    wrap.appendChild(el("p", "muted-note", "暂无文件内容差异。"))
    return wrap
  }
  const autoOpen = groups.length <= 3
  for (const group of groups) {
    const details = document.createElement("details")
    details.className = "diff-file-group"
    details.open = autoOpen
    const norm = normalizeDiffPath(group.path)
    if (norm) details.dataset.diffFile = norm
    if (norm) registry.set(norm, details)
    const summary = document.createElement("summary")
    summary.className = "diff-file-summary"
    const status = el("span", `diff-file-status is-${group.status}`, DIFF_STATUS_LABEL[group.status])
    const pathEl = el("span", "diff-file-path", group.path || "(未知文件)")
    const stat = el("span", "diff-file-stats is-tabular")
    const add = el("span", "diff-file-add", `+${group.added}`)
    const del = el("span", "diff-file-del", `-${group.deleted}`)
    stat.append(add, del)
    const toggle = document.createElement("button")
    toggle.type = "button"
    toggle.className = "diff-file-toggle"
    if (norm) toggle.dataset.diffFileToggle = norm
    toggle.textContent = details.open ? "折叠" : "展开"
    toggle.addEventListener("click", (event) => {
      event.preventDefault()
      details.open = !details.open
      toggle.textContent = details.open ? "折叠" : "展开"
    })
    details.addEventListener("toggle", () => {
      toggle.textContent = details.open ? "折叠" : "展开"
    })
    summary.append(status, pathEl, stat, toggle)
    details.append(summary, renderDiffLines(group.lines.join("\n")))
    wrap.appendChild(details)
  }
  return wrap
}

function renderDiffLines(diffText: string): HTMLElement {
  const pre = el("div", "diff-code")
  if (!diffText.trim()) {
    pre.appendChild(el("p", "muted-note", "暂无文件内容差异。"))
    return pre
  }
  const lines = diffText.split(/\r?\n/)
  const maxLines = 1500
  for (const line of lines.slice(0, maxLines)) {
    const row = el("div", "diff-line")
    if (line.startsWith("+") && !line.startsWith("+++")) row.classList.add("is-add")
    else if (line.startsWith("-") && !line.startsWith("---")) row.classList.add("is-del")
    else if (line.startsWith("@@") || line.startsWith("diff --git")) row.classList.add("is-hunk")
    row.textContent = line || " "
    pre.appendChild(row)
  }
  if (lines.length > maxLines) {
    pre.appendChild(el("p", "muted-note", `已折叠剩余 ${lines.length - maxLines} 行，可按单文件筛选查看。`))
  }
  return pre
}

export async function openDiffDrawer(app: App, task: TeamTask, opener?: HTMLElement): Promise<void> {
  document.querySelector(".diff-drawer-backdrop")?.remove()

  const backdrop = el("div", "diff-drawer-backdrop")
  backdrop.dataset.diffDrawer = task.id
  const drawer = el("section", "diff-drawer")
  drawer.setAttribute("role", "dialog")
  drawer.setAttribute("aria-modal", "true")
  drawer.setAttribute("aria-label", `Worktree 变更审查：${task.title}`)
  drawer.tabIndex = -1
  const readOnly = (app.snapshot?.scheduler as { readOnlyMode?: boolean } | undefined)?.readOnlyMode === true

  const head = el("div", "diff-drawer-head")
  const titleWrap = document.createElement("div")
  titleWrap.append(
    el("strong", "", `变更审查 · ${task.title}`),
    el("p", "diff-drawer-sub mono", `${task.branch || "worktree"} · ${task.worktreePath || ""}`),
  )
  const closeBtn = document.createElement("button")
  closeBtn.type = "button"
  closeBtn.className = "btn btn-quiet btn-small"
  closeBtn.append(icon("close", 12), document.createTextNode("关闭"))
  const close = (): void => {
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

  const preflightBox = el("div", "diff-preflight")
  const fileBar = el("div", "diff-file-bar")
  const conflictBar = el("div", "diff-conflict-nav")
  conflictBar.dataset.diffConflictNav = ""
  conflictBar.hidden = true
  const body = el("div", "diff-drawer-body")
  body.appendChild(el("p", "muted-note", "正在加载 Worktree Diff 与 merge-tree 冲突预检…"))

  drawer.append(head, preflightBox, fileBar, conflictBar, body)
  backdrop.appendChild(drawer)
  document.body.appendChild(backdrop)
  drawer.focus()

  // 冲突文件定位：preview.conflictFiles 生成的清单可一键展开并滚动到对应文件折叠区块。
  let latestConflictFiles: string[] = []
  const fileGroupEls = new Map<string, HTMLDetailsElement>()
  const renderConflictNav = (): void => {
    conflictBar.replaceChildren()
    if (latestConflictFiles.length === 0) {
      conflictBar.hidden = true
      return
    }
    conflictBar.hidden = false
    conflictBar.appendChild(el("span", "diff-conflict-label", `冲突文件（${latestConflictFiles.length}）：`))
    for (const file of latestConflictFiles) {
      const chip = document.createElement("button")
      chip.type = "button"
      chip.className = "diff-conflict-chip"
      chip.dataset.conflictFile = file
      chip.textContent = file
      chip.title = "点击展开并定位该文件区块"
      chip.addEventListener("click", () => {
        const target = fileGroupEls.get(normalizeDiffPath(file))
        if (!target) return
        target.open = true
        target.scrollIntoView({ block: "nearest", behavior: "smooth" })
        const toggle = target.querySelector<HTMLButtonElement>(".diff-file-toggle")
        if (toggle) toggle.textContent = "折叠"
      })
      conflictBar.appendChild(chip)
    }
  }

  let selectedFile = ""
  const loadReview = async (filePath?: string): Promise<void> => {
    body.replaceChildren(el("p", "muted-note", "正在加载变更内容…"))
    try {
      const reviewRes = await app.tool<unknown>(
        "team_review_changes",
        { taskId: task.id, ...(filePath ? { filePath } : {}) },
        "read",
      )
      const review = unwrapStructured<WorktreeDiffReview>(reviewRes)
      body.replaceChildren()
      if (review.diffTruncated) {
        body.appendChild(el("p", "settings-status tone-warn", `Diff 较大（共 ${review.totalDiffBytes}B），已按上限截断，请点选下方单个文件查看完整变更。`))
      }
      fileGroupEls.clear()
      body.appendChild(renderDiffFileGroups(review.diff, fileGroupEls))
      renderConflictNav()

      if (!filePath) {
        fileBar.replaceChildren()
        const allBtn = document.createElement("button")
        allBtn.type = "button"
        allBtn.className = `btn btn-small diff-file-chip${!selectedFile ? " is-active" : ""}`
        allBtn.textContent = `全部 (${review.files.length})`
        allBtn.addEventListener("click", () => {
          selectedFile = ""
          void loadReview()
        })
        fileBar.appendChild(allBtn)
        for (const f of review.files.slice(0, 40)) {
          const chip = document.createElement("button")
          chip.type = "button"
          chip.className = `btn btn-small diff-file-chip${selectedFile === f.path ? " is-active" : ""}`
          const stat = typeof f.added === "number" || typeof f.deleted === "number"
            ? ` +${f.added ?? 0}/-${f.deleted ?? 0}`
            : ""
          chip.textContent = `${f.status} ${f.path}${stat}`
          chip.addEventListener("click", () => {
            selectedFile = f.path
            void loadReview(f.path)
          })
          fileBar.appendChild(chip)
        }
      }
    } catch (error) {
      body.replaceChildren(el("p", "settings-status tone-error", `读取 Diff 失败：${errorText(error)}`))
    }
  }

  const loadPreflight = async (): Promise<void> => {
    preflightBox.replaceChildren(el("span", "muted-note", "merge-tree 冲突预检中…"))
    latestConflictFiles = []
    renderConflictNav()
    const liveTask = app.snapshot?.tasks.find((item) => item.id === task.id) ?? task
    const mergeState = liveTask.mergeState
    const featureOn = app.snapshot?.features?.mergeWorktreeReview === true

    if (mergeState?.status === "merged") {
      preflightBox.replaceChildren()
      const badge = el(
        "span",
        "diff-preflight-badge is-ok",
        `已合并到主分支（commit ${mergeState.mergeCommit.slice(0, 7)} · 备份 ${mergeState.backupRef}）`,
      )
      badge.dataset.preflightStatus = "merged"
      preflightBox.appendChild(badge)
      const within24h = Date.now() - Date.parse(mergeState.mergedAt) <= 24 * 60 * 60 * 1000
      if (featureOn && within24h) {
        const actions = el("div", "diff-actions")
        const undoBtn = document.createElement("button")
        undoBtn.type = "button"
        undoBtn.className = "btn btn-small btn-danger-quiet"
        undoBtn.dataset.mergeUndo = task.id
        undoBtn.textContent = "24h 安全撤销合并"
        if (readOnly) undoBtn.disabled = true
        undoBtn.addEventListener("click", () => {
          undoBtn.disabled = true
          undoBtn.textContent = "正在撤销…"
          void (async () => {
            try {
              const undoRes = await app.tool<unknown>("team_merge_undo", { taskId: task.id }, "write")
              const undone = unwrapStructured<WorktreeMergeUndoResult>(undoRes)
              app.notify(`已安全撤销合并（${undone.method === "reset_merge" ? "reset --merge" : "revert -m 1"}）`, "success")
              await app.refreshNow?.(true)
              await loadPreflight()
            } catch (error) {
              undoBtn.disabled = false
              undoBtn.textContent = "24h 安全撤销合并"
              preflightBox.appendChild(el("p", "settings-status tone-error", `撤销失败：${errorText(error)}`))
            }
          })()
        })
        actions.appendChild(undoBtn)
        preflightBox.appendChild(actions)
      }
      return
    }

    try {
      const res = await app.tool<unknown>("team_merge_preview", { taskId: task.id }, "read")
      const preview = unwrapStructured<WorktreeMergePreview>(res)
      preflightBox.replaceChildren()
      const badge = el(
        "span",
        `diff-preflight-badge ${preview.canMerge ? "is-ok" : "is-warn"}`,
        preview.canMerge
          ? "预检通过：无冲突且主工作区干净"
          : preview.reason || "存在冲突或主工作区有未提交改动",
      )
      badge.dataset.preflightStatus = preview.canMerge ? "clean" : preview.dirtyWorkspace ? "dirty" : "conflict"
      preflightBox.appendChild(badge)
      if (preview.dirtyWorkspace && preview.dirtyFiles.length > 0) {
        preflightBox.appendChild(el("p", "muted-note", `主工作区脏文件：${preview.dirtyFiles.slice(0, 6).join("、")}（请先手动 commit 或 stash，插件绝不自动 stash）`))
      }
      if (preview.hasConflicts && preview.conflictFiles.length > 0) {
        preflightBox.appendChild(el("p", "settings-status tone-warn", `冲突文件：${preview.conflictFiles.join("、")}`))
        latestConflictFiles = preview.conflictFiles.slice()
      } else {
        latestConflictFiles = []
      }
      renderConflictNav()

      const actions = el("div", "diff-actions")
      const mergeBtn = document.createElement("button")
      mergeBtn.type = "button"
      mergeBtn.className = "btn btn-small btn-primary"
      mergeBtn.dataset.mergeApply = task.id
      mergeBtn.textContent = "一键合并到当前分支"

      if (!featureOn) {
        mergeBtn.disabled = true
        mergeBtn.title = "「Worktree 合并审查」默认关闭，可在设置中开启"
        const jump = document.createElement("button")
        jump.type = "button"
        jump.className = "btn btn-quiet btn-small"
        jump.dataset.openMergeSettings = ""
        jump.textContent = "去设置开启"
        jump.addEventListener("click", () => {
          close()
          app.openFeatureSettings?.("mergeWorktreeReview")
        })
        actions.append(mergeBtn, el("span", "muted-note", "「Worktree 合并审查」默认关闭，当前仅提供只读差异与冲突预检。"), jump)
        preflightBox.appendChild(actions)
        return
      }

      if (readOnly) {
        mergeBtn.disabled = true
        mergeBtn.title = "只读模式：合并已禁用"
        actions.append(mergeBtn, el("span", "muted-note", "只读模式：合并已禁用，请由终端恢复可写后重试。"))
        preflightBox.appendChild(actions)
        return
      }

      if (!preview.canMerge || !preview.confirmToken) {
        mergeBtn.disabled = true
        mergeBtn.title = preview.reason || "预检未通过，无法合并"
        actions.appendChild(mergeBtn)
        preflightBox.appendChild(actions)
        return
      }

      const removeLabel = el("label", "diff-remove-confirm")
      const removeCheck = document.createElement("input")
      removeCheck.type = "checkbox"
      removeCheck.dataset.mergeRemoveWt = task.id
      removeLabel.append(removeCheck, document.createTextNode("合并后清理 worktree"))

      const confirmLabel = el("label", "diff-remove-confirm")
      confirmLabel.hidden = true
      const confirmCheck = document.createElement("input")
      confirmCheck.type = "checkbox"
      confirmCheck.dataset.mergeRemoveConfirm = task.id
      confirmLabel.append(confirmCheck, document.createTextNode("二次确认：合并成功后删除隔离 worktree"))

      removeCheck.addEventListener("change", () => {
        confirmLabel.hidden = !removeCheck.checked
        if (!removeCheck.checked) confirmCheck.checked = false
      })

      mergeBtn.addEventListener("click", () => {
        if (removeCheck.checked && !confirmCheck.checked) {
          app.notify("请先勾选“二次确认”后再清理 worktree，或取消清理勾选仅合并", "warn")
          return
        }
        mergeBtn.disabled = true
        mergeBtn.textContent = "正在安全合并…"
        void (async () => {
          try {
            const applyRes = await app.tool<unknown>(
              "team_merge_apply",
              {
                taskId: task.id,
                confirmToken: preview.confirmToken,
                ...(removeCheck.checked && confirmCheck.checked ? { removeWorktree: true, confirmRemoveWorktree: true } : {}),
              },
              "write",
            )
            const merged = unwrapStructured<WorktreeMergeApplyResult>(applyRes)
            app.notify(`已合并到主分支（${merged.mergeCommit.slice(0, 7)}）`, "success")
            await app.refreshNow?.(true)
            await loadPreflight()
          } catch (error) {
            mergeBtn.disabled = false
            mergeBtn.textContent = "一键合并到当前分支"
            preflightBox.appendChild(el("p", "settings-status tone-error", `合并失败：${errorText(error)}`))
          }
        })()
      })

      actions.append(mergeBtn, removeLabel, confirmLabel)
      preflightBox.appendChild(actions)
    } catch (error) {
      preflightBox.replaceChildren(el("p", "settings-status tone-warn", `合并预检失败：${errorText(error)}`))
    }
  }

  await Promise.all([loadReview(), loadPreflight()])
}
