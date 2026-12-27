import { qoderEntry } from "../providers/qoder/index.js"
import { commands, POWERSHELL, PS_FLAGS, WINGET_FLAGS, type ProviderCatalogEntry, type ProviderIntegration } from "../providers/schema.js"

export type { ProviderCatalogEntry, ProviderIntegration }
export { commands } from "../providers/schema.js"

type Cmds = ProviderCatalogEntry["commands"]

const npmInstall = (pkg: string, extra: string[] = []): string[] => ["npm", "install", "-g", pkg, ...extra]
const npmView = (pkg: string): string[] => ["npm", "view", pkg, "version"]
const psInstall = (url: string): string[] => [POWERSHELL, ...PS_FLAGS, `irm ${url} | iex`]
const DOUBAO_REG = ["--registry=https://registry.npmjs.org/"]

const cmds = (install: string[], update: string[], checkUpdate: string[] = [], auth: string[] = [], models: string[] = [], quota: string[] = []): Cmds =>
  commands({ install, update, checkUpdate, auth, models, quota })

function ce(
  id: ProviderCatalogEntry["id"],
  name: string,
  executable: string,
  color: string,
  group: "core" | "optional",
  description: string,
  installUrl: string,
  homepageUrl: string,
  c: Cmds,
  extra: Partial<ProviderCatalogEntry> = {},
): ProviderCatalogEntry {
  return { id, name, executable, color, group, description, installUrl, homepageUrl, updateUrl: installUrl, integration: "documented", headless: true, ...extra, commands: c }
}

