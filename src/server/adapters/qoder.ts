import { qoderContextWindowArg, resolveContextDegradation, resolveEffortDegradation, type ParamDegradation } from "../../shared/capabilities.js"
import { providerManifest } from "../../shared/provider-manifest.js"
import {
  attachDegradedParams,
  claudeCompatibleParse,
  validResumeSessionId,
  type Invocation,
  type InvocationInput,
  type ProviderAdapter,
} from "./common.js"

export function buildQoder(input: InvocationInput): Invocation {
  // 使用 -o stream-json 避免 -p 纯文本模式下全程缓冲无进度事件；
  // read 用 dont_ask 只读防挂起，edit 在非交互下用 auto，且所有参数置于 -p <prompt> 之前。
  const manifest = providerManifest("qoder")
  const args = [
    "-o",
    "stream-json",
    "--permission-mode",
    input.mode === "read" ? "dont_ask" : "auto",
  ]
  if (input.model) args.push("--model", input.model)
  const degradations: ParamDegradation[] = []
  if (!input.stripOptionalParams && input.reasoningEffort) {
    const effort = resolveEffortDegradation("qoder", input.reasoningEffort, input.providerVersion)
    if (effort.degraded) degradations.push(effort.degraded)
    if (effort.effective) args.push("--reasoning-effort", effort.effective)
  }
  if (!input.stripOptionalParams && input.contextWindow) {
    const context = resolveContextDegradation("qoder", input.contextWindow, input.providerVersion)
    if (context.degraded) degradations.push(context.degraded)
    if (context.effective) {
      const numeric = qoderContextWindowArg(context.effective)
      if (numeric) args.push("--context-window", numeric)
      else {
        degradations.push({
          field: "contextWindow",
          from: input.contextWindow,
          to: "",
          reason: "qodercli 要求正整数 contextWindow，已省略无法转换为正整数的值",
        })
      }
    }
  }
  for (const dir of input.pluginDirs) args.push("--plugin-dir", dir)
  for (const dir of input.addDirs) args.push("--add-dir", dir)
  const resumeSessionId = validResumeSessionId(input.resumeSessionId)
  if (resumeSessionId) args.push(manifest?.resume.resumeFlag ?? "-r", resumeSessionId)
  // V20: never fall back to -c/--continue without a valid provider session id.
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

export const qoderAdapter: ProviderAdapter = {
  id: "qoder",
  supportsResume: true,
  supportsContinue: true,
  outputFormat: "ndjson",
  build: buildQoder,
  parseLine: (line, state) => claudeCompatibleParse(line, state, "qoder"),
}
