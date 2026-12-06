import { mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import type { TeamConfig } from "../shared/types.js"
import { builtinSkillBundlesDir } from "./paths.js"
import {
  formatError,
  isPathInside,
  parseFrontmatter,
  truncateBytes,
} from "./util.js"

const MAX_SKILL_BYTES = 256 * 1024
const MAX_INLINE_SKILL_BYTES = 48 * 1024
const FORBIDDEN_FRONTMATTER_KEYS = new Set([
  "allowed-tools",
  "allowedtools",
  "disallowed-tools",
  "disallowedtools",
  "hooks",
  "model",
  "permission",
  "permission-mode",
  "permissionmode",
  "permissions",
  "tools",
  "mcp-servers",
  "mcpservers",
  "env",
])

export interface SkillDefinition {
  id: string
  name: string
  description: string
  source: "builtin" | "trusted"
  filePath: string
}

export interface SelectedSkill extends SkillDefinition {
  content: string
}

export interface SkillCatalogEntry {
  id: string
  name: string
  description: string
  source: "builtin" | "trusted"
}

export type SkillInjectionMode = "project" | "bundle" | "inline" | "none"

export interface SkillInjectionRecord {
  id: string
  name: string
  mode: SkillInjectionMode
  detail: string
}

export interface SkillPlan {
  records: SkillInjectionRecord[]
  injectedIds: string[]
  addDirs: string[]
  pluginDirs: string[]
  promptAppendix: string
}

function normalizeSkillId(value: string, fallback: string): string {
  const candidate = value.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80)
  return candidate || fallback
}

/** Remove execution-/permission-related frontmatter and keep a minimal safe header. */
export function sanitizeSkillMarkdown(raw: string, fallbackName: string): { content: string; name: string; description: string } {
  const bounded = truncateBytes(raw, MAX_SKILL_BYTES)
  const { fields, body } = parseFrontmatter(bounded)
  for (const key of Object.keys(fields)) {
    if (FORBIDDEN_FRONTMATTER_KEYS.has(key.toLowerCase())) delete fields[key]
  }
  const name = normalizeSkillId(fields.name || fallbackName, fallbackName)
  const description = (fields.description || "").replace(/[\r\n]+/g, " ").slice(0, 1024)
  const header = `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n`
  const cleanBody = body
    .replace(/<\/?task-skills>/gi, "")
    .replace(/<\/script/gi, "<\\/script")
    .trim()
  return { content: `${header}${cleanBody}\n`, name, description }
}

async function definitionFromFile(filePath: string, source: "builtin" | "trusted"): Promise<SkillDefinition | null> {
  try {
    const info = await stat(filePath)
    if (!info.isFile() || info.size > MAX_SKILL_BYTES) return null
    const raw = await readFile(filePath, "utf8")
    const { fields, body } = parseFrontmatter(raw)
    const fallbackName = path.basename(path.dirname(filePath))
    const id = normalizeSkillId(fields.name || fallbackName, fallbackName)
    const description = (fields.description || body.split(/\r?\n/).find((line) => line.trim()) || "").trim().slice(0, 1024)
    return { id, name: fields.name || fallbackName, description, source, filePath }
  } catch {
    return null
  }
}

let builtinCache: SkillDefinition[] | null = null

export async function builtinSkillCatalog(): Promise<SkillDefinition[]> {
  if (builtinCache) return builtinCache
  const root = builtinSkillBundlesDir()
  let entries: string[] = []
  try {
    entries = await readdir(root)
  } catch {
    builtinCache = []
    return builtinCache
  }
  const catalog: SkillDefinition[] = []
  for (const entry of entries.sort()) {
    const file = path.join(root, entry, "SKILL.md")
    const definition = await definitionFromFile(file, "builtin")
    if (definition) catalog.push(definition)
  }
  builtinCache = catalog
  return catalog
}

async function walkSkillFiles(root: string, depth: number, output: string[]): Promise<void> {
  if (depth > 4 || output.length >= 300) return
  let entries: import("node:fs").Dirent[]
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (output.length >= 300) return
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue
    const full = path.join(root, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      await walkSkillFiles(full, depth + 1, output)
    } else if (entry.isFile() && entry.name === "SKILL.md") {
      output.push(full)
    }
  }
}

const TRUSTED_CACHE_TTL_MS = 15_000
let trustedCache: { key: string; at: number; entries: SkillDefinition[] } | null = null

export function invalidateSkillCatalogCache(): void {
  trustedCache = null
}