/** Built-in CLI catalog (official npm/winget/PowerShell channels; promptArgs default to ["-p"]). */
export const PROVIDER_CATALOG: ProviderCatalogEntry[] = [
  ce("claude", "Claude Code", "claude", "#d97757", "core", "Anthropic Claude Code（PS/npm，Node22+）。",
    "https://code.claude.com/docs/en/setup", "https://code.claude.com/",
    cmds(psInstall("https://claude.ai/install.ps1"), ["claude", "update"], npmView("@anthropic-ai/claude-code"), ["auth", "status"])),
  ce("codex", "Codex", "codex", "#10a37f", "core", "OpenAI Codex CLI（npm/winget）。",
    "https://developers.openai.com/codex/cli/", "https://openai.com/codex/",
    cmds(npmInstall("@openai/codex@latest"), npmInstall("@openai/codex@latest"), npmView("@openai/codex"), ["login", "status"])),
  ce("codebuddy", "CodeBuddy Code", "codebuddy", "#2563eb", "core", "腾讯 CodeBuddy（写操作需 -y）。",
    "https://www.codebuddy.cn/docs/cli/installation", "https://www.codebuddy.cn/",
    cmds(npmInstall("@tencent-ai/codebuddy-code@latest"), ["codebuddy", "update"], npmView("@tencent-ai/codebuddy-code"), [], ["--help"]),
    { integration: "verified" }),
  ce("qwen", "QwenCode", "qwen", "#615ced", "core", "阿里 Qwen Code。",
    "https://qwenlm.github.io/qwen-code-docs/en/users/quickstart/", "https://qwen.ai/qwencode",
    cmds(npmInstall("@qwen-code/qwen-code@latest"), npmInstall("@qwen-code/qwen-code@latest"), npmView("@qwen-code/qwen-code"))),
  ce("doubao", "豆包 CLI", "doubao", "#e05252", "core", "字节豆包 CLI（支持 model list）。",
    "https://www.doubao.com/work/docs/zh-cn/doubao-cli", "https://www.doubao.com/work/",
    cmds(npmInstall("@bytedance/doubao-cli@latest", DOUBAO_REG), npmInstall("@bytedance/doubao-cli@latest", DOUBAO_REG), npmView("@bytedance/doubao-cli"), [], ["model", "list", "--output-format", "json"]),
    { promptArgs: ["-p"], individualUse: "yes" }),
  ce("kimi", "Kimi Code", "kimi", "#8b5cf6", "core", "Moonshot Kimi Code（Node 22.19+）。",
    "https://www.kimi.com/help/kimi-code/cli-getting-started", "https://www.kimi.com/code",
    cmds(psInstall("https://code.kimi.com/kimi-code/install.ps1"), ["kimi", "upgrade"], npmView("@moonshot-ai/kimi-code")),
    { promptArgs: ["-p"] }),
  ce("stepcode", "Step Code", "step", "#14b8a6", "core", "阶跃 Step Code（Win beta）。",
    "https://platform.stepfun.com/docs/zh/step-code/quickstart", "https://platform.stepfun.com/",
    cmds(psInstall("https://static-openapi.stepfun.com/stepcode/install.ps1"), ["step", "update"], ["curl", "-fsSL", "https://static-openapi.stepfun.com/stepcode/latest.json"]),
    { promptArgs: ["-p"] }),
  ce("opencode", "OpenCode", "opencode", "#64748b", "core", "OpenCode（@opencode/cli 2.x）。",
    "https://opencode.ai/docs/", "https://opencode.ai/",
    // opencode 非交互入口是 `run <message>`，误用 -p 会进 TUI 挂起。
    cmds(npmInstall("@opencode/cli@latest"), ["opencode", "upgrade"], npmView("@opencode/cli"), ["auth", "list", "--format", "json"], ["models"]),
    { promptArgs: ["run"] }),
  ce("antigravity", "Antigravity", "agy", "#4285f4", "core", "Google Antigravity（agy models/update）。",
    "https://antigravity.google/docs/getting-started?tab=cli", "https://antigravity.google/",
    cmds(psInstall("https://antigravity.google/cli/install.ps1"), ["agy", "update"], [], [], ["models"], ["usage", "--output-format", "json"]),
    {
      promptArgs: ["-p"],
      individualUse: "conditional",
      individualUseNotice: "香港/澳门/台湾在官方清单，中国大陆不在；须用个人未修改官方 CLI，禁外带凭据或共享权益。",
      updateCheckNote: "无公开版本端点；可用 agy update。",
      orphanSweep: true,
      orphanImages: ["agy.exe", "agy"],
    }),
  ce("minimax", "MiniMax Code", "mcode", "#f23f5d", "optional", "MiniMax Code（重跑安装器更新）。",
    "https://code.minimax.cn/docs/cli/quick-start", "https://agent.minimaxi.com/",
    cmds(psInstall("https://filecdn.minimax.chat/public/install.ps1"), psInstall("https://filecdn.minimax.chat/public/install.ps1"), npmView("@minimax-ai/code")),
    { promptArgs: ["exec"] }),
  ce("mimo", "小米 MiMo Code", "mimo", "#ff6900", "optional", "小米 MiMo Code。",
    "https://mimo.xiaomi.com/zh/mimocode/install", "https://mimo.xiaomi.com/",
    cmds(psInstall("https://mimo.xiaomi.com/install.ps1"), ["mimo", "upgrade"], npmView("@mimo-ai/cli")),
    { promptArgs: ["run", "--format", "json"] }),
  ce("aider", "Aider", "aider", "#22c55e", "optional", "Aider（PyPI 查更新）。",
    "https://aider.chat/docs/install.html", "https://aider.chat/",
    cmds(psInstall("https://aider.chat/install.ps1"), psInstall("https://aider.chat/install.ps1"), ["curl", "-fsSL", "https://pypi.org/pypi/aider-chat/json"]),
    { promptArgs: ["--yes", "--message"] }),
  ce("copilot", "GitHub Copilot CLI", "copilot", "#6e40c9", "optional", "GitHub Copilot（注意同名 shim）。",
    "https://docs.github.com/en/copilot/how-tos/copilot-cli/cli-getting-started", "https://github.com/features/copilot",
    cmds(["winget", "install", "--id", "GitHub.Copilot", ...WINGET_FLAGS], ["winget", "upgrade", "--id", "GitHub.Copilot", ...WINGET_FLAGS], npmView("@github/copilot")),
    { promptArgs: ["-p"] }),
  ce("goose", "Goose", "goose", "#f59e0b", "optional", "Block Goose（winget 安装）。",
    "https://goose-docs.ai/docs/getting-started/installation/", "https://goose-docs.ai/",
    cmds(["winget", "install", "--id", "AgenticAIFoundation.gooseCLI", ...WINGET_FLAGS], ["goose", "update"], ["curl", "-fsSL", "https://api.github.com/repos/aaif-goose/goose/releases/latest"]),
    { promptArgs: ["run", "-t"] }),
  ce("droid", "Factory Droid", "droid", "#ef4444", "optional", "Factory Droid（update 待核验）。",
    "https://docs.factory.com/droid-cli/quickstart", "https://factory.com/",
    cmds(psInstall("https://app.factory.ai/cli/windows"), ["droid", "update"], ["curl", "-fsSL", "https://app.factory.ai/cli/windows"]),
    { promptArgs: ["exec", "--json"] }),
  ce("cline", "Cline CLI", "cline", "#10b981", "optional", "Cline（--json headless）。",
    "https://docs.cline.bot/getting-started/installing-cline", "https://cline.bot/",
    cmds(["npm", "install", "-g", "cline"], ["npm", "install", "-g", "cline@latest"], npmView("cline")),
    { promptArgs: ["--json"] }),
  qoderEntry,
]

export const CORE_PROVIDER_IDS = PROVIDER_CATALOG.filter((entry) => entry.group === "core").map((entry) => entry.id)
export const OPTIONAL_PROVIDER_IDS = PROVIDER_CATALOG.filter((entry) => entry.group === "optional").map((entry) => entry.id)

export const REMOVED_PROVIDER_IDS = ["iflow", "crush", "amp", "cursor", "continue", "trae"] as const
export const OFFLINE_PROVIDER_IDS: readonly string[] = ["gemini", ...REMOVED_PROVIDER_IDS]
export const RESTORED_PROVIDER_IDS = ["doubao", "antigravity"] as const

export function providerCatalogEntry(id: string): ProviderCatalogEntry | undefined {
  return PROVIDER_CATALOG.find((entry) => entry.id === id)
}
