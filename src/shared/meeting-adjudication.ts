/**
 * 主席终裁纯函数解析器（无 I/O、无副作用、不依赖 Node 内置模块）。
 * 用于容错处理 CLI 硬换行、被拆开的节标题、跨行粗体以及编号条目下的缩进子项，
 * 并基于真实解析质量信号给出 parseStatus 与可读的 parseWarnings。
 */

export interface AdjudicationRejectedDissent {
  providerId?: string
  point: string
  reason: string
}

export interface AdjudicationParseResult {
  adoptedPoints: string[]
  rejectedDissents: AdjudicationRejectedDissent[]
  openRisks: string[]
  parseStatus: "ok" | "needs_human_confirmation"
  parseWarnings: string[]
  /** 与输入逐字相等，服务器用它写 chairFinalText。 */
  sourceText: string
}

type SectionKey = "adopted" | "rejected" | "risks"

interface SectionDefinition {
  key: SectionKey
  index: number
  title: string
  canonical: string
}

const SECTION_DEFINITIONS: readonly SectionDefinition[] = [
  { key: "adopted", index: 1, title: "采纳", canonical: "【采纳】" },
  { key: "rejected", index: 2, title: "未采纳异议", canonical: "【未采纳异议】" },
  { key: "risks", index: 3, title: "残余风险", canonical: "【残余风险】" },
]

const TITLE_TO_DEFINITION = new Map<string, SectionDefinition>(
  SECTION_DEFINITIONS.map((def) => [def.title, def]),
)

const CANONICAL_TO_DEFINITION = new Map<string, SectionDefinition>(
  SECTION_DEFINITIONS.map((def) => [def.canonical, def]),
)

/**
 * 构造匹配被硬换行或空白拆开的节标题正则，例如：
 * - `【采纳\n】`
 * - `【未\n采纳异议】`
 * - `【采纳]】` / `[采纳]` / `## 【采纳】`
 */
const SECTION_HEADER_REGEX = new RegExp(
  `(^|\\n)[ \\t]*(?:#{1,6}[ \\t]*)?(?:\\*{1,2})?[【\\[]\\s*(${SECTION_DEFINITIONS.map((def) =>
    Array.from(def.title).join("\\s*"),
  ).join("|")})\\s*[】\\]][】\\]]?(?:\\*{1,2})?[：:]?(?:\\*{1,2})?[ \\t]*([^\\n]*)`,
  "g",
)

/**
 * 识别任意形如 `【…】` / `[…]` 的节标题行（允许前导空白、`#` 标题前缀、`**` 粗体包裹、后接 `：`/`:`）。
 * 用于在切节阶段终止上一节，防止未知节内容静默并入上一节。
 */
const GENERIC_SECTION_HEADER_REGEX =
  /^[ \t]*(?:#{1,6}[ \t]*)?(?:\*{1,2})?[【\[][ \t]*([^】\]\r\n]+?)[ \t]*[】\]][】\]]?(?:(?:\*{1,2})?[：:](?:\*{1,2})?[ \t]*.*|(?:\*{1,2})?[ \t]*)$/

/**
 * 识别未闭合的节标题起始碎片（如 `[未采`、`【残余`、`## **[未采`），
 * 防止无闭合括号的标题碎片及后续列表项被合并进上一节。
 */
const UNCLOSED_SECTION_HEADER_REGEX =
  /^[ \t]*(?:#{1,6}[ \t]*)?(?:\*{1,2})?[【\[][ \t]*([^】\]\{\}",\[\r\n]+)$/

function extractGenericSectionTitle(line: string): string | null {
  const match = GENERIC_SECTION_HEADER_REGEX.exec(line)
  if (!match) return null
  const title = match[1].trim()
  return title.length > 0 ? title : null
}

function extractUnclosedSectionTitle(line: string): string | null {
  const match = UNCLOSED_SECTION_HEADER_REGEX.exec(line)
  if (!match) return null
  const fragment = match[1].trim()
  return fragment.length > 0 ? fragment.slice(0, 40) : null
}

/** 第一步：把被硬换行拆开或存在中英文括号差异的节标题归一化为独占一行的标准标题。 */
function normalizeSectionHeaders(text: string): string {
  const unixText = text.replace(/\r\n?/g, "\n")
  return unixText.replace(
    SECTION_HEADER_REGEX,
    (_match, prefix: string, rawTitle: string, trailing: string) => {
      const compactTitle = rawTitle.replace(/\s+/g, "")
      const def = TITLE_TO_DEFINITION.get(compactTitle)
      if (!def) return _match
      const rest = trailing.trim()
      return rest ? `${prefix}${def.canonical}\n${rest}` : `${prefix}${def.canonical}`
    },
  )
}

/**
 * 检查累积文本中是否存在未闭合的 `**` 粗体跨度。
 * 忽略反引号行内代码片段以及反斜杠转义，避免误判。
 */
function hasUnclosedBold(text: string): boolean {
  let inCode = false
  let boldOpen = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === "\\") {
      i++
      continue
    }
    if (ch === "`") {
      inCode = !inCode
      continue
    }
    if (!inCode && ch === "*" && text[i + 1] === "*") {
      boldOpen = !boldOpen
      i++
    }
  }
  return boldOpen
}

