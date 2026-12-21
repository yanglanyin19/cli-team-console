import { readFileSync } from "node:fs"
import path from "node:path"
import type {
  CrossSessionSlots,
  DelegateInput,
  DelegateTaskInput,
  ProviderHealth,
  ProviderModels,
  SnapshotPerf,
  TakeoverRelaySnapshot,
  TaskEvent,
  TaskExecutionMode,
  TeamSnapshot,
  TeamTask,
} from "../shared/types.js"
import {
  buildSnapshotAssets,
  CAT_ASSET_RESOURCE_PREFIX,
  catAssetResourceUri,
  parseCatAssetResourceUri,
  readCatAssetResource,
  uploadAsset,
} from "./assets.js"
import {
  avatarCustomUploadEnabled,
  buildSnapshotAvatarsWithPocket,
  readAvatarFile,
  resolveCustomAvatarFile,
  selectBuiltinAvatar,
  uploadProviderAvatar,
} from "./avatars.js"
import { AVATAR_RESOURCE_PREFIX, AvatarValidationError, parseAvatarResourceUri } from "../shared/avatars.js"
import { computeApprovalBatchDigest } from "./approval-policy.js"
import { collectPendingSeed } from "./task-approvals.js"
import { providerFromCatalog } from "./config.js"
import { buildFlowDiagnostics } from "../shared/flow-projection.js"
import { featureEnabled, featureFlags, legacy020CompatEnabled } from "./features.js"
import { discoverWslClis, type HealthService } from "./health.js"
import { distDir, isPluginRootPath, type ServerPaths } from "./paths.js"
import { serverIdentity } from "./process-identity.js"
import { recordMetric } from "./metrics.js"
import { clearSnapshotCache, saveSnapshotCache } from "./snapshot-cache.js"
import { assertValidAppNonce } from "./runtime-auth.js"
import { providerCatalogEntry } from "../shared/providers.js"
import { dualSourceSkillCatalog, invalidateSkillCatalogCache, skillCatalogEntries } from "./skills.js"
import { publicTask, type Store } from "./store.js"
import { buildTakeoverRelay, validateTakeoverTarget } from "./task-recovery.js"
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
  const tools: ToolDefinition[] = [
    {
      name: "team_snapshot",
      title: "团队快照",
      description:
        "读取当前会话快照（配置、任务、健康与技能目录）；默认不含其他会话任务正文，仅返回 crossSessionSlots 计数。传 includeCrossSession=true 可显式拉取跨会话只读列表。",
      inputSchema: {
        type: "object",
        properties: {
          refreshHealth: { type: "boolean", description: "并行探测 provider 版本与登录状态（只读）。" },
          sessionId: { type: "string", maxLength: 200, description: "当前宿主会话 ID。" },
          includeCrossSession: { type: "boolean", description: "显式拉取跨会话只读任务列表（标记 hostIsolated=true）；默认 false 仅返回计数。" },
          sinceRevision: { type: "integer", minimum: 0, description: "上次已知 revision。" },
          sinceEpoch: { type: "string", maxLength: 120, description: "上次快照的进程纪元。" },
          incremental: { type: "boolean", description: "带 sinceRevision 时仅返回变更任务增量。" },
          eventLimit: { type: "integer", minimum: 1, maximum: 200, description: "尾部事件条数，默认 80。" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: {},
    },
    {
      name: "team_task_detail",
      title: "任务详情",
      description: "读取单任务完整状态、分页结果/事件；传 takeoverPreview=true 可只读预览换人接盘上下文与摘要（无需 sessionNonce，只读模式可用）。",
      inputSchema: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          eventLimit: { type: "integer", minimum: 1, maximum: 2000, description: "事件条数上限，默认 200。" },
          eventOffset: { type: "integer", minimum: 0, description: "事件分页偏移（0-based）。" },
          resultOffset: { type: "integer", minimum: 0, description: "结果读取字节偏移，默认 0。" },
          resultLimit: { type: "integer", minimum: 1024, maximum: 524288, description: "结果字节上限，默认 65536。" },
          fullResult: { type: "boolean", description: "尽量返回完整结果（最高 512KB）。" },
          takeoverPreview: { type: "boolean", description: "为 true 时附带只读 takeoverRelay 预览快照（脱敏/转义/截断/contextDigest）。" },
          takeoverProviderId: { type: "string", description: "可选：预览接盘目标 providerId 以校验跨环境兼容性。" },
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
        "派发任务给本机已启用 CLI；写任务默认隔离 Git worktree，不自动 commit/merge。executionMode 支持 serial/parallel/standalone（默认），可用 dependsOnIndexes/dependsOnTaskIds 声明无环依赖。",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string", maxLength: 200, description: "run 标题。" },
          executionMode: {
            type: "string",
            enum: ["serial", "parallel", "standalone"],
            description: "默认 standalone。",
          },
          tasks: {
            type: "array",
            minItems: 1,
            maxItems: 12,
            items: {
              type: "object",
              properties: {
                providerId: { type: "string", description: "已启用 providerId 或 auto。" },
                memberId: { type: "string", description: "可选成员 id（仅提示词模板，不扩权）。" },
                title: { type: "string", maxLength: 200 },
                prompt: { type: "string", description: "任务提示词与验收标准。" },
                mode: { type: "string", enum: ["read", "edit"], description: "默认 read。" },
                model: { type: "string", description: "可选单次模型覆盖（优先于设置页）。" },
                skillIds: { type: "array", items: { type: "string" }, maxItems: 16 },
                skillPaths: { type: "array", items: { type: "string" }, maxItems: 16 },
                cwd: { type: "string" },
                worktree: { type: "boolean", description: "写任务默认 true。" },
                executionMode: {
                  type: "string",
                  enum: ["serial", "parallel", "standalone"],
                  description: "覆盖本批执行模式。",
                },
                dependsOnIndexes: {
                  type: "array",
                  items: { type: "integer", minimum: 0 },
                  maxItems: 12,
                  description: "同批上游索引（0 起）。",
                },
                dependsOnTaskIds: {
                  type: "array",
                  items: { type: "string" },
                  maxItems: 12,
                  description: "已有上游任务 ID。",
                },
                scopePaths: {
                  type: "array",
                  items: { type: "string" },
                  maxItems: 32,
                  description: "预计改动路径前缀（并发重叠预警）。",
                },
                reasoningEffort: { type: "string", description: "可选思考强度覆盖。" },
                contextWindow: { type: "string", description: "可选上下文窗口覆盖。" },
                origin: { type: "string", enum: ["delegate", "chat"], description: "来源。" },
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
      description: "向已完成或失败的任务追加指令，继续同一逻辑会话。支持单轮覆写 model/reasoningEffort/contextWindow/skillIds/mode。",
      inputSchema: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          prompt: { type: "string" },
          model: { type: "string", description: "可选：本轮临时模型。" },
          reasoningEffort: { type: "string", description: "可选：本轮思考强度。" },
          contextWindow: { type: "string", description: "可选：本轮上下文窗口。" },
          skillIds: { type: "array", items: { type: "string" }, maxItems: 16, description: "可选：本轮注入技能 id（空数组清空）。" },
          mode: { type: "string", enum: ["read", "edit"], description: "可选：本轮模式。" },
        },
        required: ["taskId", "prompt"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      _meta: {},
    },
    {
      name: "team_watchdog_decision",
      title: "看门狗决定",
      description: "仅控制台用户显式触发：看门狗只提示不自动杀时，对长时无输出的运行中任务选择继续等待、延长阈值或终止（终止会清理进程树并保留完整日志与现场）。",
      inputSchema: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          action: { type: "string", enum: ["continue", "extend", "terminate"] },
          extendMs: { type: "integer", minimum: 1000, maximum: 3600000, description: "action=extend 时的延长毫秒数，默认 300000。" },
        },
        required: ["taskId", "action"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_task_retry",
      title: "原地重试",
      description: "仅 UI 显式触发：失败/中断任务按原 provider/模型/权限重新排队。",
      inputSchema: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          reason: { type: "string", maxLength: 500 },
        },
        required: ["taskId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_task_takeover",
      title: "换人接盘",
      description: "仅 UI 显式触发：失败/中断任务改由另一已启用 provider 接盘；可选 contextDigest 校验防 TOCTOU，模型与权限不变。",
      inputSchema: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          providerId: { type: "string" },
          reason: { type: "string", maxLength: 500 },
          contextDigest: { type: "string", maxLength: 128, description: "来自只读预览的上下文摘要（校验防 TOCTOU）。" },
        },
        required: ["taskId", "providerId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_approve",
      title: "回传授权",
      description: "仅 UI 触发：将用户允许/拒绝决定写回等待授权的 CLI（可选 approvalId）。",
      inputSchema: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          approvalId: { type: "string", description: "多槽队列中的特定审批 ID。" },
          decision: { type: "string", enum: ["allow", "deny"] },
          note: { type: "string", maxLength: 500 },
          command: { type: "string", maxLength: 4000, description: "可选：修改后的命令。" },
        },
        required: ["taskId", "decision"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_approve_batch",
      title: "批量审批",
      description: "仅 UI 触发：按 batchDigest 批量回传允许/拒绝决定，先审计再写入。",
      inputSchema: {
        type: "object",
        properties: {
          decision: { type: "string", enum: ["allow", "deny"] },
          batchDigest: { type: "string", maxLength: 64 },
          note: { type: "string", maxLength: 500 },
          items: {
            type: "array",
            minItems: 1,
            maxItems: 32,
            items: {
              type: "object",
              properties: {
                taskId: { type: "string" },
                approvalId: { type: "string" },
                command: { type: "string", maxLength: 4000 },
              },
              required: ["taskId", "approvalId"],
              additionalProperties: false,
            },
          },
        },
        required: ["decision", "batchDigest", "items"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_host_review_approval",
      title: "宿主一审授权",
      description: "宿主一审待审请求：低危 allow、偏离 deny、高危/越权必须 escalate 升级用户；服务端硬栅栏拦截高危放行。",
      inputSchema: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          approvalId: { type: "string", description: "可选：指定排队中的审批项 ID，默认队头。" },
          action: { type: "string", enum: ["allow", "deny", "escalate"] },
          hostAssessment: { type: "string", maxLength: 1000, description: "宿主对本条操作风险与范围的中文研判。" },
          note: { type: "string", maxLength: 500 },
        },
        required: ["taskId", "action", "hostAssessment"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      _meta: {},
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
      description: "只读获取 provider 可用模型列表（缓存/配置/实时），不返回凭证。",
      inputSchema: {
        type: "object",
        properties: {
          providerId: { type: "string", description: "省略时读取全部 provider。" },
          force: { type: "boolean", description: "跳过缓存并执行实时查询。" },
          cachedOnly: { type: "boolean", description: "仅返回缓存与本地配置。" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: {},
    },
    {
      name: "team_provider_install",
      title: "安装 CLI",
      description: "仅 UI 触发：启动 provider 安装命令，输出写入 team_snapshot.installJobs。",
      inputSchema: {
        type: "object",
        properties: { providerId: { type: "string" } },
        required: ["providerId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_provider_update",
      title: "更新 CLI",
      description: "仅 UI 触发：启动 provider 更新命令，输出写入 team_snapshot.installJobs。",
      inputSchema: {
        type: "object",
        properties: { providerId: { type: "string" } },
        required: ["providerId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_provider_check_updates",
      title: "检查 CLI 更新",
      description: "[已弃用，请改用 team_provider_probe(checkUpdate=true)] 只读检查已启用 provider 的最新版本。",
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
      _meta: {},
    },
    {
      name: "team_provider_add",
      title: "添加可选 CLI",
      description: "仅 UI 触发：从可选目录添加一个 CLI。",
      inputSchema: {
        type: "object",
        properties: { providerId: { type: "string" } },
        required: ["providerId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_provider_remove",
      title: "移除可选 CLI",
      description: "仅 UI 触发：移除一个可选 CLI（核心 CLI 不可移除）。",
      inputSchema: {
        type: "object",
        properties: { providerId: { type: "string" } },
        required: ["providerId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_config_get",
      title: "读取配置",
      description: "[已弃用，请改用 team_snapshot] 读取完整 TeamConfig。",
      inputSchema: emptySchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: appOnlyMeta,
    },
    {
      name: "team_config_set",
      title: "更新配置",
      description: "仅 UI 触发：按补丁更新 TeamConfig。",
      inputSchema: {
        type: "object",
        properties: {
          patch: { type: "object", description: "仅包含变更字段的配置补丁。" },
        },
        required: ["patch"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_wsl_discover",
      title: "扫描 WSL 内 CLI",
      description: "只读扫描本机 WSL 发行版内已安装的内置目录 CLI（自动拒绝 /mnt 落点）。App 页面使用。",
      inputSchema: {
        type: "object",
        properties: {
          distro: { type: "string", maxLength: 64, description: "可选：指定要扫描的 WSL 发行版名。" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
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
      name: "team_chat_resources",
      title: "对话技能与 MCP 清单",
      description: "只读读取双源 opt-in 技能目录（仅严格 skills/*/SKILL.md 子路径）、白名单宿主脱敏 MCP 清单与可用工作目录列表。仅 App 页面使用。",
      inputSchema: {
        type: "object",
        properties: {
          providerId: { type: "string", description: "可选：当前选中的 CLI id，用于汇总其自有全局技能。" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: appOnlyMeta,
    },
    {
      name: "team_chat_close",
      title: "关闭对话 ACP 热会话",
      description: "按需关闭指定对话任务持有的单会话热复用 ACP 进程并清空已批准缓存。仅 App 页面使用。",
      inputSchema: {
        type: "object",
        properties: {
          taskId: { type: "string" },
        },
        required: ["taskId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_asset_upload",
      title: "上传素材",
      description: "[已弃用，请改用 team_avatar_upload] 仅 UI 触发：上传 PNG/WebP 动物素材（≤2MB）。",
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
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_avatar_upload",
      title: "上传自定义头像",
      description: "仅 UI 触发：为单个 CLI 上传自定义头像（PNG/JPEG/WebP/静态 SVG，≤2MB，SVG ≤256KB）。",
      inputSchema: {
        type: "object",
        properties: {
          providerId: { type: "string", description: "要更换头像的 provider。" },
          dataBase64: { type: "string", maxLength: 2_900_000, description: "纯 base64 或 data URL。" },
          fileName: { type: "string", maxLength: 200, description: "原始文件名。" },
          mime: { type: "string", maxLength: 100, description: "可选声明 MIME。" },
        },
        required: ["providerId", "dataBase64"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_avatar_select",
      title: "选择内置动物头像",
      description: "仅 UI 触发：切换某个 CLI 的内置动物头像（省略 builtinId 恢复默认）。",
      inputSchema: {
        type: "object",
        properties: {
          providerId: { type: "string" },
          builtinId: { type: "string", description: "内置动物形象 id。" },
        },
        required: ["providerId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_avatar_read",
      title: "读取自定义头像",
      description: "[已弃用，请改用资源 ui://cli-team-console/avatar/{fileName}] 受控读取某个 CLI 的自定义头像。",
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
      name: "team_review_changes",
      title: "审查 Worktree 变更",
      description: "只读获取任务隔离 Worktree 的变更文件列表与 Unified Diff（不修改任何文件或 Git 引用）。",
      inputSchema: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          filePath: { type: "string", description: "可选相对文件路径，仅查看单文件 Diff。" },
          maxDiffBytes: { type: "integer", minimum: 4096, maximum: 524288, description: "最大 Diff 字节数，默认 131072。" },
        },
        required: ["taskId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: {},
    },
    {
      name: "team_merge_preview",
      title: "Worktree 合并预检",
      description: "零副作用预览 Worktree 合并结果（含主工作区脏区检查、未提交改动临时树与 git merge-tree 冲突检测）。",
      inputSchema: {
        type: "object",
        properties: {
          taskId: { type: "string" },
        },
        required: ["taskId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: {},
    },
    {
      name: "team_merge_apply",
      title: "本地安全合并 Worktree",
      description: "将已预检通过的 Worktree 变更安全合并到当前主分支（--no-ff + 备份分支 + merges.jsonl 审计），仅限 App 页面触发。",
      inputSchema: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          confirmToken: { type: "string", description: "team_merge_preview 返回的一次性合并令牌。" },
          commitMessage: { type: "string" },
          removeWorktree: { type: "boolean" },
          confirmRemoveWorktree: { type: "boolean" },
        },
        required: ["taskId", "confirmToken"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_merge_undo",
      title: "撤销本地 Worktree 合并",
      description: "仅 UI 触发：在 24 小时安全窗口内撤销已合并的 Worktree 变更。",
      inputSchema: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          preferFastReset: { type: "boolean" },
        },
        required: ["taskId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: appOnlyWriteMeta,
    },
    {
      name: "team_playbook_list",
      title: "列出协作模板",
      description: "获取内置多 CLI Playbook 模板清单（code-review-panel / plan-pk / pipeline）。",
      inputSchema: emptySchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: {},
    },
    {
      name: "team_playbook_run",
      title: "启动协作模板",
      description: "基于 Playbook 模板自动装配并行/串行 DAG 任务并派发执行。",
      inputSchema: {
        type: "object",
        properties: {
          playbookId: { type: "string", enum: ["code-review-panel", "plan-pk", "pipeline"] },
          prompt: { type: "string" },
          cwd: { type: "string" },
          providerIds: { type: "array", items: { type: "string" } },
          title: { type: "string" },
        },
        required: ["playbookId", "prompt"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: {},
    },
    {
      name: "team_doctor",
      title: "环境诊断",
      description: "一键检测 Node/Git/数据写锁/WSL 与各 CLI 健康认证状态，返回脱敏诊断报告与修复建议。",
      inputSchema: {
        type: "object",
        properties: {
          providerId: { type: "string" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: {},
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
  // V30: the 0.21 watchdog decision tool is absent in 0.20-compatible rollback mode.
  return legacy020CompatEnabled() ? tools.filter((tool) => tool.name !== "team_watchdog_decision") : tools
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
  team_config_get: READ_POLICY,
  team_config_set: { mutating: true, appOnlyWrite: true, owner: "none" },
  team_wsl_discover: READ_POLICY,
  team_skill_catalog: READ_POLICY,
  team_chat_resources: READ_POLICY,
  team_chat_close: { mutating: true, appOnlyWrite: true, owner: "task" },
  team_asset_upload: { mutating: true, appOnlyWrite: true, owner: "none" },
  team_avatar_upload: { mutating: true, appOnlyWrite: true, owner: "none" },
  team_avatar_select: { mutating: true, appOnlyWrite: true, owner: "none" },
  team_avatar_read: READ_POLICY,
  open_team_dashboard: READ_POLICY,
  open_team_global: READ_POLICY,
  open_team_thread: READ_POLICY,
  team_review_changes: { ...READ_POLICY, owner: "task" },
  team_merge_preview: { ...READ_POLICY, owner: "task" },
  team_merge_apply: { mutating: true, appOnlyWrite: true, owner: "task" },
  team_merge_undo: { mutating: true, appOnlyWrite: true, owner: "task" },
  team_playbook_list: READ_POLICY,
  team_playbook_run: WRITE_POLICY,
  team_doctor: READ_POLICY,
  team_settings: READ_POLICY,
}

function isStandaloneContext(context?: RequestContext): boolean {
  return Boolean((context as { standalone?: boolean } | undefined)?.standalone ?? process.argv.includes("--mode=standalone"))
}

function isSameSessionTask(task: TeamTask, currentSessionId?: string): boolean {
  const taskSession = typeof task.sessionId === "string" ? task.sessionId.trim() : ""
  const callerSession = typeof currentSessionId === "string" ? currentSessionId.trim() : ""
  if (!callerSession) return !taskSession
  return taskSession === callerSession
}

function computeCrossSessionSlots(tasks: readonly TeamTask[], currentSessionId?: string): CrossSessionSlots {
  const byStatus: Record<string, number> = {}
  const sessions = new Set<string>()
  let total = 0
  let active = 0
  for (const task of tasks) {
    if (isSameSessionTask(task, currentSessionId)) continue
    total += 1
    byStatus[task.status] = (byStatus[task.status] ?? 0) + 1
    if (task.status === "queued" || task.status === "running" || task.status === "waiting_approval") {
      active += 1
    }
    const sid = typeof task.sessionId === "string" ? task.sessionId.trim() : ""
    sessions.add(sid || "__sessionless__")
  }
  return { total, active, sessionCount: sessions.size, byStatus }
}

function assertTaskOwner(store: Store, taskId: string, context: RequestContext): void {
  const task = store.getTask(taskId)
  if (!task) return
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
): void {
  if (policy.appOnlyWrite) {
    assertValidAppNonce(context.sessionNonce, { strict: true, toolName: name })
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
    assertTaskOwner(deps.store, taskId, context)
  }
}

function workspaceRootsFromContext(context?: RequestContext): string[] {
  const candidates = [
    context?.cwd,
    ...(context?.additionalDirectories ?? []),
    ...(context?.workspaceRoots ?? []),
  ]
  const seen = new Set<string>()
  const result: string[] = []
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate.trim()) continue
    if (isPluginRootPath(candidate)) continue
    const resolved = path.resolve(candidate)
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved
    if (seen.has(key)) continue
    seen.add(key)
    result.push(resolved)
  }
  if (!result.length && !isPluginRootPath(process.cwd())) result.push(path.resolve(process.cwd()))
  return result
}

function resolveDelegateContext(context: RequestContext, tasks: ReadonlyArray<{ cwd?: string }>): RequestContext {
  const hostRoots = [context.cwd, ...(context.additionalDirectories ?? []), ...(context.workspaceRoots ?? [])]
    .filter((item): item is string => !!item?.trim() && !isPluginRootPath(item))
  if (hostRoots.length > 0) return context
  const taskCwd = tasks.find((t) => t.cwd?.trim())?.cwd?.trim()
  const fallbackCwd = taskCwd || process.cwd()
  return { ...context, cwd: fallbackCwd, additionalDirectories: [], workspaceRoots: [] }
}

async function buildSnapshot(
  deps: ToolDependencies,
  eventLimit = 80,
  currentSessionId?: string,
  refreshMs = 0,
  workspaceRoots?: string[],
  deltaOptions?: { sinceRevision?: number; incremental?: boolean; includeCrossSession?: boolean; standaloneMode?: boolean },
): Promise<TeamSnapshot> {
  const started = performance.now()
  const allRecentTasks = deps.store.listTasks().slice(-100)
  const includeCrossSession = deltaOptions?.includeCrossSession === true
  const crossSessionSlots = computeCrossSessionSlots(allRecentTasks, currentSessionId)
  const visibleTasks = includeCrossSession
    ? allRecentTasks
    : allRecentTasks.filter((task) => isSameSessionTask(task, currentSessionId))
  const incremental = deltaOptions?.incremental === true &&
    featureEnabled("incrementalSnapshot") &&
    typeof deltaOptions?.sinceRevision === "number" &&
    deltaOptions.sinceRevision > 0 &&
    deltaOptions.sinceRevision < deps.store.revision
  const order = visibleTasks.map((task) => task.id)
  const pendingSeed = collectPendingSeed(deps.store)
  const selectedTasks = incremental
    ? visibleTasks.filter((task) =>
        deps.store.taskRevision(task.id) > (deltaOptions?.sinceRevision ?? 0) ||
        (pendingSeed.length > 0 && task.status === "waiting_approval"),
      )
    : visibleTasks
  const taskList = selectedTasks.map((task) => {
    const projected = publicTask(task, eventLimit, { compact: true })
    if (includeCrossSession && !isSameSessionTask(task, currentSessionId)) {
      projected.hostIsolated = true
    }
    return projected
  })
  // 为当前所有 waiting_approval 任务的待审请求统一注入同源 batchDigest，确保 UI 批量确认与后端校验完全一致。
  // 增量分支同步包含全部 waiting_approval 任务，避免未变更的待审任务在客户端保留旧摘要。
  if (pendingSeed.length > 0) {
    const batchDigest = computeApprovalBatchDigest(pendingSeed)
    for (const task of taskList) {
      if (task.status !== "waiting_approval") continue
      if (task.approval && task.approval.status === "pending") {
        task.approval = { ...task.approval, batchDigest }
      }
      if (task.pendingApprovals?.length) {
        task.pendingApprovals = task.pendingApprovals.map((item) =>
          item.status === "pending" ? { ...item, batchDigest } : item,
        )
      }
    }
  }
  const [skillCatalog, snapshotAssets, snapshotAvatars] = await Promise.all([
    skillCatalogEntries(deps.store.config),
    buildSnapshotAssets(deps.store, false),
    buildSnapshotAvatarsWithPocket(deps.store),
  ])
  const snapshot = {
    revision: deps.store.revision,
    epoch: deps.store.epoch,
    currentSessionId,
    config: deps.store.config,
    runs: deps.store.runs.slice(-50),
    tasks: taskList,
    health: deps.store.health,
    installJobs: deps.health.listInstallJobs(40),
    // Read-only shadow compare: both projections are derived from the same
    // task facts, the differences are reported and never written back.
    flowDiagnostics: buildFlowDiagnostics(
      visibleTasks,
      deps.store.runs.slice(-50).flatMap((run) => run.taskIds),
    ),
    ...(deltaOptions?.standaloneMode ? { standaloneMode: true } : {}),
    crossSessionSlots,
    scheduler: deps.tasks.schedulerInfo(),
    skillCatalog,
    ...(workspaceRoots?.length ? { workspaceRoots } : {}),
    assets: {
      ...snapshotAssets,
      avatars: snapshotAvatars,
    },
    features: { ...featureFlags(), avatarCustomUpload: avatarCustomUploadEnabled() },
    // Always present: process identity is a read-only diagnostic and is not
    // gated by any feature switch.
    serverIdentity: serverIdentity(),
  }
  const snapshotMs = Number((performance.now() - started).toFixed(2))
  const perf: SnapshotPerf = {
    refreshMs: Number(refreshMs.toFixed(2)),
    snapshotMs,
    totalMs: Number((refreshMs + snapshotMs).toFixed(2)),
    taskCount: taskList.length,
  }
  const result: TeamSnapshot = incremental
    ? {
        ...snapshot,
        delta: {
          incremental: true,
          baseRevision: deltaOptions?.sinceRevision ?? 0,
          revision: deps.store.revision,
          order,
          changedTaskIds: taskList.map((task) => task.id),
          full: false,
        },
        _perf: perf,
      }
    : { ...snapshot, _perf: perf }
  if (featureEnabled("snapshotDiskCache") && !incremental) {
    saveSnapshotCache(deps.store.paths, result)
  } else if (!featureEnabled("snapshotDiskCache")) {
    // 开关关闭时必须清掉磁盘旧快照：否则下次启动快路径仍会回放旧缓存，
    // 表现为“关掉首屏缓存却仍看到旧数据”。
    clearSnapshotCache(deps.store.paths)
  }
  recordMetric(deps.store.paths, "snapshot", {
    refreshMs: perf.refreshMs,
    snapshotMs: perf.snapshotMs,
    totalMs: perf.totalMs,
    taskCount: perf.taskCount,
    revision: deps.store.revision,
    incremental: incremental ? 1 : 0,
  })
  return result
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
  const snapshot = await buildSnapshot(
    deps,
    80,
    context?.sessionId,
    0,
    workspaceRootsFromContext(context),
    { standaloneMode: isStandaloneContext(context) },
  )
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
      "scopePaths",
      "reasoningEffort",
      "contextWindow",
      "origin",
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
  const scopePaths = stringArray(raw.scopePaths, `tasks[${index}].scopePaths`, 32)
    .map((item, pathIndex) => assertPlainText(item, `tasks[${index}].scopePaths[${pathIndex}]`, 512).trim())
    .filter(Boolean)
  const reasoningEffort = optionalString(raw.reasoningEffort, `tasks[${index}].reasoningEffort`, 64)?.trim() || undefined
  const contextWindow = optionalString(raw.contextWindow, `tasks[${index}].contextWindow`, 64)?.trim() || undefined
  const origin = raw.origin
  if (origin !== undefined && origin !== "delegate" && origin !== "chat") {
    throw new Error(`tasks[${index}].origin 只能是 delegate 或 chat`)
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
    ...(scopePaths.length ? { scopePaths } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(origin ? { origin } : {}),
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
    const refreshStart = performance.now()
    await deps.store.refreshFromDisk()
    const refreshMs = performance.now() - refreshStart
    const args = requireArgs(rawArgs)
    const policy = TOOL_POLICIES[name]
    if (!policy) return fail(`未知工具: ${name}`)
    assertToolPolicy(name, policy, args, context, deps)
    switch (name) {
      case "team_snapshot": {
        assertKeys(args, ["refreshHealth", "sessionId", "includeCrossSession", "sinceRevision", "sinceEpoch", "incremental", "eventLimit"], name)
        if (args.refreshHealth !== undefined && typeof args.refreshHealth !== "boolean") throw new Error("refreshHealth 必须是布尔值")
        if (args.includeCrossSession !== undefined && typeof args.includeCrossSession !== "boolean") throw new Error("includeCrossSession 必须是布尔值")
        if (args.incremental !== undefined && typeof args.incremental !== "boolean") throw new Error("incremental 必须是布尔值")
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
        // unchanged 必须同时匹配 revision 与本进程 epoch：新进程 revision 又从 1 起，
        // 只看 revision 会把重启后的新任务当成“无变化”而过滤掉。
        const sinceEpoch = args.sinceEpoch === undefined ? undefined : assertPlainText(args.sinceEpoch, "sinceEpoch", 120).trim()
        const sameEpoch = sinceEpoch === undefined || sinceEpoch === deps.store.epoch
        if (sinceRevision !== undefined && !args.refreshHealth && sameEpoch && deps.store.revision === sinceRevision) {
          return ok(`团队快照无变化（revision=${deps.store.revision}）。`, {
            unchanged: true,
            revision: deps.store.revision,
            epoch: deps.store.epoch,
            _perf: {
              refreshMs: Number(refreshMs.toFixed(2)),
              snapshotMs: 0,
              totalMs: Number(refreshMs.toFixed(2)),
              taskCount: deps.store.listTasks().length,
            },
          })
        }
        if (args.refreshHealth) {
          const enabled = Object.values(deps.store.config.providers).filter((provider) => provider.enabled).map((provider) => provider.id)
          await deps.health.probeMany(enabled, { checkUpdate: false, signal: context.signal })
        }
        const snapshot = await buildSnapshot(
          deps,
          eventLimit,
          requestedSession || context.sessionId,
          refreshMs,
          workspaceRootsFromContext(context),
          {
            sinceRevision,
            incremental: args.incremental === true,
            includeCrossSession: args.includeCrossSession === true,
            standaloneMode: isStandaloneContext(context),
          },
        )
        const perf = snapshot._perf
        recordMetric(deps.store.paths, "team_snapshot_served", {
          sinceRevision: sinceRevision ?? null,
          revision: snapshot.revision,
          taskCount: snapshot.tasks.length,
          incremental: isRecord(snapshot.delta) ? 1 : 0,
          totalMs: perf?.totalMs ?? null,
          refreshMs: perf?.refreshMs ?? null,
          snapshotMs: perf?.snapshotMs ?? null,
        })
        return ok(snapshotText(snapshot), { ...snapshot })
      }
      case "team_task_detail": {
        assertKeys(args, ["taskId", "eventLimit", "eventOffset", "resultOffset", "resultLimit", "fullResult", "takeoverPreview", "takeoverProviderId"], name)
        const taskId = assertId(args.taskId, "taskId")
        const eventLimit = args.eventLimit === undefined ? 200 : Number(args.eventLimit)
        if (!Number.isInteger(eventLimit) || eventLimit < 1 || eventLimit > 2000) throw new Error("eventLimit 必须是 1..2000 的整数")
        const eventOffset = args.eventOffset === undefined ? undefined : Number(args.eventOffset)
        if (eventOffset !== undefined && (!Number.isInteger(eventOffset) || eventOffset < 0)) throw new Error("eventOffset 必须是非负整数")
        const resultOffset = args.resultOffset === undefined ? undefined : Number(args.resultOffset)
        if (resultOffset !== undefined && (!Number.isInteger(resultOffset) || resultOffset < 0)) throw new Error("resultOffset 必须是非负整数")
        const resultLimit = args.resultLimit === undefined ? undefined : Number(args.resultLimit)
        if (resultLimit !== undefined && (!Number.isInteger(resultLimit) || resultLimit < 1024 || resultLimit > 524288)) {
          throw new Error("resultLimit 必须是 1024..524288 的整数")
        }
        const fullResult = args.fullResult === true
        const takeoverPreview = args.takeoverPreview === true
        const takeoverProviderId = args.takeoverProviderId === undefined
          ? undefined
          : assertPlainText(args.takeoverProviderId, "takeoverProviderId", 80).trim()
        const page = await deps.tasks.detailPage(taskId, { eventLimit, eventOffset, resultOffset, resultLimit, fullResult })
        if (!page) return fail(`任务不存在: ${taskId}`)
        let { task } = page
        const { truncation } = page
        if (task.status === "waiting_approval") {
          const pendingSeed = collectPendingSeed(deps.store)
          if (pendingSeed.length > 0) {
            const batchDigest = computeApprovalBatchDigest(pendingSeed)
            task = {
              ...task,
              ...(task.approval?.status === "pending" ? { approval: { ...task.approval, batchDigest } } : {}),
              ...(task.pendingApprovals?.length
                ? {
                    pendingApprovals: task.pendingApprovals.map((item) =>
                      item.status === "pending" ? { ...item, batchDigest } : item,
                    ),
                  }
                : {}),
            }
          }
        }
        const run = deps.store.getRun(task.runId) ?? null
        const tail = task.events.slice(-6).map((event) => `[${event.type}] ${truncateBytes(event.text, 800)}`).join("\n")
        const pendingNote = task.pendingApprovals?.length
          ? `\n待审队列(${task.pendingApprovals.length})：${task.pendingApprovals.map((a) => `${a.id}[${a.riskLevel ?? "low"}] ${oneLine(a.question, 160)}`).join("；")}`
          : ""
        const truncNote = truncation.hasMoreResult || truncation.hasMoreEvents
          ? `\n分页元数据：result ${truncation.resultReturnedBytes}/${truncation.resultTotalBytes}B (offset=${truncation.resultOffset}, hasMore=${truncation.hasMoreResult})；events ${truncation.eventsReturned}/${truncation.eventsTotal} (offset=${truncation.eventOffset}, hasMore=${truncation.hasMoreEvents})`
          : ""
        const explicitSlice = fullResult || resultOffset !== undefined || resultLimit !== undefined
        const header = explicitSlice
          ? `- ${task.id} | ${task.providerName} | ${task.status} | ${task.title}${task.result ? `\n结果: ${task.result}` : ""}${task.error ? `\n错误: ${truncateBytes(task.error, 800)}` : ""}`
          : taskStatusSummary(task)
        let takeoverRelay: TakeoverRelaySnapshot | undefined
        let takeoverCheck: { canTakeover: boolean; reason?: string } | undefined
        if (takeoverPreview) {
          const rawTask = deps.store.getTask(taskId) ?? task
          const built = buildTakeoverRelay(rawTask, deps.store.listTasks())
          takeoverRelay = { taskId: rawTask.id, ...built, createdAt: new Date().toISOString() }
          if (takeoverProviderId) {
            takeoverCheck = validateTakeoverTarget(deps.store, rawTask, takeoverProviderId as TeamTask["providerId"])
          }
        }
        const previewNote = takeoverRelay
          ? `\n接盘预览：included=${takeoverRelay.includedTaskIds.length}, redactions=${takeoverRelay.redactionCount}, truncated=${takeoverRelay.truncated}, digest=${takeoverRelay.contextDigest.slice(0, 12)}`
          : ""
        return ok(`${header}${pendingNote}${tail ? `\n最近事件：\n${tail}` : ""}${truncNote}${previewNote}`, {
          task,
          run,
          truncation,
          ...(takeoverRelay ? { takeoverRelay } : {}),
          ...(takeoverCheck ? { takeoverCheck } : {}),
        })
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
        const waited = await deps.tasks.wait(taskIds, runId, timeoutMs, waitFor, context.signal)
        const tasks = waited.tasks.map((task) => {
          const since = sinceSeq[task.id] ?? 0
          const events = task.events.filter((event) => event.seq > since).slice(-200)
          return { ...taskSummary(task), events }
        })
        const approvalLines = waited.tasks.flatMap((task) => {
          if (task.status !== "waiting_approval") return []
          const queue = task.pendingApprovals?.length ? task.pendingApprovals : task.approval ? [task.approval] : []
          return queue
            .filter((item) => item.status === "pending")
            .slice(0, 4)
            .map(
              (item) =>
                `  [待审 ${item.id} | ${item.riskLevel ?? "high_risk"}${item.escalatedToUser ? " | 已升级用户" : ""}] ${item.command ? `cmd=${oneLine(item.command, 120)} ` : ""}${oneLine(item.question, 160)}`,
            )
        })
        const text = [
          waited.cancelled
            ? `等待已取消（${waited.waitedMs}ms）`
            : waited.waitingApproval
              ? `等待宿主审批（${waited.waitedMs}ms）：请立即调用 team_host_review_approval 一审（低危 allow / 偏离 deny / 高危 escalate）`
              : waited.timedOut
                ? `等待超时（${waited.waitedMs}ms）`
                : `等待完成（${waited.waitedMs}ms）`,
          ...waited.tasks.map(taskStatusSummary),
          ...approvalLines,
        ].join("\n")
        return ok(text, {
          timedOut: waited.timedOut,
          cancelled: waited.cancelled === true,
          waitingApproval: waited.waitingApproval === true,
          waitedMs: waited.waitedMs,
          tasks,
        })
      }
      case "team_delegate": {
        assertKeys(args, ["title", "tasks", "executionMode"], name)
        if (!Array.isArray(args.tasks)) throw new Error("tasks 必须是数组")
        const requestTitle = args.title === undefined ? undefined : assertPlainText(args.title, "title", 1000)
        const executionMode = optionalExecutionMode(args.executionMode, "executionMode")
        const tasks = args.tasks.map(parseDelegateTask)
        if (process.platform === "win32") {
          const cfg = deps.store.config
          for (const item of tasks) {
            const pid = item.memberId ? cfg.members?.[item.memberId]?.providerId : item.providerId
            if (!pid || pid === "auto") continue
            const p = cfg.providers[pid]
            const exec = p ? (p.custom?.executable?.trim() || p.executable) : ""
            const rawCwd = (item.cwd ?? context.cwd ?? "").trim()
            if (p && !exec.startsWith("/") && rawCwd.startsWith("/")) {
              throw new Error(`Windows CLI（${p.name}）与 WSL 已彻底隔离，不接受 Linux 路径 ${rawCwd}；请改用 WSL CLI 或传入 Windows 目录`)
            }
          }
        }
        const delegateContext = resolveDelegateContext(context, tasks)
        const result = await deps.tasks.delegate(
          { title: requestTitle, executionMode, tasks: tasks as DelegateInput["tasks"] },
          delegateContext,
        )
        const structuredTasks = result.tasks.map((task) => taskSummary(task))
        return ok(delegatedText(result), {
          run: result.run,
          tasks: structuredTasks,
        })
      }
      case "team_send": {
        assertKeys(args, ["taskId", "prompt", "model", "reasoningEffort", "contextWindow", "skillIds", "mode"], name)
        const taskId = assertId(args.taskId, "taskId")
        const prompt = assertPlainText(args.prompt, "prompt", 200 * 1024)
        const model = optionalString(args.model, "model", 200)
        const reasoningEffort = optionalString(args.reasoningEffort, "reasoningEffort", 64)
        const contextWindow = optionalString(args.contextWindow, "contextWindow", 64)
        const skillIds = args.skillIds === undefined ? undefined : stringArray(args.skillIds, "skillIds", 16)
        if (skillIds) {
          for (const id of skillIds) {
            if (!isValidId(id)) throw new Error(`skillIds 含无效 id: ${id}`)
          }
        }
        const mode = args.mode
        if (mode !== undefined && mode !== "read" && mode !== "edit") throw new Error("mode 只能是 read 或 edit")
        const task = await deps.tasks.send(taskId, prompt, context, {
          ...(model !== undefined ? { model } : {}),
          ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          ...(skillIds !== undefined ? { skillIds } : {}),
          ...(mode !== undefined ? { mode } : {}),
        })
        return ok(`已追加指令并重新排队：\n${taskStatusSummary(task)}`, { task: taskSummary(task) })
      }
      case "team_watchdog_decision": {
        assertKeys(args, ["taskId", "action", "extendMs"], name)
        const taskId = assertId(args.taskId, "taskId")
        const action = args.action
        if (action !== "continue" && action !== "extend" && action !== "terminate") throw new Error("action 只能是 continue、extend 或 terminate")
        const extendMs = args.extendMs === undefined ? 300_000 : Number(args.extendMs)
        if (!Number.isFinite(extendMs) || extendMs < 1000 || extendMs > 3_600_000) throw new Error("extendMs 必须是 1000..3600000 的整数")
        const task = await deps.tasks.decideWatchdog(taskId, action, extendMs)
        return ok(`看门狗决定已应用：${action}`, { task: taskSummary(task) })
      }
      case "team_task_retry": {
        assertKeys(args, ["taskId", "reason"], name)
        const taskId = assertId(args.taskId, "taskId")
        const reason = optionalString(args.reason, "reason", 500)
        const task = await deps.tasks.retry(taskId, reason)
        return ok(`已原地重试并重新排队：\n${taskStatusSummary(task)}`, { task: taskSummary(task) })
      }
      case "team_task_takeover": {
        assertKeys(args, ["taskId", "providerId", "reason", "contextDigest"], name)
        const taskId = assertId(args.taskId, "taskId")
        const providerId = assertPlainText(args.providerId, "providerId", 80).trim() as TeamTask["providerId"]
        const reason = optionalString(args.reason, "reason", 500)
        if (args.contextDigest !== undefined) {
          const expectedDigest = assertPlainText(args.contextDigest, "contextDigest", 128).trim()
          const targetTask = deps.store.getTask(taskId)
          if (!targetTask) throw new Error(`任务不存在: ${taskId}`)
          const fresh = buildTakeoverRelay(targetTask, deps.store.listTasks())
          if (!expectedDigest || expectedDigest !== fresh.contextDigest) {
            throw new Error("接盘上下文摘要不匹配（TOCTOU），请重新预览后再确认接盘")
          }
        }
        const result = await deps.tasks.takeover(taskId, providerId, reason)
        return ok(`已换人接盘并重新排队：\n${taskStatusSummary(result.task)}`, {
          task: taskSummary(result.task),
          context: result.context,
        })
      }
      case "team_approve": {
        assertKeys(args, ["taskId", "approvalId", "decision", "note", "command"], name)
        const taskId = assertId(args.taskId, "taskId")
        const approvalId = args.approvalId === undefined ? undefined : assertId(args.approvalId, "approvalId")
        const decision = args.decision
        if (decision !== "allow" && decision !== "deny") throw new Error("decision 只能是 allow 或 deny")
        const note = optionalString(args.note, "note", 1000)
        const command = optionalString(args.command, "command", 4000)
        // appOnly 工具强制固定 actor="user"，防止混淆代理越权。
        const task = await deps.tasks.approve(taskId, decision, {
          actor: "user",
          approvalId,
          note,
          command,
        })
        return ok(`已回传授权决定：${decision}\n${taskStatusSummary(task)}`, { task: publicTask(task, 80) })
      }
      case "team_approve_batch": {
        assertKeys(args, ["decision", "batchDigest", "items", "note"], name)
        const decision = args.decision
        if (decision !== "allow" && decision !== "deny") throw new Error("decision 只能是 allow 或 deny")
        const batchDigest = assertPlainText(args.batchDigest, "batchDigest", 64).trim()
        if (!batchDigest) throw new Error("batchDigest 不能为空")
        if (!Array.isArray(args.items) || !args.items.length || args.items.length > 32) {
          throw new Error("items 必须是 1..32 个待审项")
        }
        const items = args.items.map((rawItem, index) => {
          if (!isRecord(rawItem)) throw new Error(`items[${index}] 必须是对象`)
          assertKeys(rawItem, ["taskId", "approvalId", "command"], `items[${index}]`)
          const taskId = assertId(rawItem.taskId, `items[${index}].taskId`)
          const approvalId = assertId(rawItem.approvalId, `items[${index}].approvalId`)
          const command = optionalString(rawItem.command, `items[${index}].command`, 4000)
          return { taskId, approvalId, ...(command ? { command } : {}) }
        })
        const note = optionalString(args.note, "note", 1000)
        const updated = await deps.tasks.approveBatch({ items, decision, batchDigest, note })
        return ok(
          `已完成批量审批（${decision}，共 ${updated.length} 项，摘要 ${batchDigest}）`,
          { batchDigest, tasks: updated.map((task) => publicTask(task, 80)) },
        )
      }
      case "team_host_review_approval": {
        assertKeys(args, ["taskId", "approvalId", "action", "hostAssessment", "note"], name)
        const taskId = assertId(args.taskId, "taskId")
        const approvalId = args.approvalId === undefined ? undefined : assertId(args.approvalId, "approvalId")
        const action = args.action
        if (action !== "allow" && action !== "deny" && action !== "escalate") {
          throw new Error("action 只能是 allow、deny 或 escalate")
        }
        const hostAssessment = assertPlainText(args.hostAssessment, "hostAssessment", 1000).trim()
        if (!hostAssessment) throw new Error("hostAssessment 不能为空")
        const note = optionalString(args.note, "note", 1000)
        const task = await deps.tasks.hostReviewApproval({
          taskId,
          approvalId,
          action,
          hostAssessment,
          note,
        })
        return ok(`宿主一审完成（${action}）：\n${taskStatusSummary(task)}`, { task: publicTask(task, 80) })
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
        const health = await deps.health.probeMany(ids, { checkUpdate, force: true, signal: context.signal })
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
          const models = await (await import("./models.js")).discoverProviderModels(provider, {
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
            const discovered = await (await import("./models.js")).discoverProviderModels(provider, {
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
          `配置：selectionMode=${config.selectionMode}，maxParallel=${config.maxParallel}，maxParallelPerProvider=${config.maxParallelPerProvider ?? 2}，defaultView=${config.defaultView}，dialogLayout=${config.dialogLayout}`,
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
          `配置已更新：selectionMode=${config.selectionMode}，maxParallel=${config.maxParallel}，maxParallelPerProvider=${config.maxParallelPerProvider ?? 2}，defaultView=${config.defaultView}。`,
          { config },
        )
      }
      case "team_wsl_discover": {
        assertKeys(args, ["distro"], name)
        const distro = args.distro === undefined ? undefined : assertPlainText(args.distro, "distro", 64)
        const result = await discoverWslClis(deps.store, distro)
        const summary = !result.available
          ? result.note || "WSL 不可用"
          : `WSL ${result.distro} 扫描完成，发现 ${result.commands.length} 个 CLI。`
        return ok(summary, result as unknown as Record<string, unknown>)
      }
      case "team_skill_catalog": {
        assertKeys(args, [], name)
        const catalog = await skillCatalogEntries(deps.store.config)
        const text = catalog.length
          ? catalog.map((skill) => `- ${skill.id} [${skill.source}] ${skill.name}: ${skill.description}`).join("\n")
          : "没有可用技能。"
        return ok(text, { skills: catalog })
      }
      case "team_chat_resources": {
        assertKeys(args, ["providerId"], name)
        const providerId = args.providerId === undefined ? undefined : assertId(args.providerId, "providerId")
        const workspaceRoots = workspaceRootsFromContext(context)
        const [rawSkills, mcpServers] = await Promise.all([
          dualSourceSkillCatalog(deps.store.config, { providerId }),
          (await import("./mcp-discovery.js")).discoverHostMcpServers({ workspaceDirs: workspaceRoots }),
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
      case "team_chat_close": {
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
      case "open_team_dashboard":
        assertKeys(args, [], name)
        return await openSnapshot(deps, "已打开团队大屏", context)
      case "open_team_global":
        assertKeys(args, [], name)
        return await openSnapshot(deps, "已打开团队控制台（全局）", context)
      case "open_team_thread":
        assertKeys(args, [], name)
        return await openSnapshot(deps, "已打开会话团队视图", context)
      case "team_review_changes": {
        assertKeys(args, ["taskId", "filePath", "maxDiffBytes"], name)
        const taskId = assertId(args.taskId, "taskId")
        const filePath = optionalString(args.filePath, "filePath", 512)
        const maxDiffBytes = args.maxDiffBytes === undefined ? undefined : Number(args.maxDiffBytes)
        if (maxDiffBytes !== undefined && (!Number.isInteger(maxDiffBytes) || maxDiffBytes < 4096 || maxDiffBytes > 524288)) {
          throw new Error("maxDiffBytes 必须是 4096..524288 的整数")
        }
        const { reviewWorktreeChanges } = await import("./worktree-merge.js")
        const review = await reviewWorktreeChanges(deps.store, { taskId, filePath, maxDiffBytes })
        return ok(
          `Worktree ${review.branch ?? review.taskId} 共 ${review.files.length} 个变更文件（Diff ${review.totalDiffBytes}B${review.diffTruncated ? "，已截断" : ""}）。`,
          { ...review },
        )
      }
      case "team_merge_preview": {
        assertKeys(args, ["taskId"], name)
        const taskId = assertId(args.taskId, "taskId")
        const { previewWorktreeMerge } = await import("./worktree-merge.js")
        const preview = await previewWorktreeMerge(deps.store, { taskId })
        return ok(
          preview.canMerge
            ? `合并预检通过：${preview.changedFiles.length} 个变更文件无冲突，主工作区干净。`
            : `合并预检未就绪：${preview.reason ?? "存在阻塞项"}`,
          { ...preview },
        )
      }
      case "team_merge_apply": {
        assertKeys(args, ["taskId", "confirmToken", "commitMessage", "removeWorktree", "confirmRemoveWorktree"], name)
        const taskId = assertId(args.taskId, "taskId")
        const confirmToken = assertPlainText(args.confirmToken, "confirmToken", 200).trim()
        const commitMessage = optionalString(args.commitMessage, "commitMessage", 500)
        const removeWorktree = args.removeWorktree === true
        const confirmRemoveWorktree = args.confirmRemoveWorktree === true
        const { applyWorktreeMerge } = await import("./worktree-merge.js")
        const merged = await applyWorktreeMerge(deps.store, {
          taskId,
          confirmToken,
          commitMessage,
          removeWorktree,
          confirmRemoveWorktree,
        })
        return ok(
          `已安全合并到主分支（commit ${merged.mergeCommit.slice(0, 7)}，备份 ${merged.backupRef}${merged.worktreeRemoved ? "，worktree 已清理" : ""}）。`,
          { ...merged },
        )
      }
      case "team_merge_undo": {
        assertKeys(args, ["taskId", "preferFastReset"], name)
        const taskId = assertId(args.taskId, "taskId")
        const preferFastReset = args.preferFastReset === true
        const { undoWorktreeMerge } = await import("./worktree-merge.js")
        const undone = await undoWorktreeMerge(deps.store, { taskId, preferFastReset })
        return ok(
          `已撤销合并（${undone.method === "reset_merge" ? "git reset --merge" : "git revert -m 1"}，提交 ${undone.revertCommit.slice(0, 7)}）。`,
          { ...undone },
        )
      }
      case "team_playbook_list": {
        assertKeys(args, [], name)
        const { listPlaybooks } = await import("../shared/playbooks.js")
        const playbooks = listPlaybooks()
        return ok(
          `内置 Playbooks（共 ${playbooks.length} 套）：${playbooks.map((p) => `${p.id}（${p.title}）`).join("、")}`,
          { playbooks },
        )
      }
      case "team_playbook_run": {
        assertKeys(args, ["playbookId", "prompt", "cwd", "providerIds", "title"], name)
        const playbookId = assertPlainText(args.playbookId, "playbookId", 80).trim()
        const prompt = assertPlainText(args.prompt, "prompt", 40_000)
        const cwd = optionalString(args.cwd, "cwd", 2048)
        const title = optionalString(args.title, "title", 120)
        const requestedIds = Array.isArray(args.providerIds)
          ? args.providerIds.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim())
          : []
        const enabledIds = Object.values(deps.store.config.providers)
          .filter((provider) => provider.enabled)
          .map((provider) => provider.id)
        const providerIds = requestedIds.length ? requestedIds : enabledIds
        const { buildPlaybookDelegateInput } = await import("../shared/playbooks.js")
        const delegateInput = buildPlaybookDelegateInput(playbookId, { prompt, cwd, providerIds, title })
        const delegateContext = resolveDelegateContext(context, delegateInput.tasks)
        const delegated = await deps.tasks.delegate(delegateInput, delegateContext)
        return ok(
          `已按模板 ${playbookId} 派发 ${delegated.tasks.length} 个任务（run=${delegated.run.id}）。`,
          { playbookId, run: delegated.run, tasks: delegated.tasks.map((item) => taskSummary(item)) },
        )
      }
      case "team_doctor": {
        assertKeys(args, ["providerId"], name)
        const providerId = optionalString(args.providerId, "providerId", 80)
        const { runDoctorDiagnostics } = await import("./doctor.js")
        const report = await runDoctorDiagnostics({
          store: deps.store,
          health: deps.health,
          ...(providerId ? { providerId } : {}),
        })
        return ok(report.sanitizedTextSummary, { ...report })
      }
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

export { UI_MIME_TYPE, UI_RESOURCE_URI, publicTask, isRecord }
