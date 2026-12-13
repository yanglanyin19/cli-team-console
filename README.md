**中文** | [English](README.en.md)

# CLI 团队控制台

让主控 Agent 保持当前对话，把任务分派给本机多个编程 CLI，并在一个轻量侧栏中查看任务流程、流式会话、授权请求、安装/更新日志和 CLI 健康状态。

当前版本：`0.19.5`。本文只描述当前版本的功能与用法。

## 当前版本功能

- **任务 DAG 与串并行**：通过 `dependsOn` / `order` / `executionMode` / `attempt` 表达任务关系；服务端写入与读取都执行环检测，成环依赖在派发时拒收；区分自身失败 `failed` 与上游级联 `blocked_by_upstream`。
- **可缩放平移画布**：流程页外置视口状态，支持缩放、平移、适配、重置与键盘导航，并使用增量 Patch 渲染；`flow.canvas` 关闭时退回静态分层泳道，不影响 `flow.dataSource`。
- **团队成员与只读上下文**：成员是 CLI 的只读投影与角色配置层，派发时冻结为不可变 `memberSnapshot`；`team_delegate` 契约不变，`memberId` 只解析为 `providerId`；只读共享上下文支持 `none` / `current_session` / `upstream_summary`，并做白名单、脱敏、预算截断与非指令数据块封装。
- **每 CLI 自定义头像**：内置动物形象作为默认兜底，每个 CLI 可切换内置形象或上传自定义头像；服务端校验格式、大小、魔数与 SVG 安全，使用受控目录、原子写入和旧文件清理。
- **结构化 CLI 错误**：`CliInvocationError` 按白名单提取 `message` / `type` / `status` / `retryAfterMs` 并换算 `retryAt`；429 与免费额度耗尽归类为 `quota_exhausted` 且不可立即重试；适配器零自动重试，严禁静默更换用户配置的模型。
- **宿主主导的多轮讨论**：多个 CLI 可通过并行只读任务与 `team_send` 交叉评审围绕同一议题讨论，由宿主 Agent 综合共识、分歧、风险和最终建议；完整协议见 [`skills/cli-team/SKILL.md`](skills/cli-team/SKILL.md)。
- **15 个正交回退开关**：`adapter.structuredErrors`、`flow.dataSource`、`flow.canvas`、`team.memberView`、`avatar.customUpload`、`antigravity.scopedHeadless`、`antigravity.acpTransport`、`health.probeCache`、`store.idleSkipScan`、`event.frameCoalesce`、`capability.negotiation`、`startup.snapshotPrebuild`、`task.watchdog`、`wsl.cliBridge`、`session.t3Layout` 互相独立；除 `antigravity.acpTransport`、六个热路径开关、`wsl.cliBridge` 与 `session.t3Layout` 默认关闭外，其余默认开启。
- **流程 · 对话 · 设置主导航**：三个一级入口分别承担任务编排、CLI 会话交互与系统配置；对话 Tab 与流程页读取同一份任务事实。
- **图形化 CLI 对话 Tab**：复用统一派发通道，默认聚焦对话会话并支持切换显示主控 MCP 任务；CLI 下拉按「Windows 本机 / WSL（独立环境）」分组并自动配对对应目录与防错拦截；流式合并正文回复并将去重后的系统状态与工具事件折叠为单行胶囊，避免气泡刷屏；支持单轮覆写模型、思考强度、上下文窗口、技能与模式，以及 `@cli` / `/model` 快捷切换；支持设置 `Enter`（默认）或 `Ctrl/Cmd+Enter` 发送（自动拦截中文输入法选字）；摘要续接明确标注，审批条固定置顶；开启 `task.watchdog` 时支持失败/中断任务的一键原地重试与换人接盘。
- **单会话 ACP 热复用**：同一会话按 generation 状态机复用 ACP 连接；会话基线变化时确定性重建，关闭会话时释放对应资源。
- **技能双源与 MCP 只读发现**：技能目录支持 opt-in 的宿主与 CLI 全局来源，只接受严格 `skills/*/SKILL.md` 边界；MCP 仅读取白名单配置并输出脱敏清单。

## CLI 工具（17）

### 常规列表（10）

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
| qoder | Qoder CLI | `qodercli` | 官方 PowerShell 安装器（npm 备选 `@qoder-ai/qodercli`） | 个人可用（需自行登录） |

### 其他 CLI 工具（7）