interface RawSectionItem {
  kind: "numbered" | "bullet"
  indent: number
  raw: string
}

interface ParsedSection {
  items: string[]
  warnings: string[]
}

/**
 * 第二步：在单节内按列表标记合并硬换行。
 * 规则：
 * 1. 仅当 `-` / `*` / `•` 后跟空格，且不处于未闭合 `**` 粗体跨度内时，才视为项目标记；
 * 2. 编号条目（`数字` 后跟 `.` / `、` / `）` / `)`）下的缩进子项（如 `   - P0：…`）并入父条目，不提升为同级条目；
 * 3. 空条目直接丢弃并记录丢弃计数到 warnings。
 */
function parseSectionLines(def: SectionDefinition, lines: string[]): ParsedSection {
  const items: string[] = []
  const warnings: string[] = []
  let current: RawSectionItem | null = null
  let emptyCount = 0
  let unclosedBoldCount = 0
  let strayLineCount = 0

  const flushCurrent = () => {
    if (!current) return
    const cleaned = current.raw.trim()
    current = null
    if (!cleaned) {
      emptyCount++
      return
    }
    if (hasUnclosedBold(cleaned)) {
      unclosedBoldCount++
    }
    items.push(cleaned)
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    // 跳过纯空白行，不打断当前父条目与其缩进子项的连接
    if (line.trim().length === 0) continue

    const inBold = current !== null && hasUnclosedBold(current.raw)

    if (!inBold) {
      // 1. 检查无序列表标记：必须为 `-` / `*` / `•` 后紧跟空格或制表符
      const bulletMatch = /^([ \t]*)([-*•])[ \t](.*)$/.exec(line)
      if (bulletMatch) {
        const indent = bulletMatch[1].length
        const marker = bulletMatch[2]
        const content = bulletMatch[3]

        // 位于父条目（尤其是编号条目）之下的缩进子项并入父条目，不提升为同级条目
        if (current !== null && indent > current.indent) {
          current.raw = current.raw
            ? `${current.raw}\n${marker} ${content}`
            : `${marker} ${content}`
          continue
        }

        flushCurrent()
        current = { kind: "bullet", indent, raw: content }
        continue
      }

      // 2. 检查编号条目：
      // - `数字+.` 后跟空格、非小数/英文标识符字符，或独占一行（保留硬换行把 `1.` 拆成两行的兼容）
      // - `数字` 后跟 `、` / `）` / `)`（允许紧跟正文、可选空白或独占一行）
      const numberedMatch =
        /^([ \t]*)(\d+)(?:(\.)(?:[ \t]+(.*)|([^\dA-Za-z_.\s].*)|$)|([、）\)])[ \t]*(.*))$/.exec(
          line,
        )
      if (numberedMatch) {
        const indent = numberedMatch[1].length
        const num = numberedMatch[2]
        const dotMarker = numberedMatch[3]
        const cjkMarker = numberedMatch[6]
        const marker = dotMarker ?? cjkMarker ?? "."
        const inlineContent =
          dotMarker !== undefined ? (numberedMatch[4] ?? numberedMatch[5]) : (numberedMatch[7] ?? "")
        const hasInlineContent = inlineContent !== undefined
        const nextLine = lines[i + 1]
        const isStandaloneNumber =
          !hasInlineContent &&
          (current === null || (nextLine !== undefined && !/^\d/.test(nextLine)))

        if (hasInlineContent || isStandaloneNumber) {
          const content = inlineContent ?? ""
          if (current !== null && indent > current.indent) {
            const prefix = marker === "." ? `${num}. ` : `${num}${marker}`
            current.raw = current.raw
              ? `${current.raw}\n${prefix}${content}`
              : `${prefix}${content}`
            continue
          }

          flushCurrent()
          current = { kind: "numbered", indent, raw: content }
          continue
        }
      }
    }

    // 3. 普通续行：直接无损拼接（还原硬换行切开的词与标点）；若尚未进入任何条目则记为游离文本
    if (current !== null) {
      if (current.raw.length === 0) {
        current.raw = line.trimStart()
      } else {
        current.raw += line
      }
    } else {
      strayLineCount++
    }
  }

  flushCurrent()

  if (emptyCount > 0) {
    warnings.push(`第 ${def.index} 节（${def.title}）发现 ${emptyCount} 个空条目，已丢弃`)
  }
  if (unclosedBoldCount > 0) {
    warnings.push(`第 ${def.index} 节（${def.title}）存在 ${unclosedBoldCount} 个未闭合的粗体标记`)
  }
  if (strayLineCount > 0) {
    warnings.push(`第 ${def.index} 节（${def.title}）存在 ${strayLineCount} 行无法归属列表条目的游离文本`)
  }

  return { items, warnings }
}

