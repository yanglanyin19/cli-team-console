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
  description: "Qoder 官方 CLI：统一用原生 qodercli（非 PowerShell shim），非交互 -p，支持 -o json/stream-json。",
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
