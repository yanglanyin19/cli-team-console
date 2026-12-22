import { appendFile, mkdir, open, readFile, rename, stat } from "node:fs/promises"
import path from "node:path"

/**
 * 审计 JSONL 的预写轮转与尾读工具。
 * 独立成模块，避免 store.ts 反向依赖本文件，也便于单测直接加载。
 */

/** 审批/合并审计 JSONL 达 4MB 前预写轮转，至少保留一份 `.1.jsonl` 归档（D6）。 */
export const AUDIT_LOG_MAX_BYTES = 4 * 1024 * 1024
/** 审计列表只读取尾部 256KB，避免历史大文件阻塞。 */
export const AUDIT_LOG_TAIL_BYTES = 256 * 1024

export function auditArchivePath(file: string): string {
  return file.endsWith(".jsonl") ? `${file.slice(0, -6)}.1.jsonl` : `${file}.1.jsonl`
}

/**
 * 写前轮转 + 追加写入审计 JSONL（严格 fail-closed：rename / appendFile 失败必须抛错）。
 * 并发调用由 Store 上的串行队列保证顺序。
 */
export async function appendAuditJsonlRotating(
  file: string,
  line: string,
  maxBytes = AUDIT_LOG_MAX_BYTES,
): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const incoming = Buffer.byteLength(line, "utf8")
  let currentSize = 0
  try {
    const info = await stat(file)
    if (info.isDirectory()) {
      const error = new Error(`EISDIR: 审计日志路径是目录而非文件: ${file}`) as NodeJS.ErrnoException
      error.code = "EISDIR"
      throw error
    }
    currentSize = info.size
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  if (currentSize > 0 && currentSize + incoming > maxBytes) {
    const archive = auditArchivePath(file)
    await rename(file, archive)
  }
  await appendFile(file, line, { encoding: "utf8", mode: 0o600 })
}

/** 读取审计 JSONL 尾部最多 maxBytes（截断时丢弃首条可能残缺的半行）。 */
export async function readAuditJsonlTail(
  file: string,
  maxBytes = AUDIT_LOG_TAIL_BYTES,
): Promise<string> {
  const info = await stat(file)
  if (info.size <= maxBytes) return await readFile(file, "utf8")
  const handle = await open(file, "r")
  try {
    const buffer = Buffer.alloc(maxBytes)
    await handle.read(buffer, 0, maxBytes, info.size - maxBytes)
    const text = buffer.toString("utf8")
    const firstNewline = text.indexOf("\n")
    return firstNewline >= 0 ? text.slice(firstNewline + 1) : ""
  } finally {
    await handle.close()
  }
}