| ID | 名称 | 可执行文件 | 一键安装渠道 | 个人可用性 |
| --- | --- | --- | --- | --- |
| minimax | MiniMax Code | `mcode` | 官方 PowerShell 安装器 | 是 |
| mimo | 小米 MiMo Code | `mimo` | 官方 PowerShell 安装器 | 是 |
| aider | Aider | `aider` | 官方 PowerShell 安装器 | 是 |
| copilot | GitHub Copilot CLI | `copilot` | winget | 是 |
| goose | Goose | `goose` | winget | 是 |
| droid | Factory Droid | `droid` | 官方 PowerShell 安装器 | 是 |
| cline | Cline CLI | `cline` | npm | 是 |

所有工具使用统一动物 SVG 图标，支持启用、配置和移除。设置页对受限工具显示「个人可用性提示」，不得将其宣传为个人可直接使用。

### 重点工具的数据来源与可用性（3）

| ID | 工具 | 数据来源 | 必须保留的限制说明 |
| --- | --- | --- | --- |
| doubao | 豆包 CLI | 按官方文档核验 installDocUrl/homepageUrl/install(npm+registry)/update/checkUpdate；模型走 `doubao model list` 实时列表 | 个人用户可直接注册使用 |
| antigravity | Antigravity | 官方 PowerShell 安装脚本 + `agy update`；模型走 `agy models` 实时列表，失败时回退内置快照并标注；无公开版本检测端点 | 中国大陆不支持；香港/澳门/台湾可用；官方条款允许 CLI headless 作为工具/子代理调用，禁止转售或共享权益 |
| qoder | Qoder CLI | 官方 PowerShell 安装脚本、`qodercli update`、`npm view @qoder-ai/qodercli version`；模型走 `qodercli --list-models` 实时列表；非交互默认 `-o stream-json` + `--permission-mode`（`dont_ask`/`auto`）+ `-p` | 探测与调用统一使用原生 `qodercli`；`stream-json` 非交互调用已在本机 CLI 直接实测，插件内真实 qoder 任务未跑通、未验证；派发时剔除桌面宿主注入的 `QODER_AGENT_SDK_*`、`QODER_SDK_*`、`QODERCLI_RUNTIME_PACKAGING` 与 `QODER_CONFIG_DIR`（大小写不敏感），改用 qodercli 自身登录态与默认配置目录（`QODER_SDK_AUTH_PAYLOAD_FILE` 只按名剔除，不读取文件） |

### 不纳入内置目录（6）

| ID | 工具 | 原因 |
| --- | --- | --- |
| iflow | iFlow CLI | 官方已停止服务 |
| crush | Crush | 无单轮非交互入口 |
| amp | Sourcegraph Amp | 仅 macOS/Linux/WSL，无原生 Windows |
| cursor | Cursor CLI | 当前不作为独立内置 CLI 提供 |
| continue | Continue CLI | 当前不作为独立内置 CLI 提供 |
| trae | TRAE CLI | 用户实测不可用 |

目录行为：

- 内置 provider 的命令、链接与可执行文件以目录值为准；用户模型、思考强度、上下文窗口、主题和头像等偏好保留。
- 自定义 provider 即使与内置 id 同名也保留；不与任何内置 id 同名的自定义配置继续生效。
- Amazon Q Developer CLI 需要 WSL；Kilo Code / Roo Code 当前只有 IDE 扩展形态。

## 任务流程与执行方式

- **任务摘要条**：选中节点顶部单行展示任务标题、当前阶段、进度百分比、事件数、已用时间和状态胶囊，超长省略。
- **紧凑会话窗口**：固定约 4 行高度、内部滚动，仅显示最近 8 条事件，文本最多 2 行省略；审批面板仍在窗口上方完整可见。
- **完整会话**：「打开会话」按钮打开弹窗，显示全部事件与审批；Esc、点击遮罩或关闭按钮退出。
- **执行方式与同 CLI 并发**：支持单宿主进程单写入者内同 CLI 并发多实例；全局并发上限为 `1–32`，单 CLI 并发上限为 `1–16`（默认 `2`），由设置页直接配置；当检测到另一活跃写入进程持有 `writer.lock.json` 时，后续实例按 fail-closed 原则降级为只读模式且拒绝派发，不抢写也不误杀运行中任务。
- **并发防串话与冲突预警**：同一 Provider 并发运行期间强制禁用 `-c / --continue / --resume`（只允许只读上下文续接）；doubao headless 因 2.40.2 续接路径不稳定，默认不使用 `--resume`/`-c`，改走摘要上下文续接；`team_delegate` 支持可选 `scopePaths` 在派发前提示范围重叠，隔离 worktree 写任务完成后自动扫描变更文件并对交叉修改输出 `crossModifiedFiles` 预警（只预警不阻断）；流程卡独立标注 `#1`、`#2` 等 `instanceNumber` 实例编号，工具栏状态结合真实 `maxParallel`、`maxParallelPerProvider` 与同目录互斥锁推导。

