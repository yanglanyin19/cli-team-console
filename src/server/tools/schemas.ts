import { readFileSync } from "node:fs"
import path from "node:path"
import { distDir } from "../paths.js"
import { UI_RESOURCE_URI } from "../ui.js"
import { isRecord } from "../util.js"
import type { JsonSchema, ToolDefinition } from "./shared.js"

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
    {
      name: "team_conductor_meeting",
      title: "发起团队会议",
      description: "仅 UI 触发：借壳指定主控 CLI 拉起多 CLI 并行会诊或圆桌接力会议，下游与主控汇总自动注入脱敏上游只读摘要。",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["topic", "workerProviderIds"],
        properties: {
          topic: { type: "string", minLength: 1, maxLength: 4000, description: "会议议题" },
          conductorProviderId: { type: "string", maxLength: 80, description: "主控借壳 CLI ID（缺省使用配置中的主控 CLI）" },
          workerProviderIds: {
            type: "array",
            minItems: 1,
            maxItems: 8,
            items: { type: "string", maxLength: 80 },
            description: "参会 CLI ID 列表",
          },
          mode: { type: "string", enum: ["parallel", "roundtable"], description: "会议模式：parallel 并行会诊 / roundtable 圆桌接力" },
          cwd: { type: "string", maxLength: 1024, description: "会议工作目录（可选）" },
          readOnly: { type: "boolean", description: "是否只读会诊（默认 true）" },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: appOnlyWriteMeta,
    },
  ]
  // 控制台 UI 会在宿主剥离 _meta 时回退携带 _appNonce；对所有 appOnlyWrite 工具注入可选参数。
  for (const tool of tools) {
    if (tool._meta?.appOnlyWrite !== true) continue
    const schema = tool.inputSchema
    const properties = isRecord(schema.properties) ? schema.properties : {}
    tool.inputSchema = {
      ...schema,
      properties: {
        ...properties,
        _appNonce: {
          type: "string",
          maxLength: 128,
          description: "控制台 UI 运行期 nonce（仅宿主剥离 _meta 时回退使用）。",
        },
      },
    }
  }
  return tools
}
