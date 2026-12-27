const SVG_NS = "http://www.w3.org/2000/svg"

export type Shape =
  | { tag: "path"; d: string; fill?: string }
  | { tag: "circle"; cx: number; cy: number; r: number; fill?: string }
  | { tag: "rect"; x: number; y: number; width: number; height: number; rx?: number; fill?: string }

export type IconName =
  | "office"
  | "dialogs"
  | "refresh"
  | "settings"
  | "close"
  | "stop"
  | "chevronDown"
  | "chevronLeft"
  | "chevronRight"
  | "arrowUpRight"
  | "download"
  | "copy"
  | "check"
  | "alert"
  | "clock"
  | "terminal"
  | "folder"
  | "branch"
  | "cpu"
  | "shield"
  | "upload"
  | "plus"
  | "search"
  | "coffee"
  | "user"
  | "key"
  | "list"
  | "external"
  | "sparkle"
  | "moon"
  | "sun"
  | "users"
  | "play"
  | "send"
  | "message"
  | "book"
  | "flag"

const ICONS: Record<IconName, Shape[]> = {
  office: [
    { tag: "rect", x: 3, y: 3, width: 7, height: 7, rx: 1.4 },
    { tag: "rect", x: 14, y: 3, width: 7, height: 7, rx: 1.4 },
    { tag: "rect", x: 3, y: 14, width: 7, height: 7, rx: 1.4 },
    { tag: "rect", x: 14, y: 14, width: 7, height: 7, rx: 1.4 },
  ],
  dialogs: [
    { tag: "path", d: "M4 5.5h16v10H9l-5 4z" },
    { tag: "path", d: "M8.5 9.5h7M8.5 12.5h4.5" },
  ],
  refresh: [
    { tag: "path", d: "M20 7v5h-5" },
    { tag: "path", d: "M19 12a7.5 7.5 0 1 0-2.2 5.3" },
  ],
  settings: [
    { tag: "circle", cx: 12, cy: 12, r: 3.2 },
    { tag: "path", d: "M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1-2.4 2.4-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5v.2h-3.4v-.2a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1-2.4-2.4.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H4v-3.4h.2a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1 2.4-2.4.1.1a1.6 1.6 0 0 0 1.8.3 1.6 1.6 0 0 0 1-1.5V4h3.4v.2a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1 2.4 2.4-.1.1a1.6 1.6 0 0 0-.3 1.8 1.6 1.6 0 0 0 1.5 1h.2v3.4h-.2a1.6 1.6 0 0 0-1.5 1z" },
  ],
  close: [{ tag: "path", d: "M6 6l12 12M18 6L6 18" }],
  stop: [{ tag: "rect", x: 6, y: 6, width: 12, height: 12, rx: 2 }],
  chevronDown: [{ tag: "path", d: "M6 9l6 6 6-6" }],
  chevronLeft: [{ tag: "path", d: "M15 5l-7 7 7 7" }],
  chevronRight: [{ tag: "path", d: "M9 5l7 7-7 7" }],
  arrowUpRight: [{ tag: "path", d: "M7 17L17 7M8 7h9v9" }],
  download: [
    { tag: "path", d: "M12 3v11" },
    { tag: "path", d: "M8 10.5l4 4 4-4" },
    { tag: "path", d: "M4 18.5h16" },
  ],
  copy: [
    { tag: "rect", x: 8, y: 8, width: 12, height: 12, rx: 2 },
    { tag: "path", d: "M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" },
  ],
  check: [{ tag: "path", d: "M5 12.5l4.5 4.5L19 6.5" }],
  alert: [
    { tag: "path", d: "M12 3.5L21 20H3z" },
    { tag: "path", d: "M12 9v4.5M12 16.8v.2" },
  ],
  clock: [
    { tag: "circle", cx: 12, cy: 12, r: 8.5 },
    { tag: "path", d: "M12 7.5V12l3 2" },
  ],
  terminal: [
    { tag: "rect", x: 3, y: 4, width: 18, height: 16, rx: 2.5 },
    { tag: "path", d: "M7 9l3 3-3 3M12.5 15H17" },
  ],
  folder: [{ tag: "path", d: "M3 7.5A2 2 0 0 1 5 5.5h4l2 2h8a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" }],
  branch: [
    { tag: "circle", cx: 6, cy: 5, r: 2.2 },
    { tag: "circle", cx: 6, cy: 19, r: 2.2 },
    { tag: "circle", cx: 18, cy: 7, r: 2.2 },
    { tag: "path", d: "M6 7.2v9.6M8.2 5H13a5 5 0 0 1 5 5v7" },
  ],
  cpu: [
    { tag: "rect", x: 6, y: 6, width: 12, height: 12, rx: 2 },
    { tag: "path", d: "M9.5 3v3M14.5 3v3M9.5 18v3M14.5 18v3M3 9.5h3M3 14.5h3M18 9.5h3M18 14.5h3" },
  ],
  shield: [
    { tag: "path", d: "M12 3l7 2.5v5.7c0 4.3-3 7.3-7 9.3-4-2-7-5-7-9.3V5.5z" },
    { tag: "path", d: "M9 11.8l2 2 4-4.2" },
  ],
  upload: [
    { tag: "path", d: "M12 16V4" },
    { tag: "path", d: "M8 8l4-4 4 4" },
    { tag: "path", d: "M4 17v2.5h16V17" },
  ],
  plus: [{ tag: "path", d: "M12 5v14M5 12h14" }],
  search: [
    { tag: "circle", cx: 10.5, cy: 10.5, r: 6.5 },
    { tag: "path", d: "M15.5 15.5L21 21" },
  ],
  coffee: [
    { tag: "path", d: "M4 8h13v6.5A5.5 5.5 0 0 1 11.5 20h-2A5.5 5.5 0 0 1 4 14.5z" },
    { tag: "path", d: "M17 9h1.5a2.5 2.5 0 0 1 0 5H17" },
    { tag: "path", d: "M7 4.5c.6.6.6 1.4 0 2M11 4.5c.6.6.6 1.4 0 2" },
  ],
  user: [
    { tag: "circle", cx: 12, cy: 8.5, r: 3.5 },
    { tag: "path", d: "M5.5 20c.6-3.7 3-5.5 6.5-5.5s5.9 1.8 6.5 5.5" },
  ],
  key: [
    { tag: "circle", cx: 8, cy: 8, r: 4 },
    { tag: "path", d: "M10.8 10.8L20 20M15.5 15.5l2-2M18 18l2-2" },
  ],
  list: [
    { tag: "path", d: "M8 6h13M8 12h13M8 18h13" },
    { tag: "path", d: "M3.5 6h.1M3.5 12h.1M3.5 18h.1" },
  ],
  external: [
    { tag: "path", d: "M14 4h6v6" },
    { tag: "path", d: "M20 4l-9 9" },
    { tag: "path", d: "M18 13.5V19a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 19V7.5A1.5 1.5 0 0 1 5 6h5.5" },
  ],
  sparkle: [
    { tag: "path", d: "M12 3l1.8 5.7L19.5 10.5l-5.7 1.8L12 18l-1.8-5.7L4.5 10.5l5.7-1.8z" },
  ],
  moon: [{ tag: "path", d: "M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5z" }],
  sun: [
    { tag: "circle", cx: 12, cy: 12, r: 4 },
    { tag: "path", d: "M12 2v2.5M12 19.5V22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M2 12h2.5M19.5 12H22M4.9 19.1l1.8-1.8M17.3 6.7l1.8-1.8" },
  ],
  users: [
    { tag: "circle", cx: 9, cy: 8, r: 3.2 },
    { tag: "path", d: "M3.5 19c.5-3.3 2.7-5 5.5-5s5 1.7 5.5 5" },
    { tag: "path", d: "M16 5.2a3 3 0 0 1 0 5.6M17.5 19c-.2-2-.9-3.5-2.1-4.4 2.5-.2 4.6 1.4 5.1 4.4" },
  ],
  play: [{ tag: "path", d: "M7 4.5l12 7.5-12 7.5z" }],
  send: [{ tag: "path", d: "M4 12l16-8-6 16-3.5-6.5z" }],
  message: [
    { tag: "path", d: "M4 5.5h16v10H9l-5 4z" },
  ],
  book: [
    { tag: "path", d: "M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15H6.5A2.5 2.5 0 0 0 4 20.5z" },
    { tag: "path", d: "M4 20.5A2.5 2.5 0 0 1 6.5 18H20v3H6.5" },
  ],
  flag: [
    { tag: "path", d: "M5 21V4M5 4h11l-1.5 3.5L16 11H5" },
  ],
}

