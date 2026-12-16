import type { TaskMode } from "../shared/types.js"
import { pathKey } from "./util.js"

/**
 * Stable identity of an ACP session's launch baseline.
 * Kept in a small standalone module so tasks.ts can re-export it without
 * eagerly loading the ACP runner / transport modules at startup.
 */
export function buildAcpBaselineKey(input: {
  cwd: string
  profile: string
  unrestricted: boolean
  mode: TaskMode
  model: string
  reasoningEffort: string
  skillIds: readonly string[]
  addDirs: readonly string[]
}): string {
  const normalizeList = (values: readonly string[], keyOf: (value: string) => string): string[] =>
    [...new Set(values.map((value) => value.trim()).filter(Boolean).map(keyOf))].sort()
  return JSON.stringify({
    cwd: pathKey(input.cwd),
    profile: input.profile,
    unrestricted: input.unrestricted,
    mode: input.mode,
    model: input.model.trim(),
    reasoningEffort: input.reasoningEffort.trim(),
    skillIds: normalizeList(input.skillIds, (value) => value),
    addDirs: normalizeList(input.addDirs, (value) => pathKey(value)),
  })
}
