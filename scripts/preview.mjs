import { readdir, readFile } from "node:fs/promises"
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
  antigravityAcpTransport: false,
  doubaoAcpTransport: false,
  taskWatchdog: true,
  opencodeAcpTransport: false,
}

/** `?switches=flowDataSource:0,memberView:0` renders the degraded views. */
function featuresFromQuery(raw) {
  const features = { ...DEFAULT_FEATURES }
  for (const entry of String(raw ?? "").split(",")) {
    const [name, value] = entry.split(":").map((item) => item?.trim())
    if (name && name in features) features[name] = !(value === "0" || value === "false" || value === "off")
  }
  return features
}

const MATERIAL_PRESETS = ["obsidian-prism", "liquid-glass", "frosted-glass", "solid"]
const PALETTE_PRESETS = ["obsidian", "warm", "crystal", "alabaster"]
const ACCENT_PRESETS = ["cobalt", "cyan", "amber", "emerald", "iris"]
const PRESET_PALETTE = {
  graphite: "obsidian",
  forest: "obsidian",
  paper: "alabaster",
  mist: "crystal",
  obsidian: "obsidian",
  warm: "warm",
  crystal: "crystal",
  alabaster: "alabaster",
  dark: "obsidian",
  midnight: "obsidian",
  light: "alabaster",
  sand: "alabaster",
  sakura: "alabaster",
  parchment: "alabaster",
}
const PRESET_MATERIAL = {
  "obsidian-prism": "obsidian-prism",
  prism: "obsidian-prism",
  "liquid-glass": "liquid-glass",
  "frosted-glass": "frosted-glass",
  solid: "solid",
}

/**
 * Preview appearance query:
 * `?material=&palette=&accent=` are the 0.27.0 orthogonal dimensions; the
 * legacy `?preset=graphite|paper|mist|forest` still maps to its palette alias.
 */
function appearanceFromQuery(params, theme) {
  const presetRaw = params.get("preset")
  const preset = presetRaw ?? (theme === "light" ? "paper" : "graphite")
  const materialRaw = params.get("material") ?? ""
  const paletteRaw = params.get("palette") ?? ""
  const accentRaw = params.get("accent") ?? ""
  const material = MATERIAL_PRESETS.includes(materialRaw)
    ? materialRaw
    : PRESET_MATERIAL[preset] ?? "obsidian-prism"
  const palette = PALETTE_PRESETS.includes(paletteRaw)
    ? paletteRaw
    : PRESET_PALETTE[preset] ?? (theme === "light" ? "alabaster" : "obsidian")
  let accentPreset = "cobalt"
  let customAccentHex = ""
  if (ACCENT_PRESETS.includes(accentRaw)) accentPreset = accentRaw
  else if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(accentRaw)) {
    accentPreset = "custom"
    customAccentHex = accentRaw
  }
  return {
    catAssets: {},
    theme: preset,
    accentColor: "",
    backgroundColor: "",
    surfaceColor: "",
    material,
    palette,
    accentPreset,
    customAccentHex,
    glassBlur: 24,
    prismIntensity: 0.85,
  }
}

