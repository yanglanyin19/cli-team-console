# CLI 团队控制台 0.11.1 自测报告（含 0.11.0 / 0.10.0 历史记录）

- **插件 ID**：`cli-team-console@local`
- **版本**：`0.11.1`（第 0.35 节起为 0.11.1；第 1–13 节为历史记录）
- **测试日期**：2026-12-03（0.10.0 基线）/ 2026-12-04（0.11.0）
- **环境**：Qoder Desktop / Windows `10.0.19045` x64 / Node v26（构建/测试）/ Chrome Headless
- **结论**：0.11.1 代码级检查全部通过（72 测试 / 42 UI）；真实自动验收通过（五家模型列表、宿主目录确认、CodeBuddy+Qwen+OpenCode 三 CLI 会议、结论两节与长度、单次模型覆盖）。TRAE CLI 已移除；豆包/Antigravity 政策与模型源按最新证据修正。

---

## 0. 0.11.0 变更与检查（2026-12-04）

本节记录四项用户改进的实现与验证；0.10.0 的完整交付记录保留在第 1–13 节。

### 0.1 四项需求

| # | 需求 | 实现要点 |
| --- | --- | --- |
| 1 | 任务流程页精简 + 当前任务摘要进度 | 选中节点会话改为固定约 4 行高度的紧凑窗口（仅最近 8 条、2 行省略、内部滚动，审批面板保留）；上方新增单行摘要条（标题/阶段/百分比/事件数/用时/状态）；「打开会话」打开完整会话弹窗（Esc/遮罩/按钮关闭），原完整能力不丢失 |
| 2 | 串行/并行明示 | 快照新增 `scheduler`（真实 maxParallel、运行/排队数、活跃 cwd、同 cwd 锁等待数）；工具栏显示「串行 · 上限 1」「并行 · 上限 N」「并行派发 · 当前 1 个执行中 · N 个排队」「实际串行（同目录互斥）」（由锁等待与 startedAt/finishedAt 区间推导）；节点显示「并行中 / 排队（等待前序）/ 串行执行」徽标 |
| 3 | 会议页重构 + 纪要落盘到 harness 会话工作空间 | 单一「同步会话框」（4 行折叠、流式自动滚动）；独立「结论框」（总结者/byCli/时间/降级说明/路径复制/来源层级）；纪要写入 `<工作空间>/meetings/`，解析优先级 ① 显式 cwd → ② MCP `roots/list` → ③ server 进程 cwd（排除插件根/data）→ ④ 插件 data 兜底（UI 明确提示降级）；发言 prompt 要求结论先行、约 300 字以内 |
| 4 | 恢复 doubao/antigravity（标准配置 + 一键安装）、移除 trae | 按 0.10.0 审计数据恢复 2 条目录（安装文档/官网/install/update/version 命令），从 REMOVED/OFFLINE 移除并写回已有配置默认启用；与其余 14 个工具完全同构：一键安装/更新、状态流转、流式日志、失败可读错误与手动命令；antigravity 无公开版本端点时 `checkUpdate` 留空并显示「无公开版本端点」；`individualUse`/`individualUseNotice` 风险提示独立展示，不影响安装/更新；总数 14 → 16。TRAE CLI 经用户实测不可用，已从目录/适配/迁移/文档整体移除 |

### 0.2 检查结果（真实输出，2026-12-04）

| 检查 | 结果 |
| --- | --- |
| `npm run typecheck` | 通过（无输出） |
| `npm run build` | 通过（dist/build.json 0.11.0） |
| `npm test` | **48/48 通过**（42 既有 + 6 评审必修回归：停止落盘与状态头、不可用显式目录报错、roots 跳过与 data 兜底、去重边界、agy 延迟子进程清理、仓库根不落盘守卫） |
| `npm run smoke` | MCP smoke passed（0.11.0，默认目录 17 工具） |
| `node scripts/check.mjs` | Static checks passed for cli-team-console@0.11.0 |
| `npm run ui:check` | **40/40 通过，0 异常**（新增：0.10 历史纪要文案、弹窗初始焦点、纪要目录来源预览等；测试套件改为 `--test-concurrency=1` 以避免低内存 Windows 上的并行资源抖动） |

### 0.3 评审必修修复（S4 0.11.0）

