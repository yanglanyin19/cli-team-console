# CLI 团队控制台

让主控 Agent 保持当前对话，把任务分派给本机多个编程 CLI，并在一个轻量侧栏中查看任务流程、流式会话、授权请求、会议发言、安装/更新日志和 CLI 健康状态。

## 0.12.0 重点

- **会议点选顺序表**：勾选即追加、取消即移除，未勾选 = 不参会；顺序在创建时冻结为 `orderSnapshot`，会议中锁定，支持上移/下移与键盘重排；顺序表不携带任何任务归属字段。
- **主席治理与 Quorum**：可选主席开场 → 按冻结顺序轮次发言 → Final（Quorum 校验 + 主席裁决 + 纪要）；默认（`meetingAdjudicationParsing` 开启）下 `decisionStatus` 只由「主席结果 + 法定人数」决定，总结降级**不再**把裁决置为 `unavailable`，而是独立落盘 `summaryStatus`（`requiresHumanApproval` 仍保持 `true`，fail-closed）；关闭 `meetingAdjudicationParsing` 时恢复旧严格降级（总结降级/失败置为 `unavailable`），且仍不产生任何伪造异议；主席失败固定落盘 `decisionStatus='unavailable'`，**绝不自动换 CLI 顶替主席**；有效发言不足按 `partial_quorum` / `insufficient_quorum` 标记。
- **人工复核与 ADR**：会议结束后可「人类确认」或「人工覆写」裁决，只写会议自身记录；ADR Markdown 一键只读导出（复制到剪贴板 + 面板内预览），不写任何文件。
- **任务 DAG 与串并行**：增量字段 `dependsOn` / `order` / `executionMode` / `attempt`，服务端写入与读取都做环检测，成环依赖派发即拒收；区分自身失败 `failed` 与上游级联 `blocked_by_upstream`；单一事实写路径 + DAG 拓扑/旧状态双读投影，差异只输出为 shadow compare 诊断。
- **可缩放平移画布**：流程页外置视口状态，支持缩放、平移、适配与重置及键盘导航，增量 Patch 渲染；`flow.canvas` 关闭时退回静态分层泳道，**绝不影响 `flow.dataSource`**。
- **团队成员与只读上下文**：成员是 CLI 的只读投影与角色配置层，派发时冻结为不可变 `memberSnapshot`；`team_delegate` 契约不变（`memberId` 只解析为 `providerId`）；只读共享上下文按 `none` / `current_session` / `upstream_summary` 三档可见范围，白名单字段 + 二次脱敏 + 预算截断 + 非指令数据块封装。
- **每 CLI 自定义头像（默认动物保留）**：保留全部内置动物形象作为默认兜底，每个 CLI 可独立切换内置形象或上传自定义头像（服务端格式/大小/魔数硬校验、SVG 脚本与外链拦截、受控目录重命名、原子写入、旧文件清理）；统一 `AvatarView` 回退链，一律 `<img>` 渲染。
- **OpenCode 结构化 429 错误**：`CliInvocationError` 按白名单提取 `message` / `type` / `status` / `retryAfterMs`（换算 `retryAt`），429 与 `provider.free-limit` 归类为 `quota_exhausted` 且 `retryable=false`；适配器与会议引擎**零自动重试、严禁静默更换用户配置的模型**。
- **11 个正交回退开关**：`adapter.structuredErrors`、`meeting.order`、`meeting.chairGovernance`、`flow.dataSource`、`flow.canvas`、`team.memberView`、`avatar.customUpload`、`meeting.crossProcess`、`meeting.adjudicationParsing`、`antigravity.scopedHeadless`、`antigravity.acpTransport` 互相独立（`antigravity.acpTransport` 默认关闭，其余默认开启）；关闭只降级各自读/装配路径，**绝不打开第二条写路径**。

## 0.11.0 重点

- **任务流程页精简**：选中节点内只保留固定高度（约 4 行）的紧凑会话窗口，上方新增单行「当前任务摘要进度」（标题 / 阶段 / 进度 / 事件数 / 用时 / 状态）；完整会话通过「打开会话」弹窗查看，审批面板保留。
- **执行方式明示**：工具栏根据真实 `maxParallel` 与实时运行/排队状态显示「串行 · 上限 1」或「并行 · 上限 N」；同目录互斥导致实际串行时显示「实际串行（同目录互斥）」；节点带「并行中 / 排队（等待前序）/ 串行执行」徽标。
- **会议页重构**：单一「同步会话框」按轮次/发言者流式展示，单条发言默认折叠 4 行、点击展开；下方独立「结论框」显示总结者、是否 CLI 生成、时间与纪要文件路径；会议结束时纪要 Markdown 写入当前工作空间（优先会议/任务 cwd → 工作区环境变量 → server 进程 cwd），失败时显示可读原因。
- **目录调整（17 工具）**：新增 Qoder CLI 通用支持（官方安装脚本 / `qoder update` / `-p` 非交互）；按用户要求恢复 doubao / antigravity——豆包个人用户可直接注册使用，Antigravity 在中国大陆不在官方支持清单、香港/澳门及台湾可用（官方允许未修改 CLI headless 被 harness 调用）；TRAE CLI 经用户实测不可用，已移除全部支持。
- 保留一键安装/更新、更新检测、双链接、内联审批、主题与自定义配色等既有能力。

