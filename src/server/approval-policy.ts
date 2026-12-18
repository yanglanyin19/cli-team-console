import { createHash } from "node:crypto"

export type ApprovalRiskLevel = "low_risk" | "high_risk"
export type ApprovalActor = "host" | "user"

export interface ApprovalClassification {
  riskLevel: ApprovalRiskLevel
  reasons: string[]
  allowHostApprove: boolean
  summaryZh: string
}

interface Rule {
  pattern: RegExp
  label: string
}

/** 敏感凭证路径/关键词：命中即高危，且禁止宿主代理自动放行。 */
const CREDENTIAL_RULES: Rule[] = [
  { pattern: /\.env\b/i, label: ".env 环境凭证文件" },
  { pattern: /\.ssh\b/i, label: ".ssh 密钥目录" },
  { pattern: /\.aws\b/i, label: ".aws 云凭证目录" },
  { pattern: /\.gemini\b/i, label: ".gemini 凭证目录" },
  { pattern: /\.kube\b/i, label: ".kube 集群凭证目录" },
  { pattern: /\.docker\b/i, label: ".docker 凭证目录" },
  { pattern: /\.git-credentials\b/i, label: ".git-credentials 凭据文件" },
  { pattern: /\bid_rsa\b/i, label: "id_rsa 私钥" },
  { pattern: /\bid_ed25519\b/i, label: "id_ed25519 私钥" },
]

/** 危险命令、远端写入与不可逆操作。 */
const DANGEROUS_RULES: Rule[] = [
  { pattern: /\bgit\s+push\b/i, label: "git push 远端写入" },
  { pattern: /\bgit\s+reset\s+--hard\b/i, label: "git reset --hard 不可逆回退" },
  { pattern: /\bgit\s+rebase\b/i, label: "git rebase 改写历史" },
  { pattern: /\bgit\s+merge\b/i, label: "git merge 合并写入" },
  { pattern: /\bgit\s+cherry-pick\b/i, label: "git cherry-pick 改写历史" },
  { pattern: /\bgit\s+worktree\s+remove\b/i, label: "git worktree remove 删除工作区" },
  { pattern: /\bgit\s+commit\b/i, label: "git commit 提交写入" },
  { pattern: /\brm\s+-(?:r[df]|f[rd])[a-z]*\b/i, label: "rm -rf / rm -fr 递归强制删除" },
  { pattern: /\bRemove-Item\b[^\n]*\s-Recurse\b/i, label: "Remove-Item -Recurse 递归删除" },
  { pattern: /\bdel\s+\/s\b/i, label: "del /s 递归删除" },
  { pattern: /\brd\s+\/s\b/i, label: "rd /s 递归删除目录" },
  { pattern: /\bformat\s+[A-Za-z]:\s*/i, label: "format 格式化磁盘" },
  { pattern: /\bdd\s+if=/i, label: "dd if= 原始设备写入" },
  { pattern: /\bsudo\b/i, label: "sudo 提权" },
  { pattern: /\brunas\b/i, label: "runas 提权" },
  { pattern: /\bInvoke-Expression\b/i, label: "Invoke-Expression 动态执行" },
  { pattern: /\biex\b/i, label: "iex 动态执行" },
  { pattern: /\|\s*(?:sh|bash|pwsh|powershell)\b/i, label: "管道到 shell 执行" },
  { pattern: /\bnpm\s+(?:install|i)\s+-g\b/i, label: "npm 全局安装" },
  { pattern: /\bnpm\s+-g\s+(?:install|i)\b/i, label: "npm 全局安装" },
  { pattern: /\bpnpm\s+add\s+-g\b/i, label: "pnpm 全局安装" },
  { pattern: /\byarn\s+global\b/i, label: "yarn 全局安装" },
  { pattern: /\bpip(?:3)?\s+install\s+--user\b/i, label: "pip 用户级全局安装" },
  { pattern: /\b(?:npm|pnpm|yarn|pip)\b[^\n]*\s--global\b/i, label: "包管理器全局写入" },
]