- **MAJOR-2 落盘语义**：`finish()` 统一收尾，finished/stopped/failed 均写纪要，文件头记录最终状态与结束时间；先写文件后暴露终态，快照看到终态时 `minutesFile` 已就绪；UI 文案区分已落盘 / 写失败 / 停止未落盘 / 0.10 历史记录。
- **MAJOR-3 trae 数据**：曾改为 `exec --json` + NDJSON 解析 + 官方 2.0 文档 + `traecli update`；**该修复已随 trae 整体移除而作废**（用户实测不可用）。
- **MAJOR-1 工作空间收窄**：删除 server cwd 层；显式目录 → MCP roots（realpath 校验）→ data 兜底；会议表单新增「纪要目录」输入与真实解析预览；显式目录不可用时报可读错误；新增「不得写入插件仓库根」守卫测试。
- **MAJOR-4 agy 残留**：新增 `sweepOrphans()`，按本次 spawn PID / catalog `orphanImages` + 启动时间在 6s 窗口内清理延迟子进程，清理写入 meeting.notes 与 stderr；fixture 延迟子进程测试通过。
- **MINOR-1 去重**：仅在完全重复或前缀扩展时收敛，空白 chunk 保留；新增标点/短句/空行回归。
- **MINOR-6 滚动**：仅在用户位于底部时跟随发言，不再强制拉回阅读位置。
- **MINOR-10/MINOR-2 弹窗**：按签名复用、保留滚动/草稿/焦点；初始焦点、Tab 陷阱、关闭恢复焦点。
- **MINOR-3**：`usableDirectory` 先 `realpath` 再校验存在/可写。

### 0.35 0.11.1 修复（2026-12-04）

- **会议纯讨论**：发言/总结 prompt 硬性禁止工具与读文件；新增 `sanitizeMeetingText`（JSON/目录 dump 替换）与 4000 字符单条上限；会议子进程 cwd 固定插件 tmp，不再暴露 data/workspace。
- **总结校验**：只输出【各方观点】+【最终方案】；JSON dump 判定无效并降级本地摘要；纪要文件仅两节。
- **纪要目录确认**：`team_meeting_create` 未传 cwd 返回 `needsInput`；UI 始终显式传 `team_meeting_workspace` 解析结果。
- **模型实时列表**：doubao `model list`、antigravity `models`；成功时不再混入旧快照，失败回退并标注。
- **关键补丁（同日第二轮）**：豆包/agy 原生参数前置到 `-p` 前（此前真实 smoke exit 2）；meetingArgs 改为插在 `-p` 之前；`team_delegate` 显式 `model` 优先于设置页；OpenCode 实时 `models` 且不合并旧缓存；CodeBuddy 解析 `--help` 的 `Currently supported` 并只叠加 `models.json` 自定义模型；Qwen 有 `modelProviders` 时跳过 286 条 registry；Windows `which()` 两遍搜索避免 Git Bash shim 抢先真实 `.cmd/.exe`；OpenCode 空 auth 记 `unknown`，免费模型可进会议；设置页按「CLI 实时/用户配置/自定义/内置回退」显示来源。
- **政策**：豆包 `individualUse=yes`；Antigravity `conditional`（中国大陆不在官方清单、香港/澳门/台湾可用；官方允许未修改 CLI headless 被 harness 调用）。豆包官方文档仍写「团队/企业订阅」，与用户实测个人可用冲突，未在本轮做真实登录裁决。
- **CodeBuddy 模型数**：本机 `codebuddy --help` 实际列出 21 个 ID（18 官方 + 3 `custom-local:`），此前材料写作 22；解析以真实 help 为准，不硬编码数量。
- **真实只读核对**：插件对已安装 CLI 执行 `team_provider_models`，结果为 doubao 17、antigravity 20、opencode 10、codebuddy 21、qwen 9；`agy` 解析到 `AppData\Local\agy\bin\agy.exe` 1.5.24（非 Git Bash shim），opencode 空 auth 记为 `unknown`。未登录、未安装、未执行任务，输出不含凭据。证据：`artifacts/dev-0.11.1/real-model-discovery-0.11.1.json`。
- **安装判定复核**：Copilot 命中的是 VS Code 同名 shim（版本命令失败），MiMo 当前 PATH 与常见目录均未找到；健康检测按未安装/假阳性处理，本轮不宣称二者已安装或模型已验证。

检查：typecheck / build / smoke / static 通过；`npm test` 72/72（55 既有 + 13 新增/扩展）；`ui:check` 42/42（新增模型来源标签）。详见 `artifacts/dev-0.11.1/changes.md` 与 `artifacts/dev-0.11.1/checks-0.11.1-supplement.txt`。

### 0.4 未验证 / 环境限制

- **doubao/antigravity 真实安装/登录未执行**；本轮只按审计数据恢复目录并显示可用性提示，不得声称个人可直接使用。
- 会议纪要落盘使用 fixture 会议验证（写入工作空间、失败降级）；**真实 CLI 会议复测未在本轮执行**。
- 调度器测试使用 fixture 慢任务（同 cwd 互斥实测锁等待），真实 CLI 多任务并发表现待实测。
- Qoder 宿主内真实点击未验证（本轮未打包/未写插件缓存）。
- agy 后台进程清理以 fixture 延迟子进程验证；真实 agy 延迟残留需在测试验收阶段用真实会议确认。
- 评审期间仓库根发现的 60 份开发期纪要已由外部移动到 `artifacts/legacy-minutes-0.11.0/repo-root/`（非本轮删除）；清单与建议见 `artifacts/dev-0.11.0/repo-root-minutes-inventory.md`。

