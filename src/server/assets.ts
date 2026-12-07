import { readFile, realpath, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import type { TeamConfig } from "../shared/types.js"
import { distDir, type ServerPaths } from "./paths.js"
import type { Store } from "./store.js"
import {
  ensureDir,
  extensionMime,
  isPathInside,
  mimeExtension,
  randomId,
  toBase64DataUrl,
} from "./util.js"

const MAX_UPLOAD_BYTES = 2 * 1024 * 1024
const MAX_ASSET_BYTES = 4 * 1024 * 1024

/** MCP resource URI for a provider cat asset: `cli-team://asset/cat/<providerId>`. */
export const CAT_ASSET_RESOURCE_PREFIX = "cli-team://asset/cat/"

const PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/

export function catAssetResourceUri(providerId: string): string {
  return `${CAT_ASSET_RESOURCE_PREFIX}${encodeURIComponent(providerId)}`
}

export function parseCatAssetResourceUri(uri: string): string | null {
  if (typeof uri !== "string" || !uri.startsWith(CAT_ASSET_RESOURCE_PREFIX)) return null
  const raw = uri.slice(CAT_ASSET_RESOURCE_PREFIX.length)
  if (!raw || /[/\\?#]/.test(raw)) return null
  let providerId: string
  try {
    providerId = decodeURIComponent(raw)
  } catch {
    return null
  }
  return PROVIDER_ID_PATTERN.test(providerId) ? providerId : null
}

export interface SnapshotAssets {
  cats: Record<string, string>
}

export interface UploadAssetInput {
  kind: "cat"
  providerId?: string
  dataBase64: string
  fileName?: string
}

export interface UploadAssetResult {
  ref: string
  mime: string
  bytes: number
  assets: SnapshotAssets
  config: TeamConfig
}

function decodeBase64(input: string): Buffer {
  let payload = input.trim()
  const dataUrlMatch = /^data:[^,]*;base64,(.*)$/s.exec(payload)
  if (dataUrlMatch) payload = dataUrlMatch[1]
  if (!payload) throw new Error("图片数据为空")
  if (!/^[A-Za-z0-9+/=\r\n]+$/.test(payload)) throw new Error("图片数据不是合法 base64")
  const bytes = Buffer.from(payload.replace(/[\r\n]/g, ""), "base64")
  if (bytes.length === 0) throw new Error("图片数据为空")
  if (bytes.length > MAX_UPLOAD_BYTES) throw new Error("图片超过 2MB 上限")
  return bytes
}

export function detectImageMime(bytes: Buffer): "image/png" | "image/webp" | null {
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
    return "image/png"
  }
  if (
    bytes.length >= 12 &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp"
  }
  return null
}

const imageDataCache = new Map<string, { stamp: string; dataUrl: string }>()

async function readImageAsDataUrl(candidate: string): Promise<string | null> {
  const mime = extensionMime(path.extname(candidate))
  if (!mime) return null
  try {
    const info = await stat(candidate)
    if (!info.isFile() || !info.size || info.size > MAX_ASSET_BYTES) return null
    const stamp = `${info.mtimeMs}:${info.size}`
    const cached = imageDataCache.get(candidate)
    if (cached && cached.stamp === stamp) return cached.dataUrl
    const bytes = await readFile(candidate)
    if (!bytes.length || bytes.length > MAX_ASSET_BYTES) return null
    const dataUrl = toBase64DataUrl(mime, bytes)
    if (imageDataCache.size > 128) imageDataCache.clear()
    imageDataCache.set(candidate, { stamp, dataUrl })
    return dataUrl
  } catch {
    return null
  }
}

function resolveAssetRef(ref: string, paths: ServerPaths): string | null {
  const trimmed = ref.trim()
  if (!trimmed || trimmed.includes("\u0000")) return null
  const candidates: string[] = []
  const absolute = path.isAbsolute(trimmed) ? path.resolve(trimmed) : null
  if (absolute) {
    if (isPathInside(paths.data, absolute)) candidates.push(absolute)
  } else {
    candidates.push(path.resolve(paths.data, trimmed))
  }
  for (const candidate of candidates) {
    if (isPathInside(paths.data, candidate)) return candidate
  }
  return null
}

/** Resolve the data root once per directory (symlinked data dirs are supported). */
const dataRootCache = new Map<string, string>()

async function realDataRoot(dataDir: string): Promise<string> {
  const cached = dataRootCache.get(dataDir)
  if (cached) return cached
  const resolved = await realpath(dataDir).catch(() => dataDir)
  dataRootCache.set(dataDir, resolved)
  return resolved
}

export interface CatAssetResource {
  bytes: Buffer
  mime: string
  dataUrl: string
}

const catAssetCache = new Map<string, { stamp: string; resource: CatAssetResource }>()

/**
 * Read a provider cat asset from disk for the `cli-team://asset/cat/` resource.
 * Enforces the `paths.data` boundary (including symlinks) and caches bytes by
 * mtime:size so repeated snapshot/resource reads do no file I/O.
 */
export async function readCatAssetResource(store: Store, providerId: string): Promise<CatAssetResource | null> {
  if (!PROVIDER_ID_PATTERN.test(providerId)) return null
  const ref = store.config.appearance.catAssets[providerId]
  if (!ref) return null
  const resolved = resolveAssetRef(ref, store.paths)
  if (!resolved) return null
  try {
    const [root, real] = await Promise.all([realDataRoot(store.paths.data), realpath(resolved)])
    if (!isPathInside(root, real)) return null
    const mime = extensionMime(path.extname(resolved))
    if (!mime) return null
    const info = await stat(real)
    if (!info.isFile() || !info.size || info.size > MAX_ASSET_BYTES) return null
    const stamp = `${info.mtimeMs}:${info.size}`
    const cached = catAssetCache.get(real)
    if (cached && cached.stamp === stamp) return cached.resource
    const bytes = await readFile(real)
    if (!bytes.length || bytes.length > MAX_ASSET_BYTES) return null
    const resource: CatAssetResource = { bytes, mime, dataUrl: toBase64DataUrl(mime, bytes) }
    if (catAssetCache.size > 128) catAssetCache.clear()
    catAssetCache.set(real, { stamp, resource })
    return resource
  } catch {
    return null
  }
}

/**
 * Snapshot cat assets. Inline data URLs are opt-in (`inlineData=true`); the
 * default returns an empty map so snapshots stay small and clients load each
 * cat lazily through its `cli-team://asset/cat/` resource URI.
 */
export async function buildSnapshotAssets(store: Store, inlineData = false): Promise<SnapshotAssets> {
  const assets: SnapshotAssets = { cats: {} }
  if (!inlineData) return assets
  const entries = Object.entries(store.config.appearance.catAssets)
  if (!entries.length) return assets
  const resolvedList = await Promise.all(
    entries.map(async ([providerId, ref]) => {
      const resolved = resolveAssetRef(ref, store.paths)
      if (!resolved) return null
      const dataUrl = await readImageAsDataUrl(resolved)
      return dataUrl ? ([providerId, dataUrl] as const) : null
    }),
  )
  for (const item of resolvedList) {
    if (item) assets.cats[item[0]] = item[1]
  }
  return assets
}

export async function uploadAsset(store: Store, input: UploadAssetInput): Promise<UploadAssetResult> {
  const bytes = decodeBase64(input.dataBase64)
  const mime = detectImageMime(bytes)
  if (!mime) throw new Error("只接受 PNG 或 WebP，且 magic bytes 校验必须通过")
  const providerId = String(input.providerId ?? "").trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/.test(providerId)) throw new Error("cat 素材需要有效 providerId")
  if (!store.config.providers[providerId]) throw new Error(`未知 provider: ${providerId}`)
  const safeKey = providerId.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 60)
  const fileName = `cat-${safeKey}-${randomId()}.${mimeExtension(mime)}`
  await ensureDir(store.paths.assets)
  await writeFile(path.join(store.paths.assets, fileName), bytes, { mode: 0o600 })
  const ref = `assets/${fileName}`
  const config = await store.patchConfig({ appearance: { catAssets: { [providerId]: ref } } })
  return {
    ref,
    mime,
    bytes: bytes.length,
    assets: await buildSnapshotAssets(store),
    config,
  }
}
