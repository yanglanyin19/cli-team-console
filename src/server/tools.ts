import type { RequestContext } from "./tasks.js"
import type { ServerPaths } from "./paths.js"
import type { Store } from "./store.js"
import { publicTask } from "./store.js"
import { AvatarValidationError, AVATAR_RESOURCE_PREFIX, parseAvatarResourceUri } from "../shared/avatars.js"
import {
  CAT_ASSET_RESOURCE_PREFIX,
  catAssetResourceUri,
  parseCatAssetResourceUri,
  readCatAssetResource,
} from "./assets.js"
import { readAvatarFile } from "./avatars.js"
import { assertValidAppNonce } from "./runtime-auth.js"
import { readUiResource, uiResourceListEntry, UI_RESOURCE_URI, UI_MIME_TYPE } from "./ui.js"
import { formatError, isRecord, oneLine } from "./util.js"
import { dispatchTool } from "./tools/dispatch.js"
import { adminTool } from "./tools/admin.js"
import { toolDefinitions } from "./tools/schemas.js"
import {
  fail,
  requireArgs,
  type ToolCallResult,
  type ToolDefinition,
  type ToolDependencies,
} from "./tools/shared.js"

export type { ToolCallResult, ToolDefinition, ToolDependencies } from "./tools/shared.js"

type ToolOwnerScope = "none" | "task" | "batch" | "wait" | "snapshot"

interface ToolPolicy {
  mutating: boolean
  appOnlyWrite: boolean
  owner: ToolOwnerScope
}

const READ_POLICY: ToolPolicy = { mutating: false, appOnlyWrite: false, owner: "none" }
const WRITE_POLICY: ToolPolicy = { mutating: true, appOnlyWrite: false, owner: "none" }

/** 集中式工具策略表：统一分发层据此强制 appOnly nonce、只读写保护与跨会话归属校验。 */
const TOOL_POLICIES: Record<string, ToolPolicy> = {
  team_snapshot: { ...READ_POLICY, owner: "snapshot" },
  team_task_detail: { ...READ_POLICY, owner: "task" },
  team_wait: { ...READ_POLICY, owner: "wait" },
  team_delegate: WRITE_POLICY,
  team_conductor_meeting: { mutating: true, appOnlyWrite: true, owner: "batch" },
  team_send: { ...WRITE_POLICY, owner: "task" },
  team_watchdog_decision: { mutating: true, appOnlyWrite: true, owner: "task" },
  team_task_retry: { mutating: true, appOnlyWrite: true, owner: "task" },
  team_task_takeover: { mutating: true, appOnlyWrite: true, owner: "task" },
  team_approve: { mutating: true, appOnlyWrite: true, owner: "task" },
  team_approve_batch: { mutating: true, appOnlyWrite: true, owner: "batch" },
  team_host_review_approval: { ...WRITE_POLICY, owner: "task" },
  team_cancel: { ...WRITE_POLICY, owner: "task" },
  team_provider_probe: READ_POLICY,
  team_provider_models: READ_POLICY,
  team_provider_install: { mutating: true, appOnlyWrite: true, owner: "none" },
  team_provider_update: { mutating: true, appOnlyWrite: true, owner: "none" },
  team_provider_check_updates: READ_POLICY,
  team_provider_add: { mutating: true, appOnlyWrite: true, owner: "none" },
  team_provider_remove: { mutating: true, appOnlyWrite: true, owner: "none" },
  team_config_set: { mutating: true, appOnlyWrite: true, owner: "none" },
  team_skill_catalog: READ_POLICY,
  team_chat_resources: READ_POLICY,
  team_chat_close: { mutating: true, appOnlyWrite: true, owner: "task" },
  team_session_manage: { mutating: true, appOnlyWrite: true, owner: "task" },
  team_avatar_upload: { mutating: true, appOnlyWrite: true, owner: "none" },
  team_avatar_select: { mutating: true, appOnlyWrite: true, owner: "none" },
  team_avatar_read: READ_POLICY,
  open_team_dashboard: READ_POLICY,
  open_team_global: READ_POLICY,
  open_team_thread: READ_POLICY,
  team_playbook_list: READ_POLICY,
  team_playbook_run: WRITE_POLICY,
  team_doctor: READ_POLICY,
  team_settings: READ_POLICY,
}