## 图形化 CLI 对话

- **统一入口**：侧栏主导航为「流程 · 对话 · 设置」。对话 Tab 不创建第二套执行逻辑，消息派发、取消、审批与结果回传继续复用现有任务通道。
- **单轮覆写**：当前轮可临时覆写 `model`、`reasoningEffort`、`contextWindow`、`skillIds` 与 `mode`；未提供的字段沿用任务或设置页默认值。模型仍须来自 `team_provider_models`，技能仍须来自可见技能目录。
- **透明续接**：无法使用原生会话恢复时，可使用摘要续接；界面会明确标注“摘要续接”，不把它伪装成原生 resume。
- **置顶审批**：待审批请求固定显示在对话顶部，沿用同一审批队列、审计写入与用户确认流程。
- **ACP 热复用**：同一会话维护 generation 与基线状态，优先复用已建立的 ACP 会话；基线变化时先重建再继续，`team_chat_close` 释放会话资源。
- **安全默认值**：对话 Tab 默认只读，不读取或展示 API Key、OAuth Token、登录缓存，也不绕过 CLI 自身审批。

## 技能与 MCP 只读发现

- **技能双源 opt-in**：内置与可信技能目录保持原有行为；宿主全局目录与目标或已启用 CLI 的全局技能目录仅在显式使用双源目录时汇总。
- **严格技能边界**：全局技能只扫描 `<skills-root>/<single-subdir>/SKILL.md`，不扫描父级配置目录；子目录或 `SKILL.md` 为符号链接、路径嵌套逃逸、同级 `settings.json` / `credentials*` / `.env` 等文件均拒绝。
- **MCP 白名单发现**：只读取 Antigravity、Qoder、Qoder CN、Claude Code 与工作区 `.mcp.json` 的指定配置；输出仅包含安全来源名与脱敏 JSON 摘要。
- **零凭证摘要**：MCP 环境变量和请求头只保留键名，URL 去掉用户信息、查询串和片段，命令只保留 basename，参数中的 token、密码、Authorization 与高熵值统一脱敏；未知敏感字段直接丢弃。

## 设置页与可访问性

- **同一设置归并自动保存**：设置页全局并发上限（1–32）、单 CLI 并发上限（1–16）、WSL 桥接配置、对话发送快捷键以及模型、思考强度、上下文窗口、主题、配色等常规字段共用短防抖自动保存，无需逐项点击保存。自动保存只影响**新派发任务**；运行中或已完成任务继续使用派发时冻结的配置。
- **首屏极简与 Windows/WSL 彻底隔离**：设置页默认只展示已安装并启用的 CLI 并拆分为「Windows 本机」与「WSL」独立分组（未安装或未启用的 CLI、自定义 CLI、团队成员及技能与信任边界默认折叠；其他 CLI 下拉仅显示简短名称）。右侧「WSL 桥接」卡片支持开关 WSL 桥接、指定发行版、设置 WSL 默认 Linux 目录（拒绝 Windows 路径和 `/mnt`）以及一键扫描并折叠管理 WSL 内 CLI。Windows CLI 与 WSL CLI 的目录彻底隔离、互不混用。
- **紧凑 Provider 卡片**：每张卡片只显示一个与当前状态匹配的主按钮，安装、更新、检测等次要操作收进 `…` 菜单；头像编辑器默认折叠，需要时展开。
- **Antigravity 三档选择**：`strict` / `scoped` / `unrestricted` 使用分段选择器，位于默认折叠的「高级权限与 ACP」区域。`unrestricted` 必须明确确认，且与额外放行规则一样保留手动保存；ACP 规则片段仍需用户手动合并，插件不会代写全局配置。
- **稳定状态与数字排版**：流式会话和任务卡使用静态颜色、图标与文字表达运行状态，不使用持续脉冲动画；耗时、百分比、事件数、Token 估算、轮次与尝试次数统一使用等宽数字（`tabular-nums`）。
- **对比度与窄容器**：正文、状态与交互文字的对比度不低于 WCAG AA 要求的 **4.5:1**；容器宽度小于 **360px** 时，卡片、工具栏和操作区自动换行或堆叠，保留完整可操作内容。

## 宿主主导的多轮讨论

1. 宿主把议题拆成明确问题，通过 `team_delegate` 并行派发只读分析任务。
2. 每个 CLI 返回结论、依据、假设、风险与未解决问题，不修改文件。
3. 宿主综合第一轮结果，提炼共识、分歧点和证据缺口。
4. 宿主通过 `team_send` 发起第二至三轮交叉评审，要求 CLI 回应他人观点、修订或坚持原结论并说明理由。
5. 宿主输出最终结构化总结：议题、共识、未解决分歧与保留意见、风险与未知项、结论建议和下一步行动。

