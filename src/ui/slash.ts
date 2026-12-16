/**
 * Slash command palette helpers (0.21.0).
 *
 * Boundary:
 *  - console built-ins are handled locally (model/new/stop/clear/settings/help);
 *  - CLI-native commands are only suggested and inserted verbatim (pass-through);
 *    unknown slash commands are never intercepted and are sent as raw text;
 *  - skills attach to the console skillIds selection instead of being sent raw;
 *  - path-like tokens (e.g. /usr/bin, /mnt/c) are never intercepted.
 */
export type SlashGroup = "console" | "cli" | "skill"

export interface SlashItem {
  id: string
  label: string
  description: string
  group: SlashGroup
  /** Text inserted into the composer (pass-through commands include trailing space). */
  insertText?: string
  skillId?: string
  keywords?: string
}

export interface SlashDetection {
  /** Index of the leading slash in the input value. */
  start: number
  query: string
}

export interface SlashItemView extends SlashItem {
  score: number
}

export const CONSOLE_SLASH_COMMANDS: readonly SlashItem[] = [
  { id: "model", label: "/model", description: "切换模型：/model <模型ID>（控制台内置）", group: "console", insertText: "/model ", keywords: "model 模型" },
  { id: "new", label: "/new", description: "开启新对话（控制台内置）", group: "console", keywords: "new 新对话 清空会话" },
  { id: "stop", label: "/stop", description: "停止当前运行中的任务（控制台内置）", group: "console", keywords: "stop 停止 取消" },
  { id: "clear", label: "/clear", description: "清空输入框内容（控制台内置）", group: "console", keywords: "clear 清空" },
  { id: "settings", label: "/settings", description: "打开团队设置（控制台内置）", group: "console", keywords: "settings 设置" },
  { id: "help", label: "/help", description: "查看斜杠命令说明（控制台内置）", group: "console", keywords: "help 帮助 命令" },
]

export const CLI_NATIVE_SLASH_COMMANDS: readonly SlashItem[] = [
  { id: "compact", label: "/compact", description: "压缩上下文（CLI 原生，透传不拦截）", group: "cli", insertText: "/compact ", keywords: "compact 压缩 上下文" },
  { id: "undo", label: "/undo", description: "撤销上一步（CLI 原生，透传不拦截）", group: "cli", insertText: "/undo ", keywords: "undo 撤销" },
  { id: "init", label: "/init", description: "初始化项目说明（CLI 原生，透传不拦截）", group: "cli", insertText: "/init ", keywords: "init 初始化" },
  { id: "review", label: "/review", description: "代码审查（CLI 原生，透传不拦截）", group: "cli", insertText: "/review ", keywords: "review 审查" },
  { id: "cost", label: "/cost", description: "查看用量（CLI 原生，透传不拦截）", group: "cli", insertText: "/cost", keywords: "cost 用量" },
  { id: "doctor", label: "/doctor", description: "环境诊断（CLI 原生，透传不拦截）", group: "cli", insertText: "/doctor", keywords: "doctor 诊断" },
]

/**
 * Detect a command token at the caret. Returns null for paths (/usr/bin),
 * double slashes, absolute paths with a second slash, and non-command text.
 */
export function detectSlashToken(value: string, caret: number): SlashDetection | null {
  if (caret < 0) return null
  const before = value.slice(0, Math.min(caret, value.length))
  const match = /(?:^|\s)(\/[^\s]*)$/.exec(before)
  if (!match) return null
  const token = match[1]
  const start = before.length - token.length
  if (token.length > 64) return null
  // 出现第二个斜杠即为路径或 URL 片段（/usr/bin、//double、/mnt/c/x），
  // 绝不能拦截为命令；含路径分隔符的 token 一律按原文发送。
  if (token.indexOf("/", 1) !== -1) return null
  if (token.includes(String.fromCharCode(92))) return null
  if (!/^\/[A-Za-z0-9_.:-]*$/.test(token)) return null
  // 光标后面紧跟非空白字符时（例如在词中间），不当作命令补全触发。
  return { start, query: token.slice(1) }
}

/** Subsequence fuzzy score; higher is better, -1 means no match. */
export function fuzzyScore(query: string, target: string): number {
  const q = query.trim().toLowerCase()
  const t = target.toLowerCase()
  if (!q) return 1
  let score = 0
  let ti = 0
  let streak = 0
  for (let qi = 0; qi < q.length; qi += 1) {
    const ch = q[qi]
    const found = t.indexOf(ch, ti)
    if (found === -1) return -1
    if (found === ti) {
      streak += 1
      score += 4 + streak
    } else {
      streak = 0
      score += 1
    }
    ti = found + 1
  }
  if (t.includes(q)) score += 6
  if (t.startsWith(q)) score += 4
  return score - Math.max(0, t.length - q.length) * 0.01
}

export function filterSlashItems(
  query: string,
  extra: readonly SlashItem[] = [],
): SlashItemView[] {
  const pool: SlashItem[] = [...CONSOLE_SLASH_COMMANDS, ...CLI_NATIVE_SLASH_COMMANDS, ...extra]
  const ranked: SlashItemView[] = []
  for (const item of pool) {
    const haystacks = [item.id, item.label, item.keywords ?? "", item.description]
    let best = -1
    for (const haystack of haystacks) {
      best = Math.max(best, fuzzyScore(query, haystack))
    }
    if (best >= 0) ranked.push({ ...item, score: best })
  }
  const groupOrder: Record<SlashGroup, number> = { console: 0, cli: 1, skill: 2 }
  ranked.sort((a, b) => {
    if (groupOrder[a.group] !== groupOrder[b.group]) return groupOrder[a.group] - groupOrder[b.group]
    if (b.score !== a.score) return b.score - a.score
    return a.id.localeCompare(b.id)
  })
  return ranked
}

export function slashSkillItems(skills: ReadonlyArray<{ id: string; name: string; description?: string }>): SlashItem[] {
  return skills.slice(0, 40).map((skill) => ({
    id: `skill:${skill.id}`,
    label: `/${skill.name || skill.id}`,
    description: `${skill.description || "技能"}（挂载到本轮技能注入）`,
    group: "skill" as const,
    skillId: skill.id,
    keywords: skill.id,
  }))
}
