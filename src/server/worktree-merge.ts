import { readFile, realpath, stat, unlink } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type {
  TeamTask,
  WorktreeChangedFile,
  WorktreeDiffReview,
  WorktreeMergeApplyResult,
  WorktreeMergePreview,
  WorktreeMergeState,
  WorktreeMergeUndoResult,
} from "../shared/types.js"
import { featureEnabled } from "./features.js"
import { runCommand } from "./process.js"
import { isTerminalStatus, type Store } from "./store.js"
import { isPathInside, nowIso, pathKey, randomId, truncateBytes } from "./util.js"
import { gitRepoRoot } from "./worktree.js"

const CONFIRM_TOKEN_TTL_MS = 5 * 60_000
const UNDO_WINDOW_MS = 24 * 60 * 60 * 1000

const repoMergeQueues = new Map<string, Promise<unknown>>()

async function withRepoMergeLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  const key = pathKey(repoRoot)
  const prev = repoMergeQueues.get(key) ?? Promise.resolve()
  const next = prev.catch(() => undefined).then(fn)
  const settled = next.then(
    () => undefined,
    () => undefined,
  )
  repoMergeQueues.set(key, settled)
  try {
    return await next
  } finally {
    if (repoMergeQueues.get(key) === settled) repoMergeQueues.delete(key)
  }
}

interface IssuedMergeToken {
  taskId: string
  beforeHead: string
  worktreeHead: string
  treeOid: string
  expiresAt: number
}

const issuedTokens = new Map<string, IssuedMergeToken>()

function pruneExpiredTokens(now = Date.now()): void {
  for (const [token, entry] of issuedTokens) {
    if (entry.expiresAt <= now) issuedTokens.delete(token)
  }
}

function issueConfirmToken(payload: Omit<IssuedMergeToken, "expiresAt">): string {
  pruneExpiredTokens()
  const token = `mrg_${randomId()}${randomId()}`
  issuedTokens.set(token, { ...payload, expiresAt: Date.now() + CONFIRM_TOKEN_TTL_MS })
  return token
}

function consumeConfirmToken(token: string | undefined, taskId: string): IssuedMergeToken {
  pruneExpiredTokens()
  const trimmed = typeof token === "string" ? token.trim() : ""
  if (!trimmed) {
    throw new Error("缺少一次性 confirmToken，请先调用 team_merge_preview 获取预检确认令牌")
  }
  const entry = issuedTokens.get(trimmed)
  if (!entry) {
    throw new Error("confirmToken 无效、已过期或已被使用，请重新执行合并预检")
  }
  issuedTokens.delete(trimmed)
  if (entry.taskId !== taskId) {
    throw new Error("confirmToken 与当前 taskId 不匹配，拒绝执行合并")
  }
  return entry
}

async function realpathOrResolve(candidate: string): Promise<string> {
  const resolved = path.resolve(candidate)
  const suffix: string[] = []
  let current = resolved
  while (true) {
    try {
      const real = await realpath(current)
      return suffix.length ? path.join(real, ...suffix.reverse()) : real
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return resolved
      suffix.push(path.basename(current))
      current = parent
    }
  }
}

async function assertRealpathInside(rootDir: string, targetPath: string, label = "路径"): Promise<string> {
  const [realRoot, realTarget] = await Promise.all([realpathOrResolve(rootDir), realpathOrResolve(targetPath)])
  if (!isPathInside(realRoot, realTarget)) {
    throw new Error(`${label}超出允许边界（可能存在 symlink/junction 逃逸）`)
  }
  return realTarget
}

function parsePorcelainPaths(stdout: string): string[] {
  const files: string[] = []
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const rest = line.slice(3).trim()
    const target = rest.includes(" -> ") ? rest.split(" -> ").pop() ?? rest : rest
    const cleaned = target.replace(/^"(.*)"$/, "$1").replace(/\\/g, "/")
    if (cleaned) files.push(cleaned)
  }
  return files
}

