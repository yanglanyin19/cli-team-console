/**
 * 并发与进程归属守卫：纯函数，不读写磁盘、不修改外部状态。
 */

import { readFileSync } from "node:fs"

/** 解析 Linux /proc/<pid>/stat，判断进程是否已处于僵尸（Z）或死亡（X）态。 */
export function isLinuxProcStatDead(statText: string): boolean {
  const closeParen = statText.lastIndexOf(")")
  if (closeParen < 0) return false
  const state = statText.slice(closeParen + 1).trimStart()[0]
  return state === "Z" || state === "X"
}

/** 判断 PID 是否对应一个存活进程（EPERM 表示存在但权限受限；Linux 排除 Z/X 僵尸态）。 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
  if (process.platform === "linux") {
    try {
      if (isLinuxProcStatDead(readFileSync(`/proc/${pid}/stat`, "utf8"))) return false
    } catch {
      return false
    }
  }
  return true
}

export interface ScopeOverlap {
  taskAId: string
  taskATitle: string
  taskBId: string
  taskBTitle: string
  overlappingPaths: string[]
}

/** 路径规范化：转 `/`、去前导 `./`、去尾 `/`、统一小写（兼容 Windows）。 */
function normalizeScopePath(input: string): string {
  return input.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "").toLowerCase()
}

/** 相同路径或前缀父子包含关系（如 `src/server` 与 `src/server/tasks.ts`）。 */
function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

/** 仅检查 edit 且声明了非空 scopePaths 的任务两两组合。 */
export function detectScopeOverlaps(
  items: Array<{ id: string; title: string; mode: string; scopePaths?: string[] }>,
): ScopeOverlap[] {
  const edits = items
    .filter((item) => item.mode === "edit" && Array.isArray(item.scopePaths) && item.scopePaths.length > 0)
    .map((item) => ({
      ...item,
      paths: (item.scopePaths ?? []).map(normalizeScopePath).filter(Boolean),
    }))
    .filter((item) => item.paths.length > 0)
  const result: ScopeOverlap[] = []
  for (let i = 0; i < edits.length; i += 1) {
    for (let j = i + 1; j < edits.length; j += 1) {
      const a = edits[i]
      const b = edits[j]
      const matched: string[] = []
      for (const pa of a.paths) {
        for (const pb of b.paths) {
          if (!overlaps(pa, pb)) continue
          // 重叠区取更具体（子级）的那条路径；相同路径只取一次。
          matched.push(pa === pb || pa.startsWith(`${pb}/`) ? pa : pb)
        }
      }
      if (matched.length) {
        result.push({
          taskAId: a.id,
          taskATitle: a.title,
          taskBId: b.id,
          taskBTitle: b.title,
          overlappingPaths: [...new Set(matched)],
        })
      }
    }
  }
  return result
}

export interface CrossModifiedHit {
  peerTaskId: string
  peerTitle: string
  files: string[]
}

/** 计算当前任务文件与兄弟任务 modifiedFiles 的交集（路径规范化比对）。 */
export function detectCrossModifiedFiles(
  currentTaskId: string,
  currentFiles: string[],
  peers: Array<{ id: string; title: string; modifiedFiles?: string[] }>,
): CrossModifiedHit[] {
  const current = new Set(currentFiles.map(normalizeScopePath).filter(Boolean))
  if (!current.size) return []
  const hits: CrossModifiedHit[] = []
  for (const peer of peers) {
    if (peer.id === currentTaskId || !Array.isArray(peer.modifiedFiles)) continue
    const files = [...new Set(peer.modifiedFiles.map(normalizeScopePath))].filter((file) => current.has(file))
    if (files.length) hits.push({ peerTaskId: peer.id, peerTitle: peer.title, files })
  }
  return hits
}
