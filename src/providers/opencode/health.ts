import type { ProviderHealthProfile } from "../common.js"

export const opencodeHealthProfile: ProviderHealthProfile = {
  providerId: "opencode",
  executable: "opencode",
  versionProbe: ["--version"],
  authProbe: ["auth", "list", "--format", "json"],
  updateSource: "npm",
  notes: "OpenCode terminal agent。npm 包 @opencode/cli（2.x）；官方称不支持 Windows 包管理器但 npm 含 win32 二进制。",
}
