**中文** | [English](CHANGELOG.en.md)

# 更新日志

本文件记录 `cli-team-console` 各正式版本的用户可见变更，格式参考 Keep a Changelog，版本号遵循语义化版本规范。

## [0.31.0] - 2026-12-30

### 新增与修复
- **工具面收敛至 35 个（`appOnlyWrite` 15 个）**：移除零引用旧工具（保留 `team_avatar_read` 与头像资源读取），新增仅限控制台 UI 触发的 `team_session_manage` 会话管理工具（需运行期 `sessionNonce`，模型侧不可调用）；4 个用户可见开关保持不变。
- **可逆会话归档与恢复**：会话侧栏支持一键「归档」与「恢复」（底部默认折叠「已归档」分组），归档写入 `runs.deletedIds` 墓碑并配崩溃恢复日志；完整保留线程记录，审批审计日志（`approvals.jsonl`）永不删除，不做物理删除（内部回滚 `CLI_TEAM_SESSION_ARCHIVE=0`）。
- **Index v2 快照提速（默认开启）**：任务索引写穿更新、按文件 `fileMtimeMs`/`fileSize` 校验一致性、终态任务按需水化与活跃任务定向扫描；100 任务 21 样本实测（剥离磁盘快照缓存后）索引首快照 P50 `45.04ms` / P95 `51.60ms`（较冷扫 P50 `55.44ms` / P95 `63.06ms` 提速约 18%；内部回滚 `CLI_TEAM_INDEX_V2=0`）。
- **高密度侧栏与 Markdown / Diff 阅读升级**：聊天页头部去重与目录框合并；侧栏按项目目录分组折叠（保留原位增量 DOM 更新，归档/恢复为独立兄弟按钮）；结构化工具行与轻量 `+`/`-`/`@@` Diff 着色；Markdown 升级为单趟 O(n) 纯 DOM 渲染（新增粗体/斜体/删除线/有序列表/引用块，零自动链接）与流式尾块就地更新。
- **浅色板 5 强调色全部满足 WCAG AA**：补齐 `crystal` / `alabaster` 浅色色板下 cyan / amber / emerald / iris 强调色对比度覆写（连同 cobalt 共 5 色文字 ≥4.5:1），完整保留 4 材质 × 4 色板 × 5 强调色矩阵。
- **可靠性与安全加固**：子进程账本（ChildLedger）模块级路径串行队列 + 跨进程锁修复并发写丢失；孤儿清理改为真实活跃根驱动、写锁获取后显式启动清扫、POSIX `ps` 进程枚举与 ACP 子进程入账；`assertTaskOwner` 写路径 fail-closed；MCP `notifications/progress` 仅在客户端传入 `_meta.progressToken` 时发送（`CLI_TEAM_PROGRESS_NOTIFY=0` 可关）。

## [0.30.0] - 2026-12-30

### 新增与修复
- **P0-0 `sweepOrphans` / `OrphanReaper` 误杀止血**：拆分 `{ rootPids, excludePids }` 契约，循环顶部强制跳过自身与活跃白名单，默认关闭全局 `byName` 盲扫，拒绝 `startedAt <= 0 / NaN`（含 `byParent`）；`OrphanReaper` 30s 定时任务与任务 `finally` 退出不再误杀同级并行活跃 `agy.exe` 或用户自启进程。
- **OpenCode 2.6.7 ACP 4 项错位修复**：允许 `authMethods: []` 并收紧词边界认证正则；保留 `configOptions.currentValue` 并推导 mode/model；`edit` 模式改映射 `build` 且切换失败/停留 `plan` 时 fail-closed（支持 `CLI_TEAM_ACP_OPENCODE_LEGACY_PREFS=1` 回滚）；存在 `model` configOption 时跳过 `session/set_model`；静默 3 类元数据帧；省略 `additionalDirectories`；`session/close` 等待上限 ≤250ms 并防重入。
- **关机预算、双向子进程账本与父进程看门狗**：移除 `raceDeadline` 与 `hardTimeout` 的 `.unref()`，统一 1700ms 动态关机子预算；新增 `<data>/runtime/children.json` 双向身份账本（`0o600`、`CLI_TEAM_CHILD_LEDGER=0` 回滚，严格校验属主死亡/复用与 ±2s 启动时间/路径）；`killProcessTree` 在 Windows 先快照后代并双重验证；`startParentWatchdog` 按 D1 实现 `2×ESRCH` + 一次性启动校验（standalone 仅 `--watch-ppid` / `CTC_PARENT_PID` opt-in）。
- **热路径性能与死代码清理**：缓存 `pluginRoot()` 与 `recentWorkspaceRoots`（支持第 4 参 `{ tmpRoot }` 虚拟注入），15 任务 `warmSnapshotMedianMs` 由 2.61ms 降至 0.75ms；单次遍历优化 `session-store.ts` 加载；彻底删除已失效的 `src/server/opencode-daemon.ts` 及其死测试。
- **UI 稳态、亮色 AA 与可读性**：升级 `safeRun` / `render()` 为离屏构建后原子替换并修复 `dataset.optics` 死属性；浅色板拆分 `--ok-ink` / `--warn-ink` / `--danger-ink` 与 `--accent: #4858d6; --accent-ink: #ffffff` 满足 WCAG AA（软底文字 ≥4.5:1、accent ≥3:1）；补齐 5 类缺失样式与 `.optical-degrade-banner` 定位；`markdown.ts` 新增纯 DOM GFM 管道表（零 `innerHTML`、零自动链接）；新增 320px/440px `.topbar` 元素级零溢出检查。
- **交付可信度与角色独立性**：`playbooks.ts` 去重并阻止单 CLI 自审/自比、`pipeline` 确保 `reviewer != author`、分化 3 视角重点；终端任务显示只读 `DONE/UNCERTAIN/FAIL` 交付徽章（共享单一实现 `computeDeliveryVerdict`）；`recoveredOnStartup` 崩溃恢复回执路由至 `previewTakeover`/`takeoverTask`，重试文案明确改为「重新运行」；Antigravity headless `read` 追加简洁 MCP 约束提示（保留完整提示词上限）；`REAPER_EPOCH` 防御性失效旧记录并标注 `retestPending: true`（保持可选）。
- **门禁与测试卫生**：同步 `package-lock.json` 至 `0.29.0` 并在 `scripts/check.mjs` 新增锁文件版本一致性门禁；`APP_CSS_WARN_LIMIT` 调为 `53,000B`（D3，硬上限维持 `57,344B`）；完成 T3.2/T3.3/T3.4 去波动化修复并新增 `tests/v030-roadmap-gates.test.mjs`。

## [0.29.0] - 2026-12-29

### 新增与改进
- **OpenCode ACP 通道与 4 开关对齐**：以 `opencodeAcpTransport`（默认关闭、用户可见，开启后复用 `opencode acp` stdio 热会话池，失败显式回退）替代已解绑的 `opencodeDaemonPool`，开关总数保持 4。
- **精确会话并发原生续接与漂移保护**：同 CLI 多开并发时，只要 `providerSessionId` 非空且互不相同即保持 `native` 原生续接；headless 与 ACP 双通道（含 `startup_args` 重试与热复用）在返回 ID 与预期不符时严禁覆写原绑定，改为写入 `driftedSessionId`、发送 `session_id_drifted` 并在 `executionReceipt` 标警告。
- **ACP 安全红线 fail-closed**：显式模型不在 `availableModelIds` 或切换失败时抛出 `AcpModelUnavailableError`，严禁静默使用默认模型；`loadSession` 失败严禁静默 `newSession()`。
- **外接模型稳态**：OpenCode 项目级 `opencode.json(c)` / `.opencode/opencode.json(c)` 向上查 `.git` 根并只读白名单叠加（不读取 `apiKey`、不污染全局磁盘桶、尊重 `skipRealtime`/`cachedOnly`/冷却）；CodeBuddy 支持 `custom-local:<id>` 与原名双向映射；全实时 CLI 统一支持经校验的 `customModels` 白名单与设置页输入入口；OpenCode `OPENCODE_CONFIG_CONTENT` 按版本分派复数 `providers`（`>=2.5.1`/默认）与单数 `provider`（`<2.5.1`）。
- **可验证执行回执与证据分级**：新增 `ExecutionReceipt`（经 `store-codec.ts` 持久化白名单保留，热复用实时刷新）与 `team_doctor` 的 `evidenceTier` 档位提示。
- **Antigravity (`agy 1.6.4`) 稳定性修复**：剥离已知无害 stderr warning（含 ANSI 色码）恢复 `read` 模式下的 OD-11 `--no-server` 自动重试；零副作用 `loadCodeAssist: EOF` 允许单次 1.2s 退避重试；MCP 工具拒绝附加 `extraAllowMcp`/ACP 操作指引。
- **前端体验与故障隔离**：新增纯 DOM 零 `innerHTML` 最小安全 Markdown（围栏代码块 + 语言标签 + 双路径复制 + 复制失败反馈 + 行内代码/标题/列表）、已完成回合 `content-visibility: auto`、`executionReceipt` 回执微徽章、外围 6 点 `safeRun` 守卫、快照 `degradedModules` 降级提示、会话栏注意力收件箱（`全部/待审/运行/失败` chips + `↑↓/Enter` + keyed DOM patch）与命令面板动作扩展（跳转待审/取消运行/快切会话）。
- **预算更新**：单源同步上调 `dist <= 798,720B`（780KiB）、`app.js <= 256,000B`（warn `235,520B`），`app.css` 硬顶维持 `57,344B`（warn `51,609B`）。

