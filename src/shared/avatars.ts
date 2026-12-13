/**
 * Pure avatar rules shared by the server, the UI and the tests.
 *
 * Everything here is default-deny: an upload is only accepted when the bytes,
 * the declared MIME and the file extension all agree AND the content itself
 * can be proven safe. Anything unprovable is rejected.
 */
import type { AvatarConfig, AvatarSource } from "./types.js"

/** Hard limits enforced before anything touches the disk. */
export const MAX_AVATAR_BYTES = 2 * 1024 * 1024
export const MAX_SVG_BYTES = 256 * 1024
export const MAX_RASTER_DIMENSION = 1024
export const MAX_SVG_DEPTH = 32
export const MAX_SVG_NODES = 4000

/** Accepted output formats; nothing else is ever stored or served. */
export const AVATAR_MIME_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/gif": "gif",
}

/** Content types the controlled static route is allowed to emit. */
export const AVATAR_ALLOWED_CONTENT_TYPES: readonly string[] = Object.keys(AVATAR_MIME_EXTENSIONS)

/**
 * Built-in animal artwork ids shipped with the plugin. `custom` is the neutral
 * generic animal used as the global default. No vendor logo is ever shipped.
 */
export const BUILTIN_AVATAR_IDS: readonly string[] = [
  "claude",
  "doubao",
  "antigravity",
  "codex",
  "codebuddy",
  "qwen",
  "kimi",
  "stepcode",
  "opencode",
  "minimax",
  "mimo",
  "aider",
  "copilot",
  "goose",
  "droid",
  "cline",
  "qoder",
  "custom",
]

/** Global fallback animal when a CLI has no artwork of its own. */
export const DEFAULT_BUILTIN_AVATAR_ID = "custom"

export const AVATAR_RESOURCE_PREFIX = "ui://cli-team-console/avatar/"

const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/
const AVATAR_FILE = /^[A-Za-z0-9_-]{1,80}_[0-9a-f]{16}\.(?:png|jpg|webp|svg|gif)$/
const POCKET_AVATAR_FILE = /^[A-Za-z0-9_-]{1,60}\.(?:png|jpg|jpeg|webp|svg|gif)$/i
const CONTENT_HASH = /^[0-9a-f]{16}$/

export class AvatarValidationError extends Error {
  /** Suggested HTTP-ish status; the MCP layer only surfaces the message. */
  readonly status: number

  constructor(message: string, status = 400) {
    super(message)
    this.name = "AvatarValidationError"
    this.status = status
  }
}

export function isBuiltinAvatarId(value: unknown): value is string {
  return typeof value === "string" && BUILTIN_AVATAR_IDS.includes(value)
}

/** Default selection: the CLI's own built-in animal, else the generic one. */
export function defaultAvatarConfig(providerId?: string): AvatarConfig {
  return { source: "builtin", builtinId: isBuiltinAvatarId(providerId) ? providerId : DEFAULT_BUILTIN_AVATAR_ID }
}

/** Reject anything that could escape the controlled directory. */
export function assertAvatarProviderId(value: unknown): string {
  if (typeof value !== "string" || !value) throw new AvatarValidationError("providerId 无效")
  if (value.includes("\u0000")) throw new AvatarValidationError("providerId 含空字节")
  if (value.includes("..")) throw new AvatarValidationError("providerId 含非法路径片段")
  if (!PROVIDER_ID.test(value)) throw new AvatarValidationError("providerId 含非法字符")
  return value
}

/** File-name prefix: the user id reduced to `[A-Za-z0-9_-]`, never the raw id. */
export function avatarFilePrefix(providerId: string): string {
  const prefix = assertAvatarProviderId(providerId).replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 60)
  if (!prefix) throw new AvatarValidationError("providerId 无法生成安全文件名")
  return prefix
}

export function isAvatarFileName(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\u0000") && AVATAR_FILE.test(value)
}

/** Direct pocket drop-in avatar `<providerPrefix>.<ext>` inside profile/avatars/. */
export function isPocketAvatarFileName(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\u0000") && POCKET_AVATAR_FILE.test(value)
}

