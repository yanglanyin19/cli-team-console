import type { ProviderHealthProfile } from "../common.js"

export const codebuddyHealthProfile: ProviderHealthProfile = {
  providerId: "codebuddy",
  executable: "codebuddy",
  versionProbe: ["--version"],
  authProbe: [],
  updateSource: "npm",
  notes: "腾讯 CodeBuddy Code。headless 需要 -y（--dangerously-skip-permissions），否则写操作会被阻止。",
}