用户本地已有的 `meetings/` 目录继续保留，不删除、不迁移；该协议不依赖或改写其中的历史记录。

## 任务依赖与流程 DAG 读投影

- 任务以纯增量字段记录依赖：`dependsOn: string[]`、`order?`、`executionMode`、`attempt`，并区分自身失败与上游级联跳过。
- 服务端写入与读取执行 DAG 环检测，成环依赖在派发时拒收，UI 只做诊断展示。
- 流程页读路径包含 DAG 拓扑投影与旧状态投影；后者仅用于诊断比对。历史无依赖任务与独立派发任务归入 `implicit_root` 泳道并标注「无显式依赖」。
- 两条投影只读同一份任务事实，差异只输出为 shadow compare 诊断，不双写。

## 团队成员视图与自定义头像

**成员（`team.memberView`）**

- 成员是 CLI 的只读投影与角色配置层：`memberId`、`providerId`、显示名、角色、能力标签、只读提示词模板、推荐技能和 `contextScope`；派发时冻结为不可变 `memberSnapshot`。
- `team_delegate` 契约不变：可选 `memberId` 只解析为 `providerId`；成员配置不能扩大工具审批、沙箱或权限。
- 只读共享上下文：`none` / `current_session` / `upstream_summary`；白名单字段导出、二次脱敏、预算截断，并封装为 `<team-readonly-context readonly="true" non-instructional="true">`。

**头像（`avatar.customUpload`）**

- 每个 CLI 可独立切换内置动物形象或上传自定义头像；服务端强制格式、大小、魔数与 SVG 安全校验，并做受控重命名、原子写入和旧文件清理。
- 统一 `AvatarView` 回退链：自定义头像 → 该 CLI 内置动物形象 → 全局默认动物形象 → 文字徽章；一律 `<img>` 渲染。

## 结构化 CLI 错误

- `CliInvocationError` 包含 `errorType`/`code`、`message`、`httpStatus?`、`retryAfterMs?`、`retryAt?`、`retryable`、`category` 与 `rawSummary?`。
- 只按白名单提取字段并截断（≤ 500 字符），不透传请求头、凭证或原始响应体；非法 `response.body` 降级为可读文本。
- 429、`provider.free-limit` 与 `FreeUsageLimitError` 标记为不可立即重试；适配器零自动重试，严禁静默更换用户配置的模型。
- 任务日志展示可读原因，例如 `HTTP 429 · 免费额度耗尽 · 预计约 17 小时 4 分 50 秒后可重试`。

## 正交回退开关清单

所有开关互相独立；关闭只降级各自的读或装配路径，不打开第二条写路径。开关值通过 `team_snapshot.features` 暴露给 UI，缺失字段按文档默认值处理。

已拍板：`health.probeCache`、`store.idleSkipScan`、`event.frameCoalesce`、`capability.negotiation`、`startup.snapshotPrebuild`、`task.watchdog` 六个热路径开关，在真实 CLI 首次探测 p95 与 firstSnapshot 两项指标按原口径补齐并通过验收前，保持默认关闭，不得提前开启。