function validateRelativeFilePath(filePath: string): string {
  const normalized = filePath.trim().replace(/\\/g, "/")
  if (!normalized || normalized.includes("\u0000")) throw new Error("filePath 无效")
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) throw new Error("filePath 必须是相对路径")
  if (normalized.split("/").some((seg) => seg === "..")) throw new Error("filePath 不允许包含 ..")
  return normalized
}

async function resolveValidatedWorktree(
  store: Store,
  taskId: string,
  options: { requireTerminal?: boolean } = {},
): Promise<{ task: TeamTask; worktreePath: string; repoRoot: string }> {
  const task = await store.ensureTaskLogLoaded(taskId)
  if (!task) throw new Error(`任务不存在: ${taskId}`)
  if (options.requireTerminal && !isTerminalStatus(task.status)) {
    throw new Error(`任务 ${taskId} 当前处于 ${task.status} 状态，请等待任务完成后再预览或合并`)
  }
  if (!task.worktreePath) throw new Error(`任务 ${taskId} 没有关联的 Git worktree`)
  const info = await stat(task.worktreePath).catch(() => null)
  if (!info || !info.isDirectory()) throw new Error(`worktree 目录不存在: ${task.worktreePath}`)
  const realWorktree = await assertRealpathInside(store.paths.worktrees, task.worktreePath, "任务 worktree")
  const repoRoot = await gitRepoRoot(task.cwd)
  if (!repoRoot) throw new Error(`源工作目录不是 Git 仓库: ${task.cwd}`)
  return { task, worktreePath: realWorktree, repoRoot }
}

async function computeWorktreeTreeOid(worktreePath: string, worktreeHead: string, hasDirty: boolean): Promise<string> {
  if (!hasDirty) {
    const res = await runCommand("git", ["rev-parse", `${worktreeHead}^{tree}`], { cwd: worktreePath, timeoutMs: 6000 })
    if (res.code !== 0) throw new Error(`无法读取 worktree tree OID: ${res.stderr}`)
    return res.stdout.trim()
  }
  const tmpIndex = path.join(os.tmpdir(), `cli-team-idx-${randomId()}`)
  const indexEnv = { ...process.env, GIT_INDEX_FILE: tmpIndex }
  try {
    const readTree = await runCommand("git", ["read-tree", worktreeHead], { cwd: worktreePath, env: indexEnv, timeoutMs: 8000 })
    if (readTree.code !== 0) throw new Error(`git read-tree 失败: ${readTree.stderr}`)
    const addAll = await runCommand("git", ["add", "-A"], { cwd: worktreePath, env: indexEnv, timeoutMs: 10000 })
    if (addAll.code !== 0) throw new Error(`git add -A 失败: ${addAll.stderr}`)
    const writeTree = await runCommand("git", ["write-tree"], { cwd: worktreePath, env: indexEnv, timeoutMs: 8000 })
    if (writeTree.code !== 0) throw new Error(`git write-tree 失败: ${writeTree.stderr}`)
    return writeTree.stdout.trim()
  } finally {
    await unlink(tmpIndex).catch(() => undefined)
  }
}

function gitIdentityArgs(): string[] {
  return ["-c", "user.name=cli-team", "-c", "user.email=cli-team@local"]
}