## CLI 工具（17）

### 常规列表（9）

| ID | 名称 | 可执行文件 | 一键安装渠道 | 个人可用性 |
| --- | --- | --- | --- | --- |
| claude | Claude Code | `claude` | 官方 PowerShell 安装器（npm 备选） | 是 |
| codex | Codex | `codex` | npm（winget 备选） | 是 |
| codebuddy | CodeBuddy Code | `codebuddy` | npm | 是 |
| qwen | QwenCode | `qwen` | npm | 是 |
| doubao | 豆包 CLI | `doubao` | npm（`@bytedance/doubao-cli`，显式 registry） | 是 |
| kimi | Kimi Code | `kimi` | 官方 PowerShell 安装器（npm 备选） | 是 |
| stepcode | Step Code | `step` | 官方 PowerShell 安装器 | 是 |
| opencode | OpenCode | `opencode` | npm（`@opencode/cli`） | 是 |
| antigravity | Antigravity | `agy` | 官方 PowerShell 安装器 | **有条件：中国大陆不在官方清单；香港/澳门/台湾可用；官方允许未修改 CLI headless 调用** |
| qoder | Qoder CLI | `qoder` | 官方 PowerShell 安装器（npm 备选 `@qoder-ai/qodercli`） | 个人可用（需自行登录） |

### 其他 CLI 工具（8）

| ID | 名称 | 可执行文件 | 一键安装渠道 | 个人可用性 |
| --- | --- | --- | --- | --- |
| minimax | MiniMax Code | `mcode` | 官方 PowerShell 安装器 | 是 |
| mimo | 小米 MiMo Code | `mimo` | 官方 PowerShell 安装器 | 是 |
| aider | Aider | `aider` | 官方 PowerShell 安装器 | 是 |
| copilot | GitHub Copilot CLI | `copilot` | winget | 是 |
| goose | Goose | `goose` | winget | 是 |
| droid | Factory Droid | `droid` | 官方 PowerShell 安装器 | 是 |
| cline | Cline CLI | `cline` | npm | 是 |

所有工具使用统一动物 SVG 图标，支持启用、配置、移除。设置页对受限工具显示「个人可用性提示」，不得将其宣传为个人可直接使用。

### 0.11.0 恢复清单（3，标准配置 + 一键安装）

三个恢复工具与其他内置工具**完全同构**：默认存在且启用、设置页有一键安装/一键更新、状态（未安装/安装中/已安装+版本）、流式日志、失败可读错误与完整手动命令。个人可用性风险提示独立显示，不影响安装与更新。

| ID | 工具 | 恢复后的数据来源 | 必须保留的限制说明 |
| --- | --- | --- | --- |
| doubao | 豆包 CLI | 0.10.0 审计 installDocUrl/homepageUrl/install(npm+registry)/update/checkUpdate；模型走 `doubao model list` 实时列表 | 个人用户可直接注册使用 |
| antigravity | Antigravity | 审计官方 PowerShell 安装脚本 + `agy update`；模型走 `agy models` 实时列表（不再混入旧快照）；无公开版本检测端点 | 中国大陆不支持；香港/澳门/台湾可用；官方条款允许 CLI headless 作为工具/子代理调用，禁止转售或共享权益 |
| qoder | Qoder CLI | 官方 PowerShell 安装脚本 `irm https://qoder.com/install.ps1 | iex`；`qoder update`；`npm view @qoder-ai/qodercli version` 检测；非交互 `-p`（可用 `-o text/json/stream-json`） | 官方文档已核验（docs.qoder.com）；未在本机实测安装与登录 |

### 仍移除（5）

| ID | 工具 | 移除理由 |
| --- | --- | --- |
| iflow | iFlow CLI | 官方已于 2026-04-17 停止服务 |
| crush | Crush | 无单轮非交互入口（仅 TUI/server 等） |
| amp | Sourcegraph Amp | 仅 macOS/Linux/WSL，无原生 Windows |
| cursor | Cursor CLI | 2026-11-30 并入 Grok Build，新形态未重新取证 |
| continue | Continue CLI | 被收购后停止独立运营，官方文档 404 |

移除与恢复的迁移行为：
- 恢复的 3 个工具会写回已有配置并默认启用（内置非 custom id 仍以目录值为准）；
- 仍移除的 5 个 id 与 gemini 会在归一化时丢弃，`health.json` 残留清理；
- 用户自定义 provider 即使与任何内置 id 同名也保留。

### 未纳入

- Amazon Q Developer CLI：官方 Windows 形态仍需 WSL。
- Kilo Code / Roo Code：目前只有 IDE 扩展形态。

## 任务流程增强（0.11.0）

- **任务摘要条**：选中节点顶部单行展示任务标题、当前阶段、进度百分比、事件数、已用时间和状态胶囊，超长省略。
- **紧凑会话窗口**：固定约 4 行高度、内部滚动，仅显示最近 8 条事件，文本最多 2 行省略；审批面板仍在窗口上方完整可见。
- **完整会话**：「打开会话」按钮打开弹窗，显示全部事件与审批，Esc / 点击遮罩 / 关闭按钮退出。
- **执行方式**：工具栏指示由 `snapshot.scheduler`（真实 maxParallel、运行/排队数、同 cwd 锁等待数）与任务时间区间共同推导，非写死文案；节点徽标区分并行、排队与串行。