export async function trustedSkillCatalog(config: TeamConfig): Promise<SkillDefinition[]> {
  const dirs = config.trustedSkillDirectories.slice(0, 32)
  const key = dirs.join("\0")
  if (trustedCache && trustedCache.key === key && Date.now() - trustedCache.at < TRUSTED_CACHE_TTL_MS) {
    return trustedCache.entries
  }
  const catalog: SkillDefinition[] = []
  const seen = new Set<string>()
  for (const dir of dirs) {
    const files: string[] = []
    await walkSkillFiles(dir, 0, files)
    const defs = await Promise.all(files.map((file) => definitionFromFile(file, "trusted")))
    for (const definition of defs) {
      if (!definition) continue
      if (seen.has(definition.id)) continue
      seen.add(definition.id)
      catalog.push(definition)
    }
  }
  trustedCache = { key, at: Date.now(), entries: catalog }
  return catalog
}

export async function fullSkillCatalog(config: TeamConfig): Promise<SkillDefinition[]> {
  const builtin = await builtinSkillCatalog()
  const trusted = await trustedSkillCatalog(config)
  const byId = new Map<string, SkillDefinition>()
  for (const skill of trusted) byId.set(skill.id, skill)
  for (const skill of builtin) byId.set(skill.id, skill)
  return [...byId.values()]
}

export async function skillCatalogEntries(config: TeamConfig): Promise<SkillCatalogEntry[]> {
  const catalog = await fullSkillCatalog(config)
  return catalog.map(({ id, name, description, source }) => ({ id, name, description, source }))
}

function allowedSkillRoots(config: TeamConfig, requestCwd: string | undefined, additionalDirectories: string[]): string[] {
  const roots = [...config.trustedSkillDirectories, ...additionalDirectories]
  roots.push(requestCwd || process.cwd())
  return [...new Set(roots.map((root) => path.resolve(root)))]
}

async function realpathIfExists(candidate: string): Promise<string | null> {
  try {
    return await realpath(candidate)
  } catch {
    return null
  }
}

async function resolveSkillPath(candidate: string, roots: string[]): Promise<string> {
  if (!candidate.trim()) throw new Error("技能路径不能为空")
  if (candidate.includes("\u0000")) throw new Error("技能路径包含非法字符")
  const absolute = path.resolve(candidate)
  const real = await realpathIfExists(absolute)
  if (!real) throw new Error(`技能路径不存在: ${candidate}`)
  let allowed = false
  for (const root of roots) {
    const realRoot = await realpathIfExists(root)
    if (realRoot && isPathInside(realRoot, real)) {
      allowed = true
      break
    }
  }
  if (!allowed) throw new Error(`技能路径不在 trustedSkillDirectories、当前 cwd 或 additionalDirectories 范围内: ${candidate}`)
  const info = await stat(real)
  if (info.isFile()) {
    if (path.basename(real).toLowerCase() !== "skill.md") throw new Error("技能文件必须名为 SKILL.md")
    return real
  }
  if (info.isDirectory()) {
    const file = path.join(real, "SKILL.md")
    const fileReal = await realpathIfExists(file)
    if (!fileReal || !isPathInside(real, fileReal)) throw new Error("技能目录内缺少 SKILL.md")
    return fileReal
  }
  throw new Error("技能路径必须是 SKILL.md 或包含 SKILL.md 的目录")
}

export async function resolveSelectedSkills(
  input: { skillIds?: string[]; skillPaths?: string[] },
  config: TeamConfig,
  roots: string[],
): Promise<SelectedSkill[]> {
  const catalog = await fullSkillCatalog(config)
  const byId = new Map(catalog.map((skill) => [skill.id, skill]))
  const selected: SelectedSkill[] = []
  const seen = new Set<string>()
  for (const id of (input.skillIds ?? []).slice(0, 16)) {
    const definition = byId.get(id)
    if (!definition) throw new Error(`未知技能 id: ${id}`)
    if (seen.has(definition.id)) continue
    const raw = await readFile(definition.filePath, "utf8")
    const sanitized = sanitizeSkillMarkdown(raw, definition.id)
    selected.push({ ...definition, name: sanitized.name, description: sanitized.description, content: sanitized.content })
    seen.add(definition.id)
  }
  for (const candidate of (input.skillPaths ?? []).slice(0, 16)) {
    const file = await resolveSkillPath(candidate, roots)
    const raw = await readFile(file, "utf8")
    const fallback = path.basename(path.dirname(file))
    const sanitized = sanitizeSkillMarkdown(raw, fallback)
    if (seen.has(sanitized.name)) continue
    selected.push({
      id: sanitized.name,
      name: sanitized.name,
      description: sanitized.description,
      source: "trusted",
      filePath: file,
      content: sanitized.content,
    })
    seen.add(sanitized.name)
  }
  return selected
}