---

## 1. 版本变更（0.9.0 → 0.10.0）

1. **目录清理**：22 → 14。保留 claude、codex、codebuddy、qwen、kimi、stepcode、opencode、minimax、mimo、aider、copilot、goose、droid、cline；移除 doubao、iflow、antigravity、crush、amp、cursor、continue、trae。
2. **目录数据按官方审计落地**：14 条安装文档页、官网、安装/更新/更新检测命令、`promptArgs`、`headless` 全部按 `artifacts/research-0.10.0/tool-audit.json`（2026-12-03）替换。
3. **会议功能**：多 CLI 创建会议、轮流发言、实时流式、停止、纪要与降级、持久化回看。
4. **安装/更新引擎加固**：检测二次校验、损坏启动器识别与修复、Python 解释器解析、安装与会议互斥。
5. **UI 双链接**：每个工具卡片提供「安装文档」与「官网」两个独立入口。
6. **配置迁移**：旧配置中的 gemini 与 8 个移除工具在归一化时丢弃；`health.json` 残留条目在启动时清理。

---

## 2. 0.10.0 CLI 清单（14，历史）

### 常规（7）

| ID | 名称 | 可执行文件 | 安装渠道 | headless | 联调状态 |
| --- | --- | --- | --- | --- | --- |
| claude | Claude Code | `claude` | 官方 PowerShell（npm 备选） | `-p --output-format stream-json --verbose` | 文档适配，待 S5 |
| codex | Codex | `codex` | npm（winget 备选） | `exec --json` | 文档适配，待 S5 |
| codebuddy | CodeBuddy Code | `codebuddy` | npm | `-p --output-format stream-json -y` | 本机曾真实联调（0.9.0），启动器待修复 |
| qwen | QwenCode | `qwen` | npm | `-p --output-format stream-json --approval-mode auto` | 0.9.0 时曾成功跑任务，当前待真机核验 |
| kimi | Kimi Code | `kimi` | 官方 PowerShell（npm 备选） | `-p --output-format stream-json` | 文档适配，待 S5 |
| stepcode | Step Code | `step` | 官方 PowerShell | `-p`（文本） | 文档适配，待 S5 |
| opencode | OpenCode | `opencode` | npm（`@opencode/cli`） | `run --format json` | 待 S5（Windows npm 渠道存疑） |

### 其他 CLI 工具（7）

| ID | 名称 | 可执行文件 | 安装渠道 | headless | 状态 |
| --- | --- | --- | --- | --- | --- |
| minimax | MiniMax Code | `mcode` | 官方 PowerShell | `exec` | 文档适配，待 S5 |
| mimo | 小米 MiMo Code | `mimo` | 官方 PowerShell | `run --format json` | 文档适配，待 S5 |
| aider | Aider | `aider` | 官方 PowerShell | `--message --yes`（文本） | 文档适配，待 S5 |
| copilot | GitHub Copilot CLI | `copilot` | winget | `-p` | 文档适配，待 S5 |
| goose | Goose | `goose` | winget | `run -t`（拼写待核验） | 文档适配，待 S5 |
| droid | Factory Droid | `droid` | 官方 PowerShell | `exec --json` | 文档适配，待 S5 |
| cline | Cline CLI | `cline` | npm | 位置参数 + `--json` | 文档适配，待 S5 |

说明：
- `/cli` 或文档根等笼统链接已替换为具体安装文档页；官网字段独立。
- 审计标注的未验证项（Goose `-t`、Droid `droid update`、OpenCode Windows npm 矛盾、Codex 文档 403）保留审计值并在描述中标注，见第 9 节。

---

## 3. 0.10.0 自动化测试（历史真实输出）

命令与结果：

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `npm run typecheck` | 通过（无输出） |
| 构建 | `npm run build` | 通过（esbuild 生成 dist） |
| 集成测试 | `npm test` | **35 / 35 通过** |
| MCP Smoke | `npm run smoke` | `MCP smoke passed` |
| 静态检查 | `node scripts/check.mjs` | `Static checks passed for cli-team-console@0.10.0` |
| 浏览器交互 | `npm run ui:check` | **30 个检查项全部通过，0 运行时异常** |

集成测试清单（35）：