function assertTaskOwner(store: Store, taskId: string, context: RequestContext, mutating: boolean): void {
  const task = store.getTask(taskId)
  if (!task) {
    if (!mutating) return
    // HD-04 fail-closed: write paths must never silently pass an unknown/unindexed task.
    const archived = (store as { getArchivedTaskMeta?: (id: string) => { sessionId?: string } | undefined }).getArchivedTaskMeta?.(taskId)
    if (!archived) throw new Error(`任务归属校验失败：未找到任务 ${taskId}`)
    const archivedSession = typeof archived.sessionId === "string" ? archived.sessionId.trim() : ""
    if (!archivedSession) return
    const archivedCaller = typeof context.sessionId === "string" ? context.sessionId.trim() : ""
    if (!archivedCaller || archivedCaller !== archivedSession) {
      const reason = !archivedCaller
        ? "此任务归原宿主管理，请回原窗口操作"
        : "仅允许创建该任务的宿主会话执行"
      throw new Error(`任务归属校验失败：${reason}`)
    }
    return
  }
  const taskSession = typeof task.sessionId === "string" ? task.sessionId.trim() : ""
  if (!taskSession) return
  const callerSession = typeof context.sessionId === "string" ? context.sessionId.trim() : ""
  // D5/D7 分级 fail-closed：任务已绑定 sessionId 时，缺失或不匹配一律拒绝；Standalone 不得接管宿主任务。
  if (!callerSession || callerSession !== taskSession) {
    const reason = !callerSession
      ? "此任务归原宿主管理，请回原窗口操作"
      : "仅允许创建该任务的宿主会话执行"
    throw new Error(`任务归属校验失败：${reason}`)
  }
}

function policyTaskIds(owner: ToolOwnerScope, args: Record<string, unknown>, store: Store): string[] {
  if (owner === "task") return typeof args.taskId === "string" ? [args.taskId] : []
  if (owner === "batch") {
    if (!Array.isArray(args.items)) return []
    return args.items.flatMap((item) => (isRecord(item) && typeof item.taskId === "string" ? [item.taskId] : []))
  }
  if (owner === "wait") {
    if (Array.isArray(args.taskIds) && args.taskIds.length) {
      return args.taskIds.filter((id): id is string => typeof id === "string")
    }
    if (typeof args.runId === "string") return store.getRun(args.runId)?.taskIds ?? []
    return store.listTasks().slice(-1).map((task) => task.id)
  }
  return []
}

function assertToolPolicy(
  name: string,
  policy: ToolPolicy,
  args: Record<string, unknown>,
  context: RequestContext,
  deps: ToolDependencies,
  argNonce?: { present: boolean; value: string },
): void {
  if (policy.appOnlyWrite) {
    // 宿主若已剥离 _meta 时，UI 会把 nonce 放进参数 _appNonce；此时先校验宿主发来的
    // sessionNonce（若存在）再校验参数 nonce，二者需同时通过与 context 路径一致的严格校验。
    if (argNonce?.present) {
      const metaNonce = context.sessionNonce?.trim()
      if (metaNonce) {
        assertValidAppNonce(metaNonce, { strict: true, toolName: name })
      }
      assertValidAppNonce(argNonce.value, { strict: true, toolName: name })
    } else {
      assertValidAppNonce(context.sessionNonce, { strict: true, toolName: name })
    }
  }
  if (!policy.appOnlyWrite && Object.prototype.hasOwnProperty.call(args, "_appNonce")) {
    throw new Error(`${name} 包含不支持的字段: _appNonce`)
  }
  if (policy.mutating) {
    deps.store.assertWritable()
  }
  if (policy.owner === "snapshot") {
    const argSession = typeof args.sessionId === "string" ? args.sessionId.trim() : ""
    const contextSession = typeof context.sessionId === "string" ? context.sessionId.trim() : ""
    if (argSession && contextSession && argSession !== contextSession) {
      throw new Error(`${name} 跨会话校验失败：sessionId 与当前请求会话不一致`)
    }
    // 任务库是跨会话共享的全局存储；快照用于列表/会话切换，不能因历史任务
    // 属于其他会话就整体拒绝（否则只要有旧任务，UI 轮询就永久失败）。
    // 单任务读取与写操作仍由 assertTaskOwner 按任务归属校验。
    return
  }
  for (const taskId of policyTaskIds(policy.owner, args, deps.store)) {
    assertTaskOwner(deps.store, taskId, context, policy.mutating)
  }
}