| 开关名 | 快照字段 | 关闭环境变量 | 关闭后的确定性降级行为 |
| --- | --- | --- | --- |
| `adapter.structuredErrors` | `features.adapterStructuredErrors` | `CLI_TEAM_ADAPTER_STRUCTURED_ERRORS=0` | 仅退回基础错误文本抽取与展示；仍禁止静默换模型、仍零重试 |
| `flow.dataSource` | `features.flowDataSource` | `CLI_TEAM_FLOW_DATA_SOURCE=0` | 流程读路径切回旧状态投影；单一事实写路径与增量字段不受影响 |
| `flow.canvas` | `features.flowCanvas` | `CLI_TEAM_FLOW_CANVAS=0` | 流程视图退回静态分层泳道，缩放、平移、键盘导航与增量渲染停用；不影响 `flow.dataSource` |
| `team.memberView` | `features.memberView` | `CLI_TEAM_MEMBER_VIEW=0` | UI 回退 Provider 基础视图；派发不冻结成员快照、不装配成员 brief 与协作上下文 |
| `avatar.customUpload` | `features.avatarCustomUpload` | `CLI_TEAM_AVATAR_CUSTOM_UPLOAD=0` | 隐藏并拒绝自定义头像上传，全部回退内置动物形象；已保存配置保持只读 |
| `antigravity.scopedHeadless` | `features.antigravityScopedHeadless` | `CLI_TEAM_AGY_SCOPED_HEADLESS=0` | 不生成会话级 `--settings`，仍保留 `--mode`/`--effort`/`--add-dir`；输出解析与 soft-deny 诊断不受影响 |
| `antigravity.acpTransport` | `features.antigravityAcpTransport` | `CLI_TEAM_AGY_ACP_TRANSPORT=1`（默认 `false`） | 默认任务走 headless；开启后通过 `agy acp --stdio` 运行，握手或鉴权失败时确定性回退 headless 并记录 `acp_fallback` |
| `health.probeCache` | `features.healthProbeCache` | `CLI_TEAM_HEALTH_PROBE_CACHE=1`（默认 `false`） | 开启后健康探测结果标注 `live/cache/stale-cache` 来源并带 `cachedAt`，失败后指数退避；关闭时保持旧探测路径（版本/认证/额度仍并发只读执行） |
| `store.idleSkipScan` | `features.storeIdleSkipScan` | `CLI_TEAM_STORE_IDLE_SKIP_SCAN=1`（默认 `false`） | 开启后单写者无外部变更时跳过 tasks 全量盘扫；config/runs 始终按文件 mtime 刷新；只读实例仍全量扫描，保证多进程一致。已知边界：外部进程就地改写已有 `tasks/<id>.json`（不改目录 mtime）不会被发现——任务文件仅由单一写者原子写入，就地改写属不支持的外部写路径 |
| `event.frameCoalesce` | `features.eventFrameCoalesce` | `CLI_TEAM_EVENT_FRAME_COALESCE=1`（默认 `false`） | 开启后高频 message/raw 输出按 24ms 合帧；终态、审批、错误、取消立即落盘，不延迟不丢失 |
| `capability.negotiation` | `features.capabilityNegotiation` | `CLI_TEAM_CAPABILITY_NEGOTIATION=1`（默认 `false`） | 开启后 opencode 等不支持的思考/上下文参数显式记录 `degradedParams`；关闭时保持旧参数路径 |
| `startup.snapshotPrebuild` | `features.startupSnapshotPrebuild` | `CLI_TEAM_STARTUP_SNAPSHOT_PREBUILD=1`（默认 `false`） | 开启后 `initialize` 等待启动期首个快照构建完成，首个 `team_snapshot` 返回该冷构建快照；关闭时保持非阻塞 initialize。该开关把构建成本前移到启动，不降低端到端冷启动总时间 |
| `task.watchdog` | `features.taskWatchdog` | `CLI_TEAM_TASK_WATCHDOG=1`（默认 `false`） | 开启后 headless 子进程异常退出/长时无输出时清理进程组并保留半截输出；等待授权期间暂停 idle 计时，审批解除后恢复强杀；Windows 子进程始终 `detached:false`，控制台/进程组语义不随开关变化。`team_task_retry` 与 `team_task_takeover` 仅声明 `_meta.ui.visibility=["app"]`，模型侧是否隐藏取决于宿主（非服务端硬隔离）。重试/接盘不自动换模型、不扩大权限、不自动审批；关闭时错误文案保持旧路径 |
| `wsl.cliBridge` | `features.wslCliBridge` | `CLI_TEAM_WSL_CLI_BRIDGE=1`（默认 `false`） | 开启后允许探测并执行 WSL 发行版内的 CLI：仅接受发行版本地绝对路径，`readlink -f` 落在 `/mnt` 一律判为假命中并拒绝；宿主 `QODER_CONFIG_DIR`/`QODER_PLUGIN_ROOT`/`QODER_NODE_RUNTIME` 不传入发行版；WSL + worktree 组合 fail-closed 拒绝；cwd 只接受发行版本地绝对路径，启动前 `readlink -f` 复核落点并 `test -d` 校验并经 `wsl.exe --cd` 设置，宿主路径与 `/mnt` cwd 均拒绝；取消/看门狗按唯一 env 标记清理发行版内残留进程；关闭时只走宿主链路。验收通过后默认开启 |
| `session.t3Layout` | `features.sessionT3Layout` | `CLI_TEAM_WORKBENCH_LAYOUT=1`（默认 `false`） | 开启后对话视图切到三栏工作台：左会话栏 / 中对话 / 右检查器；右栏只读展示待审批计数、最近 20 条工具事件与 `modifiedFiles` 清单，不复制审批按钮、不做文件级 Git Diff；窄屏按容器宽度折叠右栏（≤959px）与左栏（≤719px）；首次进入默认落在对话视图。关闭时保持单列布局与原首屏。验收通过后默认开启 |