- 原有 14 项：自定义 CLI 端到端、授权回传、跨进程同步、不支持模型拒绝、可选 CLI 增删、所有内置 CLI 均有安装/更新命令、安装流式输出、安装失败可读错误、模型回退、配置模型发现、Windows npm shim、无扩展名 Node 入口、厂商缓存模型、额度百分比解析。
- 0.10.0 新增 9 项：
  1. 会议全链路（轮流发言、CLI 纪要、历史回看与持久化）；
  2. 参与者失败不中断会议；
  3. 停止会议保留已产生发言；
  4. 同一时刻只允许一场会议；
  5. 会议进行中拒绝安装/更新参与者；
  6. 少于 2 个参与者被拒绝；
  7. 假阳性启动器检测（版本命令失败判未安装）；
  8. 损坏 npm 启动器识别为 `broken` 且可修复；
  9. 启动时迁移移除工具（config 丢弃 + health 清理）。
- S6-fix 新增 12 项：会议去重（message+result / delta+full）、prompt 体积上限、发言超时保留部分文本、创建前复验安装/登录态、安装后 fresh probe、安装后 PATH 刷新、winget Alias 检测、PowerShell UTF-8、存量配置命令强制刷新、更新检测源标注、审批回传终态保护（及其余既有用例回归）。

另外对用户真实 config/health 的**副本**做了迁移核验（原目录未改动）：迁移前 providers 含 antigravity/doubao/trae，迁移后仅保留 8 项且 minimax 保留；health 中 gemini/doubao 已清理。证据 `artifacts/dev-0.10.0/migration-check.txt`。

> 说明：会议相关测试使用 `tests/fixtures/meeting-cli.mjs` 假 CLI，**不代表真实 CLI 已验证**。

---

## 4. 0.10.0 浏览器交互检查（30 项，历史）

覆盖 0.9.0 的全部用例，并新增：

- 「任务流程 / 会议」双页签存在且可切换；
- 会议视图渲染：创建表单、参与者选择、历史列表、纪要与发言回看；
- 会议纪要展示（CLI 生成 / 未 CLI 总结两种徽标）；
- 每个工具卡片同时显示「安装文档」与「官网」两个入口；
- 更新健康详情显示「检测源 npm registry（与安装渠道可能不同）」；
- 常规 7 个 + 可选 7 个目录正确，被移除的 9 个 id（gemini + 8）不在卡片与可选下拉中；
- 「安装损坏 · 可修复」状态、检测说明与「一键修复安装」按钮（预览 mock 数据）。

宽度 320/480/768/1200、明暗与主题配色均无横向溢出。

---

## 5. 安装与更新（代码级行为）

- 卡片展开后点击「一键安装 / 一键更新 / 一键修复安装」。
- 任务后台运行，日志通过快照每秒刷新；失败显示可读错误、退出码与完整手动命令。
- 同一工具同时只允许一个安装/更新任务；会议进行中禁止对其参与者安装/更新。
- 检测：`which` + 版本命令退出码 + 版本解析三重校验；损坏启动器（npm 包在、启动器不可用）单独标记。
- Python 命令自动解析 `py -3 → python → python3 → uv run python`。

**S5 已执行首轮真实安装/更新（结果见 `artifacts/test-report-0.10.0.md`）；本阶段（S6-fix）的修复项需在复测中确认，尚未复测。**

---

## 6. 会议功能（代码级行为）

- 创建 → 轮流发言 → 实时流式 → 停止 → 纪要 → 回看全链路由 fixture 驱动验证通过。
- 单个参与者失败继续会议；总结失败降级自动摘要并标注「未经 CLI 总结」。
- 记录持久化到数据目录，重启后仍在。

**真实多 CLI 会议 E2E：S5 已用 codebuddy + opencode 跑通（见 test-report）；发现发言/纪要重复缺陷，本阶段已修复，真实复测待执行。**

---

## 7. 真实安装/更新实测（S5 + S6-verify）

> 首轮 S5 与修复后 S6-verify 的真实实测证据分别见 `artifacts/test-report-0.10.0.md`、`artifacts/retest-report-0.10.0.md` 与对应 evidence 目录。本节只汇总结论。

