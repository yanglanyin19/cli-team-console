import type { ProviderHealthProfile } from "../common.js"

export const qwenHealthProfile: ProviderHealthProfile = {
  providerId: "qwen",
  executable: "qwen",
  versionProbe: ["--version"],
  authProbe: [],
  updateSource: "npm",
  notes: "Alibaba Qwen Code。headless 使用 --approval-mode plan/auto（官方无 auto-edit）；更新走 npm 重装。",
}
