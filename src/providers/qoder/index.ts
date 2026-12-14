import { commands, POWERSHELL, PS_FLAGS, type ProviderCatalogEntry } from "../schema.js"

/**
 * Qoder 专属目录项。
 *
 * 探测与调用统一使用原生可执行 `qodercli`：Windows 上的 `qoder` 只是指向
 * PowerShell 分发器（qoder-dispatcher.ps1）的 .cmd，插件为避免把参数交给
 * shell 会拒绝解析它，导致误判为未安装。`qodercli.exe` 是官方安装器与 npm
 * 包（@qoder-ai/qodercli）都会提供的原生入口。
 */
export const qoderEntry: ProviderCatalogEntry = {
  id: "qoder",
  name: "Qoder CLI",
  executable: "qodercli",
  color: "#27bd51",
  group: "core",
  description:
    "Qoder 官方 CLI（qoder.com）。推荐官方 PowerShell 安装器；npm 备选 @qoder-ai/qodercli。探测与调用统一用原生可执行 qodercli（`qoder` 只是指向 PowerShell 分发器的 .cmd，插件无法安全解析）。非交互用 -p（--print），可用 -o text|json|stream-json；CLI 默认自动升级，也可 qodercli update。",
  installUrl: "https://docs.qoder.com/zh/cli/installation",
  homepageUrl: "https://qoder.com/cli",
  updateUrl: "https://docs.qoder.com/zh/cli/installation",
  integration: "documented",
  promptArgs: ["-p"],
  headless: true,
  commands: commands({
    auth: ["status"],
    install: [POWERSHELL, ...PS_FLAGS, "irm https://qoder.com/install.ps1 | iex"],
    update: ["qodercli", "update"],
    checkUpdate: ["npm", "view", "@qoder-ai/qodercli", "version"],
    models: ["--list-models"],
  }),
}