## 会议功能

「会议」页签用于让多个已安装 CLI 围绕同一议题讨论。

1. 填写会议主题，选择至少 2 个已安装且支持非交互调用的 CLI；
2. 设置轮数（默认 2）与总结者（默认第一位参与者）；
3. 创建后各 CLI 按轮次轮流发言，每位的 prompt 包含主题、角色指令与截至当前的完整发言记录（含发言人标签）——这是 CLI 之间的通信方式；
4. 上方为单一「同步会话框」：按轮次与发言者顺序流式展示，单条发言默认折叠 4 行、点击展开，正在发言自动滚动到可见位置；
5. 下方为独立「结论框」：只显示总结者汇总，含总结者名称、是否 CLI 生成、生成时间、降级说明与纪要文件路径（可复制）；
6. 会议结束（自然完成 / 用户停止 / 失败）都会尝试把纪要写成 Markdown 到 `<工作空间>/meetings/`，文件头记录最终状态与结束时间。工作空间解析优先级：① 会议表单或工具显式指定的「纪要目录」→ ② MCP `roots/list` 返回的宿主工作区根 → ③ 兜底插件 data 目录（结论框明确写「未能解析会话工作空间，已降级到插件数据目录」）。**不再使用 server 进程 cwd**。会议表单提供可选「纪要目录」输入并显示自动解析预览（含来源）；显式目录不存在或不可写会在创建时直接报错。结论框同时显示实际目录与来源层级；写入失败标注真实原因，0.10.0 历史记录显示「该会议在 0.11.0 之前结束，未生成纪要文件」；
7. 本进程发起的会议可随时「停止会议」，立即终止当前子进程，已产生发言完整保留；他进程会议的「停止会议」按钮已禁用，服务端 `stop()` 要求本进程持有有效租约且存在本地 runtime 才会执行，本阶段没有跨进程控制通道；
8. 正常结束后由总结者 CLI 生成结构化纪要（议题 / 各方观点 / 分歧 / 结论建议）；总结失败时降级为自动摘要并明确标注「未经 CLI 总结」；会议记录持久化到插件数据目录 `meetings/`，重启后仍可回看。

约束：
- 会议「同一时刻只允许一场」已改为**跨进程文件租约**（会议目录 `.lease.json`，TTL 15 秒、心跳 5 秒，过期接管由独立 `wx` 接管锁与 `.reclaim` 回收互斥串行化校验）；运行中服务端亦每 5 秒检查并收敛租约已过期的孤儿活动会议（单飞守卫，进程退出时清理定时器）；关闭 `meetingCrossProcess` 时回退单进程锁。本阶段没有跨进程控制通道：他进程会议的「停止会议」按钮已禁用，服务端 `stop()` 要求本进程持有有效租约且存在本地 runtime 才会执行，否则拒绝（详见 ARCHITECTURE「会议模块」）。
- 会议进行中禁止对参与者执行安装/更新（互斥）；
- 单个参与者失败不会中断会议，会记录失败发言并继续；
- 每次发言要求结论先行、约 300 字以内；单条发言与整体 prompt 均有硬上限。

### 会议顺序表、主席治理与 Quorum（P0-2 / P1-3）

**顺序表（`meeting.order`）**

- 勾选即追加到顺序表末尾，取消勾选即移除；**未勾选 = 不参会**，只有调用方完全未传 `participantIds` 时才按确定性 `providerId` 目录序兜底。
- 顺序在创建时冻结为 `orderSnapshot`（`orderVersion`、`orderedParticipantIds`、`frozenAt`、`slotStates`），会议进行中锁定，表单变更只对下一场生效；支持上移/下移按钮与键盘（↑/↓/Home/End）重排，重复移动幂等。
- 顺序表只表达展示与发言序，**不携带任何任务归属字段**：`taskId`/`owner`/`assignee`/`writeback`/`delegate` 等键在会议接口任意深度出现都会被拒绝并写入审计日志。
- 主席开场（Phase 0）与最终裁决（Final）与普通发言序分离执行。

**主席治理（`meeting.chairGovernance`）**

- 创建会议时可指定主席（必须是参会者之一）。阶段机：`Phase 0 主席开场（可选）→ Round 1..N 按冻结顺序发言 → Final（Quorum 校验 + 主席裁决 + 纪要）`。
- 主席调用失败时固定落盘 `decisionStatus='unavailable'` 并保留原始错误，**绝不自动换其他 CLI 顶替主席**。默认（`meetingAdjudicationParsing` 开启）下，`decisionStatus` 只由「主席结果 + 法定人数」决定：总结降级**不再**把裁决置为 `unavailable`，而是单独落盘 `summaryStatus`（`ok` / `degraded` / `failed` / `skipped`），但 `requiresHumanApproval` 仍为 `true`（fail-closed）；关闭 `meetingAdjudicationParsing` 时恢复旧严格降级（总结降级/失败会把 `decisionStatus` 置为 `unavailable`），且**仍然不产生任何伪造异议**。
- Quorum：默认 `minValidSpeakers = ceil(参会人数 × 0.5)`；有效发言方指至少有一条 `status=done` 的普通轮次发言（主席开场/裁决不计）。低于阈值自动标记 `partial_quorum`，零有效发言标记 `insufficient_quorum`。
- 落盘字段：`chairProviderId`、`quorumConfig`、`decisionStatus`、`summaryStatus`（`ok` / `degraded` / `failed` / `skipped`）、`chairDecisionStatus`（`ok` / `failed` / `skipped` / `not_configured`）、`finalDecision`（`adoptedPoints` / `rejectedDissents` / `openRisks` / `requiresHumanApproval`）、`dissentRecords`（缺席/失败原因 + 结构化 `CliInvocationError`）、`chairFinalText`（主席终裁完整原文，独立 32KB 字符上限，不受 4000 字符显示截断约束；原始捕获 64KB 上限，超限写截断告警）与 `parseWarnings`。其中 `summaryStatus` 与 `chairDecisionStatus` **不受开关门控**，旧记录按 `summary.byCli` 与是否存在 `done` 的 `phase:'final'` 发言推导；`rejectedDissents` **只**来自主席终裁正文中成功解析的条目，缺席/失败方独立展示在 `dissentRecords` 中，**不再**自动映射进 `rejectedDissents` 或补入「未说明理由」。

