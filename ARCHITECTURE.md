**中文** | [English](ARCHITECTURE.en.md)

# 架构说明（0.12.1）

## 目标

- 保持 MCP Server + MCP Apps UI 的轻量结构。
- 任务状态、CLI 进程、安装/更新任务、会议和 UI 渲染共用一套契约。
- 平台相关逻辑收敛到少数适配点，便于移植到其他 MCP Apps 宿主或桌面应用。

## 模块边界

### shared

- `src/shared/types.ts`：Server/UI 共用的配置、任务、事件、审批、安装任务、会议、主题契约；含 `CliInvocationError`、`FeatureFlags`、`MeetingOrderSnapshot`、治理与终裁字段（`chairProviderId`/`quorumConfig`/`decisionStatus`/`summaryStatus`/`chairDecisionStatus`/`finalDecision`/`dissentRecords`/`humanReview`/`chairFinalText`/`parseWarnings`/`origin`）与成员/头像模型。
- `src/shared/features.ts`（纯函数）：11 个正交回退开关注册表 `FEATURE_SWITCHES`（名称、环境变量、默认值、说明、`reserved`；含 `antigravityScopedHeadless`、`antigravityAcpTransport`）、`switchEnabled()`、`normalizeFeatureFlags()`、`DEFAULT_FEATURE_FLAGS`。
- `src/shared/cli-error.ts`（纯函数）：`parseCliInvocationError()` 白名单提取 + 截断、`normalizeCliInvocationError()`（`retryable` 由 category 重新推导，不信任落盘值）、`cliErrorHeadline()` / `describeCliError()` / `formatRetryAfter()`。
- `src/shared/meeting-order.ts`（纯函数）：`dedupeOrder()`、`moveBy()`/`moveToIndex()`、`deterministicCatalogOrder()`（开关关闭时的确定性目录序）、`OWNERSHIP_WRITE_KEYS` 与 `findOwnershipWriteFields()` 权责隔离守卫。
- `src/shared/meeting-governance.ts`（纯函数，只读）：治理读模型 `governanceView()`（主席、裁决状态、总结与主席阶段状态、Quorum 达标/缺席、异议、最终裁决、人工确认、可否复核及原因）、`validSpeakers()`、`governanceSummaryLine()`，以及只读 ADR 导出 `buildMeetingAdr()`（含「主席原始终裁」节及原文状态行）。
- `src/shared/meeting-adjudication.ts`（纯函数，无 I/O）：`parseAdjudicationText()` 主席终裁结构化解析器（支持 ASCII `[采纳]` 节标题、中文编号 `1、` / `1）` / `1)`、未知节标题终止上一节并产生可读告警且内容不并入任何节），输出 `parseStatus` 与 `parseWarnings`。
- `src/shared/task-dag.ts`（纯函数）：`layoutDag()` 确定性分层、环检测、`IMPLICIT_ROOT_LANE` / `CYCLIC_LANE`。
- `src/shared/flow-projection.ts`（纯函数，只读）：`dagProjection()`、`legacyStatusProjection()`、开关感知的 `selectFlowProjection()`、`compareFlowProjections()`（shadow compare 诊断）、`legacyStatusRank()`。
- `src/shared/flow-canvas.ts`（纯函数，不触 DOM）：画布视口状态 `FlowViewport`（`x`/`y`/`scale`/`userAdjusted`）、`normalizeViewport()`（缩放钳制 0.25–2.5，传输或落盘值一律重新归一）、`zoomViewportAt()`（锚点缩放）、`panViewport()`、`fitViewport()`、`defaultViewport()`、`viewportTransform()`、确定性分层布局 `layoutFlowCanvas()`、`flowCanvasEdgePath()`、键盘导航 `nearestNodeInDirection()` 与 `panIntoView()`。
- `src/shared/team-members.ts` / `src/shared/team-context.ts`（纯函数）：成员白名单归一化、权限字段守卫、`freezeMemberSnapshot()`、`buildMemberBrief()`；只读 Context Builder（可见范围、白名单导出、二次脱敏、预算截断、非指令数据块封装）。
- `src/shared/avatars.ts`（纯函数）：头像配置归一化、内置形象 ID 解析、路径与文件名安全校验。
- `src/shared/providers.ts`：CLI 目录单一来源（0.11.0 为 17 个）。
  - `core`（10）：Claude、Codex、CodeBuddy、QwenCode、豆包 CLI、Kimi Code、Step Code、OpenCode、Antigravity、Qoder CLI。
  - `optional`（7）：MiniMax Code、小米 MiMo Code、Aider、Copilot CLI、Goose、Droid、Cline。
  - 每个条目包含可执行文件、安装文档页（`installUrl`）、官网（`homepageUrl`）、安装/更新/版本检查命令、颜色、说明、分组、`promptArgs`、`headless`、`individualUse` 与 `individualUseNotice`。
  - `REMOVED_PROVIDER_IDS` / `OFFLINE_PROVIDER_IDS`：仍移除的 5 个 id（iflow/crush/amp/cursor/continue）与历史 gemini。
  - `RESTORED_PROVIDER_IDS`：0.11.0 恢复的 doubao/antigravity，归一化时写回并默认启用；`trae` 已回到 `REMOVED_PROVIDER_IDS`（用户实测不可用）。
  - 旧版已下线的 provider 会在归一化时丢弃；与移除 id 同名的自定义 provider（带 `custom`）保留。

### server

