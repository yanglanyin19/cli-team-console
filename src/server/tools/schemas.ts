import { readFileSync } from "node:fs"
import path from "node:path"
import { distDir } from "../paths.js"
import { UI_RESOURCE_URI } from "../ui.js"
import { isRecord } from "../util.js"
import type { JsonSchema, ToolDefinition } from "./shared.js"

type Props = Record<string, JsonSchema>

const S: JsonSchema = { type: "string" }
const B: JsonSchema = { type: "boolean" }
const E = { type: "object", properties: {}, additionalProperties: false }
const SA = { type: "array", items: S }
const E_MODE: JsonSchema = { type: "string", enum: ["read", "edit"] }
const E_EXEC: JsonSchema = { type: "string", enum: ["serial", "parallel", "standalone"] }
const E_ALLOW: JsonSchema = { type: "string", enum: ["allow", "deny"] }

const str = (maxLength?: number, description?: string): JsonSchema => ({
  type: "string",
  ...(maxLength ? { maxLength } : {}),
  ...(description ? { description } : {}),
})
const int = (minimum: number, maximum?: number, description?: string): JsonSchema => ({
  type: "integer",
  minimum,
  ...(maximum !== undefined ? { maximum } : {}),
  ...(description ? { description } : {}),
})
const arr = (maxItems: number, description?: string): JsonSchema => ({ type: "array", items: S, maxItems, ...(description ? { description } : {}) })
const obj = (properties: Props, required?: string[]): JsonSchema => ({
  type: "object",
  properties,
  ...(required ? { required } : {}),
  additionalProperties: false,
})