**治理 UI 与人工复核（P1-3）**

- 会议详情新增「治理裁决」面板：主席身份徽标、裁决状态胶囊（已形成结论 / 部分达标 / 无有效发言 / 裁决不可用 / 人工覆写）、总结状态与主席终裁状态、Quorum 达标与缺席原因、异议对照区（采纳要点 / 未采纳异议 / 残余风险）、`需要人工确认` 标记；final 发言展开视图与治理面板均展示主席完整原文（`chairFinalText`）并标注清洗/截断状态与解析告警。
- 会议结束后提供**人类确认**（`approved`）与**人工覆写**（`override`）入口：确认只记录人工签署并清除 `requiresHumanApproval`；覆写用人工内容替换 `finalDecision`（每条 `rejectedDissents` 要求 `point` 与 `reason` 均非空）并把状态置为 `human_override`。两者都只写会议自身记录，**不写任务、配置或归属**。
- **ADR 一键导出**：只读生成 ADR Markdown（决策状态与总结/主席状态、法定人数、采纳点、未采纳异议、残余风险、缺席记录、人工确认、纪要，以及新增的「主席原始终裁」节及原文状态行），复制到剪贴板并在面板内预览；不写任何文件。
- 新增 MCP 工具：`team_meeting_human_decision`（人工确认/覆写，App 页面使用）、`team_meeting_adr`（只读 ADR 导出）、`team_meeting_diagnostics`（只读跨进程与租约诊断，不写盘）。

## 任务依赖与流程 DAG 读投影

- 任务以纯增量字段记录依赖：`dependsOn: string[]`、`order?`、`executionMode`、`attempt`，以及区分「自身失败 `failed`」与「上游失败级联跳过 `blocked_by_upstream`」。
- 服务端写入与读取执行 **DAG 环检测**，成环依赖在派发时直接拒收，UI 只做诊断展示。
- 流程页读路径有两条投影：**DAG 拓扑投影**（按 run 顺序 + `dependsOn` 拓扑分层，绝不按状态伪造因果）与**旧状态投影**（仅诊断比对用）。历史无依赖任务与独立派发任务归入 `implicit_root` 泳道并明确标注「无显式依赖」。
- 单一事实写路径不变：两条投影都只读同一份任务事实，差异只输出为诊断快照（shadow compare）。

## 团队成员视图与自定义头像

**成员（`team.memberView`）**

- 成员是 CLI 的**只读投影与角色配置层**：`memberId`、`providerId`、显示名、角色、能力标签、只读提示词模板、推荐技能、`contextScope`；派发时冻结为不可变 `memberSnapshot`，后续改名/停用不改写历史。
- `team_delegate` 契约不变：可选 `memberId` 只解析为 `providerId`，任务归属与状态回写仍是 `providerId`；成员配置**不能**扩大工具审批、沙箱或权限。
- 只读共享上下文：`none` / `current_session` / `upstream_summary` 三档可见范围，白名单字段导出 + 二次脱敏（API Key / OAuth Token / 环境变量 / 敏感路径 / PII）+ 预算截断 + `<team-readonly-context readonly="true" non-instructional="true">` 非指令数据块封装。

**头像（`avatar.customUpload`）**

- 保留全部内置动物形象作为默认兜底；每个 CLI 可独立切换内置形象或上传自定义头像（服务端强制格式/大小/魔数校验、SVG 脚本与外链拦截、受控目录重命名、原子写入、旧文件清理）。
- 统一 `AvatarView` 回退链：自定义头像 → 该 CLI 内置动物形象 → 全局默认动物形象 → 文字徽章；一律 `<img>` 渲染，零内联 SVG、零破图。

## 结构化 CLI 错误

- `CliInvocationError`：`errorType`/`code`、`message`、`httpStatus?`、`retryAfterMs?`、`retryAt?`、`retryable`、`category`（`rate_limit` / `quota_exhausted` / `auth` / `timeout` / `process_error` / `unknown`）、`rawSummary?`。
- 只按白名单提取字段并截断（≤ 500 字符），**绝不透传请求头、凭证或原始响应体**；非法 `response.body` 不抛异常，正常降级为可读文本。
- 429 / `provider.free-limit` / `FreeUsageLimitError` 标记为不可立即重试，适配器与会议引擎**零重试**，且**严禁静默更换用户配置的模型**。
- 会议缺席归因、任务日志与治理面板都展示可读原因（如 `HTTP 429 · 免费额度耗尽 · 预计约 17 小时 4 分 50 秒后可重试`）。

