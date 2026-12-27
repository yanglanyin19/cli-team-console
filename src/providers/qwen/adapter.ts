import { providerManifest } from "../../shared/provider-manifest.js"
import { validResumeSessionId, type Invocation, type InvocationInput, type ProviderAdapter } from "../common.js"
import { qwenParse } from "./parser.js"

export function buildQwen(input: InvocationInput): Invocation {
  const manifest = providerManifest("qwen")
  const args = ["-p", "--output-format", "stream-json", "--approval-mode", input.mode === "read" ? "plan" : "auto"]
  if (input.model) args.push("--model", input.model)
  const resumeSessionId = validResumeSessionId(input.resumeSessionId)
  if (resumeSessionId) args.push(manifest?.resume.resumeFlag ?? "--resume", resumeSessionId)
  // V20: no bare --continue fallback without a valid session id.
  // V21: positional prompt preceded by `--`.
  if (manifest?.prompt.positionalDelimiter !== false) args.push("--")
  args.push(input.prompt)
  return {
    command: input.provider.executable,
    args,
    resumeMode: resumeSessionId ? "native" : "none",
  }
}

export const qwenAdapter: ProviderAdapter = {
  id: "qwen",
  supportsResume: true,
  supportsContinue: true,
  outputFormat: "ndjson",
  build: buildQwen,
  parseLine: (line, state) => qwenParse(line, state),
}
