import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

/** Compact event literal builder; `data` key is present iff 4th argument is passed. */
export function ev<T extends string, R extends string>(type: T, role: R, text: string, data?: Record<string, unknown>): { type: T; role: R; text: string; data?: Record<string, unknown> } {
  // eslint-disable-next-line prefer-rest-params
  return arguments.length > 3 ? { type, role, text, data } : { type, role, text }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback
}

export function asNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

export function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback
}

export function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === "string")
}

export function nowIso(): string {
  return new Date().toISOString()
}

export function randomId(prefix = ""): string {
  const raw = randomUUID().replace(/-/g, "").slice(0, 20)
  return prefix ? `${prefix}_${raw}` : raw
}

export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16)
}

/** Truncate by UTF-8 byte length while keeping valid text and a visible marker. */
export function truncateBytes(input: string, maxBytes: number): string {
  if (maxBytes <= 0) return ""
  const buffer = Buffer.from(input, "utf8")
  if (buffer.length <= maxBytes) return input
  const marker = "\n…[truncated]"
  const reserve = Buffer.byteLength(marker, "utf8") + 8
  let sliceLength = Math.max(0, maxBytes - reserve)
  let text = buffer.subarray(0, sliceLength).toString("utf8")
  text = text.replace(/\uFFFD+$/u, "")
  return text + marker
}

export function oneLine(input: string, maxLength = 240): string {
  const cleaned = input.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim()
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength)}…` : cleaned
}

const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

export function isValidId(value: unknown): value is string {
  return typeof value === "string" && idPattern.test(value)
}

export function assertId(value: unknown, label: string): string {
  if (!isValidId(value)) throw new Error(`${label} 不是有效标识`)
  return value
}

export function containsControlChars(value: string): boolean {
  // Allow tab, newline and carriage return for prompts; reject other control characters.
  return /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(value)
}

export function assertPlainText(value: unknown, label: string, maxBytes: number): string {
  if (typeof value !== "string") throw new Error(`${label} 必须是字符串`)
  if (containsControlChars(value)) throw new Error(`${label} 含非法控制字符`)
  if (Buffer.byteLength(value, "utf8") > maxBytes) throw new Error(`${label} 超过长度上限`)
  return value
}

export function assertSafeExecutable(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("可执行文件不能为空")
  if (containsControlChars(value)) throw new Error("可执行文件含非法控制字符")
  if (value.length > 512) throw new Error("可执行文件路径过长")
  return value
}

export function resolveHome(input: string): string {
  if (input === "~") return os.homedir()
  if (input.startsWith("~/") || input.startsWith("~\\")) return path.join(os.homedir(), input.slice(2))
  return input
}

export function isPathInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  if (rel === "") return true
  if (path.isAbsolute(rel)) return false
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !rel.startsWith("../")
}

export function pathKey(input: string): string {
  const resolved = path.resolve(input)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

export async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
}

const REPLACE_FILE_ATTEMPTS = 25
const REPLACE_FILE_BASE_MS = 5
const REPLACE_FILE_MAX_MS = 40

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Replace `target` with `tmp` atomically.
 *
 * On Windows `rename` over an existing file can transiently fail (EPERM/EACCES/
 * EEXIST/EBUSY) while a reader or scanner holds it. Retry with bounded backoff
 * first. Removing the target is only the last resort, because that opens a
 * window where the persisted file does not exist at all — a concurrent refresh
 * must never observe such a window unless every retry already failed.
 */
async function replaceFile(tmp: string, target: string): Promise<void> {
  let backoff = REPLACE_FILE_BASE_MS
  let lastError: unknown
  for (let attempt = 0; attempt < REPLACE_FILE_ATTEMPTS; attempt += 1) {
    try {
      await rename(tmp, target)
      return
    } catch (error) {
      lastError = error
      const code = (error as NodeJS.ErrnoException).code
      const transient =
        process.platform === "win32" &&
        (code === "EPERM" || code === "EEXIST" || code === "EACCES" || code === "EBUSY")
      if (!transient) throw error
      await delay(backoff)
      backoff = Math.min(backoff * 2, REPLACE_FILE_MAX_MS)
    }
  }
  // Every retry failed: fall back to the shortest possible unlink+rename window.
  try {
    await unlink(target).catch(() => undefined)
    await rename(tmp, target)
  } catch (error) {
    throw lastError ?? error
  }
}

export async function atomicWriteText(file: string, contents: string): Promise<void> {
  await ensureDir(path.dirname(file))
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  await writeFile(tmp, contents, { encoding: "utf8", mode: 0o600 })
  await replaceFile(tmp, file)
}

export async function atomicWriteJson(file: string, value: unknown): Promise<void> {
  await atomicWriteText(file, `${JSON.stringify(value, null, 2)}\n`)
}

export async function readJsonFile<T>(file: string): Promise<T | null> {
  try {
    const text = await readFile(file, "utf8")
    if (!text.trim()) return null
    return JSON.parse(text) as T
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT") return null
    process.stderr.write(`cli-team-console: cannot read ${file}: ${(error as Error).message}\n`)
    try {
      await rename(file, `${file}.corrupt-${Date.now()}`)
    } catch {
      // Keep running with defaults; the corrupt file is left in place if it cannot be moved.
    }
    return null
  }
}

export function parseJsonLine(line: string): unknown {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

/** Very small YAML frontmatter reader for SKILL.md files (key: value pairs plus booleans). */
export function parseFrontmatter(text: string): { fields: Record<string, string>; body: string } {
  if (!text.startsWith("---")) return { fields: {}, body: text }
  const end = text.indexOf("\n---", 3)
  if (end === -1) return { fields: {}, body: text }
  const raw = text.slice(3, end)
  const body = text.slice(end + 4).replace(/^\r?\n/, "")
  const fields: Record<string, string> = {}
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
    if (!match) continue
    let value = match[2].trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    fields[match[1]] = value
  }
  return { fields, body }
}

export function toBase64DataUrl(mime: string, bytes: Buffer): string {
  return `data:${mime};base64,${bytes.toString("base64")}`
}

export function mimeExtension(mime: string): string {
  if (mime === "image/png") return "png"
  if (mime === "image/webp") return "webp"
  if (mime === "image/jpeg") return "jpg"
  if (mime === "image/gif") return "gif"
  if (mime === "image/svg+xml") return "svg"
  return "bin"
}

export function extensionMime(ext: string): string | null {
  switch (ext.toLowerCase()) {
    case ".png": return "image/png"
    case ".webp": return "image/webp"
    case ".jpg":
    case ".jpeg": return "image/jpeg"
    case ".gif": return "image/gif"
    case ".svg": return "image/svg+xml"
    default: return null
  }
}

export function formatError(error: unknown): string {
  if (error instanceof Error) return error.message
  return typeof error === "string" ? error : JSON.stringify(error)
}