/**
 * 查找【未采纳异议】中分隔“异议要点”与“未采纳理由”的顶层冒号位置。
 * 跳过括号（中文/英文）及行内反引号内部的冒号，并避开 `://` 协议分隔符。
 */
function findDissentSeparator(entry: string): number {
  let parenDepth = 0
  let inCode = false
  for (let i = 0; i < entry.length; i++) {
    const ch = entry[i]
    if (ch === "`") {
      inCode = !inCode
      continue
    }
    if (inCode) continue
    if (ch === "(" || ch === "（") {
      parenDepth++
      continue
    }
    if ((ch === ")" || ch === "）") && parenDepth > 0) {
      parenDepth--
      continue
    }
    if (parenDepth > 0) continue
    if (ch === "：") return i
    if (ch === ":" && entry.slice(i, i + 3) !== "://") return i
  }
  return -1
}

type SplitSectionState =
  | { kind: "none" }
  | { kind: "standard"; key: SectionKey }
  | { kind: "unknown" }
  | { kind: "duplicate" }

/** 第三步：按归一化后的标准节标题切分三节，同时识别未知节标题与节外文本。 */
function splitNormalizedSections(normalizedText: string): {
  sections: Map<SectionKey, string[]>
  warnings: string[]
} {
  const sections = new Map<SectionKey, string[]>()
  const warnings: string[] = []
  const seenCounts = new Map<SectionKey, number>()
  let state: SplitSectionState = { kind: "none" }
  let outsideLineCount = 0

  for (const line of normalizedText.split("\n")) {
    const trimmed = line.trim()
    const def = CANONICAL_TO_DEFINITION.get(trimmed)
    if (def) {
      const count = (seenCounts.get(def.key) ?? 0) + 1
      seenCounts.set(def.key, count)
      if (count > 1) {
        warnings.push(`${def.canonical}节重复出现（第 ${count} 次），重复节内容未并入首次出现的节，需人工确认`)
        state = { kind: "duplicate" }
      } else {
        sections.set(def.key, [])
        state = { kind: "standard", key: def.key }
      }
      continue
    }

    const unknownTitle = extractGenericSectionTitle(line)
    if (unknownTitle !== null) {
      warnings.push(`发现未知节标题「${unknownTitle}」，其内容未并入任何节，需人工确认`)
      state = { kind: "unknown" }
      continue
    }

    const unclosedFragment = extractUnclosedSectionTitle(line)
    if (unclosedFragment !== null) {
      warnings.push(`发现未闭合的节标题片段「${unclosedFragment}」，其内容未并入任何节，需人工确认`)
      state = { kind: "unknown" }
      continue
    }

    if (state.kind === "standard") {
      sections.get(state.key)!.push(line)
    } else if (state.kind === "none" && trimmed.length > 0) {
      outsideLineCount++
    }
  }

  if (outsideLineCount > 0) {
    warnings.push(`发现 ${outsideLineCount} 行位于任何节标题之外的文本，未并入任何节，需人工确认`)
  }

  for (const def of SECTION_DEFINITIONS) {
    if (!sections.has(def.key)) {
      warnings.push(`缺少${def.canonical}节`)
    }
  }

  return { sections, warnings }
}