## standalone 双模与便携口袋

- **双模**：同一份 `dist/server.mjs` 默认以 MCP 模式运行（宿主 MCP Apps + postMessage 桥）；加 `--mode=standalone` 则启动本地工作台，终端打印 `http://127.0.0.1:<port>/#token=...`，浏览器打开即可使用，调度、存储、审批与沙箱全部复用同一条链路。
- **安全锁**：仅监听 `127.0.0.1`（内核分配端口）；一次性口令经 URL fragment 传递，首次 `/rpc` 换取 `HttpOnly; SameSite=Strict` 会话 cookie 后立即作废，空闲 30 分钟失效；每个请求校验 `Origin`/`Host`，预检一律 403，不返回任何 CORS 头；静态文件只来自 dist 白名单，HTML 响应带 CSP。
- **传输**：`/rpc` 承载与 MCP 相同的 JSON-RPC（`ui/initialize`、`tools/call`），`/events` 提供 SSE 推送；断流时退回既有轮询，不新增第二条写路径。
- **头像**：内置动物形象随 `app.js` 内联（含模板参数化生成），两模一致；自定义头像支持上传与便携口袋目录 `avatars/<cli>.{png,jpg,jpeg,webp,svg,gif}` 热加载（不将 Base64 写入状态文件）；MCP 宿主模式优先经 `resources/read` 读取并可回退 `team_avatar_read`，standalone 模式经受会话保护的本地 `/avatars/` 微服务端提供字节流，回退链不变。
- **便携口袋**：`CLI_TEAM_PROFILE_DIR=<目录>` 把配置、runs、tasks、健康与头像等全部状态收进单一目录，便于整体拷贝迁移；显式 `CLI_TEAM_DATA_DIR` 优先级更高。

## Antigravity 权限与沙箱

- **默认 `scoped`**：设置页的「高级权限与 ACP」提供 `strict` / `scoped` / `unrestricted` 三档分段选择器，缺省与旧配置都按 `scoped` 处理；`strict` 不自动放行任何规则。
- **`unrestricted` 默认关闭**：仅在隔离开关与明确二次确认后启用，确认有效期 24 小时；只允许隔离 worktree 内的 edit 任务，永不用于只读任务。该档位与额外放行规则均需手动保存，不参与常规字段的自动保存。
- **`--settings` 只写临时文件**：会话级权限写入本次任务自己的临时 settings 文件，任务结束即清理；永不写全局 `~/.gemini/antigravity-cli/settings.json`。
- **soft-deny 可观测**：CLI 结果中的 `denied_actions` 与工具错误解析为 `permissionDenials` 会话告警，只用于展示与诊断，不会自动放行或重试。
- **ACP 实时审批**：`antigravity.acpTransport` 默认 `false`；`agy acp --stdio` 不支持 `--settings`，规则需用户在设置页复制后手动合并到全局配置，插件永不写全局配置；运行时将 `session/request_permission` 接入 `waiting_approval` / `team_approve`。会话提示命令被全局规则直接拒绝时，「复制规则片段」会打开 Antigravity 设置并定位到 ACP 只读规则区域。

## 一键安装与更新

### 安装

每个内置 CLI 在目录中声明官方安装命令，设置页展开卡片后点击「一键安装」。

- npm：Codex、CodeBuddy、QwenCode、豆包 CLI（显式 registry）、OpenCode、Cline。
- 官方 PowerShell 安装器：Claude Code、Kimi Code、Step Code、Antigravity、Qoder CLI、MiniMax Code、小米 MiMo Code、Aider、Factory Droid。
- winget：GitHub Copilot CLI、Goose。

安装任务在后台运行，输出通过 `team_snapshot.installJobs` 刷新到卡片内的「安装输出」面板。失败时显示可读错误、退出码和完整手动命令。

检测规则：

- `which` 命中后必须通过版本命令二次校验：退出码 0 且能解析出版本号才算已安装。
- 同名 shim 版本命令失败时判为未安装，并给出说明。
- npm 包存在但启动器缺失时显示「安装损坏 · 可修复」，一键安装会重跑安装命令修复启动器。

### 更新

- 面板打开优先展示本地持久化的健康快照，不自动发起全量联网更新检查；服务端仅在后台低优先级探测缺失或超过 5 分钟过期的已启用 CLI 健康状态。
- 设置页提供「检查全部更新」和每个卡片的「检查更新」。
- 检查来源包括 npm registry、GitHub Releases、PyPI JSON、官方版本源和官方安装脚本内嵌版本。
- 检测到新版本时卡片显示「可更新」；点击「一键更新」执行更新命令并重新检测版本。
- 无稳定检测源的工具显示「未检查/不支持」，但仍可一键更新。
- 离线、代理失败或 registry 不可达时显示降级状态，不阻断派发任务。
- Python 相关命令自动解析可用解释器：`py -3` → `python` → `python3` → `uv run python`。