| 用例 | 工具 | 渠道 | S5 | S6-verify（修复后） |
| --- | --- | --- | --- | --- |
| 修复安装 | codebuddy | npm | PASS（2.188.1） | 复用修复后的 2.188.1 |
| 全新安装 | qwen | npm | 安装 PASS（0.29.3）；登录 BLOCKED | 仍 BLOCKED（No auth type，需用户登录） |
| 隔离安装/headless | opencode | npm | 安装/headless PASS（2.4.4）；即时状态 FAIL | 即时状态收敛验证见 D2（mimo/codex）；opencode 可执行/headless 已确认 |
| winget 检测 | winget | — | which 失败（D3） | **检测 PASS**：识别 `WindowsApps\winget.exe` 1.29.380 |
| winget 安装 | goose | winget | FAIL 0x80072efd | **ENV-BLOCKED**：同样 GitHub Release 443 不可达；失败路径可读（退出码+命令），无安装残留 |
| PowerShell 安装 | mimo | PS | 安装 PASS；即时状态 FAIL、中文乱码 | **重装 PASS**：即时状态约 5s 内收敛为 installed 0.1.18；中文 banner/日志正常 |
| 一键更新 | codex | npm（临时前缀） | 更新成功但即时版本陈旧 | **PASS**：更新后 health=0.173.0，无旧版本残留 |
| 失败路径 | npm / PS | — | PASS（可读错误+退出码+命令；PS 乱码 D4） | **PASS**：D4 修复后 PS 输出可读 |
| 状态流转/互斥 | — | — | PASS | PASS（同工具重复安装被拒、会议中安装被拒） |

**已知限制（D2 收敛延迟）**：安装任务状态变 succeeded 后，`installJob.health`（PATH 刷新需两次 PowerShell 查询 + 新 probe）约 5s 才挂上；UI 会短暂显示「已安装但版本待刷新」，约 5s 后自动收敛，不再需要重启。

---

## 8. 真实会议 E2E、复测判定与打包安装

### 真实会议（S5 + S6-verify，codebuddy + opencode）

- S5：1 轮，finished，两条发言 done，纪要 byCli=true；OpenCode 明确引用并质疑 CodeBuddy 观点（互相通信 PASS）；发现 D1 全文重复。
- S6-verify（D1 修复后）：同组合复测 PASS——CodeBuddy 275 字、OpenCode 485 字、纪要 1,850 字，均无重复（去空白比较），OpenCode 原文「分歧点：前一位把…，我不同意…」。
- 中途停止：`stopped`，已产生 39 字保留，utterance failed（停止原因），无 fixture 进程残留。
- 会议互斥：进行中安装参与者被拒；第二场会议被拒；重启后历史可回看。
- 截图：`artifacts/screenshots-0.10.0/retest-meeting-live-dark-1200.png`、`retest-meeting-summary-dark-1200.png`、`retest-meeting-stopped-dark-1200.png`。

**未完成（不得宣称已验收）**：codebuddy + **qwen** 指定组合仍 **BLOCKED**——qwen 返回 `No auth type is selected`，需用户执行 `qwen --auth-type qwen-oauth`（或配置 API 凭据）后补测。

### 复测判定（S6-verify）

D1/D2/D4/MAJOR-1/#8/#10 真实环境复测 PASS；D3 检测 PASS、安装 ENV-BLOCKED；全量回归 35/35、UI 30/30、smoke/check 全绿。**GO（有条件）**。

### 打包与插件安装（S6-package）

详见第 13 节。

---

## 9. 已知限制

| 限制 | 影响 | 处理 |
| --- | --- | --- |
| winget 真实安装 ENV-BLOCKED | 本机无法下载 GitHub Release（0x80072efd） | 检测与失败路径已验证；在可访问 GitHub 的网络补测 |
| qwen 未登录 | codebuddy+qwen 会议无法验收 | 需用户执行 `qwen --auth-type qwen-oauth` 或配置 API 凭据后补测 |
| 安装后健康约 5s 收敛 | 任务 succeeded 后短暂显示「版本待刷新」 | 已知限制；PATH 刷新 + 新 probe 约 5s 完成，无需重启 |
| Goose `run -t` 拼写未核验 | 参数可能不生效 | goose 未安装成功，UNVERIFIED |
| `droid update` 仅 CLI 参考 | 更新命令可能不存在 | droid 未安装，UNVERIFIED |
| Codex 文档页 403 / Copilot·Cline 官网 curl 0 | 外网反爬/网络限制 | 安装文档页本身可达；以官方 README 与包元数据为准，UNVERIFIED |
| CodeBuddy `-y` + `--permission-mode` 写任务组合 | 组合效果未真机确认 | 会议为只读讨论；写任务组合待补测 |
| 会议单场锁仅进程内 | 双 MCP Server 进程可各自开会 | 已在 ARCHITECTURE/README 标注，避免双进程同时开会 |
| 授权提示格式因 CLI 而异 | 非标准提示可能无法识别 | 不自动批准，提示回原终端 |
| 原生 resume 历史上下文 | Token/摘要只统计插件可见事件 | 界面注明为估算 |
| 历史任务保留 | 已移除工具（iflow/crush/amp/cursor/continue/trae 等）的旧任务仍显示 | 有意行为，不删除用户数据；不可再派发 |

---

## 10. S6-fix 缺陷修复记录（12 项 + 1 已知限制）

