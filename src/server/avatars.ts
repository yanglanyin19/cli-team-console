import { createHash } from "node:crypto"
import { lstat, readFile, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises"
import path from "node:path"
import type { AvatarConfig, ProviderConfig, TeamConfig } from "../shared/types.js"
import {
  AVATAR_ALLOWED_CONTENT_TYPES,
  AvatarValidationError,
  MAX_AVATAR_BYTES,
  assertAvatarProviderId,
  avatarFileName,
  avatarFilePrefix,
  avatarResourceUri,
  defaultAvatarConfig,
  detectRasterAvatar,
  isAvatarFileName,
  isBuiltinAvatarId,
  parseSafeSvg,
  validateAvatarUpload,
} from "../shared/avatars.js"
import type { ServerPaths } from "./paths.js"
import { featureEnabled } from "./features.js"
import type { Store } from "./store.js"
import { ensureDir, isPathInside } from "./util.js"

/** Response headers every avatar response must carry. */
export const AVATAR_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; img-src 'self'; sandbox",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "private, max-age=31536000, immutable",
}

export interface AvatarUploadInput {
  providerId: string
  dataBase64: string
  fileName?: string
  mime?: string
}

export interface AvatarUploadResult {
  providerId: string
  avatar: AvatarConfig
  mime: string
  bytes: number
  url: string
  config: TeamConfig
}

export interface AvatarReadResult {
  fileName: string
  mime: string
  bytes: Buffer
  url: string
  headers: Record<string, string>
}

function decodeBase64(input: string): Buffer {
  let payload = input.trim()
  const dataUrl = /^data:([^,;]*)(;base64)?,(.*)$/s.exec(payload)
  if (dataUrl) payload = dataUrl[3]
  if (!payload) throw new AvatarValidationError("图片数据为空")
  if (!/^[A-Za-z0-9+/=\r\n]+$/.test(payload)) throw new AvatarValidationError("图片数据不是合法 base64")
  const bytes = Buffer.from(payload.replace(/[\r\n]/g, ""), "base64")
  if (bytes.length === 0) throw new AvatarValidationError("图片数据为空")
  if (bytes.length > MAX_AVATAR_BYTES) throw new AvatarValidationError("图片超过 2MB 上限", 413)
  return bytes
}

function declaredMimeOf(input: string, explicit?: string): string | undefined {
  const trimmed = input.trim()
  const dataUrl = /^data:([^,;]*)/.exec(trimmed)
  const fromUrl = dataUrl?.[1]?.toLowerCase()
  const candidate = (explicit ?? fromUrl ?? "").trim().toLowerCase()
  return candidate || undefined
}

function sha16(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex").slice(0, 16)
}

function requireProvider(config: TeamConfig, providerId: string): ProviderConfig {
  const provider = config.providers[providerId]
  if (!provider) throw new AvatarValidationError(`未知 provider: ${providerId}`, 404)
  return provider
}

/** Reject a directory that is itself a symlink pointing outside the data dir. */
async function assertRealDirectory(dir: string, dataDir: string): Promise<string> {
  await ensureDir(dir)
  const info = await lstat(dir)
  if (info.isSymbolicLink()) throw new AvatarValidationError("头像目录不能是符号链接")
  const real = await realpath(dir)
  // The data dir itself may be reached through a short/symlinked path, so both
  // sides are resolved before comparing.
  const realData = await realpath(dataDir).catch(() => path.resolve(dataDir))
  if (!isPathInside(realData, real)) throw new AvatarValidationError("头像目录必须位于插件数据目录内")
  return real
}