function mockSnapshot(defaultView = "chat", preset = "graphite", features = DEFAULT_FEATURES, appearance = appearanceFromQuery(new URLSearchParams(), preset === "paper" || preset === "mist" ? "light" : "dark")) {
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
      ...(index === 0 ? { instanceNumber: 1 } : {}),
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
      origin: index === 0 || index === 4 ? "chat" : "delegate",
      resumeMode: "native", skillIds: index === 0 ? ["implement-feature"] : index === 1 ? ["review-code"] : [],
      injectedSkills: index === 0 ? ["implement-feature"] : index === 1 ? ["review-code"] : [],
      events: [
        { seq: 1, at: new Date(now - 50000).toISOString(), type: "status", role: "system", text: "任务已排队" },
        { seq: 2, at: new Date(now - 45000).toISOString(), type: "status", role: "system", text: "CLI 会话已初始化" },
        { seq: 3, at: new Date(now - 40000).toISOString(), type: "status", role: "system", text: "CLI 会话已初始化" },
        { seq: 4, at: new Date(now - 30000).toISOString(), type: "message", role: "assistant", text: status === "failed" ? "启动失败：需要重新登录。" : "已完成上下文读取，正在处理任务。" },
        ...(index === 0 ? [
          { seq: 5, at: new Date(now - 25000).toISOString(), type: "tool", role: "assistant", text: "工具调用: Read src/ui/app.ts" },
          { seq: 6, at: new Date(now - 22000).toISOString(), type: "message", role: "assistant", text: "已定位任务卡与会话渲染入口。" },
          { seq: 7, at: new Date(now - 18000).toISOString(), type: "tool", role: "assistant", text: "工具调用: Edit src/ui/components/flow.ts" },
          { seq: 8, at: new Date(now - 12000).toISOString(), type: "message", role: "assistant", text: "正在把会话区嵌入任务卡并保持滚动位置。" },
        ] : []),
        ...(status === "succeeded" ? [{ seq: 9, at: new Date(now - 10000).toISOString(), type: "result", role: "assistant", text: "已完成修改并通过 12 项测试。" }] : []),
        ...(status === "failed" ? [{ seq: 9, at: new Date(now - 10000).toISOString(), type: "error", role: "system", text: "authentication required" }] : []),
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
  return {
    revision: 12,
    currentSessionId: "session_demo",
    config: { version: 1, selectionMode: "auto", maxParallel: 3, maxParallelPerProvider: 2, defaultView, dialogLayout: "right", chatSendKey: "enter", wsl: { enabled: false, distro: "", defaultCwd: "/root" }, trustedSkillDirectories: [], appearance, providers },
    runs: [{ id: "run_demo", title: "侧栏控制台演示", createdAt: new Date(now - 120000).toISOString(), taskIds: tasks.map(task => task.id), status: "running" }],
    tasks, health,
    installJobs: [],
    scheduler: { maxParallel: 3, maxParallelPerProvider: 2, runningCount: 1, queuedCount: 1, activeCwds: ["D:/workspace/demo"], cwdBlockedQueued: 0, activeByProvider: { [taskProviders[0]]: 1 }, readOnlyMode: false },
    skillCatalog: [
      { id: "implement-feature", name: "实现功能", description: "按验收标准完成一个明确功能并验证。", source: "builtin" },
      { id: "review-code", name: "代码审查", description: "只读审查需求、正确性、安全与测试。", source: "builtin" },
      { id: "test-change", name: "测试验证", description: "运行并补充聚焦测试与边界验证。", source: "builtin" },
      { id: "research-codebase", name: "代码调研", description: "只读追踪架构、数据流与根因。", source: "builtin" },
    ],
    assets: { cats: {} },
    features,
    serverIdentity: { pid: 4242, pidStartTime: new Date(now - 600000).toISOString(), startedAt: new Date(now - 600000).toISOString(), pluginRoot: "D:/workspace/demo/plugin", dataDir: "D:/workspace/demo/data", dataDirSource: "env_cli_team", sessionId: "session_demo" },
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
          .replace("/* APP_STYLE */", () => `<meta name="cli-team-nonce" content="preview-nonce" />\n<style>${css.replace(/<\/style/gi, "<\\/style")}</style>`)
          .replace("/* APP_SCRIPT */", () => `<script>${js.replace(/<\/script/gi, "<\\/script")}</script>`)
        const headers = { "content-type": "text/html; charset=utf-8" }
        if (url.searchParams.get("csp") === "strict") {
          headers["Content-Security-Policy"] = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; media-src data: blob:;"
        } else if (url.searchParams.get("csp") === "strict-nodata") {
          headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self'; font-src 'self'; connect-src 'self'"
        }
        response.writeHead(200, headers)
        response.end(output)
      } catch (error) {
        response.writeHead(500, { "content-type": "text/plain; charset=utf-8" })
        response.end(String(error))
      }
      return
    }
    if (url.pathname.startsWith("/assets/")) {
      const relative = url.pathname.slice("/assets/".length)
      if (/^[A-Za-z0-9._/-]+$/.test(relative) && !relative.split("/").includes("..")) {
        try {
          const bytes = await readFile(path.join(dist, "assets", relative))
          const ext = path.extname(relative).toLowerCase()
          const mime = ext === ".svg" ? "image/svg+xml" : ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "application/octet-stream"
          response.writeHead(200, { "content-type": mime })
          response.end(bytes)
          return
        } catch {}
      }
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" })
      response.end("Not found")
      return
    }
    const theme = url.searchParams.get("theme") === "light" ? "light" : "dark"
    // 默认落在对话页，仅显式 ?view=flow 时切到流程页
    const view = url.searchParams.get("view") === "flow" ? "flow" : "chat"
    const screen = url.searchParams.get("screen") ?? ""
    const preset = url.searchParams.get("preset") ?? (theme === "light" ? "paper" : "graphite")
    const features = featuresFromQuery(url.searchParams.get("switches"))
    const appearance = appearanceFromQuery(url.searchParams, theme)
    const failConfigSave = url.searchParams.get("failConfigSave") === "1"
    const readOnly = url.searchParams.get("readOnly") === "1"
    const usageState = url.searchParams.get("usageState") ?? ""
    const expireAfter = url.searchParams.get("expireAfter") === "1"
    const snapshot = mockSnapshot(view, preset, features, appearance)
    if (readOnly) {
      snapshot.scheduler = { ...snapshot.scheduler, readOnlyMode: true, readOnlyReason: "预览只读：磁盘写入被禁用" }
    }
    if (usageState) {
      const base = { providerId: "claude", input: 1000, cacheRead: 3000, cacheCreation: 500, output: 2000, cacheHitRate: 3000 / 4500, updatedAt: new Date().toISOString() }
      const usage =
        usageState === "partial"
          ? { ...base, status: "partial" }
          : usageState === "unreported"
            ? { status: "unreported", providerId: "doubao", input: 0, cacheRead: 0, cacheCreation: 0, output: 0, cacheHitRate: null, updatedAt: new Date().toISOString() }
            : { ...base, status: "verified" }
      const target = snapshot.tasks.find((task) => task.id === "task_demo_1")
      if (target) target.usage = usage
    }
    if (url.searchParams.get("avatarResource") === "1") {
      snapshot.config.providers.codebuddy.avatar = { source: "custom", customFile: "codebuddy_0123456789abcdef.svg", contentHash: "0123456789abcdef" }
    }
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
const failConfigSave=${JSON.stringify(failConfigSave)};
const simulate=${JSON.stringify(url.searchParams.get("simulate") === "1")};
const expireAfter=${JSON.stringify(expireAfter)};
const frame=document.getElementById('app');
let snapshot=initialSnapshot;
function send(message){frame.contentWindow.postMessage(message,'*')}
window.__snapshotCalls=0;window.__snapshotUnchangedCalls=0;window.__configPatches=[];window.__toolCalls=[];
const previewAvatarSvg='<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#ff00ff"/></svg>';
const avatarResourceError=${JSON.stringify(url.searchParams.get("avatarResourceError") === "1")};
window.__avatarResourceReads=0;window.__avatarToolReads=0;
window.addEventListener('message',async event=>{
  if(event.source!==frame.contentWindow)return;
  const message=event.data;
  if(!message||message.jsonrpc!=='2.0')return;
  if(message.method==='ui/initialize'){
    send({jsonrpc:'2.0',id:message.id,result:{protocolVersion:'2026-01-26',hostInfo:{name:'Preview Host',version:'1.0'},hostCapabilities:{serverTools:{},downloadFile:{},openLinks:{},message:{},updateModelContext:{}},hostContext:{theme:'${theme}',displayMode:'fullscreen',availableDisplayModes:['fullscreen'],locale:'zh-CN',timeZone:'Asia/Shanghai',platform:'desktop',containerDimensions:{maxWidth:1400,maxHeight:900},deviceCapabilities:{hover:true,touch:false}}}});
    setTimeout(()=>send({jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[],structuredContent:{...snapshot,view:'预览'}}}),30);
    setTimeout(()=>{
      if(screen==='detail')frame.contentDocument?.querySelector('.flow-node[data-provider-id="codebuddy"] .flow-node-title')?.click();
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
    if(expireAfter){setTimeout(()=>send({jsonrpc:'2.0',method:'ui/notifications/session-expired',params:{message:'会话已过期，请从终端重新打开控制台链接'}}),900);}
    return;
  }
  if(message.method==='ui/notifications/initialized')return;
  if(message.method==='resources/read'){
    const uri=String(message.params?.uri??'');
    window.__avatarResourceReads+=1;
    if(!avatarResourceError&&uri.startsWith('ui://cli-team-console/avatar/')){
      send({jsonrpc:'2.0',id:message.id,result:{contents:[{uri,mimeType:'image/svg+xml',blob:btoa(previewAvatarSvg)}]}});return;
    }
    send({jsonrpc:'2.0',id:message.id,error:{code:-32602,message:'preview avatar resource unavailable'}});return;
  }
  if(message.method==='tools/call'){
    const name=message.params?.name;
    const args=message.params?.arguments??{};
    // 记录所有 MCP 工具调用轨迹，供 UI 测试断言透传参数
    window.__toolCalls.push({name,args:JSON.parse(JSON.stringify(args))});
    if(name==='team_avatar_read'){
      window.__avatarToolReads+=1;
      if(avatarResourceError)send({jsonrpc:'2.0',id:message.id,result:{content:[],structuredContent:{mime:'image/svg+xml',dataBase64:btoa(previewAvatarSvg)}}});
      else send({jsonrpc:'2.0',id:message.id,result:{content:[],structuredContent:{},isError:true}});
      return;
    }
    let result={content:[],structuredContent:{}};
    if(name==='team_snapshot'){
      window.__snapshotCalls+=1;
      const since=args.sinceRevision;
      if(args.incremental===true&&typeof since==='number'&&since===snapshot.revision){
        window.__snapshotUnchangedCalls+=1;
        result.structuredContent={unchanged:true,revision:snapshot.revision};
      } else result.structuredContent=snapshot;
    }
    else if(name==='team_config_set'){
      const badKey=Object.keys(args).find(k=>k!=='patch');
      if(badKey){
        send({jsonrpc:'2.0',id:message.id,result:{isError:true,content:[{type:'text',text:'team_config_set 包含不支持的字段: '+badKey}]}});
        return;
      }
      if(!args.patch||typeof args.patch!=='object'||Array.isArray(args.patch)){
        send({jsonrpc:'2.0',id:message.id,result:{isError:true,content:[{type:'text',text:'team_config_set.patch 必须是对象'}]}});
        return;
      }
      if(failConfigSave){
        send({jsonrpc:'2.0',id:message.id,result:{isError:true,content:[{type:'text',text:'模拟保存失败'}]}});
        return;
      }
      window.__configPatches.push(args.patch);
      const providers={...snapshot.config.providers};
      for(const [id,patch] of Object.entries(args.patch?.providers??{})){
        providers[id]={...providers[id],...patch};
        if(!snapshot.health[id] && String(patch?.executable||'').startsWith('/')){
          snapshot.health[id]={providerId:id,installed:true,installState:'installed',version:'2.40.2',auth:'unknown',authDetail:'WSL',source:'wsl:Ubuntu-24.04',quota:{kind:'local_usage',label:'本地任务记录',value:'0 个任务',local:{total:0,active:0,succeeded:0,failed:0,cancelled:0}},update:{status:'unknown'},checkedAt:new Date().toISOString()};
        }
      }
      snapshot={...snapshot,config:{...snapshot.config,...args.patch,wsl:args.patch?.wsl?{...(snapshot.config.wsl??{enabled:false,distro:'',defaultCwd:'/root'}),...args.patch.wsl}:snapshot.config.wsl,appearance:{...snapshot.config.appearance,...(args.patch?.appearance??{})},providers}};
      snapshot.revision++;
      result.structuredContent={config:snapshot.config};
    } else if(name==='team_wsl_discover'){
      const d=args.distro||'Ubuntu-24.04';
      result.structuredContent={available:true,distros:['Ubuntu-24.04'],distro:d,commands:[{id:'qoder',name:'Qoder CLI',executable:'qodercli',path:'/usr/local/bin/qodercli',alreadyAdded:!!snapshot.config.providers['wsl-qoder']},{id:'doubao',name:'豆包 CLI',executable:'doubao',path:'/root/.nvm/versions/node/v26.15.0/lib/node_modules/@bytedance/doubao-cli/scripts/run.cjs',alreadyAdded:!!snapshot.config.providers['wsl-doubao']}]};
    } else if(name==='team_provider_probe')result.structuredContent={health:snapshot.health[args.providerId]??snapshot.health.qwen};
    else if(name==='team_provider_models'){
      const modelsByProvider={
        claude:[{id:'sonnet',name:'Sonnet',source:'Claude 内置模型目录',origin:'vendor',isDefault:true},{id:'opus',name:'Opus',source:'Claude 内置模型目录',origin:'vendor'},{id:'haiku',name:'Haiku',source:'Claude 内置模型目录',origin:'vendor'},{id:'gateway-main',name:'Gateway Main',source:'.claude/settings.json',origin:'user'}],
        codex:[{id:'gpt-5.5',name:'GPT-5.5',source:'Codex 内置模型目录',origin:'vendor',isDefault:true},{id:'gpt-5.5-mini',name:'GPT-5.5 Mini',source:'Codex 内置模型目录',origin:'vendor'},{id:'gpt-test',name:'Local Test',source:'.codex/config.toml',origin:'user'}],
        opencode:[{id:'opencode/big-pickle',name:'Big Pickle',source:'CLI 实时列表',origin:'vendor',isDefault:true,billing:'free',billingSource:'OpenCode Zen 定价页 https://opencode.ai/docs/zen/',contextMax:128000,contextSource:'config'},{id:'opencode/custom-paid',name:'Paid Model',source:'opencode.json',origin:'vendor',billing:'paid',billingSource:'opencode.json cost',contextMax:64000,contextSource:'config'},{id:'local/coder',name:'Local Coder',source:'.config/opencode/opencode.json',origin:'user',billing:'unknown',contextSource:'unknown'}],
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
    else if(name==='team_approve'){
      const task=snapshot.tasks.find(task=>task.id===args.taskId);
      if(task&&task.approval){task.status='running';task.approval={...task.approval,status:args.decision==='allow'?'approved':'denied',decision:args.decision,resolvedAt:new Date().toISOString()};task.progress={phase:'working',label:args.decision==='allow'?'授权通过，继续执行':'已拒绝授权'};snapshot.revision++;task.events.push({seq:task.events.length+1,at:new Date().toISOString(),type:'status',role:'system',text:args.decision==='allow'?'用户在控制台允许了一次 CLI 授权请求':'用户在控制台拒绝了 CLI 授权请求'})}
      result.structuredContent={task};
    } else if(name==='team_watchdog_decision'){
      const task=snapshot.tasks.find(task=>task.id===args.taskId);
      if(task){ if(task.watchdogPrompt){const p=task.watchdogPrompt;task.watchdogPrompt=undefined;task.events.push({seq:task.events.length+1,at:new Date().toISOString(),type:'status',role:'system',text:'看门狗：用户选择 '+args.action+'（预览）',data:{kind:'watchdog_decision',action:args.action,promptId:p.id}});if(args.action==='terminate'){task.status='failed';task.watchdogTerminated=true;task.error='看门狗：用户确认终止；已保留完整日志与现场（预览）。';task.progress={phase:'done',label:'失败'}}} snapshot.revision++;} result.structuredContent={task};
    } else if(name==='team_cancel'){
      const task=snapshot.tasks.find(task=>task.id===args.taskId); if(task){task.status='cancelled';task.progress={phase:'done',label:'已取消'};snapshot.revision++;} result.structuredContent={task};
    } else if(name==='team_send'){
      const task=snapshot.tasks.find(task=>task.id===args.taskId);
      if(task){
        if(args.model)task.model=args.model;
        if(args.reasoningEffort!==undefined)task.reasoningEffort=args.reasoningEffort;
        if(args.contextWindow!==undefined)task.contextWindow=args.contextWindow;
        if(args.mode==='read'||args.mode==='edit')task.mode=args.mode;
        if(Array.isArray(args.skillIds))task.skillIds=args.skillIds;
        if(args.prompt){
          task.events.push({seq:task.events.length+1,at:new Date().toISOString(),type:'message',role:'user',text:args.prompt});
          task.events.push({seq:task.events.length+1,at:new Date().toISOString(),type:'message',role:'assistant',text:'已收到追加指令：'+String(args.prompt).slice(0,80)});
        }
        task.status='succeeded';task.progress={phase:'done',label:'已完成'};snapshot.revision++;
      }
      result.structuredContent={task};
    } else if(name==='team_chat_resources'){
      const providerId=args.providerId??Object.keys(snapshot.config.providers).find(id=>snapshot.config.providers[id]?.enabled);
      const skills=(snapshot.skillCatalog??[]).map(item=>({id:item.id,name:item.name,description:item.description,source:item.source,originLabel:item.source==='builtin'?'内置技能':'受信目录',providerId}));
      const mcpServers=[
        {name:'filesystem',transport:'stdio',source:'内置示例',snippet:'{ "mcpServers": { "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "<workspace>"] } } }'},
        {name:'github',transport:'http',source:'宿主 Agent',snippet:'{ "mcpServers": { "github": { "type": "http", "url": "https://api.githubcopilot.com/mcp/" } } }'},
      ];
      const workspaceRoots=[...new Set(snapshot.tasks.map(task=>task.cwd).filter(Boolean))];
      result.structuredContent={providerId,skills,mcpServers,workspaceRoots};
    } else if(name==='team_chat_close'){
      const task=snapshot.tasks.find(task=>task.id===args.taskId);
      if(task){task.acpWarmActive=false;task.status='cancelled';task.progress={phase:'done',label:'会话已关闭'};task.events.push({seq:task.events.length+1,at:new Date().toISOString(),type:'status',role:'system',text:'对话会话已在控制台关闭'});snapshot.revision++;}
      result.structuredContent={closed:true,task};
    } else if(name==='team_delegate'){
      const rawTasks=Array.isArray(args.tasks)?args.tasks:[];
      for(let i=0;i<rawTasks.length;i++){
        if(rawTasks[i]&&typeof rawTasks[i]==='object'&&Object.prototype.hasOwnProperty.call(rawTasks[i],'worktree')){
          send({jsonrpc:'2.0',id:message.id,result:{isError:true,content:[{type:'text',text:'tasks['+i+'] 包含不支持的字段: worktree'}]}});
          return;
        }
      }
      const item=rawTasks[0]??args;
      const providerId=item.providerId??Object.keys(snapshot.config.providers)[0];
      const provider=snapshot.config.providers[providerId]??{};
      const nowIso=new Date().toISOString();
      const task={
        id:'task_chat_'+Date.now(),runId:'run_chat_'+Date.now(),sessionId:snapshot.currentSessionId??'session_demo',
        providerId,providerName:provider.name??providerId,title:String(item.title??item.prompt??'新对话').slice(0,40),prompt:item.prompt??'',
        mode:item.mode??'read',model:item.model??provider.model??'',reasoningEffort:item.reasoningEffort??provider.reasoningEffort??'',contextWindow:item.contextWindow??provider.contextWindow??'',
        status:'succeeded',createdAt:nowIso,startedAt:nowIso,finishedAt:nowIso,cwd:item.cwd??'D:/workspace/demo',dependsOn:[],executionMode:'standalone',resumeMode:providerId==='antigravity'?'native':'context',origin:item.origin??'chat',acpWarmActive:providerId==='antigravity',
        skillIds:item.skillIds??[],injectedSkills:item.skillIds??[],
        events:[{seq:1,at:nowIso,type:'status',role:'system',text:'对话会话已创建'},{seq:2,at:nowIso,type:'message',role:'assistant',text:'已接收你的请求：'+String(item.prompt??'').slice(0,80)}],
        progress:{phase:'done',label:'已完成'},
      };
      const run={id:task.runId,title:args.title??task.title,createdAt:nowIso,taskIds:[task.id],status:'completed',executionMode:'standalone'};
      snapshot={...snapshot,runs:[...snapshot.runs,run],tasks:[...snapshot.tasks,task]};snapshot.revision++;
      result.structuredContent={run,tasks:[task],task};
    } else if(name==='team_conductor_meeting'){
      const rawWorkers=Array.isArray(args.workerProviderIds)?args.workerProviderIds:[];
      const workers=rawWorkers.map(spec=>typeof spec==='string'?{providerId:spec}:spec&&typeof spec==='object'?spec:null).filter(spec=>spec&&typeof spec.providerId==='string');
      const overrides=args.workerOverrides&&typeof args.workerOverrides==='object'&&!Array.isArray(args.workerOverrides)?args.workerOverrides:{};
      const nowIso=new Date().toISOString();
      const runId='run_meeting_'+Date.now();
      const overrideFor=(pid,spec)=>{
        const base=overrides[pid]&&typeof overrides[pid]==='object'?overrides[pid]:{};
        const pick=(key)=>spec[key]!==undefined?spec[key]:base[key];
        return {model:pick('model'),reasoningEffort:pick('reasoningEffort'),contextWindow:pick('contextWindow')};
      };
      const mTasks=workers.map((spec,i)=>{
        const pid=spec.providerId,ov=overrideFor(pid,spec);
        return {
          id:'task_meeting_'+Date.now()+'_'+i,runId,sessionId:snapshot.currentSessionId??'session_demo',
          providerId:pid,providerName:snapshot.config.providers[pid]?.name??pid,
          title:String(args.topic??'团队会议').slice(0,40),prompt:String(args.topic??''),mode:'read',
          model:ov.model??snapshot.config.providers[pid]?.model??'',reasoningEffort:ov.reasoningEffort??snapshot.config.providers[pid]?.reasoningEffort??'',contextWindow:ov.contextWindow??snapshot.config.providers[pid]?.contextWindow??'',
          status:'succeeded',createdAt:nowIso,startedAt:nowIso,finishedAt:nowIso,
          cwd:args.cwd??'D:/workspace/demo',dependsOn:[],executionMode:'parallel',attempt:1,resumeMode:'none',origin:'delegate',
          skillIds:[],injectedSkills:[],events:[{seq:1,at:nowIso,type:'message',role:'assistant',text:'参会意见（预览）'}],
          progress:{phase:'done',label:'已完成'},
        };
      });
      const run={id:runId,title:String(args.topic??'团队会议').slice(0,40),createdAt:nowIso,taskIds:mTasks.map(t=>t.id),status:'completed',executionMode:'parallel'};
      snapshot={...snapshot,runs:[...snapshot.runs,run],tasks:[...snapshot.tasks,...mTasks]};snapshot.revision++;
      result.structuredContent={meeting:{title:run.title,mode:args.mode??'parallel',conductorProviderId:args.conductorProviderId,workerProviderIds:workers.map(spec=>spec.providerId),workerOverrides:overrides},run,tasks:mTasks};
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
    else if(name==='team_review_changes'){
      result.structuredContent={taskId:args.taskId,worktreePath:'D:/plugin-data/worktrees/task_demo_1',branch:'cli-team/task_demo_1',repoRoot:'D:/workspace/demo',files:[{path:'src/demo.ts',status:'M',added:2,deleted:1}],diff:'diff --git a/src/demo.ts b/src/demo.ts\\n@@ -1,2 +1,3 @@\\n-old\\n+new\\n+added',diffTruncated:false,totalDiffBytes:64};
    } else if(name==='team_merge_preview'){
      result.structuredContent={taskId:args.taskId,worktreePath:'D:/plugin-data/worktrees/task_demo_1',branch:'cli-team/task_demo_1',repoRoot:'D:/workspace/demo',beforeHead:'1111111',worktreeHead:'2222222',hasUncommittedChanges:true,dirtyWorkspace:false,dirtyFiles:[],hasConflicts:false,conflictFiles:[],canMerge:true,confirmToken:'mrg_preview_token',changedFiles:[{path:'src/demo.ts',status:'M'}]};
    } else if(name==='team_merge_apply'){
      const task=snapshot.tasks.find(t=>t.id===args.taskId);
      const mergeState={status:'merged',mergedAt:new Date().toISOString(),beforeHead:'1111111',worktreeHead:'2222222',mergeCommit:'abcdef1234567',backupRef:'refs/cli-team-backup/'+args.taskId,worktreeRemoved:Boolean(args.removeWorktree&&args.confirmRemoveWorktree)};
      if(task){task.mergeState=mergeState;snapshot.revision++;}
      result.structuredContent={taskId:args.taskId,status:'merged',repoRoot:'D:/workspace/demo',beforeHead:'1111111',worktreeHead:'2222222',mergeCommit:'abcdef1234567',backupRef:'refs/cli-team-backup/'+args.taskId,mergedAt:mergeState.mergedAt,worktreeRemoved:mergeState.worktreeRemoved};
    } else if(name==='team_merge_undo'){
      const task=snapshot.tasks.find(t=>t.id===args.taskId);
      if(task&&task.mergeState){task.mergeState={...task.mergeState,status:'reverted',revertedAt:new Date().toISOString(),revertCommit:'fedcba7654321',undoMethod:'revert'};snapshot.revision++;}
      result.structuredContent={taskId:args.taskId,status:'reverted',method:'revert',mergeCommit:'abcdef1234567',revertCommit:'fedcba7654321',revertedAt:new Date().toISOString()};
    } else if(name==='team_playbook_list'){
      result.structuredContent={playbooks:[
        {id:'code-review-panel',title:'多 CLI 代码审查评审席',description:'并行只读代码审查并汇总结论',executionMode:'parallel',mode:'read',recommendedCount:3,stepLabels:['并行审查 #1','并行审查 #2','并行审查 #3']},
        {id:'plan-pk',title:'多 CLI 方案对比 PK',description:'并行产出多套独立技术方案',executionMode:'parallel',mode:'read',recommendedCount:2,stepLabels:['方案 A','方案 B']},
        {id:'pipeline',title:'串行流水线：规划 → 实现 → 审查',description:'DAG 串联三步流水线',executionMode:'serial',mode:'edit',recommendedCount:3,stepLabels:['1/3 规划','2/3 实现','3/3 审查']},
      ]};
    } else if(name==='team_playbook_run'){
      const ids=Array.isArray(args.providerIds)&&args.providerIds.length?args.providerIds:['codebuddy','claude'];
      const nowIso=new Date().toISOString();
      const runId='run_pb_'+Date.now();
      const pbTasks=ids.slice(0,2).map((pid,i)=>({
        id:'task_pb_'+Date.now()+'_'+i,runId,sessionId:snapshot.currentSessionId??'session_demo',providerId:pid,providerName:snapshot.config.providers[pid]?.name??pid,
        title:String(args.playbookId)+' · '+pid,prompt:args.prompt??'',mode:'read',model:snapshot.config.providers[pid]?.model??'',status:'succeeded',createdAt:nowIso,startedAt:nowIso,finishedAt:nowIso,cwd:'D:/workspace/demo',dependsOn:[],executionMode:'parallel',attempt:1,resumeMode:'none',skillIds:[],injectedSkills:[],events:[],result:'已产出对比结论（预览示例）',progress:{phase:'done',label:'已完成'},
      }));
      const run={id:runId,title:String(args.playbookId),createdAt:nowIso,taskIds:pbTasks.map(t=>t.id),status:'completed',executionMode:'parallel'};
      snapshot={...snapshot,runs:[...snapshot.runs,run],tasks:[...snapshot.tasks,...pbTasks]};snapshot.revision++;
      result.structuredContent={playbookId:args.playbookId,run,tasks:pbTasks};
    } else if(name==='team_doctor'){
      result.structuredContent={generatedAt:new Date().toISOString(),overallStatus:'healthy',environment:{nodeVersion:'v26.13.1',gitVersion:'git version 2.54.0',platform:'win32',arch:'x64',dataDirSource:'env_cli_team',readOnlyMode:false,wslEnabled:false},providers:[{providerId:'qoder',name:'Qoder CLI',enabled:true,installed:true,version:'1.1.111',auth:'logged_in',authDetail:'已登录'}],issues:[],sanitizedTextSummary:'环境诊断（healthy）：Node v26.13.1，Git git version 2.54.0，写锁=主写\\n- Qoder CLI (qoder): installed 1.1.111 | auth=logged_in (已登录)\\n所有检查项均正常，未发现异常。'};
    }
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