export function icon(name: IconName, size = 14): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg")
  svg.setAttribute("viewBox", "0 0 24 24")
  svg.setAttribute("width", String(size))
  svg.setAttribute("height", String(size))
  svg.setAttribute("fill", "none")
  svg.setAttribute("stroke", "currentColor")
  svg.setAttribute("stroke-width", "1.8")
  svg.setAttribute("stroke-linecap", "round")
  svg.setAttribute("stroke-linejoin", "round")
  svg.setAttribute("aria-hidden", "true")
  svg.setAttribute("focusable", "false")
  svg.classList.add("icon")
  for (const shape of ICONS[name]) {
    const node = document.createElementNS(SVG_NS, shape.tag)
    if (shape.tag === "path") {
      node.setAttribute("d", shape.d)
    } else if (shape.tag === "circle") {
      node.setAttribute("cx", String(shape.cx))
      node.setAttribute("cy", String(shape.cy))
      node.setAttribute("r", String(shape.r))
    } else {
      node.setAttribute("x", String(shape.x))
      node.setAttribute("y", String(shape.y))
      node.setAttribute("width", String(shape.width))
      node.setAttribute("height", String(shape.height))
      if (shape.rx) node.setAttribute("rx", String(shape.rx))
    }
    if (shape.fill) node.setAttribute("fill", shape.fill)
    svg.appendChild(node)
  }
  return svg
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