- `src/server/index.ts`：MCP stdio 传输、初始化、工具调用分发、宿主上下文解析；在进程启动最早期调用 `freezeDataDirInfo()` 冻结数据目录并立即挂载 `stdin` 监听（`initialize`/`tools/list`/`resources/list` 零阻塞响应，与 `Store.init()`/`Meetings.init()` 并行启动）；后台探测仅针对缺少健康快照或过期（>5 分钟）的已启用 CLI，且跳过高开销的 `npm root -g`。
- `src/server/paths.ts`：数据目录与插件根路径解析；`freezeDataDirInfo()` 在进程启动最早期解析并冻结一次，Store / Manager / 进程身份 / 会议租约 / 模型缓存（`models-cache.json`）共用同一不可变路径。
- `src/server/process-identity.ts`：当前 Server 进程身份（PID、`pidStartTime`、启动时间、冻结数据目录及来源、插件根），用于会议来源标注与跨进程租约归属校验。
- `src/server/meeting-lease.ts`：跨进程文件租约（会议目录 `.lease.json`，TTL 15 秒、心跳 5 秒）；过期接管由独立 `wx` 接管锁串行化并在锁内重读校验 `token` / `heartbeatAt`；`renew` / `attach` / `release` 均校验本进程 acquire 到的 `token`。
- `src/server/features.ts`：按环境变量读取正交开关（`featureEnabled(name)` / `featureFlags()`），每次调用实时读取，测试与宿主可随时观测当前值。
- `src/server/antigravity-policy.ts`（纯函数）：Antigravity 权限策略装配——`detectSandboxCapability()`、`buildSessionSettings()`（profile → 会话 `--settings`）、`builtinDenyRules()`、`safeAllowRules()`、`validateExtraAllowCommands()`、`resolveUnrestricted()` 与只读全局规则片段 `buildGlobalRulesSnippet()`；不触碰文件系统/进程/网络。
- `src/server/acp-runner.ts`（Phase 2 ACP 通道）：`AcpSessionRunner`（`agy acp --stdio` NDJSON 客户端：握手、建/续接会话、`session/update` 映射、`session/request_permission` 实时审批、取消与进程树清理）以及 `buildAcpArgs()`、`parseAcpPermissionRequest()`、`buildAcpPermissionResult()`、`mapAcpSessionUpdate()`、`diagnoseGlobalAcpRules()`、`suggestAllowRuleForCommand()`；零文件写接口，永不写全局配置。
- `src/server/tools.ts`：工具定义与参数校验（`entryIcons()` 启动后内存缓存）；Provider 增删、模型发现（支持 `cachedOnly` / `force`）、安装/更新任务、更新检查、`team_snapshot`（支持 `sinceRevision` 条件空载返回与 `eventLimit` 事件截断）、会议工具入口（含 `team_meeting_human_decision`、`team_meeting_adr` 与只读不写盘的 `team_meeting_diagnostics`）；`team_snapshot.features` 暴露全部 11 个开关。
- `src/server/tasks.ts`：任务队列、进程启动、事件流、审批、跨进程同步触发；DAG 环检测与依赖增量字段；成员 brief/上下文装配受 `team.memberView` 门控；Antigravity 任务默认把会话级 `--settings` 写入本次任务的临时文件（永不写全局）并记录 soft-deny 告警；当 `antigravityAcpTransport` 开启时走 `AcpSessionRunner` 实时审批通道（握手/鉴权失败确定性回退 Phase 1 headless，并记录 `acp_fallback`/`acp_rule_denied`/`acp_broad_deny`）。
- `src/server/meetings.ts`：会议编排（跨进程租约、顺序表冻结、阶段机、主席开场/最终裁决、Quorum、终裁解析、纪要、按会议串行化的不可变快照持久化）、人工确认/覆写 `applyHumanDecision()`、只读 ADR `exportAdr()`；分别受 `meeting.order` / `meeting.chairGovernance` / `meeting.crossProcess` / `meeting.adjudicationParsing` 门控（`summaryStatus` 与 `chairDecisionStatus` 不受开关门控）。
- `src/server/adapters.ts`：每个 CLI 的参数构建与输出解析；通用文本 CLI 从目录读取 `promptArgs`；结构化错误解析受 `adapter.structuredErrors` 门控；Antigravity 显式构建 `--settings/--mode/--effort/--add-dir` 并解析 init / result / soft-deny 事件。
- `src/server/avatars.ts`：自定义头像受控存储与服务端安全校验（格式/大小/魔数、SVG 脚本与外链拦截、路径穿越防护、原子写入、旧文件清理）；受 `avatar.customUpload` 门控。
- `src/server/health.ts`：版本、认证、额度、更新探测；安装/更新任务状态与流式行缓冲；检测二次校验；损坏启动器识别；Python 解释器解析；Antigravity 原生终端沙箱能力探测写入 `capabilities.sandbox`。
- `src/server/models.ts`：只读模型发现与双层 SWR 缓存（内存 + `models-cache.json`，10 分钟 TTL；单 CLI 实时命令超时 5 秒，失败/超时进入 3 分钟熔断冷却；支持 `cachedOnly` 零子进程秒返与 `force` 强制重扫；全量扫描跳过未启用或已知未安装 CLI）。
- `src/server/config.ts`：默认配置、Provider 目录映射、配置补丁校验、下线 provider 过滤。
- `src/server/store.ts`：配置/任务/Run 持久化，跨 Server 进程并发批次磁盘同步，revision 递增；启动仅并发加载任务 JSON 与持久化尾部事件，`.jsonl` 完整历史日志通过 `ensureTaskLogLoaded()` 在 `team_task_detail` / `team_send` 时按需懒加载。
- `src/server/assets.ts` / `src/server/ui.ts` / `src/server/skills.ts`：按文件 `mtimeMs` 缓存用户图片 DataURL、自包含 UI HTML 与 15 秒 TTL 可信技能目录（`team_config_set` 时失效）。
- `src/server/process.ts`：Windows shim、Node 入口、进程树管理、流式命令执行；`which()` 进程内 60 秒缓存，合并 User/Machine PATH 单次 PowerShell 刷新并带并发去重。

### ui

