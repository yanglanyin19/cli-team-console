import { readFileSync } from "node:fs"
import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import type {
  DelegateInput,
  DelegateTaskInput,
  ProviderHealth,
  ProviderModels,
  TaskEvent,
  TaskExecutionMode,
  TeamSnapshot,
  TeamTask,
} from "../shared/types.js"
import { buildSnapshotAssets, uploadAsset } from "./assets.js"
import {
  avatarCustomUploadEnabled,
  buildSnapshotAvatars,
  readAvatarFile,
  selectBuiltinAvatar,
  uploadProviderAvatar,
} from "./avatars.js"
import { AVATAR_RESOURCE_PREFIX, AvatarValidationError, parseAvatarResourceUri } from "../shared/avatars.js"
import { providerFromCatalog } from "./config.js"
import { buildFlowDiagnostics } from "../shared/flow-projection.js"
import { featureFlags } from "./features.js"
import type { HealthService } from "./health.js"
import { assertNoOwnershipWrite, type MeetingManager } from "./meetings.js"
import { isLeaseLive, leaseBlocksOthers, leaseHolderState, readLease } from "./meeting-lease.js"
import { discoverProviderModels } from "./models.js"
import { distDir, serverPaths, type ServerPaths } from "./paths.js"
import { serverIdentity } from "./process-identity.js"
import { providerCatalogEntry } from "../shared/providers.js"
import { invalidateSkillCatalogCache, skillCatalogEntries } from "./skills.js"
import { publicTask, type Store } from "./store.js"
import type { RequestContext, TaskManager, DelegateResult } from "./tasks.js"
import { taskSummary } from "./tasks.js"
import { readUiResource, uiResourceListEntry, UI_RESOURCE_URI, UI_MIME_TYPE } from "./ui.js"
import {
  assertId,
  assertPlainText,
  formatError,
  isRecord,
  isValidId,
  oneLine,
  truncateBytes,
} from "./util.js"

export interface ToolCallResult {
  content: Array<{ type: "text"; text: string }>
  structuredContent?: Record<string, unknown>
  isError?: boolean
}

export interface ToolDependencies {
  store: Store
  tasks: TaskManager
  health: HealthService
  meetings: MeetingManager
}

type JsonSchema = Record<string, unknown>

