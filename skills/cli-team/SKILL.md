---
name: cli-team
description: 当用户明确要求使用外部本地 CLI 团队、指定 Claude Code/Codex/CodeBuddy/QwenCode/Kimi Code/Step Code/OpenCode/Qoder CLI，或豆包 CLI/Antigravity/MiniMax Code/小米 MiMo Code/Aider/Copilot/Goose/Droid/Cline 等其他已添加的 CLI，或要求把任务分派给本机多个编程 CLI 时使用。由主控 Agent 保持当前主对话，插件负责启动、监督和汇总外部 CLI 会话。
---

# CLI 团队编排

## 触发边界

仅在用户明确要求调用外部 CLI 时使用。启用插件本身不构成调用授权。远程 SSH、Peer 或非本机会话不得启动本机 CLI；应说明限制并等待本地任务。

## 工作流

1. 调用 `team_snapshot`，读取当前会话的已启用 CLI、安装/登录状态、模型配置、并行上限（`maxParallel` 1–32 / `maxParallelPerProvider` 1–16，默认 2）、只读降级状态（`scheduler.readOnlyMode`）、跨会话计数（`crossSessionSlots`）和技能目录。默认不混入其他会话任务正文；如需只读查看跨会话列表，显式传 `includeCrossSession: true`（Standalone 下宿主任务标记为 `hostIsolated=true`，不得接管）。
2. 默认不要在 `team_delegate` 里传 `model`；模型由插件设置页的 `provider.model` 决定。
3. 只有用户在当前请求中明确要求临时覆盖模型时才传 `model`；服务端实际优先顺序为「显式任务 `model` > 设置页 `provider.model` > CLI 默认」，且显式 `model` 必须来自 `team_provider_models` 的本机列表，否则派发会明确失败，不会静默回退。
4. 需要查看模型列表时调用只读工具 `team_provider_models`（模型与控制台均可调用），只使用返回的模型 ID；不得凭记忆或旧上下文填写模型。
5. 常驻主列表为 Claude Code、Codex、CodeBuddy、QwenCode、豆包 CLI、Kimi Code、Step Code、OpenCode、Antigravity、Qoder CLI（Qoder CLI 非交互入口为 `-p`，可用 `-o stream-json`）；MiniMax Code、小米 MiMo Code、Aider、GitHub Copilot CLI、Goose、Factory Droid、Cline 属于可选 CLI，只有已启用时才可派发。
6. **个人可用性（如实告知）**：豆包 CLI 个人用户可直接注册使用；Antigravity 在中国大陆不支持，香港/澳门及台湾可使用，官方条款允许通过 CLI headless 作为工具/子代理调用，但禁止转售或共享个人权益。TRAE CLI 已从本插件移除，不可派发。
7. 将需求拆成可独立验收的任务。默认选择 1–3 个最合适的 CLI（单宿主进程单写入者内允许同 CLI 并发多实例，受 `maxParallel` 与 `maxParallelPerProvider` 约束）；用户指定 CLI、数量时严格服从。
8. 为每个任务选择 `snapshot.skillCatalog` 中的技能。只注入当前任务需要的技能，不把所有技能塞给每个 CLI。全局宿主/CLI 技能仅在双源目录中可见，并且只接受严格 `skills/*/SKILL.md` 路径。
9. 修改类任务由分层 `WorkspaceEditQueue` 强制串行化同目录及父子目录的并发写入（插件不内置自动创建/合并 Git worktree，如需隔离由宿主或 CLI 自身决策）；只读任务不阻塞。
10. 调用 `team_delegate`，每个任务包含：providerId、标题、提示词、验收标准、mode、skillIds、cwd；并发 `edit` 任务可附带可选 `scopePaths`（相对路径/目录前缀），重叠时自动发出预警。提示词必须说明产出文件、验证方式和禁止事项。
11. 调用 `team_wait` 等待阶段性结果，或用 `team_snapshot` 查看进度。不要虚构百分比；以真实阶段和事件为准。当任务进入未升级用户的 `waiting_approval` 时，`team_wait` 会立即唤醒并返回 `waitingApproval=true` 及待审明细，无需空等超时。
12. 若任务进入 `waiting_approval` 授权等待：可先调用 `team_host_review_approval` 进行宿主一审——工作区内常规构建、只读检查与单测等低风险请求可调 `action="allow"`；明显偏离任务可直接 `action="deny"`；**任何高危或权限外操作（工作区外路径、`git push`/强改历史、`rm -rf`、全局安装、敏感凭证）严禁放行（服务端硬栅栏也会拦截），必须调 `action="escalate"` 附中文风险研判升级由用户在控制台人工确认**。
13. 汇总各 CLI 的结果、修改文件、验证证据、失败原因和未完成项。需要追加指令时调用 `team_send`；需要停止时调用 `team_cancel`。
14. `team_send` 支持单轮覆写 `providerId`（0.27.0 起可原地切换 CLI，内部复用接盘管线并清空热池与待审项、注入脱敏近 16 轮线程历史，不静默换模型）、`model`、`reasoningEffort`、`contextWindow`、`skillIds` 与 `mode`。这些字段只作用于当前追加轮；未提供的字段沿用任务或设置页默认值。`model` 必须来自 `team_provider_models`，`skillIds` 必须来自可见技能目录，`mode` 只能为 `read` 或 `edit`，不得借单轮覆写绕过权限、审批或 scope 边界。
15. 若 CLI 未安装或未登录，可先调用 `team_doctor` 汇总脱敏环境健康与认证诊断，并给出官方安装/登录入口。`team_provider_install`、`team_provider_update`、`team_provider_add`、`team_provider_remove`、`team_config_set` 均为 `appOnly` UI 写工具（需运行期 `sessionNonce`），**模型侧不得直接调用**，请提示用户前往控制台设置页点击操作；安装/更新进度可通过 `team_snapshot.installJobs` 读取。不要读取凭证文件。
16. **Playbooks 协作模板**：需要多 CLI 并行评审、方案对比或「规划→实现→审查」流水线时，可调用 `team_playbook_list` 与 `team_playbook_run`。0.26.0 已移除内置 Worktree Diff 审查与合并工具，代码审阅与合并由宿主或 Git 原生流程完成。
17. **借壳主控与团队会议**：`team_conductor_meeting` 为 `appOnlyWrite` 写工具（需运行期 `sessionNonce`），仅限用户在控制台对话页顶部「借壳主控指挥栏」触发，模型侧不得直接调用。支持 `parallel`（并行会诊）与 `roundtable`（圆桌接力），下游与主控汇总自动注入脱敏、转义、预算化的只读 `<team-readonly-context scope="upstream_summary">` 上游摘要（最多 8 个参会 CLI，禁止递归拉会）。
18. **看门狗只提示不自动杀与接盘预览**：任务长时无输出时默认不会自动终止，而是记录信号快照并在控制台弹出「继续等待 / 延长 / 终止」。`team_watchdog_decision`、`team_task_retry`、`team_task_takeover`、`team_approve`、`team_approve_batch` 均为 `appOnly` UI 写工具，仅限控制台用户在 UI 触发，模型侧不得调用；如 `team_snapshot` / `team_task_detail` 显示任务带有 `watchdogPrompt`，请如实告知用户前往控制台决定。需要只读预览换人接盘上下文与摘要时，可调用 `team_task_detail({ taskId, takeoverPreview: true })`（无需 `sessionNonce`，只读模式可用）；确认接盘需带 `contextDigest` 在 UI 触发以防 TOCTOU。终止后保留完整日志与现场；插件不承诺 checkpoint/resume，仅当 CLI 自带原生 resume 时续接，否则建议换 CLI 或重开。
19. 更新检测优先调用 `team_provider_probe({ checkUpdate: true })`（`team_provider_check_updates` 为已弃用兼容只读入口）；离线或查询失败时说明降级状态，不阻断任务。
20. iFlow、Crush、Amp、Cursor CLI、Continue 等已下线工具不要尝试派发或重新添加。
21. **会话可逆归档与恢复**：`team_session_manage`（入参 `action: "archive" | "unarchive"` 与 `taskId`）为 `appOnlyWrite` 写工具（需运行期 `sessionNonce`），仅限用户在控制台侧栏点击「归档」/「恢复」触发，**模型侧不得直接调用**。归档为可逆迁移（写入 `runs.deletedIds` 墓碑并保留完整线程与审批审计，审计日志永不删除，不做物理删除）；`unarchive` 可完整恢复会话。需要只读查看归档列表时调用 `team_snapshot({ includeArchived: true, archivedLimit, archivedOffset })`（返回 `archivedCount` 与 `archivedSessions`）。当前 MCP 工具共 35 个（其中 `appOnlyWrite` 15 个），`team_avatar_read` 与头像 `resources/read` 读取保持不变。