/** `<prefix>_<sha256前16位>.<ext>` — the user's original name is never used. */
export function avatarFileName(providerId: string, contentHash: string, mime: string): string {
  const ext = AVATAR_MIME_EXTENSIONS[mime]
  if (!ext) throw new AvatarValidationError("不支持的图片类型", 415)
  if (!CONTENT_HASH.test(contentHash)) throw new AvatarValidationError("内容哈希无效")
  return `${avatarFilePrefix(providerId)}_${contentHash}.${ext}`
}

/** Versioned URL of a stored avatar; `?v=` defeats stale browser caches. */
export function avatarResourceUri(fileName: string, contentHash?: string): string {
  if (!isAvatarFileName(fileName) && !isPocketAvatarFileName(fileName)) {
    throw new AvatarValidationError("头像文件名无效")
  }
  const version = contentHash && CONTENT_HASH.test(contentHash) ? contentHash : ""
  return `${AVATAR_RESOURCE_PREFIX}${fileName}${version ? `?v=${version}` : ""}`
}

/** Parse `ui://cli-team-console/avatar/<file>[?v=...]` back into its file name. */
export function parseAvatarResourceUri(uri: string): string | null {
  if (typeof uri !== "string" || !uri.startsWith(AVATAR_RESOURCE_PREFIX)) return null
  const rest = uri.slice(AVATAR_RESOURCE_PREFIX.length)
  const [fileName] = rest.split("?")
  return isAvatarFileName(fileName) || isPocketAvatarFileName(fileName) ? fileName : null
}

export function normalizeAvatarConfig(raw: unknown, fallback?: AvatarConfig): AvatarConfig {
  const base = fallback ?? { source: "builtin" as AvatarSource }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ...base }
  const record = raw as Record<string, unknown>
  const source: AvatarSource = record.source === "custom" ? "custom" : "builtin"
  const avatar: AvatarConfig = { source }
  if (isBuiltinAvatarId(record.builtinId)) avatar.builtinId = record.builtinId
  if (isAvatarFileName(record.customFile)) avatar.customFile = record.customFile
  if (typeof record.contentHash === "string" && CONTENT_HASH.test(record.contentHash)) {
    avatar.contentHash = record.contentHash
  }
  if (typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt) && record.updatedAt > 0) {
    avatar.updatedAt = Math.trunc(record.updatedAt)
  }
  // A custom selection without a usable stored file degrades to the built-in
  // animal instead of producing a broken image.
  if (avatar.source === "custom" && (!avatar.customFile || !avatar.contentHash)) {
    const builtinId = avatar.builtinId ?? (isBuiltinAvatarId(base.builtinId) ? base.builtinId : undefined)
    return { source: "builtin", ...(builtinId ? { builtinId } : {}) }
  }
  if (avatar.source === "builtin" && !avatar.builtinId) {
    avatar.builtinId = isBuiltinAvatarId(base.builtinId) ? base.builtinId : DEFAULT_BUILTIN_AVATAR_ID
  }
  return avatar
}

// ---- raster detection ----

export type DetectedRasterAvatar = {
  kind: "raster"
  mime: "image/png" | "image/jpeg" | "image/webp" | "image/gif"
  width: number
  height: number
}

function readPngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint32(12, false) !== 0x49484452) return null // "IHDR"
  return { width: view.getUint32(16, false), height: view.getUint32(20, false) }
}

function readJpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  let offset = 2
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1
      continue
    }
    const marker = bytes[offset + 1]
    // SOF0..SOF15 except DHT (c4), JPG (c8) and DAC (cc).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const height = (bytes[offset + 5] << 8) | bytes[offset + 6]
      const width = (bytes[offset + 7] << 8) | bytes[offset + 8]
      return { width, height }
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    const length = (bytes[offset + 2] << 8) | bytes[offset + 3]
    if (length < 2) return null
    offset += 2 + length
  }
  return null
}

function readWebpSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 30) return null
  const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15])
  if (chunk === "VP8 ") {
    return { width: ((bytes[26] << 8) | bytes[27]) & 0x3fff, height: ((bytes[28] << 8) | bytes[29]) & 0x3fff }
  }
  if (chunk === "VP8L") {
    const bits = bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24)
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  if (chunk === "VP8X") {
    const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16))
    const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16))
    return { width, height }
  }
  return null
}

function readGifSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 10) return null
  return {
    width: bytes[6] | (bytes[7] << 8),
    height: bytes[8] | (bytes[9] << 8),
  }
}

/** Magic-byte detection for the four accepted raster formats. */
export function detectRasterAvatar(bytes: Uint8Array): DetectedRasterAvatar | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    const size = readPngSize(bytes)
    return size ? { kind: "raster", mime: "image/png", ...size } : null
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    const size = readJpegSize(bytes)
    return size ? { kind: "raster", mime: "image/jpeg", ...size } : null
  }
  if (
    bytes.length >= 12 &&
    String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) === "RIFF" &&
    String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]) === "WEBP"
  ) {
    const size = readWebpSize(bytes)
    return size ? { kind: "raster", mime: "image/webp", ...size } : null
  }
  if (bytes.length >= 10) {
    const header = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5])
    if (header === "GIF87a" || header === "GIF89a") {
      const size = readGifSize(bytes)
      return size ? { kind: "raster", mime: "image/gif", ...size } : null
    }
  }
  return null
}

// ---- strict SVG whitelist parser ----

const SVG_NAMESPACE = "http://www.w3.org/2000/svg"

/** Only basic static shapes and their containers are allowed. */
const SVG_ELEMENTS: Record<string, readonly string[]> = {
  svg: ["xmlns", "viewBox", "width", "height", "version", "preserveAspectRatio", "fill", "stroke", "opacity"],
  g: ["fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-opacity", "stroke-linecap", "stroke-linejoin", "stroke-dasharray", "opacity", "transform"],
  path: ["d", "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-opacity", "stroke-linecap", "stroke-linejoin", "stroke-dasharray", "opacity", "transform"],
  rect: ["x", "y", "width", "height", "rx", "ry", "fill", "fill-opacity", "stroke", "stroke-width", "stroke-opacity", "opacity", "transform"],
  circle: ["cx", "cy", "r", "fill", "fill-opacity", "stroke", "stroke-width", "stroke-opacity", "opacity", "transform"],
  ellipse: ["cx", "cy", "rx", "ry", "fill", "fill-opacity", "stroke", "stroke-width", "stroke-opacity", "opacity", "transform"],
  line: ["x1", "y1", "x2", "y2", "stroke", "stroke-width", "stroke-opacity", "stroke-linecap", "opacity", "transform"],
  polyline: ["points", "fill", "fill-opacity", "stroke", "stroke-width", "stroke-opacity", "stroke-linejoin", "opacity", "transform"],
  polygon: ["points", "fill", "fill-opacity", "stroke", "stroke-width", "stroke-opacity", "stroke-linejoin", "opacity", "transform"],
  defs: ["opacity", "transform"],
  linearGradient: ["x1", "y1", "x2", "y2", "gradientUnits", "gradientTransform", "spreadMethod", "opacity"],
  radialGradient: ["cx", "cy", "r", "fx", "fy", "gradientUnits", "gradientTransform", "spreadMethod", "opacity"],
  stop: ["offset", "stop-color", "stop-opacity", "opacity"],
}

const SVG_NAME = /^[A-Za-z][A-Za-z0-9-]*$/
const SAFE_ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
}
/** Any of these anywhere in an attribute value means the file is not provably safe. */
const FORBIDDEN_VALUE = /(?:https?:|file:|javascript:|vbscript:|data:|@import|expression\(|\/\/)/i
const INTERNAL_URL = /^url\(\s*#[A-Za-z0-9_-]{1,64}\s*\)$/

function decodeEntities(value: string): string {
  let out = ""
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]
    if (char !== "&") {
      out += char
      continue
    }
    const tail = value.slice(index, index + 6)
    const entity = Object.keys(SAFE_ENTITIES).find((candidate) => tail.startsWith(candidate))
    if (!entity) throw new AvatarValidationError("SVG 含未授权的实体引用", 400)
    out += SAFE_ENTITIES[entity]
    index += entity.length - 1
  }
  return out
}

