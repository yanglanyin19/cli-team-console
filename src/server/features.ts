/**
 * Server-side reader for the orthogonal runtime switches (v0.25.0).
 *
 * Switches are read from the environment on every call so a test (or a host
 * that re-exports the process env) always observes the current value. Internal
 * (`tier === "internal"`) switches are env-only and ignore persisted config
 * overrides.
 */
import { FEATURE_SWITCHES, featureSwitch, switchEnabled, type FeatureSwitchName } from "../shared/features.js"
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

/** Apply TeamConfig.featureOverrides so settings-page user switches take effect at runtime. */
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
  if (raw !== undefined && raw.trim() !== "") return switchEnabled(raw, descriptor.defaultEnabled)
  // Internal switches are strictly env-only and cannot be persisted via config.
  if (descriptor.tier === "internal") return descriptor.defaultEnabled
  const override = runtimeFeatureOverrides[name]
  if (typeof override === "boolean") return override
  return descriptor.defaultEnabled
}

export function featureFlags(): FeatureFlags {
  const flags = {} as Record<string, boolean>
  for (const descriptor of FEATURE_SWITCHES) {
    flags[descriptor.name] = featureEnabled(descriptor.name)
  }
  return flags as unknown as FeatureFlags
}
