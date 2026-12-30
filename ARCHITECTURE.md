> 面向 Agent 的结构化机读版本：[`docs/agent/architecture.json`](docs/agent/architecture.json)

# 架构说明（0.31.0）

## 0.31.0 核心变更摘要

- **工具面 36 → 35（`appOnlyWrite` 15、开关 4 不变）**：移除零引用的 `team_config_get` 与 `team_asset_upload`（保留在用的 `team_avatar_read` 与 `catAssetResourceUri` 资源读取路径；`team_provider_check_updates` 弃用别名延至 0.32 移除）；新增 `appOnlyWrite` 工具 `team_session_manage({ action: "archive" | "unarchive", taskId })`（`owner: "task"`，仅限控制台 UI 经 `sessionNonce` 调用，模型侧不得调用）。`team_snapshot` 新增 `includeArchived` / `archivedLimit`（默认 50，上限 200）/ `archivedOffset` 只读分页参数，返回 `archivedCount` 与 `archivedSessions`。
- **可逆归档 `src/server/core/archive-store.ts`（Layer 2，行预算 `<= 500`）**：在 `<data>/archive/` 下维护 `intent.json` 崩溃恢复事务日志、`manifest.json` 元数据清单与 `tasks/<taskId>.json` 完整正文（均原子写入、`0o600`）；归档/恢复同步维护 `runs.json` 的 `deletedIds` 墓碑，启动时 `recoverPendingIntent()` 按任务正文实际所在位置对账墓碑并清除 `intent`。线程记录（`threads/*.jsonl`）完整保留，`<data>/audit/approvals.jsonl` 永不改写或删除；不做物理删除（延至 0.32），内部环境变量 `CLI_TEAM_SESSION_ARCHIVE=0` 回滚。上层 `tasks.archiveSession`/`unarchiveSession` 负责持久化队列排空与 ACP 热会话驱逐，`tools.ts` 的 `assertTaskOwner` 对未找到任务查询归档元数据兜底。
- **Index v2 写穿加速（默认开启，`CLI_TEAM_INDEX_V2=0` 回滚，不占 4 个特性开关）**：`tasks-index.json` 升级 `version: 2`，`TaskPersistor` 写入时防抖原子写穿内存索引镜像；逐条校验 `fileMtimeMs`/`fileSize`（与磁盘 `stat` 不一致即判失效），活跃状态任务强制全量读取，终态任务仅存索引存根按需水化；`store.rT()` 只扫描活跃任务不再触发终态存根水化，索引损坏或校验失败回退全目录扫描。
- **`ChildLedger` 并发写止血**：引入模块级按文件路径串行写链 `fileWriteChains`（`enqueueFileWrite`）消除同进程多实例并发 `flush()` lost update，并在写临界区内叠加跨进程 `open(lockFile, "wx", 0o600)` 独占锁（token 校验释放 + 陈旧锁超时回收）保护「读最新盘 → 合并 → 原子临时文件 rename」；`register()` 不再提前置 `loaded = true`。
- **孤儿清理真实闭环与归属 fail-closed**：`OrphanReaper` 由真实活跃根 PID 驱动并联动 `ChildLedger`；写锁获取后由 `core.ts` 显式调用 `tasks.runBootLedgerSweep()`（替代原先易与写锁竞争的 50ms 定时器）；`process.ts` 新增跨平台 `listProcesses({ fresh: true })`（补齐 POSIX `ps` 进程表枚举，核验时绕过 1500ms 缓存 TTL），移除 `sweepOrphans` 命中即 `break` 的提前退出，`task-acp.ts` 将 ACP 子进程注册/注销入账；`tools.ts` `assertTaskOwner` 在变更路径（`mutating`）对不存在/未索引且非归档任务直接抛错，对归档任务按归档元数据 `sessionId` 校验归属，绑定会话任务在缺失或不匹配调用方 `sessionId` 时一律拒绝（只读路径保留早退）。
- **MCP `notifications/progress` 门控与父进程看门狗**：`core.ts` 仅在客户端请求 `_meta.progressToken` 为非空字符串或有限数值、且 `CLI_TEAM_PROGRESS_NOTIFY !== "0"` 时发送服务端进度通知（无 token 不发、零 UI 字节成本）；`index.ts` 对工具调用 `_meta.progressToken` 做白名单类型保留/剔除；`process-identity.ts` 父进程看门狗启动期 PID 复用防护只触发一次回调并带重入保护，稳态零 PowerShell 轮询。
- **单趟 O(n) Markdown、流式尾块就地更新与高密度 UI**：
  - `components/markdown.ts` 改为单趟 O(n) 查找表扫描器（行内代码优先匹配使代码内部字符不充当定界符，兼容 CJK 标点并保护 `snake_case`），新增粗体、斜体、删除线（`<del>`）、有序列表、引用块渲染并保留 GFM 表格与 Diff 前缀着色；全程纯 DOM 构建，零 `innerHTML`、零自动链接（不生成 `<a>`）。
  - `components/chat.ts` 对对话内层头部去重精简（移除重复会话选择器、合并双 cwd 输入框为单一目录框），新增结构化工具行与零 LCS 的 `+`/`-`/`@@` Diff 轻量着色；流式输出采用尾块就地更新复用已定稿前缀 DOM 节点，避免 O(n²) 全量重建。
  - `app.ts` 会话栏按项目 `cwd` 分组折叠（内存态 `collapsedGroups` + `railRowCache` 键控 DOM 复用），归档/恢复按钮放在会话项 `<button>` 之外的兄弟节点（`.session-rail-row` 内，`:focus-within` 与 `@media (hover:none)` 可达，无嵌套交互元素），底部 `<details class="session-rail-archived">` 默认折叠并按需加载归档列表及兄弟恢复按钮，统一调用 `team_session_manage`。
  - `styles/tokens.css` 补齐浅色色板（`crystal` / `alabaster`）下 cyan/amber/emerald/iris 四个强调色的墨色安全覆写并修正级联顺序（连同 cobalt 实现 4 色板 × 5 强调色全矩阵文字 `>= 4.5:1` / 控件 `>= 3.0:1` WCAG AA），保留全部 4 材质 × 4 色板 × 5 强调色。
- **预算不变说明**：`scripts/check.mjs` 硬预算全部未改（`dist <= 798,720B`、`app.js <= 256,000B` / warn `235,520B`、`app.css <= 57,344B` / warn `53,000B`），仅在 `CORE_FILE_LINE_LIMITS` 显式登记 `archive-store.ts: 500`。实测（Node v26.13.1）：`dist=779,923B`、`app.js=227,300B`（≤233,500B 双闸门）、`app.css=56,039B`（≤56,200B 双闸门）；`ui:check` mock 70/70 PASS、`securityErrors=0`（非真机证据）。

## 0.30.0 核心变更摘要

- **P0-0 孤儿清理止血与双向账本**：`sweepOrphans` 拆分 `{ rootPids, excludePids }`，默认禁用全局 `byName` 盲扫，`byName`/`byParent` 均拒绝 `startedAt <= 0 / NaN`；`OrphanReaper` 与任务 `finally` 严禁将活跃白名单当根；`killProcessTree`（win32）先快照后代并双重验证；`listWindowsProcesses` 单飞 + 1500ms TTL；新增 `src/server/runtime/child-ledger.ts`（`<data>/runtime/children.json`，`0o600`、`load()` 合并防竞态、`CLI_TEAM_CHILD_LEDGER=0` 回滚）。
- **OpenCode 2.6.7 ACP 4 项错位修复**：允许 `authMethods: []` 并收紧词边界认证正则（匹配 `authentication`/`authorization`，排除 `author`）；保留 `configOptions.currentValue` 并推导 mode/model；`edit` 映射 `build` 且切换失败/停留 `plan`（含 50ms 迟到 `current_mode_update` 等待）时 fail-closed；有 `model` configOption 时跳过 `session/set_model`；静默 3 类元数据帧；省略 `additionalDirectories`；`close()` 单飞且 `session/close` 等待 ≤250ms。
- **关机预算、D1 父进程看门狗与热路径**：移除 `raceDeadline` 与 `hardTimeout` 的 `.unref()`，统一 1700ms 动态关机子预算（`treeGraceMs` 无下限溢出）；`startParentWatchdog` 实现 `2×ESRCH` + `EPERM` 判活 + 启动期 `startTime` 校验（standalone 仅 `--watch-ppid` / `CTC_PARENT_PID` opt-in）；`pluginRoot()` 与 `recentWorkspaceRoots(..., { tmpRoot })` 缓存（15 任务 `warmSnapshotMedianMs` 2.61ms → 0.76–0.85ms）；删除已失效的 `src/server/opencode-daemon.ts`。
- **UI 稳态、亮色 AA 与交付可信度**：`render()` 离屏构建后原子替换并移除死 `dataset.optics`；浅色板拆分 `--ok-ink`/`--warn-ink`/`--danger-ink` 并调整 `--accent: #4858d6; --accent-ink: #ffffff` 满足 WCAG AA；补齐 5 类缺失样式与 `.optical-degrade-banner` 定位；`markdown.ts` 新增纯 DOM GFM 管道表（零 `innerHTML`、零 `<a>`）；`playbooks.ts` 防单 CLI 自审/自比并保证 `reviewer != author`；终端任务复用单一来源 `computeDeliveryVerdict` 徽章；崩溃恢复路由接盘、`重试` 改标「重新运行」；Antigravity headless `read` 追加简洁 MCP 约束（不静默截断正文）；`REAPER_EPOCH` 防御性清理与 `retestPending: true`。
- **门禁与测试**：`package-lock.json` 同步至 `0.30.0` 并在 `scripts/check.mjs` 新增锁文件版本一致性校验；`APP_CSS_WARN_LIMIT = 53_000`（硬顶维持 `57,344B`）；`ui-check.mjs` 新增 320px/440px `.topbar` 元素级零溢出检查；新增 `tests/v030-roadmap-gates.test.mjs`。

## 0.29.0 核心变更摘要

