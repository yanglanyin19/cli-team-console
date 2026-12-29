import { readFile, readdir, realpath, stat } from "node:fs/promises"
import { createHash } from "node:crypto"
import os from "node:os"
import path from "node:path"
import { gunzipSync } from "node:zlib"
import type { BuiltinProviderId, ProviderConfig, ProviderModelOption, ProviderModels, TaskModelSnapshot } from "../shared/types.js"
import { refreshWindowsPath, runCommand, which } from "./process.js"
import { providerSpawnEnv } from "./cli-env.js"
import { VENDOR_MODEL_CATALOG } from "./vendor-catalog.js"
import { isRecord, readJsonFile, resolveHome, atomicWriteJson } from "./util.js"
import { parseContextWindowTokens } from "../shared/team-context.js"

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

function addNamed(sink: ModelSink, raw: unknown, source: string, origin: ModelOrigin): void {
  sink.add(modelId(raw), isRecord(raw) ? raw.name : undefined, source, true, origin)
}

function collectModelArray(value: unknown, source: string, sink: ModelSink, isDefault = false, origin: ModelOrigin = "user", prefix = ""): void {
  if (!Array.isArray(value)) return
  for (const entry of value) {
    if (!isRecord(entry) && typeof entry !== "string") continue
    const rawId = modelId(entry)
    sink.add(prefix && rawId && !rawId.includes("/") ? `${prefix}/${rawId}` : rawId, isRecord(entry) ? entry.name : undefined, source, isDefault, origin)
  }
}

function collectModelMap(value: unknown, source: string, sink: ModelSink, prefix = "", origin: ModelOrigin = "user"): void {
  if (!isRecord(value)) return
  for (const [key, entry] of Object.entries(value)) {
    const id = prefix ? `${prefix}/${key}` : key
    if (typeof entry === "string") sink.add(id, entry, source, false, origin)
    else if (isRecord(entry)) sink.add(entry.id ?? id, entry.name ?? entry.model, source, false, origin)
  }
}

