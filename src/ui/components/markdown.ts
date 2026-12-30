/**
 * 0.29.0 Minimal CSP-safe Markdown renderer (zero innerHTML, pure DOM API).
 * Supports fenced code blocks (with language tag + dual-path copyText button),
 * inline code spans, ATX headings (#..###), simple unordered lists (- / *),
 * and GFM pipe tables (pure DOM, no auto-linking).
 */
import { copyText, el } from "../dom.js"

const FENCE_RE = /^```([A-Za-z0-9_+-]*)\s*$/
const HEADING_RE = /^(#{1,3})\s+(.+)$/
const LIST_RE = /^[-*]\s+(.+)$/
const TABLE_SEP_CELL_RE = /^:?-{3,}:?$/

function appendInline(parent: HTMLElement, text: string): void {
  const parts = text.split(/(`[^`\n]+`)/g)
  for (const part of parts) {
    if (!part) continue
    if (part.length >= 2 && part.startsWith("`") && part.endsWith("`")) {
      parent.append(el("code", "md-inline-code", part.slice(1, -1)))
    } else {
      parent.append(document.createTextNode(part))
    }
  }
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim()
  return trimmed.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim())
}

function isTableSeparator(line: string): boolean {
  const cells = splitTableRow(line)
  return cells.length > 0 && cells.every((c) => TABLE_SEP_CELL_RE.test(c))
}

/** Parse a GFM pipe table starting at `header` line; returns null when malformed. */
function parseTable(lines: string[], header: number): { node: HTMLElement; next: number } | null {
  if (header + 1 >= lines.length || !lines[header].includes("|") || !isTableSeparator(lines[header + 1])) return null
  const headCells = splitTableRow(lines[header])
  const sepCells = splitTableRow(lines[header + 1])
  if (headCells.length !== sepCells.length || !headCells.length) return null
  const colCount = headCells.length
  const wrap = el("div", "md-table-wrap")
  const table = el("table", "md-table")
  const thead = el("thead"), headRow = el("tr")
  for (const text of headCells) {
    const th = el("th", "")
    appendInline(th, text)
    headRow.append(th)
  }
  thead.append(headRow)
  const tbody = el("tbody")
  let i = header + 2
  while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
    const cells = splitTableRow(lines[i])
    if (cells.length !== colCount) break
    const tr = el("tr")
    for (const text of cells) {
      const td = el("td", "")
      appendInline(td, text)
      tr.append(td)
    }
    tbody.append(tr)
    i += 1
  }
  table.append(thead, tbody)
  wrap.append(table)
  return { node: wrap, next: i }
}

export function renderSafeMarkdown(text: string, onNotify?: (msg: string, tone: "success" | "error") => void): DocumentFragment {
  const frag = document.createDocumentFragment()
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n")
  let i = 0
  let para: string[] = []
  const flushPara = (): void => {
    if (!para.length) return
    const p = el("p", "md-p")
    appendInline(p, para.join("\n"))
    frag.append(p)
    para = []
  }

  while (i < lines.length) {
    const line = lines[i]
    const fence = FENCE_RE.exec(line)
    if (fence) {
      flushPara()
      const lang = fence[1] || "code"
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i])
        i += 1
      }
      if (i < lines.length) i += 1
      const rawCode = codeLines.join("\n")
      const wrap = el("div", "md-code-block")
      const head = el("div", "md-code-head")
      head.append(el("span", "md-code-lang", lang))
      const copyBtn = el("button", "btn btn-quiet btn-small md-code-copy", "复制")
      copyBtn.type = "button"
      copyBtn.dataset.mdCopy = ""
      copyBtn.onclick = () => {
        void copyText(rawCode).then((ok) => {
          copyBtn.textContent = ok ? "已复制" : "复制失败"
          onNotify?.(ok ? "代码已复制" : "复制失败，请手动选中代码复制", ok ? "success" : "error")
          window.setTimeout(() => { if (copyBtn.isConnected) copyBtn.textContent = "复制" }, 1800)
        })
      }
      head.append(copyBtn)
      const pre = el("pre", "md-code-pre")
      pre.append(el("code", "", rawCode))
      wrap.append(head, pre)
      frag.append(wrap)
      continue
    }
    const table = parseTable(lines, i)
    if (table) {
      flushPara()
      frag.append(table.node)
      i = table.next
      continue
    }
    const hd = HEADING_RE.exec(line)
    if (hd) {
      flushPara()
      const tag = hd[1].length === 1 ? "h3" : "h4"
      const h = el(tag, "md-heading")
      appendInline(h, hd[2])
      frag.append(h)
      i += 1
      continue
    }
    if (LIST_RE.test(line)) {
      flushPara()
      const ul = el("ul", "md-list")
      while (i < lines.length) {
        const m = LIST_RE.exec(lines[i])
        if (!m) break
        const li = el("li", "")
        appendInline(li, m[1])
        ul.append(li)
        i += 1
      }
      frag.append(ul)
      continue
    }
    if (!line.trim()) {
      flushPara()
      i += 1
      continue
    }
    para.push(line)
    i += 1
  }
  flushPara()
  return frag
}
