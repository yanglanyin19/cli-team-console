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

interface ModelSink {
  add: (
    id: unknown,
    name: unknown,
    source: string,
    isDefault?: boolean,
    origin?: ModelOrigin,
    meta?: Pick<ProviderModelOption, "billing" | "billingSource" | "contextMax" | "contextSource">,
  ) => void
}

/** OpenCode Zen 免费模型的可核验来源（官方定价页与模型 ID 规则）。 */
export const OPENCODE_FREE_BILLING_SOURCE = "OpenCode Zen 定价页 https://opencode.ai/docs/zen/（*-free 后缀与 big-pickle 为免费模型）"

export function classifyOpenCodeBilling(
  modelId: string,
  cost?: { input?: unknown; output?: unknown },
): { billing: "free" | "paid" | "unknown"; billingSource?: string } {
  const id = modelId.trim()
  const lower = id.toLowerCase()
  if (lower === "opencode/big-pickle" || (lower.startsWith("opencode/") && lower.endsWith("-free"))) {
    return { billing: "free", billingSource: OPENCODE_FREE_BILLING_SOURCE }
  }
  const input = cost && typeof cost.input === "number" ? cost.input : undefined
  const output = cost && typeof cost.output === "number" ? cost.output : undefined
  if ((input !== undefined && input > 0) || (output !== undefined && output > 0)) {
    return { billing: "paid", billingSource: "opencode.json 模型 cost 配置（input/output > 0）" }
  }
  // 未知不猜测：没有可核验来源时保持 unknown。
  return { billing: "unknown", billingSource: "未找到可核验来源，保持未知" }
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
  if (!cleaned || cleaned.length > 240 || /[\u0000-\u001f\u007f]/.test(cleaned)) return ""
  if (/^\{env:[^}]+\}$/i.test(cleaned)) return ""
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

function stripJsonComments(input: string): string {
  let output = ""
  let inString = false
  let escaped = false
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]
    const next = input[index + 1]
    if (inString) {
      output += char
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      output += char
      continue
    }
    if (char === "/" && next === "/") {
      while (index < input.length && input[index] !== "\n") index += 1
      output += "\n"
      continue
    }
    if (char === "/" && next === "*") {
      index += 2
      while (index < input.length && !(input[index] === "*" && input[index + 1] === "/")) index += 1
      index += 1
      output += " "
      continue
    }
    output += char
  }
  return output.replace(/,\s*([}\]])/g, "$1")
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(stripJsonComments(text)) as unknown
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

function addModel(
  sink: ModelSink,
  id: unknown,
  name: unknown,
  source: string,
  isDefault = false,
  origin: ModelOrigin = "user",
  meta?: Pick<ProviderModelOption, "billing" | "billingSource" | "contextMax" | "contextSource">,
): void {
  const cleaned = cleanModel(id)
  if (!cleaned) return
  sink.add(cleaned, modelName(name), source, isDefault, origin, meta)
}

function collectModelArray(
  value: unknown,
  source: string,
  sink: ModelSink,
  isDefault = false,
  origin: ModelOrigin = "user",
  prefix = "",
): void {
  if (!Array.isArray(value)) return
  for (const entry of value) {
    if (typeof entry === "string") {
      addModel(sink, prefix ? `${prefix}/${cleanModel(entry)}` : entry, undefined, source, isDefault, origin)
    } else if (isRecord(entry)) {
      const rawId = modelId(entry)
      const id = prefix && rawId && !rawId.includes("/") ? `${prefix}/${rawId}` : rawId
      addModel(sink, id, entry.name, source, isDefault, origin)
    }
  }
}

function collectModelMap(
  value: unknown,
  source: string,
  sink: ModelSink,
  prefix = "",
  origin: ModelOrigin = "user",
): void {
  if (!isRecord(value)) return
  for (const [key, entry] of Object.entries(value)) {
    const id = prefix ? `${prefix}/${key}` : key
    if (typeof entry === "string") addModel(sink, id, entry, source, false, origin)
    else if (isRecord(entry)) addModel(sink, entry.id ?? id, entry.name ?? entry.model, source, false, origin)
  }
}

