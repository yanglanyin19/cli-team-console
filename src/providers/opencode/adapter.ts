import { resolveContextDegradation, resolveEffortDegradation, type ParamDegradation } from "../../shared/capabilities.js"
import { providerManifest } from "../../shared/provider-manifest.js"
import {
  attachDegradedParams,
  validResumeSessionId,
  type Invocation,
  type InvocationInput,
  type ProviderAdapter,
} from "../common.js"
import { openCodeParse } from "./parser.js"

export function buildOpenCode(input: InvocationInput): Invocation {
  const manifest = providerManifest("opencode")
  const args = ["run", "--format", "json"]
  if (input.opencodeServerUrl && input.provider.opencodeStandalone !== true) {
    // OpenCode 2.6.4 `run --server <url>`: reuse a pooled `opencode serve`
    // daemon instead of paying a cold `--standalone` bootstrap.
    args.push("--server", input.opencodeServerUrl)
  } else if (input.provider.opencodeStandalone === true) {
    args.push("--standalone")
  }
  const degradations: ParamDegradation[] = []
  let resolvedModel = input.model?.trim() ?? ""
  let thinkingEnabled = false
  if (!input.stripOptionalParams && input.reasoningEffort) {
    const effort = resolveEffortDegradation("opencode", input.reasoningEffort, input.providerVersion)
    if (effort.degraded) degradations.push(effort.degraded)
    if (effort.effective) {
      thinkingEnabled = true
      if (resolvedModel && !resolvedModel.includes("#")) {
        resolvedModel = `${resolvedModel}#${effort.effective}`
      } else if (resolvedModel.includes("#")) {
        // V23: a `#variant` already pins the reasoning variant; keep the
        // request but record explicitly that effort was not appended.
        degradations.push({
          field: "reasoningEffort",
          from: input.reasoningEffort,
          to: "",
          reason: `模型 ${resolvedModel} 已包含 #variant，已跳过思考强度后缀 ${effort.effective}`,
        })
      }
    }
  }
  if (resolvedModel) args.push("--model", resolvedModel)
  if (thinkingEnabled) args.push("--thinking")
  const resumeSessionId = validResumeSessionId(input.resumeSessionId)
  if (resumeSessionId) args.push(manifest?.resume.resumeFlag ?? "--session", resumeSessionId)
  // V20: no bare --continue fallback without a valid session id.
  // V21: positional prompt preceded by `--`.
  if (manifest?.prompt.positionalDelimiter !== false) args.push("--")
  args.push(input.prompt)
  if (
    !input.stripOptionalParams &&
    input.contextWindow &&
    !input.opencodeContextInjected
  ) {
    const context = resolveContextDegradation("opencode", input.contextWindow, input.providerVersion)
    if (context.degraded) degradations.push(context.degraded)
  }
  return attachDegradedParams(
    {
      command: input.provider.executable,
      args,
      resumeMode: resumeSessionId ? "native" : "none",
    },
    degradations,
  )
}

export const openCodeAdapter: ProviderAdapter = {
  id: "opencode",
  supportsResume: true,
  supportsContinue: true,
  outputFormat: "ndjson",
  build: buildOpenCode,
  parseLine: (line, state) => openCodeParse(line, state),
}
