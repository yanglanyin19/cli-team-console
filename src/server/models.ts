import { readFile, readdir, stat } from "node:fs/promises"
import { createHash } from "node:crypto"
import os from "node:os"
import path from "node:path"
import { gunzipSync } from "node:zlib"
import type { BuiltinProviderId, ProviderConfig, ProviderModelOption, ProviderModels, TaskModelSnapshot } from "../shared/types.js"
import { refreshWindowsPath, runCommand, which } from "./process.js"
import { providerSpawnEnv } from "./cli-env.js"
import { VENDOR_MODEL_CATALOG } from "./vendor-catalog.js"
import { isRecord, readJsonFile, resolveHome, atomicWriteJson } from "./util.js"

type ModelOrigin = NonNullable<ProviderModelOption["origin"]>
type ModelMeta = Pick<ProviderModelOption, "billing" | "billingSource" | "contextMax" | "contextSource">

interface ModelSink {
  add: (id: unknown, name: unknown, source: string, isDefault?: boolean, origin?: ModelOrigin, meta?: ModelMeta) => void
}

export const OPENCODE_FREE_BILLING_SOURCE = "OpenCode Zen https://opencode.ai/docs/zen/"

export function classifyOpenCodeBilling(
  modelId: string,
  cost?: { input?: unknown; output?: unknown },
): { billing: "free" | "paid" | "unknown"; billingSource?: string } {
  const lower = modelId.trim().toLowerCase()
  if (lower === "opencode/big-pickle" || (lower.startsWith("opencode/") && lower.endsWith("-free"))) {
    return { billing: "free", billingSource: OPENCODE_FREE_BILLING_SOURCE }
  }
  if ((typeof cost?.input === "number" && cost.input > 0) || (typeof cost?.output === "number" && cost.output > 0)) {
    return { billing: "paid", billingSource: "opencode.json cost>0" }
  }
  return { billing: "unknown", billingSource: "无核验来源" }
}

interface ConfigFile {
  file: string
  source: string
  format: "json" | "toml"
  origin: ModelOrigin
}

function cleanModel(value: unknown): string {
  if (typeof value !== "string") return ""
  const cleaned = value.trim()
  if (!cleaned || cleaned.length > 240 || /[\u0000-\u001f\u007f]/.test(cleaned) || /^\{env:[^}]+\}$/i.test(cleaned)) return ""
  return cleaned
}

function modelName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const cleaned = value.trim()
  return cleaned && cleaned.length <= 240 ? cleaned : undefined
}

function modelId(value: unknown): string {
  if (typeof value === "string") return cleanModel(value)
  if (!isRecord(value)) return ""
  return cleanModel(value.id ?? value.model ?? value.modelId ?? value.slug ?? value.name)
}

function parseJson(text: string): unknown {
  try {
    const stripped = text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (m) =>
      m[0] === '"' ? m : m[1] === "/" ? "\n" : " ",
    )
    return JSON.parse(stripped.replace(/,\s*([}\]])/g, "$1")) as unknown
  } catch {
    return undefined
  }
}

async function readConfig(file: string): Promise<string> {
  try {
    const info = await stat(file)
    if (!info.isFile() || info.size > 4 * 1024 * 1024) return ""
    return await readFile(file, "utf8")
  } catch {
    return ""
  }
}

function addModel(sink: ModelSink, id: unknown, name: unknown, source: string, isDefault = false, origin: ModelOrigin = "user", meta?: ModelMeta): void {
  sink.add(id, name, source, isDefault, origin, meta)
}

function addNamed(sink: ModelSink, raw: unknown, source: string, origin: ModelOrigin): void {
  addModel(sink, modelId(raw), isRecord(raw) ? raw.name : undefined, source, true, origin)
}

function collectModelArray(value: unknown, source: string, sink: ModelSink, isDefault = false, origin: ModelOrigin = "user", prefix = ""): void {
  if (!Array.isArray(value)) return
  for (const entry of value) {
    if (typeof entry === "string") addModel(sink, prefix ? `${prefix}/${cleanModel(entry)}` : entry, undefined, source, isDefault, origin)
    else if (isRecord(entry)) {
      const rawId = modelId(entry)
      addModel(sink, prefix && rawId && !rawId.includes("/") ? `${prefix}/${rawId}` : rawId, entry.name, source, isDefault, origin)
    }
  }
}

function collectModelMap(value: unknown, source: string, sink: ModelSink, prefix = "", origin: ModelOrigin = "user"): void {
  if (!isRecord(value)) return
  for (const [key, entry] of Object.entries(value)) {
    const id = prefix ? `${prefix}/${key}` : key
    if (typeof entry === "string") addModel(sink, id, entry, source, false, origin)
    else if (isRecord(entry)) addModel(sink, entry.id ?? id, entry.name ?? entry.model, source, false, origin)
  }
}

/** Shared handler for a `models` / `availableModels` property value. Returns true when handled. */
function collectModelProp(key: string, entry: unknown, source: string, sink: ModelSink, prefix: string, origin: ModelOrigin): boolean {
  if (key !== "models" && key !== "availableModels") return false
  if (Array.isArray(entry)) {
    if (entry.every((item) => typeof item === "string")) {
      for (const id of entry) addModel(sink, id, undefined, source, false, origin)
    } else collectModelArray(entry, source, sink, false, origin, prefix)
  } else if (isRecord(entry)) collectModelMap(entry, source, sink, prefix, origin)
  return true
}