- **安全红线与续接稳态（M1）**：ACP 显式模型不可用/设置失败抛 `AcpModelUnavailableError`（fail-closed，严禁静默换默认模型）；`loadSession` 失败严禁静默 `newSession()`；F1 改为 `hasConcurrentSameSession()`（仅在非空且共享同一 `providerSessionId` 时降级 `context`），并在覆写前做漂移检测（保留原 `providerSessionId`、写入 `driftedSessionId` 与 `session_id_drifted`）；根治 `agy 1.6.4` 三大问题（`stripHarmlessAgyStderrWarnings()` 恢复 OD-11、`shouldRetryAntigravityTransientEof()` 1.2s 单次退避重试、MCP 拒绝附加 `extraAllowMcp`/ACP 操作指引）。
- **外接模型稳态与执行回执（M2）**：F2 支持 `findProjectConfigRoot()` + `cwd` 感知实时发现 + 严格只读 JSONC 叠加（绝不读 `apiKey`、不污染全局磁盘桶，严格尊重 `skipRealtime`/`cachedOnly`/冷却）；F3 CodeBuddy 保留 `custom-local:<id>` 为 `cliArgId` 并双向兼容原名 `aliases`；F6 新增校验后的 `customModels`（拒绝前导 `-`/空白/控制字符，不提供 `allowUnlistedModels` 透传开关，未知字段由 `normalizeProvider` 忽略）全 CLI 合并放行；F7 `buildOpenCodeConfigInjection` 按 `providerVersion` 分派（默认/`>=2.5.1` 复数 `providers`，`<2.5.1` 单数 `provider`）；新增 `ExecutionReceipt` 权威执行回执（经 `store-codec.ts` 持久化白名单保留）与 `evidenceTierOf()` 能力矩阵分级（透出至 `team_doctor`）。
- **硬预算同步（`scripts/check.mjs` 单源）**：`dist <= 798,720B`（780KiB）、`app.js <= 256,000B`（250KiB，warn `235,520B`）、`app.css <= 57,344B`（56KB，warn `51,609B`）、MCP 工具 `36`、`appOnlyWrite = 15`、特性开关 `= 4`。
- **OpenCode ACP 与快照分舱（M3）**：以 `opencodeAcpTransport`（默认关闭、用户可见）替换已解绑的 `opencodeDaemonPool`，守住 4 开关红线，复用 `AcpHotPool`；`buildSnapshot()` 外围三件套改 `Promise.allSettled` 并返回精简 `degradedModules`（`skills`/`assets`/`avatars`）；`task-scheduler.ts` 并行纯读 `validateCwd` 与 `skillRootsForRequest`。
- **UI 全面升级（M4）**：新增纯 DOM 零 `innerHTML` 的 `components/markdown.ts`（围栏代码块 + 复用 `copyText` 双路径 + 行内代码/标题/列表）、`is-settled` 的 `content-visibility: auto`、`executionReceipt` 回执微徽章、外围 6 点 `safeRun` 守卫（核心 render 不包）、`degradedModules` 通知条、232px 会话栏注意力收件箱（筛选 chips + `↑↓/Enter` + keyed DOM patch）、命令面板动作扩充与设置页 `customModels` 输入。

## 0.28.0 核心变更摘要（OD-05 ~ OD-13）

- **硬预算同步（`scripts/check.mjs` 为唯一源，并由 `tests/phase0-gates.test.mjs` 交叉断言）**：`dist <= 737,280B`（720KB）、`app.css <= 57,344B`（56KB，90% 警告 `51,609B`）、`app.js <= 235,520B`（230KiB，警告 `215,040B`）。MCP 工具数 `36`、`appOnlyWrite = 15`、特性开关 `= 4` 保持不变。其余决策见 `docs/agent/roadmap-0.28.json`（OD-05 ~ OD-13）。
- **热修 H1–H4**：
  - H1：`conductor-bar.ts` 的 `TeamComposerBarController.getWorkerOverrides()` 经 `chat.ts` → `app.ts` → `team_conductor_meeting` 全链路透传 `workerOverrides`。
  - H2（OD-07/08）：`task-headless-retry.ts` 为 OpenCode `Unexpected server error` 设独立窄门（仅 `providerId === "opencode"` + 带思考强度 + 无 HTTP 状态码 + 零副作用时剥离 `#variant`/`--thinking` 单次重试），`NON_RETRYABLE_STARTUP_PATTERNS` 与 `capabilities.ts` 同步补 `fetch failed`/`ECONNRESET`/`ETIMEDOUT`/`ENOTFOUND`/`ECONNREFUSED`/`socket hang up`/`network error` 网络错误词排除，stderr 尾部完整留痕并复用琥珀胶囊；`tests/context-budget-ab.test.mjs` 增 POSIX `sh` + `chmod 0o755` 跨平台分支（H3，OD-09）。
  - H4（OD-11）：Antigravity 零副作用、空 stderr、无结果文本且无权限拒绝的 exit 1 单次自动附带 `--no-server`（`adapter.ts` 置于 `-p` 前）重试且不剥离思考强度/上下文；`parser.ts`/`common.ts` `ParseState` 记录 `lastStepType`/`eventCount`，终态失败透出二者与被拒 MCP 工具名；受 `CLI_TEAM_ERROR_RETRY=0` 统一回退保护。
- **Obsidian Prism 外壳与极光纯渐变底**：`app.ts` 改为 46px 单层顶栏（nowrap，诊断信息迁入连接状态 `title`/`aria-label`）+ 可折叠 232px 实色会话栏（760px/1100px 断点，App 持有会话筛选与委派显示开关），移除旧 `controlbar`、statusbar 与顶部旧指挥栏；默认 `defaultView = "chat"`（`config.ts`/`index.ts`/`model.ts` 同步），显式持久化 `flow` 完整保留。极光背景使用独立 RGB token 经 `rgb(var(--aurora-*-rgb) / var(--aurora-opacity))` 纯渐变渲染（避开 `color-mix`），`--aurora-opacity` 默认 obsidian `0.45`、其余三板的 `0.4`，`solid`/减弱透明/`data-reduced-effects`/`forced-colors` 下强制为 `0`。
- **无框阅读流、`tool-group` 与统一玻璃输入胶囊**：`chat.ts` 助手消息去框（14.5px/1.7），`buildChatBlocks` 输出 `tool-group` 分组折叠（error 永不入组）并以 `openToolGroups` 保持展开态；输入区统一为 r=20 玻璃胶囊（透明 textarea）；团队条实色内嵌主控下拉 `[data-conductor-provider]`（OD-10）与成员覆写；全局弹层通过 `popoverClosers` 单例互斥；`teamMode`/`teamMeetingMode`/`selectedWorkerIds`/`workerOverrides`/`draftText`/`sessionFilter` 提升至 App 内存态 `chatState`（零 Web Storage，设置往返不丢草稿）。
- **左 180px 竖导航设置页与原位权限**：`settings.ts` 采用左 180px 竖向 ARIA `tablist`（`<760px` 横向分段胶囊），搜索框并入设置头部；CLI 卡片默认单行折叠（含模型 chip），展开后编辑模型参数并内嵌 `agyPolicy` 原位调整 Antigravity 权限（`unrestricted` 二次确认不变，安全分组保留位置指引）。
- **Qoder 预检修复**：Antigravity `parser.ts` 移除软拒绝提前写 `errorText`、非工具 `step_update` 拒绝正则收窄到显式工具/错误/拒绝字段、普通 `error` 仅在确认权限拒绝时拼接被拒工具后缀；`capabilities.ts` 同步 OD-08 网络错误词；`tests/phase0-gates.test.mjs` 对 gitignored `docs/agent/architecture.json` 加 `existsSync` 守卫。

## 0.27.0 核心变更摘要

- **硬预算收紧与静态门禁升级**：`dist <= 696,320B`（680KB）、`app.css <= 53,248B`（52KB）、`store.ts <= 450`、`tasks.ts <= 800`、`settings.ts <= 600`、全部 `src/server/core/*.ts <= 500`；`scripts/check.mjs` 中 `evaluateAppOnlyWritePolicies` 缺失标记改 fail-closed，新增 `evaluateCssNoDataImage` 扫描 `src/ui/**/*.css` 与 `dist/app.css`。MCP 工具数保持 `36`、`appOnlyWrite = 15`、特性开关 `= 4`（`opencodeDaemonPool` 仍解绑不重接）。
- **真热点拆分与 Thread/Turn 轻量桥梁**：`core/session-store.ts` 拆出 `tasks-index.ts` 与 `frozen-fragment.ts`；新增 `core/thread-store.ts`（`<data>/threads/<id>.jsonl`，独立于 `tasks/`、`0o600`、256KB 上限、半行容错、只读不重写、近 16 轮原文无损与早期超长工具输出折叠）；`tools/dispatch.ts` 拆出 `dispatch-meeting.ts` / `dispatch-wait.ts`；`task-headless.ts` 拆出纯函数 `task-headless-retry.ts`（四层严格安全围栏 + OpenCode 1.19.6 帧正则）与 `task-headless-doubao.ts`；`task-execution.ts` 下沉 `runtime/task-finalizer.ts`；`team_send` 增加可选 `providerId` 原地切 CLI；`team-context.ts` 双预算分档扩容至 16 轮并复用 80% 检查点提醒（零隐式 LLM）。
- **事件化引擎、热池、熔断与协调调度**：`tasks.ts` 的 `wait()` 先订阅 `onRevision` 再读内存态，仅 `hasPendingEvent()` 或 200ms 兜底刷新；`shutdown()` 前置 `flushAll()` + `killProcessTree <= 800ms` + `deadline(1200)` + `shutdown_unverified`；新增 `runtime/acp-pool.ts`（每 provider `<= 2`、全局 `<= 4`、idle 5min `.unref()`、严格 `taskId + baselineKey`）、`runtime/orphan-reaper.ts`（单飞 30s `.unref()`）与 `runtime/circuit-breaker.ts`（60s 滑窗 5 次可归因失败、30s–10min 冷却、`half-open` 并发 1、绝不静默换 provider）；`conductor` 支持单成员临时覆写与上游失败默认 `skip_continue` 注明缺席，`pump()` 采用每 provider 独立就绪队列 + 关键路径优先，`buildUpstreamContextBlocks()` 近 2 跳占 60%。
- **四维正交光学 UI**：`config.appearance` 扩展 10 核心字段白名单校验；`theme.ts` 亮度阈值 `0.18`；`tokens.css` 保留旧语义变量桥，全矩阵对比度 `>= 4.5:1`，零 CSS `data:image`，品牌图标改为 inline `<svg>` DOM 兼容严格 `img-src 'self'`；`optical-guard.ts` 提供会话内存态单向降级 `solid`（零 `localStorage`/`sessionStorage`）；`chat.ts` 缓存 blocks 与 `nearBottom` 消除 reflow，`flow.ts` 支持右侧 44px/320px 抽屉。