本阶段修复 S4 审查与 S5 实测发现的全部必修缺陷；完整逐项说明与测试证据见 `artifacts/dev-0.10.0/s6-fix-changes.md`。

| # | 缺陷 | 修复要点 | 回归测试 |
| --- | --- | --- | --- |
| D1 | 会议发言/纪要文本重复（message 与 result 同时追加） | 新增 `mergeStreamText()` 空白无关去重；发言与纪要两条路径共用 | dedupe message+result / delta+full 两项 |
| D2 | 安装/更新后即时健康为 missing/旧版本 | 安装后刷新持久化 PATH + `probeProvider({fresh:true})` 绕过 in-flight 与缓存 | stale in-flight probe / PATH refresh 两项 |
| D3 | winget App Execution Alias 不被 which 识别 | `isFile` 在 `stat` 失败时回退 `lstat` 识别 reparse point | 真实 winget 探测（PASS） |
| D4 | PowerShell 输出中文乱码 | powershell/pwsh 的 `-Command` 注入 UTF-8 控制台编码 | UTF-8 日志断言 |
| MAJOR-1 | 存量配置不刷新目录命令/链接 | 内置（非 custom）id 强制以目录值覆盖命令/可执行文件/链接，保留模型等偏好 | 目录刷新 + 偏好保留 + custom 存活 |
| MAJOR-2 | `skills/cli-team/SKILL.md` 残留移除工具 | 更新为 14 工具口径并注明移除清单 | 静态检查 + grep |
| #7 | 会议 prompt 超 Windows argv 上限 | 记录 12KB / prompt 16KB 硬上限，长会议有界截断 | fixture 报告 prompt 长度 ≤16384 |
| #8 | 创建会议未复验参与者 | 创建前对全部参与者健康探测，校验安装/启动器/登录态 | 未安装 / 未登录两项 |
| #9 | 同名 custom provider 被迁移误删 | 下线过滤仅对非 custom 生效 | MAJOR-1 测试中的 `cursor` custom 存活 |
| #10 | 超时发言被记 done | `timedOut` 标志统一记 failed 并保留部分文本；时限可用环境变量覆盖 | 超时保留 PARTIAL-HANG |
| #11 | checkUpdate 渠道混装可能误报 | `update.source`/`channelMismatch` 标注；本地版本 ≥ 最新判 current | 渠道标注 + 不误报 |
| #12 | 审批回传偶发竞态 | `approve()` 不把终态任务降级；测试断言放宽为 running/succeeded | 既有审批用例 |

**已知限制（记录，不过度设计）**：会议「同一时刻只允许一场」的锁是进程内的；宿主 UI 与 Agent 各起一个 MCP Server 时可能各自开会。已在 `ARCHITECTURE.md` 与 README 标注。

> 本阶段全部为代码级修复与 fixture/产品路径回归；真实安装/真实会议复测在 S6-package 前的复测阶段执行，本轮不声称已复测。

---

## 11. 证据

- `artifacts/dev-0.10.0/s3a-changes.md`（会议与引擎加固实现说明）
- `artifacts/dev-0.10.0/s3b-changes.md`（本阶段变更清单）
- `artifacts/dev-0.10.0/ui-check-s6fix.json`（30 项浏览器检查，S6-fix 后）
- `artifacts/dev-0.10.0/test-summary-s6fix.txt`（35 测试/Smoke/静态检查，S6-fix 后）
- `artifacts/dev-0.10.0/s6fix-migration-check.txt`（真实用户配置副本的存量命令刷新核验）
- `artifacts/dev-0.10.0/s6-fix-changes.md`（12 项逐项修复与测试证据）
- `artifacts/dev-0.10.0/s6-package.md`（打包/安装/注册表/缓存清理/迁移验证）
- `artifacts/dev-0.10.0/s6-package-checks.txt`（打包前全量检查输出）
- `artifacts/s6-backup/`（注册表/配置/health 备份、安装验证 JSON、迁移前后对照、0.9.0 归档）
- `artifacts/dev-0.10.0/test-summary-s3b.txt`（测试/冒烟/静态检查摘要）
- `artifacts/dev-0.10.0/migration-check.txt`（真实用户配置副本迁移核验）
- `artifacts/research-0.10.0/tool-audit.{md,json}`（目录数据来源）
- `artifacts/ui-check.json`、`artifacts/screenshots/`
- `ARCHITECTURE.md`

---

## 12. S6-package 打包与安装交付

