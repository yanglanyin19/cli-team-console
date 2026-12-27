import type { ProviderHealthProfile } from "../common.js"

export const antigravityHealthProfile: ProviderHealthProfile = {
  providerId: "antigravity",
  executable: "agy",
  versionProbe: ["--version"],
  authProbe: [],
  updateSource: "vendor",
  notes: "Google Antigravity CLI。香港/澳门/台湾在列，中国大陆不在官方支持清单；无公开版本端点（agy update 仍可用）。",
}