/** 未解析的 shell 语法：命令替换与重定向不得走低危白名单绕过审批。 */
const UNSAFE_SHELL_RULES: Rule[] = [
  { pattern: /\$\(/, label: "命令替换 $(...)" },
  { pattern: /`/, label: "反引号命令替换" },
  { pattern: />/, label: "输出重定向 > / >>" },
  { pattern: /</, label: "输入重定向 <" },
  { pattern: /\$\{/, label: "shell 变量展开 ${...}" },
]

/** 只有全部命令段都命中白名单时，才允许判为低危。 */
const SAFE_COMMAND_PREFIXES: RegExp[] = [
  /^npm\s+(?:test|run|ci)\b/i,
  /^npm\s+exec\s+--\s+(?:tsc|vitest|jest)\b/i,
  /^pnpm\s+(?:test|run|exec)\b/i,
  /^yarn\s+(?:test|run)\b/i,
  /^npx\s+(?:tsc|vitest|jest|eslint|prettier)\b/i,
  /^tsc(?:\.cmd)?(?:\s|$)/i,
  /^vitest(?:\.cmd)?(?:\s|$)/i,
  /^jest(?:\.cmd)?(?:\s|$)/i,
  /^pytest(?:\s|$)/i,
  /^python(?:\.exe)?\s+-m\s+pytest\b/i,
  /^go\s+test(?:\s|$)/i,
  /^cargo\s+test(?:\s|$)/i,
  /^git\s+(?:status|diff|log)(?:\s|$)/i,
  /^rg(?:\.exe)?(?:\s|$)/i,
  /^ls(?:\s|$)/i,
  /^cat(?:\s|$)/i,
  /^mkdir(?:\s|$)/i,
  /^(?:read_file|write_file|edit_file)(?:\s|$)/i,
]

/** 可安全视为“工具本体”的可执行文件名；其绝对路径不算工作区逃逸。 */
const SAFE_EXECUTABLES = new Set([
  "npm", "npm.cmd", "pnpm", "pnpm.cmd", "yarn", "yarn.cmd",
  "npx", "npx.cmd", "tsc", "tsc.cmd", "vitest", "vitest.cmd", "jest", "jest.cmd",
  "pytest", "python", "python.exe", "go", "go.exe", "cargo", "cargo.exe",
  "git", "git.exe", "rg", "rg.exe", "ls", "cat", "mkdir",
])

function toPosix(value: string): string {
  return value.replace(/\\/g, "/")
}

function stripQuotes(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1)
    }
  }
  return trimmed
}

function extractTokens(text: string): string[] {
  return (text.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map(stripQuotes).filter(Boolean)
}

function isHomeRelative(token: string): boolean {
  return toPosix(token).startsWith("~/")
}

function isAbsoluteLike(token: string): boolean {
  const posix = toPosix(token)
  return /^[A-Za-z]:\//.test(posix) || posix.startsWith("/")
}

function hasTraversal(token: string): boolean {
  const posix = toPosix(token)
  return posix === ".." || posix.startsWith("../") || posix.includes("/../") || posix.endsWith("/..")
}

/** 相对目标路径是否仍落在根工作区内；`..` 弹出根即判越界。 */
function staysWithinRoot(root: string, token: string): boolean {
  const rootParts = toPosix(root).split("/").filter((part) => part && part !== ".")
  const parts = [...rootParts]
  for (const part of toPosix(token).split("/")) {
    if (!part || part === ".") continue
    if (part === "..") {
      if (parts.length > rootParts.length) parts.pop()
      else return false
    } else {
      parts.push(part)
    }
  }
  return true
}

/** 规范化绝对路径用于前缀比较：统一分隔符、盘符小写并消解 `.` / `..`。 */
function normalizeAbsolute(token: string): string {
  const posix = toPosix(token).toLowerCase()
  const windows = /^([a-z]:)\//.exec(posix)
  const prefix = windows ? `${windows[1]}/` : "/"
  const rest = windows ? posix.slice(windows[0].length) : posix.replace(/^\/+/, "")
  const parts: string[] = []
  for (const part of rest.split("/")) {
    if (!part || part === ".") continue
    if (part === "..") {
      if (parts.length) parts.pop()
      continue
    }
    parts.push(part)
  }
  const joined = `${prefix}${parts.join("/")}`
  return joined.length > 1 ? joined.replace(/\/+$/, "") : joined
}

function isWithinAnyRoot(token: string, roots: string[]): boolean {
  const target = normalizeAbsolute(token)
  return roots.some((root) => {
    const allowed = normalizeAbsolute(root)
    const boundary = allowed.endsWith("/") ? allowed : `${allowed}/`
    return target === allowed || target.startsWith(boundary)
  })
}

function splitSegments(text: string): string[] {
  return text.split(/&&|\|\||[;\n|]/)
}

function isSafeSegment(segment: string): boolean {
  const trimmed = segment.trim()
  return SAFE_COMMAND_PREFIXES.some((pattern) => pattern.test(trimmed))
}

function executableName(token: string): string {
  const parts = toPosix(token).split("/")
  return parts[parts.length - 1].toLowerCase()
}

/**
 * 分级审批研判：严格 fail-closed。任何无法明确判定为安全工作区操作的输入
 * 都归入 high_risk，且不允许宿主代理自动放行。
 */
export function classifyApprovalRequest(input: {
  question: string
  command?: string
  tool?: string
  target?: string
  taskCwd: string
  worktreePath?: string
  channel: "acp" | "stdin"
}): ApprovalClassification {
  const reasons: string[] = []
  const addReason = (reason: string): void => {
    if (!reasons.includes(reason)) reasons.push(reason)
  }

  const command = typeof input.command === "string" ? input.command.trim() : ""
  const tool = typeof input.tool === "string" ? input.tool.trim() : ""
  const target = typeof input.target === "string" ? input.target.trim() : ""
  const question = typeof input.question === "string" ? input.question.trim() : ""
  const taskCwd = input.taskCwd
  const primaryRoot = input.worktreePath || taskCwd
  const allowedRoots = [...new Set([taskCwd, input.worktreePath].filter((item): item is string => !!item))]

  // 只有 command / tool 能证明“明确命令”；question 仅作为文本上下文参与风险扫描。
  const operationText = [command, tool].filter(Boolean).join(" ").trim()
  const combinedText = [question, command, tool, target].filter(Boolean).join("\n")

  for (const rule of CREDENTIAL_RULES) {
    if (rule.pattern.test(combinedText)) addReason(`涉及敏感凭证或密钥路径：${rule.label}`)
  }
  for (const rule of DANGEROUS_RULES) {
    if (rule.pattern.test(combinedText)) addReason(`命中高危操作：${rule.label}`)
  }
  for (const rule of UNSAFE_SHELL_RULES) {
    if (rule.pattern.test(combinedText)) addReason(`命中未解析 shell 语法：${rule.label}`)
  }
  if (/(?:^|[\s;&|/\\])node(?:\.exe)?(?:\s|$)/i.test(operationText)) {
    addReason("命中高危操作：禁止裸 node 执行")
  }
  if (/\bgit\s+clean\b/i.test(combinedText) && /(?:^|\s)-[a-z]*f\b/i.test(combinedText)) {
    addReason("命中高危操作：git clean 强制清理")
  }
  if (/\brm\b/i.test(combinedText) && /(?:^|\s)-r[a-z]*\b/i.test(combinedText) && /(?:^|\s)-f[a-z]*\b/i.test(combinedText)) {
    addReason("命中高危操作：rm 递归强制删除")
  }

  // 工作区逃逸：相对 `..` 上溯、用户主目录、以及工作区外的绝对路径。
  const commandTokens = extractTokens(operationText)
  const pathTokens = [...commandTokens, ...(target ? [target] : [])]
  for (let index = 0; index < pathTokens.length; index += 1) {
    const token = pathTokens[index]
    if (isHomeRelative(token)) {
      if (!allowedRoots.some((root) => root.startsWith("~"))) {
        addReason(`路径超出任务工作区：${token}`)
      }
      continue
    }
    if (hasTraversal(token) && !staysWithinRoot(primaryRoot, token)) {
      addReason(`路径超出任务工作区：${token}`)
    }
    if (isAbsoluteLike(token)) {
      const isFirstCommandToken = index === 0 && index < commandTokens.length
      if (isFirstCommandToken && SAFE_EXECUTABLES.has(executableName(token))) continue
      if (!isWithinAnyRoot(token, allowedRoots)) addReason(`路径超出任务工作区：${token}`)
    }
  }

  // stdin 通道无命令，或命令无法识别为安全工作区操作时，一律 fail-closed。
  if (input.channel === "stdin" && !command) {
    addReason("stdin 通道未提供明确命令，无法确认安全，按 fail-closed 判为高危")
  }
  if (!operationText) {
    addReason("未识别到明确的工作区命令或工具操作，按 fail-closed 判为高危")
  } else {
    for (const segment of splitSegments(operationText)) {
      if (!segment.trim()) continue
      if (!isSafeSegment(segment)) {
        addReason(`命令段不在安全工作区操作白名单内：${segment.trim().slice(0, 120)}`)
      }
    }
  }

  const highRisk = reasons.length > 0
  return {
    riskLevel: highRisk ? "high_risk" : "low_risk",
    reasons,
    allowHostApprove: !highRisk,
    summaryZh: highRisk
      ? `高危或权限外操作，宿主代理禁止自动放行；研判依据：${reasons.slice(0, 3).join("；")}`
      : "工作区内常规只读或开发操作，未发现凭证访问、破坏性命令或越界路径，可由宿主代理放行",
  }
}

/** 宿主代理只能放行低危；高危必须升级用户人工审批。驳回永远允许。 */
export function assertApprovalAuthority(input: {
  actor: ApprovalActor
  decision: "allow" | "deny"
  classification: ApprovalClassification
}): void {
  const { actor, decision, classification } = input
  if (actor === "host" && decision === "allow" && !classification.allowHostApprove) {
    const detail = classification.reasons.join("；") || classification.summaryZh
    throw new Error(`高危或权限外操作禁止宿主代理自动放行，必须升级用户人工审批：${detail}`)
  }
  // actor === "host" && decision === "deny"：宿主可直接驳回任意请求。
  // actor === "user"：allow / deny 均由用户决定。
}

/** 按 taskId / approvalId 字典序规范化后计算批次摘要，返回前 16 位十六进制。 */
export function computeApprovalBatchDigest(
  items: Array<{ taskId: string; approvalId: string; command?: string; question: string }>,
): string {
  const normalized = items
    .map((item) => ({
      taskId: item.taskId,
      approvalId: item.approvalId,
      command: item.command ?? "",
      question: item.question,
    }))
    .sort((a, b) => {
      if (a.taskId !== b.taskId) return a.taskId < b.taskId ? -1 : 1
      if (a.approvalId !== b.approvalId) return a.approvalId < b.approvalId ? -1 : 1
      if (a.command !== b.command) return a.command < b.command ? -1 : 1
      if (a.question !== b.question) return a.question < b.question ? -1 : 1
      return 0
    })
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex").slice(0, 16)
}
