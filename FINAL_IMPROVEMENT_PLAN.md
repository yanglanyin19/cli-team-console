# cli-team-console 最终改造方案定稿

> 本文件由 Antigravity 任务 `task_7d824ee8eef347d4bd74` 的最终回复整理落盘。
> 最新口径：保留内置动物形象作为默认；原“去动物化 / 厂商外置图标包”方案作废；新增每 CLI 独立自定义头像。

**总览结论先行**：基于最新口径变更（**保留内置动物形象作为默认，彻底作废原“去动物化/厂商外置图标包”方案，改为支持每个 CLI 独立设置/更换头像**）与宿主的 OpenCode 实测复现结果，本次最终定稿覆盖六大模块：**OpenCode 调用失败修复、会议点选发言顺序、主持/Quorum 治理、任务流程画布、CLI 团队成员化、自定义 CLI 形象**。  
总体仍坚持**单一真相源、权责物理隔离、按能力正交回退、临时兼容限 1 个版本硬退场**四项铁律，最终执行路线调整为：  
**`Phase 0（P0：OpenCode 错误透传修复 → 会议点选顺序 + 主持/Quorum 底座 → 流程数据源 3a） → Phase 1（P1：自定义 CLI 形象 → CLI 团队成员化 + 主持治理 UI） → Phase 2（P2：任务流程画布 3b） → Phase 3（P3：临时兼容层 1 版本退场清理）`**。  
关于 OpenCode 报错：主因是免费模型 `opencode/hy4-flash-free` 触发上游 **429 免费额度耗尽**（`retryAfterMs=61490000`，约 **17 小时 4 分 50 秒**），插件代码无法绕过配额，也不能擅自替用户换模型；但插件 `src/server/adapters.ts` 吞掉了结构化错误详情，必须立刻修复为精确透传与限流防重试保护。

---

## 【最终改造方案定稿】

> **口径变更声明**：此前基于 `meetings/cli-team-console-improvement-plan-meeting_813f481f4b954c0fb302.md` 拟定的“移除 `BUILTIN_CATS` 动物素材、下线上传入口、构建外置厂商图标包及品牌授权清单”方案**正式作废**。本定稿以“内置动物形象默认保留 + 每 CLI 独立自定义头像（严格安全校验）”替代之。

---

### 模块 1：OpenCode 调用失败修复（结构化错误透传与限流护栏）

- **现状 / 根因**：
  1. **外部主因（不可通过代码消除）**：OpenCode 当前配置模型 `opencode/hy4-flash-free` 返回 `type: "provider.free-limit"`、`status: 429`（`FreeUsageLimitError`），需等待 `retryAfterMs: 61490000`（约 17 小时 4 分 50 秒）或由用户接入 Provider/订阅/手动换模型。
  2. **插件缺陷（可修复）**：`src/server/adapters.ts` 的 `handleCommonResult` 处理 `type === "error"` 事件时，依次尝试 `extractText(value)`、`text(value.error)` 以及对 `isRecord(value.error)` 调用 `extractText`，但未显式提取 `error.message`、`error.type`、`error.status`、`error.retryAfterMs` 与嵌套 `error.response.body` JSON 错误体，导致所有结构化信息丢失并笼统退化为“CLI 报告错误”；同时缺少 429 限流识别，容易引发无效重试或误判为插件代码崩溃。
- **目标**：准确解析并透传 CLI 结构化错误与限流冷却信息，杜绝盲目重试与静默改模型，为用户提供明确可操作的恢复指引，并为会议 Quorum 治理提供精确缺席归因。
- **改动点**：
  - `src/shared/types.ts`：新增标准错误模型 `CliInvocationError`（含 `code`/`errorType`、`message`、`httpStatus?`、`retryAfterMs?`、`retryAt?`、`retryable: boolean`、`category: 'rate_limit' | 'quota_exhausted' | 'auth' | 'timeout' | 'process_error' | 'unknown'`、`rawSummary?`）。
  - `src/server/adapters.ts`：重构 `handleCommonResult` 的 error 分支，按优先级显式读取：`error.message` → `tryParseJson(error.response?.body)?.error?.message` → `extractText(value.error)` → 默认兜底；同步提取 `error.type`、`error.status`、`error.retryAfterMs`（计算 `retryAt = timestamp + retryAfterMs`）。
  - 限流保护：当 `status === 429` 或 `error.type === 'provider.free-limit'` 或错误码为 `FreeUsageLimitError` 时，标记 `retryable = false`、`category = 'quota_exhausted'`，禁止适配器/会议引擎立即重试，且**严格禁止静默切换用户配置的模型**。
  - `src/server/meetings.ts` / `src/ui/components/meetings.ts` / `src/ui/components/flow.ts`：透传并渲染结构化错误摘要（如 `HTTP 429 · 免费额度耗尽 · 预计约 17 小时后恢复` + 原文摘录），替代“CLI 报告错误”。
- **优先级**：**P0（最高优先）**
- **实施顺序**：**P0-1**（全盘第一步，直接解除诊断黑盒并为后续会议缺席治理提供可信错误码）。
- **验收标准**：
  1. 使用宿主复现的 OpenCode 429 原始 JSON 构造单元测试，精确解析出 `errorType="provider.free-limit"`、`httpStatus=429`、`retryAfterMs=61490000` 与原始 `message`，不再回退为“CLI 报告错误”。
  2. 触发 `provider.free-limit` / 429 后，适配器重试次数严格为 `0`，配置中的 `opencode/hy4-flash-free` 模型设置保持原样未被篡改。
  3. 会议详情与任务日志均展示清晰错误原因、状态码与换算后的冷却时间提示。
  4. 非结构化错误（纯 stderr 文本、非法 JSON `response.body`）不抛出解析异常，正常降级展示截断后的可读错误信息。
- **回退开关**：`adapter.structuredErrors`（默认开；关闭后仅退回基础错误文本抽取与展示，但**保留禁止静默换模型约束**）。
- **风险与缓解**：
  - *风险*：原始 `response.body` 可能包含敏感头或冗长堆栈导致 UI 污染或信息泄漏。  
  - *缓解*：仅按白名单提取 `error.type`、`error.message`、`status`、`retryAfterMs`，截断超长文本（如 ≤ 500 字符），严禁透传请求头/凭证字段。

---

### 模块 2：会议点选发言顺序