function collectModelCatalog(value: unknown, source: string, sink: ModelSink, prefix = "", depth = 0): void {
  if (depth > 5 || value === undefined) return
  if (Array.isArray(value)) {
    const records = value.filter(isRecord)
    if (records.length === value.length && records.some((entry) => modelId(entry))) {
      collectModelArray(value, source, sink, false, "vendor", prefix)
      return
    }
    for (const entry of value) collectModelCatalog(entry, source, sink, prefix, depth + 1)
    return
  }
  if (!isRecord(value)) return
  for (const [key, entry] of Object.entries(value)) {
    if (collectModelProp(key, entry, source, sink, prefix, "vendor")) continue
    if (key === "providers" || key === "provider" || key === "data" || key === "result" || key === "payload") {
      collectModelCatalog(entry, source, sink, prefix, depth + 1)
      continue
    }
    if (isRecord(entry)) {
      const nextPrefix = prefix ? `${prefix}/${key}` : key
      if (isRecord(entry.models) || Array.isArray(entry.models)) collectModelCatalog({ models: entry.models }, source, sink, nextPrefix, depth + 1)
      else if (depth < 2) collectModelCatalog(entry, source, sink, nextPrefix, depth + 1)
    }
  }
}

function parseTomlModels(text: string, source: string, sink: ModelSink): void {
  let section = ""
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const sectionMatch = /^\[([^\]]+)\]$/.exec(trimmed)
    if (sectionMatch) {
      section = sectionMatch[1]
      continue
    }
    const match = /^(model|review_model)\s*=\s*["']([^"']+)["']/.exec(trimmed)
    if (match && (!section || section.startsWith("profiles."))) addModel(sink, match[2], undefined, source, match[1] === "model" && !section)
  }
}

/** [path, sourceLabel, format, origin, envKey] — paths relative to home unless envKey absolute dir applies. */
function configFiles(providerId: string, home: string, env: NodeJS.ProcessEnv): ConfigFile[] {
  const dirs: Record<string, [string, string]> = {
    claude: [env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), ".claude"],
    codex: [env.CODEX_HOME || path.join(home, ".codex"), ".codex"],
    opencode: [env.OPENCODE_CONFIG_DIR || path.join(home, ".config", "opencode"), ".config/opencode"],
    qwen: [env.QWEN_CODE_HOME || path.join(home, ".qwen"), ".qwen"],
    codebuddy: [path.join(home, ".codebuddy"), ".codebuddy"],
  }
  const rels: Record<string, string[]> = {
    claude: ["settings.json", "settings.local.json"],
    codex: ["config.toml", "models.json"],
    opencode: ["opencode.json", "opencode.jsonc", "global.json"],
    qwen: ["settings.json"],
    codebuddy: ["models.json", "settings.json", "config.toml"],
  }
  const homeRels: Record<string, string[]> = {
    doubao: [".doubao/config.json", ".config/doubao/config.json"],
    kimi: [".kimi/config.json", ".config/kimi/config.json"],
    stepcode: [".stepcode/config.json", ".config/stepcode/config.json"],
    antigravity: [".gemini/antigravity-cli/settings.json", ".antigravity/settings.json", ".gemini/config/config.json"],
  }
  const mk = (file: string, source: string, origin: ModelOrigin = "user"): ConfigFile => ({
    file: resolveHome(file), source, format: file.endsWith(".toml") ? "toml" : "json", origin,
  })
  const files: ConfigFile[] = []
  const d = dirs[providerId]
  if (d) for (const rel of rels[providerId]) files.push(mk(path.join(d[0], rel), `${d[1]}/${rel}`))
  for (const rel of homeRels[providerId] ?? []) files.push(mk(path.join(home, rel), rel))
  if (providerId === "qwen") files.push(mk(path.join(home, ".qwen", "model-registry.json"), ".qwen/model-registry.json", "vendor"))
  if (providerId === "opencode") {
    for (const rel of [".cache/opencode/models.json", ".local/share/opencode/models.json"]) files.push(mk(path.join(home, rel), rel, "vendor"))
  }
  return files
}

async function modelSourcesKey(provider: string, home: string, env: NodeJS.ProcessEnv): Promise<string> {
  const parts = await Promise.all(configFiles(provider, home, env).map(async (config) => {
    try {
      const info = await stat(config.file)
      return `${config.file}:${info.mtimeMs}:${info.size}`
    } catch {
      return `${config.file}:missing`
    }
  }))
  if (provider === "codebuddy") {
    try {
      parts.push(`local_storage:${(await stat(path.join(home, ".codebuddy", "local_storage"))).mtimeMs}`)
    } catch {
      parts.push("local_storage:missing")
    }
  }
  return createHash("sha1").update(`${parts.join("|")}|${env.PATH ?? ""}`).digest("hex")
}

/** Merge model metadata into an existing option without downgrading origin/context/billing. */
function applyModelMeta(existing: ProviderModelOption, model: ProviderModelOption, originUpgrade: boolean): void {
  if (model.isDefault) existing.isDefault = true
  if (!existing.name && model.name) existing.name = model.name
  if (originUpgrade && existing.origin === "vendor" && model.origin !== "vendor") {
    existing.origin = model.origin
    existing.source = model.source
  }
  if (existing.contextMax === undefined && model.contextMax !== undefined) {
    existing.contextMax = model.contextMax
    existing.contextSource = model.contextSource ?? "config"
  }
  if ((existing.billing === undefined || existing.billing === "unknown") && model.billing) {
    existing.billing = model.billing
    existing.billingSource = model.billingSource
  }
}

