import { resolveContextDegradation, resolveEffortDegradation, type ParamDegradation } from "../../shared/capabilities.js"
import { providerManifest } from "../../shared/provider-manifest.js"
import {
  attachDegradedParams,
  validResumeSessionId,
  type Invocation,
  type InvocationInput,
  type ProviderAdapter,
} from "../common.js"
import { codebuddyParse } from "./parser.js"

export function buildCodeBuddy(input: InvocationInput): Invocation {
  const manifest = providerManifest("codebuddy")
  // -y / --dangerously-skip-permissions is required for non-interactive runs;
  // without it write operations are blocked by the CLI (audit 0.10.0).
  const args = ["-p", "--output-format", "stream-json", "-y", "--permission-mode", input.mode === "read" ? "plan" : "acceptEdits"]
  if (input.model) args.push("--model", input.model)
  const degradations: ParamDegradation[] = []
  if (!input.stripOptionalParams && input.reasoningEffort) {
    const effort = resolveEffortDegradation("codebuddy", input.reasoningEffort, input.providerVersion)
    if (effort.degraded) degradations.push(effort.degraded)
    if (effort.effective) args.push("--effort", effort.effective)
  }
  if (!input.stripOptionalParams && input.contextWindow) {
    const context = resolveContextDegradation("codebuddy", input.contextWindow, input.providerVersion)
    if (context.degraded) degradations.push(context.degraded)
    if (context.effective) args.push("--autocompact", context.effective)
  }
  for (const dir of input.pluginDirs) args.push("--plugin-dir", dir)
  const resumeSessionId = validResumeSessionId(input.resumeSessionId)
  if (resumeSessionId) args.push(manifest?.resume.resumeFlag ?? "-r", resumeSessionId)
  // V20: no bare -c fallback without a valid session id.
  // N1/V21: `--plugin-dir <dirs...>` is variadic and would otherwise swallow
  // the trailing positional prompt (empty_output_exit_zero); `--` ends option
  // parsing so the prompt is always delivered as the positional argument.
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

export const codeBuddyAdapter: ProviderAdapter = {
  id: "codebuddy",
  supportsResume: true,
  supportsContinue: true,
  outputFormat: "ndjson",
  build: buildCodeBuddy,
  parseLine: (line, state) => codebuddyParse(line, state),
}