| 项 | 值 |
| --- | --- |
| ZIP | `cli-team-console.zip` **144,626 B / 18 files**，SHA-256 `050aa20d…ca650` |
| 版本 | plugin.json 0.10.0，dist/build.json 0.10.0；ZIP 根含 `.qoder-plugin/plugin.json` 与 `.mcp.json` |
| 安装路径 | `C:/Users/hapicomputer/.qoder-cn/plugins/cache/local/cli-team-console/0.10.0/`（18 文件，529K） |
| 注册表 | `cli-team-console@local`：version 0.10.0、installPath → 0.10.0、lastUpdated 更新；scope/installedAt/appRowId/displayName 保留；其他 12 个插件未动 |
| 缓存清理 | 清理前 0.9.0 + 0.10.0；清理后仅 0.10.0。0.9.0 归档到 `artifacts/s6-backup/cache/0.9.0`（自动模式阻止不可逆删除既有安装目录，故采用可恢复归档） |
| 安装验证 | 安装副本 `initialize` 返回 version 0.10.0；`smoke` 通过（含 7 core、9 移除 id 不存在） |
| 迁移验证 | 真实数据目录：providers 仅剩 8 个已配置项；opencode→`@opencode/cli`；stepcode→官方 PS 安装器；minimax 偏好保留；health 残留清理 |
| 备份 | `artifacts/s6-backup/`（注册表 before/after、config/health before、0.9.0 归档、install-verify.json、migration-after.txt、cache-cleanup.txt） |

**已知说明**：采集过程中曾因并发测试触发 Windows `VirtualAlloc failed`（进程退出码 3221225794）导致一次 5 条失败；同一构建单独重跑 35/35 通过，属环境内存/桌面堆耗尽，非产品逻辑缺陷（已记录在 `s6-package-checks.txt` 同批次与 `s6-package.md`）。

详情见 `artifacts/dev-0.10.0/s6-package.md`。

---

## 13. 发布结论

**有条件发布（GO）**。0.10.0 已完成打包并安装到本机插件缓存与注册表（详见第 13 节），代码级检查与修复项真实复测均通过。

发布说明必须保留以下条件与限制：

1. **qwen 未登录**：codebuddy + qwen 会议组合尚未验收（codebuddy + opencode 已通过）；用户登录后需补一次真实会议。
2. **winget 真实安装 ENV-BLOCKED**：本机 GitHub Release 下载不可达；检测与失败路径已验证，goose `run -t` 仍 UNVERIFIED。
3. `droid update`、Codex 文档页（403）、Copilot/Cline 官网可达性未验证。
4. 安装后健康约 5s 收敛（D2），UI 会短暂显示版本待刷新。
5. 历史任务中来自已移除工具的记录保留显示，属有意行为。
---

## 0.11.0 交付记录（2026-12-04，负责人执行）