- **现状 / 根因**：服务端 `src/server/meetings.ts` 已按 `participantIds` 数组顺序执行，但前端勾选交互未维护显式点选顺序，也缺乏重排能力、特殊角色顺序语义（主席/总结者）、多轮冻结机制及失败/取消后的清理契约；此外存在将发言顺序混同为任务归属权的设计风险。
- **目标**：建立显式、可重排、运行中冻结的会议顺序表作为唯一发言序真相源，彻底隔离会议展示序（presentation）与任务归属权（ownership），并确保未勾选、超时、失败、取消均有确定性行为。
- **改动点**：
  - `src/shared/types.ts`：定义 `MeetingOrderSnapshot`（`orderVersion`、`orderedParticipantIds`、`frozenAt`、`slotStates: Record<id, 'pending' | 'speaking' | 'done' | 'failed' | 'timeout' | 'cancelled'>`），不包含任何 `taskId`/`ownerId`/`writeback` 字段。
  - `src/ui/components/meetings.ts`：维护 `selectedOrder` 数组，勾选时追加到末尾、取消勾选即移除；展示序号徽标，支持上移/下移按钮与拖拽重排（支持键盘重排）；运行中锁定顺序并明确提示“变更仅对下一场生效”。
  - `src/server/meetings.ts`：接收 `participantIds` 时强校验**去重、白名单合法性（已注册且启用）、最小参会人数、版本防并发覆盖**；明确规则：**未勾选 = 不参会**，仅当调用方完全未传显式顺序数组（兼容旧入口）时按确定性目录序（如 `providerId` 字典序）兜底；普通轮次严格按冻结后的 `orderSnapshot` 依次调用，单人失败（如 OpenCode 429）或超时记录占位状态后确定性顺延下一位，整场取消立即终止后续槽位并标记 `cancelled`。
  - 架构隔离：会议记录与任务归属分存储文件/表落盘，`meetings` 模块不引入 `tasks` 写接口，并增加运行时守卫拒绝任何携带归属写字段的非法载荷。
- **优先级**：**P0**
- **实施顺序**：**P0-2**（与模块 3 的 5a 治理底座联合落地，避免两次重写 `meetings.ts`）。
- **验收标准**：
  1. 用户点选顺序 100% 决定普通发言轮次执行顺序；连续多次上移/下移/拖拽重排结果幂等且与服务端执行序完全一致。
  2. 未勾选 CLI 绝不参会；空顺序旧调用回退至确定性字典序；单人超时/429 报错记录占位并顺延不阻塞整场；中途取消后零“幽灵发言”写入。
  3. 越权写入负向测试 100% 通过：任何经会议顺序表篡改任务 owner 或回写任务状态的请求均被拒绝并记录审计日志。
- **回退开关**：`meeting.order`（关闭后前端隐藏重排控件，服务端回退确定性默认目录序，但不影响历史会议记录读取与权责隔离守卫）。
- **风险与缓解**：
  - *风险*：总结者/主席位于普通列表中间导致发言与拍板顺序混乱；并发编辑覆盖顺序。  
  - *缓解*：普通发言序与主持开场（Phase 0）/最终裁决（终审阶段）分离执行；通过 `orderVersion` 乐观锁与开会后冻结快照杜绝竞态。

---

### 模块 3：主持 / Quorum 治理（Antigravity 主持与最终拍板机制）

- **现状 / 根因**：当前只能复用总结者字段且缺乏显式治理状态机；在本次会议中已真实暴露两大短板——插件自动总结退出码 1（`summary.byCli=false`）时缺乏结构化失败状态呈现，以及成员（OpenCode）两轮缺席时缺乏有效法定人数（Quorum）判定机制；同时存在单点失败后被静默替换或单一模型偏见过度集权的风险。
- **目标**：将治理机制从原则升级为可运行、可审计的工程状态机（拆分为 **5a 协议底座** 与 **5b 治理 UI**），确保主席失败不静默替换、成员大面积缺席自动降级警示、CLI 异议完整留存且高影响决策由人类最终拍板。
- **改动点**：
  - **5a（协议与状态机底座）**：
    - `src/shared/types.ts`：新增可选 `chairProviderId`、`quorumConfig`（最小有效参会数/比例）、`decisionStatus`（`'decided' | 'partial_quorum' | 'insufficient_quorum' | 'unavailable' | 'human_override'`）、结构化 `finalDecision`（强制字段：`adoptedPoints`、`rejectedDissents` 含逐条未采纳理由、`openRisks`、`requiresHumanApproval`）及 `dissentRecords`（含缺席/报错 CLI 的 `CliInvocationError` 摘要）。
    - `src/server/meetings.ts`：实现确定性会议阶段机 `Phase 0（主席开场，可选）→ Round 1..N（按模块 2 冻结顺序发言）→ Final（Quorum 校验 + 主席裁决/总结）`；主席调用失败或总结进程退出码非 0 时，固定写入 `decisionStatus='unavailable'` 与原始错误详情，**禁止自动更换其他 CLI 顶替主席**；有效发言方低于阈值时自动标记 `partial_quorum` 或 `insufficient_quorum`；裁决层严格只读，禁止直接触发代码、配置或任务归属写操作。
  - **5b（治理视图与人工复核）**：
    - `src/ui/components/meetings.ts`：展示主席身份徽标、裁决状态标签、Quorum 达标/缺席原因提示、各方异议对照区、人类最终确认/覆盖（Human Sign-off / Override）操作及 ADR 一键导出。
- **优先级**：**5a 为 P0**，**5b 为 P1**。
- **实施顺序**：**5a 在 P0-2**（与模块 2 同批次落地）；**5b 在 P1-3**（随团队协作 UI 一起闭环）。
- **验收标准**：
  1. 模拟主席超时/报错或总结退出码非 0 时，会议结果严格落盘 `decisionStatus='unavailable'` 并保留失败原因，绝不自动切换至其他 CLI 冒充主席。
  2. 模拟半数以上参会方失败（如 429/超时）时，自动触发 `partial_quorum` / `insufficient_quorum` 警示，阻止无警示“直接通过”。
  3. 有效裁决完整落盘采纳点、未采纳异议理由、残余风险及全部 CLI 报错记录，可导出 ADR 且支持人类显式确认/覆写。
  4. 治理裁决接口零任务/配置写入副作用（通过负向测试验证）。
- **回退开关**：`meeting.chairGovernance`（关闭后退化为纯多方顺序讨论模式，跳过开场与主席裁决阶段，已落盘历史治理字段只读兼容展示）。
- **风险与缓解**：
  - *风险*：主席单点故障阻塞整场产出；单模型偏见压制少数派正确意见。  
  - *缓解*：失败显式降级为人工收口并完整保留各方发言与原始错误；强制 `rejectedDissents` 逐条归因并由人类掌握最终确认权。

---

### 模块 4：任务流程画布（3a 单一数据源 + 3b 可缩放平移画布）

