import type { BuiltinProviderId, ProviderCommands } from "./types.js"

export type ProviderIntegration = "verified" | "documented" | "unverified" | "deprecated"

export interface ProviderCatalogEntry {
  id: BuiltinProviderId
  name: string
  executable: string
  color: string
  group: "core" | "optional"
  description: string
  /** Official install/deployment documentation page (安装文档). */
  installUrl: string
  /** Official product homepage (官网), distinct from the install docs. */
  homepageUrl: string
  updateUrl: string
  commands: ProviderCommands
  integration: ProviderIntegration
  /** Arguments placed before the prompt for generic text CLIs. Defaults to ["-p"]. */
  promptArgs?: string[]
  /** Whether this CLI supports a non-interactive single-turn run usable by meetings. */
  headless?: boolean
  /** Individual-developer availability: yes | conditional | no (from the 0.10.0 audit). */
  individualUse?: "yes" | "conditional" | "no"
  /** Human-readable availability caveat shown in settings. */
  individualUseNotice?: string
  /** Shown when no public update endpoint exists (checkUpdate intentionally empty). */
  updateCheckNote?: string
  /** Enable late-orphan process sweeping (agy leaves background processes). */
  orphanSweep?: boolean
  /** Image names swept by name (unique to this CLI). */
  orphanImages?: string[]
}

function commands(input: Partial<ProviderCommands>): ProviderCommands {
  return {
    version: input.version ?? ["--version"],
    auth: input.auth ?? [],
    install: input.install ?? [],
    update: input.update ?? [],
    checkUpdate: input.checkUpdate ?? [],
    quota: input.quota ?? [],
    models: input.models ?? [],
    meetingArgs: input.meetingArgs ?? [],
  }
}

const POWERSHELL = "powershell"
const PS_FLAGS = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command"]
const WINGET_FLAGS = ["--exact", "--accept-package-agreements", "--accept-source-agreements", "--silent"]

/**
 * Built-in CLI catalog, 0.11.1 edition.
 *
 * Data source: artifacts/research-0.10.0/tool-audit.json (2026-12-03).
 * 17 tools: 14 audited keeps + doubao/antigravity restored + qoder added (trae removed again)
 * (with individual-use warnings); still removed: iflow, crush, amp, cursor,
 * continue (plus legacy gemini).
 *
 * Notes that must stay visible (audit section 6 — not yet verified on a real
 * machine; S5 will confirm):
 * - opencode: docs say Windows package managers are unsupported, yet the npm
 *   package ships a win32 binary — npm channel kept, pending S5.
 * - goose: `run -t` flag spelling comes from official CLI usage; verify in S5.
 * - droid: `droid update` is documented in CLI references only; verify in S5.
 */