## 正交回退开关清单

所有开关互相独立；除 `antigravity.acpTransport`（默认关闭，仅灰度预留）外均默认开启。关闭只降级各自的读/装配路径，**绝不打开第二条写路径**，单一任务/会议写路径保持唯一。开关值通过 `team_snapshot.features` 暴露给 UI，UI 缺失字段时按文档默认值处理。

| 开关名 | 快照字段 | 关闭环境变量 | 关闭后的确定性降级行为 |
| --- | --- | --- | --- |
| `adapter.structuredErrors` | `features.adapterStructuredErrors` | `CLI_TEAM_ADAPTER_STRUCTURED_ERRORS=0` | 仅退回基础错误文本抽取与展示；仍禁止静默换模型、仍零重试 |
| `meeting.order` | `features.meetingOrder` | `CLI_TEAM_MEETING_ORDER=0` | 前端隐藏重排控件；服务端忽略提交顺序，回退确定性 `providerId` 目录序（参会名单与权责隔离守卫不变） |
| `meeting.chairGovernance` | `features.chairGovernance` | `CLI_TEAM_MEETING_CHAIR_GOVERNANCE=0` | 跳过主席开场与最终裁决，退化为普通顺序讨论（不写主席裁决相关字段 `chairProviderId` / `quorumConfig` / `decisionStatus` / `finalDecision` / `dissentRecords`，但阶段状态字段 `summaryStatus` / `chairDecisionStatus` 仍会落盘以保证新旧记录不混用）；历史治理字段只读展示、人工确认/覆写入口关闭 |
| `flow.dataSource` | `features.flowDataSource` | `CLI_TEAM_FLOW_DATA_SOURCE=0` | 流程读路径切回旧状态投影；单一事实写路径与增量字段不受影响 |
| `flow.canvas` | `features.flowCanvas` | `CLI_TEAM_FLOW_CANVAS=0` | 流程视图退回静态分层泳道：缩放、平移、键盘导航与增量渲染全部停用；读投影与写路径不受影响，**绝不回退 `flow.dataSource`** |
| `team.memberView` | `features.memberView` | `CLI_TEAM_MEMBER_VIEW=0` | UI 回退 Provider 基础视图；派发不冻结成员快照、不装配成员 brief 与协作上下文；`team_delegate` 契约不变 |
| `avatar.customUpload` | `features.avatarCustomUpload` | `CLI_TEAM_AVATAR_CUSTOM_UPLOAD=0` | 隐藏并拒绝自定义头像上传，全部回退内置动物形象；已保存配置保持只读 |
| `meeting.crossProcess` | `features.meetingCrossProcess` | `CLI_TEAM_MEETING_CROSS_PROCESS=0` | 回退单进程会议锁与现有磁盘刷新；只读诊断（进程身份、数据目录来源、`team_meeting_diagnostics`）不受影响 |
| `meeting.adjudicationParsing` | `features.meetingAdjudicationParsing` | `CLI_TEAM_MEETING_ADJUDICATION_PARSING=0` | 恢复旧严格降级（总结降级/失败会把 `decisionStatus` 置为 `unavailable`），仅展示主席原始正文、不写结构化裁决，且仍不产生任何伪造异议；`summaryStatus` / `chairDecisionStatus` 不受开关门控 |
| `antigravity.scopedHeadless` | `features.antigravityScopedHeadless` | `CLI_TEAM_AGY_SCOPED_HEADLESS=0` | 不生成会话级 `--settings`（仍保留 `--mode/--effort/--add-dir`）；输出解析与 soft-deny 诊断不受开关门控 |
| `antigravity.acpTransport` | `features.antigravityAcpTransport` | `CLI_TEAM_AGY_ACP_TRANSPORT=1`（默认 `false`） | 任务全部走 Phase 1 headless；开启后通过 `agy acp --stdio` 实时审批通道运行（握手/鉴权失败确定性回退 Phase 1 并记录 `acp_fallback`）；会议永远走 Phase 1 |

## Antigravity 权限与沙箱

- **默认 `scoped`**：设置页可选 `strict` / `scoped` / `unrestricted`，缺省与旧配置都按 `scoped` 处理；`strict` 不自动放行任何规则。
- **`--settings` 只写临时文件**：会话级权限写入本次任务自己的临时 settings 文件，任务结束即清理；**永不写全局 `~/.gemini/antigravity-cli/settings.json`**，也不改动用户全局配置。
- **`unrestricted` 默认关闭**：仅在隔离开关与二次确认后启用；确认有效期 24 小时（超过需重新确认），且**只允许隔离 worktree 内的 edit 任务**，**永不用于只读任务或会议**。
- **会议一律只读**：会议发言固定 `--mode plan` + 禁用写入与命令（`command(*)` / `write_file(*)` 等全部 Deny），不读取会话级放行规则。
- **soft-deny 可观测**：CLI 结果中的 `denied_actions` 与工具错误会解析为 `permissionDenials` 会话告警（含建议规则），只用于展示与诊断，不会自动放行或重试。
- **Phase 2 ACP 实时审批（默认关闭灰度）**：`antigravity.acpTransport` 默认 `false`，可通过 `CLI_TEAM_AGY_ACP_TRANSPORT=1` 开启；`agy acp --stdio` 不支持 `--settings`，规则需由用户在设置页「Phase 2（ACP）首次配置」只读复制后手动合并粘贴进 `~/.gemini/antigravity-cli/settings.json`，**插件永不写全局配置**；运行时将 `session/request_permission` 接入 `waiting_approval` / `team_approve`，并在握手/鉴权失败时自动回退 Phase 1。

