/**
 * Side-effect-free Git checkpoints, inspired by OpenHands / LangGraph Studio.
 *
 * Design rules enforced here:
 *  - Only `execFile` is used: no shell is ever spawned and no argument is
 *    concatenated into a command string, so paths/labels cannot be injected.
 *  - A checkpoint never writes the stash stack (`git stash create` only mints an
 *    anonymous commit and returns its OID), never commits and never pushes.
 *  - Restoring is fail-closed: it refuses to run inside the main working tree or
 *    a bare repo and only ever runs `git checkout <oid> -- .` inside a linked
 *    worktree — never `reset --hard`, never touching anything outside `-- .`.
 */
import { execFile } from "node:child_process"
import path from "node:path"

const OID_PATTERN = /^[0-9a-fA-F]{7,40}$/
const FULL_OID_PATTERN = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/
const DEFAULT_DIFF_MAX_BYTES = 256 * 1024

export type GitCheckpointResult =
  | { created: false; reason: "clean" }
  | { created: true; oid: string; label: string; createdAt: string; worktreePath: string }

export interface GitCheckpointDiff {
  fromOid: string
  toOid?: string
  diff: string
  truncated: boolean
}

export interface GitCheckpointRestore {
  restored: boolean
  oid: string
  worktreePath: string
}

/** Run git with an explicit argument vector (never a shell string). */
function git(worktreePath: string, args: readonly string[], maxBuffer = 8 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args as string[],
      { cwd: worktreePath, windowsHide: true, maxBuffer, encoding: "utf8" },
      (error, stdout) => {
        if (error) {
          reject(error)
          return
        }
        resolve(String(stdout ?? ""))
      },
    )
  })
}

/** Throw unless `worktreePath` is inside a Git working tree. */
async function assertGitWorkTree(worktreePath: string): Promise<void> {
  if (typeof worktreePath !== "string" || !worktreePath.trim()) {
    throw new Error("worktreePath 不能为空")
  }
  let inside: string
  try {
    inside = (await git(worktreePath, ["rev-parse", "--is-inside-work-tree"])).trim()
  } catch {
    throw new Error(`不是 Git 工作区：${worktreePath}`)
  }
  if (inside !== "true") throw new Error(`不是 Git 工作区：${worktreePath}`)
}

function assertOid(oid: string, label: string): string {
  if (typeof oid !== "string" || !OID_PATTERN.test(oid)) {
    throw new Error(`${label} 必须是 7..40 位十六进制 OID`)
  }
  return oid
}

function pathKey(input: string): string {
  const resolved = path.resolve(input)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

function truncateUtf8(input: string, maxBytes: number): string {
  const marker = "\n…[diff truncated]"
  const buffer = Buffer.from(input, "utf8")
  if (buffer.length <= maxBytes) return input
  const reserve = Buffer.byteLength(marker, "utf8")
  let end = Math.max(0, maxBytes - reserve)
  let text = buffer.subarray(0, end).toString("utf8").replace(/\uFFFD+$/u, "")
  return `${text}${marker}`
}

/**
 * Mint an anonymous checkpoint commit without touching the stash stack.
 * Returns `{ created: false, reason: "clean" }` when there are no changes.
 */
export async function createGitCheckpoint(worktreePath: string, label: string): Promise<GitCheckpointResult> {
  await assertGitWorkTree(worktreePath)
  const rawLabel = typeof label === "string" ? label.trim().slice(0, 200) : ""
  if (rawLabel.startsWith("-")) {
    throw new Error("检查点标签不能以 '-' 开头")
  }
  const safeLabel = rawLabel
  const oid = (await git(worktreePath, ["stash", "create", safeLabel])).trim()
  if (!oid) return { created: false, reason: "clean" }
  if (!FULL_OID_PATTERN.test(oid)) {
    throw new Error(`git stash create 返回了非预期 OID：${oid.slice(0, 64)}`)
  }
  return { created: true, oid, label: safeLabel, createdAt: new Date().toISOString(), worktreePath }
}

/**
 * Return `git diff <fromOid> [<toOid>]`, truncated to `maxBytes` when needed.
 * Both OIDs are validated as 7..40 hex before reaching git.
 */
export async function diffGitCheckpoints(
  worktreePath: string,
  fromOid: string,
  toOid?: string,
  maxBytes = DEFAULT_DIFF_MAX_BYTES,
): Promise<GitCheckpointDiff> {
  await assertGitWorkTree(worktreePath)
  const from = assertOid(fromOid, "fromOid")
  const to = toOid === undefined ? undefined : assertOid(toOid, "toOid")
  const args = to ? ["diff", from, to] : ["diff", from]
  const raw = await git(worktreePath, args)
  const limit = Math.max(0, Math.trunc(maxBytes))
  if (Buffer.byteLength(raw, "utf8") <= limit) {
    return { fromOid: from, toOid: to, diff: raw, truncated: false }
  }
  return { fromOid: from, toOid: to, diff: truncateUtf8(raw, limit), truncated: true }
}

/**
 * Restore tracked files from `oid` into the working tree of an isolated linked
 * worktree via `git checkout <oid> -- .`.
 *
 * Fail-closed: rejects the main working tree and bare repos. A linked worktree
 * is detected by `--git-dir !== --git-common-dir`; in the main repo both point
 * at the same `.git`, so the restore is refused.
 */
export async function restoreGitCheckpoint(
  worktreePath: string,
  oid: string,
): Promise<GitCheckpointRestore> {
  await assertGitWorkTree(worktreePath)
  const target = assertOid(oid, "oid")
  const [bare, gitDir, commonDir] = await Promise.all([
    git(worktreePath, ["rev-parse", "--is-bare-repository"]).then((value) => value.trim()),
    git(worktreePath, ["rev-parse", "--git-dir"]).then((value) => value.trim()),
    git(worktreePath, ["rev-parse", "--git-common-dir"]).then((value) => value.trim()),
  ])
  if (bare === "true") throw new Error("拒绝在裸仓库中恢复检查点")
  if (!gitDir || !commonDir) throw new Error("无法判定 Git worktree 类型")
  const resolvedGitDir = pathKey(path.resolve(worktreePath, gitDir))
  const resolvedCommonDir = pathKey(path.resolve(worktreePath, commonDir))
  if (resolvedGitDir === resolvedCommonDir) {
    throw new Error("拒绝在主工作区恢复检查点：仅允许在隔离的 linked worktree 中执行")
  }
  await git(worktreePath, ["checkout", target, "--", "."])
  return { restored: true, oid: target, worktreePath }
}
