/**
 * Antigravity permission policy — pure assembly only.
 *
 * This module never touches the filesystem, the process table or the network.
 * It turns a declared profile into the exact `--settings` payload the CLI
 * accepts and answers the few gate questions around unrestricted mode. Keeping
 * it pure is deliberate: every rule can be unit-tested without a real machine.
 */
import type { AntigravityPermissionProfile } from "../shared/types.js"

export interface SandboxCapabilityResult {
  available: boolean | "probe"
  platform: string
  reason?: string
}

/** Coarse sandbox availability from the platform and OS release string. */
export function detectSandboxCapability(platform: string, release: string): SandboxCapabilityResult {
  if (platform === "darwin") {
    return { available: true, platform, reason: "macOS sandbox-exec available" }
  }
  if (platform === "linux") {
    return { available: "probe", platform }
  }
  if (platform === "win32") {
    const parts = String(release ?? "").split(".")
    const rawBuild = parts[2]
    const build = rawBuild !== undefined && /^\d+$/.test(rawBuild) ? Number(rawBuild) : NaN
    if (!Number.isFinite(build)) {
      return { available: "probe", platform }
    }
    if (build < 26100) {
      return {
        available: false,
        platform,
        reason: `当前 Windows 版本（Build ${build}）不支持 Antigravity 原生终端沙箱（需 Windows 11 24H2 / 2026-08+ 更新）`,
      }
    }
    return { available: true, platform, reason: "Windows 11 24H2+ 原生终端沙箱可用" }
  }
  return { available: "probe", platform }
}

/** Normalize a path for rule matching: `\` → `/`, strip Windows drive, keep POSIX as-is. */
export function normalizeRulePath(p: string, platform = "win32"): string {
  let value = String(p ?? "").replace(/\\/g, "/")
  if (/^[A-Za-z]:/.test(value)) {
    value = value.replace(/^[A-Za-z]:/, "")
    if (!value.startsWith("/")) value = "/" + value
  }
  // `platform` is accepted for symmetry with the rest of the policy; the
  // normalization above already covers both POSIX and Windows inputs.
  void platform
  return value
}

// ---- rule tables ----

const POSIX_EDIT_ALLOW: readonly string[] = [
  "command(git status)",
  "command(git diff)",
  "command(git log)",
  "command(git show)",
  "command(git branch)",
  "command(git rev-parse)",
  "command(git ls-files)",
  "command(npm test)",
  "command(npm run)",
  "command(npm install)",
  "command(npm ci)",
  "command(pnpm)",
  "command(yarn)",
  "command(bun)",
  "command(node)",
  "command(npx)",
  "command(tsx)",
  "command(tsc)",
  "command(vitest)",
  "command(jest)",
  "command(eslint)",
  "command(prettier)",
  "command(pytest)",
  "command(python)",
  "command(py)",
  "command(go test)",
  "command(go build)",
  "command(cargo test)",
  "command(cargo check)",
  "command(mvn test)",
  "command(gradle test)",
  "command(rg)",
  "command(cat)",
  "command(ls)",
  "command(find)",
  "command(grep)",
  // 工作区内的常规开发与安全诊断命令：均为创建/查看/构建类，不含进程注入与网络写入。
  "command(mkdir)",
  "command(cp)",
  "command(mv)",
  "command(touch)",
  "command(echo)",
  "command(pwd)",
  "command(which)",
  "command(head)",
  "command(tail)",
  "command(wc)",
  "command(diff)",
  "command(uv)",
  "command(pip list)",
  "command(dotnet test)",
  "command(dotnet build)",
]