## P3 退场说明

- **临时兼容层**：`TeamConfig.members` 缺失的旧配置在读取时自动为每个 Provider 生成 1 个默认成员（`member-<providerId>`，`contextScope=none`），迁移前生成 `config.json.backup-<ISO 时间戳>` 只读备份，重复启动幂等。
- **退场号**：该兼容读取路径与 `Store.init` 的迁移备份逻辑在 **0.12.0 上线满 1 个版本周期后**由 P3-1 删除；删除后 `members` 缺失视为配置损坏并要求显式修复，不再静默补齐。
- **退场前门禁**：CI 需校验「已发布满 1 个版本」且仓库内不再存在迁移补齐调用（本次未新增 CI 门禁脚本）。
- **治理/开关回退层不是兼容债**：`meeting.chairGovernance` 等开关属于正交能力回退，不在 P3 退场范围内。

## 一键安装与更新

### 安装

每个内置 CLI 在目录中声明了官方 `install` 命令，设置页展开卡片后点击「一键安装」。

- npm：Codex、CodeBuddy、QwenCode、豆包 CLI（显式 registry）、OpenCode、Cline。
- 官方 PowerShell 安装器：Claude Code、Kimi Code、Step Code、Antigravity、Qoder CLI、MiniMax Code、小米 MiMo Code、Aider、Factory Droid。
- winget：GitHub Copilot CLI、Goose。

安装任务在后台运行，输出通过 `team_snapshot.installJobs` 每秒刷新到卡片内的「安装输出」面板。失败时显示可读错误、退出码和完整手动命令。

界面安装状态：
- 未检测 / 未安装 / 安装中 / 更新中 / 已安装 + 版本号 / 安装失败 / 更新失败
- **安装损坏 · 可修复**：可执行文件不可用但 npm 全局包仍在时显示，一键安装会重跑安装命令修复启动器。

检测规则（0.10.0）：
- `which` 命中后必须通过版本命令二次校验：退出码 0 且能解析出版本号才算已安装；
- 同名 shim（例如 VS Code 提供的 `copilot`）版本命令失败时判为未安装，并给出说明；
- npm 包存在但启动器缺失时判为「安装损坏」，一键安装可修复。

### 更新

- 启动后自动做一次轻量版本检测。
- 设置页提供「检查全部更新」和每个卡片的「检查更新」。
- 检查来源：
  - npm registry：`npm view <package> version`
  - GitHub Releases：Goose
  - PyPI JSON：Aider（`curl -fsSL https://pypi.org/pypi/aider-chat/json`）
  - 官方版本源：Step Code `latest.json`
  - 官方安装脚本内嵌版本：Factory Droid
- 检测到新版本时卡片显示「可更新 vX」；点击「一键更新」执行更新命令并重新检测版本。
- 无稳定检测源的工具显示「未检查/不支持」，但仍可一键更新。
- 离线、代理失败或 registry 不可达时显示降级状态，不阻断派发任务。
- Python 相关命令（如 pip 渠道）会自动解析可用解释器：`py -3` → `python` → `python3` → `uv run python`，不硬编码 `python`。

## 安装插件

将 `cli-team-console.zip` 通过 **Extensions → Plugins → Add Plugins → Import plugin** 导入。ZIP 根目录直接包含 `.qoder-plugin/plugin.json` 与 `.mcp.json`。

插件不内置任何厂商 CLI；一键安装只执行当前工具声明的官方命令，不读取或展示凭证。

## 使用

1. 在宿主对话中要求使用某个本地 CLI，或使用插件技能 `/cli-team`。
2. 主控 Agent 读取 `team_snapshot`，选择 CLI、任务和技能。
3. 打开侧栏：顶部为统计与「任务流程 / 会议」页签，下面为「主控 → CLI」任务流程。
4. 默认展开最近任务的会话区；点击其他任务标题或「打开会话」切换。
5. 会话区实时显示用户消息、CLI 消息、工具调用、状态、结果和错误，可滚动查看。
6. CLI 请求授权时，会话区顶部出现审批面板；批准/拒绝会写回 CLI stdin。
7. 设置页可安装/更新 CLI、配置模型、思考强度、上下文窗口、主题、配色和可用 CLI；每个工具卡片提供「安装文档」与「官网」两个独立入口。

### 会话区

- 高度约为此前事件区的 4 倍，字号保持原样，内部滚动。
- 滚动位置在轮询重绘后保留；位于底部时自动跟随新事件。
- 顶部显示 CLI、模型、模式、耗时、思考强度、上下文窗口。
- 底部显示 Token 估算、上下文占用、轮次和「打开会话」。
- 只追踪通过本插件派发的任务。

### 授权

