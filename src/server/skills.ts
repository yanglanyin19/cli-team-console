import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs"
import { lstat, mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { TeamConfig } from "../shared/types.js"
import { builtinSkillBundlesDir, pluginRoot } from "./paths.js"
import {
  formatError,
  isPathInside,
  parseFrontmatter,
  pathKey,
  truncateBytes,
} from "./util.js"

const MAX_SKILL_BYTES = 256 * 1024
const MAX_INLINE_SKILL_BYTES = 48 * 1024
let cachedPluginVersion: string | null = null

function pluginBundleVersion(): string {
  if (cachedPluginVersion) return cachedPluginVersion
  for (const rel of [path.join("dist", "build.json"), "package.json"]) {
    try {
      const parsed = JSON.parse(readFileSync(path.join(pluginRoot(), rel), "utf8")) as { version?: unknown }
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        cachedPluginVersion = parsed.version.trim()
        return cachedPluginVersion
      }
    } catch {
      // Try next source.
    }
  }
  cachedPluginVersion = "0.23.0"
  return cachedPluginVersion
}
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

export type SkillSource = "builtin" | "trusted" | "host" | "cli"

export interface SkillDefinition {
  id: string
  name: string
  description: string
  source: SkillSource
  filePath: string
  originLabel?: string
  providerId?: string
}

export interface SelectedSkill extends SkillDefinition {
  content: string
}

