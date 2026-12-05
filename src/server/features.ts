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

export function featureEnabled(name: FeatureSwitchName): boolean {
  const descriptor = featureSwitch(name)
  return switchEnabled(process.env[descriptor.env], descriptor.defaultEnabled)
}

export function featureFlags(): FeatureFlags {
  const flags = {} as Record<string, boolean>
  for (const descriptor of FEATURE_SWITCHES) {
    flags[descriptor.name] = switchEnabled(process.env[descriptor.env], descriptor.defaultEnabled)
  }
  return flags as unknown as FeatureFlags
}