export function append(parent: Node, ...children: Node[]): void {
  for (const child of children) parent.appendChild(child)
}

export function clear(node: Node): void {
  while (node.firstChild) node.removeChild(node.firstChild)
}

export function button(className: string, label?: string, iconName?: IconName): HTMLButtonElement {
  const btn = el("button", className)
  btn.type = "button"
  if (iconName) btn.appendChild(icon(iconName, 14))
  if (label !== undefined) {
    const span = el("span", "btn-label", label)
    btn.appendChild(span)
  }
  return btn
}

export function iconButton(label: string, iconName: IconName, className = "icon-btn"): HTMLButtonElement {
  const btn = button(className)
  btn.appendChild(icon(iconName, 15))
  btn.title = label
  btn.setAttribute("aria-label", label)
  return btn
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback
}

export function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

export function basename(value: string): string {
  const cleaned = value.replace(/[\\/]+$/, "")
  const idx = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"))
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned
}

export function skillLabel(value: string, catalog?: Map<string, string>): string {
  const direct = catalog?.get(value)
  if (direct) return direct
  const tail = basename(value).replace(/\.md$/i, "")
  return tail || value
}

const timeFormat = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })
const dateTimeFormat = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
})

export function parseDate(value: string | undefined): Date | null {
  if (!value) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

export function fmtTime(value: string | undefined): string {
  const date = parseDate(value)
  return date ? timeFormat.format(date) : "—"
}

export function fmtDateTime(value: string | undefined): string {
  const date = parseDate(value)
  return date ? dateTimeFormat.format(date) : "—"
}

export function fmtElapsed(start: string | undefined, end: string | undefined): string {
  const a = parseDate(start)
  if (!a) return "—"
  const b = parseDate(end) ?? new Date()
  const seconds = Math.max(0, Math.round((b.getTime() - a.getTime()) / 1000))
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`
  const hours = Math.floor(minutes / 60)
  return `${hours} 时 ${minutes % 60} 分`
}

export function truncateMiddle(value: string, head = 18, tail = 10): string {
  if (value.length <= head + tail + 1) return value
  return `${value.slice(0, head)}…${value.slice(-tail)}`
}

export function safeFileName(value: string): string {
  const cleaned = value.replace(/[^\w.\-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "")
  return cleaned || "cli-team-export"
}

export function downloadBlob(filename: string, text: string, mime: string): void {
  const blob = new Blob([text], { type: `${mime};charset=utf-8` })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement("a")
  anchor.href = url
  anchor.download = filename
  anchor.rel = "noopener"
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1500)
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* fall through to legacy path */
  }
  try {
    const area = document.createElement("textarea")
    area.value = text
    area.setAttribute("readonly", "")
    area.style.position = "fixed"
    area.style.top = "-1000px"
    area.style.opacity = "0"
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand("copy")
    area.remove()
    return ok
  } catch {
    return false
  }
}

export function prefersReducedMotion(): boolean {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false
}

export function setText(node: Element, value: string): void {
  if (node.textContent !== value) node.textContent = value
}

export function mkDiv(cls: string, ...children: Node[]): HTMLDivElement {
  const node = el("div", cls)
  node.append(...children)
  return node
}

export function onEvt<T extends HTMLElement>(target: T, type: string, listener: (event: never) => void, options?: boolean | AddEventListenerOptions): T {
  target.addEventListener(type, listener as EventListener, options)
  return target
}