export interface SkillCatalogEntry {
  id: string
  name: string
  description: string
  source: SkillSource
  originLabel?: string
  providerId?: string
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

async function definitionFromFile(
  filePath: string,
  source: SkillSource,
  originLabel?: string,
  providerId?: string,
): Promise<SkillDefinition | null> {
  try {
    const info = await stat(filePath)
    if (!info.isFile() || info.size > MAX_SKILL_BYTES) return null
    const raw = await readFile(filePath, "utf8")
    const { fields, body } = parseFrontmatter(raw)
    const fallbackName = path.basename(path.dirname(filePath))
    const id = normalizeSkillId(fields.name || fallbackName, fallbackName)
    const description = (fields.description || body.split(/\r?\n/).find((line) => line.trim()) || "").trim().slice(0, 1024)
    return {
      id,
      name: fields.name || fallbackName,
      description,
      source,
      filePath,
      ...(originLabel ? { originLabel } : {}),
      ...(providerId ? { providerId } : {}),
    }
  } catch {
    return null
  }
}

interface SkillRootSpec {
  segments: string[]
  originLabel: string
  providerId?: string
}

interface ResolvedSkillRootSpec extends SkillRootSpec {
  dir: string
  source: "host" | "cli"
}

const HOST_SKILL_ROOT_SPECS: SkillRootSpec[] = [
  { segments: [".gemini", "antigravity", "skills"], originLabel: "Antigravity" },
  { segments: [".qoder", "skills"], originLabel: "Qoder" },
  { segments: [".qoder-cn", "skills"], originLabel: "Qoder CN" },
  { segments: [".claude", "skills"], originLabel: "Claude Code" },
  { segments: [".agents", "skills"], originLabel: "Agents" },
]

const CLI_SKILL_ROOT_SPECS: Record<string, SkillRootSpec[]> = {
  antigravity: [{ segments: [".gemini", "antigravity-cli", "skills"], originLabel: "Antigravity CLI", providerId: "antigravity" }],
  claude: [{ segments: [".claude", "skills"], originLabel: "Claude Code", providerId: "claude" }],
  codex: [{ segments: [".codex", "skills"], originLabel: "Codex", providerId: "codex" }],
  codebuddy: [{ segments: [".codebuddy", "skills"], originLabel: "CodeBuddy", providerId: "codebuddy" }],
  qwen: [{ segments: [".qwen", "skills"], originLabel: "QwenCode", providerId: "qwen" }],
  qoder: [
    { segments: [".qoder", "skills"], originLabel: "Qoder", providerId: "qoder" },
    { segments: [".qoder-cn", "skills"], originLabel: "Qoder CN", providerId: "qoder" },
  ],
  opencode: [
    { segments: [".opencode", "skills"], originLabel: "OpenCode", providerId: "opencode" },
    { segments: [".config", "opencode", "skills"], originLabel: "OpenCode", providerId: "opencode" },
  ],
  doubao: [{ segments: [".doubao", "skills"], originLabel: "Doubao CLI", providerId: "doubao" }],
}

function resolveSkillRootSpecs(homeDir: string, source: "host" | "cli", specs: SkillRootSpec[]): ResolvedSkillRootSpec[] {
  const home = path.resolve(homeDir)
  return specs.map((spec) => ({ ...spec, dir: path.join(home, ...spec.segments), source }))
}

function allGlobalSkillRoots(homeDir: string): ResolvedSkillRootSpec[] {
  return [
    ...resolveSkillRootSpecs(homeDir, "host", HOST_SKILL_ROOT_SPECS),
    ...Object.values(CLI_SKILL_ROOT_SPECS).flatMap((specs) => resolveSkillRootSpecs(homeDir, "cli", specs)),
  ]
}

async function matchingGlobalSkillRoot(filePath: string, homeDir: string): Promise<ResolvedSkillRootSpec | null> {
  const absolute = path.resolve(filePath)
  let absoluteReal = absolute
  try {
    absoluteReal = await realpath(absolute)
  } catch {
    // Callers that resolve existing skills will still match lexically below.
  }
  for (const root of allGlobalSkillRoots(homeDir)) {
    if (isPathInside(root.dir, absolute)) return root
    try {
      const realRoot = await realpath(root.dir)
      if (isPathInside(realRoot, absoluteReal)) return { ...root, dir: realRoot }
    } catch {
      // Missing global roots cannot contain an existing skill file.
    }
  }
  return null
}

/**
 * Only `<realSkillsRoot>/<one-subdir>/SKILL.md` is a global skill file.
 * The check is synchronous so callers can use it immediately before reads.
 */
export function isStrictGlobalSkillFile(realFilePath: string, realSkillsRoot: string): boolean {
  try {
    const rootInput = path.resolve(realSkillsRoot)
    const fileInput = path.resolve(realFilePath)
    if (path.basename(fileInput) !== "SKILL.md") return false
    const rootReal = realpathSync(rootInput)
    const fileReal = realpathSync(fileInput)
    const relative = path.relative(rootReal, fileReal)
    if (path.isAbsolute(relative)) return false
    const parts = relative.split(path.sep)
    if (parts.length !== 2 || !parts[0] || parts[1] !== "SKILL.md") return false

    const dir = path.dirname(fileInput)
    if (!readdirSync(dir).includes("SKILL.md")) return false
    const dirReal = realpathSync(dir)
    const expectedDir = path.join(rootReal, parts[0])
    const expectedFile = path.join(expectedDir, "SKILL.md")
    if (pathKey(realpathSync(expectedFile)) !== pathKey(fileReal)) return false
    if (pathKey(realpathSync(expectedDir)) !== pathKey(dirReal)) return false

    const rootInfo = lstatSync(rootInput)
    const dirInfo = lstatSync(dir)
    const fileInfo = lstatSync(fileInput)
    if (rootInfo.isSymbolicLink() || dirInfo.isSymbolicLink() || fileInfo.isSymbolicLink()) return false
    return rootInfo.isDirectory() && dirInfo.isDirectory() && fileInfo.isFile()
  } catch {
    return false
  }
}

async function scanStrictSkillsSubdir(
  skillsDir: string,
  source: "host" | "cli",
  originLabel: string,
  providerId?: string,
): Promise<SkillDefinition[]> {
  try {
    const rootInfo = await lstat(skillsDir)
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return []
    const rootReal = await realpath(skillsDir)
    const entries = await readdir(rootReal, { withFileTypes: true })
    const catalog: SkillDefinition[] = []
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      const dir = path.join(rootReal, entry.name)
      const file = path.join(dir, "SKILL.md")
      if (!isStrictGlobalSkillFile(file, rootReal)) continue
      const definition = await definitionFromFile(file, source, originLabel, providerId)
      if (definition) catalog.push(definition)
    }
    return catalog
  } catch {
    return []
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

/**
 * Read-only opt-in catalog for builtin, trusted, host-global, and CLI-global
 * skills. Global roots are always scanned one strict subdirectory deep.
 */
export async function dualSourceSkillCatalog(
  config: TeamConfig,
  options?: { providerId?: string; homeDir?: string },
): Promise<SkillDefinition[]> {
  const homeDir = options?.homeDir ?? os.homedir()
  const base = await fullSkillCatalog(config)
  const byId = new Map(base.map((skill) => [skill.id, skill]))
  const seenFiles = new Set(base.map((skill) => pathKey(skill.filePath)))
  const roots = new Map<string, ResolvedSkillRootSpec>()

  for (const root of resolveSkillRootSpecs(homeDir, "host", HOST_SKILL_ROOT_SPECS)) {
    const key = pathKey(root.dir)
    if (!roots.has(key)) roots.set(key, root)
  }

  const providerIds = options?.providerId
    ? [options.providerId]
    : Object.values(config.providers ?? {})
        .filter((provider) => provider.enabled)
        .map((provider) => provider.id)
  for (const providerId of [...new Set(providerIds)]) {
    for (const spec of CLI_SKILL_ROOT_SPECS[providerId] ?? []) {
      const root = resolveSkillRootSpecs(homeDir, "cli", [spec])[0]
      roots.set(pathKey(root.dir), root)
    }
  }

  for (const root of roots.values()) {
    const discovered = await scanStrictSkillsSubdir(root.dir, root.source, root.originLabel, root.providerId)
    for (const skill of discovered) {
      const fileKey = pathKey(skill.filePath)
      if (seenFiles.has(fileKey) || byId.has(skill.id)) continue
      seenFiles.add(fileKey)
      byId.set(skill.id, skill)
    }
  }
  return [...byId.values()]
}

export async function skillCatalogEntries(
  config: TeamConfig,
): Promise<Array<Omit<SkillCatalogEntry, "source"> & { source: "builtin" | "trusted" }>> {
  const catalog = await fullSkillCatalog(config)
  return catalog.map(({ id, name, description, source }) => ({
    id,
    name,
    description,
    source: source as "builtin" | "trusted",
  }))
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

async function resolveSkillPath(candidate: string, roots: string[], homeDir: string): Promise<string> {
  if (!candidate.trim()) throw new Error("技能路径不能为空")
  if (candidate.includes("\u0000")) throw new Error("技能路径包含非法字符")
  const absolute = path.resolve(candidate)
  const lexicalGlobalRoot = await matchingGlobalSkillRoot(absolute, homeDir)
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
    const globalRoot = lexicalGlobalRoot ?? (await matchingGlobalSkillRoot(real, homeDir))
    if (globalRoot && (!isStrictGlobalSkillFile(absolute, globalRoot.dir) || !isStrictGlobalSkillFile(real, globalRoot.dir))) {
      throw new Error("全局技能必须严格位于 <skills>/<single-subdir>/SKILL.md，且不得经过符号链接")
    }
    return real
  }
  if (info.isDirectory()) {
    const lexicalFile = path.join(absolute, "SKILL.md")
    const file = path.join(real, "SKILL.md")
    const fileReal = await realpathIfExists(file)
    if (!fileReal || !isPathInside(real, fileReal)) throw new Error("技能目录内缺少 SKILL.md")
    const globalRoot = lexicalGlobalRoot ?? (await matchingGlobalSkillRoot(real, homeDir)) ?? (await matchingGlobalSkillRoot(fileReal, homeDir))
    if (globalRoot && (!isStrictGlobalSkillFile(lexicalFile, globalRoot.dir) || !isStrictGlobalSkillFile(fileReal, globalRoot.dir))) {
      throw new Error("全局技能必须严格位于 <skills>/<single-subdir>/SKILL.md，且不得经过符号链接")
    }
    return fileReal
  }
  throw new Error("技能路径必须是 SKILL.md 或包含 SKILL.md 的目录")
}

export async function resolveSelectedSkills(
  input: { skillIds?: string[]; skillPaths?: string[] },
  config: TeamConfig,
  roots: string[],
  options?: { homeDir?: string },
): Promise<SelectedSkill[]> {
  const homeDir = options?.homeDir ?? os.homedir()
  const catalog = await fullSkillCatalog(config)
  const byId = new Map(catalog.map((skill) => [skill.id, skill]))
  let dualCatalog: SkillDefinition[] | null = null
  const selected: SelectedSkill[] = []
  const seen = new Set<string>()
  for (const id of (input.skillIds ?? []).slice(0, 16)) {
    let definition = byId.get(id)
    if (!definition) {
      dualCatalog ??= await dualSourceSkillCatalog(config, { homeDir })
      definition = dualCatalog.find((skill) => skill.id === id)
    }
    if (!definition) throw new Error(`未知技能 id: ${id}`)
    if (seen.has(definition.id)) continue
    if (definition.source === "host" || definition.source === "cli") {
      const globalRoot = await matchingGlobalSkillRoot(definition.filePath, homeDir)
      if (!globalRoot) throw new Error(`全局技能路径未找到对应技能根: ${id}`)
      if (!isStrictGlobalSkillFile(definition.filePath, globalRoot.dir)) {
        throw new Error(`全局技能路径未通过严格边界复核: ${id}`)
      }
    }
    const raw = await readFile(definition.filePath, "utf8")
    const sanitized = sanitizeSkillMarkdown(raw, definition.id)
    selected.push({ ...definition, name: sanitized.name, description: sanitized.description, content: sanitized.content })
    seen.add(definition.id)
  }
  for (const candidate of (input.skillPaths ?? []).slice(0, 16)) {
    const file = await resolveSkillPath(candidate, roots, homeDir)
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
        `${JSON.stringify({ name: `cli-team-task-${taskId}`, version: pluginBundleVersion(), description: "Task-scoped skills injected by CLI Team Console." }, null, 2)}\n`,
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