function assertSafeAttributeValue(name: string, rawValue: string): void {
  const value = decodeEntities(rawValue)
  if (name === "xmlns") {
    if (value !== SVG_NAMESPACE) throw new AvatarValidationError("SVG 命名空间无效", 400)
    return
  }
  if (FORBIDDEN_VALUE.test(value)) throw new AvatarValidationError("检测到脚本或外链，已拒绝上传", 400)
  if (/url\(/i.test(value) && !INTERNAL_URL.test(value)) {
    throw new AvatarValidationError("检测到外部资源引用，已拒绝上传", 400)
  }
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(value)) {
    throw new AvatarValidationError("SVG 含非法控制字符", 400)
  }
}

function assertSafeText(text: string): void {
  if (!text.trim()) return
  throw new AvatarValidationError("SVG 仅允许静态图形，不允许文本内容", 400)
}

/**
 * Strict whitelist XML parse. Rejects anything that is not a basic static
 * shape with a known attribute: scripts, event handlers, animation, foreign
 * objects, embedded documents, stylesheets, external references, DOCTYPE /
 * ENTITY declarations, comments and CDATA are all refused.
 */
export function parseSafeSvg(text: string): void {
  if (text.length > MAX_SVG_BYTES) throw new AvatarValidationError("SVG 超过 256KB 上限", 413)
  if (text.includes("\u0000")) throw new AvatarValidationError("SVG 含空字节", 400)

  let index = 0
  let rootSeen = false
  let nodes = 0
  const stack: string[] = []

  const fail = (message: string): never => {
    throw new AvatarValidationError(message, 400)
  }
  while (index < text.length) {
    const next = text.indexOf("<", index)
    if (next === -1) {
      assertSafeText(text.slice(index))
      break
    }
    assertSafeText(text.slice(index, next))
    index = next

    if (text.startsWith("<!--", index)) fail("SVG 不允许注释")
    if (text.startsWith("<![CDATA[", index)) fail("SVG 不允许 CDATA")
    if (text.startsWith("<!", index)) fail("SVG 不允许 DOCTYPE 或实体声明")
    if (text.startsWith("<?", index)) {
      const end = text.indexOf("?>", index)
      if (end === -1) fail("SVG 声明未闭合")
      const declaration = text.slice(index, end + 2)
      if (index !== 0 || !/^<\?xml\s[^<>]*\?>$/.test(declaration) || /stylesheet/i.test(declaration)) {
        fail("SVG 不允许处理指令")
      }
      index = end + 2
      continue
    }

    const closing = text.startsWith("</", index)
    const tagStart = index + (closing ? 2 : 1)
    const nameMatch = /^[A-Za-z][A-Za-z0-9:-]*/.exec(text.slice(tagStart))
    if (!nameMatch) throw new AvatarValidationError("SVG 标签无效", 400)
    const name = nameMatch[0]
    if (!SVG_NAME.test(name)) fail(`SVG 不允许命名空间前缀: ${name}`)
    const allowed = SVG_ELEMENTS[name]
    if (!allowed) fail(`SVG 含不允许的元素: ${name}`)
    index = tagStart + name.length

    if (closing) {
      if (stack.pop() !== name) fail("SVG 标签不匹配")
      if (text[index] !== ">") fail("SVG 结束标签无效")
      index += 1
      continue
    }

    if (rootSeen && stack.length === 0) fail("SVG 只允许一个根元素")
    if (name === "svg") {
      if (rootSeen) fail("SVG 只允许一个根元素")
      rootSeen = true
    } else if (!rootSeen) {
      fail("SVG 根元素必须是 svg")
    }

    nodes += 1
    if (nodes > MAX_SVG_NODES) fail("SVG 元素数量超过上限")
    if (stack.length + 1 > MAX_SVG_DEPTH) fail("SVG 嵌套深度超过上限")

    const seen = new Set<string>()
    let selfClosing = false
    for (;;) {
      while (index < text.length && /\s/.test(text[index])) index += 1
      if (index >= text.length) fail("SVG 标签未闭合")
      if (text.startsWith("/>", index)) {
        selfClosing = true
        index += 2
        break
      }
      if (text[index] === ">") {
        index += 1
        break
      }
      const attrMatch = /^[A-Za-z][A-Za-z0-9:-]*/.exec(text.slice(index))
      if (!attrMatch) throw new AvatarValidationError("SVG 属性无效", 400)
      const attrName = attrMatch[0]
      index += attrName.length
      if (attrName.toLowerCase().startsWith("on")) fail(`SVG 含事件属性: ${attrName}`)
      if (!SVG_NAME.test(attrName)) fail(`SVG 不允许命名空间属性: ${attrName}`)
      if (!allowed.includes(attrName)) fail(`SVG 元素 ${name} 不允许属性 ${attrName}`)
      if (seen.has(attrName)) fail(`SVG 属性重复: ${attrName}`)
      seen.add(attrName)
      while (index < text.length && /\s/.test(text[index])) index += 1
      if (text[index] !== "=") fail("SVG 属性缺少取值")
      index += 1
      while (index < text.length && /\s/.test(text[index])) index += 1
      const quote = text[index]
      if (quote !== '"' && quote !== "'") fail("SVG 属性值必须加引号")
      index += 1
      const valueEnd = text.indexOf(quote, index)
      if (valueEnd === -1) fail("SVG 属性值未闭合")
      assertSafeAttributeValue(attrName, text.slice(index, valueEnd))
      index = valueEnd + 1
    }

    if (!selfClosing) stack.push(name)
  }

  if (stack.length > 0) fail("SVG 标签未闭合")
  if (!rootSeen) fail("SVG 缺少根元素")
}