export const PROVIDER_CATALOG: ProviderCatalogEntry[] = [
  {
    id: "claude",
    name: "Claude Code",
    executable: "claude",
    color: "#d97757",
    group: "core",
    description: "Anthropic Claude Code。首选官方 PowerShell 安装器；npm 备选（npm install -g @anthropic-ai/claude-code@latest，需 Node 22+）。",
    installUrl: "https://code.claude.com/docs/en/setup",
    homepageUrl: "https://code.claude.com/",
    updateUrl: "https://code.claude.com/docs/en/setup",
    integration: "documented",
    headless: true,
    commands: commands({
      auth: ["auth", "status"],
      install: [POWERSHELL, ...PS_FLAGS, "irm https://claude.ai/install.ps1 | iex"],
      update: ["claude", "update"],
      checkUpdate: ["npm", "view", "@anthropic-ai/claude-code", "version"],
    }),
  },
  {
    id: "codex",
    name: "Codex",
    executable: "codex",
    color: "#10a37f",
    group: "core",
    description: "OpenAI Codex CLI。npm 首选（winget OpenAI.Codex 备选）；无 codex update 子命令。",
    installUrl: "https://developers.openai.com/codex/cli/",
    homepageUrl: "https://openai.com/codex/",
    updateUrl: "https://developers.openai.com/codex/cli/",
    integration: "documented",
    headless: true,
    commands: commands({
      auth: ["login", "status"],
      install: ["npm", "install", "-g", "@openai/codex@latest"],
      update: ["npm", "install", "-g", "@openai/codex@latest"],
      checkUpdate: ["npm", "view", "@openai/codex", "version"],
    }),
  },
  {
    id: "codebuddy",
    name: "CodeBuddy Code",
    executable: "codebuddy",
    color: "#2563eb",
    group: "core",
    description: "腾讯 CodeBuddy Code。headless 需要 -y（--dangerously-skip-permissions），否则写操作会被阻止。",
    installUrl: "https://www.codebuddy.cn/docs/cli/installation",
    homepageUrl: "https://www.codebuddy.cn/",
    updateUrl: "https://www.codebuddy.cn/docs/cli/installation",
    integration: "verified",
    headless: true,
    commands: commands({
      install: ["npm", "install", "-g", "@tencent-ai/codebuddy-code@latest"],
      update: ["codebuddy", "update"],
      checkUpdate: ["npm", "view", "@tencent-ai/codebuddy-code", "version"],
      models: ["--help"],
      meetingArgs: ["--tools", ""],
    }),
  },
  {
    id: "qwen",
    name: "QwenCode",
    executable: "qwen",
    color: "#615ced",
    group: "core",
    description: "Alibaba Qwen Code。headless 使用 --approval-mode plan/auto（官方无 auto-edit）；更新走 npm 重装。",
    installUrl: "https://qwenlm.github.io/qwen-code-docs/en/users/quickstart/",
    homepageUrl: "https://qwen.ai/qwencode",
    updateUrl: "https://qwenlm.github.io/qwen-code-docs/en/users/quickstart/",
    integration: "documented",
    headless: true,
    commands: commands({
      install: ["npm", "install", "-g", "@qwen-code/qwen-code@latest"],
      update: ["npm", "install", "-g", "@qwen-code/qwen-code@latest"],
      checkUpdate: ["npm", "view", "@qwen-code/qwen-code", "version"],
    }),
  },
  {
    id: "doubao",
    name: "豆包 CLI",
    executable: "doubao",
    color: "#e05252",
    group: "core",
    description: "字节跳动豆包 CLI。用户实测个人账号可用；官方文档仍写需团队/企业订阅；npm 安装需显式 registry；支持 model list 实时模型列表。",
    installUrl: "https://www.doubao.com/work/docs/zh-cn/doubao-cli",
    homepageUrl: "https://www.doubao.com/work/",
    updateUrl: "https://www.doubao.com/work/docs/zh-cn/doubao-cli",
    integration: "documented",
    promptArgs: ["-p"],
    headless: true,
    individualUse: "yes",
    commands: commands({
      install: ["npm", "install", "-g", "@bytedance/doubao-cli@latest", "--registry=https://registry.npmjs.org/"],
      update: ["npm", "install", "-g", "@bytedance/doubao-cli@latest", "--registry=https://registry.npmjs.org/"],
      checkUpdate: ["npm", "view", "@bytedance/doubao-cli", "version"],
      models: ["model", "list", "--output-format", "json"],
    }),
  },
  {
    id: "kimi",
    name: "Kimi Code",
    executable: "kimi",
    color: "#8b5cf6",
    group: "core",
    description: "Moonshot Kimi Code。首选官方 PowerShell 安装器；npm 备选（需 Node 22.19+）。",
    installUrl: "https://www.kimi.com/help/kimi-code/cli-getting-started",
    homepageUrl: "https://www.kimi.com/code",
    updateUrl: "https://www.kimi.com/help/kimi-code/cli-getting-started",
    integration: "documented",
    promptArgs: ["-p"],
    headless: true,
    commands: commands({
      install: [POWERSHELL, ...PS_FLAGS, "irm https://code.kimi.com/kimi-code/install.ps1 | iex"],
      update: ["kimi", "upgrade"],
      checkUpdate: ["npm", "view", "@moonshot-ai/kimi-code", "version"],
    }),
  },
  {
    id: "stepcode",
    name: "Step Code",
    executable: "step",
    color: "#14b8a6",
    group: "core",
    description: "阶跃星辰 Step Code。headless 使用 step -p（文本输出）；Windows 支持为 beta。",
    installUrl: "https://platform.stepfun.com/docs/zh/step-code/quickstart",
    homepageUrl: "https://platform.stepfun.com/",
    updateUrl: "https://platform.stepfun.com/docs/zh/step-code/quickstart",
    integration: "documented",
    promptArgs: ["-p"],
    headless: true,
    commands: commands({
      install: [POWERSHELL, ...PS_FLAGS, "irm https://static-openapi.stepfun.com/stepcode/install.ps1 | iex"],
      update: ["step", "update"],
      checkUpdate: ["curl", "-fsSL", "https://static-openapi.stepfun.com/stepcode/latest.json"],
    }),
  },
  {
    id: "opencode",
    name: "OpenCode",
    executable: "opencode",
    color: "#64748b",
    group: "core",
    description: "OpenCode terminal agent。npm 包为 @opencode/cli（2.x）；官方文档称不支持 Windows 包管理器但 npm 含 win32 二进制，渠道待 S5 真机核验。",
    installUrl: "https://opencode.ai/docs/",
    homepageUrl: "https://opencode.ai/",
    updateUrl: "https://opencode.ai/docs/",
    integration: "documented",
    headless: true,
    // opencode 非交互入口是 `run <message>`（无 -p），默认回退成 -p 会让它进 TUI 挂起。
    promptArgs: ["run"],
    commands: commands({
      auth: ["auth", "list", "--format", "json"],
      install: ["npm", "install", "-g", "@opencode/cli@latest"],
      update: ["opencode", "upgrade"],
      checkUpdate: ["npm", "view", "@opencode/cli", "version"],
      models: ["models"],
      meetingArgs: ["--agent", "plan"],
    }),
  },
  {
    id: "antigravity",
    name: "Antigravity",
    executable: "agy",
    color: "#4285f4",
    group: "core",
    description: "Google Antigravity CLI。香港/澳门/台湾可用；中国大陆不在官方支持清单；个人 Google 账号可用；官方允许未修改 CLI 以 headless 方式被 harness 调用；支持 agy models 实时模型列表。",
    installUrl: "https://antigravity.google/docs/getting-started?tab=cli",
    homepageUrl: "https://antigravity.google/",
    updateUrl: "https://antigravity.google/docs/getting-started?tab=cli",
    integration: "documented",
    promptArgs: ["-p"],
    headless: true,
    individualUse: "conditional",
    individualUseNotice: "依据官方支持地区清单：香港/澳门/台湾在列，中国大陆不在列；个人 Google 账号可用。必须使用官方未修改 CLI，不得外带凭据、改造成裸模型代理或共享权益。",
    updateCheckNote: "无公开版本端点（官方未提供版本查询接口）；一键更新仍可用（agy update）。",
    orphanSweep: true,
    orphanImages: ["agy.exe", "agy"],
    commands: commands({
      install: [POWERSHELL, ...PS_FLAGS, "irm https://antigravity.google/cli/install.ps1 | iex"],
      update: ["agy", "update"],
      checkUpdate: [],
      quota: ["usage", "--output-format", "json"],
      models: ["models"],
      meetingArgs: ["--mode", "plan"],
    }),
  },
  {
    id: "minimax",
    name: "MiniMax Code",
    executable: "mcode",
    color: "#f23f5d",
    group: "optional",
    description: "MiniMax Code。headless 入口 mcode exec；无官方 update 子命令，重跑官方安装器。",
    installUrl: "https://code.minimax.cn/docs/cli/quick-start",
    homepageUrl: "https://agent.minimaxi.com/",
    updateUrl: "https://code.minimax.cn/docs/cli/quick-start",
    integration: "documented",
    promptArgs: ["exec"],
    headless: true,
    commands: commands({
      install: [POWERSHELL, ...PS_FLAGS, "irm https://filecdn.minimax.chat/public/install.ps1 | iex"],
      update: [POWERSHELL, ...PS_FLAGS, "irm https://filecdn.minimax.chat/public/install.ps1 | iex"],
      checkUpdate: ["npm", "view", "@minimax-ai/code", "version"],
    }),
  },
  {
    id: "mimo",
    name: "小米 MiMo Code",
    executable: "mimo",
    color: "#ff6900",
    group: "optional",
    description: "小米 MiMo Code（产品真实存在，可执行文件 mimo）。headless 入口 mimo run --format json。",
    installUrl: "https://mimo.xiaomi.com/zh/mimocode/install",
    homepageUrl: "https://mimo.xiaomi.com/",
    updateUrl: "https://mimo.xiaomi.com/zh/mimocode/install",
    integration: "documented",
    promptArgs: ["run", "--format", "json"],
    headless: true,
    commands: commands({
      install: [POWERSHELL, ...PS_FLAGS, "irm https://mimo.xiaomi.com/install.ps1 | iex"],
      update: ["mimo", "upgrade"],
      checkUpdate: ["npm", "view", "@mimo-ai/cli", "version"],
    }),
  },
  {
    id: "aider",
    name: "Aider",
    executable: "aider",
    color: "#22c55e",
    group: "optional",
    description: "Aider pair programmer。headless 使用 --message --yes（纯文本输出）；更新检测走 PyPI JSON。",
    installUrl: "https://aider.chat/docs/install.html",
    homepageUrl: "https://aider.chat/",
    updateUrl: "https://aider.chat/docs/install.html",
    integration: "documented",
    promptArgs: ["--message", "--yes"],
    headless: true,
    commands: commands({
      install: [POWERSHELL, ...PS_FLAGS, "irm https://aider.chat/install.ps1 | iex"],
      update: [POWERSHELL, ...PS_FLAGS, "irm https://aider.chat/install.ps1 | iex"],
      checkUpdate: ["curl", "-fsSL", "https://pypi.org/pypi/aider-chat/json"],
    }),
  },
  {
    id: "copilot",
    name: "GitHub Copilot CLI",
    executable: "copilot",
    color: "#6e40c9",
    group: "optional",
    description: "GitHub Copilot CLI。headless 使用 copilot -p；VS Code 可能提供同名 shim，检测需版本二次校验。",
    installUrl: "https://docs.github.com/en/copilot/how-tos/copilot-cli/cli-getting-started",
    homepageUrl: "https://github.com/features/copilot",
    updateUrl: "https://docs.github.com/en/copilot/how-tos/copilot-cli/cli-getting-started",
    integration: "documented",
    promptArgs: ["-p"],
    headless: true,
    commands: commands({
      install: ["winget", "install", "--id", "GitHub.Copilot", ...WINGET_FLAGS],
      update: ["winget", "upgrade", "--id", "GitHub.Copilot", ...WINGET_FLAGS],
      checkUpdate: ["npm", "view", "@github/copilot", "version"],
    }),
  },
  {
    id: "goose",
    name: "Goose",
    executable: "goose",
    color: "#f59e0b",
    group: "optional",
    description: "Block Goose。headless 入口 goose run -t（-t 拼写待 S5 用 --help 核验）；安装用 winget。",
    installUrl: "https://goose-docs.ai/docs/getting-started/installation/",
    homepageUrl: "https://goose-docs.ai/",
    updateUrl: "https://goose-docs.ai/docs/getting-started/installation/",
    integration: "documented",
    promptArgs: ["run", "-t"],
    headless: true,
    commands: commands({
      install: ["winget", "install", "--id", "AgenticAIFoundation.gooseCLI", ...WINGET_FLAGS],
      update: ["goose", "update"],
      checkUpdate: ["curl", "-fsSL", "https://api.github.com/repos/aaif-goose/goose/releases/latest"],
    }),
  },
  {
    id: "droid",
    name: "Factory Droid",
    executable: "droid",
    color: "#ef4444",
    group: "optional",
    description: "Factory Droid。headless 使用 droid exec --json；droid update 来自 CLI 参考，待 S5 核验。",
    installUrl: "https://docs.factory.com/droid-cli/quickstart",
    homepageUrl: "https://factory.com/",
    updateUrl: "https://docs.factory.com/droid-cli/quickstart",
    integration: "documented",
    promptArgs: ["exec", "--json"],
    headless: true,
    commands: commands({
      install: [POWERSHELL, ...PS_FLAGS, "irm https://app.factory.ai/cli/windows | iex"],
      update: ["droid", "update"],
      checkUpdate: ["curl", "-fsSL", "https://app.factory.ai/cli/windows"],
    }),
  },
  {
    id: "cline",
    name: "Cline CLI",
    executable: "cline",
    color: "#10b981",
    group: "optional",
    description: "Cline CLI。提示词为位置参数，--json 触发 headless；-p 是 Plan 模式，不能当作 print。",
    installUrl: "https://docs.cline.bot/getting-started/installing-cline",
    homepageUrl: "https://cline.bot/",
    updateUrl: "https://docs.cline.bot/getting-started/installing-cline",
    integration: "documented",
    promptArgs: [],
    headless: true,
    commands: commands({
      install: ["npm", "install", "-g", "cline"],
      update: ["npm", "install", "-g", "cline@latest"],
      checkUpdate: ["npm", "view", "cline", "version"],
    }),
  },
  {
    id: "qoder",
    name: "Qoder CLI",
    executable: "qoder",
    color: "#27bd51",
    group: "core",
    description: "Qoder 官方 CLI（qoder.com）。推荐官方 PowerShell 安装器；npm 备选 @qoder-ai/qodercli（同时提供 qoder / qodercli 入口）。非交互用 -p（--print），可用 -o text|json|stream-json；CLI 默认自动升级，也可 qoder update。",
    installUrl: "https://docs.qoder.com/zh/cli/installation",
    homepageUrl: "https://qoder.com/cli",
    updateUrl: "https://docs.qoder.com/zh/cli/installation",
    integration: "documented",
    promptArgs: ["-p"],
    headless: true,
    commands: commands({
      install: [POWERSHELL, ...PS_FLAGS, "irm https://qoder.com/install.ps1 | iex"],
      update: ["qoder", "update"],
      checkUpdate: ["npm", "view", "@qoder-ai/qodercli", "version"],
    }),
  },
]

export const CORE_PROVIDER_IDS = PROVIDER_CATALOG.filter((entry) => entry.group === "core").map((entry) => entry.id)
export const OPTIONAL_PROVIDER_IDS = PROVIDER_CATALOG.filter((entry) => entry.group === "optional").map((entry) => entry.id)

/** Tools removed from the catalog: the 0.10.0 removals plus trae, dropped again in 0.11.0 after the user confirmed it is unusable. */
export const REMOVED_PROVIDER_IDS = [
  "iflow",
  "crush",
  "amp",
  "cursor",
  "continue",
  "trae",
] as const

/** Provider ids that must never survive config normalization. */
export const OFFLINE_PROVIDER_IDS: readonly string[] = ["gemini", ...REMOVED_PROVIDER_IDS]

/** Tools restored in 0.11.0: always written back into existing configs, enabled by default. */
export const RESTORED_PROVIDER_IDS = ["doubao", "antigravity"] as const

export function providerCatalogEntry(id: string): ProviderCatalogEntry | undefined {
  return PROVIDER_CATALOG.find((entry) => entry.id === id)
}