const RO = { readOnlyHint: true, openWorldHint: false }
const W = { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
const WD = { readOnlyHint: false, destructiveHint: true, idempotentHint: false }
const ADD = { readOnlyHint: false, destructiveHint: false, idempotentHint: true }
const RO_OPEN = { readOnlyHint: true, openWorldHint: true }
const INSTALL = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
const REM = { readOnlyHint: false, destructiveHint: true, idempotentHint: true }

const appOnlyMeta = { ui: { visibility: ["app"] } }
const appOnlyWriteMeta = { ui: { visibility: ["app"] }, appOnlyWrite: true }

let cachedEntryIcons: Array<{ src: string; mimeType: string; theme: "light" | "dark" }> | null = null

function entryIcons(): Array<{ src: string; mimeType: string; theme: "light" | "dark" }> {
  if (cachedEntryIcons) return cachedEntryIcons
  const icons: Array<{ src: string; mimeType: string; theme: "light" | "dark" }> = []
  for (const theme of ["light", "dark"] as const) {
    try {
      const bytes = readFileSync(path.join(distDir(), "assets", "icons", `entry-${theme}.svg`))
      icons.push({ src: `data:image/svg+xml;base64,${bytes.toString("base64")}`, mimeType: "image/svg+xml", theme })
    } catch {
      // Icons are optional in an incomplete source tree.
    }
  }
  if (icons.length > 0) cachedEntryIcons = icons
  return icons
}

const UI_TITLE = "CLI 团队控制台"

function uiMeta(entrypoint: "global" | "thread" | "settings" | null, fullscreenTool = false): Record<string, unknown> {
  if (entrypoint) {
    const meta: Record<string, unknown> = {
      ui: { resourceUri: UI_RESOURCE_URI, visibility: ["app"] },
      "qoder/ui": { entrypoints: [{ type: entrypoint }] },
    }
    if (entrypoint === "global") meta["com.google.antigravity/ui"] = { entrypoints: [{ type: "global", title: UI_TITLE }] }
    else if (entrypoint === "thread") meta["com.google.antigravity/ui"] = { entrypoints: [{ type: "aux_pane", title: UI_TITLE }] }
    return meta
  }
  return fullscreenTool ? { ui: { resourceUri: UI_RESOURCE_URI, visibility: ["app", "model"] } } : appOnlyMeta
}

export function toolDefinitions(): ToolDefinition[] {
  const tools: ToolDefinition[] = [
    {
      name: "team_snapshot",
      title: "快照",
      description: "会话快照；includeCrossSession 含跨会话。",
      inputSchema: obj({
        refreshHealth: { type: "boolean", },
        sessionId: str(200),
        includeCrossSession: { type: "boolean", },
        sinceRevision: int(0),
        sinceEpoch: str(120),
        incremental: { type: "boolean", },
        eventLimit: int(1, 200),
      }),
      annotations: RO,
      _meta: {},
    },
    {
      name: "team_task_detail",
      title: "详情",
      description: "任务分页；takeoverPreview 预览接盘",
      inputSchema: obj({
        taskId: S,
        eventLimit: int(1, 2000),
        eventOffset: int(0),
        resultOffset: int(0),
        resultLimit: int(1024, 524288),
        fullResult: B,
        takeoverPreview: B,
        takeoverProviderId: str(undefined, "接盘目标"),
      }, ["taskId"]),
      annotations: RO,
      _meta: {},
    },
    {
      name: "team_wait",
      title: "等待",
      description: "等待任务/run 终态或超时。",
      inputSchema: obj({
        taskIds: { type: "array", items: S, maxItems: 12 },
        runId: S,
        timeoutMs: int(1000, 120000),
        waitFor: { type: "string", enum: ["all", "any"] },
        sinceSeq: { type: "object", additionalProperties: { type: "integer" } },
      }),
      annotations: RO,
      _meta: {},
    },
    {
      name: "team_delegate",
      title: "派发",
      description: "派发任务；同目录写串行；支持依赖编排。",
      inputSchema: obj({
        title: str(200),
        executionMode: E_EXEC,
        tasks: {
          type: "array",
          minItems: 1,
          maxItems: 12,
          items: obj({
            providerId: str(undefined, "providerId/auto"),
            memberId: str(undefined, "成员id"),
            title: str(200),
            prompt: str(undefined, "任务要求"),
            mode: E_MODE,
            model: S,
            skillIds: arr(16),
            skillPaths: arr(16),
            cwd: S,
            executionMode: E_EXEC,
            dependsOnIndexes: { type: "array", items: { type: "integer", minimum: 0 }, maxItems: 12 },
            dependsOnTaskIds: arr(12),
            scopePaths: arr(32),
            reasoningEffort: S,
            contextWindow: S,
            origin: { type: "string", enum: ["delegate", "chat"] },
          }, ["providerId", "title", "prompt"]),
        },
      }, ["tasks"]),
      annotations: W,
      _meta: {},
    },
    {
      name: "team_send",
      title: "追加",
      description: "向终态任务追加指令续会话，可选 providerId 原地切换 CLI。",
      inputSchema: obj({
        taskId: S,
        prompt: S,
        providerId: { type: "string" },
        model: S,
        reasoningEffort: S,
        contextWindow: S,
        skillIds: arr(16),
        mode: E_MODE,
      }, ["taskId", "prompt"]),
      annotations: W,
      _meta: {},
    },
    {
      name: "team_watchdog_decision",
      title: "看门狗",
      description: "仅用户：看门狗继续/延长/终止。",
      inputSchema: obj({
        taskId: S,
        action: { type: "string", enum: ["continue", "extend", "terminate"] },
        extendMs: int(1000, 3600000),
      }, ["taskId", "action"]),
      annotations: WD,
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_task_retry",
      title: "重试",
      description: "仅 UI：失败任务原地重排。",
      inputSchema: obj({ taskId: S, reason: str(500) }, ["taskId"]),
      annotations: W,
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_task_takeover",
      title: "接盘",
      description: "仅 UI：换另一已启用 CLI 接盘。",
      inputSchema: obj({ taskId: S, providerId: S, reason: str(500), contextDigest: str(128, "防TOCTOU") }, ["taskId", "providerId"]),
      annotations: W,
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_approve",
      title: "授权",
      description: "仅 UI：回传允许/拒绝授权。",
      inputSchema: obj({
        taskId: S,
        approvalId: S,
        decision: E_ALLOW,
        note: str(500),
        command: str(4000, "改后命令"),
      }, ["taskId", "decision"]),
      annotations: WD,
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_approve_batch",
      title: "批审",
      description: "仅 UI：按摘要批量审批，先审计。",
      inputSchema: obj({
        decision: E_ALLOW,
        batchDigest: str(64),
        note: str(500),
        items: {
          type: "array",
          minItems: 1,
          maxItems: 32,
          items: obj({ taskId: S, approvalId: S, command: str(4000) }, ["taskId", "approvalId"]),
        },
      }, ["decision", "batchDigest", "items"]),
      annotations: WD,
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_host_review_approval",
      title: "一审",
      description: "宿主一审：allow/deny/escalate",
      inputSchema: obj({
        taskId: S,
        approvalId: S,
        action: { type: "string", enum: ["allow", "deny", "escalate"] },
        hostAssessment: str(1000, "风险研判"),
        note: str(500),
      }, ["taskId", "action", "hostAssessment"]),
      annotations: WD,
      _meta: {},
    },
    {
      name: "team_cancel",
      title: "取消",
      description: "取消任务并终止进程树。",
      inputSchema: obj({ taskId: S, reason: str(500) }, ["taskId"]),
      annotations: REM,
      _meta: {},
    },
    {
      name: "team_provider_probe",
      title: "探测",
      description: "探测版本/认证/用量与更新",
      inputSchema: obj({ providerId: S, checkUpdate: B, allProviders: B }),
      annotations: RO_OPEN,
      _meta: {},
    },
    {
      name: "team_provider_models",
      title: "模型",
      description: "只读模型列表，不含凭证。",
      inputSchema: obj({ providerId: S, force: { type: "boolean", }, cachedOnly: { type: "boolean", } }),
      annotations: RO,
      _meta: {},
    },
    {
      name: "team_provider_install",
      title: "安装",
      description: "仅 UI：安装 CLI，输出见 installJobs。",
      inputSchema: obj({ providerId: S }, ["providerId"]),
      annotations: INSTALL,
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_provider_update",
      title: "更新",
      description: "仅 UI：更新 CLI，输出见 installJobs。",
      inputSchema: obj({ providerId: S }, ["providerId"]),
      annotations: INSTALL,
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_provider_check_updates",
      title: "查更新",
      description: "[已弃用，用 team_provider_probe(checkUpdate=true)]",
      inputSchema: obj({ providerIds: arr(40) }),
      annotations: RO_OPEN,
      _meta: {},
    },
    {
      name: "team_provider_add",
      title: "添加",
      description: "仅 UI：添加可选 CLI。",
      inputSchema: obj({ providerId: S }, ["providerId"]),
      annotations: ADD,
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_provider_remove",
      title: "移除",
      description: "仅 UI：移除可选 CLI。",
      inputSchema: obj({ providerId: S }, ["providerId"]),
      annotations: REM,
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_config_get",
      title: "读配置",
      description: "[已弃用，用 team_snapshot]",
      inputSchema: E,
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: appOnlyMeta,
    },
    {
      name: "team_config_set",
      title: "改配置",
      description: "仅 UI：补丁更新 TeamConfig。",
      inputSchema: obj({ patch: { type: "object" } }, ["patch"]),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_skill_catalog",
      title: "技能",
      description: "列出内置与信任目录技能。",
      inputSchema: E,
      annotations: RO,
      _meta: {},
    },
    {
      name: "team_chat_resources",
      title: "资源",
      description: "只读技能/MCP 清单（仅 App）。",
      inputSchema: obj({ providerId: S }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: appOnlyMeta,
    },
    {
      name: "team_chat_close",
      title: "关会话",
      description: "关闭对话热会话与缓存（仅 App）。",
      inputSchema: obj({ taskId: S }, ["taskId"]),
      annotations: ADD,
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_asset_upload",
      title: "素材",
      description: "[已弃用，用 team_avatar_upload] 上传 PNG/WebP(≤2MB)。",
      inputSchema: obj({
        kind: { type: "string", enum: ["cat"] },
        providerId: S,
        dataBase64: str(2_900_000),
        fileName: str(200),
      }, ["kind", "providerId", "dataBase64"]),
      annotations: W,
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_avatar_upload",
      title: "传头像",
      description: "仅 UI：上传头像(≤2MB)。",
      inputSchema: obj({ providerId: S, dataBase64: str(2_900_000), fileName: str(200), mime: str(100) }, ["providerId", "dataBase64"]),
      annotations: W,
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_avatar_select",
      title: "选头像",
      description: "仅 UI：选内置头像。",
      inputSchema: obj({ providerId: S, builtinId: S }, ["providerId"]),
      annotations: ADD,
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_avatar_read",
      title: "读头像",
      description: "[已弃用，用 ui://.../avatar 资源] 读头像。",
      inputSchema: obj({ providerId: S }, ["providerId"]),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: appOnlyMeta,
    },
    {
      name: "open_team_dashboard",
      title: "大屏",
      description: "打开控制台独立大屏。",
      inputSchema: E,
      annotations: RO,
      _meta: uiMeta(null, true),
    },
    {
      name: "open_team_global",
      title: "控制台",
      description: "侧边栏打开全局控制台。",
      inputSchema: E,
      annotations: RO,
      icons: entryIcons(),
      _meta: uiMeta("global"),
    },
    {
      name: "open_team_thread",
      title: "会话团队",
      description: "会话右侧打开团队控制台。",
      inputSchema: E,
      annotations: RO,
      icons: entryIcons(),
      _meta: uiMeta("thread"),
    },
    {
      name: "team_playbook_list",
      title: "模板",
      description: "列出内置 Playbook 模板。",
      inputSchema: E,
      annotations: RO,
      _meta: {},
    },
    {
      name: "team_playbook_run",
      title: "跑模板",
      description: "按模板装配 DAG 派发。",
      inputSchema: obj({
        playbookId: { type: "string", enum: ["code-review-panel", "plan-pk", "pipeline"] },
        prompt: S,
        cwd: S,
        providerIds: SA,
        title: S,
      }, ["playbookId", "prompt"]),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: {},
    },
    {
      name: "team_doctor",
      title: "诊断",
      description: "环境诊断，返回脱敏报告。",
      inputSchema: obj({ providerId: S }),
      annotations: RO,
      _meta: {},
    },
    {
      name: "team_settings",
      title: "设置",
      description: "打开设置页并返回快照。",
      inputSchema: E,
      annotations: RO,
      icons: entryIcons(),
      _meta: uiMeta("settings"),
    },
    {
      name: "team_conductor_meeting",
      title: "会议",
      description: "多 CLI 会诊/圆桌；支持单成员临时参数覆写，上游失败默认缺席继续。",
      inputSchema: obj({
        topic: { ...str(4000), minLength: 1 },
        conductorProviderId: str(80),
        workerProviderIds: {
          type: "array",
          minItems: 1,
          maxItems: 8,
          items: {
            anyOf: [
              str(80),
              obj({ providerId: str(80), model: str(200), reasoningEffort: str(80), contextWindow: str(40) }, ["providerId"]),
            ],
          },
        },
        workerOverrides: {
          type: "object",
          additionalProperties: obj({ model: str(200), reasoningEffort: str(80), contextWindow: str(40) }),
        },
        mode: { type: "string", enum: ["parallel", "roundtable"] },
        cwd: str(1024),
        readOnly: B,
      }, ["topic", "workerProviderIds"]),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: appOnlyWriteMeta,
    },
  ]
  // 控制台 UI 在宿主剥离 _meta 时回退携带 _appNonce；对所有 appOnlyWrite 工具注入可选参数。
  for (const tool of tools) {
    if (tool._meta?.appOnlyWrite !== true) continue
    const schema = tool.inputSchema
    const properties = isRecord(schema.properties) ? schema.properties : {}
    tool.inputSchema = { ...schema, properties: { ...properties, _appNonce: str(128) } }
  }
  return tools
}