## 0.26.0 核心变更摘要

- **四层解耦**：
  - Layer 1 (`src/shared/types/*`)：共享契约拆分（`config` / `provider` / `session` / `ui` / `index`），`src/shared/types.ts` 为纯 re-export barrel；已移除 `WslBridgeConfig` 与 Worktree Diff/Merge 类型。
  - Layer 2 (`src/server/core/*`)：核心存储与状态原语（`config-store` / `dir-watcher` / `event-bus` / `session-store` / `task-persistence` / `index`），单文件均 `<= 500` 行。
  - Layer 3 (`src/providers/*`)：8 个内置 CLI 目录（`antigravity` / `claude` / `codebuddy` / `codex` / `doubao` / `opencode` / `qoder` / `qwen`）各自独立 `{index,adapter,parser,health}.ts`，零跨 provider 导入。
  - Layer 4 (`src/server/runtime/*`)：运行时编排（`executor` / `conductor` / `workspace-guard` + `hooks/{param-degrade,usage,watchdog}`）。
- **彻底瘦身（0 WSL / 0 内置 worktree）**：物理删除 `wsl.ts`、`wsl-cache.ts`、`worktree*.ts`、`task-worktree.ts`、`checkpoints.ts`、`tools/review.ts`、`diff-drawer.ts`、`playbooks.ts`；`src/server/config.ts` 仅保留 `LEGACY_STRIPPED_KEYS` 静默剥离旧 `wsl` / `wslCliBridge` 字段；内置 worktree 由分层写锁 `WorkspaceEditQueue`（同目录/父子目录 `edit` 串行，不相交目录并行）与 `validateCwd` / `assertRealpathInside` 替代，`unrestricted` 无隔离 worktree 时 fail-closed 拒执行。
- **工具与开关收敛**：MCP 工具 **41 → 36**（移除 `team_wsl_discover` 与 4 个 review/merge 工具，保留 `team_playbook_list`/`team_playbook_run`），`appOnlyWrite` **17 → 15**，特性开关 **6 → 4**（3 个用户可见：`antigravityAcpTransport`、`doubaoAcpTransport`、`taskWatchdog`；1 个内部 env-only：`opencodeDaemonPool`）。
- **可靠性与传输增强**：
  - OpenCode `2.6.7` 错误白名单提取与 401/403/429/5xx 禁参数剥离重试栅栏（回退 `CLI_TEAM_ERROR_RETRY=0`）；
  - `DirWatcher` 事件驱动目录监听（回退 `CLI_TEAM_STORE_WATCH=poll`）与每数据目录命名管道/Unix-Socket 独占写锁（回退 `CLI_TEAM_LOCK_BACKEND=legacy`）；
  - Standalone 内容哈希 `immutable` 静态资源、`ETag`/`304`、`br`/`gzip`、`CLI_TEAM_STANDALONE_CACHE=off` 回退，以及 SSE 单调 `id:` + 256 环形缓冲 `Last-Event-ID` 断线重放 + 15s 心跳 + `BroadcastChannel` 跨标签同步；
  - `index.ts` 增加 2s stdio `ppid` 监测与 `1800ms` shutdown 硬超时。
- **UI 重构与硬预算**：3 套实色主题（`graphite` / `paper` / `mist`）+ `system`（兼容迁移旧 8 套主题及 `dark`/`light`），零 `backdrop-filter`，支持 `[data-contrast="high"]` 与 `@media (forced-colors: active)`；CSS 拆为 5 文件 `src/ui/styles/{tokens,layout,chat,settings,components}.css`；设置中心收敛为 3 分组 ARIA APG Tabs（`teams` / `appearance` / `safety`，`settings.ts <= 600` 行）。硬预算唯一源为 `scripts/check.mjs`：`dist <= 737,280B`、`app.js <= 235,520B`、`app.css <= 61,440B`、`tasks.ts <= 800`、`settings.ts <= 600`、`core/*.ts <= 500`。

> 以下保留完整模块参考说明（旧 WSL / Worktree / 11 主题 / 41 工具条目以本节 0.26.0 摘要与 [`docs/agent/architecture.json`](docs/agent/architecture.json) 为准）。

## 目标

- 保持 MCP Server + MCP Apps UI 的轻量结构，运行时不依赖第三方 Node 包。
- 任务状态、CLI 进程、安装/更新任务与 UI 渲染共用一套契约。
- 平台相关逻辑收敛到少数适配点，便于移植到其他 MCP Apps 宿主或桌面应用。
- 多 CLI 讨论由宿主 Agent 编排，插件只负责任务派发、过程监督与结果回传。

## 模块边界

### shared

- `types.ts`: Server/UI 共用的配置、任务、事件、审批、安装任务、Worktree Diff/Merge、主题、成员与头像契约；包含 `ChatSendKey`、`WslBridgeConfig`、`CliInvocationError` 与 `FeatureFlags`。
- `src/shared/features.ts`：0.25.0 收敛为 6 个正交开关的单一注册表 `FEATURE_SWITCHES`（5 个设置页用户可见开关：`mergeWorktreeReview`、`wslCliBridge`、`antigravityAcpTransport`、`doubaoAcpTransport`、`taskWatchdog`；1 个内部 env-only 开关 `opencodeDaemonPool`，默认关闭、拒绝持久化进配置且 v0.25.0 已解绑生产 `acquire`），其余 20 个已稳定/历史开关已固化进常驻路径或迁至显式 `WatchdogConfig.multiSignalMode`（`off|shadow|enforce`），死 env `CLI_TEAM_WATCHDOG_MULTI_SIGNAL` 已移除。
- `src/shared/receipt-copy.ts`：0.23.0 新增纯函数人话字典，导出 `buildReceiptCopy()`（返回 `{ headline, touchesOriginalDir, nextAction, badges }`）与仅进折叠详情的 `buildReceiptDetailLines()`，避免第一层 UI 暴露原始枚举/技术键。
- `src/shared/capabilities.ts`：各内置 CLI 思考强度与上下文窗口单一数据源，含 `CONTEXT_WINDOW_LABELS`（`400K`/`1M` 展示映射）。0.22.0 起把 provider 专属启动参数降级正则内联于此，断开对 `provider-manifest.ts` 的依赖，避免 5.3KB 纯数据被打入浏览器 `app.js`。
- `src/shared/provider-manifest.ts`：内置 CLI 调用/解析策略的纯数据清单（resume/continue 策略、位置提示符 `--` 分隔、宿主环境变量剔除、usage 上报元数据、0.23.0 新增 `capabilityVerified: "captured" | "documented" | "unverified"` 与可选 `fixtureAnchor`、`effectiveUsageStatus()`）与 `assertArgvBounds()`；0.22.0 起仅服务端使用，不进入浏览器包。
- `src/shared/usage.ts`：Token 用量归一化与 `UsageAccumulator`（三态 `verified`/`partial`/`unreported`、`cacheHitRate`，绝不估算），供 headless/ACP 汇总。
- `src/shared/usage-hud.ts`：无 DOM 依赖的 Token HUD 文本格式器 `tokenHudText()`，UI 与测试共享三态契约。
- `src/shared/antigravity-policy.ts`：Antigravity 权限策略纯装配的规范实现（沙箱探测、会话级 `--settings`、内置 Deny、额外放行校验、`unrestricted` 门禁、只读全局片段）；`src/server/antigravity-policy.ts` 仅为兼容 re-export。
- `src/shared/playbooks.ts`：内置 3 套多 CLI 协作模板（`code-review-panel`、`plan-pk`、`pipeline`）。
- `src/shared/cli-error.ts`：`parseCliInvocationError()` 白名单提取与截断、`normalizeCliInvocationError()`、`cliErrorHeadline()`、`describeCliError()` 与 `formatRetryAfter()`。
- `src/shared/task-dag.ts`：`layoutDag()` 确定性分层、环检测、`IMPLICIT_ROOT_LANE` 与 `CYCLIC_LANE`。
- `src/shared/flow-projection.ts`：`dagProjection()`、`legacyStatusProjection()`、`selectFlowProjection()`、`compareFlowProjections()` 与 `legacyStatusRank()`。
- `src/shared/flow-canvas.ts`：画布视口状态、归一化、锚点缩放、平移、适配、键盘导航与确定性布局。
- `src/shared/team-members.ts` / `src/shared/team-context.ts`：成员白名单归一化、权限字段守卫、`freezeMemberSnapshot()`、`buildMemberBrief()`，以及只读上下文的可见范围、脱敏、预算截断与非指令数据块封装。
- `src/shared/avatars.ts`：头像配置归一化、内置形象 ID 解析、路径与文件名安全校验。
- `src/shared/providers.ts`：17 个内置 CLI 的单一目录来源，包含可执行文件、安装/更新/检测命令、模型发现、颜色、分组、headless 参数与个人可用性说明。
- `src/shared/export-bundle.ts`：0.24.0 新增的纯客户端脱敏复盘导出构造器 `buildSessionExportBundle()`（DAG 拓扑 + 每任务耗时 + 脱敏事件流 + 审批/合并审计，`markdown`/`json` 双格式，`MAX_BUNDLE_BYTES` 字节上限截断），UI 与测试共享；`src/server/export-bundle.ts` 仅为纯 re-export barrel。

### server

