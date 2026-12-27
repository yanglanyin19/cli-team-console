import type { ProviderHealthProfile } from "../common.js"

export const qoderHealthProfile: ProviderHealthProfile = {
  providerId: "qoder",
  executable: "qodercli",
  versionProbe: ["--version"],
  authProbe: ["status"],
  updateSource: "npm",
  notes: "Qoder 官方 CLI。探测与调用统一用原生可执行 qodercli（qoder 仅是指向 PowerShell 分发器的 .cmd）。",
}