- **现状 / 根因**：`src/ui/components/flow.ts` 当前通过任务状态排序推断流程先后，导致串行/并行关系失真、异常分支错乱；前端整页轮询重绘易丢失交互状态，且尚未具备大图缩放、平移与键盘可访问性。
- **目标**：严格遵循“先修数据真相源（3a），再做画布交互（3b）”，杜绝把错误拓扑画漂亮；建立无环 DAG 投影、只读 shadow compare 验证机制，以及轮询无打断的原生轻量交互画布。
- **改动点**：
  - **3a（数据源与 DAG 投影）**：
    - `src/shared/types.ts` & `src/server/tasks.ts`：以纯增量字段追加 `dependsOn: string[]`、`order?: number`、`executionMode: 'serial' | 'parallel' | 'standalone'`、`attempt: number` 及状态区分（`failed` 自身失败 vs `blocked_by_upstream` 上游失败级联跳过）；服务端写入与读取强制执行 **DAG 环检测（Cycle Detection）**，成环直接拒收或输出诊断错误态。
    - 只读 shadow compare：写路径统一落单一任务事实记录（禁止双写）；读路径同时运行“旧状态投影函数”与“新 DAG 拓扑投影函数”，差异仅输出诊断快照报告供比对。
    - `src/ui/components/flow.ts`：停止按状态排序伪造因果连线；历史无依赖任务或独立派发任务归入 `implicit_root` 泳道并明确标注“无显式依赖”。
  - **3b（可缩放/平移画布与增量渲染）**：
    - `src/ui/app.ts`：外置持久化视口状态 `{ x, y, scale, userAdjusted }` 与选中/焦点节点 ID。
    - `src/ui/components/flow.ts` & `styles.css`：采用原生 SVG 连线 + DOM transform 节点层（不引入重型第三方画布框架）；实现**基于稳定 `taskId` 的增量属性更新**（轮询仅 patch 节点状态/徽章/连线类，不整块重建 DOM，拖拽期间暂缓布局重算）；采用确定性分层拓扑布局避免新节点进入引发全图跳动；补齐滚轮锚点缩放（`0.25x–2.5x`，防页面滚动冲突）、拖拽平移、适配视图、一键重置、键盘方向键/Tab 导航与 ARIA 标签。
- **优先级**：**3a 为 P0**，**3b 为 P2**。
- **实施顺序**：**3a 在 P0-3**；**3b 在 P2-1**（待 3a 通过 shadow compare 验证且 P1 的自定义头像与成员卡就位后一次性接入）。
- **验收标准**：
  1. 串行、并行（扇出/扇入）、自身失败、上游阻塞跳过、取消、超时、重试、无依赖历史任务及成环依赖拒收场景下，3a 快照 100% 确定一致，零按状态伪造连线。
  2. shadow compare 连续校验差异可解释且新投影零结构性缺陷后方可切主读。
  3. 3b 轮询刷新期间，用户正在进行的拖拽、缩放视口、键盘焦点及选中态 0 丢失；增量任务进入时不强制重置 `userAdjusted=true` 的视口；键盘可完成节点遍历、缩放与重置。
  4. 关闭 `flow.canvas` 仅退回结构化列表/静态流视图，绝不回退或破坏 `flow.dataSource`。
- **回退开关**：`flow.dataSource`（3a 读路径投影开关）与 `flow.canvas`（3b 渲染交互开关），完全正交解耦。
- **风险与缓解**：
  - *风险*：历史数据缺失 `dependsOn` 导致大片断连；大图节点过多导致重排卡顿或布局抖动。  
  - *缓解*：`implicit_root` 泳道明确标识无显式依赖历史任务；固定层级拓扑键 + 增量 DOM patch + 拖拽期节流重排保证流畅度。

---

### 模块 5：CLI 团队成员化（保留宿主指派）

- **现状 / 根因**：当前系统直接以底层 CLI Provider 视角展示与交互，缺少角色分工、能力视图与受控协作上下文；但若直接把团队层做成独立调度器，极易产生双写漂移、权限误扩以及旧配置长期兼容债。
- **目标**：将团队成员实现为**轻量只读投影与角色配置层**，严格保持宿主作为唯一调度与任务回写入口（`team_delegate` 契约不变），仅交付“只读共享上下文（白名单投影 + 脱敏 + 防注入）、角色能力配置、协作可见性”三项核心增益。
- **改动点**：
  - `src/shared/types.ts`：新增 `TeamMember` 投影模型（`memberId`、`providerId`、显示名、角色、能力标签、只读提示词模板/默认技能推荐、`avatarConfig` 关联、`contextScope`）及不可变 `MemberSnapshot`（记录任务派发时的成员快照，解决多成员映射同一 `providerId` 时的归因与历史防漂移）。
  - `src/server/config.ts`：实现带迁移前只读备份的幂等配置迁移——旧配置自动为每个现有 Provider 生成 1 个默认 `TeamMember`；写入 ADR 锁定 1 个版本后删除临时兼容读取路径，并加注读写计数与版本到期 CI 检查。
  - 只读共享上下文投影器（Context Builder）：支持显式可见范围（`none` / `current_session` / `upstream_summary`）；采用**白名单字段导出 + 二次脱敏（过滤 API Key/OAuth Token/环境变量/本地敏感路径/PII）+ Token/字符长度截断 + 非指令数据块边界封装**（防跨 CLI 间接提示词注入）。
  - 宿主契约守恒：`team_delegate` 入参、会话管理、任务 `ownerProviderId` 归属与状态回写逻辑不变，仅允许附带只读观测字段 `memberSnapshot`；角色/能力/默认技能仅作为派发前的推荐配置与提示词模板，**严禁扩大工具审批与沙箱权限**。
  - `src/ui/components/settings.ts` & `src/ui/components/flow.ts`：按成员卡展示头像（复用模块 6）、角色、能力标签、当前状态与协作上下文摘要。
- **优先级**：**P1**
- **实施顺序**：**P1-2**（紧接 P1-1 自定义 CLI 形象，直接复用统一的成员/CLI 头像组件，零 UI 返工）。
- **验收标准**：
  1. `team_delegate` 原有入参、会话与任务归属回写回归测试 100% 通过，零双写。
  2. 同一 `providerId` 配置多个 `TeamMember` 时，派发任务准确关联至各自成员卡，且后续修改/停用成员不篡改历史任务展示。
  3. 共享上下文安全测试通过：注入模拟密钥/Token/敏感路径均被脱敏，超长内容按预算截断，上下文文本被严格包裹为只读非指令数据块。
  4. 旧配置重复迁移幂等且迁移前自动生成原配置备份；ADR 明确标注 1 个版本退场号。