// ---- upload validation ----

export interface AvatarUploadInput {
  bytes: Uint8Array
  /** Original file name; only its extension is ever used, and only to cross-check. */
  fileName?: string
  /** MIME declared by the caller (data URL prefix or explicit argument). */
  declaredMime?: string
}

export interface ValidatedAvatar {
  mime: string
  ext: string
  bytes: Uint8Array
}

function extensionMime(fileName: string | undefined): string | null {
  if (!fileName) return null
  if (fileName.includes("\u0000")) throw new AvatarValidationError("文件名含空字节")
  const match = /\.([A-Za-z0-9]{1,8})$/.exec(fileName.trim())
  if (!match) return null
  switch (match[1].toLowerCase()) {
    case "png": return "image/png"
    case "jpg":
    case "jpeg": return "image/jpeg"
    case "webp": return "image/webp"
    case "svg": return "image/svg+xml"
    case "gif": return "image/gif"
    default: return null
  }
}

/**
 * Full server-side validation: size, magic bytes, MIME/extension agreement,
 * raster dimensions and — for SVG — the strict whitelist parse.
 */
export function validateAvatarUpload(input: AvatarUploadInput): ValidatedAvatar {
  const bytes = input.bytes
  if (!bytes || bytes.length === 0) throw new AvatarValidationError("图片数据为空")
  if (bytes.length > MAX_AVATAR_BYTES) throw new AvatarValidationError("图片超过 2MB 上限", 413)

  const declaredExtMime = extensionMime(input.fileName)
  if (input.fileName && declaredExtMime === null) {
    throw new AvatarValidationError("文件扩展名不受支持，仅接受 PNG/JPEG/WebP/SVG", 415)
  }

  const raster = detectRasterAvatar(bytes)
  let mime: string
  if (raster) {
    if (raster.width <= 0 || raster.height <= 0) throw new AvatarValidationError("图片尺寸无效", 415)
    if (raster.width > MAX_RASTER_DIMENSION || raster.height > MAX_RASTER_DIMENSION) {
      throw new AvatarValidationError("图片尺寸超过 1024×1024 上限", 413)
    }
    mime = raster.mime
  } else {
    if (bytes.length > MAX_SVG_BYTES) throw new AvatarValidationError("SVG 超过 256KB 上限", 413)
    let text: string
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    } catch {
      throw new AvatarValidationError("文件不是受支持的图片格式", 415)
    }
    // Only something that actually starts like XML may enter the SVG parser;
    // a text/executable file with a forged extension is refused here.
    if (!/^\uFEFF?\s*</.test(text)) {
      throw new AvatarValidationError("文件不是受支持的图片格式", 415)
    }
    parseSafeSvg(text)
    mime = "image/svg+xml"
  }

  if (input.declaredMime && input.declaredMime !== mime) {
    throw new AvatarValidationError("文件内容与声明的类型不一致", 415)
  }
  if (declaredExtMime && declaredExtMime !== mime) {
    throw new AvatarValidationError("文件扩展名与实际内容不一致", 415)
  }

  return { mime, ext: AVATAR_MIME_EXTENSIONS[mime], bytes }
}