/** 只读审查 worktree 变更文件与 Unified Diff，不修改任何文件或 Git 引用。 */
export async function reviewWorktreeChanges(
  store: Store,
  input: { taskId: string; filePath?: string; maxDiffBytes?: number },
): Promise<WorktreeDiffReview> {
  const { task, worktreePath, repoRoot } = await resolveValidatedWorktree(store, input.taskId)
  const scopedFile = input.filePath ? validateRelativeFilePath(input.filePath) : undefined
  if (scopedFile) {
    await assertRealpathInside(worktreePath, path.join(worktreePath, scopedFile), "目标文件")
  }
  const maxBytes = Math.max(4096, Math.min(input.maxDiffBytes ?? 128 * 1024, 512 * 1024))
  const [mainHeadRes, wtHeadRes] = await Promise.all([
    runCommand("git", ["rev-parse", "HEAD"], { cwd: repoRoot, timeoutMs: 6000 }),
    runCommand("git", ["rev-parse", "HEAD"], { cwd: worktreePath, timeoutMs: 6000 }),
  ])
  let baseRef = "HEAD"
  const mainHead = mainHeadRes.code === 0 ? mainHeadRes.stdout.trim() : ""
  const wtHead = wtHeadRes.code === 0 ? wtHeadRes.stdout.trim() : ""
  if (mainHead && wtHead && mainHead !== wtHead) {
    const mbRes = await runCommand("git", ["merge-base", mainHead, wtHead], { cwd: worktreePath, timeoutMs: 6000 })
    baseRef = mbRes.code === 0 && mbRes.stdout.trim() ? mbRes.stdout.trim() : mainHead
  }
  const pathArgs = scopedFile ? ["--", scopedFile] : []
  const [nameStatusRes, numstatRes, untrackedRes, diffRes] = await Promise.all([
    runCommand("git", ["diff", "--name-status", baseRef, ...pathArgs], { cwd: worktreePath, timeoutMs: 8000 }),
    runCommand("git", ["diff", "--numstat", baseRef, ...pathArgs], { cwd: worktreePath, timeoutMs: 8000 }),
    runCommand("git", ["ls-files", "--others", "--exclude-standard", ...pathArgs], { cwd: worktreePath, timeoutMs: 8000 }),
    runCommand("git", ["diff", baseRef, ...pathArgs], { cwd: worktreePath, timeoutMs: 10000, maxOutputBytes: 1024 * 1024 }),
  ])

  const fileMap = new Map<string, WorktreeChangedFile>()
  for (const line of (nameStatusRes.stdout || "").split(/\r?\n/)) {
    const parts = line.split("\t")
    if (parts.length < 2) continue
    const status = parts[0].trim().slice(0, 1) || "M"
    const p = (parts.at(-1) ?? "").trim().replace(/\\/g, "/")
    if (p) fileMap.set(p, { path: p, status })
  }
  for (const line of (numstatRes.stdout || "").split(/\r?\n/)) {
    const parts = line.split("\t")
    if (parts.length < 3) continue
    const added = parts[0] === "-" ? undefined : Number(parts[0])
    const deleted = parts[1] === "-" ? undefined : Number(parts[1])
    const p = parts.slice(2).join("\t").trim().replace(/\\/g, "/")
    if (!p) continue
    const existing = fileMap.get(p) ?? { path: p, status: "M" }
    fileMap.set(p, {
      ...existing,
      ...(Number.isFinite(added) ? { added } : {}),
      ...(Number.isFinite(deleted) ? { deleted } : {}),
    })
  }

  let untrackedDiff = ""
  let untrackedTruncated = false
  const untrackedFiles = (untrackedRes.stdout || "")
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/\\/g, "/"))
    .filter(Boolean)
  for (const rel of untrackedFiles) {
    if (!fileMap.has(rel)) fileMap.set(rel, { path: rel, status: "U" })
    const abs = await assertRealpathInside(worktreePath, path.join(worktreePath, rel), "未跟踪文件").catch(() => null)
    if (!abs) continue
    const raw = await readFile(abs).catch(() => null)
    if (!raw) continue
    if (raw.includes(0)) {
      untrackedDiff += `diff --git a/${rel} b/${rel}\nnew file\nBinary file\n`
      continue
    }
    const perFileLimit = scopedFile ? maxBytes : 32 * 1024
    const text = raw.length > perFileLimit
      ? truncateBytes(raw.subarray(0, perFileLimit + 4).toString("utf8"), perFileLimit)
      : raw.toString("utf8")
    if (raw.length > perFileLimit) untrackedTruncated = true
    const lines = text.split(/\r?\n/)
    const body = lines.map((l) => `+${l}`).join("\n")
    untrackedDiff += `diff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n${body}\n`
  }

  const combinedDiff = [diffRes.stdout || "", untrackedDiff].filter(Boolean).join("\n")
  const totalDiffBytes = Buffer.byteLength(combinedDiff, "utf8")
  const diffTruncated = untrackedTruncated || totalDiffBytes > maxBytes
  const diff = totalDiffBytes > maxBytes ? truncateBytes(combinedDiff, maxBytes) : combinedDiff
  return {
    taskId: task.id,
    worktreePath,
    branch: task.branch,
    repoRoot,
    files: [...fileMap.values()].slice(0, 500),
    diff,
    diffTruncated,
    totalDiffBytes,
  }
}