interface ToolAnnotations {
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export interface ToolDefinition {
  name: string
  title: string
  description: string
  inputSchema: JsonSchema
  annotations: ToolAnnotations
  icons?: Array<{ src: string; mimeType: string; theme?: "light" | "dark" }>
  _meta: Record<string, unknown>
}

const emptySchema: JsonSchema = { type: "object", properties: {}, additionalProperties: false }

const appOnlyMeta = { ui: { visibility: ["app"] } }

let cachedEntryIcons: Array<{ src: string; mimeType: string; theme: "light" | "dark" }> | null = null

function entryIcons(): Array<{ src: string; mimeType: string; theme: "light" | "dark" }> {
  if (cachedEntryIcons) return cachedEntryIcons
  const icons: Array<{ src: string; mimeType: string; theme: "light" | "dark" }> = []
  for (const theme of ["light", "dark"] as const) {
    try {
      const bytes = readFileSync(path.join(distDir(), "assets", "icons", `entry-${theme}.svg`))
      icons.push({ src: `data:image/svg+xml;base64,${bytes.toString("base64")}`, mimeType: "image/svg+xml", theme })
    } catch {
      // Icons are optional while running from an incomplete source tree.
    }
  }
  if (icons.length > 0) cachedEntryIcons = icons
  return icons
}

function uiMeta(entrypoint: "global" | "thread" | "settings" | null, fullscreenTool = false): Record<string, unknown> {
  if (entrypoint) {
    const meta: Record<string, unknown> = {
      ui: { resourceUri: UI_RESOURCE_URI, visibility: ["app"] },
      "qoder/ui": { entrypoints: [{ type: entrypoint }] },
    }
    if (entrypoint === "global") {
      meta["com.google.antigravity/ui"] = { entrypoints: [{ type: "global", title: "CLI 团队控制台" }] }
    } else if (entrypoint === "thread") {
      meta["com.google.antigravity/ui"] = { entrypoints: [{ type: "aux_pane", title: "CLI 团队控制台" }] }
    }
    return meta
  }
  if (fullscreenTool) return { ui: { resourceUri: UI_RESOURCE_URI, visibility: ["app", "model"] } }
  return appOnlyMeta
}

export function toolDefinitions(): ToolDefinition[] {
  return [
    {
      name: "team_snapshot",
      title: "团队快照",
      description:
        "读取 CLI 团队当前快照：配置、任务与 run、provider 健康状态、技能目录和自定义素材。开始编排前先调用；默认不触发网络检查。App 可传当前 sessionId 以标记会话。",
      inputSchema: {
        type: "object",
        properties: {
          refreshHealth: { type: "boolean", description: "为 true 时并行探测 provider 版本与认证状态（只读命令）。" },
          sessionId: { type: "string", maxLength: 200, description: "App 传入当前宿主会话 ID，用于仅返回该会话任务。" },
          sinceRevision: { type: "integer", minimum: 0, description: "App 传入上次已知 revision；若服务端状态未变更，仅返回 unchanged=true 与当前 revision。" },
          eventLimit: { type: "integer", minimum: 1, maximum: 200, description: "每个任务在快照中保留的尾部事件条数，默认 80（轮询可传更小值）。" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: {},
    },
    {
      name: "team_task_detail",
      title: "任务详情",
      description: "读取单个任务的完整状态、会话 ID、注入技能与有界事件日志（最多 2000 条）。",
      inputSchema: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          eventLimit: { type: "integer", minimum: 1, maximum: 2000, description: "最近事件条数，默认 200。" },
        },
        required: ["taskId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: {},
    },
    {
      name: "team_wait",
      title: "等待任务",
      description: "等待指定任务或整个 run 进入终态（或超时）。返回真实状态与新事件，不虚构百分比。",
      inputSchema: {
        type: "object",
        properties: {
          taskIds: { type: "array", items: { type: "string" }, maxItems: 12 },
          runId: { type: "string" },
          timeoutMs: { type: "integer", minimum: 1000, maximum: 120000, description: "默认 60000。" },
          waitFor: { type: "string", enum: ["all", "any"], description: "默认 all。" },
          sinceSeq: {
            type: "object",
            additionalProperties: { type: "integer" },
            description: "按 taskId 返回大于该序号的新事件。",
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: {},
    },
    {
      name: "team_delegate",
      title: "派发任务",
      description:
        "把任务派发给本机已启用的编程 CLI。每个任务需 providerId、title、prompt；可指定 mode、model、skillIds、skillPaths、cwd、worktree。写任务默认创建独立 Git worktree，不自动提交或合并。可选 executionMode：serial 按数组顺序链式依赖并串行执行，parallel 无依赖并发，standalone（默认）独立派发；可用 dependsOnIndexes（同批索引）或 dependsOnTaskIds（已有任务）声明显式依赖，依赖成环会被拒绝。",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string", maxLength: 200, description: "本次 run 标题。" },
          executionMode: {
            type: "string",
            enum: ["serial", "parallel", "standalone"],
            description: "本批默认执行模式；默认 standalone（各自独立派发）。",
          },
          tasks: {
            type: "array",
            minItems: 1,
            maxItems: 12,
            items: {
              type: "object",
              properties: {
                providerId: { type: "string", description: "claude/codex/codebuddy/qwen/kimi/stepcode/opencode 及已添加的可选 id 或 auto。" },
                memberId: { type: "string", description: "可选团队成员 id；派发时解析为该成员的 providerId 并把成员快照冻结到任务。角色/能力/默认技能只是推荐，不会扩大工具审批或沙箱权限。" },
                title: { type: "string", maxLength: 200 },
                prompt: { type: "string", description: "完整任务提示词，含验收标准与验证方式。" },
                mode: { type: "string", enum: ["read", "edit"], description: "默认 read。" },
                model: { type: "string", description: "可选单次模型；显式提供时优先于设置页模型。" },
                skillIds: { type: "array", items: { type: "string" }, maxItems: 16 },
                skillPaths: { type: "array", items: { type: "string" }, maxItems: 16 },
                cwd: { type: "string" },
                worktree: { type: "boolean", description: "写任务默认 true；false 时在 cwd 串行执行。" },
                executionMode: {
                  type: "string",
                  enum: ["serial", "parallel", "standalone"],
                  description: "覆盖本批执行模式；serial 无显式依赖时自动依赖同批上一个任务。",
                },
                dependsOnIndexes: {
                  type: "array",
                  items: { type: "integer", minimum: 0 },
                  maxItems: 12,
                  description: "同批上游任务的索引（0 起）；不能指向自身。",
                },
                dependsOnTaskIds: {
                  type: "array",
                  items: { type: "string" },
                  maxItems: 12,
                  description: "已存在的上游任务 ID。",
                },
              },
              required: ["providerId", "title", "prompt"],
              additionalProperties: false,
            },
          },
        },
        required: ["tasks"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      _meta: {},
    },
    {
      name: "team_send",
      title: "追加指令",
      description: "向已完成或失败的任务追加指令，继续同一逻辑会话。优先使用 CLI 原生 resume，否则用上下文续接并如实标记。",
      inputSchema: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          prompt: { type: "string" },
        },
        required: ["taskId", "prompt"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      _meta: {},
    },
    {
      name: "team_approve",
      title: "回传授权",
      description:
        "把用户在控制台中的允许/拒绝决定写回正在等待授权的 CLI 标准输入。仅在 CLI 已显示授权提示且进程保持 stdin 时可用，不绕过 CLI 权限。",
      inputSchema: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          decision: { type: "string", enum: ["allow", "deny"] },
          note: { type: "string", maxLength: 500 },
          command: { type: "string", maxLength: 4000, description: "可选：修改后的命令；仅对支持命令输入的 CLI 生效。" },
        },
        required: ["taskId", "decision"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      _meta: appOnlyMeta,
    },
    {
      name: "team_cancel",
      title: "取消任务",
      description: "取消排队或运行中的任务；运行中任务会终止整个进程树。不会删除已保留的 worktree。",
      inputSchema: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          reason: { type: "string", maxLength: 500 },
        },
        required: ["taskId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      _meta: {},
    },
    {
      name: "team_provider_probe",
      title: "探测 CLI",
      description:
        "检测 provider 的可执行文件、版本、认证状态和本地用量。checkUpdate=true 时只执行配置的只读检查命令，不自动安装或更新。",
      inputSchema: {
        type: "object",
        properties: {
          providerId: { type: "string" },
          checkUpdate: { type: "boolean" },
          allProviders: { type: "boolean", description: "默认 true（未指定 providerId 时）。" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
      _meta: {},
    },
    {
      name: "team_provider_models",
      title: "读取 CLI 模型",
      description: "优先读取模型缓存、用户配置、厂商缓存与内置模型目录，并支持按需或强制刷新 CLI 实时模型列表；不读取或返回 API Key、Token、请求地址等配置值。",
      inputSchema: {
        type: "object",
        properties: {
          providerId: { type: "string", description: "省略时读取全部 provider。" },
          force: { type: "boolean", description: "为 true 时跳过缓存与冷却，强制执行实时 CLI 模型命令。" },
          cachedOnly: { type: "boolean", description: "为 true 时仅返回缓存与本地配置，不启动子进程。" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: appOnlyMeta,
    },
    {
      name: "team_provider_install",
      title: "安装 CLI",
      description: "启动该 provider 配置的安装命令，返回安装任务；流式输出通过 team_snapshot.installJobs 返回。由 App 页面在用户单击“一键安装”后调用；Server 不会自动重试。",
      inputSchema: {
        type: "object",
        properties: { providerId: { type: "string" } },
        required: ["providerId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      _meta: appOnlyMeta,
    },
    {
      name: "team_provider_update",
      title: "更新 CLI",
      description: "启动该 provider 配置的更新命令，返回更新任务；流式输出通过 team_snapshot.installJobs 返回。由 App 页面在用户单击“一键更新”后调用；Server 不会自动重试。",
      inputSchema: {
        type: "object",
        properties: { providerId: { type: "string" } },
        required: ["providerId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      _meta: appOnlyMeta,
    },
    {
      name: "team_provider_check_updates",
      title: "检查 CLI 更新",
      description: "对已启用 provider 执行只读的版本检查，比较本地版本与 npm registry、GitHub Releases、PyPI 或官方版本源；离线或查询失败时返回降级状态，不阻断使用。",
      inputSchema: {
        type: "object",
        properties: {
          providerIds: {
            type: "array",
            items: { type: "string" },
            maxItems: 40,
            description: "省略时检查全部已启用 provider。",
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
      _meta: appOnlyMeta,
    },
    {
      name: "team_provider_add",
      title: "添加可选 CLI",
      description: "从内置可选 CLI 目录添加一个工具到当前配置。仅 App 页面使用。",
      inputSchema: {
        type: "object",
        properties: { providerId: { type: "string" } },
        required: ["providerId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      _meta: appOnlyMeta,
    },
    {
      name: "team_provider_remove",
      title: "移除可选 CLI",
      description: "从当前配置移除一个可选 CLI；常规列表中的内置 CLI 不可移除。仅 App 页面使用。",
      inputSchema: {
        type: "object",
        properties: { providerId: { type: "string" } },
        required: ["providerId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      _meta: appOnlyMeta,
    },
    {
      name: "team_config_get",
      title: "读取配置",
      description: "读取完整 TeamConfig（App 页面使用；模型可改用 team_snapshot）。",
      inputSchema: emptySchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: appOnlyMeta,
    },
    {
      name: "team_config_set",
      title: "更新配置",
      description: "按补丁更新配置：selectionMode、maxParallel、defaultView、dialogLayout、trustedSkillDirectories、appearance、providers。App 页面使用。",
      inputSchema: {
        type: "object",
        properties: {
          patch: { type: "object", description: "仅包含变更字段的配置补丁。" },
        },
        required: ["patch"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: appOnlyMeta,
    },
    {
      name: "team_skill_catalog",
      title: "技能目录",
      description: "列出内置四技能与 trustedSkillDirectories 中可用的技能。",
      inputSchema: emptySchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: {},
    },
    {
      name: "team_asset_upload",
      title: "上传素材",
      description: "上传 PNG/WebP（magic bytes 校验，≤2MB）作为 provider 动物素材，保存到插件数据目录并更新 appearance。App 页面使用。",
      inputSchema: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["cat"] },
          providerId: { type: "string", description: "要替换素材的 provider。" },
          dataBase64: { type: "string", maxLength: 2_900_000, description: "纯 base64 或 data URL。" },
          fileName: { type: "string", maxLength: 200 },
        },
        required: ["kind", "providerId", "dataBase64"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      _meta: appOnlyMeta,
    },
    {
      name: "team_avatar_upload",
      title: "上传自定义头像",
      description:
        "为单个 CLI 上传自定义头像（PNG/JPEG/WebP，或通过严格白名单校验的静态 SVG）。服务端强制重命名为 <providerId>_<sha256前16位>.<ext>，原子写入并清理该 CLI 的旧头像；文件不超过 2MB，光栅图不超过 1024×1024，SVG 不超过 256KB。插件不内置任何厂商 Logo，上传图片的版权与合规由用户自行负责。App 页面使用。",
      inputSchema: {
        type: "object",
        properties: {
          providerId: { type: "string", description: "要更换头像的 provider。" },
          dataBase64: { type: "string", maxLength: 2_900_000, description: "纯 base64 或 data URL。" },
          fileName: { type: "string", maxLength: 200, description: "原始文件名；仅用于交叉校验扩展名。" },
          mime: { type: "string", maxLength: 100, description: "可选的声明 MIME，必须与实际内容一致。" },
        },
        required: ["providerId", "dataBase64"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      _meta: appOnlyMeta,
    },
    {
      name: "team_avatar_select",
      title: "选择内置动物头像",
      description:
        "把某个 CLI 的头像切换为指定的内置动物形象；省略 builtinId 时恢复该 CLI 的默认内置动物形象，并删除其自定义头像文件。App 页面使用。",
      inputSchema: {
        type: "object",
        properties: {
          providerId: { type: "string" },
          builtinId: { type: "string", description: "内置动物形象 id；省略表示恢复默认。" },
        },
        required: ["providerId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      _meta: appOnlyMeta,
    },
    {
      name: "team_avatar_read",
      title: "读取自定义头像",
      description:
        "受控读取某个 CLI 已保存的自定义头像，返回 base64 与安全响应头；文件缺失、损坏或校验失败时返回错误，由前端回退到内置动物形象。App 页面使用。",
      inputSchema: {
        type: "object",
        properties: { providerId: { type: "string" } },
        required: ["providerId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: appOnlyMeta,
    },
    {
      name: "team_meeting_create",
      title: "创建会议",
      description:
        "创建一个多 CLI 会议：设定主题、参与者（数组顺序即发言顺序，未列出的 CLI 不参会）、轮数与总结者，可选主席，并必须显式提供 cwd（纪要目录）。未提供 cwd 时返回 needsInput，需先调用 team_meeting_workspace 预览并与用户确认后携带 cwd 重试。会议只讨论，禁止 CLI 调用工具/读文件；会议顺序表不携带任何任务归属字段。App 页面使用。",
      inputSchema: {
        type: "object",
        properties: {
          topic: { type: "string", maxLength: 2000 },
          participantIds: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 6, description: "发言顺序即数组顺序；未列出的 CLI 不参会。" },
          rounds: { type: "integer", minimum: 1, maximum: 6, description: "默认 2。" },
          summarizerProviderId: { type: "string", description: "默认第一个参与者。" },
          chairProviderId: { type: "string", description: "可选主席；必须是参与者之一。" },
          orderVersion: { type: "integer", minimum: 1, description: "可选的顺序版本号（乐观锁），默认 1。" },
          cwd: { type: "string", description: "纪要落盘的工作空间目录；必须显式提供。未提供时返回 needsInput，需先调用 team_meeting_workspace 预览并与用户确认。" },
        },
        required: ["topic", "participantIds", "cwd"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      _meta: appOnlyMeta,
    },
    {
      name: "team_meeting_workspace",
      title: "会议纪要目录",
      description: "返回当前将用于写入会议纪要的目录与来源（显式 cwd / MCP roots / 插件数据目录兜底）。App 页面用于表单预览。",
      inputSchema: emptySchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: appOnlyMeta,
    },
    {
      name: "team_meeting_diagnostics",
      title: "会议跨进程诊断",
      description:
        "只读诊断：返回本 Server 进程身份、当前会议租约（含持有者状态）以及每个会议的来源、是否在磁盘上、revision 与状态。绝不写盘、绝不改内存状态。App 页面使用。",
      inputSchema: emptySchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: appOnlyMeta,
    },
    {
      name: "team_meeting_stop",
      title: "停止会议",
      description: "立即终止进行中的会议：终止当前发言子进程，状态置 stopped，已产生的发言完整保留。App 页面使用。",
      inputSchema: {
        type: "object",
        properties: { meetingId: { type: "string" }, reason: { type: "string", maxLength: 500 } },
        required: ["meetingId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      _meta: appOnlyMeta,
    },
    {
      name: "team_meeting_detail",
      title: "会议详情",
      description: "读取单个会议的完整发言记录、纪要与状态，用于回看。",
      inputSchema: {
        type: "object",
        properties: { meetingId: { type: "string" } },
        required: ["meetingId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: {},
    },
    {
      name: "team_meeting_list",
      title: "会议历史",
      description: "列出会议历史（主题、状态、轮数、发言数、是否有纪要）。",
      inputSchema: emptySchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: {},
    },
    {
      name: "team_meeting_human_decision",
      title: "会议裁决人工确认/覆写",
      description:
        "对已结束会议的治理裁决做人工确认（approved）或人工覆写（override）。只写会议自身的裁决与人工确认记录，绝不写任务、配置或归属；主席治理开关关闭时拒绝，历史治理字段保持只读。App 页面使用。",
      inputSchema: {
        type: "object",
        properties: {
          meetingId: { type: "string" },
          action: { type: "string", enum: ["approved", "override"], description: "approved=确认现有裁决；override=用人工内容替换最终裁决。" },
          note: { type: "string", maxLength: 1000, description: "人工确认/覆写说明。" },
          adoptedPoints: { type: "array", items: { type: "string" }, maxItems: 12, description: "仅 override：人工采纳要点。" },
          rejectedDissents: {
            type: "array",
            maxItems: 12,
            items: {
              type: "object",
              properties: {
                providerId: { type: "string" },
                point: { type: "string", maxLength: 500 },
                reason: { type: "string", maxLength: 500 },
              },
              required: ["point", "reason"],
              additionalProperties: false,
            },
            description: "仅 override：未采纳异议及理由。",
          },
          openRisks: { type: "array", items: { type: "string" }, maxItems: 12, description: "仅 override：残余风险。" },
        },
        required: ["meetingId", "action"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      _meta: appOnlyMeta,
    },
    {
      name: "team_meeting_adr",
      title: "导出会议 ADR",
      description: "只读导出一份会议的 ADR（Architecture Decision Record）Markdown：决策状态、法定人数、采纳点、未采纳异议、残余风险、缺席记录与人工确认。不写任何文件、任务或配置。",
      inputSchema: {
        type: "object",
        properties: { meetingId: { type: "string" } },
        required: ["meetingId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: appOnlyMeta,
    },
    {
      name: "open_team_dashboard",
      title: "团队大屏",
      description: "打开 CLI 团队控制台独立视图，展示任务、会话、技能、provider 健康与素材。",
      inputSchema: emptySchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: uiMeta(null, true),
    },
    {
      name: "open_team_global",
      title: "团队控制台",
      description: "从左侧边栏打开 CLI 团队控制台（全局入口）。",
      inputSchema: emptySchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
      icons: entryIcons(),
      _meta: uiMeta("global"),
    },
    {
      name: "open_team_thread",
      title: "会话团队",
      description: "在当前会话右侧打开 CLI 团队控制台（会话入口）。",
      inputSchema: emptySchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
      icons: entryIcons(),
      _meta: uiMeta("thread"),
    },
    {
      name: "team_settings",
      title: "团队设置",
      description: "打开 CLI 团队设置页（设置入口），读取当前配置、provider 与素材。",
      inputSchema: emptySchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
      icons: entryIcons(),
      _meta: uiMeta("settings"),
    },
  ]
}

function fail(message: string): ToolCallResult {
  return { isError: true, content: [{ type: "text", text: message }] }
}

function ok(text: string, structuredContent?: Record<string, unknown>): ToolCallResult {
  return { content: [{ type: "text", text }], structuredContent }
}

function requireArgs(args: unknown): Record<string, unknown> {
  if (args === undefined || args === null) return {}
  if (!isRecord(args)) throw new Error("工具参数必须是对象")
  return args
}

function assertKeys(value: Record<string, unknown>, allowed: string[], label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`${label} 包含不支持的字段: ${key}`)
  }
}

function optionalString(value: unknown, label: string, maxBytes: number): string | undefined {
  if (value === undefined) return undefined
  return assertPlainText(value, label, maxBytes)
}

function stringArray(value: unknown, label: string, maxItems: number): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error(`${label} 必须是数组`)
  if (value.length > maxItems) throw new Error(`${label} 最多 ${maxItems} 项`)
  const result: string[] = []
  for (const [index, item] of value.entries()) {
    if (typeof item !== "string") throw new Error(`${label}[${index}] 必须是字符串`)
    result.push(item)
  }
  return result
}

function integerArray(value: unknown, label: string, maxItems: number): number[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error(`${label} 必须是数组`)
  if (value.length > maxItems) throw new Error(`${label} 最多 ${maxItems} 项`)
  const result: number[] = []
  for (const [index, item] of value.entries()) {
    if (typeof item !== "number" || !Number.isInteger(item) || item < 0) {
      throw new Error(`${label}[${index}] 必须是非负整数`)
    }
    result.push(item)
  }
  return result
}

function optionalExecutionMode(value: unknown, label: string): TaskExecutionMode | undefined {
  if (value === undefined) return undefined
  if (value !== "serial" && value !== "parallel" && value !== "standalone") {
    throw new Error(`${label} 只能是 serial、parallel 或 standalone`)
  }
  return value
}

function asPath(value: unknown, label: string): string | undefined {
  const text = optionalString(value, label, 2048)
  if (text === undefined) return undefined
  if (text.includes("\u0000") || /[\r\n]/.test(text)) throw new Error(`${label} 含非法字符`)
  return text
}

function taskStatusSummary(task: TeamTask): string {
  const result = task.result ? `\n结果: ${truncateBytes(task.result, 1200)}` : ""
  const error = task.error ? `\n错误: ${truncateBytes(task.error, 800)}` : ""
  return `- ${task.id} | ${task.providerName} | ${task.status} | ${task.title}${result}${error}`
}

async function buildSnapshot(
  deps: ToolDependencies,
  eventLimit = 80,
  currentSessionId?: string,
  skipMeetingRefresh = false,
): Promise<TeamSnapshot> {
  const taskList = deps.store.listTasks().map((task) => publicTask(task, eventLimit))
  if (!skipMeetingRefresh) await deps.meetings.refreshFromDisk()
  const [skillCatalog, snapshotAssets] = await Promise.all([
    skillCatalogEntries(deps.store.config),
    buildSnapshotAssets(deps.store),
  ])
  return {
    revision: deps.store.revision,
    currentSessionId,
    config: deps.store.config,
    runs: deps.store.runs.slice(-50),
    tasks: taskList.slice(-100),
    health: deps.store.health,
    installJobs: deps.health.listInstallJobs(),
    meetings: deps.meetings.list(),
    activeMeetingId: deps.meetings.activeMeetingId(),
    // Read-only shadow compare: both projections are derived from the same
    // task facts, the differences are reported and never written back.
    flowDiagnostics: buildFlowDiagnostics(
      taskList.slice(-100),
      deps.store.runs.slice(-50).flatMap((run) => run.taskIds),
    ),
    scheduler: deps.tasks.schedulerInfo(),
    skillCatalog,
    assets: {
      ...snapshotAssets,
      avatars: buildSnapshotAvatars(deps.store.config),
    },
    features: { ...featureFlags(), avatarCustomUpload: avatarCustomUploadEnabled() },
    // Always present: process identity is a read-only diagnostic and is not
    // gated by the cross-process switch.
    serverIdentity: serverIdentity(),
  }
}

function snapshotText(snapshot: TeamSnapshot): string {
  const counts = new Map<string, number>()
  for (const task of snapshot.tasks) counts.set(task.status, (counts.get(task.status) ?? 0) + 1)
  const countText = [...counts.entries()].map(([status, count]) => `${status}=${count}`).join(", ") || "无任务"
  const recent = snapshot.tasks
    .slice(-8)
    .map((task) => `- ${task.id} | ${task.providerName} | ${task.status} | ${task.title}`)
    .join("\n")
  return [
    `团队快照 revision=${snapshot.revision}：${snapshot.tasks.length} 个任务（${countText}），${snapshot.runs.length} 个 run。`,
    `provider：${Object.values(snapshot.config.providers).map((provider) => `${provider.name}(${provider.enabled ? "on" : "off"})`).join("、")}`,
    recent ? `最近任务：\n${recent}` : "",
    "提示：会话语义、worktree 与日志请用 team_task_detail 或打开控制台查看。",
  ].filter(Boolean).join("\n")
}

async function openSnapshot(deps: ToolDependencies, label: string, context?: RequestContext): Promise<ToolCallResult> {
  const snapshot = await buildSnapshot(deps, 80, context?.sessionId)
  return ok(`${label}。${snapshotText(snapshot)}`, { ...snapshot, view: label })
}

function parseDelegateTask(raw: unknown, index: number): DelegateTaskInput {
  if (!isRecord(raw)) throw new Error(`tasks[${index}] 必须是对象`)
  assertKeys(
    raw,
    [
      "providerId",
      "memberId",
      "title",
      "prompt",
      "mode",
      "model",
      "skillIds",
      "skillPaths",
      "cwd",
      "worktree",
      "executionMode",
      "dependsOnIndexes",
      "dependsOnTaskIds",
    ],
    `tasks[${index}]`,
  )
  const providerId = assertPlainText(raw.providerId, `tasks[${index}].providerId`, 80).trim()
  if (!providerId) throw new Error(`tasks[${index}].providerId 不能为空`)
  const memberId = raw.memberId === undefined
    ? undefined
    : assertPlainText(raw.memberId, `tasks[${index}].memberId`, 80).trim() || undefined
  if (memberId !== undefined && !isValidId(memberId)) throw new Error(`tasks[${index}].memberId 含无效 id: ${memberId}`)
  const title = assertPlainText(raw.title, `tasks[${index}].title`, 1000).trim()
  if (!title) throw new Error(`tasks[${index}].title 不能为空`)
  const prompt = assertPlainText(raw.prompt, `tasks[${index}].prompt`, 200 * 1024).trim()
  if (!prompt) throw new Error(`tasks[${index}].prompt 不能为空`)
  const mode = raw.mode === undefined ? undefined : raw.mode
  if (mode !== undefined && mode !== "read" && mode !== "edit") throw new Error(`tasks[${index}].mode 只能是 read 或 edit`)
  const model = optionalString(raw.model, `tasks[${index}].model`, 200)
  const skillIds = stringArray(raw.skillIds, `tasks[${index}].skillIds`, 16)
  for (const id of skillIds) {
    if (!isValidId(id)) throw new Error(`tasks[${index}].skillIds 含无效 id: ${id}`)
  }
  const skillPaths = stringArray(raw.skillPaths, `tasks[${index}].skillPaths`, 16).map((item, pathIndex) =>
    asPath(item, `tasks[${index}].skillPaths[${pathIndex}]`) as string,
  )
  const cwd = asPath(raw.cwd, `tasks[${index}].cwd`)
  if (raw.worktree !== undefined && typeof raw.worktree !== "boolean") throw new Error(`tasks[${index}].worktree 必须是布尔值`)
  const executionMode = optionalExecutionMode(raw.executionMode, `tasks[${index}].executionMode`)
  const dependsOnIndexes = integerArray(raw.dependsOnIndexes, `tasks[${index}].dependsOnIndexes`, 12)
  const dependsOnTaskIds = stringArray(raw.dependsOnTaskIds, `tasks[${index}].dependsOnTaskIds`, 12)
  for (const id of dependsOnTaskIds) {
    if (!isValidId(id)) throw new Error(`tasks[${index}].dependsOnTaskIds 含无效 id: ${id}`)
  }
  return {
    providerId,
    title: title.slice(0, 200),
    prompt,
    mode: mode as DelegateTaskInput["mode"],
    model,
    skillIds,
    skillPaths,
    cwd,
    worktree: raw.worktree as boolean | undefined,
    executionMode,
    dependsOnIndexes,
    dependsOnTaskIds,
    memberId,
  }
}

function delegatedText(result: DelegateResult): string {
  const withDeps = result.tasks.filter((task) => task.dependsOn.length)
  return [
    `已创建 run ${result.run.id}（${result.run.title}），排队 ${result.tasks.length} 个任务；并发上限由配置决定。`,
    ...result.tasks.map(taskStatusSummary),
    withDeps.length ? `依赖：${withDeps.map((task) => `${task.id} ← ${task.dependsOn.join(", ")}`).join("；")}` : "",
    "写任务默认在插件数据目录创建独立 worktree，不自动提交或合并；请用 team_wait 等待真实结果。",
    "技能注入模式会在任务启动后写入任务事件与 injectedSkills。",
  ].filter(Boolean).join("\n")
}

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

export async function callTool(
  name: string,
  rawArgs: unknown,
  context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  try {
    await deps.store.refreshFromDisk()
    const args = requireArgs(rawArgs)
    switch (name) {
      case "team_snapshot": {
        assertKeys(args, ["refreshHealth", "sessionId", "sinceRevision", "eventLimit"], name)
        if (args.refreshHealth !== undefined && typeof args.refreshHealth !== "boolean") throw new Error("refreshHealth 必须是布尔值")
        const requestedSession = args.sessionId === undefined ? undefined : assertPlainText(args.sessionId, "sessionId", 200).trim()
        let sinceRevision: number | undefined
        if (args.sinceRevision !== undefined) {
          const num = Number(args.sinceRevision)
          if (!Number.isInteger(num) || num < 0) throw new Error("sinceRevision 必须是非负整数")
          sinceRevision = num
        }
        const eventLimit = args.eventLimit === undefined ? 80 : Number(args.eventLimit)
        if (!Number.isInteger(eventLimit) || eventLimit < 1 || eventLimit > 200) {
          throw new Error("eventLimit 必须是 1..200 的整数")
        }
        if (args.refreshHealth) {
          const enabled = Object.values(deps.store.config.providers).filter((provider) => provider.enabled).map((provider) => provider.id)
          await deps.health.probeMany(enabled, { checkUpdate: false })
        }
        await deps.meetings.refreshFromDisk()
        if (sinceRevision !== undefined && !args.refreshHealth && deps.store.revision === sinceRevision) {
          return ok(`团队快照无变化（revision=${deps.store.revision}）。`, {
            unchanged: true,
            revision: deps.store.revision,
          })
        }
        const snapshot = await buildSnapshot(deps, eventLimit, requestedSession || context.sessionId, true)
        return ok(snapshotText(snapshot), { ...snapshot })
      }
      case "team_task_detail": {
        assertKeys(args, ["taskId", "eventLimit"], name)
        const taskId = assertId(args.taskId, "taskId")
        const eventLimit = args.eventLimit === undefined ? 200 : Number(args.eventLimit)
        if (!Number.isInteger(eventLimit) || eventLimit < 1 || eventLimit > 2000) throw new Error("eventLimit 必须是 1..2000 的整数")
        const task = await deps.tasks.detail(taskId, eventLimit)
        if (!task) return fail(`任务不存在: ${taskId}`)
        const run = deps.store.getRun(task.runId) ?? null
        const tail = task.events.slice(-6).map((event) => `[${event.type}] ${truncateBytes(event.text, 800)}`).join("\n")
        return ok(`${taskStatusSummary(task)}${tail ? `\n最近事件：\n${tail}` : ""}`, { task, run })
      }
      case "team_wait": {
        assertKeys(args, ["taskIds", "runId", "timeoutMs", "waitFor", "sinceSeq"], name)
        const taskIds = args.taskIds === undefined ? undefined : stringArray(args.taskIds, "taskIds", 12).map((id) => assertId(id, "taskIds[]"))
        const runId = args.runId === undefined ? undefined : assertId(args.runId, "runId")
        if (!taskIds?.length && runId && !deps.store.getRun(runId)) throw new Error(`run 不存在: ${runId}`)
        const timeoutMs = args.timeoutMs === undefined ? 60_000 : Number(args.timeoutMs)
        if (!Number.isFinite(timeoutMs)) throw new Error("timeoutMs 必须是数字")
        const waitFor = args.waitFor === undefined ? "all" : args.waitFor
        if (waitFor !== "all" && waitFor !== "any") throw new Error("waitFor 只能是 all 或 any")
        let sinceSeq: Record<string, number> = {}
        if (args.sinceSeq !== undefined) {
          if (!isRecord(args.sinceSeq)) throw new Error("sinceSeq 必须是对象")
          for (const [key, value] of Object.entries(args.sinceSeq)) {
            if (typeof value === "number" && Number.isFinite(value)) sinceSeq[key] = value
          }
        }
        const waited = await deps.tasks.wait(taskIds, runId, timeoutMs, waitFor)
        const tasks = waited.tasks.map((task) => {
          const since = sinceSeq[task.id] ?? 0
          const events = task.events.filter((event) => event.seq > since).slice(-200)
          return { ...taskSummary(task), events }
        })
        const text = [
          waited.timedOut ? `等待超时（${waited.waitedMs}ms）` : `等待完成（${waited.waitedMs}ms）`,
          ...waited.tasks.map(taskStatusSummary),
        ].join("\n")
        return ok(text, { timedOut: waited.timedOut, waitedMs: waited.waitedMs, tasks })
      }
      case "team_delegate": {
        assertKeys(args, ["title", "tasks", "executionMode"], name)
        if (!Array.isArray(args.tasks)) throw new Error("tasks 必须是数组")
        const requestTitle = args.title === undefined ? undefined : assertPlainText(args.title, "title", 1000)
        const executionMode = optionalExecutionMode(args.executionMode, "executionMode")
        const tasks = args.tasks.map(parseDelegateTask)
        const result = await deps.tasks.delegate(
          { title: requestTitle, executionMode, tasks: tasks as DelegateInput["tasks"] },
          context,
        )
        const structuredTasks = result.tasks.map((task) => taskSummary(task))
        return ok(delegatedText(result), {
          run: result.run,
          tasks: structuredTasks,
        })
      }
      case "team_send": {
        assertKeys(args, ["taskId", "prompt"], name)
        const taskId = assertId(args.taskId, "taskId")
        const prompt = assertPlainText(args.prompt, "prompt", 200 * 1024)
        const task = await deps.tasks.send(taskId, prompt, context)
        return ok(`已追加指令并重新排队：\n${taskStatusSummary(task)}`, { task: taskSummary(task) })
      }
      case "team_approve": {
        assertKeys(args, ["taskId", "decision", "note", "command"], name)
        const taskId = assertId(args.taskId, "taskId")
        const decision = args.decision
        if (decision !== "allow" && decision !== "deny") throw new Error("decision 只能是 allow 或 deny")
        const note = optionalString(args.note, "note", 1000)
        const command = optionalString(args.command, "command", 4000)
        const task = await deps.tasks.approve(taskId, decision, note, command)
        return ok(`已回传授权决定：${decision}\n${taskStatusSummary(task)}`, { task: publicTask(task, 80) })
      }
      case "team_cancel": {
        assertKeys(args, ["taskId", "reason"], name)
        const taskId = assertId(args.taskId, "taskId")
        const reason = args.reason === undefined ? "用户取消" : assertPlainText(args.reason, "reason", 1000)
        const task = await deps.tasks.cancel(taskId, reason)
        return ok(`已请求取消：\n${taskStatusSummary(task)}`, { task: taskSummary(task) })
      }
      case "team_provider_probe": {
        assertKeys(args, ["providerId", "checkUpdate", "allProviders"], name)
        const checkUpdate = args.checkUpdate === true
        if (args.providerId !== undefined) {
          const providerId = assertId(args.providerId, "providerId")
          const health = await probeOne(deps, providerId, checkUpdate)
          return ok(healthText(health), { health })
        }
        const ids = Object.keys(deps.store.config.providers)
        const health = await deps.health.probeMany(ids, { checkUpdate, force: true })
        const text = ids.map((id) => (health[id] ? healthText(health[id]) : `${id}: 未探测`)).join("\n\n")
        return ok(text, { health })
      }
      case "team_provider_models": {
        assertKeys(args, ["providerId", "force", "cachedOnly"], name)
        if (args.force !== undefined && typeof args.force !== "boolean") throw new Error("force 必须是布尔值")
        if (args.cachedOnly !== undefined && typeof args.cachedOnly !== "boolean") throw new Error("cachedOnly 必须是布尔值")
        const force = args.force === true
        const cachedOnly = args.cachedOnly === true
        if (args.providerId !== undefined) {
          const providerId = assertId(args.providerId, "providerId")
          const provider = deps.store.config.providers[providerId]
          if (!provider) throw new Error(`未知 provider: ${providerId}`)
          const models = await discoverProviderModels(provider, {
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
            const discovered = await discoverProviderModels(provider, {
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
      case "team_provider_install": {
        assertKeys(args, ["providerId"], name)
        const providerId = assertId(args.providerId, "providerId")
        const job = deps.health.startProviderCommand(providerId, "install")
        return ok(`已开始安装 ${providerId}，流式输出将写入 team_snapshot.installJobs。`, { job })
      }
      case "team_provider_update": {
        assertKeys(args, ["providerId"], name)
        const providerId = assertId(args.providerId, "providerId")
        const job = deps.health.startProviderCommand(providerId, "update")
        return ok(`已开始更新 ${providerId}，流式输出将写入 team_snapshot.installJobs。`, { job })
      }
      case "team_provider_check_updates": {
        assertKeys(args, ["providerIds"], name)
        let providerIds: string[] | undefined
        if (args.providerIds !== undefined) {
          if (!Array.isArray(args.providerIds)) throw new Error("providerIds 必须是数组")
          providerIds = args.providerIds.map((item) => assertId(item, "providerId"))
        }
        const health = await deps.health.checkUpdates(providerIds)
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
      case "team_provider_add": {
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
      case "team_provider_remove": {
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
      case "team_config_get": {
        assertKeys(args, [], name)
        const config = deps.store.config
        const text = [
          `配置：selectionMode=${config.selectionMode}，maxParallel=${config.maxParallel}，defaultView=${config.defaultView}，dialogLayout=${config.dialogLayout}`,
          `providers: ${Object.values(config.providers).map((provider) => `${provider.id}(${provider.enabled ? "on" : "off"}, model=${provider.model || "CLI 默认"})`).join("; ")}`,
          `trustedSkillDirectories: ${config.trustedSkillDirectories.length}`,
        ].join("\n")
        return ok(text, { config })
      }
      case "team_config_set": {
        assertKeys(args, ["patch"], name)
        if (!isRecord(args.patch)) throw new Error("patch 必须是对象")
        const config = await deps.store.patchConfig(args.patch)
        invalidateSkillCatalogCache()
        deps.tasks.pump()
        const enabled = Object.values(config.providers).filter((provider) => provider.enabled).map((provider) => provider.id)
        void deps.health.probeMany(enabled, { force: true }).catch(() => undefined)
        return ok(
          `配置已更新：selectionMode=${config.selectionMode}，maxParallel=${config.maxParallel}，defaultView=${config.defaultView}。`,
          { config },
        )
      }
      case "team_skill_catalog": {
        assertKeys(args, [], name)
        const catalog = await skillCatalogEntries(deps.store.config)
        const text = catalog.length
          ? catalog.map((skill) => `- ${skill.id} [${skill.source}] ${skill.name}: ${skill.description}`).join("\n")
          : "没有可用技能。"
        return ok(text, { skills: catalog })
      }
      case "team_asset_upload": {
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
      case "team_avatar_upload": {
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
      case "team_avatar_select": {
        assertKeys(args, ["providerId", "builtinId"], name)
        const providerId = assertPlainText(args.providerId, "providerId", 80)
        const builtinId = args.builtinId === undefined ? undefined : assertPlainText(args.builtinId, "builtinId", 80)
        const result = await selectBuiltinAvatar(deps.store, providerId, builtinId)
        return ok(
          `已把 ${result.providerId} 的头像设为内置动物形象 ${result.avatar.builtinId}。`,
          { providerId: result.providerId, avatar: result.avatar, config: result.config },
        )
      }
      case "team_avatar_read": {
        assertKeys(args, ["providerId"], name)
        const providerId = assertPlainText(args.providerId, "providerId", 80)
        const avatar = deps.store.config.providers[providerId]?.avatar
        if (!avatar || avatar.source !== "custom" || !avatar.customFile) {
          return fail(`${name}: ${providerId} 没有自定义头像`)
        }
        const file = await readAvatarFile(deps.store.paths, avatar.customFile)
        return ok(`已读取 ${providerId} 的自定义头像（${file.mime}，${file.bytes.length} 字节）。`, {
          providerId,
          mime: file.mime,
          bytes: file.bytes.length,
          url: file.url,
          headers: file.headers,
          dataBase64: file.bytes.toString("base64"),
        })
      }
      case "team_meeting_create": {
        // Governance is read-only: reject task-ownership write fields before
        // any other validation and audit the attempt.
        assertNoOwnershipWrite(args, "team_meeting_create")
        assertKeys(args, ["topic", "participantIds", "rounds", "summarizerProviderId", "chairProviderId", "orderVersion", "cwd"], name)
        const topic = assertPlainText(args.topic, "topic", 2 * 1024)
        if (!Array.isArray(args.participantIds)) throw new Error("participantIds 必须是数组")
        const participantIds = args.participantIds.map((item, index) => assertId(item, `participantIds[${index}]`))
        const rounds = args.rounds === undefined ? 2 : Number(args.rounds)
        if (!Number.isInteger(rounds) || rounds < 1 || rounds > 6) throw new Error("rounds 必须是 1..6 的整数")
        const summarizerProviderId = args.summarizerProviderId === undefined
          ? undefined
          : assertId(args.summarizerProviderId, "summarizerProviderId")
        const chairProviderId = args.chairProviderId === undefined
          ? undefined
          : assertId(args.chairProviderId, "chairProviderId")
        if (chairProviderId !== undefined && !participantIds.includes(chairProviderId)) {
          throw new Error("主席必须是会议参与者之一")
        }
        const orderVersion = args.orderVersion === undefined ? undefined : Number(args.orderVersion)
        if (orderVersion !== undefined && (!Number.isInteger(orderVersion) || orderVersion < 1)) {
          throw new Error("orderVersion 必须是 ≥1 的整数")
        }
        const explicitCwd = args.cwd === undefined ? undefined : asPath(args.cwd, "cwd")
        if (!explicitCwd) {
          // Host-initiated meetings must confirm the minutes location instead
          // of silently using a request/process cwd.
          const preview = await deps.meetings.previewWorkspace()
          return {
            isError: true,
            content: [{
              type: "text",
              text: `创建会议前请先确认纪要位置：自动解析结果为 ${preview.dir}（来源：${preview.source}）。` +
                "请调用 team_meeting_workspace 获取预览并向用户确认，再携带 cwd 重新调用 team_meeting_create。",
            }],
            structuredContent: { needsInput: true, workspace: preview },
          }
        }
        const meeting = await deps.meetings.create(
          { topic, participantIds, rounds, summarizerProviderId, chairProviderId, orderVersion, cwd: explicitCwd },
          context.sessionId,
        )
        return ok(`已创建会议「${meeting.topic}」，发言顺序 ${meeting.orderSnapshot?.orderedParticipantIds.join(" → ") ?? meeting.participants.map((item) => item.providerId).join(" → ")}，${meeting.rounds} 轮，总结者 ${meeting.participants.find((item) => item.isSummarizer)?.providerName ?? meeting.summarizerProviderId}${meeting.chairProviderId ? `，主席 ${meeting.participants.find((item) => item.providerId === meeting.chairProviderId)?.providerName ?? meeting.chairProviderId}` : ""}。`, { meeting })
      }
      case "team_meeting_workspace": {
        assertKeys(args, [], name)
        const workspace = await deps.meetings.previewWorkspace()
        return ok(`纪要目录：${workspace.dir}（来源：${workspace.source}）`, { workspace })
      }
      case "team_meeting_diagnostics": {
        // Strictly read-only: no meeting refresh, no persist, no lease write.
        assertKeys(args, [], name)
        const identity = serverIdentity()
        const rawLease = await readLease()
        const lease = rawLease
          ? {
              pid: rawLease.pid,
              pidStartTime: rawLease.pidStartTime,
              dataDir: rawLease.dataDir,
              meetingId: rawLease.meetingId,
              ttlMs: rawLease.ttlMs,
              heartbeatAt: rawLease.heartbeatAt,
              acquiredAt: rawLease.acquiredAt,
              live: isLeaseLive(rawLease),
              blocksOthers: leaseBlocksOthers(rawLease),
              holderState: leaseHolderState(rawLease),
            }
          : null
        const meetingsDir = serverPaths().meetings
        const byId = new Map<string, Record<string, unknown>>()
        for (const meeting of deps.meetings.list()) {
          byId.set(meeting.id, {
            id: meeting.id,
            origin: meeting.origin ?? null,
            onDisk: false,
            revision: meeting.revision,
            status: meeting.status,
          })
        }
        let entries: string[] = []
        try {
          entries = await readdir(meetingsDir)
        } catch {
          entries = []
        }
        for (const entry of entries) {
          if (!entry.endsWith(".json") || entry.startsWith(".")) continue
          let raw: unknown
          try {
            raw = JSON.parse(await readFile(path.join(meetingsDir, entry), "utf8"))
          } catch {
            continue
          }
          if (!isRecord(raw) || typeof raw.id !== "string") continue
          const local = byId.get(raw.id)
          byId.set(raw.id, {
            id: raw.id,
            origin: isRecord(raw.origin) ? raw.origin : null,
            onDisk: true,
            revision: typeof raw.revision === "number" ? raw.revision : local?.revision ?? 1,
            status: typeof raw.status === "string" ? raw.status : local?.status ?? "stopped",
          })
        }
        const meetings = [...byId.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)))
        const text = [
          `本进程 PID ${identity.pid}（启动于 ${identity.startedAt}），数据目录 ${identity.dataDir}（来源 ${identity.dataDirSource}）。`,
          rawLease
            ? `租约持有者 PID ${rawLease.pid}，heartbeat ${rawLease.heartbeatAt}，${lease?.blocksOthers ? "仍然有效" : "已过期"}。`
            : "当前没有会议租约。",
          `会议记录 ${meetings.length} 条。`,
        ].join("\n")
        return ok(text, { serverIdentity: identity, lease, meetings })
      }
      case "team_meeting_stop": {
        assertKeys(args, ["meetingId", "reason"], name)
        const meetingId = assertId(args.meetingId, "meetingId")
        const reason = args.reason === undefined ? "用户停止会议" : assertPlainText(args.reason, "reason", 1000)
        const meeting = await deps.meetings.stop(meetingId, reason)
        return ok(`已请求停止会议「${meeting.topic}」，当前状态 ${meeting.status}。`, { meeting })
      }
      case "team_meeting_detail": {
        assertKeys(args, ["meetingId"], name)
        const meetingId = assertId(args.meetingId, "meetingId")
        await deps.meetings.refreshFromDisk()
        const meeting = deps.meetings.get(meetingId)
        if (!meeting) return fail(`会议不存在: ${meetingId}`)
        return ok(`会议「${meeting.topic}」：${meeting.status}，${meeting.utterances.length} 条发言，${meeting.summary ? "已生成纪要" : "无纪要"}。`, {
          meeting,
          origin: meeting.origin,
          serverIdentity: serverIdentity(),
        })
      }
      case "team_meeting_list": {
        assertKeys(args, [], name)
        await deps.meetings.refreshFromDisk()
        const history = deps.meetings.history()
        const text = history.length
          ? history.map((entry) => `- ${entry.id} | ${entry.status} | ${entry.topic} | ${entry.rounds} 轮 · ${entry.utteranceCount} 发言${entry.hasSummary ? " · 有纪要" : ""}`).join("\n")
          : "还没有会议记录。"
        return ok(text, { meetings: history })
      }
      case "team_meeting_human_decision": {
        // Governance is read-only for tasks/config: reject ownership writes first.
        assertNoOwnershipWrite(args, "team_meeting_human_decision")
        assertKeys(args, ["meetingId", "action", "note", "adoptedPoints", "rejectedDissents", "openRisks"], name)
        const meetingId = assertId(args.meetingId, "meetingId")
        if (args.action !== "approved" && args.action !== "override") {
          throw new Error("action 必须是 approved 或 override")
        }
        await deps.meetings.refreshFromDisk()
        const meeting = await deps.meetings.applyHumanDecision(meetingId, {
          action: args.action,
          note: args.note === undefined ? undefined : assertPlainText(args.note, "note", 1000),
          adoptedPoints: args.adoptedPoints as string[] | undefined,
          rejectedDissents: args.rejectedDissents as Array<{ providerId?: string; point: string; reason: string }> | undefined,
          openRisks: args.openRisks as string[] | undefined,
        })
        const verb = args.action === "approved" ? "人工确认" : "人工覆写"
        return ok(`已${verb}会议「${meeting.topic}」的裁决，当前状态 ${meeting.decisionStatus ?? "未记录"}。`, { meeting })
      }
      case "team_meeting_adr": {
        assertKeys(args, ["meetingId"], name)
        const meetingId = assertId(args.meetingId, "meetingId")
        await deps.meetings.refreshFromDisk()
        const adr = deps.meetings.exportAdr(meetingId)
        return ok(adr.markdown, { adr })
      }
      case "open_team_dashboard":
        assertKeys(args, [], name)
        return await openSnapshot(deps, "已打开团队大屏", context)
      case "open_team_global":
        assertKeys(args, [], name)
        return await openSnapshot(deps, "已打开团队控制台（全局）", context)
      case "open_team_thread":
        assertKeys(args, [], name)
        return await openSnapshot(deps, "已打开会话团队视图", context)
      case "team_settings":
        assertKeys(args, [], name)
        return await openSnapshot(deps, "已打开团队设置", context)
      default:
        return fail(`未知工具: ${name}`)
    }
  } catch (error) {
    const message = formatError(error)
    if (error instanceof AvatarValidationError) {
      return {
        isError: true,
        content: [{ type: "text", text: `${name}: ${oneLine(message, 2000)}` }],
        structuredContent: { status: error.status, message },
      }
    }
    return fail(`${name}: ${oneLine(message, 2000)}`)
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
    ],
  }
}

export async function resourcesReadResult(uri: string, paths?: ServerPaths): Promise<Record<string, unknown>> {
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
  return await readUiResource(uri)
}

export { UI_MIME_TYPE, UI_RESOURCE_URI, publicTask, isRecord }