/** Shared handler for a `models` / `availableModels` property value. Returns true when handled. */
function collectModelProp(key: string, entry: unknown, source: string, sink: ModelSink, prefix: string, origin: ModelOrigin): boolean {
  if (key !== "models" && key !== "availableModels") return false
  if (Array.isArray(entry)) {
    if (entry.every((item) => typeof item === "string")) {
      for (const id of entry) sink.add(id, undefined, source, false, origin)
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
    if (match && (!section || section.startsWith("profiles."))) sink.add(match[2], undefined, source, match[1] === "model" && !section)
  }
}

/** [path, sourceLabel, format, origin, envKey] — paths relative to home unless envKey absolute dir applies. */
function configFiles(providerId: string, home: string, env: NodeJS.ProcessEnv): ConfigFile[] {
  const spec: Record<string, [string | undefined, string, string[]]> = {
    claude: [env.CLAUDE_CONFIG_DIR, ".claude", ["settings.json", "settings.local.json"]],
    codex: [env.CODEX_HOME, ".codex", ["config.toml", "models.json"]],
    opencode: [env.OPENCODE_CONFIG_DIR, ".config/opencode", ["opencode.json", "opencode.jsonc", "global.json"]],
    qwen: [env.QWEN_CODE_HOME, ".qwen", ["settings.json"]],
    codebuddy: [undefined, ".codebuddy", ["models.json", "settings.json", "config.toml"]],
  }
  const homeRels: Record<string, Array<[string, ModelOrigin?]>> = {
    doubao: [[".doubao/config.json"], [".config/doubao/config.json"]],
    kimi: [[".kimi/config.json"], [".config/kimi/config.json"]],
    stepcode: [[".stepcode/config.json"], [".config/stepcode/config.json"]],
    antigravity: [[".gemini/antigravity-cli/settings.json"], [".antigravity/settings.json"], [".gemini/config/config.json"]],
    qwen: [[".qwen/model-registry.json", "vendor"]],
    opencode: [[".cache/opencode/models.json", "vendor"], [".local/share/opencode/models.json", "vendor"]],
  }
  const files: ConfigFile[] = []
  const mk = (f: string, source: string, origin: ModelOrigin = "user"): void => {
    files.push({ file: resolveHome(f), source, format: f.endsWith(".toml") ? "toml" : "json", origin })
  }
  const sp = spec[providerId]
  if (sp) for (const rel of sp[2]) mk(path.join(sp[0] || path.join(home, sp[1]), rel), `${sp[1]}/${rel}`)
  for (const [rel, org] of homeRels[providerId] ?? []) mk(path.join(home, rel), rel, org)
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
          for (const id of agent.models) sink.add(id, undefined, source, false, "vendor")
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
    const add = (id: unknown, name?: unknown, def = false, meta?: ModelMeta) => sink.add(id, name, src, def, org, meta)
    const arrM = (v: unknown) => collectModelArray(v, src, sink, false, org)
    const mapM = (v: unknown) => collectModelMap(v, src, sink, "", org)
    const bothM = (v: unknown) => { arrM(v); mapM(v) }
    if (providerId === "qwen" || providerId === "codebuddy" || providerId === "antigravity") addNamed(sink, parsed.model, src, org)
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
            const rawName = mo ? mo.name : entry
            sink.add(id, typeof rawName === "string" ? rawName : undefined, src, false, org, {
              billing: billing.billing,
              billingSource: billing.billingSource,
              ...(ctx ? { contextMax: ctx, contextSource: "config" as const } : {}),
            })
          }
        }
      }
    } else if (providerId === "qwen") {
      if (isRecord(parsed.modelProviders)) {
        const before = models.size
        for (const prov of Object.values(parsed.modelProviders)) {
          if (Array.isArray(prov)) arrM(prov)
          else if (isRecord(prov)) bothM(prov.models)
        }
        if (models.size > before) qwenSettingsHasModels = true
      }
    } else if (providerId === "codebuddy") {
      const available = Array.isArray(parsed.availableModels) ? new Set(parsed.availableModels.map(cleanModel).filter(Boolean)) : undefined
      const userFile = src.endsWith("models.json")
      const tagId = (id: string, force = false) => id && !id.startsWith("custom-local:") && (userFile || force) ? `custom-local:${id}` : id
      const addCb = (rawId: string, name?: unknown, force = false) => {
        if (!rawId) return
        const tagged = tagId(rawId, force)
        add(tagged, name)
        // F3: 保留前缀为真实 cliArgId，同时登记无前缀原名作为 aliases，实现双兼容
        if (tagged !== rawId) {
          const hit = models.get(tagged)
          if (hit) {
            hit.cliArgId = tagged
            hit.aliases = [...new Set([...(hit.aliases ?? []), rawId])]
          }
        }
      }
      if (Array.isArray(parsed.models)) {
        for (const entry of parsed.models) {
          const id = modelId(entry)
          if (available && !available.has(id)) continue
          addCb(id, isRecord(entry) ? entry.name : undefined, userFile || (isRecord(entry) && entry.vendor === "user"))
        }
      }
      if (available) for (const id of available) addCb(id)
    } else if (providerId === "codex") {
      bothM(parsed.models)
    } else if (providerId === "antigravity") {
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
      sink.add(model.id, model.name, "内置模型目录快照", false, "vendor")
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
  bucket.writeQueue = bucket.writeQueue.catch(() => {}).then(() => atomicWriteJson(cacheFile, payload)).catch(() => {})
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

/** F6: 合并用户显式登记的 customModels（origin="custom"），适用于所有实时命令 CLI。 */
function mergeCustomModels(provider: ProviderConfig, models: ProviderModelOption[]): ProviderModelOption[] {
  const custom = provider.customModels ?? []
  if (!custom.length) return models
  const out = [...models]
  const seen = new Set(out.map((m) => m.id))
  for (const id of custom) {
    const clean = id.trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push({ id: clean, source: "customModels", origin: "custom" })
  }
  return out
}

/** F3: 判断模型 ID 是否匹配任意规范 ID 或已登记 alias（支持 CodeBuddy 原名/前缀双向匹配）。 */
function modelOptionMatches(entry: ProviderModelOption, candidate: string): boolean {
  if (entry.id === candidate) return true
  if (entry.cliArgId && entry.cliArgId === candidate) return true
  return entry.aliases?.includes(candidate) === true
}

/** F3: 将 CodeBuddy 等用户别名解析为 CLI 真实可识别的 --model 实参。 */
export function resolveCliModelArg(provider: ProviderConfig, model: string, discovery?: ProviderModels): string {
  const clean = model.trim()
  if (!clean || provider.id !== "codebuddy" || clean.startsWith("custom-local:")) return clean
  const match = discovery?.models.find((entry) => entry.aliases?.includes(clean) && entry.cliArgId)
  return match?.cliArgId ?? clean
}

/** F2: 从 cwd 向上查找到 .git 根或盘根（经 realpath 防 symlink 逃逸），收集项目级配置文件与 mtime/size 指纹。 */
export interface ProjectConfigInfo {
  projectRoot: string
  files: string[]
  fingerprint: string
}

const PROJECT_MODEL_CONFIG_CANDIDATES: Readonly<Record<string, readonly string[]>> = {
  opencode: ["opencode.json", "opencode.jsonc", ".opencode/opencode.json", ".opencode/opencode.jsonc"],
  codebuddy: [".codebuddy/models.json"],
}

export async function findProjectConfigRoot(providerId: string, cwd: string | undefined): Promise<ProjectConfigInfo | null> {
  const candidates = PROJECT_MODEL_CONFIG_CANDIDATES[providerId]
  if (!candidates || !cwd || !cwd.trim()) return null
  let current: string
  try {
    current = await realpath(path.resolve(cwd))
  } catch {
    return null
  }
  const foundFiles: string[] = []
  const metaParts: string[] = []
  let projectRoot = current
  for (let depth = 0; depth < 32; depth += 1) {
    let hitInDir = false
    for (const rel of candidates) {
      const full = path.join(current, rel)
      try {
        const info = await stat(full)
        if (info.isFile() && info.size <= 4 * 1024 * 1024) {
          foundFiles.push(full)
          metaParts.push(`${full}:${info.mtimeMs}:${info.size}`)
          hitInDir = true
        }
      } catch {
        /* ignore missing */
      }
    }
    if (hitInDir) projectRoot = current
    let isGitRoot = false
    try {
      await stat(path.join(current, ".git"))
      isGitRoot = true
    } catch {
      /* continue */
    }
    if (isGitRoot) break
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  if (!foundFiles.length) return null
  return {
    projectRoot,
    files: foundFiles,
    fingerprint: createHash("sha1").update(metaParts.join("|")).digest("hex").slice(0, 12),
  }
}

/** F2: 严格只读 JSONC 白名单解析项目级模型（仅取 provider.*.models / providers.*.models，绝不读取 apiKey/token/secret）。 */
async function readProjectOverlayModels(providerId: string, project: ProjectConfigInfo): Promise<ProviderModelOption[]> {
  const models: ProviderModelOption[] = []
  const seen = new Set<string>()
  const push = (entry: ProviderModelOption): void => {
    if (!entry.id || seen.has(entry.id)) return
    seen.add(entry.id)
    models.push(entry)
  }
  for (const file of project.files) {
    const raw = await readConfig(file)
    const parsed = raw ? parseJson(raw) : undefined
    if (!isRecord(parsed)) continue
    const label = `project:${path.basename(file)}`
    if (providerId === "opencode") {
      const provs = isRecord(parsed.providers) ? parsed.providers : isRecord(parsed.provider) ? parsed.provider : undefined
      if (!provs) continue
      for (const [provName, prov] of Object.entries(provs)) {
        if (!isRecord(prov) || !isRecord(prov.models)) continue
        for (const [modelKey, val] of Object.entries(prov.models)) {
          const mo = isRecord(val) ? val : undefined
          const rawId = mo ? (cleanModel(mo.id) || cleanModel(mo.model) || cleanModel(mo.slug) || cleanModel(modelKey)) : cleanModel(val)
          if (!rawId) continue
          const id = rawId.includes("/") ? rawId : `${provName}/${rawId}`
          const lim = mo && isRecord(mo.limit) ? mo.limit : undefined
          const ctx = lim && typeof lim.context === "number" && Number.isFinite(lim.context) && lim.context >= 1024 ? Math.round(lim.context) : undefined
          push({
            id,
            ...(typeof mo?.name === "string" && mo.name.trim() ? { name: mo.name.trim() } : {}),
            source: label,
            origin: "user",
            ...(ctx ? { contextMax: ctx, contextSource: "config" as const } : {}),
          })
        }
      }
    } else if (providerId === "codebuddy" && Array.isArray(parsed.models)) {
      for (const entry of parsed.models) {
        const rawId = modelId(entry)
        if (!rawId) continue
        const tagged = rawId.startsWith("custom-local:") ? rawId : `custom-local:${rawId}`
        push({
          id: tagged,
          cliArgId: tagged,
          ...(tagged !== rawId ? { aliases: [rawId] } : {}),
          ...(isRecord(entry) && typeof entry.name === "string" ? { name: entry.name } : {}),
          source: label,
          origin: "user",
        })
      }
    }
  }
  return models
}

async function discoverModelsFromCommand(provider: ProviderConfig, cwd?: string): Promise<RealtimeModels | null> {
  const argv = provider.commands.models ?? []
  if (!argv.length) return null
  const source = `${provider.executable} ${argv.join(" ")}`
  const executable = provider.custom?.executable?.trim() || provider.executable
  if (!(await which(executable))) {
    await refreshPathForModels()
    if (!(await which(executable))) return { models: [], source, error: `未找到可执行文件 ${executable}` }
  }
  const result = await runCommand(executable, argv, {
    ...(cwd ? { cwd } : {}),
    timeoutMs: REALTIME_MODEL_TIMEOUT_MS,
    maxOutputBytes: 512 * 1024,
    env: providerSpawnEnv(provider.id),
  })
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
  /** Optional task cwd for project-level config discovery (never written to global disk bucket). */
  cwd?: string
  force?: boolean
  cachedOnly?: boolean
  skipRealtime?: boolean
}

const realtimeDiscoveryInflight = new Map<string, Promise<RealtimeModels | null>>()
const modelSwrInflight = new Map<string, Promise<void>>()
const projectOverlayCache = new Map<string, { at: number; models: ProviderModelOption[]; detail: string; stale: boolean }>()
const realtimeDiscoveryKey = (provider: ProviderConfig, cacheFile?: string, scopeKey = ""): string =>
  `${provider.id}\u0000${cacheFile ?? ""}\u0000${scopeKey}`

function discoverModelsFromCommandShared(provider: ProviderConfig, cacheFile?: string, cwd?: string, scopeKey = ""): Promise<RealtimeModels | null> {
  const key = realtimeDiscoveryKey(provider, cacheFile, scopeKey)
  const existing = realtimeDiscoveryInflight.get(key)
  if (existing) return existing
  const promise = discoverModelsFromCommand(provider, cwd).finally(() => {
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
      .then(() => {})
      .catch(() => {})
      .finally(() => modelSwrInflight.delete(key))
    modelSwrInflight.set(key, run)
  }, 0)
  timer.unref?.()
}

export async function discoverProviderModels(provider: ProviderConfig, options: DiscoverModelsOptions = {}): Promise<ProviderModels> {
  const home = options.homeDir ?? os.homedir()
  const env = options.env ?? process.env
  const now = Date.now()
  const cacheFile = options.cacheFile
  const bucket = cacheFile ? await ensureBucketLoaded(cacheFile) : null
  const respond = (models: ProviderModelOption[], detail: string, extra: Partial<ProviderModels>): ProviderModels => ({
    providerId: provider.id,
    configuredModel: provider.model || undefined,
    models: withConfiguredModel(provider, mergeCustomModels(provider, models)),
    detail,
    ...extra,
  })

  if (provider.custom) {
    return respond([], "自定义 CLI 未配置模型路径，可手动输入", { cached: false, stale: false })
  }

  const cached = bucket?.entries.get(provider.id)
  const cooldownUntil = bucket?.cooldownUntil.get(provider.id) ?? 0
  const inCooldown = !options.force && cooldownUntil > now
  const hasRealtimeCommand = (provider.commands.models?.length ?? 0) > 0

  // F2/P1-4: 存在项目级配置文件时独立走内存隔离叠加层，绝不污染全局磁盘桶，
  // 且严格尊重 skipRealtime / cachedOnly / cooldown 契约，不产生契约外子进程。
  const project = await findProjectConfigRoot(provider.id, options.cwd)
  const projectScope = project ? `${project.projectRoot}:${project.fingerprint}` : ""
  if (project) {
    const overlayKey = realtimeDiscoveryKey(provider, cacheFile, projectScope)
    const overlayHit = !options.force ? projectOverlayCache.get(overlayKey) : undefined
    if (overlayHit && now - overlayHit.at < MODEL_CACHE_TTL_MS && (!overlayHit.stale || options.cachedOnly || options.skipRealtime || inCooldown)) {
      return respond(overlayHit.models, overlayHit.detail, { cached: true, stale: overlayHit.stale })
    }
    const overlayModels = await readProjectOverlayModels(provider.id, project)
    const baseLocal = await discoverBuiltinModels(provider, home, env)
    const skipLive = options.skipRealtime === true || options.cachedOnly === true || inCooldown || !hasRealtimeCommand
    if (skipLive) {
      const combined = mergeModelLists(
        cached?.models ?? [],
        mergeModelLists(overlayModels, baseLocal),
      )
      const detail = `项目级配置叠加（${path.basename(project.projectRoot)}）：${combined.length} 个模型${inCooldown ? "（冷却中）" : ""}`
      return respond(combined, detail, {
        cached: !!cached,
        stale: hasRealtimeCommand && !options.skipRealtime,
      })
    }
    const baseRealtime = await discoverModelsFromCommandShared(provider, cacheFile, project.projectRoot, projectScope)
    const combined = mergeModelLists(
      baseRealtime?.models ?? [],
      mergeModelLists(overlayModels, baseLocal),
    )
    const isStale = !baseRealtime?.models.length && !!baseRealtime?.error
    if (bucket && cacheFile && isStale) {
      bucket.cooldownUntil.set(provider.id, now + MODEL_COOLDOWN_MS)
      persistBucket(cacheFile, bucket)
    } else if (bucket && cacheFile && baseRealtime?.models.length) {
      bucket.cooldownUntil.delete(provider.id)
      bucket.forcedCooldownUntil.delete(provider.id)
    }
    const detail = baseRealtime && baseRealtime.models.length
      ? `项目级列表（${path.basename(project.projectRoot)}）：${combined.length} 个模型`
      : `项目级配置叠加（${path.basename(project.projectRoot)}）：${combined.length} 个模型`
    if (projectOverlayCache.size >= 32) {
      const oldest = projectOverlayCache.keys().next().value
      if (oldest) projectOverlayCache.delete(oldest)
    }
    projectOverlayCache.set(overlayKey, { at: now, models: combined, detail, stale: isStale })
    return respond(combined, detail, { cached: false, stale: isStale })
  }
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
    return respond(local, local.length ? `配置快照 ${local.length} 个模型（未缓存实时列表）` : "未发现模型，可手动输入", { cached: false, stale })
  }

  if (!options.force && cacheFresh && cached) {
    return respond(cached.models, cached.detail, { cached: true, stale: false, cachedAt })
  }

  if (inCooldown || (!options.force && options.skipRealtime)) {
    const local = await discoverBuiltinModels(provider, home, env)
    const models = mergeModelLists(cached?.models ?? [], local)
    const detail = inCooldown
      ? `实时命令冷却中，回退配置发现（${models.length}个）${cached ? `（缓存${cached.models.length}个 ${cachedAt}）` : ""}`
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
    if (bucket && cacheFile) {
      bucket.entries.set(provider.id, {
        updatedAt: now,
        models: models.filter((item) => item.origin !== "configured").map((item) => ({ ...item })),
        detail,
        sourcesKey,
      })
      persistBucket(cacheFile, bucket)
    }
    return respond(models, detail, { cached: false, stale: false })
  }

  if (bucket && cacheFile && realtime?.error) {
    bucket.cooldownUntil.set(provider.id, now + MODEL_COOLDOWN_MS)
    persistBucket(cacheFile, bucket)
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
  return parseContextWindowTokens(value)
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
  const overrideTokens = parseContextWindowTokens(options.contextWindow) ?? parseContextWindowTokens(provider.modelContextOverrides?.[selected]) ?? parseContextWindowTokens(provider.contextWindow)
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
 * F7: OpenCode >=2.5.1 (e.g. 2.6.7) uses plural "providers"; legacy <2.5.1 (e.g. 1.19.6) uses singular "provider".
 * Returns null (skip injection) rather than clobbering an unparseable existing env JSON.
 */
function openCodeProvidersRootKey(providerVersion?: string): "providers" | "provider" {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(providerVersion ?? "")
  if (!m) return "providers"
  const major = Number(m[1])
  const minor = Number(m[2])
  const patch = Number(m[3] ?? 0)
  if (major < 2 || (major === 2 && (minor < 5 || (minor === 5 && patch < 1)))) return "provider"
  return "providers"
}

export function buildOpenCodeConfigInjection(input: {
  model: string
  contextMax?: number
  existing?: string
  providerVersion?: string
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
  const rootKey = openCodeProvidersRootKey(input.providerVersion)
  let cur = base
  for (const key of [rootKey, input.model.slice(0, slash), "models", input.model.slice(slash + 1), "limit"]) {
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
  providerVersion?: string
}): Record<string, string> {
  if (input.providerId !== "opencode" || !input.standalone || !input.enabled) return {}
  const snap = input.modelSnapshot
  if (!snap || snap.contextSource !== "user" || typeof snap.contextMax !== "number") return {}
  return buildOpenCodeConfigInjection({
    model: snap.model,
    contextMax: snap.contextMax,
    existing: input.existing,
    providerVersion: input.providerVersion,
  }) ?? {}
}

export async function assertProviderModelKnown(
  provider: ProviderConfig,
  model: string,
  options: { cacheFile?: string; cache?: Map<string, ProviderModels>; homeDir?: string; env?: NodeJS.ProcessEnv; cwd?: string } = {},
): Promise<void> {
  if (!model || provider.custom) return
  // F6: 显式登记在 customModels 中的模型无条件通过白名单校验
  if (provider.customModels?.includes(model)) return
  const cacheKey = options.cwd ? `${provider.id}\u0000${options.cwd}` : provider.id
  const discover = (force: boolean): Promise<ProviderModels> =>
    discoverProviderModels(provider, { cacheFile: options.cacheFile, homeDir: options.homeDir, env: options.env, cwd: options.cwd, force, cachedOnly: !force })
  const reject = (): never => {
    throw new Error(`模型 "${model}" 不在 ${provider.name} 的本机模型列表中。请在设置页重新选择或确认模型 ID；插件不会静默改用其他模型。`)
  }
  let discovery = options.cache?.get(cacheKey)
  if (!discovery) {
    discovery = await discover(false)
    options.cache?.set(cacheKey, discovery)
  }
  if (!discovery.stale && discovery.models.some((entry) => entry.origin !== "configured" && modelOptionMatches(entry, model))) return

  const bucket = options.cacheFile ? await ensureBucketLoaded(options.cacheFile) : null
  const persist = () => { if (bucket && options.cacheFile) persistBucket(options.cacheFile, bucket) }
  const known = (list: ProviderModels) => list.models.filter((entry) => entry.origin !== "configured")
  const notListed = (list: ProviderModels) => { const k = known(list); return k.length > 0 && !k.some((entry) => modelOptionMatches(entry, model)) }
  const cooldownKey = realtimeDiscoveryKey(provider, options.cacheFile, options.cwd ?? "")
  const forcedCooldownUntil = Math.max(forcedDiscoveryRetryAt.get(cooldownKey) ?? 0, options.cwd ? 0 : (bucket?.forcedCooldownUntil.get(provider.id) ?? 0))
  let live: ProviderModels | undefined
  if (forcedCooldownUntil <= Date.now()) {
    live = await discover(true)
    options.cache?.set(cacheKey, live)
    if (live.stale) {
      const until = Date.now() + FORCED_DISCOVERY_COOLDOWN_MS
      forcedDiscoveryRetryAt.set(cooldownKey, until)
      if (!options.cwd) {
        bucket?.forcedCooldownUntil.set(provider.id, until)
        persist()
      }
    } else {
      forcedDiscoveryRetryAt.delete(cooldownKey)
      if (!options.cwd && bucket?.forcedCooldownUntil.delete(provider.id)) persist()
    }
  }
  if (live && !live.stale) {
    if (notListed(live)) reject()
    return
  }
  // Realtime unavailable: trust config/builtin only, never stale disk cache.
  const localOnly = await discoverProviderModels(provider, { homeDir: options.homeDir, env: options.env, cwd: options.cwd, skipRealtime: true })
  if (notListed(localOnly)) reject()
}
