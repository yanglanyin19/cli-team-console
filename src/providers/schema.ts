import type { BuiltinProviderId, ProviderCommands } from "../shared/types.js"

export type ProviderIntegration = "verified" | "documented" | "unverified" | "deprecated"

export interface ProviderCatalogEntry {
  id: BuiltinProviderId
  name: string
  executable: string
  color: string
  group: "core" | "optional"
  description: string
  /** Official install/deployment documentation page (安装文档). */
  installUrl: string
  /** Official product homepage (官网), distinct from the install docs. */
  homepageUrl: string
  updateUrl: string
  commands: ProviderCommands
  integration: ProviderIntegration
  /** Arguments placed before the prompt for generic text CLIs. Defaults to ["-p"]. */
  promptArgs?: string[]
  /** Whether this CLI supports a non-interactive single-turn run usable by meetings. */
  headless?: boolean
  /** Individual-developer availability: yes | conditional | no (from the 0.10.0 audit). */
  individualUse?: "yes" | "conditional" | "no"
  /** Human-readable availability caveat shown in settings. */
  individualUseNotice?: string
  /** Shown when no public update endpoint exists (checkUpdate intentionally empty). */
  updateCheckNote?: string
  /** Enable late-orphan process sweeping (agy leaves background processes). */
  orphanSweep?: boolean
  /** Image names swept by name (unique to this CLI). */
  orphanImages?: string[]
}

/** Fill a partial ProviderCommands with safe defaults (version always probes `--version`). */
export function commands(input: Partial<ProviderCommands>): ProviderCommands {
  return {
    version: input.version ?? ["--version"],
    auth: input.auth ?? [],
    install: input.install ?? [],
    update: input.update ?? [],
    checkUpdate: input.checkUpdate ?? [],
    quota: input.quota ?? [],
    models: input.models ?? [],
    meetingArgs: input.meetingArgs ?? [],
  }
}

export const POWERSHELL = "powershell"
export const PS_FLAGS = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command"]
export const WINGET_FLAGS = ["--exact", "--accept-package-agreements", "--accept-source-agreements", "--silent"]
