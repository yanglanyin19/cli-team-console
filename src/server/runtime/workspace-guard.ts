import { realpath, stat } from "node:fs/promises"
import path from "node:path"
import type { RequestContext } from "../task-scheduler.js"
import { isPathInside } from "../util.js"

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

/** 规范化目录键：resolve + 去尾斜杠 + Windows 小写。 */
export function normalizeWorkspacePath(cwd: string): string {
  const resolved = path.resolve(cwd)
  const root = path.parse(resolved).root
  const trimmed = resolved.length > root.length ? resolved.replace(/[\\/]+$/, "") : resolved
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed
}

function overlaps(a: string, b: string): boolean {
  return isPathInside(a, b) || isPathInside(b, a)
}

interface Waiter {
  cwd: string
  resolve: (release: () => void) => void
}

/**
 * 分层写锁：同目录或父子包含目录的 edit 任务强制串行；不相交目录允许真并行。
 * read 任务不进入此队列，因此不会阻塞也不会被阻塞。
 */
export class WorkspaceEditQueue {
  private readonly active = new Map<string, () => void>()
  private readonly waiters: Waiter[] = []

  acquire(cwd: string): Promise<() => void> {
    const key = normalizeWorkspacePath(cwd)
    const hasConflict = [...this.active.keys()].some((activeKey) => overlaps(activeKey, key))
    if (!hasConflict) return Promise.resolve(this.a(key))
    return new Promise<() => void>((resolve) => {
      this.waiters.push({ cwd: key, resolve })
    })
  }

  totalWaiters(): number {
    return this.waiters.length
  }

  activeCount(): number {
    return this.active.size
  }

  activeCwds(): string[] {
    return [...this.active.keys()]
  }

  private a(key: string): () => void {
    let released = false
    const release = () => {
      if (released) return
      released = true
      this.active.delete(key)
      this.d()
    }
    this.active.set(key, release)
    return release
  }

  private d(): void {
    for (let i = 0; i < this.waiters.length; ) {
      const waiter = this.waiters[i]
      const hasConflict = [...this.active.keys()].some((activeKey) => overlaps(activeKey, waiter.cwd))
      if (hasConflict) {
        i += 1
        continue
      }
      this.waiters.splice(i, 1)
      waiter.resolve(this.a(waiter.cwd))
    }
  }
}
