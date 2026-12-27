import type { ProviderHealthProfile } from "../common.js"

export const codexHealthProfile: ProviderHealthProfile = {
  providerId: "codex",
  executable: "codex",
  versionProbe: ["--version"],
  authProbe: ["login", "status"],
  updateSource: "npm",
  notes: "OpenAI Codex CLI。npm 首选（winget OpenAI.Codex 备选）；无 codex update 子命令，更新走 npm 重装。",
}