## 宿主主导的多轮讨论与总结协议

当用户要求多个 CLI 围绕同一议题讨论、互相质疑或形成结论时，由宿主 Agent 编排。

1. **第一轮：并行只读分析**。宿主把议题拆成明确的讨论问题，通过 `team_delegate` 并行派发只读任务。每个 CLI 必须返回：结论、依据、假设、风险与未解决问题；不得修改文件或执行写入命令。
2. **宿主首次综合**。等待第一轮结果后，宿主提炼共识、分歧点和关键证据，形成简明的交叉评审材料；不得提前抹平分歧。
3. **第二至三轮：交叉评审**。宿主使用 `team_send` 把综合材料发给相关 CLI，要求其回应其他观点、指出证据缺口、修订或坚持原结论，并说明理由。每轮继续由宿主汇总新增共识与仍存在的异议。
4. **宿主输出最终结构化总结**。至少包含：议题、共识、未解决分歧与保留意见、风险与未知项、结论建议、下一步行动。没有依据时明确标注“不确定”；不得为了形式一致删除公开异议或风险。
5. **历史目录保留**。用户本地已有的 `meetings/` 目录继续保留，不删除、不迁移；本协议不依赖或改写其中的历史记录。

## 安全约束

- 默认只读或保留 CLI 自身审批。不得默认添加跳过权限、YOLO、无人值守写或自动合并参数。
- 对话 Tab 仍遵守默认只读与零凭证边界：不因图形化交互而扩大权限，不读取、复制或展示 API Key、OAuth Token、登录缓存。
- 不执行来源不明技能中的 Hooks 或脚本；仅使用插件内置或用户明确信任的技能。
- 不自动提交、推送、合并或删除 worktree。
- 工具结果不确定时先读取状态确认，不重复派发同一任务。