- 识别包含 `permission/approval/allow/authorize` 且带 `?` 或 `y/n` 的 CLI 输出。
- 若提示中能提取 `Bash(...)` 或 `command:`，审批面板提供可编辑命令。
- 批准会写回 `y`、换行或修改后的命令；拒绝写回 `n`。
- 写入失败时明确提示回到 CLI 原终端，不伪造成功。

## 模型与高级参数

显式单次模型优先：`team_delegate` 传入 `model` 时覆盖设置页保存值；未传时使用设置页模型。模型必须是 `team_provider_models` 返回的本机列表项，否则派发前明确拒绝。

- 模型列表来源：CLI 实时列表（豆包 `model list`、`agy models`、`opencode models`、CodeBuddy `--help`）、用户配置（Qwen `modelProviders`、CodeBuddy `models.json` 等）、当前自定义值与内置目录回退快照；设置页按「CLI 实时 / 用户配置 / 自定义 / 内置回退」标注来源。
- 实时命令成功时不合并旧快照；实时失败时回退配置/缓存并标注失败原因，不显示空列表。
- 未安装且无本地来源的 CLI 不展示模型。
- 输入不在本机模型列表中的 ID 时，设置页显示警告；派发前明确拒绝，不静默回退。
- CodeBuddy：思考强度映射 `--effort`，上下文映射 `--autocompact`。
- Codex：思考强度映射 `model_reasoning_effort`。
- 其他 CLI 未声明对应参数时保持自身默认值。

## 主题与配色

预设：跟随系统、石墨黑、暖白、深海蓝、森林绿、沙丘、樱花。

可自定义主色、背景色、面板色；留空时使用当前主题预设，写入 `TeamConfig.appearance` 并立即生效。

## 安全与隐私

- 不读取或展示 API Key、OAuth Token、登录缓存。
- 不默认启用跳过权限、YOLO 或无人值守写。
- 不绕过 CLI 权限、宿主授权或沙箱。
- 安装/更新只执行目录声明的官方命令一次，不自动重试。
- 安装日志写入插件内存快照；关闭页面不会终止后台命令。
- 写任务默认使用独立 Git worktree；不自动提交、推送或合并。
- 会议只做只读讨论，不注入文件修改指令。

## 开发

```sh
npm install
npm run check
npm run ui:check
npm run screenshot
npm run bench 10 artifacts/metrics-0100.json
npm run package
```

- 运行时不依赖第三方 Node 包。
- `esbuild`、`fflate`、`typescript` 仅用于构建、打包和类型检查。

## 卸载

在 **Extensions → Installed → CLI 团队控制台 → … → Delete** 中卸载。厂商 CLI 的安装和登录不会被删除；插件数据目录中的任务日志、会议记录和自定义素材保留，除非用户另行清理。

## 0.10.0 – 0.12.0 交付状态与已验证范围

**0.12.0 变更（2026-12-05）**：会议点选顺序表、主席治理与 Quorum、人工复核与只读 ADR 导出；任务依赖 DAG 与串/并行执行方式、单一事实写路径 + 双读投影 shadow compare；可缩放平移流程画布；CLI 团队成员化与只读脱敏上下文；每 CLI 自定义头像（保留默认动物形象）；OpenCode 等适配器结构化错误透传与 429 零重试/禁静默换模型护栏；跨进程会议文件租约与主席终裁解析；11 个正交回退开关（含 `antigravityScopedHeadless`、`antigravityAcpTransport`）统一收敛到 `src/shared/features.ts`。P0-1/P0-2/P0-3/P1-1/P1-2/P1-3/P2-1 已完成，P3-1 按定稿延后到下一版本。

**0.11.2 变更（2026-12-04）**：任务流程改为紧凑 CLI 卡片，不再自动展开完整会话；保留两行实时信号与内联授权，完整日志通过“打开会话”查看；结束/空闲状态与并行上限一致显示；会议结论默认只显示 3 行短摘要并可展开，新纪要提示词收紧到 240 字内。

**0.11.1 变更（2026-12-04）**：会议强化为纯讨论（禁止工具/读文件，输出卫生与 4000 字上限）；总结只输出【各方观点】+【最终方案】并校验 JSON dump；宿主发起会议必须显式确认纪要目录（未传 cwd 返回 needsInput）；豆包/`agy`/`opencode` 模型改为 CLI 实时列表，CodeBuddy 解析 `--help` + `models.json`，Qwen 优先 `modelProviders`；显式单次模型优先于设置页；豆包/`agy` 原生参数前置到 `-p` 前；OpenCode 空 auth 不再阻止免费模型会议；豆包个人可用、Antigravity 地区政策按官方更新修正。

**0.11.0 变更（2026-12-04）**：任务流程紧凑会话与摘要进度、执行方式指示（真实调度数据）、会议同步会话框 + 结论框 + 纪要写入工作空间、恢复 doubao/antigravity（带个人可用性提示）、移除 trae 支持。四项需求已实现，回归检查通过；其中 doubao/trae/antigravity 的真实安装/登录未在本轮执行（见下）。

**已在真实环境验证（2026-12-03，0.10.0 基线）**