- `src/server/index.ts`：极简入口（0.21.0）：只负责 MCP stdio/standalone 传输、`initialize`/`ping` 立即响应与首屏快照快路径；完整服务图（Store/Health/TaskManager/tools）位于 `src/server/core.ts`，由动态 `import()` 在握手后（默认延迟 60ms）并发加载，`initialize` 后不再等待重型模块解析。0.22.0 增加 `emptySnapshot` 冷启 O(1) 快路径：数据目录无任务且无 `snapshot-cache.json` 时直接返回 `cached: true` + `loading: true` 的临时空快照（保留配置中的合法 V29 `defaultView` 与真实进程 epoch），存在任务、磁盘快照缓存、`sinceRevision`/`sinceEpoch`、`incremental`、`refreshHealth` 或关闭 `snapshotDiskCache` 时均不走该路径，完整服务随后在后台初始化。
- `src/server/core.ts`：懒加载核心图，串行启动 Store 初始化、写锁与后台健康探测，注册 standalone revision 广播订阅，并暴露 `callToolWithMeta` / resources 读取 / shutdown 与启动计时指标；启动后后台预加载任务运行时分片，并在 100ms 后异步预热已启用 Provider 的 `which` 与 Windows `.cmd` shim 解析（记录 `command_prewarm` 指标，不阻塞 `initialize` / 首屏快照）。
- `src/server/metrics.ts`：本地 JSONL 遥测（`<data>/logs/metrics.jsonl`），记录启动阶段、首快照、派发→首输出、看门狗决策与快照耗时；0.22.0 新增 `dispatch_stages` 细分指标（`validateMs` / `modelCheckMs` / `skillsMs` / `worktreeMs` / `spawnMs` / `firstParsedEventMs` / `createdAtToSpawnMs` / `totalMs`）；失败不影响主流程。
- `src/server/snapshot-cache.ts`：首屏磁盘快照缓存（原子写、350ms 合并、优雅退出 flush），旧缓存损坏时静默回退完整快照。
- `src/server/paths.ts`：插件根与数据目录解析；`freezeDataDirInfo()` 在启动时解析并冻结一次，Store、进程身份与模型缓存共用同一路径。
- `src/server/process-identity.ts`：当前 Server 进程身份与最近请求的会话 ID，用于诊断与日志。
- `src/server/features.ts`：按环境变量读取正交开关，`team_snapshot.features` 暴露有效值。
- `src/server/antigravity-policy.ts`：0.22.0 兼容 re-export（`export * from ../shared/antigravity-policy.js`）；规范实现已迁至 `src/shared/antigravity-policy.ts`，使 UI 不再依赖 server 层。
- `src/server/acp-runner.ts`：通用 ACP v1 NDJSON 客户端（支持 `antigravity` `acp --stdio` 与 `doubao` `acp serve` 两类 Profile，永不自动绕过权限），维护 generation 与单会话热复用状态机，失败时确定性回退 headless。
- `src/server/conductor.ts`：0.25.0 新增的借壳主控与多 CLI 团队会议纯编排层（无内置 LLM 推理），结合 `PROVIDER_CATALOG` 与 `health.installed` 排序，显式无效 conductor/worker 一律 fail-closed，`roundtable` 模式第 N 个 worker 依赖全部前序 worker `[0..N-1]`，最多 8 个参会 CLI。
- `src/server/tools.ts`：41 个 MCP 工具定义、参数校验、`team_snapshot` 条件响应（默认仅返回同会话任务正文与 `crossSessionSlots` 轻量占槽计数，`includeCrossSession: true` 标记外会话任务 `hostIsolated: true`）、`team_conductor_meeting`（方案 X：`appOnlyWrite: true`, `owner: "batch"`，严禁递归拉会/非布尔 `readOnly`/混合 Windows+WSL）、`team_watchdog_decision`、`team_task_detail` 分页及只读 `takeoverPreview`、`team_task_takeover`（校验 `contextDigest` 防 TOCTOU）、Worktree 审查/预览/安全合并/24h 撤销、Playbooks、`team_doctor`；15 个 appOnly 写工具在 `_meta` 与 `TOOL_POLICIES` 双重显式标注 `appOnlyWrite: true` 并由运行期 `sessionNonce` + `assertTaskOwner` 强校验（Standalone 拒管宿主带 `sessionId` 任务）。
- `src/server/tasks.ts`：薄编排门面（`<= 800` 行硬预算，0.22.0 解耦目标），将调度（`task-scheduler.ts`）、执行细节（`task-execution.ts`）、worktree/realpath 守卫（`task-worktree.ts`）、审批与先写审计（`task-approvals.ts`）、headless 进程/零输出检测/豆包噪声折叠（`task-headless.ts`）、ACP 生命周期（`task-acp.ts`）、看门狗（`watchdog.ts`）与恢复（`task-recovery.ts`）拆分为专注子模块。
- `src/server/worktree-merge.ts`：按需加载的 Worktree Unified Diff 审查、`git merge-tree --write-tree` 零副作用预检、5 分钟一次性 `confirmToken`、`--no-ff` 安全合并、备份引用 `refs/cli-team-backup/<taskId>`、先写 `<data>/audit/merges.jsonl` 审计、24 小时 `git revert -m 1` 撤销与二次确认清理。
- `src/server/runtime-auth.ts`：运行期每进程 256-bit `sessionNonce` 生成、UI HTML `<meta name="cli-team-nonce">` 注入追踪与恒定时间校验。
- `src/server/doctor.ts`：按需加载的只读环境与 CLI 健康诊断（严格剥离邮箱/用户名/头像/Token）。
- `src/server/watchdog.ts`：0.21.0 默认 notify-only（只提示不自动杀）：到达可配阈值时采集多信号快照（最后输出、子进程 pid、CPU、日志/任务 mtime、输出增量）并触发提示（继续等待/延长/终止）；自动硬上限默认 0（关闭），仅显式 `mode=auto` 或 `autoKillAfterMs>0` 才终止；多信号判活先写影子结论，强制执行开关默认关闭；异常退出进程组清理、Windows `taskkill /T /F` 与 WSL 内层清理保持；保留半截输出与现场，不承诺 checkpoint/resume。
- `src/server/task-watchdog-control.ts`：看门狗用户决定（continue/extend/terminate）模块，独立于 tasks.ts 行数预算之外。
- `src/server/acp-baseline.ts`：ACP 基线键独立小模块，供 tasks.ts 零成本 re-export，避免启动时加载 ACP 运行时。
- `src/server/task-deps.ts`：TaskManager 重模块（adapters/models/skills/task-acp/task-headless）懒加载封装。
- `src/server/task-recovery.ts`：用户触发的原地重试与换人接盘；0.23.0 抽出唯一纯函数 `buildTakeoverRelay(task, tasks, options?)`（严格顺序：投影 → 脱敏与仅记已剥离 env 键名 → `escapeDataAngles` → 实体安全预算截断 → 包裹 `</team-readonly-context>` → sha256 `contextDigest`），以 `0o600` 原子落盘 `<dataDir>/relays/<taskId>.json` 替代易失内存 Map，并提供 `previewTakeover` 与 `expectedContextDigest` TOCTOU 校验；不自动换模型或扩权。
- `src/server/concurrency-guard.ts`：进程存活性判定与 `scopePaths` / `modifiedFiles` 交叉重叠纯函数检测。
- `src/server/adapters.ts`：CLI 参数构建与输出解析的聚合入口；具体实现在 `src/server/adapters/*.ts`（`catalog.ts` 及各 CLI 适配器）。通用文本 CLI 复用目录 `promptArgs`；结构化错误解析受 `adapter.structuredErrors` 门控。
- `src/server/adapters/`（`*.ts`）：0.22.0 按 provider 拆分的适配器实现（antigravity/claude/codebuddy/codex/doubao/opencode/qoder/qwen + catalog/common），保持 `adapters.ts` 聚合语义不变。
- `src/server/event-coalescer.ts`：高频 `message`/`raw` 事件的 24ms 有界合帧，终态/审批即时 flush（对应 `event.frameCoalesce`）。
- `src/server/util.ts`：通用纯工具（延迟、时间与字符串辅助等），零副作用。
- `src/server/vendor-catalog.ts`：内置 CLI 厂商元数据/别名的只读目录。
- `src/server/task-execution.ts`：派发后的进程/流执行细节子模块，承接自 `tasks.ts` 以降低其体积。
- `src/server/store-writer-lock.ts`：Store 单写者锁与 owner/TTL 回收锁实现。
- `src/server/store-task-log.ts`：任务事件/日志摘要的串行有界追加与 flush。
- `src/server/avatars.ts`：自定义头像受控存储、便携口袋（`avatars/<cli>.<ext>`）按戳缓存热加载、PNG/JPEG/WebP/SVG/GIF 服务端安全校验，受 `avatar.customUpload` 门控。
- `src/server/health.ts`：版本、认证、额度与更新探测（三者并发只读执行）；安装/更新任务状态、流式行缓冲、损坏启动器识别与 Python 解释器解析；`health.probeCache` 开启时带来源/时间戳与失败退避。
- `src/server/models.ts`：只读模型发现与内存/磁盘双层 SWR 缓存，支持 `cachedOnly` 秒返与 `force` 强制重扫；0.21.0 为 OpenCode 增加可核验 `billing`（免费/付费/未知）、`contextMax`/`contextSource`（用户覆盖 > `limit.context` > 未知）、任务级 `resolveModelSnapshot` 冻结与 `OPENCODE_CONFIG_CONTENT` 最小合并注入（仅 standalone，已验证，不改 `opencode.json`）。0.22.0 增加按 `provider + cacheFile` 的实时发现单飞（并发共享一次 CLI 启动）、进程级持久化失败冷却（`cooldowns` / `forcedCooldowns`，重启后仍生效）、`cachedOnly` 无缓存时只返回本地配置/内置模型或空结果且绝不后台启动 CLI、以及仅在已有旧缓存且非冷却时才执行的 SWR 后台刷新。
- `src/server/config.ts`：默认配置、Provider 目录映射、配置补丁校验（0.21.0 新增 `watchdog` 校验与 `modelContextOverrides` 净化）与目录外 provider 过滤。
- `src/server/store.ts`：配置、任务、Run 与健康快照持久化；启动写锁与 fail-closed 中断恢复守卫；revision 递增与 `onRevision` 订阅、每任务 `taskRevision`（增量快照）、`evictedIds` 下保持 `listCache` 热缓存、按任务串行写队列与原子写、修正后的 `flushAllSync()` 崩溃同步 flush（`inflightPersistIds` 追踪且清理完成队列）、`approvals.jsonl` / `merges.jsonl` 统一 4MB 串行写前轮转（保留 `.1.jsonl`）与 256KB 尾读（fail-closed），看门狗信号 JSONL 串行追加，以及 `.jsonl` 懒加载与旧 task JSON 兼容读。
- `src/server/assets.ts` / `src/server/ui.ts`：图片 DataURL、自包含 UI HTML 与按需 MCP 资源读取。
- `src/server/skills.ts`：内置与可信技能目录保持兼容；双源目录汇总宿主与目标或已启用 CLI 的全局技能，只接受严格 `skills/*/SKILL.md` 边界，并对子目录、文件、realpath 与符号链接做复核。
- `src/server/mcp-discovery.ts`：纯只读 MCP 发现模块，只读取白名单配置，输出安全来源名与零凭证脱敏 JSON 摘要；不写入、不启动子进程。
- `src/server/process.ts`：Windows shim、Node 入口、进程树管理与流式命令执行；`which()` 使用进程内缓存（上限 512）和去重的单飞 PATH 刷新，并提供启动预热 `prewarmCommandCache()`。
- `src/server/wsl-cache.ts`：WSL 探测与路径解析的共享内存缓存（`TtlSingleFlightCache`，默认 5 分钟 TTL、同 key 并发单飞、容量 512 上限，配置变更时可 `clearWslCache()` 清空）；`wsl.ts` 的 `wsl.exe`/发行版发现/`find`/`readlink` 结果统一经此缓存，避免健康检查与派发重复跨边界启动进程。
- `src/server/roots.ts`：记录客户端 roots 能力并消费 `roots/list` 响应，为宿主上下文解析提供支持。
- `src/server/store-audit.ts`：0.24.0 抽出的审计日志模块，`approvals.jsonl` / `merges.jsonl` 4MB 串行写前轮转（保留 `.1.jsonl`）、256KB 尾读与 fail-closed，从 `store.ts` 拆分以控制热点文件体积。
- `src/server/store-codec.ts`：0.24.0 抽出的任务序列化编解码模块，单行紧凑 JSON 写出、旧美化 JSON 兼容读，承接 `store.ts` 的读写细节。
- `src/server/tools/`（`schemas.ts` / `dispatch.ts` / `review.ts` / `admin.ts` / `shared.ts`）：0.24.0 按职责拆分的 MCP 工具层，`tools.ts` 保留 `toolDefinitions`/`TOOL_POLICIES`/`callTool` 门面并由 `check.mjs` 校验定义/策略/分派三者一致。
- `src/server/runtime/child-ledger.ts`：（0.30.0 新增）`<data>/runtime/children.json` 双向子进程身份账本（`0o600`、防抖原子写、`CLI_TEAM_CHILD_LEDGER=0` 回滚），启动后台仅在属主已死/属主 PID 复用且目标启动时间（±2s）与路径匹配、不在 `excludePids` 内时清理孤儿，取代全局 `byName` 盲扫。0.31.0 增加模块级按文件路径串行写链 `fileWriteChains` + 跨进程 `open("wx")` 锁保护读-合并-原子替换临界区，修复多实例并发 `flush()` lost update，并由 `runBootLedgerSweep()` 在写锁获取后显式触发启动清扫。
- `src/server/core/archive-store.ts`：（0.31.0 新增，Layer 2，≤500 行）可逆会话归档存储：`<data>/archive/{intent.json,manifest.json,tasks/<id>.json}` 原子 `0o600` 落盘、`runs.deletedIds` 墓碑与崩溃恢复对账；线程 JSONL 保留，`approvals.jsonl` 永不删除；配 `appOnlyWrite` `team_session_manage` 工具（MCP 工具 36→35）。
- `src/server/worktree-pool.ts`：0.24.0 新增预留的 `WorktreeWarmPool` 工作树预热池（尚未自动调用 `warm()` 预热，`claim` 恒定/失败回退标准 `prepareExecutionWorktree`）。
- `src/server/checkpoints.ts`：0.24.0 新增预留独立模块，提供无副作用 Git 检查点原语 `createGitCheckpoint` / `diffGitCheckpoints` / `restoreGitCheckpoint`（`git stash create` 不入 stash 栈，拒绝 `-` 开头标签，主工作区恢复 fail-closed，十六进制 OID 校验；尚未接入 MCP 工具或 UI）。