function mergeModelLists(...lists: ProviderModelOption[][]): ProviderModelOption[] {
  const merged = new Map<string, ProviderModelOption>()
  for (const list of lists) {
    for (const model of list) {
      const existing = merged.get(model.id)
      if (existing) applyModelMeta(existing, model, true)
      else merged.set(model.id, { ...model })
    }
  }
  return [...merged.values()]
}

function parseInfoPayload(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  const compact = trimmed.replace(/\s+/g, "")
  if (/^H4sI[A-Za-z0-9+/=]+$/.test(compact)) {
    try {
      return JSON.parse(gunzipSync(Buffer.from(compact, "base64")).toString("utf8")) as unknown
    } catch {
      return undefined
    }
  }
  return parseJson(trimmed)
}

function collectCodeBuddyPayload(value: unknown, sink: ModelSink, depth = 0): void {
  if (depth > 7 || value === undefined) return
  if (Array.isArray(value)) {
    for (const entry of value) collectCodeBuddyPayload(entry, sink, depth + 1)
    return
  }
  if (!isRecord(value)) return
  const source = ".codebuddy/local_storage"
  for (const [key, entry] of Object.entries(value)) {
    if (collectModelProp(key, entry, source, sink, "", "vendor")) continue
    if (key === "agents" && Array.isArray(entry)) {
      for (const agent of entry) {
        if (isRecord(agent) && Array.isArray(agent.models)) {
          for (const id of agent.models) addModel(sink, id, undefined, source, false, "vendor")
        }
      }
      continue
    }
    if (key === "data" || key === "result" || key === "payload" || key === "value" || key === "config") {
      collectCodeBuddyPayload(entry, sink, depth + 1)
    }
  }
}

async function discoverCodeBuddyLocalStorage(home: string, sink: ModelSink): Promise<void> {
  const dir = path.join(home, ".codebuddy", "local_storage")
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries.slice(0, 128)) {
    if (!entry.isFile() || !entry.name.endsWith(".info")) continue
    const file = path.join(dir, entry.name)
    try {
      if (!(await stat(file)).isFile()) continue
    } catch {
      continue
    }
    const parsed = parseInfoPayload(await readConfig(file))
    if (parsed !== undefined) collectCodeBuddyPayload(parsed, sink)
  }
}