## [0.28.0] - 2026-12-27

### 热修并入（H1–H4）
- **H1 团队会议 `workerOverrides` 全链路透传**：团队条控制器新增 `getWorkerOverrides()`，从对话输入区 → App → `startTeamMeeting` → `team_conductor_meeting` 完整透传成员模型/思考强度/上下文覆写。
- **H2 OpenCode `Unexpected server error` 独立窄门单次重试与网络错误排除（OD-07/08）**：仅在 `providerId === "opencode"`、带思考强度、无 HTTP 状态码且零副作用时，允许剥离 `#variant`/`--thinking` 单次重试并亮琥珀提示胶囊、有界留痕 stderr（上限 2,000B）；`NON_RETRYABLE_STARTUP_PATTERNS` 新增 `fetch failed`、`ECONNRESET`、`ETIMEDOUT`、`ENOTFOUND`、`ECONNREFUSED`、`socket hang up`、`network error` 网络错误词排除，严禁网络抖动误触参数剥离。
- **H3 `context-budget-ab` 跨平台分支（OD-09）**：测试夹具按 `process.platform` 在 Windows 生成 `.cmd`、在 POSIX 生成 `sh` 脚本并 `chmod 0o755`。
- **H4 Antigravity 空 stderr exit 1 单次重试与终态诊断（OD-11）**：零副作用、无权限拒绝、无结果文本且 stderr 为空的 exit 1 自动附带 `--no-server`（位于 `-p` 前，原生参数位）单次重试且不剥离思考强度/上下文参数；终态失败摘要透出 `lastStepType`、`eventCount` 与被拒 MCP 工具名及只读权限排查提示。

### Obsidian Prism 对话台重构
- **46px 单层顶栏 + 232px 实色会话栏**：移除旧 `controlbar`、状态栏与 eyebrow 标签，顶栏单行不换行并将同步诊断迁入 `title`/`aria-label`；新增可折叠 232px 实色会话栏（760px/1100px 响应式断点，App 持有委派显示开关与会话筛选）。
- **极光纯渐变底与玻璃降级**：新增独立 `--aurora-*-rgb` token 与 `--aurora-opacity`（obsidian `0.45`、warm/crystal/alabaster `0.4`），通过 `rgb(var(--aurora-*-rgb) / var(--aurora-opacity))` 渲染纯渐变背景（不用 `color-mix`）；`solid` 材质、减弱透明、减弱特效与 `forced-colors` 下 `--aurora-opacity` 恒为 `0`。
- **默认对话视图与显式流程保留**：出厂 `defaultView` 改为 `chat`（冷启空快照同步对齐），用户显式持久化的 `flow` 选择完整保留不被覆盖。
- **无框阅读流与 `tool-group` 分组折叠**：助手消息去框（14.5px/1.7）与用户圆角气泡区分；`buildChatBlocks` 将连续工具事件折叠为 `tool-group`（error 事件永不入组），通过 `openToolGroups` 跨刷新保留展开态；交接分隔改键帽胶囊、审批卡紧凑琥珀左线。
- **统一 r=20 玻璃输入胶囊**：流内 sticky 圆角 20px 玻璃输入胶囊（带棱镜边、透明 textarea），内嵌实色团队条。
- **移除顶部旧指挥栏与内嵌主控下拉（OD-10）**：删除独立顶部 `createConductorBar`，团队条内嵌紧凑主控下拉 `[data-conductor-provider]`，保留成员芯片、覆写弹层与并行/圆桌切换。
- **全局弹层单例互斥与对话状态提升**：全局弹层统一注册关闭回调实现互斥；`teamMode`/`teamMeetingMode`/`selectedWorkerIds`/`workerOverrides`/`draftText`/`sessionFilter` 等提升至 App 内存态 `chatState`，设置页往返不丢失团队草稿与覆写（全程零 Web Storage）。
- **左 180px 竖导航设置页与原位 Antigravity 权限**：设置页改为左 180px 竖向 ARIA 导航（`<760px` 横向分段胶囊）、搜索框并入设置头部；CLI 卡片默认单行折叠（展示模型 chip），展开后编辑模型参数并原位调整 Antigravity 权限（`unrestricted` 二次确认保持不变，安全分组仅保留位置指引），外观分组采用色板卡。

### 跨模块预算单源同步
- **硬预算对齐 `scripts/check.mjs`**：`dist <= 737,280B`、`app.css <= 57,344B`（warn `51,609B`）、`app.js <= 235,520B`（warn `215,040B`），同步 `package.json` bench 参数、预算门禁测试、`architecture.json`、`AGENTS.md` 与 `ARCHITECTURE.md`；MCP 工具 `36`、`appOnlyWrite` `15`、特性开关 `4` 保持不变。

### 修复（Qoder 预检）
- **Antigravity 解析与重试预检修复**：`parser.ts` 软拒绝不再提前写入 `errorText`（保留真实结果 detail 优先）、非工具 `step_update` 的拒绝匹配收窄到显式工具/错误/拒绝字段避免误伤普通思考文本、普通 `error` 仅在确认为权限拒绝时拼接被拒工具后缀；`capabilities.ts` 同步 OD-08 网络错误词排除；`tests/phase0-gates.test.mjs` 对 gitignored 的 `docs/agent/architecture.json` 增加 `existsSync` 守卫。

## [0.27.0] - 2026-12-27

### 架构与可靠性（Stage 0–2）
- **门禁加固与 5 项 P0 清零**：`scripts/check.mjs` 将 `evaluateAppOnlyWritePolicies` 标记缺失改为 fail-closed、`src/server/core/*.ts` 通配 `<= 500` 行、新增 `evaluateCssNoDataImage` 并收紧硬预算至 `dist <= 696,320B`（680KB）/ `app.css <= 53,248B`（52KB）；`task-acp.ts` 严格 `typeof existing?.taskId === "string" && existing.taskId === task.id` fail-closed；`TaskManager.shutdown()` 前置 `flushAll()`、树杀 `<= 800ms`、外包 `deadline(1200)` 竞速并在超时写 `shutdown_unverified`；`tests/v026-release-gates.test.mjs` 夹具迁至仓库内 `.ctc-roots-*`；抽离纯函数 `task-headless-retry.ts` 锁定四层重试安全围栏并补充 OpenCode 1.19.6 帧正则。
- **真热点拆分与 Thread/Turn 轻量桥梁**：`session-store.ts`（499→412 行）拆出 `tasks-index.ts` 与 `frozen-fragment.ts`，`dispatch.ts` 拆出 `dispatch-meeting.ts`/`dispatch-wait.ts`，`task-headless.ts` 拆出 `task-headless-retry.ts`/`task-headless-doubao.ts`，`task-execution.ts` 下沉 `runtime/task-finalizer.ts`；新增独立于 `tasks/` 的 `core/thread-store.ts`（`<data>/threads/<id>.jsonl`，`0o600`、256KB 上限、尾行半行容错、只读绝不重写、近 16 轮原文无损与早期超长工具输出折叠）；`team_send` 增可选 `providerId` 原地切 CLI（复用 `takeover` 并清空热池/待审/重跑围栏）；`team-context.ts` 双预算分档并扩至 16 轮；80% 水位仅发检查点提醒与可选按钮（零隐式 LLM）。
- **事件化 `wait()`、ACP 热池、熔断器与关键路径调度**：`wait()` 先订阅 `onRevision` 再读内存态，仅在 `hasPendingEvent()` 或 200ms 兜底时刷新；新增 `runtime/acp-pool.ts`（每 provider `<= 2`、全局 `<= 4`、idle 5min `.unref()`、不重接 `opencodeDaemonPool`）、`runtime/orphan-reaper.ts`（单飞 30s `.unref()`，零子进程热路径判活）、`runtime/circuit-breaker.ts`（60s 滑窗 5 次可归因失败，冷却 30s–10min，`half-open` 并发 1，绝不静默换 provider）；`team_conductor_meeting` 支持单成员临时覆写与上游失败默认跳过继续注明缺席，`pump()` 改为每 provider 独立就绪队列 + 关键路径优先，`buildUpstreamContextBlocks()` 近 2 跳占 60% 预算；移除 `task-execution.ts` 中已解绑的 `opencode-daemon.ts` 死导入。