/**
 * 零副作用合并预检：可合并时签发一次性 5 分钟 TTL 的 confirmToken。
 */
export async function previewWorktreeMerge(
  store: Store,
  input: { taskId: string },
): Promise<WorktreeMergePreview> {
  const { task, worktreePath, repoRoot } = await resolveValidatedWorktree(store, input.taskId, { requireTerminal: true })
  const [mainStatusRes, beforeHeadRes, wtHeadRes, wtStatusRes] = await Promise.all([
    runCommand("git", ["status", "--porcelain"], { cwd: repoRoot, timeoutMs: 8000 }),
    runCommand("git", ["rev-parse", "HEAD"], { cwd: repoRoot, timeoutMs: 6000 }),
    runCommand("git", ["rev-parse", "HEAD"], { cwd: worktreePath, timeoutMs: 6000 }),
    runCommand("git", ["status", "--porcelain"], { cwd: worktreePath, timeoutMs: 8000 }),
  ])
  if (beforeHeadRes.code !== 0) throw new Error(`无法读取主仓库 HEAD: ${beforeHeadRes.stderr}`)
  if (wtHeadRes.code !== 0) throw new Error(`无法读取 worktree HEAD: ${wtHeadRes.stderr}`)

  const beforeHead = beforeHeadRes.stdout.trim()
  const worktreeHead = wtHeadRes.stdout.trim()
  const dirtyFiles = parsePorcelainPaths(mainStatusRes.stdout || "")
  const dirtyWorkspace = dirtyFiles.length > 0
  const hasUncommittedChanges = parsePorcelainPaths(wtStatusRes.stdout || "").length > 0

  let treeOid = await computeWorktreeTreeOid(worktreePath, worktreeHead, hasUncommittedChanges)
  let candidateCommit = worktreeHead
  if (hasUncommittedChanges) {
    const commitTree = await runCommand(
      "git",
      ["commit-tree", treeOid, "-p", worktreeHead, "-m", `cli-team preview ${task.id}`],
      { cwd: worktreePath, timeoutMs: 8000 },
    )
    if (commitTree.code !== 0) throw new Error(`git commit-tree 失败: ${commitTree.stderr}`)
    candidateCommit = commitTree.stdout.trim()
  }

  const [mergeTreeRes, diffNameRes] = await Promise.all([
    runCommand("git", ["merge-tree", "--write-tree", beforeHead, candidateCommit], { cwd: repoRoot, timeoutMs: 10000 }),
    runCommand("git", ["diff", "--name-status", `${beforeHead}...${candidateCommit}`], { cwd: repoRoot, timeoutMs: 8000 }),
  ])

  const conflictSet = new Set<string>()
  if (mergeTreeRes.code !== 0) {
    for (const line of `${mergeTreeRes.stdout}\n${mergeTreeRes.stderr}`.split(/\r?\n/)) {
      const m = /^CONFLICT\s*\([^)]+\)\s*:\s*Merge conflict in\s+(.+)$/i.exec(line.trim())
      if (m?.[1]) conflictSet.add(m[1].trim().replace(/\\/g, "/"))
      const m2 = /^\d+\s+[0-9a-f]+\s+\d\s+(.+)$/i.exec(line.trim())
      if (m2?.[1] && mergeTreeRes.stdout.includes("CONFLICT")) conflictSet.add(m2[1].trim().replace(/\\/g, "/"))
    }
  }
  const conflictFiles = [...conflictSet]
  const hasConflicts = mergeTreeRes.code !== 0
  const changedFiles: WorktreeChangedFile[] = []
  for (const line of (diffNameRes.stdout || "").split(/\r?\n/)) {
    const parts = line.split("\t")
    if (parts.length < 2) continue
    changedFiles.push({ path: parts.slice(1).join("\t").trim().replace(/\\/g, "/"), status: parts[0].trim().slice(0, 1) || "M" })
  }
  const canMerge = !dirtyWorkspace && !hasConflicts && changedFiles.length > 0
  const confirmToken = canMerge ? issueConfirmToken({ taskId: task.id, beforeHead, worktreeHead, treeOid }) : undefined
  const reason = dirtyWorkspace
    ? "主工作区存在未提交改动，请先自行 commit 或 stash，插件绝不自动 stash"
    : hasConflicts
      ? `检测到 ${conflictFiles.length || "若干"} 个文件冲突，无法直接合并`
      : changedFiles.length === 0
        ? "当前 worktree 相对主分支无实际变更"
        : undefined

  return {
    taskId: task.id,
    worktreePath,
    branch: task.branch,
    repoRoot,
    beforeHead,
    worktreeHead,
    hasUncommittedChanges,
    dirtyWorkspace,
    dirtyFiles: dirtyFiles.slice(0, 100),
    hasConflicts,
    conflictFiles,
    canMerge,
    changedFiles: changedFiles.slice(0, 500),
    ...(confirmToken ? { confirmToken } : {}),
    reason,
  }
}