- `src/ui/bridge.ts`：MCP Apps postMessage 桥接。
- `src/ui/app.ts`：单页应用状态、动态轮询（`sinceRevision` 条件返回 + `eventLimit=20`，活跃 1 秒 / 空闲 4 秒 / 隐藏暂停）、`team_task_detail` 弹窗懒加载完整日志、设置页 SWR 模型缓存秒开与异步分批补刷、取消启动自动联网查更新（保留手动触发）、审批动作、会议视图切换、主题应用。
- `src/ui/components/flow.ts`：主控节点、任务卡、Provider 状态条；读投影由 `flow.dataSource` 决定（DAG / 旧状态），成员徽标受 `team.memberView` 门控，可缩放平移画布受 `flow.canvas` 门控。
- `src/ui/components/meetings.ts`：会议创建（含顺序表重排、主席选择）、进行中发言流（他进程会议禁用「停止会议」按钮；final 发言展开视图展示完整 `chairFinalText` 并标注清洗/截断状态）、纪要、治理面板（主席徽标、裁决状态、总结与主席阶段状态、Quorum、异议对照、主席原文与解析告警、人工确认/覆写、ADR 导出预览）与历史回看。
- `src/ui/components/task-session.ts`：紧凑会话窗口（默认 4 行）、完整会话弹窗内容、内联审批（含 ACP `suggestedAllowRule` 提示）、滚动保持；会话头权限告警（`permissionDenials` 可展开详情、`mode_downgraded` 灰色提示、`unrestricted_enabled` 常驻红色徽标与首条事件高亮、`session_init.permissionMode` 展示、`acp_rule_denied` 橙色提示条与复制跳转按钮、`acp_broad_deny` 提示）。
- `src/ui/components/settings.ts`：Provider、安装/更新日志、模型、主题、素材、自定义 CLI、安装文档/官网双入口；Antigravity 权限编辑器（profile 选择与 unrestricted 二次确认、额外放行规则同源校验与被拒列表、只读内置 Deny、沙箱状态、保存、Phase 2 ACP 只读规则片段折叠区与复制按钮）。
- `src/ui/context.ts`：Token 估算、轮次、上下文摘要。
- `src/ui/theme.ts`：主题预设、自定义颜色和对比色。
- `src/ui/assets.ts`：内置动物头像与安全素材解析。
- `src/ui/model.ts`：快照归一化、会话范围、Provider 排序、安装任务/会议归一化；归一化治理与终裁字段（`quorumConfig`/`decisionStatus`/`summaryStatus`/`chairDecisionStatus`/`finalDecision`/`dissentRecords`/`humanReview`/`chairFinalText`/`parseWarnings`/`origin`；旧记录的 `summaryStatus` 与 `chairDecisionStatus` 按 `summary.byCli` 与是否存在 `done` 的 `phase:'final'` 发言推导，不受开关门控）、`cliError` 与 `features`（`normalizeFeatureFlags`，缺失字段按文档默认值）。

## 数据流

1. 主控 Agent 调用 `team_snapshot` 获取配置、Provider、任务、健康、安装任务、会议和技能目录。
2. `team_delegate` 创建任务；任务记录 `sessionId`、设置页模型、思考强度和上下文窗口。
3. `TaskManager` 启动 CLI，解析 stdout/stderr，持续写入事件。
4. UI 轮询调用 `team_snapshot`（携带 `sinceRevision` 与 `eventLimit=20`；活跃任务/会议/安装时 1 秒，空闲时 4 秒）；服务端 `Store.refreshFromDisk()` 与 `Meetings.refreshFromDisk()` 并发比对磁盘改动，无变化时直接返回 `{ unchanged: true, revision }`。
5. UI 按当前会话过滤，只渲染最近一批任务；选中任务「打开会话」时立即渲染快照尾部并异步调用 `team_task_detail` 懒加载完整 `.jsonl` 历史日志。
6. 审批提示写入任务 `approval`；用户操作调用 `team_approve`，Server 写回 CLI stdin。
7. 用户点击「一键安装/更新」后，`team_provider_install` / `team_provider_update` 立即创建 `ProviderInstallJob` 并返回；`runCommandStreaming()` 持续写入 `job.lines`，UI 通过快照轮询刷新日志。
8. 安装/更新结束后，服务端重新探测版本与安装状态，任务状态和日志保留在 `installJobs` 中。
9. 打开设置页时 UI 先调用 `team_provider_models({ cachedOnly: true })` 秒级展示缓存与本地配置模型，再仅针对 `staleProviderIds` 在后台并发补刷；点击「检查全部更新」由用户手动触发 `team_provider_check_updates`。
10. 会议由 UI 调用 `team_meeting_create/stop`；`MeetingManager` 顺序执行子进程，发言增量写入会议记录，`team_snapshot.meetings` 供实时展示与回看。
11. `team_snapshot.scheduler` 暴露真实调度信息（maxParallel、运行/排队数、活跃 cwd、同 cwd 锁等待数），任务流程页据此显示串行/并行与节点徽标，不写死文案。
12. `team_snapshot.features` 暴露全部正交开关；UI 的读路径与装配路径按开关降级，不产生第二条写路径。
13. 会议结束后 UI 调用 `team_meeting_human_decision`（人工确认/覆写）与 `team_meeting_adr`（只读 ADR 导出）；两者都只读写会议自身记录。

## 会议模块

### 数据模型

- `Meeting`：主题、参与者、总结者、轮数、状态、当前轮次/发言人、发言列表、纪要、治理与阶段状态（`summaryStatus`、`chairDecisionStatus`、`chairFinalText`、`parseWarnings`、`origin` 等）、时间戳、revision。
- `MeetingUtterance`：轮次、发言人、状态（waiting/speaking/done/failed/skipped）、流式文本、错误、退出码、seq。
- `MeetingSummary`：纪要正文、`byCli`（是否由 CLI 生成）、总结者、降级原因。

### 状态机

```
created → running → (finished | stopped | failed)
                 ↘ stopping → stopped
```

- 同一时刻只允许一个进行中会议：默认（`meetingCrossProcess` 开启）通过**跨进程文件租约**（`src/server/meeting-lease.ts`，租约文件位于会议目录 `.lease.json`，TTL 15 秒、心跳 5 秒）配合进程内创建串行锁与活动会议检查协调单写者；关闭 `meetingCrossProcess` 时回退单进程锁与现有磁盘刷新。
- **跨进程租约与安全接管**：无租约时以 `wx` 独占创建；过期租约接管由**独立的 `wx` 接管锁**（`.lease.json.takeover.lock`）串行化，过期/崩溃接管锁本身的回收进一步受 `.lease.json.takeover.lock.reclaim` 互斥保护，并在锁内重读校验租约与接管锁双未变更后才迁出旧文件并创建新租约；`renew` / `attach` / `release` 均校验本进程 acquire 到的 `token` 与接管锁所有权，防止触碰陈旧或他进程租约。
- **TTL 恢复（启动 + 运行中周期收敛）**：`init()` 以及运行中的 **5 秒周期定时器**（`unref()`，受 `recoveryInFlight` 单飞守卫保护，并在 `shutdown()` 时先 `clearInterval` 并等待在途恢复收尾）会在租约**已过期**时通过上述安全接管流程回收死持有者遗留的 `running` / `stopping` / `created` 会议并落可解释终态（进行中的发言置 `failed`）；租约仍在 TTL 内或持有者仍在运行时**不得**改写他进程会议。只读诊断工具（`team_meeting_diagnostics`）只读观测租约与会议状态，不写盘。
- **停止与他进程限制**：服务端 `stop()` 要求本进程持有有效租约且存在本地 runtime，否则拒绝；UI 对他进程会议禁用「停止会议」按钮，本阶段**没有**跨进程控制通道。对本进程会议，停止操作置 `stopping` 并终止当前子进程；循环检测到停止标记后置 `stopped`，已产生发言保留。
- 超时：单条发言超过时限（默认 5 分钟，可用 `CLI_TEAM_MEETING_UTTERANCE_TIMEOUT_MS` 覆盖）会被终止并记为 `failed`，已流式产生的部分文本保留，不当作完整发言。

