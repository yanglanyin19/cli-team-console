import type { ProviderHealth, ProviderModels } from "../../shared/types.js"
import { uploadAsset } from "../assets.js"
import { readAvatarFile, resolveCustomAvatarFile, selectBuiltinAvatar, uploadProviderAvatar } from "../avatars.js"
import { providerFromCatalog } from "../config.js"
import { discoverWslClis } from "../health.js"
import { providerCatalogEntry } from "../../shared/providers.js"
import { dualSourceSkillCatalog, invalidateSkillCatalogCache, skillCatalogEntries } from "../skills.js"
import { publicTask } from "../store.js"
import { assertId, assertPlainText, isRecord } from "../util.js"
import type { RequestContext } from "../tasks.js"
import { openSnapshot } from "./dispatch.js"
import {
  assertKeys,
  fail,
  ok,
  optionalString,
  workspaceRootsFromContext,
  type ToolCallResult,
  type ToolDependencies,
} from "./shared.js"

function healthText(health: ProviderHealth): string {
  const lines = [
    `${health.providerId}: ${health.installed ? "已安装" : "未安装"}`,
    health.executablePath ? `路径: ${health.executablePath}` : "",
    health.version ? `版本: ${health.version}` : "",
    `认证: ${health.auth}${health.authDetail ? `（${health.authDetail}）` : ""}`,
    health.quota ? `额度: ${health.quota.kind} - ${health.quota.label}${health.quota.value ? `：${health.quota.value}` : ""}` : "",
    health.update ? `更新: ${health.update.status}${health.update.latest ? `（latest ${health.update.latest}）` : ""}${health.update.detail ? ` - ${health.update.detail}` : ""}` : "",
  ]
  return lines.filter(Boolean).join("\n")
}

function modelsText(models: ProviderModels): string {
  const entries = models.models.map((model) => `- ${model.id}${model.name ? `（${model.name}）` : ""} [${model.source}]`).join("\n")
  return `${models.providerId}: ${models.models.length} 个模型${models.configuredModel ? `，当前 ${models.configuredModel}` : ""}\n${entries || models.detail || "未发现模型"}`
}

async function probeOne(deps: ToolDependencies, providerId: string, checkUpdate: boolean): Promise<ProviderHealth> {
  if (!deps.store.config.providers[providerId]) throw new Error(`未知 provider: ${providerId}`)
  return await deps.health.probeProvider(providerId, { force: true, checkUpdate })
}

async function handleTeamProviderProbe(
  args: Record<string, unknown>,
  context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_provider_probe"
  assertKeys(args, ["providerId", "checkUpdate", "allProviders"], name)
  const checkUpdate = args.checkUpdate === true
  if (args.providerId !== undefined) {
    const providerId = assertId(args.providerId, "providerId")
    const health = await probeOne(deps, providerId, checkUpdate)
    return ok(healthText(health), { health })
  }
  const ids = Object.keys(deps.store.config.providers)
  const health = await deps.health.probeMany(ids, { checkUpdate, force: true, signal: context.signal })
  const text = ids.map((id) => (health[id] ? healthText(health[id]) : `${id}: 未探测`)).join("\n\n")
  return ok(text, { health })
}

async function handleTeamProviderModels(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_provider_models"
  assertKeys(args, ["providerId", "force", "cachedOnly"], name)
  if (args.force !== undefined && typeof args.force !== "boolean") throw new Error("force 必须是布尔值")
  if (args.cachedOnly !== undefined && typeof args.cachedOnly !== "boolean") throw new Error("cachedOnly 必须是布尔值")
  const force = args.force === true
  const cachedOnly = args.cachedOnly === true
  if (args.providerId !== undefined) {
    const providerId = assertId(args.providerId, "providerId")
    const provider = deps.store.config.providers[providerId]
    if (!provider) throw new Error(`未知 provider: ${providerId}`)
    const models = await (await import("../models.js")).discoverProviderModels(provider, {
      cacheFile: deps.store.paths.modelsCache,
      force,
      cachedOnly,
    })
    return ok(modelsText(models), { provider: models })
  }
  const providers: Record<string, ProviderModels> = {}
  const staleProviderIds: string[] = []
  const entries = await Promise.all(
    Object.values(deps.store.config.providers).map(async (provider) => {
      const skipRealtime = !force && (!provider.enabled || deps.store.health[provider.id]?.installed === false)
      const discovered = await (await import("../models.js")).discoverProviderModels(provider, {
        cacheFile: deps.store.paths.modelsCache,
        force,
        cachedOnly,
        skipRealtime,
      })
      return [provider.id, discovered] as const
    }),
  )
  for (const [id, discovered] of entries) {
    providers[id] = discovered
    if (discovered.stale) staleProviderIds.push(id)
  }
  const text = Object.values(providers).map(modelsText).join("\n\n")
  return ok(
    text || "没有可读取的 provider 模型。",
    staleProviderIds.length ? { providers, staleProviderIds } : { providers },
  )
}