### 四维正交光学 UI 与性能（Stage 3）
- **`config.appearance` 10 字段与四维正交引擎**：扩展并白名单校验 `material`/`palette`/`accentPreset`/`customAccentHex`/`glassBlur`/`prismIntensity`（旧玻璃/棱镜不再抹回 `graphite`）；`theme.ts` 亮度阈值 `0.45 → 0.18`，同步写 `data-material`/`data-palette`/`data-accent` 与兼容别名 `data-theme`。
- **光学材质、对比度与 CSP 兼容**：默认 `obsidian-prism` + 4 色板 + 5 强调色 + 2 滑块；全矩阵对比度 `>= 4.5:1`（`obsidian #8790A4` / `warm #969187` / `crystal #56657C` / `alabaster #666057`）；品牌图标改用 inline `<svg>` DOM 消除严格 `img-src 'self'` 下 CSP 拦截；`frosted-glass` 改 CSS 双渐变点阵，零 `data:image`；玻璃节点配额 `solid === 0`、光学可见 `<= 4` 且无嵌套。
- **零 reflow 缓存、低帧率降级与交互融合**：`chat.ts` 按签名缓存 blocks 与 `nearBottom`，静音管道 status 噪音改映射呼吸灯与微胶囊（`acp_hot_reused` 600ms 闪现 / `startup_arg_retry` 静态琥珀胶囊），渲染 `provider_switch` `role="separator"` 细线与 80% 检查点按钮；单聊/团队无缝切换含 `⚙` 成员覆写琥珀点；`flow.ts` 退居右侧按需抽屉（折叠 44px 抽屉轨 / 展开 320px；顶栏高度 0.27.0 为 44px，0.28.0 起升级为 46px）；新增 `optical-guard.ts` 会话级内存单向降级 `solid`（零 `localStorage`）；清理遗留死 CSS。

## [0.26.0] - 2026-12-26

### 架构与减重（四层解耦 + 硬预算大幅收紧）
- **四层强边界解耦**：拆分 Layer 1 `src/shared/types/*`、Layer 2 `src/server/core/{config-store,session-store,dir-watcher,event-bus,task-persistence}.ts`（单文件 `< 500` 行）、Layer 3 `src/providers/<id>/{index,adapter,parser,health}.ts` + `registry.ts`（零互引）、Layer 4 `src/server/runtime/{executor,conductor,workspace-guard,hooks/*}.ts`；`scripts/check.mjs` 新增四层导入矩阵校验与服务端 `charset: "utf8"` 构建。
- **彻底裁剪 WSL 与内置 Worktree**：移除 `wsl.ts`、`wsl-cache.ts`、`worktree*.ts`、`task-worktree.ts`、`checkpoints.ts`、`diff-drawer.ts`、`playbooks.ts`、`tools/review.ts`（仅在 `config.ts` 静默剥离旧 `wsl`/`wslCliBridge` 字段）；保留审批工具（`team_approve`/`team_approve_batch`/`team_host_review_approval`）迁入 `tools/dispatch.ts`；MCP 工具 41→36、`appOnlyWrite` 17→15、开关 6→4；新增分层 `WorkspaceEditQueue` 串行化同目录及父子目录并发写任务。
- **硬预算大幅下降**：`dist` `1,000,745 B → 715,437 B`（≤720 KiB）、`app.js` `357,806 B → 228,037 B`（≤230 KiB）、`app.css` `103,434 B → 43,003 B`（≤60 KiB）、`settings.ts` `3,333 → ~300` 行。

### 修复与可靠性
- **OpenCode 2.6.7 错误帧与参数重试门禁**：`cli-error.ts` 扩展白名单读取 `error.name`、`error.data.{message,ref<=64,statusCode,isRetryable}`，5xx 优先归类 `unknown` 且 401/403/429/5xx 绝不重试；新增 `CLI_TEAM_ERROR_RETRY=0` 回退与 2.6.7 脱敏真实夹具。
- **DirWatcher 热路径与 10MB JSONL 防 OOM**：接入 `DirWatcher`（`CLI_TEAM_STORE_WATCH=poll` 回退），`LineSplitter` 上限 256KB 且溢出零 O(n²) 拼接，`store-task-log.ts` 防护超长与二进制垃圾行。
- **命名管道写锁与自愈退出**：`store-writer-lock.ts` 改用 per-dataDir 命名管道/Unix Socket 独占锁（`SIGKILL` 后毫秒级自动释放，`CLI_TEAM_LOCK_BACKEND=legacy` 回退）；`index.ts` 新增 stdio `ppid` 2s 存活巡检与 `shutdown()` 1800ms 硬超时强退。

### UI 与 Standalone 升级
- **3+system 实色主题与两栏工作台**：删除 8 套旧主题与全部 `backdrop-filter`/毛玻璃光晕，收敛为 `graphite` / `paper` / `mist` + `system`（含旧主题无损迁移与 `forced-colors` 高对比）；CSS 重构为 `src/ui/styles/` 五文件分层；设置页重写为 3 分组极简 ARIA APG 导航（`CLI 团队` / `外观与行为` / `安全与诊断`）。
- **Standalone 缓存与 SSE 续传**：支持内容哈希 `immutable` 资源、`ETag`/`304`、内存预压缩 `br`/`gzip`、`CLI_TEAM_STANDALONE_CACHE=off` 回退（完整返回正文 + `no-store`）、SSE `Last-Event-ID` 256 条环形缓冲续传、15s 心跳（不续命空闲超时）与前端 `BroadcastChannel` 同步。

## [0.25.0] - 2026-12-26

### 新增
- **借壳主控与一键团队会议（`conductor.ts` / `conductor-bar.ts` / `team_conductor_meeting`）**：对话页顶部新增指挥栏，支持持久化 `conductorProviderId` 并发起「并行会诊 / 圆桌接力」多 CLI 会议；工具数更新为 41 个，其中 `team_conductor_meeting` 纳入 `appOnlyWrite` 写策略（17 个，需运行期 `sessionNonce`），严格校验 `readOnly` 布尔值、最多 8 个参会 CLI、禁递归拉会与 Windows/WSL 双向隔离。
- **真实上游摘要注入（修复空壳接力）**：`task-scheduler.ts` 新增解耦 `memberView` 的 `buildUpstreamContextBlocks()`，按 `dependsOn` 自动向圆桌下游与主控汇总注入脱敏/转义/预算化的只读 `<team-readonly-context scope="upstream_summary">` 摘要；`roundtable` 第 N 个 worker 依赖全部前序 worker。
- **Standalone 就绪探针与 `npm start`**：新增 `npm start` 与 `/api/health`（`GET`/`HEAD`，区分就绪态返回 `200`/`503`，含 `version`/`uptimeMs`/`mode`，不暴露 `sessionActive` 且有意不刷新空闲超时）。