async function discoverBuiltinModels(provider: ProviderConfig, home: string, env: NodeJS.ProcessEnv): Promise<ProviderModelOption[]> {
  const providerId = provider.id
  const models = new Map<string, ProviderModelOption>()
  let qwenSettingsHasModels = false
  const sink: ModelSink = {
    add(rawId, rawName, source, isDefault = false, origin = "user", meta) {
      const id = cleanModel(rawId)
      if (!id) return
      const existing = models.get(id)
      if (existing) applyModelMeta(existing, { id, name: modelName(rawName), source, origin, isDefault, ...(meta ?? {}) }, origin === "user")
      else models.set(id, { id, name: modelName(rawName), source, origin, isDefault, ...(meta ?? {}) })
    },
  }

  for (const config of configFiles(providerId, home, env)) {
    if (providerId === "qwen" && qwenSettingsHasModels && config.source === ".qwen/model-registry.json") continue
    const text = await readConfig(config.file)
    if (!text) continue
    if (config.format === "toml") {
      parseTomlModels(text, config.source, sink)
      if (providerId === "codex") {
        const catalog = /^\s*model_catalog_json\s*=\s*["']([^"']+)["']/m.exec(text)?.[1]
        if (catalog) {
          const catalogFile = path.isAbsolute(catalog) || catalog.startsWith("~") ? resolveHome(catalog) : path.resolve(path.dirname(config.file), catalog)
          const parsed = parseJson(await readConfig(catalogFile))
          const src = ".codex/models.json"
          if (Array.isArray(parsed)) collectModelArray(parsed, src, sink)
          else if (isRecord(parsed)) {
            collectModelArray(parsed.models, src, sink)
            collectModelMap(parsed.models, src, sink)
          }
        }
      }
      continue
    }

    const parsed = parseJson(text)
    if (!isRecord(parsed) && !Array.isArray(parsed)) continue
    if (config.origin === "vendor") {
      collectModelCatalog(parsed, config.source, sink)
      continue
    }
    if (!isRecord(parsed)) {
      collectModelArray(parsed, config.source, sink, false, config.origin)
      continue
    }
    const src = config.source
    const org = config.origin
    const add = (id: unknown, name?: unknown, def = false, meta?: ModelMeta) => addModel(sink, id, name, src, def, org, meta)
    const arrM = (v: unknown) => collectModelArray(v, src, sink, false, org)
    const mapM = (v: unknown) => collectModelMap(v, src, sink, "", org)
    const bothM = (v: unknown) => { arrM(v); mapM(v) }
    if (providerId === "claude") {
      add(parsed.model, undefined, true)
      if (isRecord(parsed.env)) {
        for (const key of ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL"]) add(parsed.env[key], undefined, key === "ANTHROPIC_MODEL")
      }
    } else if (providerId === "opencode") {
      add(parsed.model, undefined, true)
      add(parsed.small_model)
      const providers = isRecord(parsed.providers) ? parsed.providers : isRecord(parsed.provider) ? parsed.provider : undefined
      if (isRecord(providers)) {
        for (const [providerName, prov] of Object.entries(providers)) {
          if (!isRecord(prov) || !isRecord(prov.models)) continue
          for (const [modelKey, entry] of Object.entries(prov.models)) {
            const mo = isRecord(entry) ? entry : undefined
            const rawId = mo ? (cleanModel(mo.id) || cleanModel(mo.model) || cleanModel(mo.slug) || cleanModel(modelKey)) : cleanModel(entry)
            if (!rawId) continue
            const id = rawId.includes("/") ? rawId : `${providerName}/${rawId}`
            const lim = mo && isRecord(mo.limit) ? mo.limit : undefined
            const ctx = lim && typeof lim.context === "number" && Number.isFinite(lim.context) && lim.context >= 1024 ? Math.round(lim.context) : undefined
            const billing = classifyOpenCodeBilling(id, mo && isRecord(mo.cost) ? mo.cost : undefined)
            sink.add(id, mo && typeof mo.name === "string" ? mo.name : typeof entry === "string" ? entry : undefined, src, false, org, {
              billing: billing.billing,
              billingSource: billing.billingSource,
              ...(ctx ? { contextMax: ctx, contextSource: "config" as const } : {}),
            })
          }
        }
      }
    } else if (providerId === "qwen") {
      addNamed(sink, parsed.model, src, org)
      if (isRecord(parsed.modelProviders)) {
        const before = models.size
        for (const prov of Object.values(parsed.modelProviders)) {
          if (Array.isArray(prov)) arrM(prov)
          else if (isRecord(prov)) bothM(prov.models)
        }
        if (models.size > before) qwenSettingsHasModels = true
      }
    } else if (providerId === "codebuddy") {
      addNamed(sink, parsed.model, src, org)
      const available = Array.isArray(parsed.availableModels) ? new Set(parsed.availableModels.map(cleanModel).filter(Boolean)) : undefined
      const userFile = src.endsWith("models.json")
      const tagId = (id: string, force = false) => id && !id.startsWith("custom-local:") && (userFile || force) ? `custom-local:${id}` : id
      if (Array.isArray(parsed.models)) {
        for (const entry of parsed.models) {
          const id = modelId(entry)
          if (available && !available.has(id)) continue
          add(tagId(id, userFile || (isRecord(entry) && entry.vendor === "user")), isRecord(entry) ? entry.name : undefined)
        }
      }
      if (available) for (const id of available) add(tagId(id))
    } else if (providerId === "codex") {
      bothM(parsed.models)
    } else if (providerId === "antigravity") {
      addNamed(sink, parsed.model, src, org)
      const pm = parsed.models
      if (isRecord(pm)) {
        add(pm.defaultModelId, pm.defaultModelName, true)
        arrM(pm.list)
        arrM(pm.availableModels)
        if (isRecord(pm.available)) mapM(pm.available)
      } else arrM(pm)
      if (isRecord(parsed.gateway)) {
        arrM(parsed.gateway.models)
        mapM(parsed.gateway.models)
      }
    }
  }

  if (providerId === "codebuddy") await discoverCodeBuddyLocalStorage(home, sink)
  const executable = provider.custom?.executable?.trim() || provider.executable
  if ((await which(executable)) || models.size > 0) {
    for (const model of VENDOR_MODEL_CATALOG[providerId as BuiltinProviderId] ?? []) {
      addModel(sink, model.id, model.name, "内置模型目录快照", false, "vendor")
    }
  }
  const result = [...models.values()]
  if (providerId === "qwen") {
    const configured = result.filter((model) => model.origin !== "vendor")
    if (configured.length) return configured
  }
  return result
}

interface RealtimeModels {
  models: ProviderModelOption[]
  source: string
  error?: string
}

const LIVE_SOURCE = "CLI 实时列表"

function makeCollector(): { out: ProviderModelOption[]; push: (id: unknown, name?: unknown, extra?: Partial<ProviderModelOption>) => void } {
  const out: ProviderModelOption[] = []
  const seen = new Set<string>()
  return {
    out,
    push(rawId, rawName, extra) {
      const id = cleanModel(rawId)
      if (!id || seen.has(id)) return
      seen.add(id)
      out.push({ id, ...(rawName !== undefined ? { name: modelName(rawName) } : {}), source: LIVE_SOURCE, origin: "vendor", ...extra })
    },
  }
}

/** Parse doubao `model list --output-format json` (result.models[]). */
export function parseDoubaoModels(text: string): ProviderModelOption[] {
  const lines = text.split("\n").map((line) => line.replace(/\r$/, "").trim()).filter(Boolean)
  let parsed: unknown
  for (const candidate of [text.trim(), ...lines.reverse()]) {
    try { parsed = JSON.parse(candidate); if (parsed) break } catch { /* keep scanning */ }
  }
  if (!isRecord(parsed)) return []
  const root = isRecord(parsed.result) ? parsed.result : parsed
  const list = Array.isArray(root.models) ? root.models : Array.isArray(parsed.models) ? parsed.models : []
  const { out, push } = makeCollector()
  for (const item of list) {
    if (isRecord(item)) push(item.id, item.name, { isDefault: item.is_default === true || item.isDefault === true })
  }
  return out
}

/** Parse antigravity `agy models` (id<TAB>display name per line). */
export function parseAntigravityModels(text: string): ProviderModelOption[] {
  const { out, push } = makeCollector()
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const tab = line.indexOf("\t")
    push(tab >= 0 ? line.slice(0, tab) : line.split(/\s{2,}/)[0], tab >= 0 ? line.slice(tab + 1) : undefined)
  }
  return out
}

/** Parse opencode models (one provider/model id per line). */
export function parseOpenCodeModels(text: string): ProviderModelOption[] {
  const { out, push } = makeCollector()
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").trim()
    if (line && !/\s/.test(line) && line.includes("/")) push(line)
  }
  return out
}