async function handleTeamProviderInstall(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_provider_install"
  assertKeys(args, ["providerId"], name)
  const providerId = assertId(args.providerId, "providerId")
  const job = deps.health.startProviderCommand(providerId, "install")
  return ok(`已开始安装 ${providerId}，流式输出将写入 team_snapshot.installJobs。`, { job })
}

async function handleTeamProviderUpdate(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_provider_update"
  assertKeys(args, ["providerId"], name)
  const providerId = assertId(args.providerId, "providerId")
  const job = deps.health.startProviderCommand(providerId, "update")
  return ok(`已开始更新 ${providerId}，流式输出将写入 team_snapshot.installJobs。`, { job })
}

async function handleTeamProviderCheckUpdates(
  args: Record<string, unknown>,
  context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_provider_check_updates"
  assertKeys(args, ["providerIds"], name)
  let providerIds: string[] | undefined
  if (args.providerIds !== undefined) {
    if (!Array.isArray(args.providerIds)) throw new Error("providerIds 必须是数组")
    providerIds = args.providerIds.map((item) => assertId(item, "providerId"))
  }
  const health = await deps.health.checkUpdates(providerIds, { signal: context.signal })
  const checked = providerIds ?? Object.keys(health)
  const available = checked.filter((id) => health[id]?.update?.status === "available")
  const failed = checked.filter((id) => health[id]?.update?.status === "failed")
  const text = [
    `已检查 ${checked.length} 个 CLI 的更新。`,
    available.length ? `可更新：${available.join("、")}` : "未发现可更新项。",
    failed.length ? `查询失败（已降级，不影响使用）：${failed.join("、")}` : "",
  ].filter(Boolean).join("\n")
  return ok(text, { health })
}

async function handleTeamProviderAdd(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_provider_add"
  assertKeys(args, ["providerId"], name)
  const providerId = assertId(args.providerId, "providerId")
  const entry = providerCatalogEntry(providerId)
  if (!entry || entry.group !== "optional") throw new Error(`不是可添加的可选 CLI: ${providerId}`)
  const existing = deps.store.config.providers[providerId]
  if (existing) return ok(`CLI 已存在：${existing.name}`, { config: deps.store.config, provider: existing })
  const provider = providerFromCatalog(providerId)
  if (!provider) throw new Error(`无法创建 CLI 配置: ${providerId}`)
  const config = await deps.store.setConfig({
    ...deps.store.config,
    providers: { ...deps.store.config.providers, [providerId]: provider },
  })
  return ok(`已添加 ${provider.name}。请展开配置安装、登录并选择模型。`, { config, provider })
}

async function handleTeamProviderRemove(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_provider_remove"
  assertKeys(args, ["providerId"], name)
  const providerId = assertId(args.providerId, "providerId")
  const entry = providerCatalogEntry(providerId)
  if (!entry || entry.group !== "optional") throw new Error("核心 CLI 不可移除；只能移除可选 CLI")
  const providers = { ...deps.store.config.providers }
  const removed = providers[providerId]
  if (!removed) return ok(`CLI 不在配置中：${providerId}`, { config: deps.store.config })
  delete providers[providerId]
  const config = await deps.store.setConfig({ ...deps.store.config, providers })
  return ok(`已移除 ${removed.name}。本机安装和登录不会被删除。`, { config })
}

async function handleTeamConfigGet(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_config_get"
  assertKeys(args, [], name)
  const config = deps.store.config
  const text = [
    `配置：selectionMode=${config.selectionMode}，maxParallel=${config.maxParallel}，maxParallelPerProvider=${config.maxParallelPerProvider ?? 2}，defaultView=${config.defaultView}，dialogLayout=${config.dialogLayout}`,
    `providers: ${Object.values(config.providers).map((provider) => `${provider.id}(${provider.enabled ? "on" : "off"}, model=${provider.model || "CLI 默认"})`).join("; ")}`,
    `trustedSkillDirectories: ${config.trustedSkillDirectories.length}`,
  ].join("\n")
  return ok(text, { config })
}