### 修复与硬化
- **消除 PTY 误判与 `standaloneMode` 分裂**：保持显式 `--mode=standalone` 并拒绝非法 `--mode=*` 参数（不再用 `process.stdin.isTTY` 猜测）；`RequestContext` 与 `core.ts` 统一注入 `standalone` 布尔值，移除 `tools/shared.ts` 的 `argv` 兜底；禁止 `resolveDelegateContext` 在无宿主根时静默回退插件根目录。
- **OpenCode 守护进程池止血与解绑**：`opencode-daemon.ts` 保留 `ref`'d `delay()` 并在子进程已退出/触发 `exit`/`error` 时即时唤醒；`ensureSlot()` 在 `inUse > 0` 探针超时时返回 `fallbackReason` 避免误杀在跑任务；Windows 退出强杀改 `spawnSync`（2s 超时）；v0.25.0 在 `task-execution.ts` 解绑生产 `acquire()`（OpenCode 2.6.6 认证与端口 TOCTOU 重构排期 v0.26）。
- **Store 复合签名防漏扫**：`storeIdleSkipScan` 升级为目录 `mtimeMs` + 排序 `.json` 文件名集合复合签名，并在外部删除文件时同步移除条目，修复 FAT32/9p 等粗粒度文件系统同秒漏扫缺陷。
- **更新预检硬化**：`process.ts` 在 POSIX 补 `access(X_OK)`、`whichCache` 加 generation 并在清理时同步调用 `clearShimCache()`；`health.ts` 对 WSL 更新提前 fail-fast 并提示手动更新，非 WSL 更新复用 `buildSpawnSpec` 并在首次 miss 时刷新 PATH 重试一次，仅在命令成功时清除退避缓存；`pythonPromise` 失败不再永久缓存 `null`。
- **设置中心单面板、完整 ARIA 与主题性能优化**：设置页改为单面板切换与完整 ARIA APG `tablist/tab/tabpanel`（含方向键/Home/End、`data-focus-key`、搜索态清空单一选中与 `focusSection` 联动、缓存搜索文本）；移除全局 `activeHubSection` 与死代码；`styles.css` 移除 `background-attachment: fixed`、清理 T3 死样式，并将 `.settings-hub-nav` 纳入三处无障碍/性能降级块（`reduced-transparency` / `data-reduced-effects` / `reduced-motion`）。
- **Conductor Bar 体验与无障碍修复**：徽标改为读取 `snapshot.standaloneMode`、发起失败保留议题与抽屉、Enter 补 IME `isComposing` 守卫、`sync()` 异常防护并自动清理禁用成员、补全 `aria-pressed`/`role="status"`/`aria-controls`；拉起后优先聚焦主控汇总任务；异步安装/更新失败补发 toast。

### 旗标收敛与门禁升级
- **26+1 → 6 个开关**：拆除 `legacy020CompatEnabled()`（`schemas.ts` 与 `watchdog.ts`），将多信号判活迁至显式 `WatchdogConfig.multiSignalMode`（`off | shadow | enforce`），固化 16 项默认开启能力与 1 项默认关闭（`sessionProcessReuse`），物理删除 `sessionT3Layout` 与死 env `CLI_TEAM_WATCHDOG_MULTI_SIGNAL`，移除空置的「专家覆盖」面板；保留 5 个用户开关 + 1 个内部 env-only `opencodeDaemonPool`（配置补丁拒绝持久化内部开关）。
- **门禁增强**：`scripts/check.mjs` 新增 `app.css` 90% 警告线与可选 `--release` / `CLI_TEAM_RELEASE_CHECK=1` 洁净树校验；`scripts/bench.mjs` 新增 `entryParseBytes` 与 `initializeP95Ms`。

## [0.24.0] - 2026-12-22

### 新增
- **统一设置中心（Master-Detail）**：设置页重构为单页分区导航（CLI 与模型 / 外观与主题 / 调度与并发 / 安全与审批 / 看门狗与运行 / 环境与诊断）+ 跨分区即时搜索，取代旧「常用 / 进阶 / 高级」三档结构；首屏聚焦已安装并启用的 CLI。
- **四套新材质主题**：新增液态玻璃、磨砂玻璃、羊皮纸、棱镜暗曜；正文与次级文字（含 `--text-3` / `--text-4`）对比度均 ≥ 4.5:1，并在 `prefers-reduced-motion` / `prefers-reduced-transparency` / `data-reduced-effects` 下自动降级为高不透明度纯色表面。
- **命令面板与脱敏复盘导出**：新增 `Ctrl/Cmd+K` 命令面板（模糊切换视图与 11 套主题、打开设置分区、刷新快照、打开活跃任务 Diff、运行 Doctor）；一键导出当前会话/Run 脱敏复盘（Markdown/JSON，纯客户端 Blob 下载，零服务端调用，内容经二次脱敏与字节上限截断）。
- **对话与任务增强**：事件分类过滤、按文件折叠 Diff 与上下文水位条；另预留独立的无副作用 Git 检查点模块 `checkpoints.ts`（尚未接入 MCP 工具或 UI）。

### 性能与存储
- **硬预算 +20%**：源码行数/字节、`app.js`、`app.css`、`server.mjs`、server chunks、core chunk 与 dist 总量统一上调 20%（`1.15 × 1.2 = 1.38`），并同步 `scripts/check.mjs` 与 `docs/agent/architecture.json`。
- **热点拆模块**：新增 `store-audit.ts`、`store-codec.ts`、`src/server/tools/*`、`opencode-daemon.ts`、`worktree-pool.ts`、`checkpoints.ts` 与 `src/shared/export-bundle.ts`、`command-palette.ts`、`styles-hub.css`、`styles-features.css`，整体开关增至 26 项（新增内部开关 `opencodeDaemonPool`，默认关闭）。
- **冷启与热路径**：紧凑单行任务 JSON（旧美化 JSON 仍可读）、`tasks-index.json` 索引、按 revision 冻结的快照片段缓存、`opencodeDaemonPool` 守护进程池，以及预留的 `WorktreeWarmPool` 工作树预热池（尚未自动调用 `warm()` 预热，恒定确定性回退 `prepareExecutionWorktree`）；入口保留 `setTimeout(..., 60)` 延迟加载 `core.js` 以保护冷启 `emptySnapshot <= 15ms` 快路径。

### 修复
- **降级重试自相矛盾**：修复降级参数重试仍输出「不会自动重试 / CLI 调用失败」的矛盾错误事件；`waitForProcess` 抛错时也通过 try/finally 补齐首错，避免丢失。
- **`_appNonce` 兼容补丁**：当宿主剥离 `_meta` 时按工具名单回退 `_appNonce`，保持恒定时间校验与 fail-closed，不向只读/非 appOnlyWrite 工具注入。
- **跨平台测试夹具**：修复 9 个跨平台（Windows / Linux / macOS）测试夹具。
- **更新链路三项修复**：`health.ts` `commandArgv()` 对与 `provider.executable` / 自定义可执行路径同名的首个 token 去重（修复 `qodercli qodercli update` 等自更新 CLI 误把命令当提示词执行）；`checkAllUpdates()` 改调 `team_provider_probe({ checkUpdate: true, allProviders: true })` 取代已弃用且被宿主禁用的 `team_provider_check_updates`；新增 `buildNpmNoUserconfigRetryArgs()` 在 `npm` 命中 `is not a legal HTTP header value` 时自动跳过无效 userconfig 重试一次。

## [0.23.0] - 2026-12-21

### 安全与协议修复
- **ACP 授权 fail-closed 与降级修正**：单次 `allow` 仅精确匹配 `allow_once`，严禁升级至 `allow_always` 或按子串模糊命中；缺少匹配项时拒绝/取消而不硬编码发字符串。`doubao` ACP 路径改用实际 provider 做思考强度降级与登录提示。ACP 鉴权错误（`AcpAuthError`）直接失败，不再静默回退至可能放宽权限的 headless；跨厂统一收集 `permission_denials` 至任务字段。
- **OpenCode 重试与能力表对齐**：降级重试复用单次计算的 `opencodeContextInjected` 与 `opencodeInjectedEnv`；统一 `doubao` 在 `provider-manifest.ts` 与 `capabilities.ts` 的无 resume 声明。
- **上下文截断与协议漂移基线**：截断实体保护正则补齐十进制/十六进制数字实体（`&#123;` / `&#x1F;`）；`provider-manifest.ts` 新增 `capabilityVerified`（`captured` / `documented` / `unverified`）并将未抓包厂商 `usage` 强制标为 `unreported`；`health.ts` 输出只读 `protocolDrift` 提示（绝不自动改写 CLI 参数），新增诚实标注来源的合成 NDJSON 协议夹具（`claude` / `codex` / `antigravity`）。
- **接力预览与会话隔离**：新增纯函数 `buildTakeoverRelay`（严格执行脱敏 → 转义 → 实体安全预算截断 → 包裹闭合标签 → `contextDigest`），以 `0o600` 原子落盘并仅记录被剥离的 env 键名；`team_task_detail` 支持只读 `takeoverPreview`（无需 `sessionNonce`，只读模式可见），`team_task_takeover` 校验 `contextDigest` 防 TOCTOU。`team_snapshot` 默认仅返回同会话正文及跨会话 `crossSessionSlots` 轻量计数（`includeCrossSession: true` 时外会话标记 `hostIsolated: true`）；Standalone 无 `sessionId` 时明确拒管宿主任务并提示「此任务归原宿主管理，请回原窗口操作」。
- **工具契约与门禁**：冻结 MCP 工具数为 40 个，16 个 appOnly 写工具在 `_meta` 与 `TOOL_POLICIES` 双重显式标注 `appOnlyWrite: true`；修正 `team_provider_models` / `team_provider_check_updates` 为普通读策略，标弃用 4 个重叠工具并压缩冗余描述；同步根目录与 `claude-code-plugin` 的 `SKILL.md` 单一源并在 `scripts/check.mjs` 加入一致性断言；补齐 `serverChunks` 总量（`<= 540,000 B`）与 `core-*.js`（`<= 170,000 B`）硬门禁及 `store.ts` / `tools.ts` 行数警戒。