function collectModelCatalog(
  value: unknown,
  source: string,
  sink: ModelSink,
  prefix = "",
  depth = 0,
): void {
  if (depth > 5 || value === undefined) return
  if (Array.isArray(value)) {
    const recordEntries = value.filter(isRecord)
    if (recordEntries.length === value.length && recordEntries.some((entry) => modelId(entry))) {
      collectModelArray(value, source, sink, false, "vendor", prefix)
      return
    }
    for (const entry of value) collectModelCatalog(entry, source, sink, prefix, depth + 1)
    return
  }
  if (!isRecord(value)) return
  for (const [key, entry] of Object.entries(value)) {
    if (key === "models" || key === "availableModels") {
      if (Array.isArray(entry)) {
        if (entry.every((item) => typeof item === "string")) {
          for (const id of entry) addModel(sink, id, undefined, source, false, "vendor")
        } else {
          collectModelArray(entry, source, sink, false, "vendor", prefix)
        }
      } else if (isRecord(entry)) {
        collectModelMap(entry, source, sink, prefix, "vendor")
      }
      continue
    }
    if (key === "providers" || key === "provider" || key === "data" || key === "result" || key === "payload") {
      collectModelCatalog(entry, source, sink, prefix, depth + 1)
      continue
    }
    if (isRecord(entry)) {
      const nextPrefix = prefix ? `${prefix}/${key}` : key
      if (isRecord(entry.models) || Array.isArray(entry.models)) {
        collectModelCatalog({ models: entry.models }, source, sink, nextPrefix, depth + 1)
      } else if (depth < 2) {
        collectModelCatalog(entry, source, sink, nextPrefix, depth + 1)
      }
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
    if (!match) continue
    if (!section || section.startsWith("profiles.")) addModel(sink, match[2], undefined, source, match[1] === "model" && !section)
  }
}

function configFiles(providerId: string, home: string, env: NodeJS.ProcessEnv): ConfigFile[] {
  const files: ConfigFile[] = []
  const add = (
    file: string,
    source: string,
    format: ConfigFile["format"] = "json",
    origin: ModelOrigin = "user",
  ): void => {
    if (file) files.push({ file: resolveHome(file), source, format, origin })
  }
  if (providerId === "claude") {
    const dir = env.CLAUDE_CONFIG_DIR || path.join(home, ".claude")
    add(path.join(dir, "settings.json"), ".claude/settings.json")
    add(path.join(dir, "settings.local.json"), ".claude/settings.local.json")
  } else if (providerId === "codex") {
    const dir = env.CODEX_HOME || path.join(home, ".codex")
    add(path.join(dir, "config.toml"), ".codex/config.toml", "toml")
    add(path.join(dir, "models.json"), ".codex/models.json")
  } else if (providerId === "opencode") {
    const dir = env.OPENCODE_CONFIG_DIR || path.join(home, ".config", "opencode")
    add(path.join(dir, "opencode.json"), ".config/opencode/opencode.json")
    add(path.join(dir, "opencode.jsonc"), ".config/opencode/opencode.jsonc")
    add(path.join(dir, "global.json"), ".config/opencode/global.json")
    add(path.join(home, ".cache", "opencode", "models.json"), ".cache/opencode/models.json", "json", "vendor")
    add(path.join(home, ".local", "share", "opencode", "models.json"), ".local/share/opencode/models.json", "json", "vendor")
  } else if (providerId === "qwen") {
    const dir = env.QWEN_CODE_HOME || path.join(home, ".qwen")
    add(path.join(dir, "settings.json"), ".qwen/settings.json")
    add(path.join(dir, "model-registry.json"), ".qwen/model-registry.json", "json", "vendor")
  } else if (providerId === "codebuddy") {
    const dir = path.join(home, ".codebuddy")
    add(path.join(dir, "models.json"), ".codebuddy/models.json")
    add(path.join(dir, "settings.json"), ".codebuddy/settings.json")
    add(path.join(dir, "config.toml"), ".codebuddy/config.toml", "toml")
  } else if (providerId === "doubao") {
    add(path.join(home, ".doubao", "config.json"), ".doubao/config.json")
    add(path.join(home, ".config", "doubao", "config.json"), ".config/doubao/config.json")
  } else if (providerId === "kimi") {
    add(path.join(home, ".kimi", "config.json"), ".kimi/config.json")
    add(path.join(home, ".config", "kimi", "config.json"), ".config/kimi/config.json")
  } else if (providerId === "stepcode") {
    add(path.join(home, ".stepcode", "config.json"), ".stepcode/config.json")
    add(path.join(home, ".config", "stepcode", "config.json"), ".config/stepcode/config.json")
  } else if (providerId === "antigravity") {
    add(path.join(home, ".gemini", "antigravity-cli", "settings.json"), ".gemini/antigravity-cli/settings.json")
    add(path.join(home, ".antigravity", "settings.json"), ".antigravity/settings.json")
    add(path.join(home, ".gemini", "config", "config.json"), ".gemini/config/config.json")
  }
  return files
}

/** Fingerprint the config files (mtime/size) and PATH that feed model discovery. */
async function modelSourcesKey(provider: string, home: string, env: NodeJS.ProcessEnv): Promise<string> {
  const files = configFiles(provider, home, env)
  const parts = await Promise.all(files.map(async (config) => {
    try {
      const info = await stat(config.file)
      return `${config.file}:${info.mtimeMs}:${info.size}`
    } catch {
      return `${config.file}:missing`
    }
  }))
  if (provider === "codebuddy") {
    try {
      const info = await stat(path.join(home, ".codebuddy", "local_storage"))
      parts.push(`local_storage:${info.mtimeMs}`)
    } catch {
      parts.push("local_storage:missing")
    }
  }
  return createHash("sha1").update(`${parts.join("|")}|${env.PATH ?? ""}`).digest("hex")
}

/** Merge model lists by id; later lists win only for names/defaults/origin upgrades. */
function mergeModelLists(...lists: ProviderModelOption[][]): ProviderModelOption[] {
  const merged = new Map<string, ProviderModelOption>()
  for (const list of lists) {
    for (const model of list) {
      const existing = merged.get(model.id)
      if (!existing) {
        merged.set(model.id, { ...model })
        continue
      }
      if (!existing.name && model.name) existing.name = model.name
      if (model.isDefault) existing.isDefault = true
      if (existing.origin === "vendor" && model.origin !== "vendor") {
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
  }
  return [...merged.values()]
}

function parseInfoPayload(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  if (/^H4sI[A-Za-z0-9+/=]+$/.test(trimmed.replace(/\s+/g, ""))) {
    try {
      return JSON.parse(gunzipSync(Buffer.from(trimmed.replace(/\s+/g, ""), "base64")).toString("utf8")) as unknown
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
  for (const [key, entry] of Object.entries(value)) {
    const source = ".codebuddy/local_storage"
    if (key === "models" || key === "availableModels") {
      if (Array.isArray(entry)) {
        if (entry.every((item) => typeof item === "string")) {
          for (const id of entry) addModel(sink, id, undefined, source, false, "vendor")
        } else {
          collectModelArray(entry, source, sink, false, "vendor")
        }
      } else if (isRecord(entry)) {
        collectModelMap(entry, source, sink, "", "vendor")
      }
      continue
    }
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
    let info
    try {
      info = await stat(file)
    } catch {
      continue
    }
    if (!info.isFile() || info.size > 4 * 1024 * 1024) continue
    const text = await readConfig(file)
    const parsed = parseInfoPayload(text)
    if (parsed !== undefined) collectCodeBuddyPayload(parsed, sink)
  }
}

async function discoverBuiltinModels(provider: ProviderConfig, home: string, env: NodeJS.ProcessEnv): Promise<ProviderModelOption[]> {
  const providerId = provider.id
  const models = new Map<string, ProviderModelOption>()
  let qwenSettingsHasModels = false
  const sink: ModelSink = {
    add(rawId, rawName, source, isDefault, origin, meta) {
      const id = cleanModel(rawId)
      if (!id) return
      const name = modelName(rawName)
      const existing = models.get(id)
      if (existing) {
        if (isDefault) existing.isDefault = true
        if (!existing.name && name) existing.name = name
        if (origin === "user" && existing.origin === "vendor") {
          existing.origin = "user"
          existing.source = source
        }
        if (meta?.contextMax !== undefined && existing.contextMax === undefined) {
          existing.contextMax = meta.contextMax
          existing.contextSource = meta.contextSource ?? "config"
        }
        if (meta?.billing && (existing.billing === undefined || existing.billing === "unknown")) {
          existing.billing = meta.billing
          existing.billingSource = meta.billingSource
        }
        return
      }
      models.set(id, { id, name, source, origin, isDefault, ...(meta ?? {}) })
    },
  }

  for (const config of configFiles(providerId, home, env)) {
    // Qwen: explicit modelProviders in settings.json win over the 286-entry
    // vendor model-registry.json; only read the registry when settings is empty.
    if (providerId === "qwen" && qwenSettingsHasModels && config.source === ".qwen/model-registry.json") continue
    const text = await readConfig(config.file)
    if (!text) continue
    if (config.format === "toml") {
      parseTomlModels(text, config.source, sink)
      if (providerId === "codex") {
        const catalog = /^\s*model_catalog_json\s*=\s*["']([^"']+)["']/m.exec(text)?.[1]
        if (catalog) {
          const catalogFile = path.isAbsolute(catalog) || catalog.startsWith("~")
            ? resolveHome(catalog)
            : path.resolve(path.dirname(config.file), catalog)
          const catalogText = await readConfig(catalogFile)
          const parsed = parseJson(catalogText)
          if (Array.isArray(parsed)) collectModelArray(parsed, ".codex/models.json", sink)
          else if (isRecord(parsed)) {
            if (Array.isArray(parsed.models)) collectModelArray(parsed.models, ".codex/models.json", sink)
            else collectModelMap(parsed.models, ".codex/models.json", sink)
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
    if (providerId === "claude") {
      addModel(sink, parsed.model, undefined, config.source, true, config.origin)
      if (isRecord(parsed.env)) {
        for (const key of ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL"]) {
          addModel(sink, parsed.env[key], undefined, config.source, key === "ANTHROPIC_MODEL", config.origin)
        }
      }
    } else if (providerId === "opencode") {
      addModel(sink, parsed.model, undefined, config.source, true, config.origin)
      addModel(sink, parsed.small_model, undefined, config.source, false, config.origin)
      const providers = isRecord(parsed.providers) ? parsed.providers : isRecord(parsed.provider) ? parsed.provider : undefined
      if (isRecord(providers)) {
        for (const [providerName, provider] of Object.entries(providers)) {
          if (!isRecord(provider) || !isRecord(provider.models)) continue
          for (const [modelKey, entry] of Object.entries(provider.models)) {
            const modelObj = isRecord(entry) ? entry : undefined
            const rawId = modelObj
              ? cleanModel(modelObj.id) || cleanModel(modelObj.model) || cleanModel(modelObj.slug) || cleanModel(modelKey)
              : cleanModel(entry)
            if (!rawId) continue
            const id = rawId.includes("/") ? rawId : `${providerName}/${rawId}`
            const name = modelObj && typeof modelObj.name === "string" ? modelObj.name : typeof entry === "string" ? entry : undefined
            const limit = modelObj && isRecord(modelObj.limit) ? modelObj.limit : undefined
            const contextRaw = limit && typeof limit.context === "number" ? limit.context : undefined
            const contextMax = contextRaw && Number.isFinite(contextRaw) && contextRaw >= 1024 ? Math.round(contextRaw) : undefined
            const cost = modelObj && isRecord(modelObj.cost) ? modelObj.cost : undefined
            const billing = classifyOpenCodeBilling(id, cost)
            sink.add(id, name, config.source, false, config.origin, {
              billing: billing.billing,
              billingSource: billing.billingSource,
              ...(contextMax ? { contextMax, contextSource: "config" as const } : {}),
            })
          }
        }
      }
    } else if (providerId === "qwen") {
      addModel(sink, modelId(parsed.model), isRecord(parsed.model) ? parsed.model.name : undefined, config.source, true, config.origin)
      if (isRecord(parsed.modelProviders)) {
        const before = models.size
        for (const provider of Object.values(parsed.modelProviders)) {
          if (Array.isArray(provider)) collectModelArray(provider, config.source, sink, false, config.origin)
          else if (isRecord(provider)) {
            collectModelArray(provider.models, config.source, sink, false, config.origin)
            collectModelMap(provider.models, config.source, sink, "", config.origin)
          }
        }
        if (models.size > before) qwenSettingsHasModels = true
      }
    } else if (providerId === "codebuddy") {
      addModel(sink, modelId(parsed.model), isRecord(parsed.model) ? parsed.model.name : undefined, config.source, true, config.origin)
      const available = Array.isArray(parsed.availableModels) ? new Set(parsed.availableModels.map(cleanModel).filter(Boolean)) : undefined
      const userModelsFile = config.source.endsWith("models.json")
      if (Array.isArray(parsed.models)) {
        for (const entry of parsed.models) {
          const id = modelId(entry)
          if (available && !available.has(id)) continue
          const userModel = userModelsFile || (isRecord(entry) && entry.vendor === "user")
          const cliId = userModel && id && !id.startsWith("custom-local:") ? `custom-local:${id}` : id
          addModel(sink, cliId, isRecord(entry) ? entry.name : undefined, config.source, false, config.origin)
        }
      }
      if (available) {
        for (const id of available) {
          const cliId = userModelsFile && !id.startsWith("custom-local:") ? `custom-local:${id}` : id
          addModel(sink, cliId, undefined, config.source, false, config.origin)
        }
      }
    } else if (providerId === "codex") {
      if (Array.isArray(parsed.models)) collectModelArray(parsed.models, config.source, sink, false, config.origin)
      else collectModelMap(parsed.models, config.source, sink, "", config.origin)
    } else if (providerId === "antigravity") {
      addModel(sink, modelId(parsed.model), isRecord(parsed.model) ? parsed.model.name : undefined, config.source, true, config.origin)
      if (isRecord(parsed.models)) {
        addModel(sink, parsed.models.defaultModelId, parsed.models.defaultModelName, config.source, true, config.origin)
        collectModelArray(parsed.models.list, config.source, sink, false, config.origin)
        collectModelArray(parsed.models.availableModels, config.source, sink, false, config.origin)
        if (isRecord(parsed.models.available)) collectModelMap(parsed.models.available, config.source, sink, "", config.origin)
      } else {
        collectModelArray(parsed.models, config.source, sink, false, config.origin)
      }
      if (isRecord(parsed.gateway)) {
        collectModelArray(parsed.gateway.models, config.source, sink, false, config.origin)
        if (isRecord(parsed.gateway.models)) {
          for (const [id, model] of Object.entries(parsed.gateway.models)) {
            if (isRecord(model)) addModel(sink, model.id ?? id, model.name, config.source, false, config.origin)
          }
        }
      }
    }
  }

  if (providerId === "codebuddy") await discoverCodeBuddyLocalStorage(home, sink)

  const executable = provider.custom?.executable?.trim() || provider.executable
  const installed = !!(await which(executable))
  if (installed || models.size > 0) {
    const catalog = VENDOR_MODEL_CATALOG[providerId as BuiltinProviderId] ?? []
    for (const model of catalog) addModel(sink, model.id, model.name, "内置模型目录快照", false, "vendor")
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

/** Parse doubao `model list --output-format json` (result.models[]). */
export function parseDoubaoModels(text: string): ProviderModelOption[] {
  const splitLines = (value: string): string[] =>
    value.split(String.fromCharCode(10)).map((line) => (line.endsWith(String.fromCharCode(13)) ? line.slice(0, -1) : line))
  let parsed: unknown
  try {
    parsed = JSON.parse(text.trim())
  } catch {
    const lines = splitLines(text).map((line) => line.trim()).filter(Boolean)
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      try {
        parsed = JSON.parse(lines[index])
        break
      } catch {
        // keep scanning
      }
    }
  }
  if (!isRecord(parsed)) return []
  const root = isRecord(parsed.result) ? parsed.result : parsed
  const list = Array.isArray(root.models) ? root.models : Array.isArray(parsed.models) ? parsed.models : []
  const output: ProviderModelOption[] = []
  for (const item of list) {
    if (!isRecord(item)) continue
    const id = cleanModel(item.id)
    if (!id) continue
    output.push({
      id,
      name: modelName(item.name),
      source: "CLI 实时列表",
      origin: "vendor",
      isDefault: item.is_default === true || item.isDefault === true,
    })
  }
  return output
}

/** Parse antigravity `agy models` (id<TAB>display name per line). */
export function parseAntigravityModels(text: string): ProviderModelOption[] {
  const output: ProviderModelOption[] = []
  for (const rawLine of text.split(String.fromCharCode(10))) {
    const line = rawLine.endsWith(String.fromCharCode(13)) ? rawLine.slice(0, -1) : rawLine
    const trimmed = line.trim()
    if (!trimmed) continue
    const tab = trimmed.indexOf(String.fromCharCode(9))
    const id = cleanModel(tab >= 0 ? trimmed.slice(0, tab) : trimmed.split(new RegExp(" {2,}"))[0])
    if (!id) continue
    const name = tab >= 0 ? modelName(trimmed.slice(tab + 1)) : undefined
    output.push({ id, name, source: "CLI 实时列表", origin: "vendor" })
  }
  return output
}

/** Parse opencode models (one provider/model id per line). */
export function parseOpenCodeModels(text: string): ProviderModelOption[] {
  const output: ProviderModelOption[] = []
  const seen = new Set<string>()
  for (const rawLine of text.split(String.fromCharCode(10))) {
    const line = rawLine.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").trim()
    // Model ids are provider/model; skip headers, blank lines and decorations.
    if (!line || /\s/.test(line) || !line.includes("/")) continue
    const id = cleanModel(line)
    if (!id || seen.has(id)) continue
    seen.add(id)
    output.push({ id, source: "CLI 实时列表", origin: "vendor" })
  }
  return output
}

/** Parse codebuddy --help "Currently supported: (...)" model ids. */
export function parseCodeBuddyModels(text: string): ProviderModelOption[] {
  const match = /Currently supported:\s*\(([^)]+)\)/i.exec(text)
  if (!match) return []
  const output: ProviderModelOption[] = []
  const seen = new Set<string>()
  for (const raw of match[1].split(",")) {
    const id = cleanModel(raw)
    if (!id || seen.has(id)) continue
    seen.add(id)
    output.push({ id, source: "CLI 实时列表", origin: "vendor" })
  }
  return output
}

function parseQoderModels(stdout: string): ProviderModelOption[] {
  const output: ProviderModelOption[] = []
  const seen = new Set<string>()
  for (const rawLine of stdout.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "").split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || /^model$/i.test(line) || /^[-=]+$/.test(line)) continue
    const token = line.split(/\s+/)[0] || ""
    const id = cleanModel(token)
    if (!id || seen.has(id)) continue
    seen.add(id)
    output.push({ id, source: "CLI 实时列表", origin: "vendor" })
  }
  return output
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
  /** mtimes of the config sources (and PATH) that produced this entry. */
  sourcesKey?: string
}

interface CacheBucket {
  loaded: boolean
  loadPromise: Promise<void> | null
  entries: Map<string, CachedModelEntry>
  cooldownUntil: Map<string, number>
  /** Process-lifetime cooldown for forced (explicit-model) discoveries, persisted. */
  forcedCooldownUntil: Map<string, number>
  writeQueue: Promise<void>
}

const cacheBuckets = new Map<string, CacheBucket>()

function getCacheBucket(cacheFile: string): CacheBucket {
  let bucket = cacheBuckets.get(cacheFile)
  if (!bucket) {
    bucket = {
      loaded: false,
      loadPromise: null,
      entries: new Map(),
      cooldownUntil: new Map(),
      forcedCooldownUntil: new Map(),
      writeQueue: Promise.resolve(),
    }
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
          const models: ProviderModelOption[] = []
          for (const entry of item.models) {
            if (!isRecord(entry) || typeof entry.id !== "string") continue
            const id = cleanModel(entry.id)
            if (!id) continue
            const origin = entry.origin === "vendor" || entry.origin === "user" || entry.origin === "configured"
              ? entry.origin
              : undefined
            models.push({
              id,
              name: modelName(entry.name),
              source: typeof entry.source === "string" && entry.source ? entry.source : "CLI 缓存",
              origin,
              isDefault: entry.isDefault === true,
              ...(entry.billing === "free" || entry.billing === "paid" || entry.billing === "unknown" ? { billing: entry.billing } : {}),
              ...(typeof entry.billingSource === "string" ? { billingSource: entry.billingSource } : {}),
              ...(typeof entry.contextMax === "number" && Number.isFinite(entry.contextMax) ? { contextMax: entry.contextMax } : {}),
              ...(entry.contextSource === "user" || entry.contextSource === "config" || entry.contextSource === "unknown"
                ? { contextSource: entry.contextSource }
                : {}),
            })
          }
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

function cooldownObject(map: Map<string, number>): Record<string, number> {
  const out: Record<string, number> = {}
  const now = Date.now()
  for (const [providerId, until] of map) {
    if (until > now) out[providerId] = until
  }
  return out
}

function persistBucket(cacheFile: string, bucket: CacheBucket): void {
  const entries: Record<string, CachedModelEntry> = {}
  for (const [id, entry] of bucket.entries) {
    entries[id] = entry
  }
  const payload = {
    version: 1,
    entries,
    cooldowns: cooldownObject(bucket.cooldownUntil),
    forcedCooldowns: cooldownObject(bucket.forcedCooldownUntil),
  }
  bucket.writeQueue = bucket.writeQueue
    .catch(() => undefined)
    .then(() => atomicWriteJson(cacheFile, payload))
    .catch(() => undefined)
}

export function enrichOpenCodeModelMetadata(
  provider: ProviderConfig,
  baseModels: ProviderModelOption[],
): ProviderModelOption[] {
  if (provider.id !== "opencode") return baseModels
  const overrides = provider.modelContextOverrides ?? {}
  return baseModels.map((item) => {
    const next: ProviderModelOption = { ...item }
    const billing = next.billing && next.billing !== "unknown"
      ? { billing: next.billing, billingSource: next.billingSource }
      : classifyOpenCodeBilling(next.id)
    next.billing = billing.billing
    next.billingSource = billing.billingSource
    const override = overrides[next.id]
    if (typeof override === "number" && Number.isFinite(override) && override >= 1024) {
      next.contextMax = Math.round(override)
      next.contextSource = "user"
    } else if (next.contextMax !== undefined) {
      next.contextSource = "config"
    } else {
      next.contextSource = "unknown"
    }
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
    // Match health probing: merge the persisted Windows PATH once in case the
    // CLI was installed before this host process started.
    await refreshPathForModels()
    if (!(await which(executable))) {
      return { models: [], source, error: `未找到可执行文件 ${executable}` }
    }
  }
  const result = await runCommand(executable, argv, {
    timeoutMs: REALTIME_MODEL_TIMEOUT_MS,
    maxOutputBytes: 512 * 1024,
    env: providerSpawnEnv(provider.id),
  })
  if (result.error) return { models: [], source, error: result.error }
  if (result.code !== 0) {
    return { models: [], source, error: `命令退出码 ${result.code ?? "null"}` }
  }
  // Some Windows CLI builds print --help to stderr; fall back only when stdout
  // is empty so normal model-list commands keep their existing parsing.
  const text = provider.id === "codebuddy" && !result.stdout.trim() ? result.stderr : result.stdout
  const models = provider.id === "doubao"
    ? parseDoubaoModels(text)
    : provider.id === "antigravity"
      ? parseAntigravityModels(text)
      : provider.id === "opencode"
        ? parseOpenCodeModels(text)
        : provider.id === "codebuddy"
          ? parseCodeBuddyModels(text)
          : provider.id === "qoder"
            ? parseQoderModels(text)
            : []
  if (!models.length) return { models: [], source, error: "命令输出中没有可解析的模型" }
  return { models, source }
}

export interface DiscoverModelsOptions {
  homeDir?: string
  env?: NodeJS.ProcessEnv
  cacheFile?: string
  force?: boolean
  cachedOnly?: boolean
  skipRealtime?: boolean
}

/** Single-flight map keyed by provider + cache file for realtime CLI discovery. */
const realtimeDiscoveryInflight = new Map<string, Promise<RealtimeModels | null>>()
const modelSwrInflight = new Map<string, Promise<void>>()

function realtimeDiscoveryKey(provider: ProviderConfig, cacheFile?: string): string {
  return `${provider.id}\u0000${cacheFile ?? ""}`
}

function discoverModelsFromCommandShared(provider: ProviderConfig, cacheFile?: string): Promise<RealtimeModels | null> {
  const key = realtimeDiscoveryKey(provider, cacheFile)
  const existing = realtimeDiscoveryInflight.get(key)
  if (existing) return existing
  let promise: Promise<RealtimeModels | null>
  promise = discoverModelsFromCommand(provider).finally(() => {
    if (realtimeDiscoveryInflight.get(key) === promise) realtimeDiscoveryInflight.delete(key)
  })
  realtimeDiscoveryInflight.set(key, promise)
  return promise
}

/** Stale-while-revalidate: refresh a stale model list in the background. */
function scheduleModelSwrRefresh(
  provider: ProviderConfig,
  options: DiscoverModelsOptions,
  home: string,
  env: NodeJS.ProcessEnv,
): void {
  if (!options.cacheFile) return
  const key = realtimeDiscoveryKey(provider, options.cacheFile)
  if (modelSwrInflight.has(key)) return
  const timer = setTimeout(() => {
    const run = discoverProviderModels(provider, {
      homeDir: home,
      env,
      cacheFile: options.cacheFile,
      force: false,
      cachedOnly: false,
      skipRealtime: false,
    })
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        modelSwrInflight.delete(key)
      })
    modelSwrInflight.set(key, run)
  }, 0)
  timer.unref?.()
}

export async function discoverProviderModels(
  provider: ProviderConfig,
  options: DiscoverModelsOptions = {},
): Promise<ProviderModels> {
  const home = options.homeDir ?? os.homedir()
  const env = options.env ?? process.env
  const now = Date.now()
  const bucket = options.cacheFile ? await ensureBucketLoaded(options.cacheFile) : null

  if (provider.custom) {
    return {
      providerId: provider.id,
      configuredModel: provider.model || undefined,
      models: withConfiguredModel(provider, []),
      detail: "自定义 CLI 未配置已知模型文件路径，可继续手动输入。",
      cached: false,
      stale: false,
    }
  }

  const cached = bucket?.entries.get(provider.id)
  const cooldownUntil = bucket?.cooldownUntil.get(provider.id) ?? 0
  const inCooldown = !options.force && cooldownUntil > now
  const hasRealtimeCommand = (provider.commands.models?.length ?? 0) > 0
  const sourcesKey = await modelSourcesKey(provider.id, home, env)
  // Legacy entries written before the sources key existed must not invalidate
  // the cache forever: they stay fresh until the TTL expires, and the next
  // successful realtime discovery backfills the key.
  const cacheFresh = !!cached && now - cached.updatedAt < MODEL_CACHE_TTL_MS &&
    (cached.sourcesKey === undefined || cached.sourcesKey === sourcesKey)
  const cachedAt = cached ? new Date(cached.updatedAt).toISOString() : undefined
  const cacheMeta = {
    cached: !!cached,
    stale: !!cached,
    ...(cachedAt ? { cachedAt } : {}),
  }

  if (options.cachedOnly) {
    if (cached) {
      // Staleness reflects the cache itself (TTL + config fingerprint), not
      // whether a refresh is currently possible: a cooldown must not make an
      // expired cache look fresh to dispatch-time validation.
      const stale = hasRealtimeCommand && !options.skipRealtime && !cacheFresh
      // Serve the stale cache immediately and refresh in background.
      if (stale && !inCooldown) scheduleModelSwrRefresh(provider, options, home, env)
      return {
        providerId: provider.id,
        configuredModel: provider.model || undefined,
        models: withConfiguredModel(provider, cached.models),
        detail: cached.detail,
        cached: true,
        stale,
        cachedAt,
      }
    }
    // cachedOnly without a cached list must stay side-effect free: never spawn
    // a CLI in the background, only return local config/builtin models or an
    // empty result.
    const local = await discoverBuiltinModels(provider, home, env)
    const stale = hasRealtimeCommand && !options.skipRealtime && !inCooldown
    return {
      providerId: provider.id,
      configuredModel: provider.model || undefined,
      models: withConfiguredModel(provider, local),
      detail: local.length
        ? `配置/内置快照 ${local.length} 个模型（实时列表尚未缓存，cachedOnly 不启动后台刷新）。`
        : "未在已知配置或缓存中发现模型，可继续手动输入。",
      cached: false,
      stale,
    }
  }

  if (!options.force && cacheFresh) {
    return {
      providerId: provider.id,
      configuredModel: provider.model || undefined,
      models: withConfiguredModel(provider, cached!.models),
      detail: cached!.detail,
      cached: true,
      stale: false,
      cachedAt,
    }
  }

  if (inCooldown || (!options.force && options.skipRealtime)) {
    const local = await discoverBuiltinModels(provider, home, env)
    const models = mergeModelLists(cached?.models ?? [], local)
    const detail = inCooldown
      ? `实时模型命令冷却中，已回退${cached ? `缓存（${cached.models.length} 个，${cachedAt}）+ ` : ""}配置发现（${models.length} 个）。`
      : models.length
        ? `发现 ${models.length} 个模型（已跳过未启用/未安装 CLI 的实时检测${cached ? "，含缓存" : ""}）。`
        : "未在已知配置或缓存中发现模型，可继续手动输入。"
    return {
      providerId: provider.id,
      configuredModel: provider.model || undefined,
      models: withConfiguredModel(provider, models),
      detail,
      ...cacheMeta,
    }
  }

  const realtime = await discoverModelsFromCommandShared(provider, options.cacheFile)
  let models: ProviderModelOption[]
  let detail: string
  if (realtime && realtime.models.length) {
    bucket?.cooldownUntil.delete(provider.id)
    bucket?.forcedCooldownUntil.delete(provider.id)
    models = [...realtime.models]
    if (provider.id === "opencode") {
      // Keep realtime list authoritative while attaching local config metadata
      // (limit.context / cost / user custom models); never merge vendor cache.
      const local = await discoverBuiltinModels(provider, home, env)
      const merged = new Map(models.map((model) => [model.id, model]))
      for (const item of local) {
        if (item.origin === "vendor") continue
        const existing = merged.get(item.id)
        if (existing) {
          if (existing.contextMax === undefined && item.contextMax !== undefined) {
            existing.contextMax = item.contextMax
            existing.contextSource = item.contextSource ?? "config"
          }
          if (item.billing && item.billing !== "unknown") {
            existing.billing = item.billing
            existing.billingSource = item.billingSource
          }
          if (!existing.name && item.name) existing.name = item.name
        } else {
          merged.set(item.id, item)
        }
      }
      models = [...merged.values()]
    }
    if (provider.id === "codebuddy") {
      // The help list is the official supported set; keep only custom models
      // discovered from the user's models.json on top of it.
      const local = await discoverBuiltinModels(provider, home, env)
      const merged = new Map(models.map((model) => [model.id, model]))
      for (const model of local) {
        if (model.id.startsWith("custom-local:") || model.source.endsWith("models.json")) merged.set(model.id, model)
      }
      models = [...merged.values()]
    }
    detail = `来自 CLI 实时列表（${realtime.source}）：${models.length} 个模型。`
    if (bucket && options.cacheFile) {
      bucket.entries.set(provider.id, {
        updatedAt: now,
        models: models.filter((item) => item.origin !== "configured").map((item) => ({ ...item })),
        detail,
        sourcesKey,
      })
      persistBucket(options.cacheFile, bucket)
    }
    return {
      providerId: provider.id,
      configuredModel: provider.model || undefined,
      models: withConfiguredModel(provider, models),
      detail,
      cached: false,
      stale: false,
    }
  }

  // Every realtime failure cools down, including "executable not found":
  // otherwise a permanently missing CLI would spawn a probe on every request.
  if (bucket && realtime?.error) {
    bucket.cooldownUntil.set(provider.id, now + MODEL_COOLDOWN_MS)
    if (options.cacheFile) persistBucket(options.cacheFile, bucket)
  }
  const local = await discoverBuiltinModels(provider, home, env)
  models = mergeModelLists(cached?.models ?? [], local)
  if (realtime?.error) {
    detail = `实时模型命令失败（${realtime.error}），已回退${cached ? `缓存（${cached.models.length} 个，${cachedAt}）+ ` : ""}配置发现（${models.length} 个）。`
  } else {
    detail = models.length
      ? `发现 ${models.length} 个模型。`
      : "未在已知配置或缓存中发现模型，可继续手动输入。"
  }
  return {
    providerId: provider.id,
    configuredModel: provider.model || undefined,
    models: withConfiguredModel(provider, models),
    detail,
    cached: !!cached,
    // A failed realtime command means the list is not live, even with no cache.
    stale: !!cached || !!realtime?.error,
    ...(cachedAt ? { cachedAt } : {}),
  }
}

/** In-process short cooldown for forced discoveries that just failed. */
const forcedDiscoveryRetryAt = new Map<string, number>()
const FORCED_DISCOVERY_COOLDOWN_MS = 30_000

/**
 * Strict dispatch-time model validation with a cache-first fast path.
 * A model present in a fresh cache/local list is accepted without spawning the
 * CLI. An unknown model (or a stale cache hit) triggers one realtime
 * discovery. A fresh realtime list is authoritative. When realtime discovery
 * fails, a stale cache may still list models the CLI already removed, so the
 * check falls back to config/builtin discovery only; the user's configured
 * model is never silently swapped.
 */
/** Parse a human context-window tier ("128k", "400K", "1048576") into tokens. */
export function parseContextTokens(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    const rounded = Math.round(value)
    return rounded >= 1024 && rounded <= 4_000_000 ? rounded : undefined
  }
  if (typeof value !== "string") return undefined
  const text = value.trim().toLowerCase().replace(/\s+/g, "")
  const match = /^(\d+(?:\.\d+)?)(k|m)?$/.exec(text)
  if (!match) return undefined
  const base = Number(match[1])
  if (!Number.isFinite(base) || base <= 0) return undefined
  const multiplier = match[2] === "m" ? 1_000_000 : match[2] === "k" ? 1_000 : 1
  const tokens = Math.round(base * multiplier)
  return tokens >= 1024 && tokens <= 4_000_000 ? tokens : undefined
}

/**
 * Freeze the model metadata for a task at dispatch time without changing the
 * user's default model or rewriting opencode.json. Precedence for contextMax:
 * user override (provider.modelContextOverrides / task contextWindow) >
 * OpenCode config limit.context > unknown. Billing is only assigned from a
 * verifiable source; otherwise it stays unknown.
 */
export async function resolveModelSnapshot(
  provider: ProviderConfig,
  model: string,
  options: { homeDir?: string; env?: NodeJS.ProcessEnv; contextWindow?: string } = {},
): Promise<TaskModelSnapshot | undefined> {
  const selected = (model || provider.model || "").trim()
  if (!selected) return undefined
  const frozenAt = new Date().toISOString()
  if (provider.id !== "opencode") {
    return { model: selected, source: `dispatch(${provider.id})`, frozenAt }
  }
  const home = options.homeDir ?? os.homedir()
  const env = options.env ?? process.env
  let localModel: ProviderModelOption | undefined
  try {
    const local = await discoverBuiltinModels(provider, home, env)
    const enriched = enrichOpenCodeModelMetadata(provider, withConfiguredModel(provider, local))
    localModel = enriched.find((item) => item.id === selected)
  } catch {
    localModel = undefined
  }
  // 优先级：单轮显式选择的上下文窗口 > provider 级覆盖 > opencode.json limit.context。
  // 旧实现让 provider 覆盖压过单轮选择，导致“选了 200k 实际按 provider 默认跑”。
  const overrideTokens = parseContextTokens(options.contextWindow) ??
    parseContextTokens(provider.modelContextOverrides?.[selected]) ??
    parseContextTokens(provider.contextWindow)
  let contextMax = localModel?.contextMax
  let contextSource: TaskModelSnapshot["contextSource"] = localModel?.contextSource ?? "unknown"
  if (overrideTokens !== undefined) {
    contextMax = overrideTokens
    contextSource = "user"
  }
  const billing = localModel?.billing && localModel.billing !== "unknown"
    ? { billing: localModel.billing, billingSource: localModel.billingSource }
    : classifyOpenCodeBilling(selected)
  return {
    model: selected,
    billing: billing.billing,
    ...(billing.billingSource ? { billingSource: billing.billingSource } : {}),
    ...(contextMax !== undefined ? { contextMax } : {}),
    contextSource,
    source: localModel?.source ?? "TeamConfig/未在本机 OpenCode 配置中发现",
    frozenAt,
  }
}

/**
 * Build the minimal OPENCODE_CONFIG_CONTENT env payload for a task-level
 * context override. Verified on opencode v2.4.5: with --standalone a fresh
 * process merges OPENCODE_CONFIG_CONTENT with the user's opencode.json
 * (without modifying it). The background service ignores the env var, so
 * callers must only inject when the invocation uses --standalone.
 *
 * When the host already exports OPENCODE_CONFIG_CONTENT we deep-merge our
 * `limit.context` into it instead of overwriting the user's whole string; if
 * that existing value is not a JSON object we refuse to inject (return null)
 * rather than clobber it.
 */
export function buildOpenCodeConfigInjection(input: {
  model: string
  contextMax?: number
  /** Existing OPENCODE_CONFIG_CONTENT exported by the user's environment. */
  existing?: string
}): Record<string, string> | null {
  if (typeof input.contextMax !== "number" || !Number.isFinite(input.contextMax) || input.contextMax < 1024) return null
  const slash = input.model.indexOf("/")
  if (slash <= 0 || slash === input.model.length - 1) return null
  const providerKey = input.model.slice(0, slash)
  const modelKey = input.model.slice(slash + 1)
  let base: Record<string, unknown> = {}
  const existing = typeof input.existing === "string" ? input.existing.trim() : ""
  if (existing) {
    try {
      const parsed: unknown = JSON.parse(existing)
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
      base = { ...(parsed as Record<string, unknown>) }
    } catch {
      // Never overwrite an unparseable user value; skip injection instead.
      return null
    }
  }
  const asObj = (value: unknown): Record<string, unknown> | null => {
    if (value === undefined) return {}
    if (!value || typeof value !== "object" || Array.isArray(value)) return null
    return { ...(value as Record<string, unknown>) }
  }
  const providers = asObj(base.providers)
  if (!providers) return null
  const providerEntry = asObj(providers[providerKey])
  if (!providerEntry) return null
  const models = asObj(providerEntry.models)
  if (!models) return null
  const modelEntry = asObj(models[modelKey])
  if (!modelEntry) return null
  const limitEntry = asObj(modelEntry.limit)
  if (!limitEntry) return null
  modelEntry.limit = { ...limitEntry, context: Math.round(input.contextMax) }
  models[modelKey] = modelEntry
  providerEntry.models = models
  providers[providerKey] = providerEntry
  base.providers = providers
  return { OPENCODE_CONFIG_CONTENT: JSON.stringify(base) }
}

/**
 * 计算本任务的 OpenCode 上下文注入 env。返回空对象表示“未注入”（非 OpenCode、
 * 非 standalone、开关关闭、上下文来源不是用户覆盖，或与用户已有 env 冲突无法安全合并）。
 * 调用方据此把 opencodeContextInjected 设为“实际是否注入成功”，而不是只看开关。
 */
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
  options: {
    cacheFile?: string
    cache?: Map<string, ProviderModels>
    homeDir?: string
    env?: NodeJS.ProcessEnv
  } = {},
): Promise<void> {
  if (!model || provider.custom) return
  const discover = (force: boolean): Promise<ProviderModels> =>
    discoverProviderModels(provider, {
      cacheFile: options.cacheFile,
      homeDir: options.homeDir,
      env: options.env,
      force,
      cachedOnly: !force,
    })
  const reject = (): void => {
    throw new Error(
      `模型 "${model}" 不在 ${provider.name} 的本机模型列表中。请在设置页重新选择或确认 CLI 支持的模型 ID；插件不会静默改用其他模型。`,
    )
  }
  let discovery = options.cache?.get(provider.id)
  if (!discovery) {
    discovery = await discover(false)
    options.cache?.set(provider.id, discovery)
  }
  if (!discovery.stale && discovery.models.some((entry) => entry.origin !== "configured" && entry.id === model)) return
  // `force` bypasses the disk cooldown, so a persistently failing realtime
  // command would otherwise spawn once per dispatch. Keep a process-local
  // short cooldown for forced discoveries that just failed, persisted to the
  // model cache file so a restart does not immediately spawn again.
  const bucket = options.cacheFile ? await ensureBucketLoaded(options.cacheFile) : null
  const cooldownKey = `${provider.id}\u0000${options.cacheFile ?? ""}`
  const forcedCooldownUntil = Math.max(
    forcedDiscoveryRetryAt.get(cooldownKey) ?? 0,
    bucket?.forcedCooldownUntil.get(provider.id) ?? 0,
  )
  let live: ProviderModels | undefined
  if (forcedCooldownUntil <= Date.now()) {
    live = await discover(true)
    options.cache?.set(provider.id, live)
    if (live.stale) {
      const until = Date.now() + FORCED_DISCOVERY_COOLDOWN_MS
      forcedDiscoveryRetryAt.set(cooldownKey, until)
      if (bucket) bucket.forcedCooldownUntil.set(provider.id, until)
      if (bucket && options.cacheFile) persistBucket(options.cacheFile, bucket)
    } else {
      forcedDiscoveryRetryAt.delete(cooldownKey)
      const hadForcedCooldown = bucket?.forcedCooldownUntil.delete(provider.id) ?? false
      if (hadForcedCooldown && bucket && options.cacheFile) persistBucket(options.cacheFile, bucket)
    }
  }
  if (live && !live.stale) {
    const liveKnown = live.models.filter((entry) => entry.origin !== "configured")
    if (liveKnown.length > 0 && !liveKnown.some((entry) => entry.id === model)) reject()
    return
  }
  // Realtime discovery is unavailable: trust config/builtin discovery only,
  // never the stale disk cache (it may list a model the CLI has since removed).
  const localOnly = await discoverProviderModels(provider, { homeDir: options.homeDir, env: options.env, skipRealtime: true })
  const localKnown = localOnly.models.filter((entry) => entry.origin !== "configured")
  if (localKnown.length > 0 && !localKnown.some((entry) => entry.id === model)) reject()
}