### ui

- `src/ui/bridge.ts`：MCP Apps postMessage JSON-RPC 桥接。
- `src/ui/app.ts`：单页应用状态、「流程 · 对话 · 设置」主导航、localStorage 首屏快照缓存、增量 delta 合并与全量对账回退、standalone SSE 事件驱动刷新（断线自动回退 `sinceRevision` 1s/4s 轮询）、rAF 流式合帧、跨会话看门狗顶部条刷新、`eventLimit=20`、任务详情懒加载、审批动作与主题应用。0.24.0 新增：`Ctrl/Cmd+K` 命令面板接线（`bindCommandPaletteShortcut`，模糊切换视图/11 套主题/设置分区/刷新/Diff/Doctor）、纯客户端脱敏复盘导出（`buildSessionExportBundle` + Blob 下载）、`requestIdleCallback` 空闲快照缓存写入、启动恢复 `data-reduced-effects` 偏好，以及品牌图标统一通过 `isLightTheme` 判定。
- `src/ui/components/flow.ts`：主控节点、任务卡、Provider 状态条、DAG/旧状态读投影与可缩放平移画布；数字指标使用 `is-tabular`，运行指示保持静态；批量审批走 `confirmAction`（`danger: true`）。
- `src/ui/components/conductor-bar.ts`：0.25.0 新增的借壳主控与一键团队会议指挥栏，动态读取 `snapshot.standaloneMode`，发起失败保留议题与抽屉，Enter 补 IME 守卫，`sync()` 异常防护并自动剔除禁用成员，补齐完整 ARIA。
- `src/ui/components/chat.ts`：单套自适应布局（0.25.0 已移除废弃的 T3 三栏工作台与死样式）、顶部集成 `Conductor Bar`、生效参数 chips（模型/上下文合并+分组、更多选项）、首次切 `edit` 三档确认（仅本次/本会话/始终）、独立对话 Tab 增量控制、置顶审批条与轮询焦点保护；只读模式下禁用发送/停止/新建/审批等写操作并显示常驻提示；Chat 头部状态芯片展示轻量纯文本 Token HUD（缓存读(命中)/输入(新/写)/输出 + `cacheHitRate`，三态 `verified`/`partial`/`unreported`，未上报绝不显示估算值）。
- `src/ui/components/task-session.ts`：紧凑会话窗口、完整会话弹窗、内联审批、看门狗提示条（继续等待 / 延长 / 终止二次确认，不承诺 checkpoint/resume）、滚动保持与权限告警；ACP 规则拒绝告警可深链到设置页的只读规则片段。
- `src/ui/components/shared.ts`：共享状态胶囊、头像回退、阶段轨道与通用 UI 原语；状态胶囊不使用脉冲动画。
- `src/ui/components/settings.ts`：0.24.0 统一设置中心（Master-Detail）——左侧 6 分区锚点导航（CLI 与模型 / 外观与主题 / 调度与并发 / 安全与审批 / 看门狗与运行 / 环境与诊断）+ 跨分区即时搜索（命中自动展开折叠卡片）、分区改动小红点与滚动高亮；含删除调试行与重复发送快捷键、合并头像入口、OpenCode `--standalone`/可核验计费与上下文档位、Qoder `400K`/`1M` 标签、看门狗阈值与运行开关入口（持久化 `TeamConfig.featureOverrides`，env 优先）、危险操作二次确认（`confirmAction`）与 Doctor 环境诊断卡；外观分区含 11 套主题（含 4 套新材质）与动效/透明降级开关。
- `src/ui/components/diff-drawer.ts`：按需打开抽屉（单文件安全内联，兼容 MCP App 沙箱 CSP），展示 Worktree Unified Diff、`merge-tree` 冲突预检、脏工作区引导（禁自动 stash）、一键 `--no-ff` 合并、二次确认清理 worktree 与 24h 撤销合并。
- `src/ui/components/playbooks.ts`：协作模板抽屉组件，提供 3 套内置协作模板启动器与共享结论卡（Conclusion Card）。
- `src/ui/components/command-palette.ts`：0.24.0 零依赖命令面板（`Ctrl/Cmd+K`），纯逻辑 `fuzzyScore` / `filterCommands`（固定分类排序、关键词模糊匹配）无 DOM 依赖可单测，DOM 控制器只用原生 API（无 `innerHTML`/内联处理器/eval，严格 CSP 安全）。
- `src/ui/styles-hub.css` / `src/ui/styles-features.css`：0.24.0 拆分的设置中心与特性样式表（`styles-hub.css` 由 `settings.ts` 引入，`styles-features.css` 由 `src/ui/main.ts` 引入），含 Master-Detail 布局、分区导航、事件过滤栏、折叠 Diff、上下文水位条与动效/透明降级（`prefers-reduced-motion` / `prefers-reduced-transparency` / `[data-reduced-effects="true"]`），从 `styles.css` 拆分以控制单文件体积。
- `src/ui/slash.ts`：斜杠面板纯逻辑：`/` 触发、路径字面量（如 `/usr/bin`）不拦截、模糊分组过滤（控制台内置 / CLI 原生透传 / 技能挂载）、IME 与修饰键防误触。
- `src/ui/model.ts`：快照归一化、会话范围、Provider 排序、安装任务归一化、结构化错误与开关归一化。
- `src/ui/theme.ts` / `src/ui/assets.ts`：主题预设、自定义颜色、内置动物头像与安全素材解析。

## 设置保存与 UI 可访问性