### 性能、存储与跨平台
- **Store 缓存与退出崩溃刷盘修复**：超过 200 任务存在 `evictedIds` 时保留 `listCache` 热缓存，避免 `listTasks()` 退化为 O(N) 同步重载；修复 `flushAllSync()` 反条件并清理 `persistQueues` 与 `lastDeferSignalAt`，退出不再重写已落盘老任务至 `.crash2.tmp`。
- **审计日志自动轮转与尾读**：`approvals.jsonl` 与 `merges.jsonl` 统一执行 4 MB 串行写前轮转（保留 `.1.jsonl`）与 256 KB 尾读，轮转/写入失败仍严格 fail-closed。
- **macOS 进程身份与路径告警**：`process-identity.ts` 补齐 `darwin` 下基于 `ps -o lstart=` 的进程启动时间解析；`paths.ts` 保留 `~/.qoder-cn` 兼容回退并显式 stderr 告警；`claude-code-plugin/.mcp.json`、`codex-plugin/config.toml.example` 与 `sync-antigravity.mjs` 统一显式保留/校验 `CLI_TEAM_DATA_DIR`。
- **死代码清理与开关治理**：移除 `ui.ts` 废弃 `chunkBodies`、`standalone.ts` 死正则 `UI_CHUNK_PATH_RE`、`tasks.ts` `shutdown()` 双关 ACP、`tools.ts` 重复鉴权与 `settings.ts` 冗余 500ms 轮询；`features.ts` 保留 25 项注册表兼容并新增 5 项用户可见开关子集及 `resolveWatchdogMultiSignalMode()`（`off|shadow|enforce`）；`bench.mjs` 新增 `--evict`（`taskCount=250`）。

### 界面体验与直白回执
- **第一层人话化与传话回执条**：新增纯映射字典 `src/shared/receipt-copy.ts`，对话与任务详情顶部挂载可折叠「传话回执条」（原始枚举/技术键与版本漂移提示收进折叠详情）；修复重复「估算 tokens」、WSL 目录提示与 `diff-drawer` 原生开关名（改为白话 + 一键跳设置页，`mergeWorktreeReview` 保持默认关闭）；`ui-check.mjs` 加入 8 项第一层禁词回归断言。
- **防丢轻闭环**：按会话隔离输入草稿、提交防双击并在失败时保留草稿（零自动重试）；`session_expired` 干净锁定输入；`cancelled` 与限流卡片补充「再试一次 / 换个 CLI」入口；对话栏复用「查看改动」打开 Diff 抽屉；接盘面板接入只读接力预览并绑定 `contextDigest`。
- **单 IIFE 严控体积**：浏览器包移除 `features.ts` 依赖，`dist/app.js` `320,913 B`（`+4,327 B`）、`dist/app.css` `90,217 B`（`+1,283 B`），合计净增 `+5,610 B`（严守 `<= 6,144 B` 预算）。

## [0.22.1] - 2026-12-21

### 修复
- **修复 0.22.0 快照同步异常**：`team_snapshot` 不再因任务库中存在其他宿主会话的历史任务而整体拒绝；仅在 `args.sessionId` 与请求上下文会话不一致时拒绝，单任务读取与写操作仍按任务归属校验。
- **修复对话发送目录范围误拒**：宿主把插件安装目录当作工作区根返回时，服务端不再将其当作默认工作目录或 cwd 白名单；派发回退到任务自身 `cwd`，并保留路径存在性、目录与 realpath 校验。
- **修复 OpenCode `#variant` 不可用未降级重试**：启动参数白名单补充 `variant unavailable/not available/not supported/unsupported`，在无副作用前触发单次 `stripOptionalParams` 降级重试，并将被剥离的 `reasoningEffort`/`contextWindow` 写入 `degradedParams` 与重试事件。
- **修复 Linux / macOS 将 `/` 路径误判为 WSL**：`isWslCommand`、`tasks.ts`、`resolveProviderEnv`、`task-recovery.ts`、`chooseAutoProvider` 与 `health.ts` 仅在 Windows 宿主下将 `/` 前缀识别为 WSL 命令/路径。
- **修复 Linux 僵尸进程误判存活**：`watchdog.ts` 与 `concurrency-guard.ts` 的 `isPidAlive` 在 Linux 下额外读取 `/proc/<pid>/stat`，将 `Z`/`X` 态判为未存活。
- **修复失败任务重复写入相同 `error` 事件**：`task-headless.ts` 追加退出错误前与末尾 `error` 事件去重。
- **统一 `team_playbook_run` 与 `team_delegate` 的 `cwd` 口径**：无有效宿主根时均回退到显式传入的任务 `cwd`（仍保留存在性、目录与 realpath 校验）。
- **改进跨平台门禁与预算**：`scripts/smoke.mjs` 等待子进程退出并带重试清理临时目录；`scripts/ui-check.mjs` 支持 `CHROME_PATH` 与 macOS/Linux 常见浏览器路径；调整产物预算 `app.js <= 336 KiB`（`344,064 B`）、`dist <= 960,000 B`；Windows 专属单测与非 Git 目录 `check-ignore` 校验增加精确跳过。

## [Unreleased / 0.22.0] - 2026-12-18

### 新增与优化
- **轻量纯文本 Token HUD**：对话头部状态芯片与任务详情展示「缓存读(命中) / 输入(含新输入与缓存写明细) / 输出」及缓存命中率百分比（`cacheHitRate`）；遵循 `verified`（终态）/`partial`（实时未终态）/`unreported`（未上报）三态，旧任务或未上报时显示「未上报」，绝不显示估算值。
- **只读模式写保护**：磁盘只读（`readOnlyMode`）时禁用新建派发、发送、审批、取消、合并与「保存权限策略」等写操作，并在对话页与设置页给出常驻可读提示。
- **standalone 会话过期引导（V17）**：standalone 仅以真实任务输出事件或用户主动操作为活动信号，纯 SSE 心跳不再无限保活；会话超时清空前推送 `session_expired` 事件，页面立即停止自动重连与轮询，并提示「会话已过期，请从终端重新打开控制台链接」。
- **UI 体积与架构收口**：provider 专属启动参数错误模式内联至 `capabilities.ts` 并断开对 `provider-manifest.ts` 的依赖（浏览器包回收约 5KB）；设置页改从共享 `antigravity-policy` 引入并移除 `UI -> server` 过渡放行（零例外）；`tasks.ts` 解耦目标收紧至 `<= 800` 行。
- **冷启 `emptySnapshot` 快路径（S3-1）**：空数据目录在完整服务初始化前即可返回 O(1) 临时空快照（标记 `cached/loading`、保留合法 V29 `defaultView` 与真实进程 epoch；存在任务、磁盘快照缓存、增量/条件请求或关闭 `snapshotDiskCache` 时自动跳过），握手后后台异步加载核心与预热 `which`/Windows `.cmd` shim。实测 `initialize -> emptySnapshot` P50 约 1.7ms，扣除裸 Node spawn 基线后的服务端额外开销约 7ms。
- **派发提速与可观测性（S3-1）**：模型实时发现按 `provider + cacheFile` 单飞、失败冷却持久化；WSL 探测/路径解析统一走 5 分钟 TTL 单飞缓存；`metrics.jsonl` 新增 `dispatch_stages`（校验/模型检查/技能/worktree/spawn/首事件等子阶段耗时）。启动预热后 `dispatch -> spawn` P50 由 110ms 降至 36ms（-67.3%）。