### 发言协议（CLI 间通信）

- 顺序：`for round in 1..rounds → for participant in participants`。
- 每个 prompt = 会议主题 + 角色指令 + 截至当前的完整发言记录（带发言人标签）。开场要求给出方案/判断，后续要求回应、质疑或补充并指出分歧。
- 记录只包含 `status=done` 且有文本的发言，按 seq 排序，超长截断。
- Prompt 体积有硬上限（记录 12KB、整条 prompt 16KB），低于 Windows 单参数 argv 上限；长会议有界截断而不致 argv 失败。
- 发言指令要求「结论先行、约 300 字以内」，与 UI 的 4 行折叠配合控制单条发言长度。
- 同一段文本可能由 CLI 的流式增量、完整 assistant 消息和 result 负载重复出现；`mergeStreamText()` 仅在「完全重复（空白无关）」或「更长且以现有内容为前缀」时收敛，空白 chunk 在已有内容时必须追加；**不做后缀去重**，避免吞掉合法标点/短句。
- 调用复用各 provider 的 adapter `build()`（即目录 `promptArgs`），prompt 以 argv 参数数组传递，`shell:false`，绝不拼接 shell 字符串。
- 创建会议前会对每个参与者执行一次健康探测（复用 15s 缓存），复验安装/启动器/登录状态；未安装、损坏或未登录会直接拒绝并给出可读原因。
- 单个参与者失败只记录该条失败发言，会议继续；总结者失败则降级为自动摘要（`byCli=false`，标注「未经 CLI 总结」）。

### 持久化

- 每场会议写入 `<data>/meetings/<id>.json`（原子写），状态变化即持久化；**写盘一致性**：同一会议的写盘使用调用时的**不可变快照与快照 revision**，并按会议串行化排队，避免乱序覆盖。
- 会议收尾统一走 `finish()`：最终落盘会**等待延迟孤儿清理完成**，并**先写纪要文件、再暴露终态**（finished / stopped / failed 三种结局都会落盘），文件头记录最终状态与结束时间；没有总结的会议也会写 transcript-only 文件。成功写 `meeting.minutesFile.path`，失败写 `minutesFile.error`；老记录（无 `minutesFile`/`workspaceDir`）在 UI 显示「0.11.0 之前结束」。
- 纪要目录解析：① 会议表单/工具显式目录（realpath 后校验存在且可写，不合格创建时报错）→ ② MCP `roots/list`（需客户端声明 roots，超时 3s，首个存在且可写的 file: 目录）→ ③ 兜底插件 data 目录（UI 明确提示降级）。**不使用 server 进程 cwd**。文件写入 `<workspace>/meetings/meeting-<时间>-<主题>-<id>.md`。
- `src/server/roots.ts`：最小 MCP 客户端能力，`RootsRequester` 在 initialize 时记录客户端是否支持 roots，会议创建时发起 `roots/list` 并消费响应（响应在 `handleLine` 中优先拦截，不进入工具调用分发）。
- 成功时 `summary.filePath` 为绝对路径；无法解析或写入失败时 `summary.fileError` 给出可读原因，纪要正文仍保留并显示，绝不静默失败。
- `refreshFromDisk()` 合并其他进程写入；磁盘文件瞬时缺失时**不会**删除本地 dirty / active 会议记录；UI 快照含会议列表与 `activeMeetingId`。

### 会议 UI（0.11.0）

- 上方单一「同步会话框」：按轮次/发言者顺序渲染，单条发言默认 4 行折叠（点击展开），流式发言自动滚动到可见位置；滚动位置按会议保存。其中 `phase:'final'` 发言展开视图会展示完整主席原文（`chairFinalText`）并标注清洗/截断状态；他进程会议的「停止会议」按钮已禁用。
- 下方独立「结论框」：展示 summary 的生成者、是否 byCli、生成时间、降级说明、`filePath`（可复制）或 `fileError`。
- 历史回看复用同一组件，只读。
- 完整会话弹窗按 `taskId|status|eventCount|lastSeq|approvalStatus` 签名复用：签名不变不重建；变化时保留滚动位置、审批草稿与焦点，并提供初始焦点、Tab 焦点陷阱、Esc/遮罩关闭与关闭后焦点恢复。

### agy 后台进程清理（0.11.0）

- Antigravity（agy）实测会在父进程退出后延迟产生后台进程。`process.ts::sweepOrphans()` 在会议发言结束/停止/超时后开启短窗口（约 6s、1s 轮询）：只清理 (a) 本次 spawn 的直接子进程，或 (b) catalog 显式声明 `orphanImages`（如 `agy.exe`）且启动时间晚于本次 spawn 的进程；每次清理写入 `meeting.notes` 与 server stderr，供审计，且会议最终落盘会等待延迟孤儿清理完成。不会触碰用户自行启动的其它进程。
- `ProviderConfig.orphanSweep` / `orphanImages` 可由自定义 provider 声明（测试用同名镜像验证）。

### 会议内容安全（0.11.1）

- 发言 prompt 内置硬约束：禁止调用任何工具/读文件/执行 shell/输出日志、JSON、目录列表；各 CLI 可用时追加 `commands.meetingArgs`（例如 codebuddy `--tools ""`、opencode `--agent plan`、agy `--mode plan`）。
- 输出卫生 `sanitizeMeetingBody()` / `sanitizeMeetingText()`：去 ANSI；生产清洗**只豁免「整行都是节标题」的行**（如 `【采纳】`、`[未采纳异议]`），真实 JSON/数组 dump 与目录列表仍被过滤；普通单条发言上限 4000 字符（超出截断并标注），主席原始终裁 `chairFinalText` 独立使用 32KB 字符上限。
- 总结 prompt 只要求【各方观点】+【最终方案】（≤800 字）；`isInvalidSummary()` 检测 JSON/原始会议记录并降级为本地两节摘要。纪要文件只写这两节，完整发言仅在会议回看中保留。
- 会议子进程 cwd 固定为插件 `tmp/`，不暴露 data/workspace 中的会议 JSON 或用户文件。