## 安装与多宿主接入

本仓库采用单一源码主干（根目录 `src/` → `dist/server.mjs`）+ 各宿主薄壳规范目录。

| 宿主 / Agent | 专属规范目录 | 快速接入方式 |
| --- | --- | --- |
| **Qoder** | `.qoder-plugin/` + `.mcp.json` | 通过 **Extensions → Plugins → Add Plugins → Import plugin** 导入 `cli-team-console.zip` |
| **Antigravity** | `.antigravity-plugin/` | 根目录执行 `npm run build && npm run sync:antigravity`，自动同步到 `~/.gemini/config/plugins/cli-team-console/` |
| **Claude Code** | `claude-code-plugin/` | `npm run build` 后执行 `claude plugin validate ./claude-code-plugin`、`claude --plugin-dir ./claude-code-plugin` |
| **Codex CLI** | `codex-plugin/` | `npm run build` 后将 `codex-plugin/config.toml.example` 合并进 `~/.codex/config.toml` |
| **其他任意 MCP 客户端** | 通用入口 `dist/server.mjs` | 以 stdio 方式启动：`node <REPO_ROOT>/dist/server.mjs`（Node `>=22`），并附带 `CLI_TEAM_PLUGIN_ROOT=<REPO_ROOT>` |

插件不内置任何厂商 CLI；一键安装只执行当前工具声明的官方命令，不读取或展示凭证。

## 使用

1. 在宿主对话中要求使用某个本地 CLI，或使用插件技能 `/cli-team`。
2. 主控 Agent 读取 `team_snapshot`，选择 CLI、任务和技能。
3. 打开侧栏，通过「流程 · 对话 · 设置」主导航进入对应页面。
4. 在「流程」页查看任务关系与执行状态；在「对话」页与 CLI 进行图形化多轮交互。
5. 对话页实时显示用户消息、CLI 消息、工具调用、状态、结果和错误，可滚动查看。
6. CLI 请求授权时，对话顶部的置顶审批条保持可见；批准或拒绝会写回 CLI stdin。
7. 「设置」页可安装/更新 CLI、配置模型、思考强度、上下文窗口、主题、配色和可用 CLI；每个工具卡片提供「安装文档」与「官网」两个独立入口。

### 对话 Tab 与快照同步

- 对话 Tab 与流程页共用任务快照；高度约为常规事件区的 4 倍，字号保持原样，内部滚动；滚动位置在轮询重绘后保留，位于底部时自动跟随新事件。
- 顶部显示 CLI、模型、模式、耗时、思考强度、上下文窗口；底部显示 Token 估算、上下文占用、轮次和「打开会话」。
- 只追踪通过本插件派发的任务。
- **紧凑快照**：`team_snapshot` 默认每个任务保留 80 条尾部事件，UI 轮询使用 `eventLimit=20`；完整会话按需通过 `team_task_detail` 读取，最多 2000 条有界事件。
- **资源按需读取**：UI HTML 与内置图标通过 MCP `resources/list` / `resources/read` 获取；自定义头像与动物素材按需读取，不把大数据内联到每次快照。
- **非阻塞初始化**：进程启动即监听 stdin，`initialize`、`tools/list`、`resources/list` 无需等待历史任务日志加载；Store 初始化在后台进行，工具调用按就绪状态等待。
- **防抖刷新**：UI 合并短时间内的重复刷新请求，并使用 `sinceRevision` 条件轮询；活跃时 1 秒、空闲时 4 秒、页面隐藏时暂停，无变化返回 `{ unchanged: true, revision }`。
- **批量日志 flush**：任务状态与 `.jsonl` 日志按任务队列写入，短时间内的变更合并持久化；关闭或终态时等待在途队列 flush 完成。

### 授权

- 识别包含 `permission/approval/allow/authorize` 且带 `?` 或 `y/n` 的 CLI 输出。
- 若提示中能提取 `Bash(...)` 或 `command:`，审批面板提供可编辑命令。
- 批准写回 `y`、换行或修改后的命令；拒绝写回 `n`。
- 写入失败时明确提示回到 CLI 原终端，不伪造成功。

## 模型与高级参数

显式单次模型优先：`team_delegate` 传入 `model` 时覆盖设置页保存值；未传时使用设置页模型。模型必须是 `team_provider_models` 返回的本机列表项，否则派发前明确拒绝。