### 修复
- 修复仅凭 SSE 连接即可让 standalone 空闲会话永不超时的问题。
- 修复 `team_provider_models(cachedOnly: true)` 在无缓存时仍可能在后台启动模型探测子进程的问题；现在无缓存时只返回本地配置/内置模型或空结果，绝不 spawn。

## [0.21.0] - 2026-12-16

### 新增与优化
- **看门狗改为默认只提示、不自动杀**：默认取消 120s idle 自动强杀；到达可配阈值只写入信号快照日志（最后输出时间、子进程、CPU、mtime、输出增量等）并在控制台弹出「继续等待 / 延长 / 终止」（新增 appOnly 工具 `team_watchdog_decision`）；自动硬上限（`autoKillAfterMs`）默认关闭，仅在显式配置时生效；ACP 5 分钟热会话 idle 纳入统一信号日志。多信号判活先影子模式记录，强制执行开关默认关闭。终止后保留完整日志与现场，不承诺 checkpoint/resume。
- **对话页单套自适应与斜杠面板**：参数条只显示当前生效 chips（模型/上下文/模式/思考/技能），其余收进「更多选项」；模型与上下文合并选择并按免费/自定义/其他分组；输入 `/` 弹出分组斜杠面板（控制台内置 + CLI 原生透传 + 技能挂载），支持模糊过滤、↑↓/Tab/Enter/Esc 与中文输入法防误触；`/usr/...` 等路径不拦截，无匹配按原文发送，浮层打开时 Enter 只选不发。
- **OpenCode 模型元数据与上下文档位**：`ProviderModelOption` 增加 `billing`（免费/付费/未知，未知不猜测并带可核验来源）、`contextMax` 与 `contextSource`；免费/自定义模型分开展示；自定义模型可按「用户覆盖 > OpenCode `limit.context` > 未知」选择上下文档位；任务派发时冻结模型元数据快照，不改默认模型；standalone 会话经技术验证使用 `OPENCODE_CONFIG_CONTENT` 合并注入（不改用户 `opencode.json`），非 standalone 降级为只展示+自填。
- **设置页三档与搜索**：设置页改为「常用 / 进阶 / 高级」+ 搜索，移除调试开关行，发送快捷键去重到对话输入框，形象/头像入口合并，危险操作（移除可选 CLI、终止静默任务）二次确认，空状态与无搜索结果引导，旧配置无损兼容迁移（新增 watchdog 默认值与模型上下文档位保留）。
- **首屏与运行期性能**：入口拆分为极简 `index.ts` + 懒加载 `core.ts`，首屏磁盘快照缓存先返回并在后台刷新；`team_snapshot` 支持增量任务 delta 与全量对账回退；standalone 通过 SSE 事件驱动刷新（断开自动回退轮询）；UI 流式按 rAF 合帧；写盘 debounce + 原子写 + 崩溃同步 flush；旧 task JSON 兼容读。
- **稳定性与灰度开关**：新增 9 个特性开关（首屏缓存、增量快照、事件驱动、UI 合帧、崩溃保护、看门狗多信号影子/强制执行、会话进程复用、OpenCode 上下文注入），关键路径可逐项回退；会话/进程复用默认关闭且禁止跨任务/跨模型；补充看门狗误杀复现探针、A/B 基准脚本、soak 与故障注入测试。

### 修复（0.21.0 隐藏缺陷，不升版本）
- **首屏缓存与增量撞号**：快照增加进程纪元 `epoch`（pid+启动时间），`unchanged` 需 revision+epoch 同时匹配；加载磁盘任务后 bump revision 并重新对齐；首屏/本地缓存剥离审批与看门狗提示，缓存不参与 `sinceRevision` 判定；增量合并校验 epoch 并拒绝缓存基线，合并失配保留上一份完整快照并立即全量对账。
- **批量审批摘要**：快照与 `team_approve_batch` 统一按全部待审请求计算 `batchDigest`，同时接受子集与全量摘要，修复多任务同时待审批时批量允许/拒绝必报错。
- **看门狗**：输出恢复、取消/中断/失败/正常结束均清除残留提示；重启读回时丢弃终态任务的旧提示；修复多信号强制执行+影子的 1ms 重布防忙循环；ACP 活跃回合 idle 只记信号不强杀；跨会话看门狗提示在顶部常驻条可见。
- **OpenCode**：追加指令时重算模型元数据快照；`OPENCODE_CONFIG_CONTENT` 深合并用户已有 env（不可合并时降级不覆盖）并经 WSL 内层透传；`opencodeContextInjected` 以实际注入结果为准；上下文优先级改为单轮选择 > provider 覆盖；已有任务选「默认模型」会清除任务级模型。
- **斜杠面板**：`ls /` 等句中斜杠回车不再误选/清空；斜杠导航不拦截 Ctrl/Cmd/Alt 修饰键；过滤后按 id 保持选中项；替换区间按 token 末尾计算；提交后关闭浮层。
- **设置页**：搜索词持久化，1s 轮询重建不丢失；搜索命中自动展开折叠卡片；危险确认默认聚焦「取消」；「恢复默认形象」二次确认；新增看门狗阈值与运行开关入口（持久化到 `TeamConfig.featureOverrides`，环境变量仍优先）。
- **性能与一致性**：SSE 断线后真正回退轮询；事件驱动刷新加 500ms 上限与在途补发，避免连续输出饿死；崩溃同步 flush 补写在下途写；`snapshotDiskCache` 关闭时清除旧缓存，避免回放旧数据。
- **验收报告**：`artifacts/reports/0.21.0/REPORT.md` 数字更正为与 `bench-0210.json` 一致（派发→首输出为 +3.4% 变慢），并注明阈值为事后口径、“首屏可交互”仅验 DOM 标记、“启动”为服务端就绪。
- **多 CLI 交叉评审二次整改**：提升实时模型探测超时至 15s（可配）并补全 Antigravity 静态目录；修复看门狗影子判活在无子进程 CPU 采样时受宿主 CPU 干扰及 `touch()` 后基线未推进、`team_watchdog_decision` 缺少待决提示校验、清理失败误标 `watchdogTerminated`、`autoKillAfterMs <= idleTimeoutMs` 校验与 `watchdogMultiSignalEnforce` 描述纠偏；修复增量快照及任务详情下全部 `waiting_approval` 任务 `batchDigest` 同步与 `flowDiagnostics` 全量口径；修复清除默认模型后 `modelSnapshot` 丢失与 `modelContextOverrides` 优先级、`OPENCODE_CONFIG_CONTENT` 嵌套非对象拒绝覆盖；修复对话视图 `scheduleChatPatch`/`handleToolResult` 刷新跨会话看门狗顶部条、上下文 chip 聚焦及危险确认统一走 `confirmAction`；补充 `takeover` 跨 Windows/WSL 隔离守卫与 `index.ts`/`core.ts`/`store.ts` 启动及只读防写守卫；同步 `ARCHITECTURE.md` 开关表至 25 项并补齐发布包文档清单。

## [0.20.0] - 2026-12-14

