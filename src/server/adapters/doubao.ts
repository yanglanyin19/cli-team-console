import { resolveEffortDegradation, type ParamDegradation } from "../../shared/capabilities.js"
import { providerManifest } from "../../shared/provider-manifest.js"
import {
  attachDegradedParams,
  claudeCompatibleParse,
  type Invocation,
  type InvocationInput,
  type ProviderAdapter,
} from "./common.js"

export function buildDoubao(input: InvocationInput): Invocation {
  const manifest = providerManifest("doubao")
  // Doubao requires native options to be front-loaded; -p consumes its prompt.
  // stream-json avoids full-turn stdout buffering; ask_always keeps read-only calls safe.
  const args: string[] = ["--output-format", "stream-json"]
  if (input.model) args.push("--model", input.model)
  const degradations: ParamDegradation[] = []
  if (!input.stripOptionalParams && input.reasoningEffort) {
    const effort = resolveEffortDegradation("doubao", input.reasoningEffort, input.providerVersion)
    if (effort.degraded) degradations.push(effort.degraded)
    if (effort.effective) args.push("--effort", effort.effective)
  }
  args.push("--permission-mode", input.mode === "read" ? "ask_always" : "always_allow")
  // doubao 2.40.2 headless --resume/-c can crash with 0xC000013A; continuation uses team-context.
  args.push(manifest?.prompt.promptFlag ?? "-p", input.prompt)
  return attachDegradedParams(
    {
      command: input.provider.executable,
      args,
      resumeMode: "none",
    },
    degradations,
  )
}

export const doubaoAdapter: ProviderAdapter = {
  id: "doubao",
  // doubao 2.40.2 headless resume can exit 0xC000013A; continuation uses team-context instead.
  supportsResume: false,
  supportsContinue: false,
  outputFormat: "ndjson",
  build: buildDoubao,
  parseLine: (line, state) => claudeCompatibleParse(line, state, "doubao"),
}