/** Parse codebuddy --help "Currently supported: (...)" model ids. */
export function parseCodeBuddyModels(text: string): ProviderModelOption[] {
  const match = /Currently supported:\s*\(([^)]+)\)/i.exec(text)
  const { out, push } = makeCollector()
  if (match) for (const raw of match[1].split(",")) push(raw)
  return out
}

function parseQoderModels(stdout: string): ProviderModelOption[] {
  const { out, push } = makeCollector()
  for (const line of stdout.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "").split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed && !/^model$/i.test(trimmed) && !/^[-=]+$/.test(trimmed)) push(trimmed.split(/\s+/)[0])
  }
  return out
}

const REALTIME_MODEL_TIMEOUT_MS = (() => {
  const raw = Number(process.env.CLI_TEAM_MODEL_DISCOVERY_TIMEOUT_MS)
  return Number.isFinite(raw) && raw >= 1_000 && raw <= 60_000 ? Math.round(raw) : 15_000
})()
const MODEL_CACHE_TTL_MS = 10 * 60_000
const MODEL_COOLDOWN_MS = 3 * 60_000

interface CachedModelEntry {
  updatedAt: number
  models: ProviderModelOption[]
  detail: string
  sourcesKey?: string
}

interface CacheBucket {
  loaded: boolean
  loadPromise: Promise<void> | null
  entries: Map<string, CachedModelEntry>
  cooldownUntil: Map<string, number>
  forcedCooldownUntil: Map<string, number>
  writeQueue: Promise<void>
}

const cacheBuckets = new Map<string, CacheBucket>()

function getCacheBucket(cacheFile: string): CacheBucket {
  let bucket = cacheBuckets.get(cacheFile)
  if (!bucket) {
    bucket = { loaded: false, loadPromise: null, entries: new Map(), cooldownUntil: new Map(), forcedCooldownUntil: new Map(), writeQueue: Promise.resolve() }
    cacheBuckets.set(cacheFile, bucket)
  }
  return bucket
}

function loadCooldownMap(raw: unknown, target: Map<string, number>): void {
  if (!isRecord(raw)) return
  for (const [providerId, value] of Object.entries(raw)) {
    if (typeof value === "number" && Number.isFinite(value) && value > Date.now()) target.set(providerId, value)
  }
}

const oneOf = <T extends string>(v: unknown, allowed: readonly T[]): T | undefined => (allowed.includes(v as T) ? (v as T) : undefined)
const stripUndef = <T extends Record<string, unknown>>(o: T): T => {
  for (const k in o) if (o[k] === undefined) delete o[k]
  return o
}

function readCachedModel(entry: unknown): ProviderModelOption | null {
  if (!isRecord(entry)) return null
  const id = cleanModel(entry.id)
  if (!id) return null
  return stripUndef({
    id,
    name: modelName(entry.name),
    source: typeof entry.source === "string" && entry.source ? entry.source : "CLI 缓存",
    origin: oneOf(entry.origin, ["vendor", "user", "configured"] as const),
    isDefault: entry.isDefault === true,
    billing: oneOf(entry.billing, ["free", "paid", "unknown"] as const),
    billingSource: typeof entry.billingSource === "string" ? entry.billingSource : undefined,
    contextMax: typeof entry.contextMax === "number" && Number.isFinite(entry.contextMax) ? entry.contextMax : undefined,
    contextSource: oneOf(entry.contextSource, ["user", "config", "unknown"] as const),
  })
}

async function ensureBucketLoaded(cacheFile: string): Promise<CacheBucket> {
  const bucket = getCacheBucket(cacheFile)
  if (bucket.loaded) return bucket
  if (!bucket.loadPromise) {
    bucket.loadPromise = (async () => {
      const raw = await readJsonFile<unknown>(cacheFile)
      if (isRecord(raw)) {
        loadCooldownMap(raw.cooldowns, bucket.cooldownUntil)
        loadCooldownMap(raw.forcedCooldowns, bucket.forcedCooldownUntil)
      }
      if (isRecord(raw) && isRecord(raw.entries)) {
        for (const [providerId, item] of Object.entries(raw.entries)) {
          if (!isRecord(item) || typeof item.updatedAt !== "number" || !Array.isArray(item.models)) continue
          const models = item.models.map(readCachedModel).filter((m): m is ProviderModelOption => m !== null)
          bucket.entries.set(providerId, {
            updatedAt: item.updatedAt,
            models,
            detail: typeof item.detail === "string" ? item.detail : "",
            sourcesKey: typeof item.sourcesKey === "string" ? item.sourcesKey : undefined,
          })
        }
      }
      bucket.loaded = true
    })().finally(() => {
      bucket.loadPromise = null
    })
  }
  await bucket.loadPromise
  return bucket
}

function persistBucket(cacheFile: string, bucket: CacheBucket): void {
  const now = Date.now()
  const cooldownObj = (map: Map<string, number>) => Object.fromEntries([...map].filter(([, until]) => until > now))
  const payload = {
    version: 1,
    entries: Object.fromEntries(bucket.entries),
    cooldowns: cooldownObj(bucket.cooldownUntil),
    forcedCooldowns: cooldownObj(bucket.forcedCooldownUntil),
  }
  bucket.writeQueue = bucket.writeQueue.catch(() => undefined).then(() => atomicWriteJson(cacheFile, payload)).catch(() => undefined)
}