### 优化与新增
- **Worktree Unified Diff 审查与安全本地合并闭环**：新增 `team_review_changes`（基于 `git merge-base` 覆盖已提交与未跟踪变更）与 `team_merge_preview`（基于 `git merge-tree --write-tree` 零副作用预检冲突和主工作区脏状态）以及 Diff 抽屉；在 `mergeWorktreeReview` 开关启用时提供 `team_merge_apply` / `team_merge_undo` 闭环（一次性 5 分钟 `confirmToken` 绑定内容树 `treeOid` 防 TOCTOU、脏工作区拒绝且绝不自动 stash、单仓并发合并锁、`refs/cli-team-backup/<taskId>` 本地备份、先写 `<data>/audit/merges.jsonl` 审计后 `--no-ff` 合并、24 小时默认 `git revert -m 1` 撤销与二次确认后清理 worktree）。
- **任务可靠性、审批唤醒与 Qoder / 能力矩阵修复**：新增 Qoder CLI `status` 登录态探测与账号邮箱/用户名/头像/内联 Token 严格脱敏（通过本地 MCP 实机探针、连续 3 次真实调用与 `team_doctor` 验证）；`team_wait` 遇到未升级 `waiting_approval` 立即唤醒宿主并直出待审摘要（消除 60–120s 空等超时）；修复 `stream-json` 闭 stdin 进程源码误触假审批弹窗与全局 `empty_output_exit_zero`；折叠豆包 `[cli-chat]` 内部噪音并支持 `team_task_detail` 安全 UTF-8 分页与正文全文直出（512 KB 结果保留）；设置页拆分为「基础 / 高级」双页签，统一 Qoder `400K`/`1M` 上下文展示，解锁 OpenCode 思考强度（`#variant` + `--thinking` + `--standalone`），屏蔽/标注不支持参数并按 `providerId` 隔离自动保存提示。
- **安全与权限加固**：对全部 `appOnly` 写工具（审批、重试/接盘、合并/撤销）强制启用运行期 256-bit `sessionNonce` 与 `sessionId` 任务归属校验；`validateCwd` 与 worktree 边界强制 `realpath` 校验拦截 symlink/junction 逃逸；对话页精简为「CLI / 模式 / 目录」3-Chip 工具栏并增加首次切换可写模式确认条（仅本次 / 本会话 / 始终）。
- **Playbooks 协作模板、Doubao ACP 预留与环境诊断**：新增 `team_playbook_list` / `team_playbook_run`（代码审查评审席、方案 PK、DAG 串行流水线）与实时刷新结论卡；泛化 ACP 支持 `doubao acp serve`（`doubaoAcpTransport` 默认关闭）；新增 `team_doctor` 及设置高级页一键脱敏环境诊断。
- **微内核拆分与 CSP 兼容预算治理**：`src/server/tasks.ts` 拆分为 5 个核心模块与 thin facade（`<= 1,200` 行），服务端启用 ESM 动态分片（`<= 350 KiB`）并保持单文件 IIFE UI（`<= 310 KiB`）直接内联以兼容 Antigravity/Qoder 严格沙箱 CSP，收敛 5 个热路径开关默认开启并移除 `startupSnapshotPrebuild`。

## [0.19.5] - 2026-12-13

### 优化与新增
- **Windows 与 WSL 彻底隔离（方案 A）**：设置页主列表拆分为「Windows 本机」与「WSL」独立分组，右侧「WSL 桥接」卡片新增 `WSL 默认工作目录`（拒绝 Windows 路径和 `/mnt` 挂载）；对话页 CLI 下拉按环境 `<optgroup>` 分组，切换 Windows ↔ WSL 自动记忆并切换对应目录，并在误填跨环境路径时显示守卫提示条且禁用发送；后端 `chooseAutoProvider` 按工作目录环境选人，`team_delegate` 双向拒绝跨环境路径混用。


## [0.19.4] - 2026-12-13

### 优化与新增
- **极简设置页与可视化 WSL 桥接**：主列表默认只展示已安装并启用的 CLI，未启用/未安装 CLI、自定义表单、团队成员与技能信任边界均默认折叠；「其他 CLI 工具」下拉仅显示名称；右侧新增「WSL 桥接」卡片（开关、发行版选择、`team_wsl_discover` 一键扫描并加入），配置写入 `TeamConfig.wsl` 运行时回退（环境变量保持最高优先级）。
- **干净的流式对话界面**：对话页默认聚焦聊天会话，通过顶部「含 MCP 任务」开关按需查看主控 `team_delegate` 任务；连续流式 `assistant` 片段合并渲染并抑制重复 `result`；去重后的系统状态与工具日志收敛为单行状态提示和折叠胶囊；顶栏瘦身为单行加「更多选项」面板，修复底部输入框裁切。
- **可配置发送快捷键（默认 Enter 发送）**：对话输入框默认 `Enter` 发送、`Shift+Enter` 换行并拦截中文 IME 选字；发送按钮旁与设置页外观区均支持切换 `Enter` / `Ctrl/Cmd+Enter` 并持久化保存至 `TeamConfig.chatSendKey`。
- **包体积与静态资源优化**：`src/ui/assets.ts` 剩余 8 个内置猫模板同样参数化内联，避免静态 `.svg` 重复打包，确保 `dist` 总体积控制在门禁预算内。


## [0.19.3] - 2026-12-13

### 新增与完善
- **WSL 符号链接探测与看门狗内层清理**：`wsl.ts` 使用 `find -L` 发现符号链接 CLI（`qodercli`/`codebuddy`/`doubao`/`opencode` 等）并仍由 `readlink -f` 拒绝 `/mnt` 落点；`tasks.ts` 同步识别 `custom.executable`；`watchdog.ts` 在超时/异常退出时先清理 WSL 内层标记进程再执行 `taskkill`；设置页卡片展示 `WSL · <distro>` 来源徽章。
- **便携口袋头像热加载、GIF 支持与 standalone 微服务端**：支持 PNG/JPEG/WebP/SVG/GIF（魔数/尺寸校验）与 `profile/avatars/<cli>.<ext>` 直放热加载（按戳缓存，不将 Base64 写入状态文件）；standalone 新增受会话与 `AVATAR_SECURITY_HEADERS` 保护的 `GET /avatars/<file>` 路由，并在首次换取 Cookie 后剥离 URL `#token=` 以支持刷新续用。
- **t3code 工作台与看门狗恢复 UI 补齐**：右栏检查器明确标注「工具事件与变更记录（非文件级 Diff）」；工具/长状态事件收为单行可折叠胶囊；Composer 支持 `@cli` 与 `/model` 快捷切换；对话页与完整会话弹窗在开启 `taskWatchdog` 时为失败/中断任务提供原地重试与换人接盘操作。
- **门禁与构建瘦身**：10 个模板动物 SVG 在 `src/ui/assets.ts` 参数化内联（外观不变，`app.js` 降约 6.6KB）；`scripts/check.mjs` 增加 `tasks.ts <= 2,944` 与 `wsl.ts <= 250` 行数硬断言；`Store.init()` 减少重复启动扫描以改善冷启动首包。


## [0.19.2] - 2026-12-13

### 修复与收口
- 补齐自定义头像 MCP `resources/read` 优先通道与 `team_avatar_read` 工具兜底；保留入口图标供宿主工具 metadata 读取。
- 补齐 WSL cwd 分叉（`readlink -f` + `test -d` + `wsl.exe --cd`）、`CLI_TEAM_WSL_TASK` 内层孤儿清理、`health.source: host` 与模块图 chunk 门禁。


## [0.19.1] - 2026-12-11

### 优化与清理
- **设置页/流程/会话组件瘦身**：272 处 `document.createElement` + `className` 成对写法改为复用 `el()`，DOM 行为与元素类型完全不变；src 减少 272 行，`app.js` 304,576B → 295,262B（-9,314B），dist 余量由 104B 提升到 9,418B。
- **standalone 单目录沙箱**：standalone 为每个 `tools/call` 注入请求上下文（`cwd` = 启动目录，可用 `CLI_TEAM_STANDALONE_ROOT` 指定），`validateCwd` 的单目录白名单在独立模式下同样生效；不改变 MCP 模式边界。
- 验收补充：`team_delegate` 缺失 cwd 拒绝、`team_approve` 未知任务拒绝、`team_avatar_upload` → `team_avatar_read` 字节级回环、快照携带新头像哈希、`team_chat_resources` 仅暴露单工作目录。
- 验收：全量 317/317 通过，`ui:check` 68 项全过（含 12 项设置页/提供商/头像用例），standalone 与 t3 浏览器 E2E 零异常。


## [0.19.0] - 2026-12-11

### 新增
- **standalone 双模**：`node dist/server.mjs --mode=standalone` 启动本地工作台并打印带一次性口令的回环 URL，浏览器直接使用；调度、存储、审批与单目录沙箱完全复用，不新增第二条写路径。安全锁含 127.0.0.1 绑定、fragment 一次性口令换 `HttpOnly; SameSite=Strict` 会话、Origin/Host 校验、无 CORS、空闲 30 分钟过期与 CSP。
- **HTTP 传输桥**：`HostBridge` 在 standalone 下自动切换 `fetch /rpc` + `EventSource /events`，事件流中断退回既有轮询；`app.html` 的宿主占位符替换为 `/app.css`、`/app.js` 引用，CSP 保持 `script-src 'self'`。
- **便携口袋**：`CLI_TEAM_PROFILE_DIR` 将全部状态收进单一目录，显式 `CLI_TEAM_DATA_DIR` 优先。

### 优化与清理
- 服务端打包启用 esbuild `splitting`，懒加载模块拆为独立 chunk，`server.mjs` 由 352,103B 降至 332,196B，为后续阶段腾出预算。

## [0.18.0] - 2026-12-11

