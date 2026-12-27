import type { ProviderHealthProfile } from "../common.js"

export const doubaoHealthProfile: ProviderHealthProfile = {
  providerId: "doubao",
  executable: "doubao",
  versionProbe: ["--version"],
  authProbe: [],
  updateSource: "npm",
  notes: "字节跳动豆包 CLI。npm 安装需显式 registry；支持 model list 实时模型列表。个人账号可用。",
}