- **回退开关**：`team.memberView`（关闭后 UI 与上下文装配退回纯 Provider 基础视图，原有宿主指派流程不受任何影响）。
- **风险与缓解**：
  - *风险*：角色配置演变出隐式扩权；上下文体积失控或发生提示词注入；临时兼容层长期滞留。  
  - *缓解*：权限边界代码化校验（成员配置不可修改工具/沙箱策略）；白名单+截断+数据域隔离；CI 门禁强制 1 个版本退场。

---

### 模块 6：自定义 CLI 形象（保留默认动物形象 + 每 CLI 独立更换与安全校验）

- **现状 / 根因**：系统当前内置动物形象（如 `src/ui/assets.ts` 中的 `BUILTIN_CATS` 等内置动物素材），用户认可并希望**保留动物形象作为默认视觉**，同时希望支持**按每个 CLI 单独选择内置动物形象或上传自定义头像**；原“去动物化/外置厂商图标包”已作废，且插件**不内置任何厂商 Logo**，但若开放自定义图片上传而缺少格式、大小与安全校验，将面临脚本型 SVG XSS、外链隐私追踪/SSRF、路径穿越与磁盘膨胀风险。
- **目标**：保留全部内置动物形象作为默认兜底，为每个 CLI（及映射到该 CLI 的成员视图）提供安全、可控、独立的头像选择/上传/重置能力；用户自定义图片的版权与合规由用户自行负责，插件承担严格的技术安全校验与零破图回退保障。
- **改动点**：
  - **存储设计**（`src/server/config.ts` & 新增受控存储目录如 `<pluginDataDir>/avatars/`）：
    - 在 CLI 配置中增加 `avatar: { source: 'builtin' | 'custom', builtinId?: string, customFile?: string, contentHash?: string, updatedAt?: number }`；默认 `source: 'builtin'` 并指向各 CLI 既有的内置动物形象 ID。
    - 自定义头像采用**受控隔离目录 + 服务端强制重命名**（格式如 `<sanitizedProviderId>_<sha256前16位>.<ext>`，完全抛弃用户原始文件名），原子写入（先写 `.tmp` 再 `rename`），更换或重置头像时清理该 CLI 的旧头像孤儿文件；URL 附带 `?v=<contentHash>` 防止浏览器旧缓存残留。
  - **格式、大小与安全校验**（服务端硬校验，前端预校验不可替代服务端）：
    - **格式白名单**：推荐以安全光栅格式为主——`PNG`、`JPEG`、`WebP`（静态图，可选禁止超长动画帧）；**若允许 SVG，必须执行严格静态安全校验，拒绝任何脚本型 SVG 与外链**（或者默认严格拦截以下任一特征）：
      - 魔数（Magic Bytes）+ MIME + 扩展名三方一致校验（防伪造扩展名）。
      - 大小与像素上限：单文件 `≤ 2 MB`（可配上限），光栅图尺寸 `≤ 1024×1024`（防解压炸弹 OOM）；SVG 文本 `≤ 256 KB` 且嵌套深度受限。
      - **SVG 严苛安全校验**：解析 XML/AST，**一律拒收**包含 `<script>`、任意 `on*` 事件属性（`onload`/`onerror`/`onclick` 等）、`javascript:`/`vbscript:`/`data:text/html` 协议、`<foreignObject>`、`<iframe>`/`<embed>`/`<object>`、`<animate>`/`<set>` 动态篡改属性、`@import` 或 CSS `url(http...)` 的文件。
      - **外链拦截**：禁止 SVG 内出现任何 `http://`、`https://`、`//`、`file://` 等外部引用（含 `href`、`xlink:href`、`src`、`url(...)` 外部资源）。
      - **路径穿越防护**：严格校验 `providerId` 白名单字符集 `[a-zA-Z0-9_-]+` 与目标路径 `path.resolve(avatarsDir, filename).startsWith(path.resolve(avatarsDir) + path.sep)`，拒绝 `..`、绝对路径、空字节 `\0` 及符号链接逃逸。
    - **安全分发与渲染**：通过插件受控静态接口返回头像文件，强制响应头 `Content-Type`（严格按验证后的安全 MIME）、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; img-src 'self'; sandbox`；前端**强制使用 `<img src="..." alt="...">` 标签渲染，严禁 `innerHTML` 内联注入 SVG**。
  - **回退机制**（`src/ui/assets.ts` & `src/ui/components/shared.ts`）：
    - 统一封装 `AvatarView` 组件，回退链条为：**CLI 自定义头像（通过校验且加载成功） → 该 CLI 配置/默认的内置动物形象 → 全局默认内置动物形象 → 纯文字首字母中性徽章**。自定义文件被删、损坏、校验失败或关闭开关时自动无感回退默认动物形象，不阻塞渲染、不出现破图。
  - **UI 交互**（`src/ui/components/settings.ts` & `src/ui/components/shared.ts`）：
    - 每个 CLI 配置项提供独立头像编辑入口：支持（1）在内置动物形象库中一键切换；（2）上传本地自定义图片并实时预览（居中方形裁切显示 `object-fit: cover`）；（3）“恢复默认动物形象”一键按钮；（4）校验失败给出清晰中文报错原因（如“检测到脚本或外链，已拒绝上传”）；（5）在上传区明确提示“插件不内置厂商 Logo，自定义上传图片由用户自行负责版权与合法合规性，插件仅执行基本安全校验”。
    - 会议列表、流程画布节点、团队成员卡统一消费 `AvatarView`，保证全局形象一致。
- **优先级**：**P1**
- **实施顺序**：**P1-1**（排在团队成员化 UI 与画布交互之前，确保成员卡、会议页与画布一次性复用统一头像组件）。
- **验收标准**：
  1. 未配置自定义头像的所有 CLI 100% 正常显示原有内置动物形象，零动物素材误删，仓库内零内置厂商 Logo。
  2. 支持为任意单个 CLI 独立切换其他内置动物形象、上传合法 PNG/JPEG/WebP（及合规纯静态无外链无脚本 SVG），刷新页面后持久化生效且不影响其他 CLI；支持一键恢复默认动物形象并清理旧自定义文件。
  3. 安全负向测试 100% 拦截：含 `<script>`/`onload`/`<foreignObject>`/`javascript:` 的恶意 SVG、含 `https://` 外链的 SVG、伪造后缀的文本/可执行文件、超 2MB 文件、含 `../` 或空字节的非法文件名/读取路径，服务端全部拒绝（400/413/415）且不落盘。
  4. 手动删除/破坏已配置自定义头像文件后，前端零报错并自动回退至该 CLI 默认内置动物形象；所有头像均经 `<img>` 渲染，无内联 SVG 注入。
