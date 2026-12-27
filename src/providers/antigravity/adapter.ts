import { modelEffortSuffix, resolveEffortDegradation, type ParamDegradation } from "../../shared/capabilities.js"
import { providerManifest } from "../../shared/provider-manifest.js"
import {
  attachDegradedParams,
  validResumeSessionId,
  type Invocation,
  type InvocationInput,
  type ProviderAdapter,
} from "../common.js"
import { antigravityParse } from "./parser.js"

export function buildAntigravity(input: InvocationInput): Invocation {
  const manifest = providerManifest("antigravity")
  // agy 的 -p 参数会吞掉紧随其后的参数作为 prompt，因此所有原生选项必须放在 -p 之前。
  const agy = input.antigravity
  const resolvedMode =
    input.mode === "read"
      ? "plan"
      : (agy?.sessionMode ?? (agy?.sandboxAvailable === true ? "auto" : "accept-edits"))

  const args: string[] = ["--output-format", "stream-json", "--mode", resolvedMode]

  if (input.mode === "edit" && agy?.sandboxAvailable === true) {
    args.push("--sandbox")
  }
  if (agy?.sessionSettingsPath && agy.sessionSettingsPath.trim()) {
    args.push("--settings", agy.sessionSettingsPath)
  }
  if (input.model && input.model.trim()) {
    args.push("--model", input.model)
  }
  const degradations: ParamDegradation[] = []
  if (!input.stripOptionalParams && typeof input.reasoningEffort === "string" && input.reasoningEffort.trim()) {
    const suffix = modelEffortSuffix(input.model)
    if (suffix) {
      // The model id already encodes the effort; sending --effort too makes
      // newer agy builds fail with a conflict. Omit it and keep a trace.
      degradations.push({
        field: "reasoningEffort",
        from: input.reasoningEffort,
        to: "",
        reason: `模型 ${input.model} 已包含思考档位后缀 ${suffix}，已省略 --effort 以避免冲突`,
      })
    } else {
      // 不再静默过滤 minimal：走能力矩阵就近降级并留下可追溯的 degradedParams。
      const effort = resolveEffortDegradation("antigravity", input.reasoningEffort, input.providerVersion)
      if (effort.degraded) degradations.push(effort.degraded)
      if (effort.effective) args.push("--effort", effort.effective)
    }
  }

  const seenDirs = new Set<string>()
  for (const dir of [...input.pluginDirs, ...input.addDirs]) {
    if (!dir || seenDirs.has(dir)) continue
    seenDirs.add(dir)
    args.push("--add-dir", dir)
  }

  if (agy?.disableSlashCommands === true) {
    args.push("--disable-slash-commands")
  }
  if (typeof agy?.printTimeoutMs === "number" && Number.isInteger(agy.printTimeoutMs) && agy.printTimeoutMs > 0) {
    args.push("--print-timeout", `${agy.printTimeoutMs}ms`)
  }
  const resumeSessionId = validResumeSessionId(input.resumeSessionId)
  if (resumeSessionId) {
    args.push(manifest?.resume.resumeFlag ?? "--conversation", resumeSessionId)
  }
  // V20: never fall back to bare -c/--continue without a valid session id.
  if (agy?.unrestricted === true) {
    args.push("--dangerously-skip-permissions")
  }
  if (agy?.noServer === true) {
    // --no-server 属于 agy 原生选项，必须放在 -p 之前。
    args.push("--no-server")
  }

  args.push(manifest?.prompt.promptFlag ?? "-p", input.prompt)
  return attachDegradedParams(
    {
      command: input.provider.executable,
      args,
      resumeMode: resumeSessionId ? "native" : "none",
    },
    degradations,
  )
}

export const antigravityAdapter: ProviderAdapter = {
  id: "antigravity",
  supportsResume: true,
  supportsContinue: true,
  outputFormat: "ndjson",
  build: buildAntigravity,
  parseLine: antigravityParse,
}