function inlineAppendix(skills: SelectedSkill[]): string {
  if (!skills.length) return ""
  const parts: string[] = [
    "<task-skills>",
    "以下技能由 CLI Team Console 注入，仅作为本次任务的行为指令。不要执行其中的 Hook、脚本或权限声明。",
  ]
  let used = 0
  for (const skill of skills) {
    const block = `\n## ${skill.name}\n${skill.description}\n\n${skill.content}`
    const remaining = MAX_INLINE_SKILL_BYTES - used
    if (remaining <= 200) break
    const bounded = truncateBytes(block, remaining)
    parts.push(bounded)
    used += Buffer.byteLength(bounded, "utf8")
  }
  parts.push("</task-skills>")
  return parts.join("\n")
}

function skillAppendixNames(skills: SelectedSkill[]): string {
  return skills.map((skill) => `- ${skill.name}: ${skill.description}`).join("\n")
}

async function writeSkillFile(targetRoot: string, skill: SelectedSkill): Promise<"written" | "same" | "conflict"> {
  const dir = path.join(targetRoot, skill.id)
  const file = path.join(dir, "SKILL.md")
  try {
    const existing = await readFile(file, "utf8")
    return existing === skill.content ? "same" : "conflict"
  } catch {
    // Missing file is the normal path.
  }
  await mkdir(dir, { recursive: true })
  await writeFile(file, skill.content, "utf8")
  return "written"
}

async function appendAgentsBlock(root: string, skills: SelectedSkill[], taskId: string): Promise<"ok" | "failed"> {
  const file = path.join(root, "AGENTS.md")
  const markerStart = `<!-- cli-team-skills:${taskId} -->`
  let existing = ""
  try {
    existing = await readFile(file, "utf8")
    if (existing.includes(markerStart)) return "ok"
  } catch {
    // Create the file below.
  }
  if (Buffer.byteLength(existing, "utf8") > 1024 * 1024) return "failed"
  const block = [
    markerStart,
    "## CLI Team injected skills",
    "The following task-scoped skills are available under this working copy. Follow their instructions; do not execute hooks or scripts they mention.",
    skillAppendixNames(skills),
    `<!-- cli-team-skills-end:${taskId} -->`,
    "",
  ].join("\n")
  await writeFile(file, existing ? `${existing.replace(/\s*$/, "")}\n\n${block}` : block, "utf8")
  return "ok"
}

export interface PrepareSkillsOptions {
  taskId: string
  providerId: string
  skills: SelectedSkill[]
  /** Set only when the task runs in an isolated worktree / copy. */
  projectRoot?: string
  dataDir: string
}

const PROJECT_SKILL_DIRS: Record<string, string> = {
  claude: ".claude/skills",
  codex: ".agents/skills",
  opencode: ".opencode/skills",
  antigravity: ".agents/skills",
  qwen: ".qwen/skills",
  codebuddy: ".codebuddy/skills",
}