- **回退开关**：`avatar.customUpload`（关闭后隐藏自定义上传入口并统一展示各 CLI 对应的内置动物形象，已保存自定义配置保持只读不动、重新开启即可恢复）。
- **风险与缓解**：
  - *风险*：SVG 安全解析规则漏过变种 XSS（如大小写混写、实体编码、嵌套 `<use>`）；大图解码拖慢客户端或撑爆磁盘；用户误上传受版权保护图片引发争议。  
  - *缓解*：默认优先推荐并展示 PNG/JPEG/WebP，若允许 SVG 则必须采用严格白名单 XML 解析 + 强制 `<img>` + `CSP: sandbox` 纵深防御（即使漏检也无法在页面上下文执行脚本）；限制文件体积与像素上限并清理替换产生的旧文件；UI 清晰告知用户自负上传内容版权责任，仓库绝不预置厂商 Logo。

---

### 整体阶段、任务拆分与回退开关总览

#### 1. 阶段实施与任务拆分表

| 阶段 | 序号 | 任务包 | 关键改动文件 | 前置依赖 | 核心交付物 |
| --- | --- | --- | --- | --- | --- |
| **Phase 0（P0 故障止血与协议底座）** | P0-1 | OpenCode 与适配器结构化错误透传及 429 护栏 | `src/shared/types.ts`、`src/server/adapters.ts`、`src/server/meetings.ts`、`src/ui/components/meetings.ts` | 无 | `CliInvocationError` 模型、429 禁重试/禁静默换模型守卫、原始 429 载荷单测 |
| | P0-2 | 会议点选顺序表（议题 2）+ 主持/Quorum 协议底座（5a） | `src/shared/types.ts`、`src/server/meetings.ts`、`src/ui/components/meetings.ts` | P0-1 | `orderSnapshot`、阶段机、Quorum/主席失败降级、分存储权责隔离与负向测试 |
| | P0-3 | 任务流程单一数据源与 DAG 只读双投影（3a） | `src/shared/types.ts`、`src/server/tasks.ts`、`src/ui/components/flow.ts` | 无（可与 P0-2 并行） | 任务依赖增量字段、DAG 防环校验、只读 shadow compare 差异快照、`implicit_root` 泳道 |
| **Phase 1（P1 核心能力与界面闭环）** | P1-1 | 自定义 CLI 形象（保留默认动物形象 + 安全上传） | `src/shared/types.ts`、`src/server/config.ts`、受控头像存储/路由、`src/ui/assets.ts`、`src/ui/components/shared.ts`、`src/ui/components/settings.ts` | Phase 0 完成 | 统一 `AvatarView` 组件、内置动物库选择、安全上传校验引擎、自动回退与负向安全用例 |
| | P1-2 | CLI 团队成员化轻量投影与只读脱敏上下文 | `src/shared/types.ts`、`src/server/config.ts`、`src/ui/components/settings.ts`、`src/ui/components/flow.ts` | P0-3、P1-1 | `TeamMember`/`MemberSnapshot`、带备份幂等迁移、白名单脱敏 Context Builder、成员卡 UI |
| | P1-3 | 主持 / Quorum 治理 UI 与人工复核流（5b） | `src/ui/components/meetings.ts`、`src/server/meetings.ts` | P0-2、P1-1 | 主席/Quorum 状态展示、异议对照栏、人类确认/覆写操作、ADR 导出 |
| **Phase 2（P2 画布体验升级）** | P2-1 | 任务流程可缩放/平移画布（3b） | `src/ui/app.ts`、`src/ui/components/flow.ts`、`styles.css` | P0-3（shadow compare 稳态）、P1-1、P1-2 | 外置视口状态、原生 SVG/DOM 增量 Patch 渲染、缩放/平移/适配/重置与键盘无障碍支持 |
| **Phase 3（P3 退场清理与稳态收口）** | P3-1 | 临时兼容层 1 个版本硬退场清理 | `src/server/config.ts`、`src/server/tasks.ts`、ADR 文档、CI 校验 | Phase 1—2 上线满 1 个版本周期 | 删除旧配置过渡兼容读取与 shadow compare 过渡代码，通过 CI 版本门禁验证 |

#### 2. 全局正交回退开关清单

| 开关名 | 控制范围 | 关闭后的确定性降级行为 |
| --- | --- | --- |
| `adapter.structuredErrors` | OpenCode 等适配器结构化错误解析与限流展示 | 退回基础错误文本透传；**仍禁止静默切换用户模型** |
| `meeting.order` | 前端点选记序/重排与服务端顺序表 | 回退确定性默认目录序；保留权责隔离守卫 |
| `meeting.chairGovernance` | 主持开场、Quorum 校验、主席裁决与治理 UI | 退回普通顺序讨论模式；历史治理记录只读保留 |
| `flow.dataSource` | 任务流程 DAG 新投影读路径 | 切回旧读投影；单一事实写路径不受影响、不丢增量字段 |
| `flow.canvas` | 可缩放/平移画布交互渲染层 | 切回静态流程视图；**绝不影响或回退 `flow.dataSource`** |
| `team.memberView` | 团队成员投影、成员卡与只读共享上下文 | 退回基础 Provider 视图；宿主 `team_delegate` 契约不受影响 |
| `avatar.customUpload` | 每 CLI 自定义头像上传与自定义图渲染 | 隐藏上传入口并全量无缝回退至各 CLI 内置默认动物形象 |

---

## 【OpenCode 排查结论】

**核心结论先行**：本次会议中 OpenCode 两轮均报“CLI 报告错误”，是**外部额度触发（主因，不可靠代码绕过）**与**插件错误吞没（缺陷，必须立即修复）**叠加所致。**禁止通过插件代码擅自切换用户模型**，需插件侧做结构化透传与防重试修复、用户侧自行决定等待或变更配额/模型。

### 1. 失败主因 vs 插件缺陷的明确边界

| 维度 | 事实与定位 | 插件代码能否消除 |
| --- | --- | --- |
| **调用失败主因（外部配额限制）** | 当前 OpenCode 配置模型为 `opencode/hy4-flash-free`。服务端返回结构化事件：`type: "provider.free-limit"`、`status: 429`、`FreeUsageLimitError`（*"Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models."*），并附 `retryAfterMs: 61490000`（精确换算为 **61,490 秒 ≈ 17 小时 4 分 50 秒**）。 | **不能**。属于上游服务商的免费额度配额限制，任何插件层代码都无法解除或绕过。 |
| **插件缺陷（错误信息被吞 + 缺限流处理）** | `src/server/adapters.ts` 中 `handleCommonResult` 在处理 `type === "error"` 时，先尝试 `extractText(value)` / `text(value.error)`，再对 `isRecord(value.error)` 调用 `extractText`，**未显式读取 `error.message`、`error.type`、`error.status`、`error.retryAfterMs` 及嵌套 `error.response.body` JSON 错误体**，导致核心诊断信息被吞，最终笼统回退为“CLI 报告错误”；且未区分 429 额度耗尽与偶发瞬时故障。 | **可以且必须修复**（归入本方案 **P0-1**）。 |

