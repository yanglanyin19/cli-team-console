# 更新日志

本文件记录 `cli-team-console` 各正式版本的用户可见变更，格式参考 Keep a Changelog，版本号遵循语义化版本规范。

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

[0.13.0]: https://github.com/yanglanyin19/cli-team-console/compare/v0.12.1...v0.13.0
[0.12.1]: https://github.com/yanglanyin19/cli-team-console/compare/v0.12.0...v0.12.1
[0.12.0]: https://github.com/yanglanyin19/cli-team-console/releases/tag/v0.12.0