### 宿主发起会议（0.11.1）

- `team_meeting_create` 必须显式携带 `cwd`；缺失时返回 `structuredContent.needsInput=true` 与 `team_meeting_workspace` 预览，不创建会议。UI 通过 `team_meeting_workspace` 展示自动解析结果，并在提交时始终显式传递目录。

### 模型列表与切换（0.11.1）

- `ProviderCommands.models`：doubao `model list --output-format json`、antigravity `agy models`、opencode `opencode models`、CodeBuddy `codebuddy --help`（解析 `Currently supported: (...)`）。Qwen 无实时命令，优先读取 `~/.qwen/settings.json` 的 `modelProviders`，有配置时跳过 286 条 `model-registry.json` 与内置快照。
- CodeBuddy 在 help 列表之上只合并 `~/.codebuddy/models.json` 的自定义模型（`custom-local:`），不合并 `local_storage` 旧缓存；实时命令失败时仍返回用户自定义模型并标注失败原因。
- 实时命令成功时以实时列表为准，不合并内置旧快照；已选但不在列表的模型保留为 `configured`。全部失败时回退配置/缓存与快照，`providerModels.detail` 记录来源与失败原因。
- UI 选项与提示按「CLI 实时 / 用户配置 / 自定义 / 内置回退」显示来源，并保留 `isDefault` 默认标记。
- `TaskManager.delegate` 模型优先级为 `requestedModel || provider.model`（显式单次模型优先）；执行时 `task.model || provider.model` 传给适配器，设置页切换与单次覆盖都会真实进入 `--model` 参数。
- `which()` 在 Windows 先遍历全部 PATH 目录匹配 PATHEXT 扩展名，再回退无扩展名文件，避免 Git Bash 扩展名 shim 抢先于真实 `.exe/.cmd`；模型发现与健康探测共用该解析与 `buildSpawnSpec`。

### 互斥

- `HealthService.setExternalGuard()` 注入 `meetings.installGuard(providerId)`：会议进行中且包含该 CLI 时拒绝安装/更新。
- 同一 Provider 同时只允许一个安装/更新任务（`installInflight`）。

### 会议顺序表（P0-2）

- `MeetingOrderSnapshot`：`orderVersion`、`orderedParticipantIds`、`frozenAt`、`slotStates: Record<id, 'pending' | 'speaking' | 'done' | 'failed' | 'timeout' | 'cancelled'>`；**不含任何 `taskId`/`ownerId`/`writeback` 字段**。
- 创建时强校验：去重、白名单（已注册且启用）、最少 2 人、`orderVersion` 乐观锁；`participantIds` 显式传入即为完整参会名单（未勾选 = 不参会），只有完全未传数组时才用确定性 `providerId` 目录序兜底。
- 普通轮次严格按冻结顺序调用；单人失败/超时记录槽位状态后确定性顺延；整场取消立即终止后续槽位并标记 `cancelled`，零幽灵发言。
- 权责物理隔离：会议记录与任务分文件落盘，`meetings` 模块不引入任务写接口；`assertNoOwnershipWrite()` 在会议接口入口（含人工复核接口）拒绝任何携带归属/回写键的载荷并写审计日志。

### 主席 / Quorum 治理底座（5a，P0-2）

- 阶段机：`Phase 0 主席开场（可选）→ Round 1..N（按冻结顺序）→ Final（Quorum 校验 + 主席裁决 + 纪要）`；主席开场与最终裁决的发言 `phase` 分别为 `chair_opening` / `final`，不计入有效发言方。
- 主席必须是参会者之一；主席调用失败时固定落盘 `decisionStatus='unavailable'` 并保留原始错误，**绝不自动更换其他 CLI 顶替主席**。
- **裁决与总结解耦**：默认（`meetingAdjudicationParsing` 开启）下，`decisionStatus` 只由「主席结果 + 法定人数」决定；总结降级**不再**把裁决置为 `unavailable`，而是单独落盘 `summaryStatus`（`ok` / `degraded` / `failed` / `skipped`），但 `requiresHumanApproval` 仍为 `true`（fail-closed）。关闭 `meetingAdjudicationParsing` 时恢复旧严格降级（总结降级/失败会把 `decisionStatus` 置为 `unavailable`），且**仍然不产生任何伪造异议**。
- **三态/四态阶段字段**：`Meeting.summaryStatus`（`ok` / `degraded` / `failed` / `skipped`）与 `Meeting.chairDecisionStatus`（`ok` / `failed` / `skipped` / `not_configured`）独立落盘，**不受开关门控**（保证新旧记录不混用）；旧记录按 `summary.byCli` 与「是否存在 `status='done'` 的 `phase:'final'` 发言」推导。
- Quorum：`quorumConfig.minValidSpeakers` 默认 `ceil(参会人数 × 0.5)`；`validSpeakers()` 只统计至少有一条 `status=done` 普通轮次发言的参与者。`valid < min` → `partial_quorum`；`valid = 0` → `insufficient_quorum`。
- `finalDecision` 强制四字段：`adoptedPoints`、`rejectedDissents`（**只**来自主席终裁正文中成功解析的条目；缺席/失败方记录在 `dissentRecords` 中独立展示，**不再**被映射进 `rejectedDissents`；新写入路径与自动主席解析均**不再**存在「未说明理由」兜底，历史记录的读模型会**过滤**无效条目（空 `point` 或空 `reason`）并在服务端以 `parseWarnings` 记录无效条目数）、`openRisks`（含法定人数不足与裁决不可用说明）、`requiresHumanApproval`（非 `decided` 或存在总结降级/解析告警时仍为 `true`）。
- `dissentRecords` 记录每个无有效发言或失败的参会方及其原因，失败发言的结构化 `CliInvocationError` 一并保留。
- **主席原文保留与解析器**：`Meeting.chairFinalText` 以独立 **32KB 上限（按字符数计）** 保留主席终裁正文，不受 4000 字符显示截断约束；原始捕获缓冲上限 64KB，超限时向 `Meeting.parseWarnings` 写入截断告警。解析器（`src/shared/meeting-adjudication.ts`）支持 ASCII `[采纳]` 节标题与中文编号（`1、` / `1）` / `1)`）；未知节标题会终止上一节并产生可读告警（其内容不并入任何节）。
- 裁决层严格只读：不触发代码、配置或任务归属写操作。

