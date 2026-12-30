/**
 * 0.31.0 Minimal CSP-safe Markdown renderer (pure DOM API, O(n) state scanner).
 * Supports fenced code blocks (with language tag + dual-path copyText button),
 * inline code/bold/strikethrough/emphasis, ATX headings, ordered/unordered lists,
 * blockquotes, and GFM pipe tables (no automatic URL linking).
 */
import { copyText, el } from "../dom.js"

const FENCE_RE = /^```([A-Za-z0-9_+-]*)\s*$/
const HEADING_RE = /^(#{1,3})\s+(.+)$/
const LIST_RE = /^[-*]\s+(.+)$/
const OL_RE = /^\d+\.\s+(.+)$/
const QUOTE_RE = /^>\s?(.*)$/
const TABLE_SEP_CELL_RE = /^:?-{3,}:?$/

const BACKTICK = 96
const STAR = 42
const TILDE = 126
const UNDERSCORE = 95

function isSpace(cc: number): boolean {
  return cc === 32 || cc === 9 || cc === 10 || cc === 13
}

function isAsciiWord(cc: number): boolean {
  return (cc >= 48 && cc <= 57) || (cc >= 65 && cc <= 90) || (cc >= 97 && cc <= 122) || cc === 95
}

/** Build next-valid-position table in one backward linear pass (-1 when none). */
function nextTable(n: number, matches: (i: number) => boolean): Int32Array {
  const out = new Int32Array(n + 1)
  let next = -1
  for (let i = n - 1; i >= 0; i--) {
    if (matches(i)) next = i
    out[i] = next
  }
  out[n] = -1
  return out
}

interface InlineTables {
  nextCodeAll: Int32Array
  inCode: Uint8Array
  nextStrong: Int32Array
  nextDel: Int32Array
  nextStar: Int32Array
  nextUnder: Int32Array
}

/** Build all lookup tables once per inline block; all indices are absolute. */
function buildInlineTables(text: string): InlineTables {
  const n = text.length
  // Mark inline-code spans first so their contents never act as emphasis delimiters.
  const nextCodeAll = nextTable(n, (i) => text.charCodeAt(i) === BACKTICK)
  const inCode = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    if (text.charCodeAt(i) !== BACKTICK) continue
    const j = nextCodeAll[i + 1]
    if (j < 0) continue
    for (let k = i; k <= j; k++) inCode[k] = 1
    i = j
  }
  const free = (i: number) => i >= 0 && i < n && !inCode[i]
  const doubleClose = (ch: number) => (i: number) => free(i) && free(i + 1) &&
    text.charCodeAt(i) === ch && text.charCodeAt(i + 1) === ch &&
    i > 0 && !isSpace(text.charCodeAt(i - 1)) && text.charCodeAt(i - 1) !== ch
  return {
    nextCodeAll,
    inCode,
    nextStrong: nextTable(n, doubleClose(STAR)),
    nextDel: nextTable(n, doubleClose(TILDE)),
    nextStar: nextTable(n, (i) => free(i) &&
      text.charCodeAt(i) === STAR && (i === 0 || text.charCodeAt(i - 1) !== STAR) &&
      i > 0 && !isSpace(text.charCodeAt(i - 1)) && (i + 1 >= n || text.charCodeAt(i + 1) !== STAR)),
    nextUnder: nextTable(n, (i) => free(i) &&
      text.charCodeAt(i) === UNDERSCORE && (i + 1 >= n || !isAsciiWord(text.charCodeAt(i + 1))) &&
      i > 0 && !isSpace(text.charCodeAt(i - 1)) && text.charCodeAt(i - 1) !== UNDERSCORE),
  }
}

function appendInlineRange(parent: HTMLElement, text: string, from: number, to: number, depth: number, tables: InlineTables): void {
  const n = text.length
  if (from >= to) return
  if (depth >= 32) {
    parent.append(document.createTextNode(text.slice(from, to)))
    return
  }

  const { nextCodeAll, inCode, nextStrong, nextDel, nextStar, nextUnder } = tables
  const free = (i: number) => i >= 0 && i < n && !inCode[i]

  const canOpenDouble = (i: number, ch: number): boolean =>
    i + 2 < to && free(i) && free(i + 1) &&
    text.charCodeAt(i) === ch && text.charCodeAt(i + 1) === ch &&
    !isSpace(text.charCodeAt(i + 2)) && text.charCodeAt(i + 2) !== ch
  const canOpenStar = (i: number): boolean =>
    i + 1 < to && free(i) &&
    text.charCodeAt(i) === STAR && (i === 0 || text.charCodeAt(i - 1) !== STAR) &&
    text.charCodeAt(i + 1) !== STAR && !isSpace(text.charCodeAt(i + 1))
  const canOpenUnder = (i: number): boolean =>
    i + 1 < to && free(i) &&
    text.charCodeAt(i) === UNDERSCORE && (i === 0 || !isAsciiWord(text.charCodeAt(i - 1))) &&
    text.charCodeAt(i + 1) !== UNDERSCORE && !isSpace(text.charCodeAt(i + 1))

  let plain: string[] = []
  const flushPlain = (): void => {
    if (!plain.length) return
    parent.append(document.createTextNode(plain.join("")))
    plain = []
  }

  let i = from
  while (i < to) {
    const cc = text.charCodeAt(i)
    if (cc === BACKTICK) {
      const j = nextCodeAll[i + 1]
      if (j >= 0 && j < to) {
        flushPlain()
        parent.append(el("code", "md-inline-code", text.slice(i + 1, j)))
        i = j + 1
        continue
      }
      plain.push("`")
      i += 1
      continue
    }
    if (cc === STAR && text.charCodeAt(i + 1) === STAR && canOpenDouble(i, STAR)) {
      const j = nextStrong[i + 3]
      if (j >= 0 && j + 2 <= to && j > i + 2) {
        flushPlain()
        const strong = el("strong")
        appendInlineRange(strong, text, i + 2, j, depth + 1, tables)
        parent.append(strong)
        i = j + 2
        continue
      }
    }
    if (cc === TILDE && text.charCodeAt(i + 1) === TILDE && canOpenDouble(i, TILDE)) {
      const j = nextDel[i + 3]
      if (j >= 0 && j + 2 <= to && j > i + 2) {
        flushPlain()
        const del = el("del")
        appendInlineRange(del, text, i + 2, j, depth + 1, tables)
        parent.append(del)
        i = j + 2
        continue
      }
    }
    if (canOpenStar(i)) {
      const j = nextStar[i + 2]
      if (j >= 0 && j + 1 <= to && j > i + 1) {
        flushPlain()
        const em = el("em")
        appendInlineRange(em, text, i + 1, j, depth + 1, tables)
        parent.append(em)
        i = j + 1
        continue
      }
    }
    if (canOpenUnder(i)) {
      const j = nextUnder[i + 2]
      if (j >= 0 && j + 1 <= to && j > i + 1) {
        flushPlain()
        const em = el("em")
        appendInlineRange(em, text, i + 1, j, depth + 1, tables)
        parent.append(em)
        i = j + 1
        continue
      }
    }
    if ((cc === STAR && text.charCodeAt(i + 1) === STAR) || (cc === TILDE && text.charCodeAt(i + 1) === TILDE)) {
      plain.push(text[i] + text[i + 1])
      i += 2
    } else {
      plain.push(text[i])
      i += 1
    }
  }
  flushPlain()
}