### 2. 能否修复与分工处理方案

#### （1）插件侧修复方案（可修复、立即纳入 P0-1）
1. **结构化错误精确提取**：在 `src/server/adapters.ts` 的 `handleCommonResult` 中，针对 `type === "error"` 与 `isRecord(value.error)` 增加显式字段解析逻辑：
   - 优先提取 `error.message`，其次安全解析 `error.response?.body`（JSON 字符串中的 `error.message` / `error.type`），最后再回退 `extractText`；
   - 同步提取 `error.type`（如 `provider.free-limit`）、`error.status`（如 `429`）与 `error.retryAfterMs`（换算可读等待时长与预计恢复时间点 `retryAt`）。
2. **明确限流与配额耗尽护栏**：
   - 将 `status === 429` 或 `provider.free-limit` / `FreeUsageLimitError` 分类为不可立即重试的限流/配额错误（`retryable: false`），**禁止适配器或会议引擎在同轮/短时间内自动重试**，避免反复撞限流、拉长会议等待时间；
   - **严禁静默更换模型或改写用户配置**：尊重用户显式配置的 `opencode/hy4-flash-free`，不在后台偷偷降级或切换其他模型。
3. **透传到会议与 UI 层**：在会议详情、缺席原因（Quorum 统计）及错误提示中清晰展示“OpenCode 调用失败（HTTP 429，免费额度耗尽）：`Free usage limit reached...`，预计约 17 小时 5 分钟后可重试”，替代无意义的“CLI 报告错误”。
4. **回归单测锁定**：将本次宿主复现的 OpenCode 429 原始 JSON 载荷沉淀为 `adapters` 单元测试夹具，确保未来重构不再出现错误吞没。

#### （2）用户侧处理建议（针对 429 免费额度耗尽主因）
由于插件不会擅自更改您的模型配置，要恢复 OpenCode 可用性，需由您根据自身意愿三选一操作：
1. **等待免费额度重置**：依据上游返回的 `retryAfterMs: 61490000`，等待约 **17 小时 4 分 50 秒**后重试。
2. **提升上游额度/接入自有通道**：按 OpenCode 官方提示，在 OpenCode 中连接您自己的模型 Provider，或订阅 OpenCode Go。
3. **由您本人手动调整配置**：如您有其他可用模型配额，可在您自己的 OpenCode 配置中手动选择目标模型（插件不会自动为您修改）。

---

## 【P1-2 实施备注（模块 5：CLI 团队成员化）】

> 实施日期：2026-12-05。范围：仅代码与测试；未升版本、未打包、未改动用户真实配置目录。

### 1. 已交付内容

- `src/shared/types.ts`：新增 `TeamMember`（`memberId`/`providerId`/`displayName`/`role`/`capabilities`/`promptProfile`/`defaultSkillIds`/`avatarConfig`/`contextScope`）、只读 `MemberSnapshot`（含 `frozenAt`）、`TeamContextScope`、`TeamConfig.members`、`TeamTask.memberSnapshot?`、`DelegateTaskInput.memberId?`。
- `src/shared/team-members.ts`（新增纯函数）：默认成员生成、白名单归一化、权限字段守卫 `findMemberPrivilegeFields`、深冻结快照 `freezeMemberSnapshot`、只读成员简介块 `buildMemberBrief`。
- `src/shared/team-context.ts`（新增纯函数，只读 Context Builder）：`none` / `current_session` / `upstream_summary` 三档可见范围、白名单字段导出（`id`/`providerId`/`providerName`/`title`/`status`/`summary`）、二次脱敏（API Key / OAuth Token / 环境变量 / 本地敏感路径 / PII）、字符与 Token 双预算截断、`<team-readonly-context readonly="true" non-instructional="true">` 非指令数据块封装（数据体尖括号全部转义，无法闭合或伪造数据块）。
- `src/server/config.ts`：`migrateConfigMembers()` 幂等迁移 + `backupConfigFile()` 迁移前带时间戳只读备份；`applyConfigPatch` 支持 `members` 并拒绝任何工具审批/沙箱类字段。
- `src/server/store.ts`：启动时执行迁移（仅在需要生成默认成员时备份，重复启动幂等）；任务读写保留 `memberSnapshot`。
- `src/server/tasks.ts` / `src/server/tools.ts`：`team_delegate` 新增可选 `memberId`，派发时解析为 `providerId` 并冻结成员快照；入参、任务归属（`providerId`）与状态回写契约不变，无双写。
- `src/ui/components/settings.ts` / `flow.ts` / `model.ts` / `styles.css`：成员卡（头像、角色、能力标签、协作可见性、推荐技能）与任务节点成员徽标；原 Provider 设置与宿主指派入口保持不变。
- `tests/team-members.test.mjs`（新增）：迁移备份与幂等、多成员映射同一 provider 的历史快照不漂移、`team_delegate` 回归、上下文脱敏/截断/非指令包裹、权限不扩、上下文块真实送达 CLI。

### 2. 权限边界（代码化校验）

1. 成员记录为字段白名单：`tools`/`sandbox`/`permissions`/`skipPermissions`/`yolo`/`env`/`executable`/`args`/`addDirs`/`cwd`/`mode` 等键在归一化时一律丢弃。
2. `team_config_set` 的 `members` 补丁命中上述任一键（任意深度）即整体拒绝。
3. 派发时角色/能力/默认技能只进入只读简介块与 `memberSnapshot`，不改变任务 `mode`、`skillIds`、`injectedSkills`、worktree 策略、工具审批与沙箱范围。

### 3. 临时兼容层与 1 版本退场（ADR）

- **兼容内容**：`TeamConfig.members` 缺失的旧配置在读取时自动为每个 Provider 生成 1 个默认成员（`member-<providerId>`，`contextScope=none`）；迁移前生成 `config.json.backup-<ISO 时间戳>` 只读备份。
- **退场号**：本兼容读取路径与 `Store.init` 的迁移备份逻辑在**下一个发布版本（0.12.0）上线满 1 个版本周期后**由 P3-1 删除；删除后 `members` 缺失即视为配置损坏并要求显式修复，不再静默补齐。
- **退场前门禁（待 P3-1 落地）**：CI 校验「已发布满 1 个版本」且仓库内不再存在迁移补齐调用；本次未新增 CI 门禁脚本。
- **未删除任何兼容路径**：本次按要求保留全部兼容读取，不做清理。

### 4. 本次未实现（需另行确认）