### 治理 UI 与人工复核（5b，P1-3）

- `src/ui/components/meetings.ts` 渲染只读治理面板，数据全部来自 `governanceView(meeting, features)`：主席身份徽标（参会者条与面板头）、裁决状态胶囊、总结状态与主席终裁状态、Quorum 达标/缺席原因、采纳要点 / 未采纳异议 / 残余风险、`需要人工确认` 标记、缺席与异议记录（含结构化错误摘要），并在治理面板及 final 发言展开视图中展示完整主席原文（`chairFinalText`）并标注清洗/截断状态与 `parseWarnings`。
- 人工复核入口（`team_meeting_human_decision`）：
  - `approved`：写入 `humanReview` 并清除 `finalDecision.requiresHumanApproval`，裁决状态不变；
  - `override`：用人工内容替换 `finalDecision`（`rejectedDissents` 每条要求 `point` 与 `reason` 均非空），`decisionStatus` 置为 `human_override`，`requiresHumanApproval=false`。
  - 前置条件：会议已结束、存在治理记录、`meeting.chairGovernance` 开启；否则明确拒绝。载荷仍受 `assertNoOwnershipWrite()` 守卫，且只写会议自身记录。
- ADR 导出（`team_meeting_adr`）：`buildMeetingAdr()` 纯函数只读生成 Markdown（除决策状态、总结/主席状态、采纳要点、未采纳异议、残余风险、缺席与异议记录、人工确认、会议纪要外，新增「主席原始终裁」节及原文状态行），UI 复制到剪贴板并在面板内预览；不写任何文件、任务或配置。
- 开关关闭时：面板仍只读展示历史治理字段，隐藏人工确认/覆写入口并给出「主席治理开关已关闭」说明。

## 任务依赖与流程 DAG（P0-3）

- 增量字段：`dependsOn: string[]`、`order?`、`executionMode: 'serial' | 'parallel' | 'standalone'`、`attempt`；状态区分自身失败 `failed` 与上游级联跳过 `blocked_by_upstream`。
- 写入与读取都执行 DAG 环检测（`layoutDag()`），成环依赖在派发时拒收，UI 仅作诊断展示（`cyclic` 泳道）。
- **单一事实写路径**：任务事实只写一份；读路径同时可运行旧状态投影与新 DAG 投影，差异只输出为 shadow compare 诊断快照，不双写。
- 无显式依赖的历史任务与独立派发任务归入 `implicit_root` 泳道并标注「无显式依赖」，**绝不按状态排序伪造因果连线**。
- `flow.dataSource` 关闭时读路径切回 `legacyStatusProjection()`（泳道为 `status:<status>`），写路径与增量字段不受影响。

## 任务流程可缩放平移画布（P2-1）

- 视口状态外置为 `FlowViewport`（`x`/`y`/`scale`/`userAdjusted`），只由 `src/shared/flow-canvas.ts` 的纯函数计算；UI 只应用返回值，缩放上下限（0.25–2.5）与锚点缩放规则可脱离浏览器验证。
- 交互：滚轮/双指缩放（保持指针下的舞台点不动）、指针拖拽平移、工具栏「放大 / 缩小 / 适配视图 / 重置」、方向键平移与节点导航、`+`/`-`/`0` 缩放与复位；用户一旦手动调整（`userAdjusted=true`），自动适配不再覆盖用户视口。
- 渲染为原生 SVG/DOM 增量 Patch：布局稳定（新节点不移动已放置节点）、固定卡片宽度不依赖 shrink-to-fit 测量、连线由 `flowCanvasEdgePath()` 生成；交互期间抑制整页重绘（`flowCanvasInteracting`）。
- `flow.canvas` 关闭时退回静态分层泳道：缩放、平移、键盘导航与增量渲染全部停用；**只降级交互渲染层，绝不读取或回退 `flow.dataSource`**，读投影与单一写路径不变。

## 团队成员与只读上下文（P1-2）

- `TeamMember` 为只读投影与角色配置层；派发时冻结为不可变 `MemberSnapshot`（含 `frozenAt`），后续改名/停用不改写历史任务展示。
- 宿主契约守恒：`team_delegate` 入参、会话管理、`providerId` 归属与状态回写不变；`memberId` 只解析为 `providerId`，成员配置不能扩大工具审批与沙箱范围（字段白名单 + 补丁整体拒绝）。
- Context Builder：`none` / `current_session` / `upstream_summary`；白名单字段导出 + 二次脱敏 + 字符/Token 双预算截断 + `<team-readonly-context readonly="true" non-instructional="true">` 非指令数据块封装。
- `team.memberView` 关闭时：不冻结成员快照、不装配 brief 与上下文（`buildMemberBlocks()` 直接返回空），UI 回退 Provider 基础视图；`team_delegate` 契约不受影响。

## 自定义头像（P1-1）

- 保留全部内置动物形象为默认；每 CLI 可独立切换内置形象或上传自定义头像（`avatar: { source, builtinId?, customFile?, contentHash?, updatedAt? }`）。
- 服务端硬校验：格式白名单（PNG/JPEG/WebP，SVG 需严格静态校验）、魔数 + MIME + 扩展名三方一致、≤ 2MB 与像素上限、SVG 拒收 `<script>`/`on*`/`javascript:`/`<foreignObject>`/`<iframe>`/外链引用、路径穿越防护；受控目录 + 服务端强制重命名 + 原子写入 + 旧文件清理。
- 分发强制 `Content-Type`、`X-Content-Type-Options: nosniff`、CSP sandbox；UI 一律 `<img>` 渲染，回退链：自定义 → 该 CLI 内置动物形象 → 全局默认 → 文字徽章。
- `avatar.customUpload` 关闭时隐藏并拒绝上传，全部回退内置动物形象；已保存配置只读不动。

## 结构化 CLI 错误（P0-1）

- `handleCommonResult()` 的 error 分支按优先级读取 `error.message` → `error.response.body`（安全解析 JSON）→ `extractText` → 兜底，并同步提取 `error.type`、`error.status`、`error.retryAfterMs`（换算 `retryAt`）。
- 429 / `provider.free-limit` / `FreeUsageLimitError` 归类为 `quota_exhausted` 且 `retryable=false`：**零自动重试、严禁静默更换用户配置模型**。
- 仅白名单字段进入 `CliInvocationError`，文本截断 ≤ 500 字符；请求头、凭证与原始响应体永不透传。
- `adapter.structuredErrors` 关闭时只保留基础错误文本抽取与展示，上述「零重试 / 禁静默换模型」约束不变。

