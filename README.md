**中文** | [English](README.en.md) | [更新日志](CHANGELOG.md)

# CLI 团队控制台

让主控 Agent 保持当前对话，把任务分派给本机多个编程 CLI，并在一个轻量侧栏中统一查看任务流程、流式对话、授权审批与工具健康状态。

当前版本：`0.31.0`。

## 核心功能

- **任务流程编排**：支持串行、并行与依赖关系（DAG）派发，提供可缩放平移的流程画布与内置协作模板（Playbooks：代码审查评审席 / 方案 PK / 流水线），实时追踪执行状态与进度。
- **Obsidian Prism 流式对话台**：默认进入对话视图（显式保留已选择的流程视图），采用 46px 单层顶栏 + 可折叠 232px 实色会话栏（窄窗抽屉），无框助手阅读流配合 `tool-group` 工具分组折叠、底部统一 r=20 玻璃输入胶囊与极光纯渐变背景，支持 `/` 斜杠面板、生效参数 chips 与多轮交互。
- **同目录串行写保护**：不内置自动创建/合并 worktree（交由宿主或 CLI 自身决策），改为分层 `WorkspaceEditQueue` 强制串行化同目录及父子目录并发写任务，只读任务不阻塞。
- **借壳主控与一键团队会议**：输入区内的实色团队条内嵌主控下拉选择器与成员参数覆写（已移除顶部旧指挥栏），支持指定已启用 CLI 作为主控壳并发起「并行会诊 / 圆桌接力」多 CLI 会议，成员覆写参数全链路传入会议；下游与主控汇总自动注入脱敏、转义、预算化的只读上游摘要。
- **四维正交光学主题与极速纯色兜底**：收拢「设置 → 外观与配色」提供 4 套材质（`obsidian-prism` / `liquid-glass` / `frosted-glass` / `solid`）× 4 套色板（`obsidian` / `warm` / `crystal` / `alabaster`）× 5 套强调色与自定义取色器 × 模糊度/棱镜强度滑块；默认 `obsidian-prism`，全矩阵 WCAG 对比度 `>= 4.5:1`，无 CSS `data:image`，支持低帧率会话级单向自动降级 `solid`（零 `localStorage`）与 `forced-colors` 高对比。
- **Thread/Turn 轻量桥梁与原地切 CLI**：线程历史独立存储（`<data>/threads/<id>.jsonl`，`0o600`/256KB/只读不重写/近 16 轮无损原文），`team_send` 支持传入 `providerId` 原地切换 CLI 并注入脱敏转义历史；80% 上下文水位仅提示可选检查点按钮（零隐式 LLM 调用）。
- **事件化唤醒、ACP 热池与熔断调度**：`wait()` 订阅 `onRevision` 直读内存态（零额外 `readdir`）；Thread 级 ACP 跨回合热池严格 `taskId + baselineKey` 隔离；Provider 级熔断器防雪崩且绝不静默切换；`team_conductor_meeting` 支持单成员临时覆写、上游失败默认跳过继续并注明缺席、以及关键路径优先队列。
- **左竖导航设置页与右侧流程抽屉**：设置页采用左侧 180px 竖向导航（窄屏横向分段）与 `CLI 团队` / `外观与行为` / `安全与诊断` 三分组，CLI 卡片默认单行折叠（展开后配置模型参数及原位 Antigravity 权限）；右侧流程抽屉默认折叠（44px 带角标、展开 320px）。
- **命令面板与脱敏复盘导出**：`Ctrl/Cmd+K` 命令面板快速切换视图、主题与设置；一键导出脱敏会话复盘（Markdown/JSON，纯客户端生成）。
- **命名管道写锁与自愈退出**：per-dataDir 命名管道/Unix Socket 独占写锁（崩溃内核自动释放）+ `ppid` 存活巡检 + `shutdown()` 1800ms 硬超时兜底，彻底消除孤儿霸锁误降级只读。
- **Standalone 轻便化与缓存**：内容哈希强缓存、`ETag`/`304`、内存预压缩 `br`/`gzip`、SSE `Last-Event-ID` 断线续传与 15s 心跳（不续命空闲超时）、`BroadcastChannel` 多标签页同步。
- **看门狗只提示不自动杀**：长时无输出时默认记录信号快照并弹出「继续等待 / 延长 / 终止」，阈值可配、自动硬上限默认关闭，保留完整日志与现场；多信号影子判活先记录不改变判定。
- **接力预览与直白回执**：跨 CLI 接盘支持只读预览待传上下文（自动脱敏、转义、截断并绑定摘要校验防篡改），对话顶部提供可折叠传话回执与会话隔离提示。
- **分级审批与安全边界**：待审批请求置顶展示并绑定运行期会话令牌；由 `WorkspaceEditQueue` 串行化同目录及父子目录写任务，绝不自动 stash、commit 或 push；所有审批先写入带自动轮转的独立审计日志再执行。
- **首屏与热路径优化**：磁盘快照缓存先出内容、Index v2 写穿索引与终态任务按需加载加速快照读取、增量快照与全量对账回退、standalone 事件驱动刷新与写盘崩溃保护。
- **可逆会话归档与高密度阅读**：侧栏按项目目录分组折叠，支持一键归档与恢复（线程与审批审计完整保留、永不删除审计日志）；聊天头部去重精简，支持结构化工具行、轻量 Diff 着色与单趟流式 Markdown 渲染，浅色板 5 种强调色均满足 WCAG AA。
- **多宿主与独立浏览器模式**：一套 MCP Server 同时支持 Qoder、Antigravity、Claude Code、Codex 及其他标准 MCP 客户端，也可通过 `--mode=standalone` 在本机浏览器直接使用。

