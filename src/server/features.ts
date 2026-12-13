/**
 * Server-side reader for the orthogonal runtime switches.
 *
 * Switches are read from the environment on every call so a test (or a host
 * that re-exports the process env) always observes the current value. Disabling
 * a switch only degrades a read or assembly path; it never opens a second
 * write path.
 */
import { FEATURE_SWITCHES, featureSwitch, switchEnabled, type FeatureSwitchName } from "../shared/features.js"
import type { FeatureFlags } from "../shared/types.js"

let runtimeWslEnabled = false
let runtimeWslDistro = ""

/** Apply TeamConfig.wsl as runtime fallback when env vars are unset. */
export function setWslRuntimeConfig(wsl?: { enabled?: boolean; distro?: string }): void {
  runtimeWslEnabled = wsl?.enabled === true
  runtimeWslDistro = typeof wsl?.distro === "string" ? wsl.distro.trim() : ""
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
  return switchEnabled(raw, descriptor.defaultEnabled)
}

export function featureFlags(): FeatureFlags {
  const flags = {} as Record<string, boolean>
  for (const descriptor of FEATURE_SWITCHES) {
    flags[descriptor.name] = featureEnabled(descriptor.name)
  }
  return flags as unknown as FeatureFlags
}
