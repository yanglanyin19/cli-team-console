import type { ProviderHealthProfile } from "../common.js"

export const claudeHealthProfile: ProviderHealthProfile = {
  providerId: "claude",
  executable: "claude",
  versionProbe: ["--version"],
  authProbe: ["auth", "status"],
  updateSource: "npm",
  notes: "官方 PowerShell 安装器为首选；npm 备选 @anthropic-ai/claude-code（需 Node 22+）。",
}