- `team.memberView` 回退开关未实现（当前成员解析与上下文装配恒定生效）。
- 成员级自定义头像上传未实现：成员 `avatarConfig` 仅接受内置动物形象，自定义头像仍按 Provider 维度管理。
- 设置页成员卡为只读展示；成员的增删改仅通过 `team_config_set` 的 `members` 补丁完成。

---

## 【P1-3 实施备注（模块 3 · 5b：主持/Quorum 治理 UI 与人工复核 + 正交回退开关补齐）】

> 实施日期：2026-12-05。范围：仅代码、测试与文档；未升版本、未打包、未改动用户真实配置目录。

### 1. 已交付内容

- `src/shared/types.ts`：新增 `MeetingHumanReview`、`Meeting.humanReview`、`FeatureFlags`（7 个开关）与 `TeamSnapshot.features`。
- `src/shared/features.ts`（新增纯函数）：开关注册表（名称 / 环境变量 / 默认值 / 说明 / `reserved`）、`switchEnabled()`、`normalizeFeatureFlags()`。
- `src/shared/meeting-governance.ts`（新增纯函数，只读）：治理读模型 `governanceView()`、`validSpeakers()`、`governanceSummaryLine()`、只读 ADR 导出 `buildMeetingAdr()`。
- `src/shared/meeting-order.ts`：新增 `deterministicCatalogOrder()`（`meeting.order` 关闭时的确定性回退序）。
- `src/server/features.ts`（新增）：按环境变量实时读取开关。
- `src/server/meetings.ts`：`meeting.order` / `meeting.chairGovernance` 门控；`applyHumanDecision()`（人工确认/覆写，仅写会议记录）与 `exportAdr()`（只读 ADR）；`humanReview` 归一化。
- `src/server/adapters.ts`：`adapter.structuredErrors` 门控（关闭时仅基础文本抽取，仍零重试、禁静默换模型）。
- `src/server/tasks.ts`：`team.memberView` 门控（不冻结成员快照、不装配 brief/上下文，`team_delegate` 契约不变）。
- `src/server/tools.ts`：新增 `team_meeting_human_decision`、`team_meeting_adr`；`team_snapshot.features` 暴露全部开关。
- `src/ui/components/meetings.ts`：主席身份徽标、治理裁决面板（裁决状态 / Quorum / 采纳点 / 未采纳异议 / 残余风险 / 缺席记录）、人工确认与覆写入口、ADR 导出与预览；顺序表与主席选择按开关降级。
- `src/ui/components/flow.ts` / `settings.ts` / `model.ts` / `app.ts` / `styles.css`：`flow.dataSource` 读投影切换、成员视图降级、治理字段与 `cliError` 归一化、`reviewMeeting()` / `exportMeetingAdr()`。
- `tests/meeting-governance.test.mjs`、`tests/feature-switches.test.mjs`（新增）；`scripts/preview.mjs` + `scripts/ui-check.mjs` 增加治理与开关降级用例。
- `README.md` / `ARCHITECTURE.md`：新增工具、会议顺序/主席/Quorum、任务依赖/DAG、成员、头像、结构化错误、开关清单与 P3 退场说明。

### 2. 开关实现口径（与定稿的对应关系）

| 定稿开关名 | 快照字段 | 环境变量 | 实现说明 |
| --- | --- | --- | --- |
| `adapter.structuredErrors` | `features.adapterStructuredErrors` | `CLI_TEAM_ADAPTER_STRUCTURED_ERRORS` | 已实现 |
| `meeting.order` | `features.meetingOrder` | `CLI_TEAM_MEETING_ORDER` | 已实现：忽略提交顺序、回退 `providerId` 目录序；**参会名单仍由 `participantIds` 决定**（未勾选仍不参会），权责隔离守卫与历史读取不变 |
| `meeting.chairGovernance` | `features.chairGovernance` | `CLI_TEAM_MEETING_CHAIR_GOVERNANCE` | 已实现：创建时忽略主席参数、跳过开场与裁决、不写治理字段；历史治理字段只读、人工复核入口关闭 |
| `flow.dataSource` | `features.flowDataSource` | `CLI_TEAM_FLOW_DATA_SOURCE` | 已实现：读路径切回 `legacyStatusProjection()`，写路径与增量字段不变 |
| `flow.canvas` | `features.flowCanvas` | `CLI_TEAM_FLOW_CANVAS` | **预留**：仅声明开关位，默认 `false`，无读路径消费（P2-1 实现） |
| `team.memberView` | `features.memberView` | `CLI_TEAM_MEMBER_VIEW` | 已实现 |
| `avatar.customUpload` | `features.avatarCustomUpload` | `CLI_TEAM_AVATAR_CUSTOM_UPLOAD` | 既有实现，已并入统一开关快照 |

### 3. 权限与写路径边界

1. 治理接口（人工确认/覆写、ADR 导出）只读写会议自身记录；入口仍执行 `assertNoOwnershipWrite()`，携带 `taskId`/`owner`/`assignee`/`writeback`/`delegate` 等键的载荷整体拒绝并写审计日志。
2. 关闭任一开关只降级读/装配路径，不打开第二条写路径；任务与会议的单一写路径保持唯一。
3. ADR 导出为纯只读：不写文件、不写任务、不写配置。

### 4. 本次未实现

- `flow.canvas`（P2-1 可缩放/平移画布）仍为预留开关，无任何行为。
- 成员级自定义头像上传仍未实现（成员 `avatarConfig` 仅接受内置动物形象）。
- P3-1 的 CI 退场门禁脚本未新增（见上文 P1-2 备注第 3 节）。

---

## 【0.12.0 实施完成报告】

> 实施日期：2026-12-05。范围：0.11.2 → 0.12.0 的完整功能改造、版本提升、文档同步、打包与本机安装；功能代码在前序插件任务中完成，打包与安装结果见第 5 节。

### 1. 任务包完成状态

