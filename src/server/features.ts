/**
 * Server-side reader for the orthogonal runtime switches.
 *
 * Switches are read from the environment on every call so a test (or a host
 * that re-exports the process env) always observes the current value. Disabling
 * a switch only degrades a read or assembly path; it never opens a second
 * write path.
 */
import { FEATURE_SWITCHES, LEGACY_020_ROLLBACK_SWITCHES, featureSwitch, switchEnabled, type FeatureSwitchName } from "../shared/features.js"
import type { FeatureFlags } from "../shared/types.js"

let runtimeWslEnabled = false
let runtimeWslDistro = ""
/** 持久化在 TeamConfig.featureOverrides 里的用户覆盖；环境变量仍然优先。 */
let runtimeFeatureOverrides: Record<string, boolean> = {}

/** Apply TeamConfig.wsl as runtime fallback when env vars are unset. */
export function setWslRuntimeConfig(wsl?: { enabled?: boolean; distro?: string }): void {
  runtimeWslEnabled = wsl?.enabled === true
  runtimeWslDistro = typeof wsl?.distro === "string" ? wsl.distro.trim() : ""
}

/** Apply TeamConfig.featureOverrides so settings-page switches take effect at runtime. */
export function setFeatureRuntimeOverrides(overrides?: Record<string, boolean>): void {
  runtimeFeatureOverrides = { ...(overrides ?? {}) }
}

export function getWslDistroConfig(): string {
  return (process.env.CLI_TEAM_WSL_DISTRO ?? "").trim() || runtimeWslDistro
}

export function featureEnabled(name: FeatureSwitchName): boolean {
  const descriptor = featureSwitch(name)
  const raw = process.env[descriptor.env]
  if (name === "wslCliBridge" && (raw === undefined || raw.trim() === "")) {
    return runtimeWslEnabled
  }
  // 环境变量显式设置时优先；否则用用户持久化的覆盖；最后回落到默认值。
  if (raw !== undefined && raw.trim() !== "") return switchEnabled(raw, descriptor.defaultEnabled)
  const override = runtimeFeatureOverrides[name]
  if (typeof override === "boolean") return override
  return descriptor.defaultEnabled
}

/** V30: true only when all nine 0.21 switches are explicitly disabled. */
export function legacy020CompatEnabled(): boolean {
  return LEGACY_020_ROLLBACK_SWITCHES.every((name) => !featureEnabled(name))
}

export function featureFlags(): FeatureFlags {
  const flags = {} as Record<string, boolean>
  for (const descriptor of FEATURE_SWITCHES) {
    flags[descriptor.name] = featureEnabled(descriptor.name)
  }
  return flags as unknown as FeatureFlags
}