- **常规字段保存**：设置页将模型、思考强度、上下文窗口、主题与配色等常规字段合并到统一防抖保存队列；保存结果只改变后续派发使用的配置，不回写运行中或已完成任务的冻结快照。
- **Provider 卡片层级**：卡片主操作区最多一个主按钮，其余操作进入 `…` 菜单；头像编辑器默认折叠，减少流式任务旁的视觉噪声。
- **Antigravity 权限层级**：「高级权限与 ACP」默认折叠，内部使用 `strict` / `scoped` / `unrestricted` 分段选择器。`unrestricted` 需明确确认，额外放行规则与 ACP 全局规则片段保留手动保存或手动合并，不进入常规自动保存队列。
- **ACP 拒绝深链**：`task-session.ts` 在收到 `acp_rule_denied` 时渲染静态告警；用户点击「复制规则片段」后调用 `app.openAntigravityAcpSnippet()`，由后者设置 `settingsOpenAgySnippet = true` 并打开 Antigravity Provider 设置，设置组件随后展开只读 ACP 规则区域。
- **流式可读性**：`flow.ts` 与 `task-session.ts` 对耗时、百分比、事件数、Token 估算、轮次、尝试次数和缩放比例添加 `is-tabular`；`shared.ts` 的状态胶囊、会话状态点与主控运行标记使用静态颜色和形状，不持续脉冲。
- **无障碍与响应式**：文字对比度目标不低于 WCAG AA 的 4.5:1；容器宽度小于 360px 时，工具栏、卡片和操作区换行或堆叠，状态图标作为装饰性内容对辅助技术隐藏，由文字标签表达状态。

## 数据流

1. 主控 Agent 调用 `team_snapshot` 获取配置、Provider、任务、健康、安装任务与技能目录。
2. `team_delegate` 创建 Run 与任务，记录 `sessionId`、模型、思考强度、上下文窗口、依赖与可选成员快照。
3. `TaskManager` 以 `shell: false` 启动 CLI，解析 stdout/stderr，并把有界事件写入任务与日志队列。
4. UI 使用 `sinceRevision` 与 `eventLimit=20` 轮询；服务端批量比对磁盘变更，无变化时返回 `{ unchanged: true, revision }`。
5. 选中任务「打开会话」时，UI 先渲染快照尾部，再按需调用 `team_task_detail` 读取完整历史事件。
6. **分级两级审批与独立审计**：
   - 待审请求先经 `src/server/approval-policy.ts` 进行严格 fail-closed 风险定级（`low_risk` / `high_risk`）并进入 `pendingApprovals` 多槽队列；
   - 宿主一审通过模型可见工具 `team_host_review_approval` 提交（服务端硬编码 `actor: "host"`），工作区内低风险可放行，高危/权限外试图放行会被服务端不可绕过的高危栅栏拦截，宿主仅可驳回或附中文研判升级（`escalate`）给用户；
   - 控制台用户单条（`team_approve`）与带摘要校验的批量审批（`team_approve_batch`）通过 `appOnlyMeta` 通道调用（服务端硬编码 `actor: "user"`）；所有审批均严格遵守「**先独立写盘 `<data>/audit/approvals.jsonl` 审计成功 → 再向 CLI stdin 或 ACP 发送响应**」，审计写失败绝不放行。
7. 安装/更新任务立即返回 `ProviderInstallJob`，流式命令输出进入 `job.lines`，UI 通过快照刷新。
8. 设置页先读取模型缓存与本地配置，再针对过期 Provider 分批后台补刷；更新检查由用户手动触发。
9. `team_snapshot.scheduler` 暴露真实 `maxParallel`（1–32）、`maxParallelPerProvider`（1–16，默认 2）、各 Provider 活跃数 `activeByProvider`、活跃 cwd、同 cwd 锁等待数及只读降级状态（`readOnlyMode`/`readOnlyReason`），任务对象携带独立实例号 `instanceNumber`、`ownerPid`/`ownerStartTime`、`scopePaths` 与终态 worktree 差异探测得到的 `modifiedFiles`/`crossModifiedFiles`，UI 据此渲染实例编号与冲突预警。
10. 对话 Tab 的单轮消息经 `chat.ts` 做增量校验与覆写归一化，再进入与 `team_delegate` / `team_send` 相同的底层派发通道；审批仍写入同一审计队列并置顶展示。
11. ACP 运行器按会话维护 generation 与基线；基线未变时热复用，基线变化时先重建会话再继续，`team_chat_close` 释放对应资源。
12. 技能双源目录与 MCP 发现都是只读路径：技能仅扫描严格全局子目录，MCP 仅输出白名单配置的脱敏摘要。

## CLI 对话 Tab 与 ACP 单会话复用

- **增量控制**：`chat.ts` 只负责对话状态、单轮覆写校验、摘要续接标注与资源生命周期；任务创建、取消、审批和结果持久化仍由既有模块负责。
- **唯一底层通道**：图形化对话不直接拼接第二套 CLI 启动参数，也不直接写审批结果，而是复用统一派发与审批通道，保证流程页与对话页状态一致。
- **单轮覆写**：`model`、`reasoningEffort`、`contextWindow`、`skillIds`、`mode` 仅作用于当前轮；模型与技能仍按既有目录和路径边界校验。
- **透明续接**：原生 resume 与摘要续接分开记录并展示；摘要续接明确标注，不伪造原生会话标识。doubao headless 续接默认走摘要上下文（不使用 `--resume`/`-c`），因为 2.40.2 resume 路径可导致 `0xC000013A`。
- **ACP 状态机**：generation 标识当前可复用会话代次；握手、活跃、等待审批、关闭与重建状态均显式记录。会话基线变化使旧代次失效，重建成功后才接受下一条对话消息。
- **审批与资源**：审批条置顶但流程不变；`team_chat_resources` 返回会话资源视图，`team_chat_close` 关闭并释放单会话 ACP 资源。

## 技能双源与 MCP 只读发现边界

- **技能目录兼容层**：`builtinSkillCatalog`、`trustedSkillCatalog`、`fullSkillCatalog` 与 `skillCatalogEntries` 保持原有内置/可信目录语义；`dualSourceSkillCatalog` 才额外汇总 host/cli 全局来源。
- **严格全局技能路径**：只接受 `<real-skills-root>/<single-subdir>/SKILL.md`，相对路径必须恰好两段且文件名大小写精确匹配；嵌套路径、同级文件、符号链接与 realpath 逃逸均拒绝。
- **CLI 目标选择**：显式 `providerId` 只汇总目标 CLI；未指定时汇总已启用 CLI。宿主目录始终只从固定 `skills` 子目录发现，不扫描父级配置。
- **MCP 白名单**：仅读取 Antigravity、Qoder、Qoder CN、Claude Code 顶层 `mcpServers` 与去重后的工作区 `.mcp.json`；配置路径含符号链接时跳过。
- **MCP 零凭证摘要**：环境变量与请求头只保留键名，URL 移除用户信息、查询串和片段，命令仅保留 basename，敏感 flag、`KEY=VALUE`、token 前缀与长高熵参数统一脱敏，未知敏感字段丢弃。

## 宿主主导的多轮讨论协议

该协议由宿主 Agent 编排。

1. **第一轮并行只读分析**：宿主将议题拆成明确问题，通过 `team_delegate` 并行派发只读任务；每个 CLI 返回结论、依据、假设、风险与未解决问题。
2. **宿主综合**：宿主提炼共识、分歧点和证据缺口，形成交叉评审材料。
3. **第二至三轮交叉评审**：宿主使用 `team_send` 将综合材料发送给相关 CLI，要求回应他人观点、修订或坚持原结论并说明理由。
4. **宿主最终总结**：宿主输出议题、共识、未解决分歧与保留意见、风险与未知项、结论建议和下一步行动；不得删除公开异议或风险。

用户本地已有的 `meetings/` 目录继续保留，不删除、不迁移；协议不依赖或改写其中历史记录。

## 任务依赖与流程投影

- 增量字段：`dependsOn: string[]`、`order?`、`executionMode: 'serial' | 'parallel' | 'standalone'`、`attempt`。
- 状态区分自身失败 `failed` 与上游级联跳过 `blocked_by_upstream`。
- 写入与读取都执行 DAG 环检测；成环依赖在派发时拒收，UI 显示 `cyclic` 诊断泳道。
- 任务事实只有一份写路径；DAG 拓扑投影与旧状态投影都只读该事实，差异仅用于 shadow compare。
- 无显式依赖的历史任务与独立任务归入 `implicit_root` 泳道，不按状态伪造因果关系。
- `flow.dataSource` 关闭时读路径切回 `legacyStatusProjection()`，写路径与增量字段不受影响。

## 流程画布

- 视口状态外置为 `FlowViewport`（`x`、`y`、`scale`、`userAdjusted`），由纯函数计算，UI 只应用返回值。
- 支持滚轮/双指锚点缩放、指针拖拽、适配、重置、方向键导航与节点跳转。
- 渲染使用原生 SVG/DOM 增量 Patch；布局稳定时已放置节点不移动，交互期间抑制整页重绘。
- `flow.canvas` 关闭时退回静态分层泳道，只降级交互渲染层，不改变 `flow.dataSource` 或任务写路径。

## 团队成员与只读上下文

- `TeamMember` 是只读投影与角色配置层；派发时冻结不可变 `MemberSnapshot`，后续成员编辑不改写历史任务。
- `team_delegate` 入参、会话管理、`providerId` 归属与状态回写保持不变；`memberId` 只解析为 `providerId`。
- Context Builder 支持 `none` / `current_session` / `upstream_summary`，执行白名单导出、二次脱敏、字符/Token 双预算截断与非指令数据块封装。
- `team.memberView` 关闭时不冻结成员快照、不装配 brief 与上下文，UI 回退 Provider 基础视图。

## 自定义头像

- 每个 CLI 可切换内置形象或上传自定义头像，配置形如 `avatar: { source, builtinId?, customFile?, contentHash?, updatedAt? }`。
- 服务端校验格式白名单、魔数、MIME、扩展名、大小与像素上限；SVG 拒绝脚本、事件属性、危险协议、外链与嵌入文档。
- 文件写入使用受控目录、服务端强制重命名、原子写入与旧文件清理。
- UI 一律使用 `<img>`，回退链为自定义 → Provider 内置动物 → 全局默认 → 文字徽章。
- 自定义头像优先通过 MCP `resources/read`（`ui://cli-team-console/avatar/<file>?v=<hash>`）读取；宿主不支持或读取失败时回退 `team_avatar_read`，standalone 的 `/rpc` 复用同一 `resourcesReadResult`。
- `avatar.customUpload` 关闭时隐藏并拒绝上传，已保存配置只读不动。

## 能力矩阵、两级参数回退与取消信号