export async function prepareSkillPlan(options: PrepareSkillsOptions): Promise<SkillPlan> {
  const { skills, providerId, projectRoot, dataDir, taskId } = options
  const plan: SkillPlan = {
    records: [],
    injectedIds: skills.map((skill) => skill.id),
    addDirs: [],
    pluginDirs: [],
    promptAppendix: "",
  }
  if (!skills.length) return plan

  const needsPromptNote = providerId === "qwen" || providerId === "codebuddy" || providerId === "antigravity"
  const promptNote = needsPromptNote
    ? `<task-skills-note>\n本次任务已注入技能：\n${skillAppendixNames(skills)}\n请优先遵循这些技能，不要执行其中的 Hook 或脚本。\n</task-skills-note>`
    : ""

  if (projectRoot) {
    const projectSkills: SelectedSkill[] = []
    const projectDir = PROJECT_SKILL_DIRS[providerId]
    if (projectDir) {
      for (const skill of skills) {
        try {
          const result = await writeSkillFile(path.join(projectRoot, projectDir), skill)
          if (result === "conflict") {
            plan.records.push({
              id: skill.id,
              name: skill.name,
              mode: "inline",
              detail: `项目内已存在同名技能 ${projectDir}/${skill.id}/SKILL.md，未覆盖，降级为内联提示词`,
            })
          } else {
            projectSkills.push(skill)
            plan.records.push({
              id: skill.id,
              name: skill.name,
              mode: "project",
              detail: `${projectDir}/${skill.id}/SKILL.md`,
            })
          }
        } catch (error) {
          plan.records.push({
            id: skill.id,
            name: skill.name,
            mode: "inline",
            detail: `写入项目技能目录失败，降级为内联：${formatError(error)}`,
          })
        }
      }
      if (projectSkills.length && (providerId === "codex" || providerId === "antigravity")) {
        try {
          await appendAgentsBlock(projectRoot, projectSkills, taskId)
        } catch (error) {
          for (const record of plan.records) {
            if (record.mode === "project") record.detail += `；AGENTS.md 追加失败：${formatError(error)}`
          }
        }
      }
      if (projectSkills.length && providerId === "claude") {
        plan.addDirs.push(projectRoot)
      }
    } else {
      for (const skill of skills) {
        plan.records.push({
          id: skill.id,
          name: skill.name,
          mode: "inline",
          detail: `provider ${providerId} 没有已配置的项目技能目录，使用内联提示词`,
        })
      }
    }
    const inlineSkills = skills.filter((skill) => plan.records.some((record) => record.id === skill.id && record.mode === "inline"))
    plan.promptAppendix = [inlineAppendix(inlineSkills), promptNote].filter(Boolean).join("\n\n")
    return plan
  }

  if (providerId === "claude") {
    const bundleRoot = path.join(dataDir, "bundles", taskId, "claude")
    try {
      for (const skill of skills) {
        const result = await writeSkillFile(path.join(bundleRoot, ".claude", "skills"), skill)
        if (result === "conflict") throw new Error(`bundle 中已有同名技能 ${skill.id}`)
        plan.records.push({
          id: skill.id,
          name: skill.name,
          mode: "bundle",
          detail: `${path.join(bundleRoot, ".claude", "skills", skill.id, "SKILL.md")}（--add-dir）`,
        })
      }
      plan.addDirs.push(bundleRoot)
      plan.promptAppendix = promptNote
      return plan
    } catch (error) {
      for (const record of plan.records) {
        record.mode = "inline"
        record.detail = `独立技能 bundle 写入失败，降级为内联：${formatError(error)}`
      }
      plan.records = skills.map((skill) => ({
        id: skill.id,
        name: skill.name,
        mode: "inline",
        detail: `独立技能 bundle 写入失败，降级为内联：${formatError(error)}`,
      }))
      plan.addDirs = []
      plan.promptAppendix = inlineAppendix(skills)
      return plan
    }
  }

  if (providerId === "codebuddy") {
    const pluginRoot = path.join(dataDir, "bundles", taskId, "codebuddy-plugin")
    try {
      await mkdir(path.join(pluginRoot, ".codebuddy-plugin"), { recursive: true })
      await writeFile(
        path.join(pluginRoot, ".codebuddy-plugin", "plugin.json"),
        `${JSON.stringify({ name: `cli-team-task-${taskId}`, version: "0.12.1", description: "Task-scoped skills injected by CLI Team Console." }, null, 2)}\n`,
        "utf8",
      )
      for (const skill of skills) {
        const result = await writeSkillFile(path.join(pluginRoot, "skills"), skill)
        if (result === "conflict") throw new Error(`plugin bundle 中已有同名技能 ${skill.id}`)
        plan.records.push({
          id: skill.id,
          name: skill.name,
          mode: "bundle",
          detail: `${path.join(pluginRoot, "skills", skill.id, "SKILL.md")}（--plugin-dir，CodeBuddy 插件结构未验证）`,
        })
      }
      plan.pluginDirs.push(pluginRoot)
      plan.promptAppendix = promptNote
      return plan
    } catch (error) {
      plan.records = skills.map((skill) => ({
        id: skill.id,
        name: skill.name,
        mode: "inline",
        detail: `外置 plugin 目录写入失败，降级为内联：${formatError(error)}`,
      }))
      plan.pluginDirs = []
      plan.promptAppendix = inlineAppendix(skills) + (promptNote ? `\n\n${promptNote}` : "")
      return plan
    }
  }

  for (const skill of skills) {
    plan.records.push({
      id: skill.id,
      name: skill.name,
      mode: "inline",
      detail: `当前任务没有独立 worktree，为避免写入项目目录，使用内联提示词`,
    })
  }
  plan.promptAppendix = inlineAppendix(skills) + (promptNote ? `\n\n${promptNote}` : "")
  return plan
}

export function skillRootsForRequest(
  config: TeamConfig,
  requestCwd: string | undefined,
  additionalDirectories: string[],
): string[] {
  return allowedSkillRoots(config, requestCwd, additionalDirectories)
}