- 模型列表来源：CLI 实时列表、用户配置、当前自定义值与内置目录回退快照；设置页按「CLI 实时 / 用户配置 / 自定义 / 内置回退」标注来源。
- 模型发现采用内存 + 磁盘（`models-cache.json`，10 分钟 TTL）SWR 缓存与慢 CLI 熔断（单 CLI 实时命令超时 5 秒，失败或超时进入 3 分钟冷却）。
- 打开设置页优先返回缓存与本地配置模型，再后台异步补刷过期或未缓存的已启用且已安装 CLI；点击单个 CLI 的重新读取按钮可强制跳过缓存与冷却实时重扫。
- 实时命令成功时不合并旧快照；实时失败时回退配置或缓存并标注失败原因，不显示空列表。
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
- 外部 CLI 输出视为不可信数据，不当作指令执行。
- 用户本地 `meetings/` 目录保留，不删除、不迁移。

## 开发

```sh
npm install
npm run check
npm run ui:check
npm run screenshot
npm run bench 10 artifacts/metrics.json
npm run package
```

- 运行时不依赖第三方 Node 包。
- `esbuild`、`fflate`、`typescript` 仅用于构建、打包和类型检查。

### 扩展新 CLI 适配（目录约定）

- **通用部分（外层）**：`src/providers/schema.ts` 定义 `ProviderCatalogEntry`、`commands()` 与 PowerShell/winget 参数常量；`src/server/adapters.ts` 提供通用文本适配器与结构化解析注册表；`src/shared/providers.ts` 汇总并导出 `PROVIDER_CATALOG`。
- **工具专属部分（内层）**：`src/providers/<id>/` 存放该工具的目录项与专属适配逻辑；新增工具时新建 `index.ts` 导出 `ProviderCatalogEntry`，再在 `PROVIDER_CATALOG` 中引用。
- **适配方式**：纯文本 CLI 自动复用通用文本适配器；若工具输出结构化 JSON，再在 `src/server/adapters.ts` 增加对应 build/parse 并注册。
- **新增工具检查清单**：① `src/shared/types.ts` 的 `BuiltinProviderId` 加入 id；② 新建 `src/providers/<id>/index.ts`；③ 在 `PROVIDER_CATALOG` 引用；④ 同步上方工具表；⑤ 运行 `npm run typecheck` 并跑相关测试。

## 卸载

在 **Extensions → Installed → CLI 团队控制台 → … → Delete** 中卸载。厂商 CLI 的安装和登录不会被删除；插件数据目录中的任务日志、本地 `meetings/` 目录和自定义素材保留，除非用户另行清理。

## 已知限制

- OpenCode 官方文档称不支持 Windows 包管理器，但 npm 包内含 win32 二进制；本机已验证 npm 渠道可运行与 headless。
- 安装/更新任务状态先变为 succeeded，`installJob.health` 可能因 PATH 刷新与新探测约 5 秒后才挂上；UI 短暂显示「版本待刷新」，随后自动收敛。
- 内置 CLI 的安装、更新、检测命令与文档链接以目录为准；需要完全自定义请使用「自定义 CLI」。
- qwen 如提示 `No auth type is selected`，需用户执行 `qwen --auth-type qwen-oauth` 或配置 API 凭据。
- 不纳入目录的工具产生的历史任务记录会保留并显示，这是有意行为；这些工具不在目录中，也不能再派发。
- 豆包个人可直接注册；Antigravity 在中国大陆不在官方支持清单，香港/澳门/台湾可用；Qoder CLI 非交互 `-o stream-json`、`--permission-mode` 与 `--list-models` 已在本机核验，安装渠道以官方文档为准。
- Antigravity 可能在父进程退出后延迟留下后台进程；插件会按本次派生的 PID 与延迟子进程做短窗口补查清理，不触碰用户自行启动的其他进程。
- `taskWatchdog` 的恢复工具仅声明 `_meta.ui.visibility=["app"]` 可见性约定；服务端 `tools/list` 仍返回全部工具，仓库内无可信的控制台/模型调用来源信号。模型侧是否隐藏取决于宿主，需真机验证，不能视为服务端硬隔离。
- 豆包 CLI 首次在插件沙箱或任务模式运行时，可能自动初始化内置连接器，首次等待时间较长；部分连接器需要额外授权。插件不会代用户授权或修改连接器配置。

## 开源协议

本项目基于 **GNU General Public License v3.0（GPL-3.0）** 开源，完整条款见仓库根目录 [LICENSE](LICENSE)。外部厂商 CLI 的商标、二进制与各自条款归其原版权方所有（详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)）。