export async function callTool(
  name: string,
  rawArgs: unknown,
  context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  try {
    const refreshStart = performance.now()
    await deps.store.refreshFromDisk()
    const refreshMs = performance.now() - refreshStart
    const rawObj = requireArgs(rawArgs)
    const policy = TOOL_POLICIES[name]
    if (!policy) return fail(`未知工具: ${name}`)
    // 宿主剥离 _meta 时，appOnly 写工具的运行期 nonce 会随参数 _appNonce 回传；
    // 提取后从参数对象浅拷贝中删除，避免污染 handler 的严格字段校验。
    let args = rawObj
    let argNonce: { present: boolean; value: string } | undefined
    if (policy.appOnlyWrite && Object.prototype.hasOwnProperty.call(rawObj, "_appNonce")) {
      const rawNonce = rawObj._appNonce
      argNonce = { present: true, value: typeof rawNonce === "string" ? rawNonce : "" }
      args = { ...rawObj }
      delete args._appNonce
    }
    assertToolPolicy(name, policy, args, context, deps, argNonce)
    const dispatched = await dispatchTool(name, args, context, deps, refreshMs)
    if (dispatched !== undefined) return dispatched
    const administered = await adminTool(name, args, context, deps)
    if (administered !== undefined) return administered
    return fail(`未知工具: ${name}`)
  } catch (error) {
    const message = formatError(error)
    const clean = oneLine(message, 2000)
    // 避免重复拼接工具名前缀：错误消息本身已带 `<name>:` 或 `<name> ` 时不再二次拼接。
    const prefixed = clean.startsWith(`${name}:`) || clean.startsWith(`${name} `) ? clean : `${name}: ${clean}`
    if (error instanceof AvatarValidationError) {
      return {
        isError: true,
        content: [{ type: "text", text: prefixed }],
        structuredContent: { status: error.status, message },
      }
    }
    return fail(prefixed)
  }
}

export function resourcesListResult(): Record<string, unknown> {
  return {
    resources: [uiResourceListEntry()],
    resourceTemplates: [
      {
        uriTemplate: `${AVATAR_RESOURCE_PREFIX}{fileName}`,
        name: "CLI 自定义头像",
        title: "自定义头像（受控静态）",
        description: "读取已通过校验的自定义头像文件；响应带 nosniff 与 sandbox CSP。",
        mimeType: "image/png",
      },
      {
        uriTemplate: catAssetResourceUri("{providerId}"),
        name: "CLI 自定义动物素材",
        title: "动物素材（按需读取）",
        description: "按需读取已上传的 provider 动物素材，避免在快照中内联 base64。",
        mimeType: "image/png",
      },
    ],
  }
}

export async function resourcesReadResult(
  uri: string,
  paths?: ServerPaths,
  store?: Store,
): Promise<Record<string, unknown>> {
  if (uri.startsWith(AVATAR_RESOURCE_PREFIX)) {
    const fileName = parseAvatarResourceUri(uri)
    if (!fileName) throw new AvatarValidationError("头像文件名无效", 400)
    if (!paths) throw new Error("头像读取需要服务端路径")
    const file = await readAvatarFile(paths, fileName)
    return {
      contents: [
        {
          uri: file.url,
          mimeType: file.mime,
          blob: file.bytes.toString("base64"),
          _meta: { headers: file.headers },
        },
      ],
    }
  }
  if (uri.startsWith(CAT_ASSET_RESOURCE_PREFIX)) {
    const providerId = parseCatAssetResourceUri(uri)
    if (!providerId) throw new Error("素材 providerId 无效")
    if (!store) throw new Error("素材读取需要 Store 实例")
    const asset = await readCatAssetResource(store, providerId)
    if (!asset) throw new Error(`未找到 ${providerId} 的动物素材`)
    return {
      contents: [
        {
          uri,
          mimeType: asset.mime,
          blob: asset.bytes.toString("base64"),
        },
      ],
    }
  }
  return await readUiResource(uri)
}

export { UI_MIME_TYPE, UI_RESOURCE_URI, publicTask, isRecord, toolDefinitions }
