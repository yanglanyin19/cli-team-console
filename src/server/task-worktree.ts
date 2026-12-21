import { realpath, rm, stat } from "node:fs/promises"
import path from "node:path"
import type { ProviderConfig, ProviderEnv, TaskMode, TeamTask } from "../shared/types.js"
import { detectCrossModifiedFiles } from "./concurrency-guard.js"
import { isWslCommand, runCommand, wslWorktreeBlocked } from "./process.js"
import type { Store } from "./store.js"
import type { RequestContext, TaskRuntime } from "./task-scheduler.js"
import { isPathInside, pathKey } from "./util.js"
import { createTaskWorktree, listWorktreeChangedFiles } from "./worktree.js"

export { applyWorktreeMerge, previewWorktreeMerge, reviewWorktreeChanges, undoWorktreeMerge } from "./worktree-merge.js"

/** 解析 Provider 显式运行环境；未显式配置时按可执行路径前缀向后兼容推断。 */
export function resolveProviderEnv(provider: Pick<ProviderConfig, "executable" | "custom" | "env">, fallbackDistro = ""): ProviderEnv {
  if (provider.env) return provider.env
  const exec = provider.custom?.executable?.trim() || provider.executable
  if (isWslCommand(exec)) {
    return { host: "wsl", distro: fallbackDistro }
  }
  return { host: "windows" }
}

export async function realpathOrResolve(candidate: string): Promise<string> {
  try {
    return await realpath(candidate)
  } catch {
    return path.resolve(candidate)
  }
}

/**
 * 严格校验目标路径的真实路径（realpath）位于指定根目录 realpath 之内，
 * 拦截 symlink 或 Windows junction 逃逸。
 */
export async function assertRealpathInside(rootDir: string, targetPath: string, label = "路径"): Promise<string> {
  const [realRoot, realTarget] = await Promise.all([realpathOrResolve(rootDir), realpathOrResolve(targetPath)])
  if (!isPathInside(realRoot, realTarget)) {
    throw new Error(`${label}超出允许边界（可能存在 symlink/junction 逃逸）`)
  }
  return realTarget
}

/**
 * Validate a requested working directory.
 *
 * Rejects empty/NUL/overlong/nonexistent/non-directory paths, `..` traversal
 * that resolves outside every whitelisted root, and symlink escapes (the
 * realpath of the candidate must still sit inside a realpath'd root).
 */
export async function validateCwd(cwd: string, context: RequestContext): Promise<string> {
  if (!cwd.trim()) throw new Error("cwd 不能为空")
  if (cwd.includes("\u0000")) throw new Error("cwd 含非法字符")
  if (cwd.length > 1024) throw new Error("cwd 过长")
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(cwd)) {
    if (!path.isAbsolute(cwd)) throw new Error("cwd 不允许包含 .. 路径穿越")
  }
  const absolute = path.resolve(cwd)
  let info
  try {
    info = await stat(absolute)
  } catch {
    throw new Error(`cwd 不存在: ${cwd}`)
  }
  if (!info.isDirectory()) throw new Error(`cwd 不是目录: ${cwd}`)
  const roots = [context.cwd, ...(context.additionalDirectories ?? []), ...(context.workspaceRoots ?? [])]
    .filter((item): item is string => !!item?.trim())
  if (!roots.length) {
    throw new Error("cwd 超出当前请求范围：未提供任何允许根目录（cwd / additionalDirectories / workspaceRoots 均为空），已拒绝访问")
  }
  const real = await realpathOrResolve(absolute)
  let allowed = false
  for (const root of roots) {
    const realRoot = await realpathOrResolve(root)
    if (isPathInside(realRoot, real)) {
      allowed = true
      break
    }
  }
  if (!allowed) throw new Error("cwd 超出当前请求 cwd / additionalDirectories / workspaceRoots 范围")
  return absolute
}

/**
 * V05：只读会话切换到 edit 时，旧 runtime 可能保留 worktreeRequested=false。
 * 未显式要求 worktree:false 的 read→edit 切换必须强制开启 worktree 隔离；
 * 已显式关闭 worktree 的 edit 任务（始终是 edit）不在此处覆盖。
 */
export function applyWorktreePolicyForSend(
  runtime: TaskRuntime,
  previousMode: TaskMode,
  nextMode: TaskMode | undefined,
  worktreePath?: string,
): void {
  if (worktreePath || (previousMode === "read" && nextMode === "edit")) {
    runtime.worktreeRequested = true
  }
}

/**
 * V07: remove a worktree directory/branch created for a task that never got its
 * worktreePath persisted (cancel/failure/crash). Safe to call when absent.
 */
