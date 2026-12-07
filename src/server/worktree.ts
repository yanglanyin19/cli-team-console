import { mkdir } from "node:fs/promises"
import path from "node:path"
import { runCommand } from "./process.js"
import { ensureDir, isPathInside, pathKey, formatError } from "./util.js"

interface CacheEntry {
  root: string | null
  at: number
}

const repoCache = new Map<string, CacheEntry>()
const REPO_CACHE_MS = 5000

export async function gitRepoRoot(cwd: string): Promise<string | null> {
  const key = pathKey(cwd)
  const cached = repoCache.get(key)
  if (cached && Date.now() - cached.at < REPO_CACHE_MS) return cached.root
  const result = await runCommand("git", ["rev-parse", "--show-toplevel"], { cwd, timeoutMs: 8000 })
  let root: string | null = null
  if (result.code === 0) {
    const line = result.stdout.split(/\r?\n/).map((item) => item.trim()).find(Boolean)
    if (line && path.isAbsolute(line)) root = line
  }
  repoCache.set(key, { root, at: Date.now() })
  return root
}

export async function isGitRepository(cwd: string): Promise<boolean> {
  return (await gitRepoRoot(cwd)) !== null
}

export interface WorktreeResult {
  worktreePath: string
  cwd: string
  branch: string
  repoRoot: string
}

/** Create an isolated worktree under the plugin data directory. Never commits or merges. */
export async function createTaskWorktree(
  sourceCwd: string,
  dataDir: string,
  taskId: string,
): Promise<WorktreeResult> {
  const repoRoot = await gitRepoRoot(sourceCwd)
  if (!repoRoot) throw new Error("当前目录不是 Git 仓库，无法创建 worktree")
  const worktreesRoot = path.join(dataDir, "worktrees")
  await ensureDir(worktreesRoot)
  const worktreePath = path.join(worktreesRoot, taskId)
  const branch = `cli-team/${taskId}`
  const add = await runCommand("git", ["worktree", "add", "-b", branch, worktreePath, "HEAD"], {
    cwd: repoRoot,
    timeoutMs: 60_000,
    maxOutputBytes: 512 * 1024,
  })
  if (add.code !== 0) {
    throw new Error(`创建 Git worktree 失败: ${(add.stderr || add.stdout || add.error || "").trim().slice(0, 4000)}`)
  }
  const relative = path.relative(repoRoot, sourceCwd)
  let effectiveCwd = worktreePath
  if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) {
    const candidate = path.join(worktreePath, relative)
    if (isPathInside(worktreePath, candidate)) {
      effectiveCwd = candidate
      await mkdir(candidate, { recursive: true }).catch(() => undefined)
    }
  }
  return { worktreePath, cwd: effectiveCwd, branch, repoRoot }
}

export function worktreeDiagnostic(error: unknown): string {
  return formatError(error)
}

function normalizeChangedPath(raw: string): string {
  let value = raw.trim()
  if (!value) return ""
  if (value.startsWith('"') && value.endsWith('"') && value.length > 1) {
    value = value.slice(1, -1).replace(/\\(.)/g, "$1")
  }
  return value.replace(/\\/g, "/")
}

/**
 * 列出 worktree 相对 HEAD 的变更文件（diff + status 双通道）。
 * 出错或非 Git 目录时安全返回 []，绝不阻断任务终态。
 */
export async function listWorktreeChangedFiles(worktreePath: string): Promise<string[]> {
  const options = { cwd: worktreePath, timeoutMs: 6000 }
  const [diff, status] = await Promise.all([
    runCommand("git", ["diff", "--name-only", "HEAD"], options).catch(() => null),
    runCommand("git", ["status", "--porcelain"], options).catch(() => null),
  ])
  const files = new Set<string>()
  if (diff && diff.code === 0) {
    for (const line of diff.stdout.split(/\r?\n/)) {
      const item = normalizeChangedPath(line)
      if (item) files.add(item)
    }
  }
  if (status && status.code === 0) {
    for (const line of status.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue
      const rest = line.slice(3)
      const target = rest.includes(" -> ") ? rest.split(" -> ").pop() ?? rest : rest
      const item = normalizeChangedPath(target)
      if (item) files.add(item)
    }
  }
  return [...files].slice(0, 200)
}