- 安装/修复：CodeBuddy 一键修复启动器（2.188.1）；qwen 全新安装（0.29.3）；opencode 安装与 headless（2.4.4，`run --format json`）；MiMo 官方 PowerShell 安装（0.1.18）。
- 更新：codex 一键更新 0.170.0 → 0.173.0，更新后健康状态为新版本。
- 检测：winget App Execution Alias 识别（1.29.380）；全部 14 个检测源可达；Python 解释器解析（`python` → `py -3`）实测可用。
- 安装后状态：任务结束后约 5 秒内收敛为「已安装 + 新版本」（见下方已知限制）。
- 会议：CodeBuddy + OpenCode 真实会议跑通（轮流发言、互相质疑、纪要去重、中途停止、失败隔离、重启后回看）。
- 迁移：真实用户配置副本与安装副本均验证——旧命令/链接刷新为目录值，移除工具被过滤，minimax 等保留工具的用户偏好保留，health 残留清理。
- 失败路径：npm/PS 安装失败均显示可读错误、退出码与完整手动命令；中文日志编码正常。

**环境阻塞（非产品缺陷，需在可用网络/登录后补测）**

- **winget 真实安装 ENV-BLOCKED**：本机无法访问 GitHub Release 下载（`0x80072efd`）；产品检测与失败路径已验证。
- **qwen 登录 BLOCKED**：`No auth type is selected`，需用户执行 `qwen --auth-type qwen-oauth` 或配置 API 凭据；**codebuddy + qwen 会议组合尚未验收**（codebuddy + opencode 已通过）。

**未验证（不得视为已验证）**

- `goose run -t` 的 `-t` 拼写（goose 未能安装）。
- `droid update` 子命令（droid 未安装）。
- Codex 官方文档页抓取（403 反爬）；Copilot/Cline 官网 curl 不可达（安装文档页本身可达）。
- winget 渠道的 copilot/goose 真实安装成功。

## 已知限制

- OpenCode 官方文档称不支持 Windows 包管理器，但 npm 包内含 win32 二进制；本机已验证 npm 渠道可运行与 headless。
- 安装/更新任务状态先变 succeeded，`installJob.health` 因 PATH 刷新与新探测约 5 秒后才挂上；UI 短暂显示「版本待刷新」，随后自动收敛，不需要重启。
- 会议「同一时刻只允许一场」已改为**跨进程文件租约**（会议目录 `.lease.json`，TTL 15 秒、心跳 5 秒，过期接管由独立 `wx` 接管锁与 `.reclaim` 回收互斥串行化校验）；运行中服务端亦每 5 秒检查并收敛租约已过期的孤儿活动会议（单飞守卫，进程退出时清理定时器）；关闭 `meetingCrossProcess` 时回退单进程锁。本阶段没有跨进程控制通道：他进程会议的「停止会议」按钮已禁用，服务端 `stop()` 要求本进程持有有效租约且存在本地 runtime 才会执行，否则拒绝（详见 ARCHITECTURE「会议模块」）。
- 0.10.0 起，内置 CLI 的安装/更新/检测命令与文档链接以目录为准，升级时会自动刷新旧配置中的命令；用户模型等偏好保留，自定义 provider 不受影响。
- 历史任务：升级前由已移除工具（iFlow/Crush/Amp/Cursor/Continue 等）产生的任务记录会作为历史保留并显示，这是有意行为（不删除用户数据）；这些工具不再出现在目录中，也不能再派发。
- doubao/antigravity 仅按审计与官方政策更新目录，**未在本轮执行真实安装/登录验证**；豆包个人可直接注册；Antigravity 在中国大陆不在官方支持清单、香港/澳门/台湾可用（官方允许未修改 CLI headless 被 harness 调用）。TRAE CLI 经用户实测不可用，已从目录、适配、配置迁移与文档中整体移除。Qoder CLI 命令与链接取自官方文档，未在本机实测安装/登录。
- 会议是纯讨论：CLI 输出经卫生处理（生产清洗只豁免「整行都是节标题」的行，真实 JSON/数组 dump 与目录列表仍被过滤），普通单条发言显示上限 4000 字符，主席原始终裁 `chairFinalText` 独立使用 32KB 字符上限（原始捕获上限 64KB 并记录截断告警）；总结只输出两节，异常 JSON 会降级为本地结构化摘要。
- 宿主（模型）发起会议必须显式提供纪要目录：未传 cwd 返回 needsInput；UI 会先通过 `team_meeting_workspace` 解析并始终显式传递。
- 纪要目录不再采用 server 进程 cwd；未命中显式目录或 MCP roots 时固定回退插件 data 目录并在 UI 标注。
- Antigravity（agy）已知会在父进程退出后延迟留下后台进程：插件会按本次派生的 PID 与其延迟子进程（或以 `agy.exe` 镜像名 + 启动时间）做短窗口补查清理，并写入会议审计日志（meeting.notes）与 server stderr。
- 内置 CLI 的安装/更新/检测命令与文档链接由目录统一维护，手工修改会在下次启动时被目录值覆盖；需要完全自定义请使用「自定义 CLI」。
### 已知限制：豆包首次任务初始化

豆包 CLI 首次在插件沙箱/任务模式运行时，可能自动初始化内置连接器（如 `jianying-mcp`、`dreamina-canvas`、`jimeng-novel`），首次等待时间较长；部分连接器需要额外授权。插件不会代用户授权或修改连接器配置。初始化完成后，普通 `-p` 任务可正常返回。
