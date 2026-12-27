import { resolveEffortDegradation, type ParamDegradation } from "../../shared/capabilities.js"
import { providerManifest } from "../../shared/provider-manifest.js"
import {
  attachDegradedParams,
  validResumeSessionId,
  type Invocation,
  type InvocationInput,
  type ProviderAdapter,
} from "../common.js"
import { codexParse } from "./parser.js"

export function buildCodex(input: InvocationInput): Invocation {
  const manifest = providerManifest("codex")
  const args = ["exec"]
  const resumeSessionId = validResumeSessionId(input.resumeSessionId)
  if (resumeSessionId) {
    args.push("resume", resumeSessionId)
  }
  args.push("--json", "--sandbox", input.mode === "read" ? "read-only" : "workspace-write")
  if (input.model) args.push("--model", input.model)
  const degradations: ParamDegradation[] = []
  if (!input.stripOptionalParams && input.reasoningEffort) {
    const effort = resolveEffortDegradation("codex", input.reasoningEffort, input.providerVersion)
    if (effort.degraded) degradations.push(effort.degraded)
    if (effort.effective) args.push("-c", `model_reasoning_effort="${effort.effective}"`)
  }
  // V21: positional prompt is preceded by `--` so dash-led prompts stay text.
  if (manifest?.prompt.positionalDelimiter !== false) args.push("--")
  args.push(input.prompt)
  return attachDegradedParams(
    {
      command: input.provider.executable,
      args,
      resumeMode: resumeSessionId ? "native" : "none",
    },
    degradations,
  )
}

export const codexAdapter: ProviderAdapter = {
  id: "codex",
  supportsResume: true,
  supportsContinue: false,
  outputFormat: "ndjson",
  build: buildCodex,
  parseLine: (line, state) => codexParse(line, state),
}