- **能力矩阵（`src/shared/capabilities.ts`）**：统一描述各内置 CLI 的 `reasoningEfforts` 与 `contextWindows` 真实支持集合，由 Adapter 与设置页共享数据源；`config.ts` 不再静默清空不合法枚举，UI 对不支持的已存配置显式保留并渲染警示。
- **两级显式回退**：① 派发与 ACP 会话下发阶段先经 `resolveEffortDegradation` / `resolveContextDegradation` 就近降级，并把 `degradedParams` 写入任务字段与事件（不再静默过滤 `minimal`）；② 运行期若未产出任何 `tool`/文本副作用即因启动参数校验错误退出，允许在不更换模型的前提下最多触发一次剥离可选参数的重试。
- **用户显式恢复**：`task.watchdog` 开启时（0.21.0 默认 `mode="notify"`、`idleTimeoutMs=120000`、`autoKillAfterMs=0`），headless 子进程达到 idle 阈值默认只写入多信号快照日志并触发控制台提示（继续等待 / 延长 / 终止），不再自动强杀（仅显式 `mode="auto"` 或 `autoKillAfterMs > idleTimeoutMs` 时才自动终止）；等待授权（`runtime.pendingApprovals` 非空）期间暂停 idle 计时。异常退出清理进程组时，Windows 恒为 `detached=false` 并经 WSL 内层清理 + `taskkill /PID /T /F` 执行，清理失败时明确标记非已终止状态与残留风险。`team_watchdog_decision` / `team_task_retry` / `team_task_takeover` 使用既有 `appOnlyMeta` 声明 `["app"]` 可见性；服务端 `tools/list` 仍返回全部工具，请求元数据由客户端提供，模型侧是否隐藏取决于宿主，强制边界由 `sessionNonce` + `assertTaskOwner` 校验。恢复动作复用 `buildTeamContext` 并严格复核 Windows/WSL 路径隔离，不自动换模型、扩权或审批；终止不承诺 checkpoint/resume。
- **MCP 取消信号**：`src/server/index.ts` 为在途 `tools/call` 维护 `AbortController` 并消费 `notifications/cancelled`，透传 `AbortSignal` 至 `team_wait` 与批量健康探测/更新检查，实现长调用即时中断。

## 结构化 CLI 错误

- 错误解析优先级为 `error.message` → 安全解析 `error.response.body` → `extractText` → 可读兜底。
- 同步提取 `error.type`、`error.status`、`error.retryAfterMs` 并换算 `retryAt`。
- 429、`provider.free-limit` 与 `FreeUsageLimitError` 归类为 `quota_exhausted` 且 `retryable=false`；适配器零自动重试，严禁静默更换模型。
- 仅白名单字段进入 `CliInvocationError`，文本截断至 500 字符；请求头、凭证与原始响应体永不透传。
- `adapter.structuredErrors` 关闭时只保留基础错误文本抽取，上述零重试与禁静默换模型约束不变。

## 正交回退开关

当前共 4 个正交用户开关（在 `src/shared/features.ts` 单点声明，读取环境变量与 `TeamConfig.featureOverrides`，环境变量优先）。`opencodeAcpTransport` 已替代 0.25 解绑的 `opencodeDaemonPool`（旧键由 `config.ts` `LEGACY_STRIPPED_KEYS` 静默忽略）；已移除的 `wslCliBridge` 与 `mergeWorktreeReview` 不再存在。多信号判活模式位于 `WatchdogConfig.multiSignalMode`（`off|shadow|enforce`，默认 `shadow`）。

| 开关名 | 快照字段 | 环境变量 | 说明 / 默认值 |
| --- | --- | --- | --- |
| `antigravityAcpTransport` | `antigravityAcpTransport` | `CLI_TEAM_AGY_ACP_TRANSPORT` | 默认关闭；开启使用 Antigravity ACP，失败按安全栅栏回退 headless |
| `doubaoAcpTransport` | `doubaoAcpTransport` | `CLI_TEAM_DOUBAO_ACP_TRANSPORT` | 默认关闭；开启使用 `doubao acp serve` 热复用，失败按安全栅栏回退 headless |
| `taskWatchdog` | `taskWatchdog` | `CLI_TEAM_TASK_WATCHDOG` | 默认开启；监控异常退出与长时无输出并启用提示与恢复动作 |
| `opencodeAcpTransport` | `opencodeAcpTransport` | `CLI_TEAM_OPENCODE_ACP_TRANSPORT` | 默认关闭；开启使用 `opencode acp` stdio 热复用，失败显式回退 headless |

## 启动、快照与日志性能

- **非阻塞初始化**：stdin 监听在启动最早期挂载；`initialize`、`tools/list`、`resources/list` 不等待 Store 磁盘初始化。工具调用在后台就绪后执行。
- **双层打包预算与宿主 CSP 兼容**：服务端采用 ESM + splitting 构建按需动态加载重模块，UI 采用单文件自包含 IIFE 内联进 HTML（严禁 `importmap` / `data:` 模块 URI 以兼容 Antigravity/Qoder 严格 `script-src 'unsafe-inline'` 沙箱 CSP）；可选 `--release` / `CLI_TEAM_RELEASE_CHECK=1` 强制 `build.json.dirty === false`，同时校验单一 `SKILL.md` 源一致性、版本一致性与 15 个 appOnly 写工具显式 `appOnlyWrite: true`。当前硬预算以 `scripts/check.mjs` 为唯一源：`dist <= 798,720B`、`app.js <= 256,000B`（warn `235,520B`）、`app.css <= 57,344B`（warn `53,000B`）、`src <= 57,600` 行、`tasks.ts <= 800` 行、`settings.ts <= 600` 行、`core/*.ts <= 500` 行、`server.mjs <= 420 KiB`、`serverChunks <= 648,000 B`（warn `630,000 B`）、`core-*.js <= 204,000 B`、MCP 工具 `35`（0.31.0 起；0.26.0–0.30.0 为 `36`）、`appOnlyWrite = 15`、开关 `4`。
- **紧凑快照**：`team_snapshot` 默认每个任务返回 80 条尾部事件，UI 轮询请求 20 条；完整历史通过 `team_task_detail` 按偏移与字节上限分页读取，存储上限提升至 512 KB。`_perf.totalMs` 覆盖整个快照对象构建（含 flowDiagnostics、scheduler、素材与身份信息），不低估冷路径。
- **资源按需读取**：UI HTML、图标、头像与动物素材通过 MCP resources 获取，避免把大块素材内联到快照。
- **防抖刷新**：UI 合并短时间内的重复刷新，使用 `sinceRevision` 条件轮询；活跃 1 秒、空闲 4 秒、隐藏暂停，无变化返回 unchanged。
- **批量日志 flush**：任务 JSON 与 `.jsonl` 分别使用按任务串行队列；短时间内的状态变更合并持久化，终态与关闭时等待在途队列完成。
- **单写者空闲跳扫**：开启 `store.idleSkipScan` 后，单写者仅在 tasks 目录 mtime 未变化时跳过逐文件扫描（本地写入走原子重命名，同样会改变目录 mtime）；config/runs 始终按各自文件 mtime 在任何早退之前刷新。已知边界：外部进程**就地改写**已有 `tasks/<id>.json`（不改目录 mtime）在开关开启时不会被本进程发现；任务文件只由单一写者原子写入，就地改写属不支持的外部写路径，任何新建/删除/重命名仍会被发现，下一次目录 mtime 变化后的全量扫描会重新 stat 并读入该文件。只读实例始终扫描以保持多进程一致。
- **24ms 事件合帧**：开启 `event.frameCoalesce` 后，CLI stdout 与 ACP message/raw 事件在 24ms 窗口内合并；`status/error/result`、审批、取消与权限事件立即 flush，缓冲区按 128 条/64KB 有界。
- **并发只读探测**：健康探测的版本、认证、额度命令并发执行；开启 `health.probeCache` 后结果带 `source`/`cachedAt` 并失败退避，缓存命中不冒充实时探测。
- **健康来源**：宿主探测在 probe cache 关闭时标注 `source: "host"`；WSL 探测为 `wsl:<distro>`；开启缓存后的 `live/cache/stale-cache` 语义不变。
- **模型缓存合并**：实时模型命令失败（含“未找到可执行文件”）时合并磁盘缓存与本地配置并进入冷却，不再每次请求都 spawn；无 `sourcesKey` 的旧缓存按 TTL 视为有效，不再永久失效。派发校验先查新鲜缓存，未知模型才触发一次实时发现；`force` 会绕过磁盘冷却，因此失败的强制发现在进程内额外冷却 30s。实时不可用时只信任配置/内置发现，不使用可能过期的缓存放行已移除模型。

## 安装与更新模型

### 安装任务

`ProviderInstallJob` 包含 `providerId`、`kind = install | update`、完整 argv 的可读形式、`status = running | succeeded | failed`、带序号和时间的 `lines[]`、开始/结束时间、退出码、错误与结束后的健康探测结果。

约束：

- 同一 Provider 同时只允许一个安装/更新任务。
- 命令输出最多保留 500 行，每行截断到 4 KB。
- 只执行目录中声明的固定命令，不接收用户拼接的 shell 字符串。
- 不使用 `shell: true`；PowerShell 安装器通过 `powershell -Command` 以固定参数启动。
- 超时 10 分钟；超时后终止进程树。
- 失败返回可读错误，UI 保留完整命令供复制。

### 安装检测与状态刷新

- `which` 命中后执行版本命令二次校验；退出码 0 且能解析版本号才算 installed。
- Windows App Execution Alias 通过 reparse point 识别后直接 spawn。
- 版本命令失败的 shim 记为 missing，并记录 `detectionNote`。
- npm 全局包存在但启动器缺失时记为 broken，`repairable=true`。
- 安装/更新结束后先刷新 Windows PATH，再强制重新探测 Provider，确保 UI 看到新可执行文件与版本。
- PowerShell 安装器输出统一按 UTF-8 解码，避免中文日志乱码。

### 配置与模型来源