export function enrichOpenCodeModelMetadata(provider: ProviderConfig, baseModels: ProviderModelOption[]): ProviderModelOption[] {
  if (provider.id !== "opencode") return baseModels
  const overrides = provider.modelContextOverrides ?? {}
  return baseModels.map((item) => {
    const next: ProviderModelOption = { ...item }
    const billing = next.billing && next.billing !== "unknown" ? { billing: next.billing, billingSource: next.billingSource } : classifyOpenCodeBilling(next.id)
    Object.assign(next, billing)
    const override = overrides[next.id]
    if (typeof override === "number" && Number.isFinite(override) && override >= 1024) {
      next.contextMax = Math.round(override)
      next.contextSource = "user"
    } else next.contextSource = next.contextMax !== undefined ? "config" : "unknown"
    return next
  })
}

function withConfiguredModel(provider: ProviderConfig, baseModels: ProviderModelOption[]): ProviderModelOption[] {
  let models = baseModels.map((item) => ({ ...item }))
  if (provider.model && !models.some((model) => model.id === provider.model)) {
    models.unshift({ id: provider.model, source: "TeamConfig", origin: "configured", isDefault: true })
  }
  if (provider.id === "opencode") models = enrichOpenCodeModelMetadata(provider, models)
  return models
}

let lastPathRefresh = 0

async function refreshPathForModels(): Promise<void> {
  if (Date.now() - lastPathRefresh < 60_000) return
  lastPathRefresh = Date.now()
  await refreshWindowsPath().catch(() => false)
}

async function discoverModelsFromCommand(provider: ProviderConfig): Promise<RealtimeModels | null> {
  const argv = provider.commands.models ?? []
  if (!argv.length) return null
  const source = `${provider.executable} ${argv.join(" ")}`
  const executable = provider.custom?.executable?.trim() || provider.executable
  if (!(await which(executable))) {
    await refreshPathForModels()
    if (!(await which(executable))) return { models: [], source, error: `未找到可执行文件 ${executable}` }
  }
  const result = await runCommand(executable, argv, { timeoutMs: REALTIME_MODEL_TIMEOUT_MS, maxOutputBytes: 512 * 1024, env: providerSpawnEnv(provider.id) })
  if (result.error) return { models: [], source, error: result.error }
  if (result.code !== 0) return { models: [], source, error: `退出码 ${result.code ?? "null"}` }
  const text = provider.id === "codebuddy" && !result.stdout.trim() ? result.stderr : result.stdout
  const parsers: Record<string, (t: string) => ProviderModelOption[]> = {
    doubao: parseDoubaoModels,
    antigravity: parseAntigravityModels,
    opencode: parseOpenCodeModels,
    codebuddy: parseCodeBuddyModels,
    qoder: parseQoderModels,
  }
  const models = parsers[provider.id]?.(text) ?? []
  return models.length ? { models, source } : { models: [], source, error: "无可解析模型" }
}

export interface DiscoverModelsOptions {
  homeDir?: string
  env?: NodeJS.ProcessEnv
  cacheFile?: string
  force?: boolean
  cachedOnly?: boolean
  skipRealtime?: boolean
}

const realtimeDiscoveryInflight = new Map<string, Promise<RealtimeModels | null>>()
const modelSwrInflight = new Map<string, Promise<void>>()
const realtimeDiscoveryKey = (provider: ProviderConfig, cacheFile?: string): string => `${provider.id}\u0000${cacheFile ?? ""}`

function discoverModelsFromCommandShared(provider: ProviderConfig, cacheFile?: string): Promise<RealtimeModels | null> {
  const key = realtimeDiscoveryKey(provider, cacheFile)
  const existing = realtimeDiscoveryInflight.get(key)
  if (existing) return existing
  const promise = discoverModelsFromCommand(provider).finally(() => {
    if (realtimeDiscoveryInflight.get(key) === promise) realtimeDiscoveryInflight.delete(key)
  })
  realtimeDiscoveryInflight.set(key, promise)
  return promise
}

function scheduleModelSwrRefresh(provider: ProviderConfig, options: DiscoverModelsOptions, home: string, env: NodeJS.ProcessEnv): void {
  if (!options.cacheFile) return
  const key = realtimeDiscoveryKey(provider, options.cacheFile)
  if (modelSwrInflight.has(key)) return
  const timer = setTimeout(() => {
    const run = discoverProviderModels(provider, { homeDir: home, env, cacheFile: options.cacheFile, force: false, cachedOnly: false, skipRealtime: false })
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => modelSwrInflight.delete(key))
    modelSwrInflight.set(key, run)
  }, 0)
  timer.unref?.()
}

