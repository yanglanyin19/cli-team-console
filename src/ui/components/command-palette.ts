/**
 * Zero-dependency command palette (Ctrl/Cmd+K), inspired by Linear / Raycast.
 *
 * Pure logic (`fuzzyScore` / `filterCommands`) has no DOM dependency so it can
 * be unit-tested under plain Node. The DOM controller uses only native APIs:
 * no `innerHTML`, no inline handlers and no eval, so it is CSP-strict-safe.
 */

export type CommandCategory = "CLI" | "主题" | "视图" | "操作" | "设置"

export interface CommandItem {
  id: string
  title: string
  category: CommandCategory
  hint?: string
  keywords?: string[]
  run: () => void | Promise<void>
}

export interface CommandPaletteOptions {
  placeholder?: string
  emptyText?: string
  onSelect?: (item: CommandItem) => void
}

export interface CommandPaletteHandle {
  close: () => void
}

const CATEGORY_ORDER: readonly CommandCategory[] = ["CLI", "主题", "视图", "操作", "设置"]
const WORD_BOUNDARY = /[\s\-_/.]/

/** Higher is a better match; `-1` means "no match". Empty query scores `1`. */
export function fuzzyScore(query: string, target: string): number {
  const q = query.trim().toLowerCase()
  if (!q) return 1
  const t = target.toLowerCase()
  if (!t) return -1
  const direct = t.indexOf(q)
  if (direct === 0) return 1000 - t.length
  if (direct > 0) return 800 - direct - t.length * 0.01
  let ti = 0
  let score = 0
  let streak = 0
  let prev = -2
  for (const ch of q) {
    let found = -1
    while (ti < t.length) {
      if (t[ti] === ch) {
        found = ti
        ti += 1
        break
      }
      ti += 1
    }
    if (found < 0) return -1
    if (found === prev + 1) {
      streak += 1
      score += 2 + streak
    } else {
      streak = 0
      score += 1
    }
    if (found === 0 || WORD_BOUNDARY.test(t[found - 1])) score += 3
    prev = found
  }
  return score + Math.max(0, 40 - t.length) * 0.1
}

function bestScore(item: CommandItem, query: string): number {
  let best = -1
  const fields = [item.title, item.category, ...(item.keywords ?? [])]
  for (const field of fields) {
    const score = fuzzyScore(query, field)
    if (score > best) best = score
  }
  return best
}

/**
 * Filter and order commands. Results stay grouped by the fixed category order
 * (CLI → 主题 → 视图 → 操作 → 设置) and, inside each group, are sorted by the
 * best fuzzy score. Unknown categories trail the known ones.
 */
export function filterCommands(items: readonly CommandItem[], query: string): CommandItem[] {
  const q = query.trim()
  const scored = items
    .map((item) => ({ item, score: q ? bestScore(item, q) : 0 }))
    .filter((entry) => entry.score >= 0)
  const out: CommandItem[] = []
  for (const category of CATEGORY_ORDER) {
    scored
      .filter((entry) => entry.item.category === category)
      .sort((a, b) => b.score - a.score)
      .forEach((entry) => out.push(entry.item))
  }
  scored
    .filter((entry) => !CATEGORY_ORDER.includes(entry.item.category))
    .sort((a, b) => b.score - a.score)
    .forEach((entry) => out.push(entry.item))
  return out
}

let paletteOpen = false

function tag<K extends keyof HTMLElementTagNameMap>(name: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(name)
  node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

/** Open the palette. `Ctrl/Cmd+K` bindings should call this through `bindCommandPaletteShortcut`. */
export function openCommandPalette(
  items: readonly CommandItem[],
  options: CommandPaletteOptions = {},
): CommandPaletteHandle {
  const previous = document.activeElement as HTMLElement | null
  const overlay = tag("div", "cmdk-overlay")
  overlay.setAttribute("role", "presentation")
  const panel = tag("div", "cmdk-panel")
  panel.setAttribute("role", "dialog")
  panel.setAttribute("aria-modal", "true")
  panel.setAttribute("aria-label", "命令面板")
  const input = tag("input", "cmdk-input")
  input.type = "text"
  input.autocomplete = "off"
  input.placeholder = options.placeholder ?? "输入命令…"
  input.setAttribute("aria-label", "命令面板搜索")
  const list = tag("div", "cmdk-list")
  list.setAttribute("role", "listbox")
  panel.append(input, list)
  overlay.appendChild(panel)
  document.body.appendChild(overlay)
  paletteOpen = true
  input.focus()

  let visible: CommandItem[] = []
  let active = 0
  let rows: HTMLElement[] = []

  const close = (): void => {
    overlay.remove()
    paletteOpen = false
    if (previous && typeof previous.focus === "function") previous.focus()
  }

  const setActive = (index: number): void => {
    if (!rows.length) return
    active = (index + rows.length) % rows.length
    rows.forEach((row, i) => {
      const on = i === active
      row.classList.toggle("is-active", on)
      row.setAttribute("aria-selected", String(on))
    })
    rows[active]?.scrollIntoView({ block: "nearest" })
  }

  const choose = (item: CommandItem): void => {
    close()
    try {
      options.onSelect?.(item)
      void item.run()
    } catch {
      /* a failing command must not break the palette lifecycle */
    }
  }

  const paint = (): void => {
    while (list.firstChild) list.removeChild(list.firstChild)
    rows = []
    let lastCategory: string | null = null
    visible.forEach((item) => {
      if (item.category !== lastCategory) {
        lastCategory = item.category
        list.appendChild(tag("div", "cmdk-group", item.category))
      }
      const row = tag("div", "cmdk-item")
      row.setAttribute("role", "option")
      row.appendChild(tag("span", "cmdk-title", item.title))
      if (item.hint) row.appendChild(tag("span", "cmdk-hint", item.hint))
      const index = rows.length
      row.addEventListener("mousemove", () => {
        if (index !== active) setActive(index)
      })
      row.addEventListener("click", () => choose(item))
      rows.push(row)
      list.appendChild(row)
    })
    if (!visible.length) list.appendChild(tag("div", "cmdk-empty", options.emptyText ?? "无匹配命令"))
    active = 0
    setActive(0)
  }

  const refresh = (): void => {
    visible = filterCommands(items, input.value)
    paint()
  }

  input.addEventListener("input", refresh)
  input.addEventListener("keydown", (event) => {
    // IME guard: never treat a composing Enter as a selection.
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === "ArrowDown") {
      event.preventDefault()
      setActive(active + 1)
    } else if (event.key === "ArrowUp") {
      event.preventDefault()
      setActive(active - 1)
    } else if (event.key === "Enter") {
      event.preventDefault()
      const item = visible[active]
      if (item) choose(item)
    } else if (event.key === "Escape") {
      event.preventDefault()
      close()
    }
  })
  overlay.addEventListener("mousedown", (event) => {
    if (event.target === overlay) close()
  })

  refresh()
  return { close }
}

/** Bind `Ctrl/Cmd+K`. Returns an unsubscribe function. */
export function bindCommandPaletteShortcut(
  getItems: () => readonly CommandItem[] | Promise<readonly CommandItem[]>,
  options: CommandPaletteOptions = {},
): () => void {
  const handler = (event: KeyboardEvent): void => {
    if (event.isComposing || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "k") return
    event.preventDefault()
    if (paletteOpen) return
    Promise.resolve(getItems())
      .then((items) => openCommandPalette(items, options))
      .catch(() => undefined)
  }
  document.addEventListener("keydown", handler)
  return () => document.removeEventListener("keydown", handler)
}