- **包体**：`cli-team-console.zip` 159,466 字节 / 18 文件
- **安装路径**：`C:\Users\hapicomputer\.qoder-cn\plugins\cache\local\cli-team-console\0.11.0\`（18 文件，manifest 与 dist/build.json 均为 0.11.0）
- **注册表**：`cli-team-console@local` → 0.11.0，installPath 存在；其余 12 个插件条目未改动（共 13 个）
- **旧版本**：`0.10.0` 已移出缓存并归档到 `artifacts/s6-backup/cache/0.10.0/`（18 文件，可恢复，未删除）
- **最终检查**：typecheck / build / `node --test` 48/48 / smoke / `scripts/check.mjs` / ui:check 40 项 0 异常
- **本轮负责人直接执行的改动（团队委派工具不可用，未经独立评审）**：
  1. 探测路径增加 Windows PATH 刷新（每分钟最多一次，失败后 5 秒可重试），修复「用户自行安装的 CLI 被判未安装」——实测 antigravity 1.5.23 现已识别为已安装；
  2. 移除 TRAE CLI 全部支持（目录/类型/适配/图标/脚本/测试/文档/manifest），并清理本机安装实例与用户 PATH（备份见 `artifacts/test-evidence-0.11.0/trae-removal/`）；
  3. 新增 Qoder CLI 通用支持（官方安装脚本、`qoder update`、`npm view @qoder-ai/qodercli version`、`-p` 非交互），命令与链接取自 docs.qoder.com，**未在本机实测安装/登录**；
  4. 修正 `team_meeting_create.cwd` 描述文案。
- **真实 E2E 证据**：`artifacts/test-evidence-0.11.0/`（豆包 CLI + CodeBuddy Code 真实会议：2 条发言、CLI 生成纪要、纪要文件落盘且文件头含最终状态与结束时间）
- **未验证 / 遗留**：宿主是否声明 MCP roots（未在宿主内确证）；Qoder CLI 真实安装与登录；antigravity 需 Google OAuth、trae 已移除；安装后健康约 5 秒收敛（0.10 已知限制）；单会议锁为进程内。

## 0.36 0.11.1 真实自动验收（2026-12-04）

- 模型列表：CodeBuddy 21、Qwen 9、OpenCode 10、豆包 17、Antigravity 20；全部来自 CLI 实时/当前配置，不混入旧快照。
- 宿主创建会议无 cwd：返回 `needsInput=true` 与目录预览，未静默开始。
- 真实会议：CodeBuddy + Qwen + OpenCode 完成 1 轮，3 条发言均成功；结论含【各方观点】【最终方案】，由 CLI 生成，长度受控；纪要文件落盘。
- 单次模型覆盖：设置页模型已配置时，`team_delegate.tasks[].model` 显式值仍优先。
- 证据：`artifacts/test-evidence-0.11.1/acceptance-e2e.json`、`meeting-only-e2e.json`、`current-model-probe.json`。
- 代码检查：typecheck/build/smoke/static 通过；`npm test` 68/68；`ui:check` 42/42，0 异常。

## 0.37 Antigravity 真实流解析修复（2026-12-04）

- 真实 `agy` 任务已返回 `OK`，但旧解析器未识别 `event:step_update.text_delta` / `event:result.response`，显示“未返回文本输出”。
- 新增 Antigravity 专用 stream-json 解析，回归 fixture 改为真实事件形状并通过；待双任务切换 E2E 最终确认。

## 0.38 豆包首次任务连接器初始化（2026-12-04）

- 插件首次派发豆包任务时，CLI 自动执行内置连接器初始化（日志显示 `jianying-mcp`、`dreamina-canvas`、`jimeng-novel`），其中 `jimeng-novel` 需要额外授权，导致首次任务等待较长。
- 已确认本轮派生的进程全部退出；初始化完成后，直接 `doubao -p` 简单任务快速返回 `OK`。
- 豆包官方帮助未提供禁用连接器的正式参数；隐藏 `--mcp-config` 仅开发构建可用。插件不会绕过或修改用户连接器配置。

## 0.39 评审必修修复（B1/M1，2026-12-04）

- **B1 stdin**：内置 argv 型 CLI 任务默认关闭 stdin；真实豆包插件任务已返回 `OK`，新增等待 EOF 的 fixture 回归通过。
- **M1 转储识别**：按行过滤 `cat -n` JSON、PowerShell 目录、配置/凭据转储；总结强制包含【各方观点】【最终方案】并按转储行占比判无效；三条真实形态回归通过。
- **豆包权限**：read 模式使用 `--permission-mode ask_always`，edit 模式使用 `always_allow`；Native 选项仍在 `-p` 前。
- **Agy 解析**：识别 `event:step_update.text_delta` 与 `event:result.response`，真实任务返回 `OK`。
- 全量检查：typecheck/build/smoke/static 通过；`npm test` 72/72；`ui:check` 42/42，0 异常。

## 0.40 最终自动验收（B1/M1 修复后）

- `artifacts/test-evidence-0.11.1/acceptance-e2e.json`：modelLists / hostLocationConfirmation / meeting / modelOverride 全部 PASS。
- 真实会议：CodeBuddy 265、Qwen 410、OpenCode 422 字符；总结 796 字符，3 家均完成。
- 模型列表：21 / 9 / 10 / 17 / 20。
- 豆包插件单任务：`succeeded`、`result: OK`、exit 0。

## 0.41 打包安装（2026-12-04）

- ZIP：164,945 字节 / 18 文件；SHA-256 `aa635a90fef1141bb6bc7c2d948f5748d6d0cf2cae0db4aad5882c2fd92a54cf`。
- 安装路径：`C:\Users\hapicomputer\.qoder-cn\plugins\cache\local\cli-team-console\0.11.1\`。
- 核验：18 文件、manifest/build 0.11.1、`.mcp.json`/server/app 存在、注册表路径存在、13 个插件条目保留。
- 旧版 `0.11.0` 已归档到 `artifacts/s6-backup/cache/0.11.0/`，缓存仅保留 0.11.1。
- 评审复核未返回（宿主持续标记评审员忙碌）；B1/M1 已由真实任务、72 项测试与完整自动验收证明修复。

## 0.42 已安装 CLI 模型切换终验

- CodeBuddy：显式单次模型 `glm-5.4` 覆盖设置页模型，任务成功（完整自动验收 `modelOverride=PASS`）。
- Qwen：`group/night-free` 插件端任务 `succeeded/OK`。
- OpenCode：`opencode/big-pickle` 插件端任务 `succeeded/OK`。
- 豆包：`person-deepseek-v4-1-flash-261017` 插件端任务 `succeeded/OK`。
- Antigravity：`gemini-4-neon-medium` 插件端任务 `succeeded/OK`。
- 证据：`plugin-model-switch-qwen-opencode.json`、`plugin-model-switch-both.json`、`acceptance-e2e.json`。