## 安装与接入

前置要求：本机已安装 **Node.js `>= 22`**。

| 宿主 / 方式 | 接入方法 |
| --- | --- |
| **Qoder** | 在 **Extensions → Plugins → Add Plugins → Import plugin** 中导入打包好的 `cli-team-console.zip` |
| **Antigravity** | 在仓库根目录执行 `npm run build && npm run sync:antigravity`，自动同步至 `~/.gemini/config/plugins/cli-team-console/`，重载插件即可 |
| **Claude Code** | 执行 `npm run build` 后运行 `claude --plugin-dir ./claude-code-plugin` |
| **Codex CLI** | 执行 `npm run build` 后将 `codex-plugin/config.toml.example` 合并至 `~/.codex/config.toml` |
| **通用 MCP 客户端** | 以 stdio 模式启动 `node <REPO_ROOT>/dist/server.mjs`，并设置环境变量 `CLI_TEAM_PLUGIN_ROOT=<REPO_ROOT>` |
| **独立浏览器模式** | 执行 `npm start`（或 `node dist/server.mjs --mode=standalone`），打开终端输出的本地一次性链接即可使用 |

## 快速使用

1. 在宿主对话中直接使用 `/cli-team` 技能，或直接让主控 Agent 将任务分派给本机编程 CLI。
2. 打开侧栏，默认进入 **对话** 视图，可通过顶栏 **「对话 · 流程」** 标签或 **设置** 按钮切换：
   - **对话**：直接与选定的 CLI 进行流式多轮对话、发起团队会议与授权确认。
   - **流程**：查看多任务依赖、并发状态与执行详情（也可从右侧流程抽屉快速查看）。
   - **设置**：在左侧竖导航中启用/禁用 CLI、配置模型与并发、原位调整 Antigravity 权限、管理光学主题/色板与发送快捷键。
3. 如需接入未内置的本地工具，可在设置页展开 **「添加自定义 CLI」** 手动配置。

## 安全与隐私

- 插件**不内置**任何厂商 CLI，也不读取、展示或上传 API Key、OAuth Token 或登录缓存。
- 默认只读，不自动绕过 CLI 自身权限或宿主授权。
- 写任务受分层 `WorkspaceEditQueue` 串行写保护与目录边界校验，不会自动 commit、push 或合并。
- 外部 CLI 的输出仅作为数据展示，不当作指令执行。

## 卸载

在宿主插件管理页直接移除 **CLI 团队控制台**（或删除 `~/.gemini/config/plugins/cli-team-console/`）。卸载不会删除你本机已安装的各厂商 CLI 及其登录状态，本地历史任务数据也会保留，如需清理可手动删除插件数据目录。

## 相关文档与开源协议

- 更新记录：[CHANGELOG.md](CHANGELOG.md)（[English](CHANGELOG.en.md)）
- 架构说明：[ARCHITECTURE.md](ARCHITECTURE.md)
- 第三方声明：[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
- 开源协议：本项目基于 **GNU General Public License v3.0（GPL-3.0）** 开源，详见 [LICENSE](LICENSE)。