function appendInline(parent: HTMLElement, text: string): void {
  appendInlineRange(parent, text, 0, text.length, 0, buildInlineTables(text))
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
      const code = el("code", "")
      if (lang === "diff" || lang === "patch") {
        code.className = "md-diff-code"
        for (const l of codeLines) {
          const cls = l.startsWith("+++") || l.startsWith("---") ? "" : l.startsWith("+") ? "md-diff-add" : l.startsWith("-") ? "md-diff-del" : l.startsWith("@@") ? "md-diff-hunk" : ""
          code.append(el("span", cls, l))
        }
      } else code.textContent = rawCode
      pre.append(code)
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
    if (OL_RE.test(line)) {
      flushPara()
      const ol = el("ol", "md-list md-ol")
      while (i < lines.length) {
        const m = OL_RE.exec(lines[i])
        if (!m) break
        const li = el("li", "")
        appendInline(li, m[1])
        ol.append(li)
        i += 1
      }
      frag.append(ol)
      continue
    }
    if (QUOTE_RE.test(line)) {
      flushPara()
      const quoteLines: string[] = []
      while (i < lines.length) {
        const m = QUOTE_RE.exec(lines[i])
        if (!m) break
        quoteLines.push(m[1])
        i += 1
      }
      const bq = el("blockquote", "md-quote")
      appendInline(bq, quoteLines.join("\n"))
      frag.append(bq)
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