async function handleTeamConfigSet(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_config_set"
  assertKeys(args, ["patch"], name)
  if (!isRecord(args.patch)) throw new Error("patch 必须是对象")
  const config = await deps.store.patchConfig(args.patch)
  invalidateSkillCatalogCache()
  deps.tasks.pump()
  const enabled = Object.values(config.providers).filter((provider) => provider.enabled).map((provider) => provider.id)
  void deps.health.probeMany(enabled, { force: true }).catch(() => undefined)
  return ok(
    `配置已更新：selectionMode=${config.selectionMode}，maxParallel=${config.maxParallel}，maxParallelPerProvider=${config.maxParallelPerProvider ?? 2}，defaultView=${config.defaultView}。`,
    { config },
  )
}

async function handleTeamWslDiscover(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_wsl_discover"
  assertKeys(args, ["distro"], name)
  const distro = args.distro === undefined ? undefined : assertPlainText(args.distro, "distro", 64)
  const result = await discoverWslClis(deps.store, distro)
  const summary = !result.available
    ? result.note || "WSL 不可用"
    : `WSL ${result.distro} 扫描完成，发现 ${result.commands.length} 个 CLI。`
  return ok(summary, result as unknown as Record<string, unknown>)
}

async function handleTeamSkillCatalog(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_skill_catalog"
  assertKeys(args, [], name)
  const catalog = await skillCatalogEntries(deps.store.config)
  const text = catalog.length
    ? catalog.map((skill) => `- ${skill.id} [${skill.source}] ${skill.name}: ${skill.description}`).join("\n")
    : "没有可用技能。"
  return ok(text, { skills: catalog })
}

async function handleTeamChatResources(
  args: Record<string, unknown>,
  context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_chat_resources"
  assertKeys(args, ["providerId"], name)
  const providerId = args.providerId === undefined ? undefined : assertId(args.providerId, "providerId")
  const workspaceRoots = workspaceRootsFromContext(context)
  const [rawSkills, mcpServers] = await Promise.all([
    dualSourceSkillCatalog(deps.store.config, { providerId }),
    (await import("../mcp-discovery.js")).discoverHostMcpServers({ workspaceDirs: workspaceRoots }),
  ])
  const skills = rawSkills.map(({ id, name: skillName, description, source, originLabel, providerId: pid }) => ({
    id,
    name: skillName,
    description,
    source,
    ...(originLabel ? { originLabel } : {}),
    ...(pid ? { providerId: pid } : {}),
  }))
  return ok(
    `已发现 ${skills.length} 个 opt-in 技能、${mcpServers.length} 个脱敏 MCP 清单、${workspaceRoots.length} 个工作目录。`,
    { providerId, skills, mcpServers, workspaceRoots },
  )
}

async function handleTeamChatClose(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_chat_close"
  assertKeys(args, ["taskId"], name)
  const taskId = assertId(args.taskId, "taskId")
  const result = await deps.tasks.closeChatSession(taskId)
  return ok(
    result.closed ? `已关闭会话 ${taskId} 的 ACP 热连接` : `会话 ${taskId} 当前无活跃 ACP 热连接`,
    {
      closed: result.closed,
      ...(result.task ? { task: publicTask(result.task, 80) } : {}),
    },
  )
}

async function handleTeamAssetUpload(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_asset_upload"
  assertKeys(args, ["kind", "providerId", "dataBase64", "fileName"], name)
  if (args.kind !== "cat") throw new Error("kind 必须是 cat")
  const dataBase64 = assertPlainText(args.dataBase64, "dataBase64", 2_900_000)
  const providerId = assertId(args.providerId, "providerId")
  const fileName = args.fileName === undefined ? undefined : assertPlainText(args.fileName, "fileName", 200)
  const result = await uploadAsset(deps.store, { kind: "cat", providerId, dataBase64, fileName })
  return ok(
    `素材已保存：${result.ref}（${result.mime}，${result.bytes} 字节），appearance 已更新。`,
    { ref: result.ref, mime: result.mime, bytes: result.bytes, assets: result.assets, config: result.config },
  )
}

async function handleTeamAvatarUpload(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_avatar_upload"
  assertKeys(args, ["providerId", "dataBase64", "fileName", "mime"], name)
  const providerId = assertPlainText(args.providerId, "providerId", 80)
  const dataBase64 = assertPlainText(args.dataBase64, "dataBase64", 2_900_000)
  const fileName = args.fileName === undefined ? undefined : assertPlainText(args.fileName, "fileName", 200)
  const mime = args.mime === undefined ? undefined : assertPlainText(args.mime, "mime", 100)
  const result = await uploadProviderAvatar(deps.store, { providerId, dataBase64, fileName, mime })
  return ok(
    `已保存 ${result.providerId} 的自定义头像（${result.mime}，${result.bytes} 字节）。`,
    { providerId: result.providerId, avatar: result.avatar, mime: result.mime, bytes: result.bytes, url: result.url, config: result.config },
  )
}