| 序号 | 任务包 | 状态 | 落地要点 |
| --- | --- | --- | --- |
| P0-1 | OpenCode 与适配器结构化错误透传及 429 护栏 | **已完成** | `CliInvocationError` 白名单提取（`message` / `type` / `status` / `retryAfterMs` → `retryAt`）；429 / `provider.free-limit` / `FreeUsageLimitError` 归类 `quota_exhausted` 且 `retryable=false`；零自动重试、严禁静默更换用户配置模型；原始 429 载荷沉淀为单测夹具 |
| P0-2 | 会议点选顺序表 + 主持/Quorum 协议底座（5a） | **已完成** | `orderSnapshot` 冻结与乐观锁、阶段机、Quorum 统计与 `partial_quorum` / `insufficient_quorum`、主席失败固定 `decisionStatus='unavailable'` 且绝不换 CLI 顶替；会议与任务分文件落盘 + `assertNoOwnershipWrite()` 权责隔离 |
| P0-3 | 任务流程单一数据源与 DAG 只读双投影（3a） | **已完成** | 依赖增量字段、写入与读取双向环检测、`implicit_root` / `cyclic` 泳道、单一事实写路径 + shadow compare 诊断快照 |
| P1-1 | 自定义 CLI 形象（保留默认动物形象 + 安全上传） | **已完成** | 统一 `AvatarView` 回退链、内置动物库保留为默认、服务端硬校验（格式/大小/魔数、SVG 脚本与外链拦截、路径穿越防护、受控目录重命名、原子写入、旧文件清理） |
| P1-2 | CLI 团队成员化轻量投影与只读脱敏上下文 | **已完成** | `TeamMember` / `MemberSnapshot`（含 `frozenAt`）、幂等迁移 + 时间戳只读备份、白名单脱敏 Context Builder 与非指令数据块封装；`team_delegate` 契约不变 |
| P1-3 | 主持 / Quorum 治理 UI 与人工复核流（5b） | **已完成** | 治理裁决面板、人类确认 / 人工覆写、只读 ADR 导出（`team_meeting_human_decision`、`team_meeting_adr`）；7 个正交回退开关统一收敛 |
| P2-1 | 任务流程可缩放/平移画布（3b） | **已完成** | 外置视口状态 `FlowViewport`（缩放钳制 0.25–2.5、锚点缩放、平移、适配、重置）、原生 SVG/DOM 增量 Patch 渲染、键盘导航；`flow.canvas` 由「预留」转为已实现（默认开启） |
| P3-1 | 临时兼容层 1 个版本硬退场清理 | **按定稿延后到下一版本** | 兼容读取路径与迁移备份逻辑保留；退场门禁为「0.12.0 上线满 1 个版本周期」，本版本不执行清理，CI 门禁脚本仍未新增 |

> 说明：上文「P1-3 实施备注」中「`flow.canvas` 仍为预留开关」的表述已被本报告覆盖——P2-1 画布已落地，README 与 ARCHITECTURE 中对应的「预留」描述已同步更新为实际降级行为。

### 2. 头像安全响应头：因 MCP 无 HTTP 层改为元数据 + 纵深防御

- 原定稿要求头像分发强制 `Content-Type`、`X-Content-Type-Options: nosniff` 与 CSP sandbox。实际运行形态是 **MCP stdio Server + MCP Apps UI，没有 HTTP 响应层**，无法由服务端真正下发 HTTP 响应头。
- 落地口径：安全头集合仍作为契约保留在 `src/server/avatars.ts` 的 `AVATAR_SECURITY_HEADERS`（`X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; img-src 'self'; sandbox`、`Cross-Origin-Resource-Policy: same-origin`、`Referrer-Policy: no-referrer`、`Cache-Control: private, max-age=31536000, immutable` + 实际 `Content-Type`），通过 **resource 读取结果的 `contents[]._meta.headers`** 与 **头像读取工具返回的结构化元数据 `headers`** 透传给宿主与 UI，供支持该元数据的宿主按头施加策略。
- 纵深防御（不依赖宿主是否执行这些头）：服务端硬校验 + 受控目录强制重命名 + 原子写入；UI 一律以 `<img>` 渲染自定义头像，零内联 SVG、零脚本执行面；回退链为 自定义 → 该 CLI 内置动物形象 → 全局默认动物形象 → 文字徽章。
- 结论：安全目标（不可执行、不可嗅探、不可外链）由「元数据声明 + 服务端校验 + `<img>` 渲染」三层共同保证，而非依赖单一 HTTP 头。

### 3. Antigravity 最终复核：地区限制导致未完成，模型未改动

- 计划中的最终复核（由 Antigravity 参与收尾评审）在实际执行时**因地区限制失败**：Antigravity 在中国大陆不在官方支持清单，本次复核尝试无法完成。
- 处理口径：**未更换任何模型**，未静默降级或切换用户配置的模型，也未改写用户配置；该复核项记为未完成，不计入已验证范围，后续需在可用地区/网络下补做。

### 4. 验证结果（2026-12-05，本机实跑）

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `npm run typecheck`（`tsc --noEmit`） | **通过**，0 错误 |
| 单元/集成测试 | `npm test`（含 `pretest` 构建） | **144 项全部通过**（tests 144 / pass 144 / fail 0 / skipped 0） |
| 静态检查 | `node scripts/check.mjs` | **通过**，输出 `Static checks passed for cli-team-console@0.12.0` |
| 冒烟 | `npm run smoke` | **通过**，输出 `MCP smoke passed` |
| UI 交互检查 | `npm run ui:check` | **通过**，输出 `UI interaction checks passed` |

- 版本一致性：`package.json`、`package-lock.json`（根版本与 `packages[""].version`）、`.qoder-plugin/plugin.json`、`scripts/build.mjs`、`src/ui/bridge.ts`、`src/server/index.ts`、`src/server/skills.ts` 全部为 `0.12.0`；静态检查与构建产物 `dist/build.json` 均报告 `0.12.0`。`node_modules` 与 `artifacts/` 历史证据未改动。
- 测试执行环境备注：本机默认 PATH 上的 Node 为 v20.20.2，不满足 `engines: >=22` 且其 `--test` 不展开 `tests/*.test.mjs` 通配符；本次使用 `C:\Program Files\nodejs\node.exe`（v26.13.1）执行。首次全量跑出现 1 项「sweeps late re-parented children after a meeting turn」时序抖动失败（16s 超时），单独复跑该文件 20/20 通过，随后全量复跑 144/144 通过，判定为并发时序抖动而非版本改动引入的回归。
- 未执行：依赖安装、用户配置改动、任何 git 操作。

### 5. 打包与本机安装

- 安装包：`D:\Users\hapicomputer\Desktop\工作空间2\skills开发\cli-team-console\cli-team-console.zip`，217,687 字节，18 个文件。
- 安装结果：Qoder 本地插件安装器返回 `status=complete`，`cli-team-console@local` 版本 `0.12.0`，`installed=true`，`enabled=true`。
- 安装缓存：`C:\Users\hapicomputer\.qoder-cn\plugins\cache\local\cli-team-console\0.12.0`；缓存目录仅保留 0.12.0，旧 0.11.2 已由安装器清理。
- 注册表：`C:\Users\hapicomputer\.qoder-cn\plugins\installed_plugins_v2.json` 已指向 0.12.0 安装路径。
- 加载说明：安装成功表示配置已保存；当前对话仍可能运行旧 MCP Server。需重启 Qoder，或在插件管理中停用后重新启用 `CLI 团队控制台`，以加载 0.12.0。