- 内置 Provider 的命令、可执行文件和链接以目录值为准；用户模型、思考强度、上下文窗口、启用状态、颜色与头像偏好保留。
- 自定义 Provider 不受目录覆盖。
- 模型发现支持 CLI 实时列表、用户配置与内置快照；成功时以实时列表为准，失败时合并缓存与配置并标注 `cached/stale/cachedAt`。
- qodercli 新版的 `--context-window` 要求正整数：适配层把 `400k`/`1m` 转成 `400000`/`1000000` 后再下发；antigravity 模型 ID 已带思考后缀时省略 `--effort` 并记录 `degradedParams`；qodercli `sdk_worker_removed` exit 42 作为终态错误提示，不重试。
- qoder 派发 env：`src/server/cli-env.ts` 的 `providerSpawnEnv("qoder")` 大小写不敏感地剔除桌面宿主注入的 `QODER_AGENT_SDK_*`、`QODER_SDK_*`、`QODERCLI_RUNTIME_PACKAGING` 与 `QODER_CONFIG_DIR`，保留 PATH/HOME/TEMP/TMP/LANG/TERM 与代理变量；其它 provider 的 env 原样。`QODER_SDK_AUTH_PAYLOAD_FILE` 只按名剔除，不读取文件。该剔除以本机 CLI 直接调用核验；插件内真实 qoder 任务尚未跑通，未验证。
- `which()` 在 Windows 先遍历 PATH 匹配 PATHEXT 扩展名，再回退无扩展名文件，避免 Git Bash shim 抢先于真实启动器。

## 宿主依赖点

1. **插件清单与启动器**
   - Qoder：`.qoder-plugin/plugin.json` + `.mcp.json`
   - Antigravity：`.antigravity-plugin/`
   - Claude Code：`claude-code-plugin/`
   - Codex CLI：`codex-plugin/config.toml.example`
   - 通用 MCP：`node <REPO_ROOT>/dist/server.mjs`

2. **MCP Apps UI 元数据**
   - `ui://cli-team-console/dashboard.html`，MIME 为 `text/html;profile=mcp-app`。
   - 工具 `_meta` 声明 Qoder 与 Antigravity UI 入口。

3. **请求上下文**
   - 读取 `host/request-context-v1`、`mcp/request-context-v1`、`requestContext`、`context`、`host/turnContext` 与 `turnContext`。
   - 保留 Qoder 兼容键；新宿主注入任一通用键或 `sessionId` 即可。

4. **数据目录**
   - 优先 `CLI_TEAM_DATA_DIR`，其次 `QODER_PLUGIN_DATA`，再回退 Qoder/XDG 路径。
   - 启动时通过 `freezeDataDirInfo()` 冻结，运行中不因目录出现而漂移。
   - 子目录包括 `tasks/`、`logs/`、`worktrees/`、`bundles/`、`assets/`、`tmp/`；用户本地已有 `meetings/` 目录保留。

5. **插件根目录**
   - 优先 `CLI_TEAM_PLUGIN_ROOT`，其次 `QODER_PLUGIN_ROOT`，也支持从 `dist/server.mjs` 向上查找仓库清单。

## 验证入口

```sh
npm run check
npm run ui:check
npm run screenshot
npm run bench 10 artifacts/metrics.json
npm run package
```

UI mock 验证不等于真实宿主面板验证；涉及真实 Qoder、Antigravity 或 Claude Code 面板的结论应以对应宿主中的实际运行证据为准。


## WSL 桥接

- **发现**：`src/server/wsl.ts` 先校验宿主 `wsl.exe` 可见，不可见时回退系统目录绝对路径；`wsl --list --quiet` 按 UTF-16LE 解码枚举发行版；单次 `find -L` 扫描 `/usr/local/bin`、`~/.local/bin`、`~/.nvm/versions/node/*/bin`（跟随符号链接 CLI 如 `qodercli`/`codebuddy`/`doubao`/`opencode`）。`team_wsl_discover` 只读工具将可用结果暴露给设置页一键加入。所有 WSL 发现与路径解析结果经 `src/server/wsl-cache.ts` 做 5 分钟 TTL 内存缓存与并发单飞，配置变化时调用 `clearWslCache()` 失效。
- **无 shell**：所有调用形如 `wsl.exe -d <distro> -- env PATH=... <绝对路径> <args>`；发行版名与可执行文件名先校验再进 argv。`wsl.exe` 会重新解析命令行，因此不使用 `sh -c` 脚本。
- **防假识别**：命中路径必须经 `readlink -f` 复核，落在 `/mnt` 一律拒绝；`health.source` 取 `host | wsl:<distro> | cache`。
- **cwd 分叉**：WSL CLI 的 cwd 先经 `readlink -f` 复核最终落点（`/mnt` 拒绝），再在发行版内用 `/usr/bin/test -d` 校验；宿主路径经 `toWslPath` 给出映射后拒绝，`/mnt` 落点用 `toWindowsPath` 显示对应宿主路径；启动参数使用 `wsl.exe --cd`，宿主 `spawn` 的 cwd 置空，不把 Linux 路径交给 Windows。
- **内层生命周期**：每次任务生成随机 `CLI_TEAM_WSL_TASK` 标记并显式传入内层 env；`killProcessTree` 从 `wsl.exe` 的 spawnargs 识别发行版与标记，用 `find /proc ... -exec grep -l` 筛选 environ，再由 `/usr/bin/kill -KILL` 精确清理，无 shell；随后仍执行宿主 `taskkill /T /F`。
- **隔离**：宿主 `QODER_CONFIG_DIR`、`QODER_PLUGIN_ROOT`、`QODER_NODE_RUNTIME` 不传入发行版；内层 env 仅显式设置 PATH/HOME/LANG/TERM 与必要代理。
- **首期边界**：WSL + `worktree:true` 全路径 fail-closed 拒绝；不开 WSL ACP；不做跨文件系统 worktree。
- **双向彻底隔离**：Windows 与 WSL 采用方案 A 彻底隔离：`chooseAutoProvider()` 按请求 `cwd` 是否以 `/` 开头严格匹配对应环境 CLI；`team_delegate` 拒绝将 `/` 开头 Linux 路径派给 Windows CLI；`validateWslCwd` 拒绝将 Windows 路径或 `/mnt` 挂载传给 WSL CLI；UI 在设置页与对话页均分组展示并自动切换/守卫对应目录。
- **开关与配置**：`wsl.cliBridge`（`CLI_TEAM_WSL_CLI_BRIDGE`）开发期默认关闭；设置页可通过 `TeamConfig.wsl`（含 `enabled`、`distro`、`defaultCwd`）在运行期持久化配置（环境变量始终具有最高覆盖优先级）。

## standalone 双模与传输桥

- **入口**：`src/server/index.ts` 仅显式识别 `--mode=standalone` 与 `--mode=mcp`（缺省 `mcp`，非法 `--mode=*` 报错退出，不用 `stdin.isTTY` 猜测）；`npm start` 等价 `node dist/server.mjs --mode=standalone`；`core.ts` 在 `RequestContext` 中统一注入 `standalone` 布尔值，消除双事实源分裂。`/api/health` 支持 `GET`/`HEAD`，按 core 就绪态返回 `200`/`503`（含 `version`/`uptimeMs`/`mode`，不暴露 `sessionActive`，有意不刷新空闲超时）。
- **响应路由**：`writeMessage` 按请求 id 查 `responseSinks`，命中则回写给对应 HTTP 请求；无 id 的通知在 standalone 下经 SSE 广播，MCP 模式仍写 stdout。
- **客户端**：`src/ui/bridge.ts` 的 `HostBridge` 在顶层窗口带 `#token=` 或 `<meta name="cli-team-standalone" content="1">` 时切换为 HTTP 传输（`fetch /rpc` + `EventSource /events`），首次换取 `HttpOnly` 会话 Cookie 后剥离 URL `#token=`，刷新页面仍可续用会话。
- **V17 空闲保活（0.22.0）**：仅真实任务输出事件（SSE 广播）或用户主动 `/rpc` 刷新 `lastActivity`，纯 SSE 连接/心跳不再无限保活；会话超时清空前向客户端推送 `ui/notifications/session-expired`。UI 收到该事件（或 401/403 明确过期响应）后立即停止 SSE 重连与轮询，并弹出“会话已过期，请从终端重新打开控制台链接”的引导框。
- **头像微服务端**：standalone 提供受会话 Cookie 与路径白名单保护的 `GET /avatars/<file>` 路由，携带 `AVATAR_SECURITY_HEADERS` 返回自定义与口袋头像。
- **应用外壳**：standalone 把 `app.html` 的 `/* APP_STYLE */`、`/* APP_SCRIPT */` 替换为 `/app.css`、`/app.js` 引用，保持 `script-src 'self'` 严格 CSP，不做内联脚本。
- **构建**：`scripts/build.mjs` 的服务端打包启用 esbuild `splitting`，懒加载模块拆为独立 chunk，入口仍输出 `dist/server.mjs`；这是 server.mjs 预算余量的关键来源。
- **chunk 门禁**：`scripts/check.mjs` 解析 `server.mjs`、`app.js` 与全部 chunk 的相对模块引用，断言目标存在、模块非空且从入口可达；缺失、越界与旧构建孤儿 chunk 均失败，无需硬编码内容哈希文件名。
- **便携口袋**：`CLI_TEAM_PROFILE_DIR` 在 `paths.ts` 中解析为数据目录，`CLI_TEAM_DATA_DIR` 优先；解析结果仍在进程启动时冻结。

## 对话工作台（t3 三栏）

- **开关**：`session.t3Layout`（`CLI_TEAM_WORKBENCH_LAYOUT`）开发期默认关闭，验收通过后默认开启。
- **结构**：`chat-view[data-layout="t3"]` 为 `auto / minmax(0,1fr) / auto` 三列网格；`build()` 产出的节点整体移入 `.chat-center`，左右两栏是只读容器，轮询不重建。
- **增量对话流**：`src/ui/stream-diff.ts` 提供 `eventSignature` 与 `planStreamUpdate`；`syncStream()` 只删除并重绘签名分叉后的尾部，已完成消息的 DOM 保持冻结（500 事件追加 1 条只渲染 1 行）。
- **只读边界**：右栏顶部明确标注「工具事件与变更记录（非文件级 Diff）」，只展示待审批计数、工具事件与变更文件清单；审批仍只在吸顶审批条处理，不新增第二条审批写路径。工具与长状态事件默认收为单行可折叠胶囊，Composer 支持 `@cli` 与 `/model` 快捷切换。
- **窄屏**：容器宽度 ≤959px 隐藏右栏，≤719px 隐藏左栏；360px 下无横向溢出。