### 新增
- **对话三栏工作台（默认关闭）**：新增 `session.t3Layout` 开关（`CLI_TEAM_WORKBENCH_LAYOUT`）。开启后对话视图为左会话栏 / 中对话 / 右检查器三栏；右栏只读展示待审批计数、最近 20 条工具事件与变更文件清单，不复制审批动作、不做文件级 Git Diff；窄屏按容器宽度折叠，首次进入默认落在对话视图。
- **对话流增量重绘**：`syncStream()` 改为按事件签名做前缀比对，只删除并重绘分叉后的尾部，已完成消息的 DOM 保持冻结；500 事件会话追加 1 条事件只渲染 1 行（此前整表重建）。

### 优化与清理
- 内置猫头像 SVG 去除注释与多余空白（图形、颜色与尺寸不变），`app.js` 减少 6,864 字节。

## [0.15.0] - 2026-12-08

### 新增
- **单会话 ACP 热复用与 `generation` 隔离**：`AcpSessionRunner` 引入 `generation` 世代号与活跃回合绑定，取消/超时后的迟到 `session/update` 与 `session/request_permission` 一律丢弃并快速拒答，防止跨轮串线或残留授权状态；同会话内（`cwd` / `profile` / `mode` / `model` / `reasoningEffort` / `skillIds` / `addDirs` 基线不变）复用既有 ACP 子进程，任意基线变更即强制销毁旧进程、清空已批准缓存并重建，空闲超时、`team_chat_close` 或服务端退出自动清扫子进程。
- **独立「对话（Chat）」Tab 与 3-Tab 主导航**：侧栏升级为「流程 · 对话 · 设置」三段式导航。对话 Tab 直接复用 `TaskManager` + `adapters.ts` + `cli-env.ts` 唯一底层通道（支持 `validateCwd` 白名单校验、`send()` 单轮覆写模型/思考强度/上下文/技能/模式、非法模型硬拒绝、摘要续接透明标注、切换 `cwd` 显式新开会话与可选带入摘要），复用置顶吸顶审批条并通过增量 `patch()` 保持打字聚焦不被轮询打断。
- **技能双源 opt-in 与 MCP 只读发现**：`skills.ts` 扩展支持内置、受信目录、宿主 Agent 与目标 CLI 全局技能汇总，默认全不勾选（显式 opt-in），读取全局目录严格限定 `<skills-root>/<single-subdir>/SKILL.md` 子路径（拒绝 symlink 逃逸与同级配置/凭证文件）；新增 `mcp-discovery.ts` 与 `team_chat_resources` / `team_chat_close` 工具，仅读取白名单 MCP 配置并输出去用户名路径与脱敏（`<REDACTED>` / 剥离 query 与密码）JSON 参考片段。

## [0.14.0] - 2026-12-07

### 新增
- **MCP 取消基建**：服务端接入 `notifications/cancelled` 请求取消信号，级联中止在途的 `team_wait`、健康探测与更新检查长调用。
- **能力矩阵与两级显式回退**：新增 `src/shared/capabilities.ts` 作为 `reasoningEfforts` 与 `contextWindows` 单一事实源；保留旧/不兼容配置并在设置页标红提示；派发与 ACP 下发阶段显式就近降级并写入 `degradedParams`（不再静默丢弃 `minimal`），启动期零副作用参数错误最多触发一次去可选参数重试（绝不静默换模型）。
- **工作区全能与分级两级审批**：`antigravity-policy.ts` 的 `edit + scoped` 模式开放工作区内读写与常用开发查看命令（保留全量内置 Deny 与零 `fs` 写入）；审批接入独立持久化审计日志 `<data>/audit/approvals.jsonl`（严格先落盘再写 stdin/ACP，写失败中止），新增 fail-closed 风险定级与服务端不可绕过高危拦截栅栏、多槽 `pendingApprovals` 队列、宿主一审工具 `team_host_review_approval`、控制台带 `batchDigest` 校验的批量确认 `team_approve_batch` 与置顶吸顶审批条。
- **单写入者同 CLI 受控并发与冲突可观测**：解除全局 `clamp(8)` 截断，全局并发上限支持 `1–32`、单 CLI 并发支持 `1–16`（默认 `2`）；新增 `writer.lock.json` 单写入者互斥与基于 `ownerPid`/`ownerStartTime` 的中断恢复守卫（第二活跃进程自动 fail-closed 降级为只读模式，不抢写不误杀）；同一 Provider 并发运行期间禁用 `preferContinue`（`-c/--continue`）；支持 `team_delegate` 可选 `scopePaths` 派发前重叠预警、`crossModifiedFiles` 终态 worktree 交叉修改预警及流程卡 `#N` 实例编号。

### 优化与清理
- 清理 `src/ui/styles.css` 中未使用的历史 Office 视觉区块样式，控制 `dist/` 总产物维持在 `690 KB` 预算之内。

## [0.13.0] - 2026-12-07

### 变更与架构调整
- **移除可视化会议模块**：删除前端「会议」视图与服务端会议状态机、租约及 8 个 `team_meeting_*` 工具；既有本地历史 `meetings/` 目录予以保留不删除，主控 Agent 多轮研讨与总结规范沉淀至 `skills/cli-team/SKILL.md`。
- **UI Pro Max 专业化升级与设置页减法**：
  - 校准 6 套主题语义 Token 对比度，建立 `10/11/12px` 最小字号阶梯与数字列 `tabular-nums` 对齐，补充 `<360px` 窄侧栏 `@container` 自适应。
  - 常规配置项接入统一防抖自动保存与作用域提示（“仅对新派发任务生效，不追溯运行中任务”）。
  - Antigravity 策略页收敛为「strict / scoped / unrestricted」三档分段器与单一折叠区「高级权限与 ACP」，保留 `unrestricted` 与额外放行的二次确认与显式保存。

### 性能优化
- **MCP 启动与快照响应加速**：`initialize` 握手不再阻塞于磁盘恢复；`callTool` 入口增加 `refreshFromDisk()` 防抖，配合 `sinceRevision` 短路与尾部事件/摘要裁剪、自定义素材改走 `resources/read` 按需加载，以及任务日志批量刷盘与缓存列表，大幅缩短高频轮询耗时。
- **启动准备与画布优化**：合并任务启动前多次同步落盘、绕过 Windows `.cmd` shim 包装执行、并行准备只读技能/策略；流程画布缓存节点尺寸并在布局签名不变时跳过重排；`scripts/bench.mjs` 升级为 100 任务压测并接入 `npm run check`。

### 修复
- **多 CLI 流式输出与超时修复**：
  - 为 `qoder`（`-o stream-json` + `--permission-mode`）与 `doubao`（`--output-format stream-json`）补齐独立流式适配器与原生续接支持，修复非交互执行无流式事件与默认审批挂起问题。
  - 修复 `buildPromptCli` 参数顺序，确保 `--model` 始终置于 `-p` / `-t` / `--message` 等提示词标志之前；修复 `aider`、`cline`、`mimo`、`droid` 非交互参数。

## [0.12.1] - 2026-12-07

### 新增与优化
- 新增 `LICENSE`（GPL-3.0-or-later），同步打包清单与文档许可说明。
- 优化 MCP 启动握手、`ensureTaskLogLoaded()` 懒加载日志、模型列表 SWR 缓存与冷却降级，以及自适应快照轮询间隔。
- 新增 Antigravity 插件同步脚本在锁定目标文件时的平滑覆盖逻辑。

### 修复
- 调用 `qodercli` 时自动剥离 `QODER_CONFIG_DIR` 环境变量，避免配置目录污染导致调用失败。

## [0.12.0] - 2026-12-06

### 新增
- 新增多宿主适配（Qoder / Antigravity / Claude Code / Codex），支持并行模型发现与 Qoder CLI 模型识别。
- 新增 Antigravity Phase 1 会话级 `--settings` 权限策略装配、权限拒绝事件采集，以及 Phase 2 `agy acp --stdio` 实时审批通道与只读全局规则诊断片段生成。
- 补齐中英双语文档（`README.md` / `README.en.md`、`ARCHITECTURE.md` / `ARCHITECTURE.en.md`）。

[0.15.0]: https://github.com/yanglanyin19/cli-team-console/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/yanglanyin19/cli-team-console/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/yanglanyin19/cli-team-console/compare/v0.12.1...v0.13.0
[0.12.1]: https://github.com/yanglanyin19/cli-team-console/compare/v0.12.0...v0.12.1
[0.12.0]: https://github.com/yanglanyin19/cli-team-console/releases/tag/v0.12.0