const WINDOWS_EDIT_ALLOW: readonly string[] = [
  "command(regex:git (status|diff|log|show|branch|rev-parse|ls-files)( .*)?)",
  "command(regex:(npm|pnpm|yarn|bun) (test|ci|install|run (build|check|lint|typecheck|test|format|verify))( .*)?)",
  "command(regex:(node|npx|tsx|tsc|vitest|jest|eslint|prettier)( .*)?)",
  "command(regex:(pytest|python|py)( .*)?)",
  "command(regex:go (test|build|vet)( .*)?)",
  "command(regex:cargo (test|check|build)( .*)?)",
  "command(regex:(mvn|gradle) test( .*)?)",
  "command(regex:(rg|findstr|where|Get-ChildItem|Get-Content|Select-String)( .*)?)",
  // 路径解析与只读查看工具；参数中用 `[^|;&]` 排除管道与命令串联，避免 shell 注入。
  "command(regex:(Test-Path|Resolve-Path|Get-Location|Get-Item|Measure-Object) [^|;&]+)",
  // 目录/文件创建与复制移动（工作区内常规开发动作）。
  "command(regex:(mkdir|New-Item) [^|;&]+)",
  "command(regex:(Copy-Item|Move-Item) [^|;&]+)",
  // 删除只放行“单个路径且命令到此结束”的非递归、非强制形式：
  // `$` 锚定 + 字符类排除空格，使 `-Recurse`/`-Force` 无法被追加。
  "command(regex:Remove-Item [^|;& -]+$)",
  // Python / uv / dotnet 的构建与自检子命令。
  "command(regex:(python|py) -m (pytest|pip|venv|build)( [^|;&]*)?)",
  "command(regex:uv (run|sync|pip|venv|build)( [^|;&]*)?)",
  "command(regex:dotnet (test|build|check)( [^|;&]*)?)",
]

const POSIX_READ_ALLOW: readonly string[] = [
  "command(git status)",
  "command(git diff)",
  "command(git log)",
  "command(git show)",
  "command(git branch)",
  "command(git rev-parse)",
  "command(git ls-files)",
  "command(rg)",
  "command(cat)",
  "command(ls)",
  "command(find)",
  "command(grep)",
]

const WINDOWS_READ_ALLOW: readonly string[] = [
  "command(regex:git (status|diff|log|show|branch|rev-parse|ls-files)( .*)?)",
  "command(regex:(rg|findstr|where|Get-ChildItem|Get-Content|Select-String)( .*)?)",
]

const POSIX_DENY_COMMANDS: readonly string[] = [
  "command(regex:git\\s+(commit|push|merge|rebase|cherry-pick|reset\\s+--hard|clean\\s+-[a-zA-Z]*f|worktree\\s+remove)\\b.*)",
  "command(regex:\\bsudo\\b)",
  "command(regex:\\brm\\s+-[a-zA-Z]*r[a-zA-Z]*f\\b)",
  "command(regex:\\bformat\\s+[a-zA-Z]:)",
  "command(regex:\\bdd\\s+if=)",
  "command(regex:.*\\|\\s*(ba)?sh\\b.*)",
]

const WINDOWS_DENY_COMMANDS: readonly string[] = [
  "command(regex:.*\\bgit (commit|push|merge|rebase|cherry-pick|reset --hard|clean -[a-zA-Z]*f|worktree remove)\\b.*)",
  "command(regex:.*\\b(Remove-Item\\b.*-Recurse.*-Force|del\\s+/s|rd\\s+/s|format [a-zA-Z]:|sudo|runas)\\b.*)",
  "command(regex:.*\\b(Invoke-Expression|iex)\\b.*)",
]

export interface RulePathContext {
  homeDir: string
  taskCwd: string
}

/** Per-platform baseline guardrails. `<H>` = home, `<C>` = task cwd. */
export function builtinDenyRules(platform: string, ctx: RulePathContext): string[] {
  const home = normalizeRulePath(ctx.homeDir, platform)
  const cwd = normalizeRulePath(ctx.taskCwd, platform)
  const win = platform === "win32"
  const commands = win ? WINDOWS_DENY_COMMANDS : POSIX_DENY_COMMANDS
  const sensitive = [
    `read_file(${home}/.ssh)`,
    `write_file(${home}/.ssh)`,
    `read_file(${home}/.aws)`,
    `write_file(${home}/.aws)`,
    `read_file(${home}/.gemini)`,
    `write_file(${home}/.gemini)`,
    `read_file(${home}/.config)`,
    `read_file(${home}/.git-credentials)`,
    `read_file(${home}/.docker)`,
    `read_file(${home}/.kube)`,
    `read_file(${cwd}/.env)`,
    `write_file(${cwd}/.env)`,
  ]
  return [...commands, ...sensitive]
}