/**
 * 解析主席终裁文本为结构化采纳要点、未采纳异议与残余风险。
 * sourceText 始终与输入逐字相等，不做任何 trim 或归一化修改。
 */
export function parseAdjudicationText(text: string): AdjudicationParseResult {
  if (typeof text !== "string") {
    return {
      adoptedPoints: [],
      rejectedDissents: [],
      openRisks: [],
      parseStatus: "needs_human_confirmation",
      parseWarnings: ["输入不是有效字符串，无法解析主席终裁"],
      sourceText: text,
    }
  }

  const sourceText = text
  if (text.trim().length === 0) {
    return {
      adoptedPoints: [],
      rejectedDissents: [],
      openRisks: [],
      parseStatus: "needs_human_confirmation",
      parseWarnings: ["主席终裁内容为空"],
      sourceText,
    }
  }

  const normalized = normalizeSectionHeaders(text)
  const { sections, warnings } = splitNormalizedSections(normalized)

  const adoptedPoints: string[] = []
  const rejectedDissents: AdjudicationRejectedDissent[] = []
  const openRisks: string[] = []

  // 解析第 1 节：采纳
  const adoptedDef = SECTION_DEFINITIONS[0]
  if (sections.has("adopted")) {
    const parsed = parseSectionLines(adoptedDef, sections.get("adopted")!)
    warnings.push(...parsed.warnings)
    for (const [idx, item] of parsed.items.entries()) {
      if (item.length < 2) {
        warnings.push(`第 1 节（采纳）第 ${idx + 1} 条过短（疑似碎片），需人工确认`)
      }
      adoptedPoints.push(item)
    }
    if (adoptedPoints.length === 0) {
      warnings.push("第 1 节（采纳）未解析出有效条目")
    }
  }

  // 解析第 2 节：未采纳异议（严禁伪造空 point 或“未说明理由”）
  const rejectedDef = SECTION_DEFINITIONS[1]
  if (sections.has("rejected")) {
    const parsed = parseSectionLines(rejectedDef, sections.get("rejected")!)
    warnings.push(...parsed.warnings)
    for (const [idx, entry] of parsed.items.entries()) {
      const sepIndex = findDissentSeparator(entry)
      if (sepIndex < 0) {
        warnings.push(
          `第 2 节（未采纳异议）第 ${idx + 1} 条缺少冒号分隔（“异议：理由”），拒绝伪造理由，需人工确认`,
        )
        continue
      }
      const point = entry.slice(0, sepIndex).trim()
      const reason = entry.slice(sepIndex + 1).trim()
      if (!point || point.length < 2) {
        warnings.push(
          `第 2 节（未采纳异议）第 ${idx + 1} 条异议要点为空或疑似碎片，已跳过，需人工确认`,
        )
        continue
      }
      if (!reason || reason === "未说明理由") {
        warnings.push(
          `第 2 节（未采纳异议）第 ${idx + 1} 条缺少有效未采纳理由，拒绝伪造理由，需人工确认`,
        )
        continue
      }
      rejectedDissents.push({ point, reason })
    }
  }

  // 解析第 3 节：残余风险
  const risksDef = SECTION_DEFINITIONS[2]
  if (sections.has("risks")) {
    const parsed = parseSectionLines(risksDef, sections.get("risks")!)
    warnings.push(...parsed.warnings)
    for (const [idx, item] of parsed.items.entries()) {
      if (item.length < 2) {
        warnings.push(`第 3 节（残余风险）第 ${idx + 1} 条过短（疑似碎片），需人工确认`)
      }
      openRisks.push(item)
    }
  }

  const parseStatus = warnings.length === 0 ? "ok" : "needs_human_confirmation"

  return {
    adoptedPoints,
    rejectedDissents,
    openRisks,
    parseStatus,
    parseWarnings: warnings,
    sourceText,
  }
}