async function writeAtomically(file: string, bytes: Buffer): Promise<void> {
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`
  await writeFile(tmp, bytes, { mode: 0o600 })
  try {
    await rename(tmp, file)
  } catch (error) {
    await unlink(tmp).catch(() => undefined)
    throw error
  }
}

/** Delete every stored avatar of one CLI except `keep` (orphan cleanup). */
async function removeStoredAvatars(dir: string, providerId: string, keep?: string): Promise<void> {
  const prefix = `${avatarFilePrefix(providerId)}_`
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.startsWith(prefix) || entry === keep) continue
    if (!isAvatarFileName(entry)) continue
    await unlink(path.join(dir, entry)).catch(() => undefined)
  }
}

/**
 * Same switch semantics as every other runtime switch (`0` / `false` / `off`
 * disable it), so the snapshot flag and the upload guard can never disagree.
 */
export function avatarCustomUploadEnabled(): boolean {
  return featureEnabled("avatarCustomUpload")
}

function assertUploadEnabled(): void {
  if (!avatarCustomUploadEnabled()) {
    throw new AvatarValidationError("自定义头像上传已被开关关闭", 403)
  }
}

/** Store a validated custom avatar for one CLI and switch its config to it. */
export async function uploadProviderAvatar(store: Store, input: AvatarUploadInput): Promise<AvatarUploadResult> {
  assertUploadEnabled()
  const providerId = assertAvatarProviderId(input.providerId)
  const provider = requireProvider(store.config, providerId)
  const bytes = decodeBase64(input.dataBase64)
  const declaredMime = declaredMimeOf(input.dataBase64, input.mime)
  if (declaredMime && !AVATAR_ALLOWED_CONTENT_TYPES.includes(declaredMime)) {
    throw new AvatarValidationError("仅接受 PNG/JPEG/WebP/SVG 图片", 415)
  }
  const validated = validateAvatarUpload({ bytes, fileName: input.fileName, declaredMime })
  const contentHash = sha16(validated.bytes)
  const fileName = avatarFileName(providerId, contentHash, validated.mime)
  const dir = await assertRealDirectory(store.paths.avatars, store.paths.data)
  const target = path.resolve(dir, fileName)
  if (!isPathInside(dir, target)) throw new AvatarValidationError("头像路径越界")
  await writeAtomically(target, Buffer.from(validated.bytes))
  await removeStoredAvatars(dir, providerId, fileName)

  const avatar: AvatarConfig = {
    source: "custom",
    customFile: fileName,
    contentHash,
    updatedAt: Date.now(),
  }
  const config = await store.setConfig({
    ...store.config,
    providers: { ...store.config.providers, [providerId]: { ...provider, avatar } },
  })
  return {
    providerId,
    avatar,
    mime: validated.mime,
    bytes: validated.bytes.length,
    url: avatarResourceUri(fileName, contentHash),
    config,
  }
}

/** Point a CLI at a built-in animal (or back at its own default) and drop its file. */
export async function selectBuiltinAvatar(
  store: Store,
  providerId: string,
  builtinId?: string,
): Promise<{ providerId: string; avatar: AvatarConfig; config: TeamConfig }> {
  const id = assertAvatarProviderId(providerId)
  const provider = requireProvider(store.config, id)
  if (builtinId !== undefined && !isBuiltinAvatarId(builtinId)) {
    throw new AvatarValidationError(`未知内置动物形象: ${builtinId}`)
  }
  const avatar: AvatarConfig = builtinId
    ? { source: "builtin", builtinId, updatedAt: Date.now() }
    : { ...defaultAvatarConfig(id), updatedAt: Date.now() }
  const dir = await assertRealDirectory(store.paths.avatars, store.paths.data)
  await removeStoredAvatars(dir, id)
  const config = await store.setConfig({
    ...store.config,
    providers: { ...store.config.providers, [id]: { ...provider, avatar } },
  })
  return { providerId: id, avatar, config }
}

/**
 * Controlled static read of one stored avatar. The file name must match the
 * server-generated pattern, stay inside the avatar directory, not be a symlink
 * and still pass content validation; otherwise the caller falls back.
 */
export async function readAvatarFile(paths: ServerPaths, fileName: string): Promise<AvatarReadResult> {
  if (!isAvatarFileName(fileName)) throw new AvatarValidationError("头像文件名无效", 400)
  const dir = await assertRealDirectory(paths.avatars, paths.data)
  const target = path.resolve(dir, fileName)
  if (!isPathInside(dir, target)) throw new AvatarValidationError("头像路径越界", 400)
  const info = await lstat(target).catch(() => null)
  if (!info) throw new AvatarValidationError("头像文件不存在", 404)
  if (info.isSymbolicLink() || !info.isFile()) throw new AvatarValidationError("头像文件类型非法", 400)
  if (info.size > MAX_AVATAR_BYTES) throw new AvatarValidationError("头像文件超过 2MB 上限", 413)
  const real = await realpath(target)
  if (!isPathInside(dir, real)) throw new AvatarValidationError("头像路径越界", 400)

  const bytes = await readFile(real)
  // Re-validate on read: a corrupted or swapped file must never be served.
  const raster = detectRasterAvatar(bytes)
  let mime: string
  if (raster) {
    mime = raster.mime
  } else {
    const text = bytes.toString("utf8")
    if (!/^\uFEFF?\s*</.test(text)) throw new AvatarValidationError("头像文件已损坏", 415)
    parseSafeSvg(text)
    mime = "image/svg+xml"
  }
  if (!AVATAR_ALLOWED_CONTENT_TYPES.includes(mime)) throw new AvatarValidationError("头像类型不受支持", 415)

  const contentHash = sha16(bytes)
  return {
    fileName,
    mime,
    bytes,
    url: avatarResourceUri(fileName, contentHash),
    headers: { ...AVATAR_SECURITY_HEADERS, "Content-Type": mime },
  }
}

/** Per-provider avatar metadata exposed to the UI. */
export function buildSnapshotAvatars(config: TeamConfig): Record<string, AvatarConfig> {
  const avatars: Record<string, AvatarConfig> = {}
  for (const [providerId, provider] of Object.entries(config.providers)) {
    const avatar = provider.avatar
    if (avatar?.source === "custom" && avatar.customFile && avatar.contentHash) {
      avatars[providerId] = avatar
    }
  }
  return avatars
}