/** Read/edit allow lists. `strict` never allows anything implicitly. */
export function safeAllowRules(
  platform: string,
  profile: AntigravityPermissionProfile,
  mode: "read" | "edit",
): string[] {
  if (profile === "strict") return []
  const win = platform === "win32"
  if (mode === "read") return [...(win ? WINDOWS_READ_ALLOW : POSIX_READ_ALLOW)]
  return [...(win ? WINDOWS_EDIT_ALLOW : POSIX_EDIT_ALLOW)]
}

// ---- session settings ----

export interface SessionSettingsInput {
  platform: string
  profile: AntigravityPermissionProfile
  mode: "read" | "edit"
  sandboxAvailable: boolean | "probe"
  taskCwd: string
  homeDir: string
  extraAllowCommands?: string[]
  extraAllowReadUrls?: string[]
  extraAllowMcp?: string[]
  globalDeny?: string[]
  globalAsk?: string[]
}

export interface SessionSettings {
  mode: "plan" | "auto" | "accept-edits"
  sandbox: boolean
  settings: {
    agentMode: "plan" | "accept-edits" | "auto"
    toolPermission: "request-review"
    permissions: { allow: string[]; ask: string[]; deny: string[] }
  }
}

const READ_DENY_EXTRA: readonly string[] = [
  "write_file(*)",
  "read_url(*)",
  "execute_url(*)",
  "mcp(*)",
]

