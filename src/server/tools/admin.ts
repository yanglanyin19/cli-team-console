import type { ProviderHealth, ProviderModels } from "../../shared/types.js"
import { uploadAsset } from "../assets.js"
import { readAvatarFile, resolveCustomAvatarFile, selectBuiltinAvatar, uploadProviderAvatar } from "../avatars.js"
import { providerFromCatalog } from "../config.js"
import { providerCatalogEntry } from "../../shared/providers.js"
import { dualSourceSkillCatalog, invalidateSkillCatalogCache, skillCatalogEntries } from "../skills.js"
import { publicTask } from "../store.js"
import { assertId, assertPlainText } from "../util.js"
import type { RequestContext } from "../tasks.js"
import { openSnapshot, parseParams, stripUndef, V, type Args } from "./dispatch.js"
import {
  assertKeys,
  fail,
  mergeUniquePaths,
  ok,
  recentWorkspaceRoots,
  workspaceRootsFromContext,
  type ToolCallResult,
  type ToolDependencies,
} from "./shared.js"

const { str: vs, enum: ve, id: vi, bool: vb, flag: vf } = V

type Deps = ToolDependencies
type Handler = (args: Args, context: RequestContext, deps: Deps) => Promise<ToolCallResult>

function healthText(health: ProviderHealth): string {
  return [
    `${health.providerId}: ${health.installed ? "已安装" : "未安装"}`,
    health.executablePath ? `路径: ${health.executablePath}` : "",
    health.version ? `版本: ${health.version}` : "",
    `认证: ${health.auth}${health.authDetail ? `（${health.authDetail}）` : ""}`,
    health.quota ? `额度: ${health.quota.kind} - ${health.quota.label}${health.quota.value ? `：${health.quota.value}` : ""}` : "",
    health.update ? `更新: ${health.update.status}${health.update.latest ? `（latest ${health.update.latest}）` : ""}${health.update.detail ? ` - ${health.update.detail}` : ""}` : "",
  ].filter(Boolean).join("\n")
}

const modelsText = (models: ProviderModels): string =>
  `${models.providerId}: ${models.models.length} 个模型${models.configuredModel ? `，当前 ${models.configuredModel}` : ""}\n${models.models.map((m) => `- ${m.id}${m.name ? `（${m.name}）` : ""} [${m.source}]`).join("\n") || models.detail || "未发现模型"}`

const providerOf = (deps: Deps, id: string) => {
  const provider = deps.store.config.providers[id]
  if (!provider) throw new Error(`未知 provider: ${id}`)
  return provider
}

const jobHandler = (kind: "install" | "update"): Handler => async (args, _ctx, deps) => {
  const providerId = parseParams(args, { providerId: vi(true) }, `team_provider_${kind}`).providerId as string
  const job = deps.health.startProviderCommand(providerId, kind)
  return ok(`已开始${kind === "install" ? "安装" : "更新"} ${providerId}，流式输出见 installJobs。`, { job })
}

const openHandler = (name: string, label: string): Handler => async (args, context, deps) => {
  assertKeys(args, [], name)
  return openSnapshot(deps, label, context)
}