async function cleanupWorktreeArtifacts(cwd: string, worktreePath: string, branch: string): Promise<void> {
  await runCommand("git", ["worktree", "remove", "--force", worktreePath], { cwd, timeoutMs: 15_000 }).catch(() => null)
  await rm(worktreePath, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }).catch(() => undefined)
  await runCommand("git", ["worktree", "prune"], { cwd, timeoutMs: 10_000 }).catch(() => null)
  await runCommand("git", ["branch", "-D", branch], { cwd, timeoutMs: 10_000 }).catch(() => null)
}

async function cleanupResidualWorktree(store: Store, task: TeamTask): Promise<void> {
  const worktreePath = path.join(store.paths.worktrees, task.id)
  const branch = `cli-team/${task.id}`
  const pathExists = await stat(worktreePath).then(() => true).catch(() => false)
  const branchCheck = await runCommand("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
    cwd: task.cwd,
    timeoutMs: 8_000,
  }).catch(() => null)
  const branchExists = branchCheck?.code === 0
  if (!pathExists && !branchExists) return
  await cleanupWorktreeArtifacts(task.cwd, worktreePath, branch)
}

export async function prepareExecutionWorktree(input: {
  store: Store
  task: TeamTask
  runtime: TaskRuntime
  provider: ProviderConfig
  gitRepoPromise: Promise<boolean>
  throwIfCancelled: () => void
  throwIfStopping: () => void
}): Promise<{ effectiveCwd: string; worktreePath?: string }> {
  const { store, task, runtime, provider, gitRepoPromise, throwIfCancelled, throwIfStopping } = input
  let effectiveCwd = task.cwd
  let worktreePath = task.worktreePath
  const needsWorktree = task.mode === "edit" && !worktreePath && !!runtime.worktreeRequested

  if (task.mode === "edit" && worktreePath) {
    try {
      const info = await stat(worktreePath)
      if (!info.isDirectory()) throw new Error("not a directory")
      await assertRealpathInside(store.paths.worktrees, worktreePath, "任务 worktree")
    } catch (error) {
      if (error instanceof Error && error.message.includes("超出允许边界")) throw error
      throw new Error(`任务 worktree 已不存在: ${worktreePath}`)
    }
    effectiveCwd = runtime.effectiveCwd ?? worktreePath
    return { effectiveCwd, worktreePath }
  }

  if (needsWorktree) {
    const git = await gitRepoPromise
    throwIfCancelled()
    throwIfStopping()
    if (git) {
      if (wslWorktreeBlocked(provider?.custom?.executable?.trim() || provider?.executable)) {
        throw new Error("WSL CLI 不支持 worktree 隔离（首期 fail-closed 拒绝）")
      }
      // A crashed earlier attempt may have left the deterministic path/branch
      // behind without persisting worktreePath; clear it before retrying.
      await cleanupResidualWorktree(store, task)
      throwIfCancelled()
      throwIfStopping()
      const created = await createTaskWorktree(task.cwd, store.paths.data, task.id)
      try {
        throwIfCancelled()
        throwIfStopping()
        worktreePath = created.worktreePath
        effectiveCwd = created.cwd
        runtime.effectiveCwd = created.cwd
        await store.updateTask(
          task.id,
          (current) => {
            current.worktreePath = created.worktreePath
            current.branch = created.branch
          },
          true,
        )
      } catch (error) {
        runtime.effectiveCwd = undefined
        await cleanupWorktreeArtifacts(task.cwd, created.worktreePath, created.branch)
        throw error
      }
      store.appendEvent(task.id, {
        type: "status",
        role: "system",
        text: `已创建独立 worktree：${created.worktreePath}（分支 ${created.branch}，不会自动提交或合并）`,
        data: { worktreePath: created.worktreePath, branch: created.branch, repoRoot: created.repoRoot },
      })
    }
  }
  return { effectiveCwd, worktreePath }
}

/** 终态交叉修改文件预警：探测 worktree 变更并比对兄弟 edit 任务，只预警不阻断。 */
export async function recordCrossModifiedFiles(store: Store, task: TeamTask): Promise<void> {
  if (!task.worktreePath) return
  const files = await listWorktreeChangedFiles(task.worktreePath)
  if (!files.length) return
  const peers = store
    .listTasks()
    .filter((other) => other.mode === "edit" && (other.runId === task.runId || pathKey(other.cwd) === pathKey(task.cwd)))
  const hits = detectCrossModifiedFiles(task.id, files, peers)
  const overlap = [...new Set(hits.flatMap((hit) => hit.files))]
  await store.updateTask(task.id, (current) => {
    current.modifiedFiles = files
    if (overlap.length) current.crossModifiedFiles = [...new Set([...(current.crossModifiedFiles ?? []), ...overlap])]
  })
    if (hits.length) {
      store.appendEvent(task.id, {
        type: "status",
        role: "system",
        text: `交叉修改文件预警：${overlap.slice(0, 10).join(", ")}`,
        data: { kind: "cross_modified_files", files: overlap.slice(0, 100), peerTaskIds: hits.map((hit) => hit.peerTaskId) },
      })
    }
  }