/**
 * 安全本地合并：
 * - 受 mergeWorktreeReview 开关与 store 写锁门控
 * - 校验一次性 confirmToken、主工作区干净（绝不自动 stash）
 * - 创建 refs/cli-team-backup/<taskId>，先写 merges.jsonl 再执行 --no-ff 合并
 * - 冲突/失败自动 git merge --abort 并保留 worktree
 * - 仅当合并成功且 removeWorktree === true && confirmRemoveWorktree === true 时清理 worktree
 */
export async function applyWorktreeMerge(
  store: Store,
  input: {
    taskId: string
    confirmToken?: string
    commitMessage?: string
    removeWorktree?: boolean
    confirmRemoveWorktree?: boolean
  },
): Promise<WorktreeMergeApplyResult> {
  if (!featureEnabled("mergeWorktreeReview")) {
    throw new Error("mergeWorktreeReview 开关未开启，本地合并已禁用")
  }
  store.assertWritable?.()
  const token = consumeConfirmToken(input.confirmToken, input.taskId)
  const { task, worktreePath, repoRoot } = await resolveValidatedWorktree(store, input.taskId, { requireTerminal: true })
  return await withRepoMergeLock(repoRoot, async () => {
    if (task.mergeState?.status === "merged") {
      throw new Error("该任务的 worktree 变更已经合并，请勿重复合并")
    }

    const [mainStatusRes, currentHeadRes, mainBranchRes, wtHeadRes, wtStatusRes] = await Promise.all([
      runCommand("git", ["status", "--porcelain"], { cwd: repoRoot, timeoutMs: 8000 }),
      runCommand("git", ["rev-parse", "HEAD"], { cwd: repoRoot, timeoutMs: 6000 }),
      runCommand("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repoRoot, timeoutMs: 6000 }),
      runCommand("git", ["rev-parse", "HEAD"], { cwd: worktreePath, timeoutMs: 6000 }),
      runCommand("git", ["status", "--porcelain"], { cwd: worktreePath, timeoutMs: 8000 }),
    ])
    const dirtyFiles = parsePorcelainPaths(mainStatusRes.stdout || "")
    if (dirtyFiles.length > 0) {
      throw new Error("主工作区存在未提交改动，请先自行 commit 或 stash，插件绝不自动 stash")
    }
    const beforeHead = currentHeadRes.stdout.trim()
    if (!beforeHead || beforeHead !== token.beforeHead) {
      throw new Error("主分支 HEAD 已发生变化，请重新执行合并预检")
    }
    let worktreeCommit = wtHeadRes.stdout.trim()
    if (worktreeCommit !== token.worktreeHead) {
      throw new Error("worktree HEAD 已发生变化，请重新执行合并预检")
    }
    const wtDirty = parsePorcelainPaths(wtStatusRes.stdout || "").length > 0
    const liveTreeOid = await computeWorktreeTreeOid(worktreePath, worktreeCommit, wtDirty)
    if (liveTreeOid !== token.treeOid) {
      throw new Error("worktree 内容在预检后发生变更（TOCTOU 防护拦截），请重新执行合并预检")
    }

    const backupRef = `refs/cli-team-backup/${task.id}`
    const mergeMsg = (input.commitMessage || "").trim() || `cli-team: merge ${task.title || task.id} (${task.branch || task.id})`
    // 严格先写独立审计日志，再执行任何 Git 写操作（commit / update-ref / merge）。
    await store.appendMergeAudit({
      at: nowIso(),
      action: "merge_apply_start",
      taskId: task.id,
      repoRoot,
      worktreePath,
      branch: task.branch,
      beforeHead,
      worktreeHead: worktreeCommit,
      treeOid: liveTreeOid,
      backupRef,
    })

    if (wtDirty) {
      const addRes = await runCommand("git", ["add", "-A"], { cwd: worktreePath, timeoutMs: 10000 })
      if (addRes.code !== 0) throw new Error(`暂存 worktree 变更失败: ${addRes.stderr}`)
      const wtMsg = `cli-team: worktree changes for ${task.id}`
      const commitRes = await runCommand("git", [...gitIdentityArgs(), "commit", "-m", wtMsg], { cwd: worktreePath, timeoutMs: 10000 })
      if (commitRes.code !== 0) throw new Error(`提交 worktree 变更失败: ${commitRes.stderr || commitRes.stdout}`)
      const newWtHead = await runCommand("git", ["rev-parse", "HEAD"], { cwd: worktreePath, timeoutMs: 6000 })
      if (newWtHead.code !== 0) throw new Error(`读取 worktree 提交失败: ${newWtHead.stderr}`)
      worktreeCommit = newWtHead.stdout.trim()
    }

    const refRes = await runCommand("git", ["update-ref", backupRef, beforeHead], { cwd: repoRoot, timeoutMs: 6000 })
    if (refRes.code !== 0) throw new Error(`创建备份引用 ${backupRef} 失败: ${refRes.stderr}`)

    const mergeRes = await runCommand(
      "git",
      [...gitIdentityArgs(), "merge", "--no-ff", worktreeCommit, "-m", mergeMsg],
      { cwd: repoRoot, timeoutMs: 20_000 },
    )
    if (mergeRes.code !== 0) {
      await runCommand("git", ["merge", "--abort"], { cwd: repoRoot, timeoutMs: 8000 }).catch(() => undefined)
      await store.appendMergeAudit({
        at: nowIso(),
        action: "merge_apply_failed",
        taskId: task.id,
        repoRoot,
        beforeHead,
        worktreeHead: worktreeCommit,
        backupRef,
        error: (mergeRes.stderr || mergeRes.stdout || "merge failed").slice(0, 1000),
      }).catch(() => undefined)
      throw new Error(`本地合并失败，已自动执行 git merge --abort 并保留 worktree：${(mergeRes.stderr || mergeRes.stdout || "").trim()}`)
    }

    const headAfter = await runCommand("git", ["rev-parse", "HEAD"], { cwd: repoRoot, timeoutMs: 6000 })
    if (headAfter.code !== 0) throw new Error(`合并后读取 HEAD 失败: ${headAfter.stderr}`)
    const mergeCommit = headAfter.stdout.trim()
    const mergedAt = nowIso()

    let worktreeRemoved = false
    const currentMainBranch = mainBranchRes.code === 0 ? mainBranchRes.stdout.trim() : undefined
    const mergeState: WorktreeMergeState = {
      status: "merged",
      mergedAt,
      repoRoot,
      ...(currentMainBranch && currentMainBranch !== "HEAD" ? { branch: currentMainBranch } : {}),
      beforeHead,
      worktreeHead: worktreeCommit,
      mergeCommit,
      backupRef,
      worktreeRemoved: false,
    }

    await store.appendMergeAudit({
      at: mergedAt,
      action: "merge_apply_succeeded",
      taskId: task.id,
      repoRoot,
      beforeHead,
      worktreeHead: worktreeCommit,
      mergeCommit,
      backupRef,
    })

    if (input.removeWorktree === true && input.confirmRemoveWorktree === true) {
      const safeWorktree = await assertRealpathInside(store.paths.worktrees, worktreePath, "待清理 worktree")
      await store.appendMergeAudit({
        at: nowIso(),
        action: "worktree_remove_start",
        taskId: task.id,
        worktreePath: safeWorktree,
        mergeCommit,
      })
      const rmRes = await runCommand("git", ["worktree", "remove", "--force", safeWorktree], { cwd: repoRoot, timeoutMs: 12_000 })
      if (rmRes.code === 0) {
        worktreeRemoved = true
        mergeState.worktreeRemoved = true
        await store.appendMergeAudit({
          at: nowIso(),
          action: "worktree_remove_succeeded",
          taskId: task.id,
          worktreePath: safeWorktree,
          mergeCommit,
        })
      } else {
        await store.appendMergeAudit({
          at: nowIso(),
          action: "worktree_remove_failed",
          taskId: task.id,
          worktreePath: safeWorktree,
          error: (rmRes.stderr || rmRes.stdout || "remove failed").slice(0, 500),
        }).catch(() => undefined)
      }
    }

    await store.updateTask(task.id, (current) => {
      current.mergeState = mergeState
    }, true)

    return {
      taskId: task.id,
      status: "merged",
      repoRoot,
      beforeHead,
      worktreeHead: worktreeCommit,
      mergeCommit,
      backupRef,
      mergedAt,
      worktreeRemoved,
    }
  })
}

/**
 * 24 小时安全撤销已合并变更：默认 `git revert -m 1 --no-edit`，禁止 `git reset --hard`。
 */
export async function undoWorktreeMerge(
  store: Store,
  input: { taskId: string; preferFastReset?: boolean },
): Promise<WorktreeMergeUndoResult> {
  if (!featureEnabled("mergeWorktreeReview")) {
    throw new Error("mergeWorktreeReview 开关未开启，撤销合并已禁用")
  }
  store.assertWritable?.()
  const task = await store.ensureTaskLogLoaded(input.taskId)
  if (!task) throw new Error(`任务不存在: ${input.taskId}`)
  const mergeState = task.mergeState
  if (!mergeState || mergeState.status !== "merged") {
    throw new Error("该任务尚无处于已合并状态的记录，无法撤销")
  }
  const mergedAtMs = Date.parse(mergeState.mergedAt)
  if (!Number.isFinite(mergedAtMs) || Date.now() - mergedAtMs > UNDO_WINDOW_MS) {
    throw new Error("已超过 24 小时安全撤销窗口，请手动使用 git revert 处理")
  }
  const repoRoot = mergeState.repoRoot ?? await gitRepoRoot(task.cwd)
  if (!repoRoot) throw new Error(`源工作目录不是 Git 仓库: ${task.cwd}`)

  return await withRepoMergeLock(repoRoot, async () => {
    const [statusRes, headRes, branchRes, ancestorRes] = await Promise.all([
      runCommand("git", ["status", "--porcelain"], { cwd: repoRoot, timeoutMs: 8000 }),
      runCommand("git", ["rev-parse", "HEAD"], { cwd: repoRoot, timeoutMs: 6000 }),
      runCommand("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repoRoot, timeoutMs: 6000 }),
      runCommand("git", ["merge-base", "--is-ancestor", mergeState.mergeCommit, "HEAD"], { cwd: repoRoot, timeoutMs: 6000 }),
    ])
    if (parsePorcelainPaths(statusRes.stdout || "").length > 0) {
      throw new Error("主工作区存在未提交改动，无法执行撤销合并（绝不覆盖未保存改动）")
    }
    if (ancestorRes.code !== 0) {
      throw new Error("当前分支不包含该合并提交，请先切回原目标分支再执行撤销")
    }
    const currentHead = headRes.stdout.trim()
    const currentBranch = branchRes.code === 0 ? branchRes.stdout.trim() : ""
    const branchMatches = !mergeState.branch || currentBranch === mergeState.branch
    const useResetMerge = input.preferFastReset === true && currentHead === mergeState.mergeCommit && branchMatches
    const method: "revert" | "reset_merge" = useResetMerge ? "reset_merge" : "revert"

  await store.appendMergeAudit({
    at: nowIso(),
    action: "merge_undo_start",
    taskId: task.id,
    repoRoot,
    mergeCommit: mergeState.mergeCommit,
    beforeHead: mergeState.beforeHead,
    method,
  })

  if (useResetMerge) {
    const resetRes = await runCommand("git", ["reset", "--merge", mergeState.beforeHead], { cwd: repoRoot, timeoutMs: 12_000 })
    if (resetRes.code !== 0) {
      await store.appendMergeAudit({
        at: nowIso(),
        action: "merge_undo_failed",
        taskId: task.id,
        method,
        error: (resetRes.stderr || resetRes.stdout || "reset --merge failed").slice(0, 1000),
      }).catch(() => undefined)
      throw new Error(`撤销合并（reset --merge）失败: ${(resetRes.stderr || resetRes.stdout || "").trim()}`)
    }
  } else {
    const revertRes = await runCommand(
      "git",
      [...gitIdentityArgs(), "revert", "-m", "1", "--no-edit", mergeState.mergeCommit],
      { cwd: repoRoot, timeoutMs: 15_000 },
    )
    if (revertRes.code !== 0) {
      await runCommand("git", ["revert", "--abort"], { cwd: repoRoot, timeoutMs: 8000 }).catch(() => undefined)
      await store.appendMergeAudit({
        at: nowIso(),
        action: "merge_undo_failed",
        taskId: task.id,
        method,
        error: (revertRes.stderr || revertRes.stdout || "revert failed").slice(0, 1000),
      }).catch(() => undefined)
      throw new Error(`撤销合并（git revert -m 1）失败，已自动放弃 revert：${(revertRes.stderr || revertRes.stdout || "").trim()}`)
    }
  }

  const afterHead = await runCommand("git", ["rev-parse", "HEAD"], { cwd: repoRoot, timeoutMs: 6000 })
  const revertCommit = afterHead.stdout.trim() || mergeState.beforeHead
  const revertedAt = nowIso()

  const nextState: WorktreeMergeState = {
    ...mergeState,
    status: "reverted",
    revertedAt,
    revertCommit,
    undoMethod: method,
  }
  await store.appendMergeAudit({
    at: revertedAt,
    action: "merge_undo_succeeded",
    taskId: task.id,
    repoRoot,
    mergeCommit: mergeState.mergeCommit,
    revertCommit,
    method,
  })
  await store.updateTask(task.id, (current) => {
    current.mergeState = nextState
  }, true)

  return {
    taskId: task.id,
    status: "reverted",
    method,
    mergeCommit: mergeState.mergeCommit,
    revertCommit,
    revertedAt,
  }
  })
}