const HANDLERS: Record<string, Handler> = {
  team_provider_probe: async (args, context, deps) => {
    const a = parseParams(args, { providerId: vi(), checkUpdate: vf(), allProviders: (v) => v }, "team_provider_probe")
    const checkUpdate = a.checkUpdate as boolean
    if (a.providerId !== undefined) {
      const providerId = a.providerId as string
      providerOf(deps, providerId)
      const health = await deps.health.probeProvider(providerId, { force: true, checkUpdate })
      return ok(healthText(health), { health })
    }
    const ids = Object.keys(deps.store.config.providers)
    const health = await deps.health.probeMany(ids, { checkUpdate, force: true, signal: context.signal })
    return ok(ids.map((id) => (health[id] ? healthText(health[id]) : `${id}: 未探测`)).join("\n\n"), { health })
  },

  team_provider_models: async (args, _context, deps) => {
    const a = parseParams(args, { providerId: vi(), force: vb(), cachedOnly: vb() }, "team_provider_models")
    const force = a.force === true
    const cachedOnly = a.cachedOnly === true
    const { discoverProviderModels } = await import("../models.js")
    const opts = (skipRealtime?: boolean) => ({ cacheFile: deps.store.paths.modelsCache, force, cachedOnly, ...stripUndef({ skipRealtime }) })
    if (a.providerId !== undefined) {
      const provider = providerOf(deps, a.providerId as string)
      const models = await discoverProviderModels(provider, opts())
      return ok(modelsText(models), { provider: models })
    }
    const providers: Record<string, ProviderModels> = {}
    const staleProviderIds: string[] = []
    const entries = await Promise.all(Object.values(deps.store.config.providers).map(async (provider) => {
      const skipRealtime = !force && (!provider.enabled || deps.store.health[provider.id]?.installed === false)
      return [provider.id, await discoverProviderModels(provider, opts(skipRealtime))] as const
    }))
    for (const [id, discovered] of entries) {
      providers[id] = discovered
      if (discovered.stale) staleProviderIds.push(id)
    }
    return ok(Object.values(providers).map(modelsText).join("\n\n") || "没有可读取的 provider 模型。", stripUndef({ providers, staleProviderIds: staleProviderIds.length ? staleProviderIds : undefined }) as { providers: Record<string, ProviderModels>; staleProviderIds?: string[] })
  },

  team_provider_install: jobHandler("install"),
  team_provider_update: jobHandler("update"),

  team_provider_check_updates: async (args, context, deps) => {
    const a = parseParams(args, {
      providerIds: (v, l) => {
        if (v === undefined) return undefined
        if (!Array.isArray(v)) throw new Error(`${l} 必须是数组`)
        return v.map((item) => assertId(item, "providerId"))
      },
    }, "team_provider_check_updates")
    const providerIds = a.providerIds as string[] | undefined
    const health = await deps.health.checkUpdates(providerIds, { signal: context.signal })
    const checked = providerIds ?? Object.keys(health)
    const available = checked.filter((id) => health[id]?.update?.status === "available")
    const failed = checked.filter((id) => health[id]?.update?.status === "failed")
    return ok([`已检查 ${checked.length} 个 CLI 更新。`, available.length ? `可更新：${available.join("、")}` : "无可更新项。", failed.length ? `查询失败（已降级）：${failed.join("、")}` : ""].filter(Boolean).join("\n"), { health })
  },

  team_provider_add: async (args, _context, deps) => {
    const providerId = parseParams(args, { providerId: vi(true) }, "team_provider_add").providerId as string
    const entry = providerCatalogEntry(providerId)
    if (!entry || entry.group !== "optional") throw new Error(`不是可添加的可选 CLI: ${providerId}`)
    const existing = deps.store.config.providers[providerId]
    if (existing) return ok(`CLI 已存在：${existing.name}`, { config: deps.store.config, provider: existing })
    const provider = providerFromCatalog(providerId)
    if (!provider) throw new Error(`无法创建 CLI 配置: ${providerId}`)
    const config = await deps.store.setConfig({ ...deps.store.config, providers: { ...deps.store.config.providers, [providerId]: provider } })
    return ok(`已添加 ${provider.name}。请安装、登录并选择模型。`, { config, provider })
  },

  team_provider_remove: async (args, _context, deps) => {
    const providerId = parseParams(args, { providerId: vi(true) }, "team_provider_remove").providerId as string
    const entry = providerCatalogEntry(providerId)
    if (!entry || entry.group !== "optional") throw new Error("核心 CLI 不可移除")
    const providers = { ...deps.store.config.providers }
    const removed = providers[providerId]
    if (!removed) return ok(`CLI 不在配置中：${providerId}`, { config: deps.store.config })
    delete providers[providerId]
    const config = await deps.store.setConfig({ ...deps.store.config, providers })
    return ok(`已移除 ${removed.name}（本机安装和登录保留）。`, { config })
  },

  team_config_get: async (args, _context, deps) => {
    assertKeys(args, [], "team_config_get")
    const config = deps.store.config
    return ok([
      `selectionMode=${config.selectionMode}，maxParallel=${config.maxParallel}，perProvider=${config.maxParallelPerProvider ?? 2}，defaultView=${config.defaultView}，dialogLayout=${config.dialogLayout}`,
      `providers: ${Object.values(config.providers).map((p) => `${p.id}(${p.enabled ? "on" : "off"}, model=${p.model || "CLI 默认"})`).join("; ")}`,
      `trustedSkillDirectories: ${config.trustedSkillDirectories.length}`,
    ].join("\n"), { config })
  },

  team_config_set: async (args, _context, deps) => {
    const patch = parseParams(args, { patch: (v, l) => { if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${l} 必须是对象`); return v } }, "team_config_set").patch
    const config = await deps.store.patchConfig(patch as Args)
    invalidateSkillCatalogCache()
    deps.tasks.pump()
    const enabled = Object.values(config.providers).filter((p) => p.enabled).map((p) => p.id)
    void deps.health.probeMany(enabled, { force: true }).catch(() => undefined)
    return ok(`配置已更新：selectionMode=${config.selectionMode}，maxParallel=${config.maxParallel}，maxParallelPerProvider=${config.maxParallelPerProvider ?? 2}，defaultView=${config.defaultView}。`, { config })
  },

  team_skill_catalog: async (args, _context, deps) => {
    assertKeys(args, [], "team_skill_catalog")
    const catalog = await skillCatalogEntries(deps.store.config)
    return ok(catalog.length ? catalog.map((s) => `- ${s.id} [${s.source}] ${s.name}: ${s.description}`).join("\n") : "没有可用技能。", { skills: catalog })
  },

  team_chat_resources: async (args, context, deps) => {
    const providerId = parseParams(args, { providerId: vi() }, "team_chat_resources").providerId as string | undefined
    const workspaceRoots = mergeUniquePaths(
      workspaceRootsFromContext(context),
      recentWorkspaceRoots(deps.store.listTasks(), deps.store.paths.data),
    )
    const [rawSkills, mcpServers] = await Promise.all([
      dualSourceSkillCatalog(deps.store.config, { providerId }),
      (await import("../mcp-discovery.js")).discoverHostMcpServers({ workspaceDirs: workspaceRoots }),
    ])
    const skills = rawSkills.map(({ id, name: skillName, description, source, originLabel, providerId: pid }) => ({
      id, name: skillName, description, source, ...stripUndef({ originLabel: originLabel || undefined, providerId: pid || undefined }),
    }))
    return ok(`发现 ${skills.length} 个技能、${mcpServers.length} 个脱敏 MCP、${workspaceRoots.length} 个工作目录。`, { providerId, skills, mcpServers, workspaceRoots })
  },

  team_chat_close: async (args, _context, deps) => {
    const taskId = parseParams(args, { taskId: vi(true) }, "team_chat_close").taskId as string
    const result = await deps.tasks.closeChatSession(taskId)
    return ok(result.closed ? `已关闭会话 ${taskId} 的 ACP 热连接` : `会话 ${taskId} 无活跃 ACP 热连接`, {
      closed: result.closed, ...stripUndef({ task: result.task ? publicTask(result.task, 80) : undefined }),
    })
  },

  team_asset_upload: async (args, _context, deps) => {
    const a = parseParams(args, {
      kind: ve(["cat"], true), dataBase64: vs(2_900_000, true), providerId: vi(true), fileName: vs(200),
    }, "team_asset_upload")
    const result = await uploadAsset(deps.store, { kind: "cat", providerId: a.providerId as string, dataBase64: a.dataBase64 as string, fileName: a.fileName as string | undefined })
    return ok(`素材已保存：${result.ref}（${result.mime}，${result.bytes} 字节）`, { ref: result.ref, mime: result.mime, bytes: result.bytes, assets: result.assets, config: result.config })
  },

  team_avatar_upload: async (args, _context, deps) => {
    const a = parseParams(args, { providerId: vs(80, true), dataBase64: vs(2_900_000, true), fileName: vs(200), mime: vs(100) }, "team_avatar_upload")
    const result = await uploadProviderAvatar(deps.store, { providerId: a.providerId as string, dataBase64: a.dataBase64 as string, fileName: a.fileName as string | undefined, mime: a.mime as string | undefined })
    return ok(`已保存 ${result.providerId} 头像（${result.mime}，${result.bytes}B）`, { providerId: result.providerId, avatar: result.avatar, mime: result.mime, bytes: result.bytes, url: result.url, config: result.config })
  },

  team_avatar_select: async (args, _context, deps) => {
    const a = parseParams(args, { providerId: vs(80, true), builtinId: vs(80) }, "team_avatar_select")
    const result = await selectBuiltinAvatar(deps.store, a.providerId as string, a.builtinId as string | undefined)
    return ok(`已设 ${result.providerId} 为内置头像 ${result.avatar.builtinId}`, { providerId: result.providerId, avatar: result.avatar, config: result.config })
  },

  team_avatar_read: async (args, _context, deps) => {
    const providerId = parseParams(args, { providerId: vs(80, true) }, "team_avatar_read").providerId as string
    const customFile = await resolveCustomAvatarFile(deps.store, providerId)
    if (!customFile) return fail(`team_avatar_read: ${providerId} 没有自定义头像`)
    const file = await readAvatarFile(deps.store.paths, customFile)
    return ok(`已读取 ${providerId} 头像（${file.mime}，${file.bytes.length}B）`, {
      providerId, mime: file.mime, bytes: file.bytes.length, url: file.url, headers: file.headers, dataBase64: file.bytes.toString("base64"),
    })
  },

  team_doctor: async (args, _context, deps) => {
    const providerId = parseParams(args, { providerId: vs(80) }, "team_doctor").providerId as string | undefined
    const { runDoctorDiagnostics } = await import("../doctor.js")
    const report = await runDoctorDiagnostics({ store: deps.store, health: deps.health, ...stripUndef({ providerId }) })
    return ok(report.sanitizedTextSummary, { ...report })
  },

  open_team_dashboard: openHandler("open_team_dashboard", "已打开团队大屏"),
  open_team_global: openHandler("open_team_global", "已打开团队控制台（全局）"),
  open_team_thread: openHandler("open_team_thread", "已打开会话团队视图"),
  team_settings: openHandler("team_settings", "已打开团队设置"),
}

export async function adminTool(name: string, args: Args, context: RequestContext, deps: ToolDependencies): Promise<ToolCallResult | undefined> {
  const handler = HANDLERS[name]
  return handler ? handler(args, context, deps) : undefined
}