export async function discoverProviderModels(provider: ProviderConfig, options: DiscoverModelsOptions = {}): Promise<ProviderModels> {
  const home = options.homeDir ?? os.homedir()
  const env = options.env ?? process.env
  const now = Date.now()
  const bucket = options.cacheFile ? await ensureBucketLoaded(options.cacheFile) : null
  const respond = (models: ProviderModelOption[], detail: string, extra: Partial<ProviderModels>): ProviderModels => ({
    providerId: provider.id,
    configuredModel: provider.model || undefined,
    models: withConfiguredModel(provider, models),
    detail,
    ...extra,
  })

  if (provider.custom) {
    return respond([], "自定义 CLI 未配置模型文件路径，可手动输入。", { cached: false, stale: false })
  }

  const cached = bucket?.entries.get(provider.id)
  const cooldownUntil = bucket?.cooldownUntil.get(provider.id) ?? 0
  const inCooldown = !options.force && cooldownUntil > now
  const hasRealtimeCommand = (provider.commands.models?.length ?? 0) > 0
  const sourcesKey = await modelSourcesKey(provider.id, home, env)
  const cacheFresh = !!cached && now - cached.updatedAt < MODEL_CACHE_TTL_MS && (cached.sourcesKey === undefined || cached.sourcesKey === sourcesKey)
  const liveStale = hasRealtimeCommand && !options.skipRealtime
  const cachedAt = cached ? new Date(cached.updatedAt).toISOString() : undefined
  const cacheMeta = { cached: !!cached, stale: !!cached, ...(cachedAt ? { cachedAt } : {}) }

  if (options.cachedOnly) {
    if (cached) {
      const stale = liveStale && !cacheFresh
      if (stale && !inCooldown) scheduleModelSwrRefresh(provider, options, home, env)
      return respond(cached.models, cached.detail, { cached: true, stale, cachedAt })
    }
    const local = await discoverBuiltinModels(provider, home, env)
    const stale = liveStale && !inCooldown
    return respond(local, local.length ? `配置/内置快照 ${local.length} 个模型（未缓存实时列表）。` : "未发现模型，可手动输入。", { cached: false, stale })
  }

  if (!options.force && cacheFresh && cached) {
    return respond(cached.models, cached.detail, { cached: true, stale: false, cachedAt })
  }

  if (inCooldown || (!options.force && options.skipRealtime)) {
    const local = await discoverBuiltinModels(provider, home, env)
    const models = mergeModelLists(cached?.models ?? [], local)
    const detail = inCooldown
      ? `实时模型命令冷却中，回退配置发现（${models.length}个）${cached ? `（缓存${cached.models.length}个 ${cachedAt}）` : ""}`
      : `发现 ${models.length} 个模型（跳过实时检测${cached ? "，含缓存" : ""}）。`
    return respond(models, detail, cacheMeta)
  }

  const realtime = await discoverModelsFromCommandShared(provider, options.cacheFile)
  if (realtime && realtime.models.length) {
    bucket?.cooldownUntil.delete(provider.id)
    bucket?.forcedCooldownUntil.delete(provider.id)
    let models = [...realtime.models]
    if (provider.id === "opencode" || provider.id === "codebuddy") {
      // Realtime list stays authoritative; only merge user config metadata/custom entries (never vendor cache).
      const local = await discoverBuiltinModels(provider, home, env)
      const merged = new Map(models.map((model) => [model.id, model]))
      for (const item of local) {
        const existing = merged.get(item.id)
        if (provider.id === "codebuddy") {
          if (item.id.startsWith("custom-local:") || item.source.endsWith("models.json")) merged.set(item.id, item)
        } else if (item.origin !== "vendor") {
          if (existing) applyModelMeta(existing, item, false)
          else merged.set(item.id, item)
        }
      }
      models = [...merged.values()]
    }
    const detail = `实时列表（${realtime.source}）：${models.length} 个模型`
    if (bucket && options.cacheFile) {
      bucket.entries.set(provider.id, {
        updatedAt: now,
        models: models.filter((item) => item.origin !== "configured").map((item) => ({ ...item })),
        detail,
        sourcesKey,
      })
      persistBucket(options.cacheFile, bucket)
    }
    return respond(models, detail, { cached: false, stale: false })
  }

  if (bucket && realtime?.error) {
    bucket.cooldownUntil.set(provider.id, now + MODEL_COOLDOWN_MS)
    if (options.cacheFile) persistBucket(options.cacheFile, bucket)
  }
  const local = await discoverBuiltinModels(provider, home, env)
  const models = mergeModelLists(cached?.models ?? [], local)
  const detail = realtime?.error
    ? `实时模型命令失败（${realtime.error}），回退配置发现（${models.length}个）${cached ? `，含缓存${cached.models.length}个` : ""}`
    : `发现 ${models.length} 个模型。`
  return respond(models, detail, { cached: !!cached, stale: !!cached || !!realtime?.error, ...(cachedAt ? { cachedAt } : {}) })
}

const forcedDiscoveryRetryAt = new Map<string, number>()
const FORCED_DISCOVERY_COOLDOWN_MS = 30_000

/** Parse a human context-window tier ("128k", "400K", "1048576") into tokens (1024..4M). */
export function parseContextTokens(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    const rounded = Math.round(value)
    return rounded >= 1024 && rounded <= 4_000_000 ? rounded : undefined
  }
  if (typeof value !== "string") return undefined
  const match = /^(\d+(?:\.\d+)?)(k|m)?$/.exec(value.trim().toLowerCase().replace(/\s+/g, ""))
  if (!match) return undefined
  const base = Number(match[1])
  if (!Number.isFinite(base) || base <= 0) return undefined
  const tokens = Math.round(base * (match[2] === "m" ? 1_000_000 : match[2] === "k" ? 1_000 : 1))
  return tokens >= 1024 && tokens <= 4_000_000 ? tokens : undefined
}