async function handleTeamAvatarSelect(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_avatar_select"
  assertKeys(args, ["providerId", "builtinId"], name)
  const providerId = assertPlainText(args.providerId, "providerId", 80)
  const builtinId = args.builtinId === undefined ? undefined : assertPlainText(args.builtinId, "builtinId", 80)
  const result = await selectBuiltinAvatar(deps.store, providerId, builtinId)
  return ok(
    `已把 ${result.providerId} 的头像设为内置动物形象 ${result.avatar.builtinId}。`,
    { providerId: result.providerId, avatar: result.avatar, config: result.config },
  )
}

async function handleTeamAvatarRead(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_avatar_read"
  assertKeys(args, ["providerId"], name)
  const providerId = assertPlainText(args.providerId, "providerId", 80)
  const customFile = await resolveCustomAvatarFile(deps.store, providerId)
  if (!customFile) {
    return fail(`${name}: ${providerId} 没有自定义头像`)
  }
  const file = await readAvatarFile(deps.store.paths, customFile)
  return ok(`已读取 ${providerId} 的自定义头像（${file.mime}，${file.bytes.length} 字节）。`, {
    providerId,
    mime: file.mime,
    bytes: file.bytes.length,
    url: file.url,
    headers: file.headers,
    dataBase64: file.bytes.toString("base64"),
  })
}

async function handleOpenTeamDashboard(
  args: Record<string, unknown>,
  context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  assertKeys(args, [], "open_team_dashboard")
  return await openSnapshot(deps, "已打开团队大屏", context)
}

async function handleOpenTeamGlobal(
  args: Record<string, unknown>,
  context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  assertKeys(args, [], "open_team_global")
  return await openSnapshot(deps, "已打开团队控制台（全局）", context)
}

async function handleOpenTeamThread(
  args: Record<string, unknown>,
  context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  assertKeys(args, [], "open_team_thread")
  return await openSnapshot(deps, "已打开会话团队视图", context)
}

async function handleTeamDoctor(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_doctor"
  assertKeys(args, ["providerId"], name)
  const providerId = optionalString(args.providerId, "providerId", 80)
  const { runDoctorDiagnostics } = await import("../doctor.js")
  const report = await runDoctorDiagnostics({
    store: deps.store,
    health: deps.health,
    ...(providerId ? { providerId } : {}),
  })
  return ok(report.sanitizedTextSummary, { ...report })
}

async function handleTeamSettings(
  args: Record<string, unknown>,
  context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  assertKeys(args, [], "team_settings")
  return await openSnapshot(deps, "已打开团队设置", context)
}

export async function adminTool(
  name: string,
  args: Record<string, unknown>,
  context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult | undefined> {
  switch (name) {
    case "team_provider_probe":
      return await handleTeamProviderProbe(args, context, deps)
    case "team_provider_models":
      return await handleTeamProviderModels(args, context, deps)
    case "team_provider_install":
      return await handleTeamProviderInstall(args, context, deps)
    case "team_provider_update":
      return await handleTeamProviderUpdate(args, context, deps)
    case "team_provider_check_updates":
      return await handleTeamProviderCheckUpdates(args, context, deps)
    case "team_provider_add":
      return await handleTeamProviderAdd(args, context, deps)
    case "team_provider_remove":
      return await handleTeamProviderRemove(args, context, deps)
    case "team_config_get":
      return await handleTeamConfigGet(args, context, deps)
    case "team_config_set":
      return await handleTeamConfigSet(args, context, deps)
    case "team_wsl_discover":
      return await handleTeamWslDiscover(args, context, deps)
    case "team_skill_catalog":
      return await handleTeamSkillCatalog(args, context, deps)
    case "team_chat_resources":
      return await handleTeamChatResources(args, context, deps)
    case "team_chat_close":
      return await handleTeamChatClose(args, context, deps)
    case "team_asset_upload":
      return await handleTeamAssetUpload(args, context, deps)
    case "team_avatar_upload":
      return await handleTeamAvatarUpload(args, context, deps)
    case "team_avatar_select":
      return await handleTeamAvatarSelect(args, context, deps)
    case "team_avatar_read":
      return await handleTeamAvatarRead(args, context, deps)
    case "open_team_dashboard":
      return await handleOpenTeamDashboard(args, context, deps)
    case "open_team_global":
      return await handleOpenTeamGlobal(args, context, deps)
    case "open_team_thread":
      return await handleOpenTeamThread(args, context, deps)
    case "team_doctor":
      return await handleTeamDoctor(args, context, deps)
    case "team_settings":
      return await handleTeamSettings(args, context, deps)
    default:
      return undefined
  }
}
