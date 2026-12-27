import { providerManifest } from "../../shared/provider-manifest.js"
import {
  validResumeSessionId,
  type Invocation,
  type InvocationInput,
  type ProviderAdapter,
} from "../common.js"
import { claudeParse } from "./parser.js"

export function buildClaude(input: InvocationInput): Invocation {
  const manifest = providerManifest("claude")
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", input.mode === "read" ? "plan" : "acceptEdits"]
  if (input.model) args.push("--model", input.model)
  const resumeSessionId = validResumeSessionId(input.resumeSessionId)
  if (resumeSessionId) args.push(manifest?.resume.resumeFlag ?? "-r", resumeSessionId)
  for (const dir of input.addDirs) args.push("--add-dir", dir)
  return {
    command: input.provider.executable,
    args,
    stdin: input.prompt,
    resumeMode: resumeSessionId ? "native" : "none",
  }
}

export const claudeAdapter: ProviderAdapter = {
  id: "claude",
  supportsResume: true,
  supportsContinue: false,
  outputFormat: "ndjson",
  build: buildClaude,
  parseLine: (line, state) => claudeParse(line, state),
}