## 正交回退开关

- 全部 11 个开关在 `src/shared/features.ts` 单点声明（含 `antigravityScopedHeadless`、`antigravityAcpTransport`；后者默认关闭），服务端 `src/server/features.ts` 每次调用读取环境变量，`team_snapshot.features` 暴露给 UI；UI 缺失字段时按文档默认值处理（不会静默翻转）。
- 关闭任一开关只降级其读/装配路径，**绝不打开第二条写路径**；任务与会议的单一写路径保持唯一。

| 开关名 | 快照字段 | 环境变量 | 关闭行为 |
| --- | --- | --- | --- |
| `adapter.structuredErrors` | `adapterStructuredErrors` | `CLI_TEAM_ADAPTER_STRUCTURED_ERRORS` | 退回基础错误文本；保留零重试与禁静默换模型 |
| `meeting.order` | `meetingOrder` | `CLI_TEAM_MEETING_ORDER` | 隐藏重排控件；服务端回退确定性目录序；权责隔离守卫与历史读取不变 |
| `meeting.chairGovernance` | `chairGovernance` | `CLI_TEAM_MEETING_CHAIR_GOVERNANCE` | 跳过主席开场与最终裁决，不写主席裁决相关字段（`chairProviderId` / `quorumConfig` / `decisionStatus` / `finalDecision` / `dissentRecords`），但阶段状态字段 `summaryStatus` / `chairDecisionStatus` 仍会落盘（保证新旧记录不混用）；历史治理字段只读、人工复核入口关闭 |
| `flow.dataSource` | `flowDataSource` | `CLI_TEAM_FLOW_DATA_SOURCE` | 读路径切回旧状态投影；写路径与增量字段不受影响 |
| `flow.canvas` | `flowCanvas` | `CLI_TEAM_FLOW_CANVAS` | 流程视图退回静态分层泳道：缩放、平移、键盘导航与增量渲染停用；读投影与写路径不受影响，**绝不回退 `flow.dataSource`** |
| `team.memberView` | `memberView` | `CLI_TEAM_MEMBER_VIEW` | 回退 Provider 基础视图；不冻结成员快照、不装配 brief/上下文 |
| `avatar.customUpload` | `avatarCustomUpload` | `CLI_TEAM_AVATAR_CUSTOM_UPLOAD` | 隐藏并拒绝自定义头像上传，全部回退内置动物形象 |
| `meeting.crossProcess` | `meetingCrossProcess` | `CLI_TEAM_MEETING_CROSS_PROCESS` | 回退单进程会议锁与现有磁盘刷新；只读诊断（进程身份、数据目录来源、`team_meeting_diagnostics`）不受影响 |
| `meeting.adjudicationParsing` | `meetingAdjudicationParsing` | `CLI_TEAM_MEETING_ADJUDICATION_PARSING` | 恢复旧严格降级（总结降级/失败将 `decisionStatus` 置为 `unavailable`），仅保留主席原始正文、不写结构化裁决，且仍不产生伪造异议；`summaryStatus` / `chairDecisionStatus` 不受门控 |
| `antigravity.scopedHeadless` | `antigravityScopedHeadless` | `CLI_TEAM_AGY_SCOPED_HEADLESS` | 不生成会话级 `--settings`（仍保留 `--mode/--effort/--add-dir`）；解析与 soft-deny 诊断不受门控 |
| `antigravity.acpTransport` | `antigravityAcpTransport` | `CLI_TEAM_AGY_ACP_TRANSPORT` | 默认关闭；任务全部走 Phase 1 headless，开启为 Phase 2 灰度预留，当前不生效 |

## P3 退场说明

- 临时兼容层：`TeamConfig.members` 缺失时自动生成默认成员 + 迁移前只读备份（`config.json.backup-<ISO>`），重复启动幂等。
- 退场号：该兼容读取路径与 `Store.init` 迁移备份逻辑在 **0.12.0 上线满 1 个版本周期后**由 P3-1 删除；之后 `members` 缺失视为配置损坏，不再静默补齐。
- 退场前门禁：CI 校验「已发布满 1 个版本」且仓库内不再存在迁移补齐调用（本次未新增 CI 门禁脚本）。
- 治理字段与正交开关属于能力回退层，不在 P3 退场范围内。

## 安装与更新模型

### 安装任务

`ProviderInstallJob`：

- `providerId`、`kind = install | update`
- `command`（完整 argv 的可读形式，用于复制手动执行）
- `status = running | succeeded | failed`
- `lines[]`（stdout/stderr/system，带序号和时间）
- `startedAt`、`finishedAt`、`exitCode`、`error`
- `health`（任务结束后重新探测的结果）

约束：

- 同一 Provider 同时只允许一个安装/更新任务。
- 命令输出最多保留 500 行，每行截断到 4 KB。
- 安装任务只执行目录中声明的固定命令，不接收用户拼接的 shell 字符串。
- 不使用 `shell: true`；PowerShell 安装器通过 `powershell -Command` 以固定参数启动。
- 超时 10 分钟；超时后终止进程树。
- 失败返回可读错误，UI 保留完整命令供复制。

### 安装检测（0.10.0 加固）

- `which` 命中后执行版本命令二次校验：退出码 0 且能解析出版本号才算 `installed`。
- Windows App Execution Alias（如 `WindowsApps\winget.exe`）对 `stat/realpath` 返回 EACCES，`which` 会用 `lstat` 识别 reparse point 后直接 spawn 该路径。
- 命中但版本命令失败 → `installed=false`、`installState=missing`，记录 `detectionNote`（同名 shim 假阳性）。
- 可执行文件不可用但 npm 全局包目录存在（`npm root -g` + `package.json` 探测）→ `installState=broken`、`repairable=true`，UI 显示「安装损坏 · 可修复」。
- `health` 字段：`installState`、`packagePath`、`repairable`、`detectionNote`。

### 安装后状态刷新（0.10.0 修复）

