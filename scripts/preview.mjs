import { readFile } from "node:fs/promises"
import http from "node:http"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const dist = path.join(root, "dist")

const providerSeed = [
  ["claude", "Claude Code", "claude", "#d97757"],
  ["codex", "Codex", "codex", "#10a37f"],
  ["codebuddy", "CodeBuddy Code", "codebuddy", "#2563eb"],
  ["qwen", "QwenCode", "qwen", "#615ced"],
  ["doubao", "豆包 CLI", "doubao", "#e05252"],
  ["kimi", "Kimi Code", "kimi", "#8b5cf6"],
  ["stepcode", "Step Code", "step", "#14b8a6"],
  ["opencode", "OpenCode", "opencode", "#64748b"],
  ["antigravity", "Antigravity", "agy", "#4285f4"],
  ["qoder", "Qoder CLI", "qodercli", "#27bd51"],
]
const taskProviders = ["claude", "codex", "qwen", "codebuddy", "opencode", "claude"]
const optionalProviders = {
  minimax: { id: "minimax", name: "MiniMax Code", executable: "mcode", enabled: true, model: "", color: "#f23f5d", installUrl: "https://example.com", homepageUrl: "https://example.com/minimax", updateUrl: "https://example.com", commands: { version: ["--version"], auth: [], install: ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://filecdn.minimax.chat/public/install.ps1 | iex"], update: ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://filecdn.minimax.chat/public/install.ps1 | iex"], checkUpdate: ["npm", "view", "@minimax-ai/code", "version"], quota: [] } },
  mimo: { id: "mimo", name: "小米 MiMo Code", executable: "mimo", enabled: true, model: "", color: "#ff6900", installUrl: "https://example.com", homepageUrl: "https://example.com/mimo", updateUrl: "https://example.com", commands: { version: ["--version"], auth: [], install: ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://mimo.xiaomi.com/install.ps1 | iex"], update: ["mimo", "upgrade"], checkUpdate: ["npm", "view", "@mimo-ai/cli", "version"], quota: [] } },
  aider: { id: "aider", name: "Aider", executable: "aider", enabled: true, model: "", color: "#22c55e", installUrl: "https://example.com", homepageUrl: "https://example.com/aider", updateUrl: "https://example.com", commands: { version: ["--version"], auth: [], install: ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://aider.chat/install.ps1 | iex"], update: ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://aider.chat/install.ps1 | iex"], checkUpdate: ["curl", "-fsSL", "https://pypi.org/pypi/aider-chat/json"], quota: [] } },
  copilot: { id: "copilot", name: "GitHub Copilot CLI", executable: "copilot", enabled: true, model: "", color: "#6e40c9", installUrl: "https://example.com", homepageUrl: "https://example.com/copilot", updateUrl: "https://example.com", commands: { version: ["--version"], auth: [], install: ["winget", "install", "--id", "GitHub.Copilot", "--exact", "--accept-package-agreements", "--accept-source-agreements", "--silent"], update: ["winget", "upgrade", "--id", "GitHub.Copilot", "--exact", "--accept-package-agreements", "--accept-source-agreements", "--silent"], checkUpdate: ["npm", "view", "@github/copilot", "version"], quota: [] } },
  goose: { id: "goose", name: "Goose", executable: "goose", enabled: true, model: "", color: "#f59e0b", installUrl: "https://example.com", homepageUrl: "https://example.com/goose", updateUrl: "https://example.com", commands: { version: ["--version"], auth: [], install: ["winget", "install", "--id", "AgenticAIFoundation.gooseCLI", "--exact", "--accept-package-agreements", "--accept-source-agreements", "--silent"], update: ["goose", "update"], checkUpdate: ["curl", "-fsSL", "https://api.github.com/repos/aaif-goose/goose/releases/latest"], quota: [] } },
  droid: { id: "droid", name: "Factory Droid", executable: "droid", enabled: true, model: "", color: "#ef4444", installUrl: "https://example.com", homepageUrl: "https://example.com/droid", updateUrl: "https://example.com", commands: { version: ["--version"], auth: [], install: ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://app.factory.ai/cli/windows | iex"], update: ["droid", "update"], checkUpdate: ["curl", "-fsSL", "https://app.factory.ai/cli/windows"], quota: [] } },
  cline: { id: "cline", name: "Cline CLI", executable: "cline", enabled: true, model: "", color: "#10b981", installUrl: "https://example.com", homepageUrl: "https://example.com/cline", updateUrl: "https://example.com", commands: { version: ["--version"], auth: [], install: ["npm", "install", "-g", "cline"], update: ["npm", "install", "-g", "cline@latest"], checkUpdate: ["npm", "view", "cline", "version"], quota: [] } },
}

const DEFAULT_FEATURES = {
  avatarCustomUpload: true,
  adapterStructuredErrors: true,
  meetingOrder: true,
  chairGovernance: true,
  flowDataSource: true,
  flowCanvas: true,
  memberView: true,
  meetingCrossProcess: true,
  meetingAdjudicationParsing: true,
  antigravityScopedHeadless: true,
  antigravityAcpTransport: false,
}

/** `?switches=chairGovernance:0,memberView:0` renders the degraded views. */
function featuresFromQuery(raw) {
  const features = { ...DEFAULT_FEATURES }
  for (const entry of String(raw ?? "").split(",")) {
    const [name, value] = entry.split(":").map((item) => item?.trim())
    if (name && name in features) features[name] = !(value === "0" || value === "false" || value === "off")
  }
  return features
}

let governanceModulePromise = null
/** Bundle the real governance module so the preview ADR export is not a mock. */
async function loadGovernanceModule() {
  if (!governanceModulePromise) {
    governanceModulePromise = (async () => {
      const { build } = await import("esbuild")
      const { mkdtemp } = await import("node:fs/promises")
      const os = await import("node:os")
      const { pathToFileURL } = await import("node:url")
      const dir = await mkdtemp(path.join(os.tmpdir(), "cli-team-governance-"))
      const outfile = path.join(dir, "meeting-governance.mjs")
      await build({
        entryPoints: [path.join(root, "src/shared/meeting-governance.ts")],
        outfile,
        bundle: true,
        platform: "node",
        format: "esm",
        target: "node22",
      })
      return import(pathToFileURL(outfile).href)
    })()
  }
  return governanceModulePromise
}

function mockSnapshot(defaultView = "flow", preset = "dark", features = DEFAULT_FEATURES) {
  const providers = Object.fromEntries(providerSeed.map(([id, name, executable, color]) => [id, {
    id, name, executable, enabled: true, model: id === "qwen" ? "qwen3-coder-plus" : id === "codebuddy" ? "glm-5.3-flash" : "",
    reasoningEffort: id === "codebuddy" ? "high" : "", contextWindow: id === "codebuddy" ? "400k" : "", color,
    installUrl: `https://example.com/${id}/install`, homepageUrl: `https://example.com/${id}`, updateUrl: "https://example.com",
    commands: { version: ["--version"], auth: [], install: ["preview-install"], update: ["preview-update"], checkUpdate: [], quota: [] },
  }]))
  const statuses = ["running", "succeeded", "queued", "waiting_approval", "failed", "cancelled"]
  const titles = ["实现侧栏状态卡片", "审查认证边界", "补充协议测试", "确认依赖更新", "修复 Windows 启动", "整理调研结论"]
  // Acyclic demo topology so the canvas has real layers and SVG edges.
  const dependencies = [[], [0], [0], [1], [1], [2]]
  const now = Date.now()
  const tasks = statuses.map((status, index) => {
    const providerId = taskProviders[index]
    const providerName = providers[providerId].name
    const terminal = ["succeeded", "failed", "cancelled"].includes(status)
    return {
      id: `task_demo_${index + 1}`, runId: "run_demo", sessionId: "session_demo", providerId, providerName,
      title: titles[index], prompt: `请${titles[index]}，并给出可验证的结果。`, mode: index === 0 ? "edit" : "read",
      dependsOn: dependencies[index].map((dependency) => `task_demo_${dependency + 1}`),
      executionMode: dependencies[index].length ? "serial" : "standalone",
      model: providers[providerId].model,
      reasoningEffort: providers[providerId].reasoningEffort,
      contextWindow: providers[providerId].contextWindow,
      status, createdAt: new Date(now - (index + 1) * 60000).toISOString(),
      startedAt: new Date(now - index * 60000).toISOString(), finishedAt: terminal ? new Date(now - index * 30000).toISOString() : undefined,
      cwd: "D:/workspace/demo", worktreePath: index === 0 ? "D:/plugin-data/worktrees/task_demo_1" : undefined,
      branch: index === 0 ? "cli-team/task_demo_1" : undefined, providerSessionId: `session_${providerId}_1`,
      resumeMode: "native", skillIds: index === 0 ? ["implement-feature"] : index === 1 ? ["review-code"] : [],
      injectedSkills: index === 0 ? ["implement-feature"] : index === 1 ? ["review-code"] : [],
      events: [
        { seq: 1, at: new Date(now - 50000).toISOString(), type: "status", role: "system", text: "任务已排队" },
        { seq: 2, at: new Date(now - 40000).toISOString(), type: "status", role: "system", text: "CLI 会话已初始化" },
        { seq: 3, at: new Date(now - 30000).toISOString(), type: "message", role: "assistant", text: status === "failed" ? "启动失败：需要重新登录。" : "已完成上下文读取，正在处理任务。" },
        ...(index === 0 ? [
          { seq: 4, at: new Date(now - 25000).toISOString(), type: "tool", role: "assistant", text: "工具调用: Read src/ui/app.ts" },
          { seq: 5, at: new Date(now - 22000).toISOString(), type: "message", role: "assistant", text: "已定位任务卡与会话渲染入口。" },
          { seq: 6, at: new Date(now - 18000).toISOString(), type: "tool", role: "assistant", text: "工具调用: Edit src/ui/components/flow.ts" },
          { seq: 7, at: new Date(now - 12000).toISOString(), type: "message", role: "assistant", text: "正在把会话区嵌入任务卡并保持滚动位置。" },
        ] : []),
        ...(status === "succeeded" ? [{ seq: 8, at: new Date(now - 10000).toISOString(), type: "result", role: "assistant", text: "已完成修改并通过 12 项测试。" }] : []),
        ...(status === "failed" ? [{ seq: 8, at: new Date(now - 10000).toISOString(), type: "error", role: "system", text: "authentication required" }] : []),
      ],
      result: status === "succeeded" ? "已完成修改并通过 12 项测试。" : undefined,
      approval: status === "waiting_approval" ? { id: "approval_demo", question: "允许 CodeBuddy 执行 Bash(npm test) 吗？(y/n)", command: "npm test", status: "pending", requestedAt: new Date(now - 20000).toISOString() } : undefined,
      error: status === "failed" ? "authentication required" : undefined,
      exitCode: status === "succeeded" ? 0 : status === "failed" ? 1 : undefined,
      progress: { phase: terminal ? "done" : status === "queued" ? "queued" : "working", label: status === "running" ? "执行中" : status === "waiting_approval" ? "等待确认" : status === "succeeded" ? "已完成" : status === "failed" ? "失败" : status === "cancelled" ? "已取消" : "排队中" },
    }
  })
  tasks.push({
    ...tasks[5],
    id: "task_demo_old",
    runId: "run_old",
    sessionId: "session_old",
    title: "旧会话任务",
    createdAt: new Date(now - 3600000).toISOString(),
    startedAt: new Date(now - 3590000).toISOString(),
    finishedAt: new Date(now - 3580000).toISOString(),
  })
  // Independent Antigravity audit task: its own session/run keeps it out of the
  // current-session flow (which stays at 6 nodes) while still rendering the
  // unrestricted gate, permission denials and scoped-headless diagnostics.
  const auditConfirmedAt = new Date(now - 1800000).toISOString()
  tasks.push({
    id: "task_demo_unrestricted_audit",
    runId: "run_unrestricted_audit",
    sessionId: "session_unrestricted_audit",
    providerId: "antigravity",
    providerName: providers.antigravity.name,
    title: "受控 headless 权限审计",
    prompt: "在隔离 worktree 中以受控 headless 运行 Antigravity，并记录每一次权限拒绝。",
    mode: "edit",
    model: providers.antigravity.model,
    reasoningEffort: providers.antigravity.reasoningEffort,
    contextWindow: providers.antigravity.contextWindow,
    status: "running",
    createdAt: new Date(now - 2400000).toISOString(),
    startedAt: new Date(now - 2300000).toISOString(),
    cwd: "D:/workspace/demo",
    worktreePath: "D:/workspace/demo/.worktrees/agy-audit",
    branch: "cli-team/agy-audit",
    providerSessionId: "session_antigravity_audit",
    resumeMode: "none",
    skillIds: [],
    injectedSkills: [],
    dependsOn: [],
    executionMode: "standalone",
    attempt: 1,
    events: [
      { seq: 1, at: new Date(now - 2300000).toISOString(), type: "status", role: "system", text: "已启用 unrestricted 审计", data: { kind: "unrestricted_enabled", worktreePath: "D:/workspace/demo/.worktrees/agy-audit", branch: "cli-team/agy-audit", confirmedAt: auditConfirmedAt, platform: "win32", sandboxAvailable: false } },
      { seq: 2, at: new Date(now - 2200000).toISOString(), type: "status", role: "system", text: "CLI 会话已初始化", data: { kind: "session_init", permissionMode: "auto", toolCount: 12 } },
      { seq: 3, at: new Date(now - 2100000).toISOString(), type: "status", role: "system", text: "权限请求被拒绝: command(git status)", data: { kind: "permission_denied", action: "command", displayName: "Bash", suggestedRule: "command(git status)" } },
      { seq: 4, at: new Date(now - 2000000).toISOString(), type: "status", role: "system", text: "沙箱不可用，已降级为 accept-edits", data: { kind: "mode_downgraded", from: "auto", to: "accept-edits", reason: "sandbox_unavailable" } },
      { seq: 5, at: new Date(now - 1950000).toISOString(), type: "status", role: "system", text: "命令被全局权限规则直接拒绝，未弹出审批，请检查全局 deny 或复制规则片段", data: { kind: "acp_rule_denied", tool: "run_command", target: "git push" } },
      { seq: 6, at: new Date(now - 1900000).toISOString(), type: "message", role: "assistant", text: "正在以受控 headless 方式执行审计任务。" },
    ],
    permissionDenials: [
      { kind: "permission_denied", action: "command", displayName: "Bash", tool: "command", target: "git status", suggestedRule: "command(git status)", source: "result", at: new Date(now - 2100000).toISOString() },
    ],
    progress: { phase: "working", label: "审计中" },
  })
  const brokenId = "opencode"
  const health = Object.fromEntries(providerSeed.map(([id], index) => [id, {
    providerId: id,
    installed: id !== brokenId,
    installState: id === brokenId ? "broken" : "installed",
    repairable: id === brokenId,
    detectionNote: id === brokenId ? "npm 包已安装但启动器不可用（预览示例）；一键安装可修复" : undefined,
    version: id === brokenId ? undefined : id === "qwen" ? "0.29.0" : `1.${index + 2}.0`,
    auth: id === "qwen" ? "logged_out" : id === brokenId ? "unknown" : "logged_in",
    authDetail: id === "qwen" ? "需要交互登录" : id === brokenId ? "启动器不可用，未执行认证检测" : "已登录",
    quota: id === "codex"
      ? { kind: "official", label: "ChatGPT 套餐", value: "剩余 72%", remainingPercent: 72, usedPercent: 28, detail: "来自配置的只读额度命令" }
      : { kind: "local_usage", label: "本地任务记录", value: `${index + 2} 个任务`, local: { total: index + 2, active: index === 0 ? 1 : 0, succeeded: index > 0 ? 1 : 0, failed: id === "qwen" ? 1 : 0, cancelled: id === brokenId ? 1 : 0 }, detail: "仅表示本插件历史任务，不代表供应商余额" },
    update: id === "antigravity"
      ? { status: "unsupported", detail: "无公开版本端点（官方未提供版本查询接口）；一键更新仍可用" }
      : { status: id === "codebuddy" ? "available" : id === brokenId ? "unsupported" : "current", current: "1.2.0", latest: id === "codebuddy" ? "1.3.0" : "1.2.0", source: "npm registry", channelMismatch: id === "codebuddy" },
    checkedAt: new Date(now - 20000).toISOString(),
    capabilities: id === "antigravity"
      ? { sandbox: { available: false, platform: "win32", reason: "当前 Windows 版本（Build 19045）不支持 Antigravity 原生终端沙箱（需 Windows 11 24H2 / 2026-08+ 更新）", checkedAt: new Date(now - 20000).toISOString() } }
      : undefined,
  }]))
  const demoChairFinalText = [
    "一、采纳要点",
    "- 轮流发言并携带完整记录，确保各参与者基于一致上下文展开质疑与收敛。",
    "- 总结失败时降级为结构化摘要并明确标注来源与降级原因，禁止伪造结论。",
    "",
    "二、未采纳异议",
    "- 只带最近一轮记录：会丢失跨轮反驳所需的上下文（codex）。",
    "",
    "三、残余风险与审计记录",
    ...Array.from({ length: 42 }, (_, idx) =>
      `第 ${idx + 1} 条审计补充说明：在多 CLI 圆桌会议治理流程中，主席原始终裁正文独立于 4000 字符的单条发言展示上限，完整落盘并可在治理面板与终裁发言展开视图中直接审计，以便在结构化解析关闭或降级时仍能追溯完整裁决依据、各方观点演变与人工确认前提。`,
    ),
    "",
    "CHAIR-FINAL-TAIL-MARKER-END",
  ].join("\n")
  const demoMeeting = {
    id: "meeting_demo_1",
    topic: "为控制台设计会议功能，讨论交互与风险",
    participants: [
      { providerId: "claude", providerName: "Claude Code", color: "#d97757", isSummarizer: true },
      { providerId: "codex", providerName: "Codex", color: "#10a37f" },
      { providerId: "codebuddy", providerName: "CodeBuddy Code", color: "#2563eb" },
    ],
    summarizerProviderId: "claude",
    chairProviderId: "claude",
    quorumConfig: { minValidSpeakers: 3, minRatio: 1 },
    decisionStatus: "partial_quorum",
    summaryStatus: "ok",
    chairDecisionStatus: "ok",
    chairFinalText: demoChairFinalText,
    parseWarnings: [
      "主席终裁已过滤 2 行疑似原始转储",
      "未采纳异议第 3 条缺少理由分隔符",
    ],
    finalDecision: {
      adoptedPoints: ["轮流发言并携带完整记录", "总结失败时降级为结构化摘要并标注"],
      rejectedDissents: [
        { providerId: "codex", point: "只带最近一轮记录", reason: "会丢失跨轮反驳所需的上下文" },
      ],
      openRisks: ["有效发言方 2 个，低于法定人数 3 个"],
      requiresHumanApproval: true,
    },
    dissentRecords: [
      {
        providerId: "codebuddy",
        providerName: "CodeBuddy Code",
        reason: "CLI 退出码 1",
        cliError: {
          category: "rate_limit",
          message: "free quota exhausted",
          httpStatus: 429,
          retryAfterMs: 60000,
          retryable: true,
        },
      },
    ],
    orderSnapshot: {
      orderVersion: 3,
      orderedParticipantIds: ["claude", "codex", "codebuddy"],
      frozenAt: new Date(now - 299000).toISOString(),
      slotStates: { claude: "done", codex: "done", codebuddy: "failed" },
    },
    rounds: 2,
    status: "finished",
    createdAt: new Date(now - 300000).toISOString(),
    startedAt: new Date(now - 290000).toISOString(),
    finishedAt: new Date(now - 200000).toISOString(),
    workspaceDir: "D:/workspace/demo",
    workspaceSource: "roots",
    origin: {
      pid: 4242,
      pidStartTime: new Date(now - 600000).toISOString(),
      dataDir: "D:/workspace/demo/data",
      pluginRoot: "D:/workspace/demo/plugin",
      createdBy: "server",
    },
    utterances: [
      { id: "u1", meetingId: "meeting_demo_1", round: 1, providerId: "claude", providerName: "Claude Code", status: "done", seq: 1, text: "建议会议采用轮流发言，每轮附带完整记录，先各自陈述方案再互相质疑。这样既能保证每位参与者掌握完整上下文，也能在后续轮次中针对具体观点展开反驳与补充，避免空泛表态。同时也建议为每次发言设置字数上限与结论先行的格式要求，并要求总结者在最终纪要中列出各方观点、主要分歧与可执行建议，供后续决策追溯。",
 finishedAt: new Date(now - 280000).toISOString() },
      { id: "u2", meetingId: "meeting_demo_1", round: 1, providerId: "codex", providerName: "Codex", status: "done", seq: 2, text: "同意，但要注意单次 prompt 过长会超上下文；建议只带最近一轮与摘要。", finishedAt: new Date(now - 270000).toISOString() },
      { id: "u3", meetingId: "meeting_demo_1", round: 1, providerId: "codebuddy", providerName: "CodeBuddy Code", status: "failed", seq: 3, text: "", error: "CLI 退出码 1", cliError: { category: "rate_limit", message: "free quota exhausted", httpStatus: 429, retryAfterMs: 60000, retryable: true }, finishedAt: new Date(now - 260000).toISOString() },
      { id: "u4", meetingId: "meeting_demo_1", round: 2, providerId: "claude", providerName: "Claude Code", status: "done", seq: 4, text: "综合三方意见：轮流发言 + 完整记录 + 上下文上限 + 降级摘要，形成结论。", finishedAt: new Date(now - 240000).toISOString() },
    ],
    summary: {
      text: "议题：会议功能的交互与风险\n\n各方观点：\n- Claude：轮流发言并携带完整记录。\n- Codex：需控制上下文长度。\n- CodeBuddy：总结失败需降级并标注。\n\n主要分歧：是否每轮都携带完整记录。\n\n结论与建议：采用轮流发言、完整记录并设上下文上限；总结失败时降级为结构化摘要。",
      byCli: true,
      providerId: "claude",
      providerName: "Claude Code",
      createdAt: new Date(now - 210000).toISOString(),
      filePath: "D:/workspace/demo/meetings/meeting-20261203-1200-控制台会议-meeting_demo_1.md",
    },
    revision: 9,
  }
  return {
    revision: 12,
    currentSessionId: "session_demo",
    config: { version: 1, selectionMode: "auto", maxParallel: 3, defaultView, dialogLayout: "right", trustedSkillDirectories: [], appearance: { catAssets: {}, theme: preset, accentColor: "", backgroundColor: "", surfaceColor: "" }, providers },
    runs: [{ id: "run_demo", title: "侧栏控制台演示", createdAt: new Date(now - 120000).toISOString(), taskIds: tasks.map(task => task.id), status: "running" }],
    tasks, health,
    installJobs: [],
    meetings: [demoMeeting, {
      ...demoMeeting,
      id: "meeting_demo_fallback",
      topic: "数据目录兜底示例",
      createdAt: new Date(now - 400000).toISOString(),
      workspaceDir: "C:/Users/hapicomputer/.qoder-cn/plugins/data/cli-team-console-local",
      workspaceSource: "data",
      origin: {
        pid: 9999,
        pidStartTime: new Date(now - 700000).toISOString(),
        dataDir: "D:/other-host/data",
        pluginRoot: "D:/other-host/plugin",
        createdBy: "server",
      },
      summary: { ...demoMeeting.summary, filePath: "C:/Users/hapicomputer/.qoder-cn/plugins/data/cli-team-console-local/meetings/meeting-demo-fallback.md" },
    }, {
      ...demoMeeting,
      id: "meeting_demo_legacy",
      topic: "0.10 历史会议",
      createdAt: new Date(now - 900000).toISOString(),
      finishedAt: new Date(now - 800000).toISOString(),
      workspaceDir: undefined,
      workspaceSource: undefined,
      origin: undefined,
      minutesFile: undefined,
      summaryStatus: undefined,
      chairDecisionStatus: undefined,
      parseWarnings: undefined,
      summary: { ...demoMeeting.summary, filePath: undefined, fileError: undefined },
    }, {
      id: "meeting_demo_foreign_running",
      topic: "他进程进行中会议示例",
      participants: [
        { providerId: "claude", providerName: "Claude Code", color: "#d97757", isSummarizer: true },
        { providerId: "codex", providerName: "Codex", color: "#10a37f" },
      ],
      summarizerProviderId: "claude",
      rounds: 2,
      status: "running",
      createdAt: new Date(now - 1200000).toISOString(),
      startedAt: new Date(now - 1190000).toISOString(),
      currentRound: 1,
      currentProviderId: "codex",
      workspaceDir: "D:/other-host/workspace",
      workspaceSource: "roots",
      origin: {
        pid: 8888,
        pidStartTime: new Date(now - 1800000).toISOString(),
        dataDir: "D:/workspace/demo/data",
        pluginRoot: "D:/workspace/demo/plugin",
        createdBy: "server",
      },
      utterances: [
        { id: "uf1", meetingId: "meeting_demo_foreign_running", round: 1, providerId: "claude", providerName: "Claude Code", status: "done", seq: 1, text: "已由另一进程发起讨论，正在同步第一轮观点。", finishedAt: new Date(now - 1180000).toISOString() },
        { id: "uf2", meetingId: "meeting_demo_foreign_running", round: 1, providerId: "codex", providerName: "Codex", status: "speaking", seq: 2, text: "正在评估跨进程租约边界…", startedAt: new Date(now - 1170000).toISOString() },
      ],
      revision: 2,
    }, {
      id: "meeting_demo_pid_reuse",
      topic: "PID 复用他进程会议示例",
      participants: [
        { providerId: "claude", providerName: "Claude Code", color: "#d97757", isSummarizer: true },
        { providerId: "codex", providerName: "Codex", color: "#10a37f" },
      ],
      summarizerProviderId: "claude",
      rounds: 2,
      status: "running",
      createdAt: new Date(now - 1500000).toISOString(),
      startedAt: new Date(now - 1490000).toISOString(),
      currentRound: 1,
      currentProviderId: "claude",
      workspaceDir: "D:/workspace/demo",
      workspaceSource: "roots",
      origin: {
        pid: 4242,
        pidStartTime: new Date(now - 2400000).toISOString(),
        dataDir: "D:/workspace/demo/data",
        pluginRoot: "D:/workspace/demo/plugin",
        createdBy: "server",
      },
      utterances: [
        { id: "up1", meetingId: "meeting_demo_pid_reuse", round: 1, providerId: "claude", providerName: "Claude Code", status: "done", seq: 1, text: "该会议与当前 Server 共享同一 PID，但进程启动时间不同，属于 PID 复用场景。", finishedAt: new Date(now - 1480000).toISOString() },
      ],
      revision: 1,
    }],
    scheduler: { maxParallel: 3, runningCount: 1, queuedCount: 1, activeCwds: ["D:/workspace/demo"], cwdBlockedQueued: 0 },
    skillCatalog: [
      { id: "implement-feature", name: "实现功能", description: "按验收标准完成一个明确功能并验证。", source: "builtin" },
      { id: "review-code", name: "代码审查", description: "只读审查需求、正确性、安全与测试。", source: "builtin" },
      { id: "test-change", name: "测试验证", description: "运行并补充聚焦测试与边界验证。", source: "builtin" },
      { id: "research-codebase", name: "代码调研", description: "只读追踪架构、数据流与根因。", source: "builtin" },
    ],
    assets: { cats: {} },
    features,
    serverIdentity: { pid: 4242, pidStartTime: new Date(now - 600000).toISOString(), startedAt: new Date(now - 600000).toISOString(), pluginRoot: "D:/workspace/demo/plugin", dataDir: "D:/workspace/demo/data", dataDirSource: "env_cli_team", meetingsDir: "D:/workspace/demo/data/meetings", sessionId: "session_demo" },
  }
}

function escapeHtml(value) {
  return value.replace(/[<>&]/g, char => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[char] ?? char)
}

export async function startPreview(port = 0) {
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    if (url.pathname === "/app") {
      try {
        const [html, css, js] = await Promise.all([
          readFile(path.join(dist, "app.html"), "utf8"),
          readFile(path.join(dist, "app.css"), "utf8"),
          readFile(path.join(dist, "app.js"), "utf8"),
        ])
        const output = html
          .replace("/* APP_STYLE */", () => `<style>${css.replace(/<\/style/gi, "<\\/style")}</style>`)
          .replace("/* APP_SCRIPT */", () => `<script>${js.replace(/<\/script/gi, "<\\/script")}</script>`)
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        response.end(output)
      } catch (error) {
        response.writeHead(500, { "content-type": "text/plain; charset=utf-8" })
        response.end(String(error))
      }
      return
    }
    const theme = url.searchParams.get("theme") === "light" ? "light" : "dark"
    const view = "flow"
    const screen = url.searchParams.get("screen") ?? ""
    const preset = url.searchParams.get("preset") ?? (theme === "light" ? "light" : "dark")
    const features = featuresFromQuery(url.searchParams.get("switches"))
    if (url.pathname === "/governance") {
      // Read-only ADR export for the preview host, built by the real shared module.
      const meetingId = url.searchParams.get("meetingId") ?? ""
      const meeting = mockSnapshot(view, preset, features).meetings.find((item) => item.id === meetingId)
      response.writeHead(200, { "content-type": "application/json; charset=utf-8" })
      if (!meeting) {
        response.end(JSON.stringify({ error: `会议不存在: ${meetingId}` }))
        return
      }
      const governance = await loadGovernanceModule()
      const generatedAt = new Date().toISOString()
      response.end(JSON.stringify({
        adr: { meetingId: meeting.id, markdown: governance.buildMeetingAdr(meeting, generatedAt), generatedAt },
      }))
      return
    }
    const snapshot = mockSnapshot(view, preset, features)
    if (screen === "idle") {
      for (const task of snapshot.tasks) {
        task.status = task.status === "failed" ? "failed" : "succeeded"
        task.finishedAt = new Date().toISOString()
        task.progress = { phase: "done", label: task.status === "failed" ? "失败" : "已完成" }
      }
      snapshot.runs[0].status = "completed"
      snapshot.scheduler = { ...snapshot.scheduler, runningCount: 0, queuedCount: 0, activeCwds: [], cwdBlockedQueued: 0 }
    }
    const page = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#17191d}iframe{display:block;width:100%;height:100%;border:0}</style></head><body><iframe id="app" src="/app"></iframe><script>
const initialSnapshot=${JSON.stringify(snapshot).replace(/</g, "\\u003c")};
const optionalCatalog=${JSON.stringify(optionalProviders).replace(/</g, "\\u003c")};
const screen=${JSON.stringify(screen)};
const simulate=${JSON.stringify(url.searchParams.get("simulate") === "1")};
const frame=document.getElementById('app');
let snapshot=initialSnapshot;
function send(message){frame.contentWindow.postMessage(message,'*')}
window.addEventListener('message',async event=>{
  if(event.source!==frame.contentWindow)return;
  const message=event.data;
  if(!message||message.jsonrpc!=='2.0')return;
  if(message.method==='ui/initialize'){
    send({jsonrpc:'2.0',id:message.id,result:{protocolVersion:'2026-01-26',hostInfo:{name:'Preview Host',version:'1.0'},hostCapabilities:{serverTools:{},downloadFile:{},openLinks:{},message:{},updateModelContext:{}},hostContext:{theme:'${theme}',displayMode:'fullscreen',availableDisplayModes:['fullscreen'],locale:'zh-CN',timeZone:'Asia/Shanghai',platform:'desktop',containerDimensions:{maxWidth:1400,maxHeight:900},deviceCapabilities:{hover:true,touch:false}}}});
    setTimeout(()=>send({jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[],structuredContent:{...snapshot,view:'预览'}}}),30);
    setTimeout(()=>{
      if(screen==='detail')frame.contentDocument?.querySelector('.flow-node[data-provider-id="codebuddy"] .flow-node-title')?.click();
      if(screen==='meetings')frame.contentDocument?.querySelectorAll('.view-tab')[1]?.click();
      if(screen.startsWith('settings')){
        frame.contentDocument?.querySelector('.settings-btn')?.click();
        if(screen==='settings-model'||screen==='settings-advanced')setTimeout(()=>{
          const doc=frame.contentDocument;
          doc?.querySelector('.provider-card[data-provider-id="codebuddy"] .provider-head-toggle')?.click();
          if(screen==='settings-model')setTimeout(()=>doc?.querySelector('.provider-card[data-provider-id="codebuddy"] input[role="combobox"]')?.focus(),200);
        },700);
        if(screen==='settings-catalog')setTimeout(()=>{
          frame.contentDocument?.querySelector('.provider-update-row')?.scrollIntoView({block:'center'});
        },1200);
        if(screen==='settings-install')setTimeout(()=>{
          const doc=frame.contentDocument;
          const select=doc?.querySelector('.provider-add-row select');
          if(select){select.value='minimax';select.dispatchEvent(new Event('change',{bubbles:true}))}
          [...(doc?.querySelectorAll('.provider-add-row button')??[])].find(button=>button.textContent.includes('添加 CLI'))?.click();
          setTimeout(()=>{
            const card=frame.contentDocument?.querySelector('.provider-card[data-provider-id="minimax"]');
            card?.querySelector('.provider-head-toggle')?.click();
            setTimeout(()=>{
              const button=[...(card?.querySelectorAll('.provider-actions button')??[])].find(item=>item.textContent.includes('一键安装'));
              button?.click();
              setTimeout(()=>card?.querySelector('.install-panel')?.scrollIntoView({block:'center'}),600);
            },500);
          },700);
        },900);
      }
    },900);
    return;
  }
  if(message.method==='ui/notifications/initialized')return;
  if(message.method==='tools/call'){
    const name=message.params?.name;
    const args=message.params?.arguments??{};
    let result={content:[],structuredContent:{}};
    if(name==='team_snapshot')result.structuredContent=snapshot;
    else if(name==='team_config_set'){
      const providers={...snapshot.config.providers};
      for(const [id,patch] of Object.entries(args.patch?.providers??{}))providers[id]={...providers[id],...patch};
      snapshot={...snapshot,config:{...snapshot.config,...args.patch,appearance:{...snapshot.config.appearance,...(args.patch?.appearance??{})},providers}};
      snapshot.revision++;
      result.structuredContent={config:snapshot.config};
    } else if(name==='team_provider_probe')result.structuredContent={health:snapshot.health[args.providerId]??snapshot.health.qwen};
    else if(name==='team_provider_models'){
      const modelsByProvider={
        claude:[{id:'sonnet',name:'Sonnet',source:'Claude 内置模型目录',origin:'vendor',isDefault:true},{id:'opus',name:'Opus',source:'Claude 内置模型目录',origin:'vendor'},{id:'haiku',name:'Haiku',source:'Claude 内置模型目录',origin:'vendor'},{id:'gateway-main',name:'Gateway Main',source:'.claude/settings.json',origin:'user'}],
        codex:[{id:'gpt-5.5',name:'GPT-5.5',source:'Codex 内置模型目录',origin:'vendor',isDefault:true},{id:'gpt-5.5-mini',name:'GPT-5.5 Mini',source:'Codex 内置模型目录',origin:'vendor'},{id:'gpt-test',name:'Local Test',source:'.codex/config.toml',origin:'user'}],
        opencode:[{id:'anthropic/claude-sonnet-5-5',name:'Claude Sonnet 5.5',source:'OpenCode 内置模型目录',origin:'vendor',isDefault:true},{id:'local/coder',name:'Local Coder',source:'.config/opencode/opencode.json',origin:'user'}],
        doubao:[{id:'doubao-code',name:'Doubao Code',source:'豆包内置模型目录',origin:'vendor',isDefault:true},{id:'doubao-local',name:'Local Doubao',source:'.doubao/config.json',origin:'user'}],
        kimi:[{id:'kimi-k2-code',name:'Kimi K2 Code',source:'Kimi 内置模型目录',origin:'vendor',isDefault:true},{id:'kimi-local',name:'Local Kimi',source:'.kimi/config.json',origin:'user'}],
        stepcode:[{id:'step-5-preview',name:'Step 5 Preview',source:'Step Code 内置模型目录',origin:'vendor',isDefault:true}],
        qwen:[{id:'qwen3-coder-plus',name:'Qwen3 Coder Plus',source:'Qwen 内置模型目录',origin:'vendor',isDefault:true},{id:'qwen3.7-plus',name:'Qwen3.7 Plus',source:'Qwen 内置模型目录',origin:'vendor'},{id:'qwen-local',name:'Qwen Local',source:'.qwen/settings.json',origin:'user'}],
        codebuddy:[{id:'claude-sonnet-5-5',name:'Claude Sonnet 5.5',source:'CLI 实时列表',origin:'vendor',isDefault:true},{id:'deepseek-flash',name:'DeepSeek Flash',source:'.codebuddy/settings.json',origin:'user'},{id:'custom-local:my-code-model',name:'My Code Model',source:'.codebuddy/models.json',origin:'user'},{id:'legacy-cache-model',name:'Legacy Cache',source:'CodeBuddy 厂商模型缓存',origin:'vendor'}],
        antigravity:[{id:'gemini-3.5-flash',name:'Gemini 3.5 Flash',source:'Antigravity 内置模型目录',origin:'vendor',isDefault:true}],
      };
      const providers=Object.fromEntries(Object.entries(modelsByProvider).map(([providerId,models])=>[providerId,{providerId,configuredModel:snapshot.config.providers[providerId]?.model??'',models,detail:'已读取 '+models.length+' 个模型'}]));
      result.structuredContent=args.providerId?{provider:providers[args.providerId]}:{providers};
    }
    else if(name==='team_provider_install'||name==='team_provider_update'){
      const provider=snapshot.config.providers[args.providerId];
      const kind=name==='team_provider_install'?'install':'update';
      const argv=(kind==='install'?provider?.commands?.install:provider?.commands?.update)??[];
      const job={id:'job_preview_'+Date.now(),providerId:args.providerId,kind,command:argv.join(' '),status:'running',lines:[],startedAt:new Date().toISOString()};
      snapshot={...snapshot,installJobs:[job,...(snapshot.installJobs??[]).filter(item=>item.providerId!==args.providerId)]};snapshot.revision++;
      const jobRef=job;let step=0;
      const timer=setInterval(()=>{
        step++;
        const text=step===1?'Resolving package metadata...':step===2?'Downloading and verifying...':'Configuring PATH and shims...';
        jobRef.lines.push({seq:jobRef.lines.length+1,at:new Date().toISOString(),stream:'stdout',text});
        snapshot.revision++;
        if(step>=3){
          clearInterval(timer);
          jobRef.status='succeeded';jobRef.finishedAt=new Date().toISOString();jobRef.exitCode=0;
          jobRef.lines.push({seq:jobRef.lines.length+1,at:new Date().toISOString(),stream:'system',text:'安装命令执行完成'});
          snapshot.health[args.providerId]={...(snapshot.health[args.providerId]??{providerId:args.providerId,auth:'unknown',authDetail:'预览'}),installed:true,version:'1.2.3',update:{status:'current',current:'1.2.3'}};
          snapshot.revision++;
        }
      },350);
      result.structuredContent={job};
    }
    else if(name==='team_provider_check_updates'){
      const ids=args.providerIds??Object.keys(snapshot.config.providers);
      for(const id of ids){if(snapshot.health[id])snapshot.health[id]={...snapshot.health[id],update:{...(snapshot.health[id].update??{}),status:id==='codebuddy'?'available':'current',current:'1.2.0',latest:id==='codebuddy'?'1.3.0':'1.2.0',source:'npm registry',channelMismatch:id==='codebuddy'}}}
      snapshot.revision++;
      result.structuredContent={health:snapshot.health};
    }
    else if(name==='team_task_detail')result.structuredContent={task:snapshot.tasks.find(task=>task.id===args.taskId)};
    else if(name==='team_meeting_create'){
      if(!args.cwd){result={isError:true,content:[{type:'text',text:'请先确认纪要目录'}],structuredContent:{needsInput:true}}}
      else {
      globalThis.__lastMeetingCwd=args.cwd;
      const participants=(args.participantIds??[]).map(id=>{const p=snapshot.config.providers[id];return{providerId:id,providerName:p?.name??id,color:p?.color,isSummarizer:id===args.summarizerProviderId}});
      const meeting={id:'meeting_preview_'+Date.now(),topic:args.topic,participants,summarizerProviderId:args.summarizerProviderId??participants[0]?.providerId,rounds:args.rounds??2,status:'running',createdAt:new Date().toISOString(),startedAt:new Date().toISOString(),currentRound:1,currentProviderId:participants[0]?.providerId,utterances:[],workspaceDir:args.cwd??'D:/workspace/demo',revision:1};
      snapshot={...snapshot,meetings:[meeting,...(snapshot.meetings??[])],activeMeetingId:meeting.id};snapshot.revision++;
      result.structuredContent={meeting};
      }
    }
    else if(name==='team_meeting_workspace')result.structuredContent={workspace:{dir:'D:/workspace/demo',source:'roots'}};
    else if(name==='team_meeting_stop'){
      const meeting=snapshot.meetings.find(item=>item.id===args.meetingId);
      if(meeting){meeting.status='stopped';meeting.finishedAt=new Date().toISOString();meeting.currentProviderId=undefined;snapshot.activeMeetingId=undefined;snapshot.revision++;}
      result.structuredContent={meeting};
    }
    else if(name==='team_meeting_detail')result.structuredContent={meeting:snapshot.meetings.find(item=>item.id===args.meetingId)};
    else if(name==='team_meeting_human_decision'){
      const meeting=snapshot.meetings.find(item=>item.id===args.meetingId);
      if(!meeting){result={isError:true,content:[{type:'text',text:'会议不存在'}]};}
      else if(snapshot.features?.chairGovernance===false){result={isError:true,content:[{type:'text',text:'主席治理开关已关闭：历史治理字段只读展示'}]};}
      else{
        const at=new Date().toISOString();
        if(args.action==='override'){
          meeting.decisionStatus='human_override';
          meeting.finalDecision={adoptedPoints:args.adoptedPoints??[],rejectedDissents:args.rejectedDissents??[],openRisks:args.openRisks??[],requiresHumanApproval:false};
        }else if(meeting.finalDecision){meeting.finalDecision={...meeting.finalDecision,requiresHumanApproval:false};}
        meeting.humanReview={action:args.action,note:args.note,at};
        snapshot.revision++;
        result.structuredContent={meeting};
      }
    }
    else if(name==='team_meeting_adr'){
      try{
        const response=await fetch('/governance?meetingId='+encodeURIComponent(args.meetingId));
        const payload=await response.json();
        if(payload.error){result={isError:true,content:[{type:'text',text:payload.error}]};}
        else result.structuredContent={adr:payload.adr};
      }catch(error){result={isError:true,content:[{type:'text',text:String(error)}]};}
    }
    else if(name==='team_meeting_list')result.structuredContent={meetings:snapshot.meetings};
    else if(name==='team_approve'){
      const task=snapshot.tasks.find(task=>task.id===args.taskId);
      if(task&&task.approval){task.status='running';task.approval={...task.approval,status:args.decision==='allow'?'approved':'denied',decision:args.decision,resolvedAt:new Date().toISOString()};task.progress={phase:'working',label:args.decision==='allow'?'授权通过，继续执行':'已拒绝授权'};snapshot.revision++;task.events.push({seq:task.events.length+1,at:new Date().toISOString(),type:'status',role:'system',text:args.decision==='allow'?'用户在控制台允许了一次 CLI 授权请求':'用户在控制台拒绝了 CLI 授权请求'})}
      result.structuredContent={task};
    } else if(name==='team_cancel'){
      const task=snapshot.tasks.find(task=>task.id===args.taskId); if(task){task.status='cancelled';task.progress={phase:'done',label:'已取消'};snapshot.revision++;} result.structuredContent={task};
    } else if(name==='team_send'){
      const task=snapshot.tasks.find(task=>task.id===args.taskId); if(task){task.status='queued';task.progress={phase:'queued',label:'追加指令排队中'};snapshot.revision++;} result.structuredContent={task};
    } else if(name==='team_provider_add'){
      const provider=optionalCatalog[args.providerId];
      if(provider){snapshot={...snapshot,config:{...snapshot.config,providers:{...snapshot.config.providers,[args.providerId]:provider}}};snapshot.revision++;}
      result.structuredContent={config:snapshot.config,provider};
    } else if(name==='team_provider_remove'){
      const providers={...snapshot.config.providers};delete providers[args.providerId];
      const health={...snapshot.health};delete health[args.providerId];
      snapshot={...snapshot,config:{...snapshot.config,providers},health,installJobs:(snapshot.installJobs??[]).filter(item=>item.providerId!==args.providerId)};snapshot.revision++;
      result.structuredContent={config:snapshot.config};
    } else if(name==='team_asset_upload')result.structuredContent={ref:'preview',mime:'image/png',bytes:1024,assets:snapshot.assets,config:snapshot.config};
    send({jsonrpc:'2.0',id:message.id,result});
    return;
  }
  if(message.method==='ui/open-link'){send({jsonrpc:'2.0',id:message.id,result:{}});return}
  if(message.method==='ui/download-file'){send({jsonrpc:'2.0',id:message.id,result:{isError:true}});return}
  if(message.id!==undefined)send({jsonrpc:'2.0',id:message.id,error:{code:-32601,message:'Preview method not supported'}});
});
if(simulate){
  let tick=0;
  setInterval(()=>{
    const task=snapshot.tasks.find(item=>item.status==='running');
    if(!task)return;
    tick+=1;
    task.events.push({seq:task.events.length+1,at:new Date().toISOString(),type:'message',role:'assistant',text:'实时事件 #'+tick});
    task.progress={phase:'working',label:'执行中 #'+tick};
    snapshot.revision+=1;
  },700);
}
</script></body></html>`
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    response.end(page)
  })
  await new Promise(resolve => server.listen(port, "127.0.0.1", resolve))
  const address = server.address()
  const actualPort = typeof address === "object" && address ? address.port : port
  return { server, url: `http://127.0.0.1:${actualPort}` }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const port = Number(process.argv[2] ?? 4179)
  const { url } = await startPreview(port)
  console.log(url)
}