/** Freeze model/billing/contextMax at dispatch time; precedence: task contextWindow > provider overrides > opencode.json. */
export async function resolveModelSnapshot(
  provider: ProviderConfig,
  model: string,
  options: { homeDir?: string; env?: NodeJS.ProcessEnv; contextWindow?: string } = {},
): Promise<TaskModelSnapshot | undefined> {
  const selected = (model || provider.model || "").trim()
  if (!selected) return undefined
  const frozenAt = new Date().toISOString()
  if (provider.id !== "opencode") return { model: selected, source: `dispatch(${provider.id})`, frozenAt }
  const local = await discoverBuiltinModels(provider, options.homeDir ?? os.homedir(), options.env ?? process.env).catch(() => [] as ProviderModelOption[])
  const localModel = enrichOpenCodeModelMetadata(provider, withConfiguredModel(provider, local)).find((item) => item.id === selected)
  const overrideTokens = parseContextTokens(options.contextWindow) ?? parseContextTokens(provider.modelContextOverrides?.[selected]) ?? parseContextTokens(provider.contextWindow)
  const contextMax = overrideTokens ?? localModel?.contextMax
  const billing = localModel?.billing && localModel.billing !== "unknown"
    ? { billing: localModel.billing, billingSource: localModel.billingSource }
    : classifyOpenCodeBilling(selected)
  return stripUndef({
    model: selected,
    billing: billing.billing,
    billingSource: billing.billingSource,
    contextMax,
    contextSource: overrideTokens !== undefined ? "user" : (localModel?.contextSource ?? "unknown"),
    source: localModel?.source ?? "TeamConfig/未在OpenCode配置发现",
    frozenAt,
  })
}

/**
 * Build minimal OPENCODE_CONFIG_CONTENT deep-merging limit.context without modifying user files.
 * Returns null (skip injection) rather than clobbering an unparseable existing env JSON.
 */
export function buildOpenCodeConfigInjection(input: {
  model: string
  contextMax?: number
  existing?: string
}): Record<string, string> | null {
  if (typeof input.contextMax !== "number" || !Number.isFinite(input.contextMax) || input.contextMax < 1024) return null
  const slash = input.model.indexOf("/")
  if (slash <= 0 || slash === input.model.length - 1) return null
  let base: Record<string, unknown> = {}
  const existing = typeof input.existing === "string" ? input.existing.trim() : ""
  if (existing) {
    try {
      const parsed: unknown = JSON.parse(existing)
      if (!isRecord(parsed)) return null
      base = { ...parsed }
    } catch {
      return null
    }
  }
  let cur = base
  for (const key of ["providers", input.model.slice(0, slash), "models", input.model.slice(slash + 1), "limit"]) {
    const next = cur[key]
    if (next !== undefined && !isRecord(next)) return null
    const copy = next === undefined ? {} : { ...next }
    cur[key] = copy
    cur = copy
  }
  cur.context = Math.round(input.contextMax)
  return { OPENCODE_CONFIG_CONTENT: JSON.stringify(base) }
}

/** Only inject for OpenCode standalone runs with a user context override and mergeable env. */
export function buildOpenCodeContextEnv(input: {
  providerId: string
  standalone: boolean
  enabled: boolean
  modelSnapshot?: TaskModelSnapshot
  existing?: string
}): Record<string, string> {
  if (input.providerId !== "opencode" || !input.standalone || !input.enabled) return {}
  const snap = input.modelSnapshot
  if (!snap || snap.contextSource !== "user" || typeof snap.contextMax !== "number") return {}
  return buildOpenCodeConfigInjection({ model: snap.model, contextMax: snap.contextMax, existing: input.existing }) ?? {}
}

export async function assertProviderModelKnown(
  provider: ProviderConfig,
  model: string,
  options: { cacheFile?: string; cache?: Map<string, ProviderModels>; homeDir?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<void> {
  if (!model || provider.custom) return
  const discover = (force: boolean): Promise<ProviderModels> =>
    discoverProviderModels(provider, { cacheFile: options.cacheFile, homeDir: options.homeDir, env: options.env, force, cachedOnly: !force })
  const reject = (): never => {
    throw new Error(`模型 "${model}" 不在 ${provider.name} 的本机模型列表中。请在设置页重新选择或确认模型 ID；插件不会静默改用其他模型。`)
  }
  let discovery = options.cache?.get(provider.id)
  if (!discovery) {
    discovery = await discover(false)
    options.cache?.set(provider.id, discovery)
  }
  if (!discovery.stale && discovery.models.some((entry) => entry.origin !== "configured" && entry.id === model)) return

  const bucket = options.cacheFile ? await ensureBucketLoaded(options.cacheFile) : null
  const persist = () => { if (bucket && options.cacheFile) persistBucket(options.cacheFile, bucket) }
  const known = (list: ProviderModels) => list.models.filter((entry) => entry.origin !== "configured")
  const notListed = (list: ProviderModels) => { const k = known(list); return k.length > 0 && !k.some((entry) => entry.id === model) }
  const cooldownKey = `${provider.id}\u0000${options.cacheFile ?? ""}`
  const forcedCooldownUntil = Math.max(forcedDiscoveryRetryAt.get(cooldownKey) ?? 0, bucket?.forcedCooldownUntil.get(provider.id) ?? 0)
  let live: ProviderModels | undefined
  if (forcedCooldownUntil <= Date.now()) {
    live = await discover(true)
    options.cache?.set(provider.id, live)
    if (live.stale) {
      const until = Date.now() + FORCED_DISCOVERY_COOLDOWN_MS
      forcedDiscoveryRetryAt.set(cooldownKey, until)
      bucket?.forcedCooldownUntil.set(provider.id, until)
      persist()
    } else {
      forcedDiscoveryRetryAt.delete(cooldownKey)
      if (bucket?.forcedCooldownUntil.delete(provider.id)) persist()
    }
  }
  if (live && !live.stale) {
    if (notListed(live)) reject()
    return
  }
  // Realtime unavailable: trust config/builtin only, never stale disk cache.
  const localOnly = await discoverProviderModels(provider, { homeDir: options.homeDir, env: options.env, skipRealtime: true })
  if (notListed(localOnly)) reject()
}