- 安装/更新任务完成（无论成功失败）后先 `refreshWindowsPath()`：读回用户/系统持久化 PATH 并与进程 PATH 合并（另支持 `CLI_TEAM_EXTRA_PATH` 追加自定义前缀），解决「安装器改了 PATH 但服务进程看不到」。
- 随后用 `probeProvider({ fresh: true })` 强制重探：绕过 in-flight 探测与 15 秒缓存，确保 UI 立刻看到新可执行文件与新版本，而不是旧 probe 的陈旧结果。
- PowerShell 安装器的 `-Command` 负载会注入 `[Console]::OutputEncoding=UTF8; $OutputEncoding=UTF8;`，中文/日志按 UTF-8 解码，不再乱码。

### 配置迁移（0.10.0 修复）

- 内置（非 `custom`）provider 的 `commands`、`executable`、`installUrl`、`homepageUrl`、`updateUrl` 一律以目录值为准，旧配置中的 0.9.0 命令/链接会被刷新（用户偏好 model、reasoningEffort、contextWindow、enabled、color、avatar 保留）。
- 用户自定义 provider 不受目录覆盖；即使其 id 与被移除的内置工具同名（如 `cursor`），只要带 `custom` 标记就保留。

### Python 解释器解析

- `HealthService.resolvePython()` 依次尝试 `py -3` → `python` → `python3` → `uv run python`，缓存结果。
- 命令首 token 为 `python`/`python3`/`pip` 时自动替换为可用解释器（pip 场景转为 `<py> -m pip ...`）。
- 无可用解释器时：检查命令返回 `unsupported` 并给出原因；安装任务失败并保留手动命令。

### 更新检查

- npm 包：`npm view <package> version`
- GitHub Releases：`curl -fsSL https://api.github.com/repos/<repo>/releases/latest`
- PyPI JSON：`curl -fsSL https://pypi.org/pypi/<pkg>/json`
- 官方版本源：Step Code `https://static-openapi.stepfun.com/stepcode/latest.json`
- 官方安装脚本内嵌版本：Factory Droid
- 无稳定检测源的工具返回 unsupported/unknown，不阻断一键更新。

`checkUpdates()` 每批 4 个 Provider，避免网络突发；单个失败只影响该 Provider 的 update 字段。

`update` 结果附带 `source`（检测源，如 npm registry / PyPI / GitHub Releases）与 `channelMismatch`（检测源与安装渠道不同，如 claude 用官方 PS 安装器但以 npm 版本为基准）。UI 在健康详情中展示检测源并提示渠道可能不同，避免用户误读「可更新」。

## 宿主依赖点

1. **打包清单**
   - `.qoder-plugin/plugin.json`
   - `.mcp.json` 使用 `${QODER_NODE_RUNTIME}` 与 `${QODER_PLUGIN_ROOT}`
   - 其他平台需要替换为自己的插件清单与启动占位符。

2. **MCP Apps UI 元数据**
   - `qoder/ui` 入口点、`preferredDisplayMode`。
   - UI 资源 MIME：`text/html;profile=mcp-app`。
   - 移植时可保留 MCP Apps 资源，替换入口元数据。

3. **桥接**
   - `src/ui/bridge.ts` 使用标准 postMessage + `ui/initialize`、`tools/call`。
   - 无 Qoder 专用网络或文件 API。

4. **请求上下文**
   - 优先读取通用键：`host/request-context-v1`、`mcp/request-context-v1`、`requestContext`、`context`、`host/turnContext`、`turnContext`。
   - 保留 Qoder 兼容键：`com.qoder/request-context-v1`、`com.qoder/turnContext`。
   - 新宿主只需注入上述任一通用键，或直接传 `sessionId` 参数。

5. **数据目录**
   - 优先 `CLI_TEAM_DATA_DIR`，其次 `QODER_PLUGIN_DATA`。
   - 若存在 `~/.qoder-cn`，保持旧路径兼容；否则使用 `XDG_DATA_HOME/cli-team-console` 或 `~/.local/share/cli-team-console`。
   - 在进程启动最早期通过 `freezeDataDirInfo()` 解析并**冻结**一次，Store / Manager / 进程身份 / 会议租约共用同一不可变路径；运行中创建 `~/.qoder-cn` 不会造成路径漂移。
   - 子目录：`tasks/`、`logs/`、`meetings/`、`worktrees/`、`bundles/`、`assets/`、`tmp/`。

6. **插件根目录**
   - 优先 `CLI_TEAM_PLUGIN_ROOT`，其次 `QODER_PLUGIN_ROOT`。
   - 也支持从 `dist/server.mjs` 向上查找包含 `dist/app.html` 或 `.mcp.json` 的目录。

## 移植指引

1. 保留 `src/shared`、`src/server`、`src/ui` 三块，不改任务/事件/安装任务/会议契约。
2. 替换插件清单和启动占位符；若目标平台不使用 stdio MCP，新增一个传输适配层，把请求转成 `callTool`。
3. 实现宿主桥接：
   - `ui/initialize` 返回宿主能力与主题。
   - `tools/call` 转发到同一 MCP Server。
   - `ui/notifications/tool-result` 推送快照。
4. 注入通用 `host/turnContext.sessionId`，或让 UI 调用 `team_snapshot` 时传 `sessionId`。
5. 配置 `CLI_TEAM_DATA_DIR` 指向平台数据目录。
6. 可选：替换 `qoder/ui` 元数据为平台入口声明；其余 UI 代码无需修改。
7. 若目标平台没有 PowerShell/winget，替换对应 Provider 的 `install`/`update` 命令；适配层和执行模型无需改动。

## 目录数据来源

`src/shared/providers.ts` 的 17 条数据：14 条来自 `artifacts/research-0.10.0/tool-audit.json`（2026-12-03 官方文档审计），另 2 条（doubao/antigravity）由用户要求按同一审计数据恢复（带个人可用性提示），1 条（qoder）为 0.11.0 新增的通用支持条目（命令与链接取自 docs.qoder.com 官方文档，未在本机实测安装/登录）；TRAE CLI 因用户实测不可用已整体移除。审计标注的未验证项（Goose `-t` 拼写、Droid `droid update`、OpenCode Windows npm 矛盾等）保留审计值并在描述中标注，待真机核验。

## 验证入口

```sh
npm run check
npm run ui:check
npm run screenshot
npm run bench 10 artifacts/metrics-0100.json
npm run package
```

证据：`artifacts/ui-check.json`、`artifacts/metrics-*.json`、`artifacts/screenshots/`；历史版本证据（含 `dev-0.10.0/`）已归档至 `archive/artifacts/legacy/`。