function dedupe(list: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of list) {
    if (seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

function appendDeny(base: string[], extra: readonly string[] | undefined): string[] {
  const out = dedupe(base)
  for (const rule of extra ?? []) {
    if (!out.includes(rule)) out.push(rule)
  }
  return out
}

function validatedExtras(input: SessionSettingsInput): string[] {
  const commands = validateExtraAllowCommands(input.extraAllowCommands ?? []).accepted
  const urls = validateExtraAllowCommands(input.extraAllowReadUrls ?? [])
    .accepted.filter((rule) => rule.startsWith("read_url("))
  const mcp = validateExtraAllowCommands(input.extraAllowMcp ?? [])
    .accepted.filter((rule) => rule.startsWith("mcp("))
  return [...commands, ...urls, ...mcp]
}

/** Assemble the session-level settings for one task. Never emits unsandboxed(). */
export function buildSessionSettings(input: SessionSettingsInput): SessionSettings {
  const deny = appendDeny(
    builtinDenyRules(input.platform, { homeDir: input.homeDir, taskCwd: input.taskCwd }),
    input.globalDeny,
  )
  const ask = dedupe(input.globalAsk ?? [])

  if (input.mode === "read") {
    const allow = safeAllowRules(input.platform, input.profile, "read")
    const readDeny =
      input.profile === "strict" ? [...deny, ...READ_DENY_EXTRA, "command(*)"] : [...deny, ...READ_DENY_EXTRA]
    return {
      mode: "plan",
      sandbox: false,
      settings: {
        agentMode: "plan",
        toolPermission: "request-review",
        permissions: { allow, ask, deny: appendDeny(readDeny, undefined) },
      },
    }
  }

  const extras = validatedExtras(input)
  if (input.sandboxAvailable === true) {
    if (input.profile === "strict") {
      return {
        mode: "accept-edits",
        sandbox: true,
        settings: {
          agentMode: "accept-edits",
          toolPermission: "request-review",
          permissions: { allow: [], ask, deny },
        },
      }
    }
    return {
      mode: "auto",
      sandbox: true,
      settings: {
        agentMode: "auto",
        toolPermission: "request-review",
        permissions: {
          allow: [...safeAllowRules(input.platform, input.profile, "edit"), ...extras],
          ask,
          deny,
        },
      },
    }
  }

  const allow = input.profile === "strict" ? [] : [...safeAllowRules(input.platform, input.profile, "edit"), ...extras]
  return {
    mode: "accept-edits",
    sandbox: false,
    settings: {
      agentMode: "accept-edits",
      toolPermission: "request-review",
      permissions: { allow, ask, deny },
    },
  }
}

// ---- unrestricted gate ----

export interface UnrestrictedInput {
  profile: AntigravityPermissionProfile
  confirmedAt?: string
  now?: number
  mode: "read" | "edit"
  worktreePath?: string
  cwd: string
  scopedHeadlessEnabled: boolean
}

export interface UnrestrictedDecision {
  allowed: boolean
  reasonCode?:
    | "unrestricted_not_confirmed"
    | "unrestricted_requires_worktree"
    | "unrestricted_read_forbidden"
    | "unrestricted_switch_off"
}

const DAY_MS = 24 * 60 * 60 * 1000

function isPathInsidePath(child: string, parent: string): boolean {
  if (!child || !parent) return false
  const win = /^[A-Za-z]:/.test(child) || /^[A-Za-z]:/.test(parent) || child.includes("\\") || parent.includes("\\")
  let c = child.replace(/\\/g, "/").trim()
  let p = parent.replace(/\\/g, "/").trim()
  if (win) {
    c = c.toLowerCase()
    p = p.toLowerCase()
  }
  if (c.split("/").includes("..") || p.split("/").includes("..")) return false
  const parentTrimmed = p.endsWith("/") && p.length > 1 ? p.slice(0, -1) : p
  const childTrimmed = c.endsWith("/") && c.length > 1 ? c.slice(0, -1) : c
  if (childTrimmed === parentTrimmed) return true
  return childTrimmed.startsWith(parentTrimmed + "/")
}

/**
 * Ordered gate for unrestricted mode; the first failing condition wins.
 *
 * The `cwd` and `worktreePath` passed by the caller describe the task's
 * effective working directory: for a worktree task the effective cwd is the
 * worktree directory itself. Unrestricted is therefore only allowed when that
 * effective cwd equals the worktree path or lives inside it.
 */
export function resolveUnrestricted(input: UnrestrictedInput): UnrestrictedDecision {
  if (input.scopedHeadlessEnabled !== true) {
    return { allowed: false, reasonCode: "unrestricted_switch_off" }
  }
  if (input.mode !== "edit") {
    return { allowed: false, reasonCode: "unrestricted_read_forbidden" }
  }
  try {
    if (!input.worktreePath || !isPathInsidePath(input.cwd, input.worktreePath)) {
      return { allowed: false, reasonCode: "unrestricted_requires_worktree" }
    }
  } catch {
    return { allowed: false, reasonCode: "unrestricted_requires_worktree" }
  }
  if (!input.confirmedAt) {
    return { allowed: false, reasonCode: "unrestricted_not_confirmed" }
  }
  const confirmed = Date.parse(input.confirmedAt)
  if (Number.isNaN(confirmed)) {
    return { allowed: false, reasonCode: "unrestricted_not_confirmed" }
  }
  const now = input.now ?? Date.now()
  const age = now - confirmed
  if (age < 0 || age > DAY_MS) {
    return { allowed: false, reasonCode: "unrestricted_not_confirmed" }
  }
  if (input.profile !== "unrestricted") {
    return { allowed: false }
  }
  return { allowed: true }
}

// ---- extra allow validation ----

export interface ExtraAllowValidation {
  accepted: string[]
  rejected: Array<{ index: number; rule: string; reason: string }>
  overflowFrom?: number
}

const GLOBAL_WILDCARDS = new Set([
  "command(*)",
  "read_file(*)",
  "write_file(*)",
  "read_url(*)",
  "execute_url(*)",
  "mcp(*)",
])

const LEGAL_RULE = /^(command|read_file|write_file|read_url|execute_url|mcp)\(.+\)$/

const DANGEROUS_PATTERNS: readonly RegExp[] = [
  /git\s+(commit|push|merge|rebase|reset\s+--hard|clean\s+-f|worktree\s+remove)\b/i,
  /rm\s+-rf/i,
  /\bsudo\b/i,
  /\brunas\b/i,
  /\bformat\s+[a-zA-Z]:/i,
  /Remove-Item.*-Recurse/i,
  /del\s+\/s/i,
  /rd\s+\/s/i,
  /\|\s*(ba)?sh\b/i,
  /Invoke-Expression|\biex\b/i,
  /\.ssh|\.aws|\.gemini|\.git-credentials/i,
  /\.env/i,
]

const MAX_RULES = 32
const MAX_RULE_LENGTH = 200

/** Filter user-supplied allow rules down to the safe, accepted subset. */
export function validateExtraAllowCommands(list: string[]): ExtraAllowValidation {
  const accepted: string[] = []
  const rejected: ExtraAllowValidation["rejected"] = []
  let overflowFrom: number | undefined

  list.forEach((raw, offset) => {
    const index = offset + 1
    const rule = typeof raw === "string" ? raw : String(raw)
    let reason: string | undefined

    if (/^unsandboxed\(/.test(rule)) {
      reason = "unsandboxed 仅企业版可用"
    } else if (GLOBAL_WILDCARDS.has(rule)) {
      reason = "不允许全局通配"
    } else if (!LEGAL_RULE.test(rule)) {
      reason = "应为 action(target)"
    } else if (DANGEROUS_PATTERNS.some((pattern) => pattern.test(rule))) {
      reason = "包含高危模式"
    } else if (rule.length > MAX_RULE_LENGTH) {
      reason = "规则过长（上限 200 字符）"
    } else if (accepted.length >= MAX_RULES) {
      reason = "超出上限（最多 32 条）"
    }

    if (reason) {
      rejected.push({ index, rule, reason })
      if (reason === "超出上限（最多 32 条）" && overflowFrom === undefined) {
        overflowFrom = index
      }
      return
    }
    accepted.push(rule)
  })

  return { accepted, rejected, overflowFrom }
}

// ---- global rules snippet ----

export interface GlobalRulesSnippet {
  allow: string[]
  deny: string[]
  json: string
  markdown: string
  generatedAt: string
}

/** Read-only snippet an operator can paste into the CLI's global settings. */
export function buildGlobalRulesSnippet(
  platform: string,
  sandboxAvailable: boolean | "probe",
  generatedAt?: string,
): GlobalRulesSnippet {
  const allow = safeAllowRules(platform, "scoped", "edit")
  // `~` stands for the home directory and `.` for the task cwd; the reader must
  // replace them with the real absolute paths before pasting.
  const deny = builtinDenyRules(platform, { homeDir: "~", taskCwd: "." })
  const json = JSON.stringify({ permissions: { allow, ask: [], deny } }, null, 2)
  const at = generatedAt ?? new Date().toISOString()
  const sandboxLabel = sandboxAvailable === true ? "可用" : sandboxAvailable === "probe" ? "待探测" : "不可用"
  const markdown = [
    "# Antigravity 全局权限规则",
    "",
    "把下面的规则粘贴进 Antigravity 的全局设置；`~` 代表用户主目录，`.` 代表任务工作目录，请替换为实际绝对路径。",
    `- 平台：${platform}`,
    `- 原生终端沙箱：${sandboxLabel}`,
    "",
    "## Allow（允许）",
    ...allow.map((rule) => `- ${rule}`),
    "",
    "## Deny（拒绝）",
    ...deny.map((rule) => `- ${rule}`),
    "",
    "## JSON",
    "```json",
    json,
    "```",
    "",
  ].join("\n")
  return { allow, deny, json, markdown, generatedAt: at }
}
