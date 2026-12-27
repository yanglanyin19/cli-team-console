/**
 * Provider registry (v0.26.0 Stage 3 Layer 3).
 *
 * Single place that wires every adapter: the 8 first-class vendor adapters
 * (each living in `src/providers/<id>/`), the catalog text/JSON adapters whose
 * logic is generic, and the user-defined `custom` adapter.
 *
 * The individual provider packages never import one another — this registry is
 * the only module allowed to know all of them.
 */
import { providerCatalogEntry } from "../shared/providers.js"
import { CUSTOM_PROVIDER_MANIFEST } from "../shared/provider-manifest.js"
import type { ProviderConfig } from "../shared/types.js"
import { antigravityAdapter } from "./antigravity/adapter.js"
import { claudeAdapter } from "./claude/adapter.js"
import { codeBuddyAdapter } from "./codebuddy/adapter.js"
import { codexAdapter } from "./codex/adapter.js"
import { doubaoAdapter } from "./doubao/adapter.js"
import { openCodeAdapter } from "./opencode/adapter.js"
import { qoderAdapter } from "./qoder/adapter.js"
import { qwenAdapter } from "./qwen/adapter.js"
import { antigravityHealthProfile } from "./antigravity/health.js"
import { claudeHealthProfile } from "./claude/health.js"
import { codebuddyHealthProfile } from "./codebuddy/health.js"
import { codexHealthProfile } from "./codex/health.js"
import { doubaoHealthProfile } from "./doubao/health.js"
import { opencodeHealthProfile } from "./opencode/health.js"
import { qoderHealthProfile } from "./qoder/health.js"
import { qwenHealthProfile } from "./qwen/health.js"
import {
  genericParse,
  textParse,
  validResumeSessionId,
  type Invocation,
  type InvocationInput,
  type ProviderAdapter,
  type ProviderHealthProfile,
} from "./common.js"

const PROMPT_VALUE_FLAGS = new Set(["-p", "-t", "--message"])

export function buildPromptCli(input: InvocationInput, promptArgs: string[] = ["-p"]): Invocation {
  // 若 promptArgs 末尾是接收提示词文本的选项（如 -p / -t / --message），必须在其之前插入 --model，
  // 否则后续的 --model <model> 会被提示词选项吞成文本，导致真实 prompt 变成孤立位置参数或报错。
  const lastArg = promptArgs[promptArgs.length - 1]
  const args: string[] = []
  if (lastArg && PROMPT_VALUE_FLAGS.has(lastArg)) {
    args.push(...promptArgs.slice(0, -1))
    if (input.model) args.push("--model", input.model)
    args.push(lastArg, input.prompt)
  } else {
    args.push(...promptArgs)
    if (input.model) args.push("--model", input.model)
    // V21: positional prompt is preceded by `--` so a dash-led prompt stays text.
    args.push("--", input.prompt)
  }
  return { command: input.provider.executable, args, resumeMode: "none" }
}

export function buildCustom(input: InvocationInput): Invocation {
  const custom = input.provider.custom
  if (!custom) throw new Error(`provider ${input.provider.id} 缺少自定义配置`)
  const args = [...custom.args]
  if (input.model && custom.modelFlag) args.push(custom.modelFlag, input.model)
  const resumeSessionId = validResumeSessionId(input.resumeSessionId)
  if (resumeSessionId && custom.resumeFlag) args.push(custom.resumeFlag, resumeSessionId)
  let stdin: string | undefined
  if (custom.promptMode === "stdin") stdin = input.prompt
  else {
    // V21: dash-led prompts must not be parsed as CLI options.
    if (CUSTOM_PROVIDER_MANIFEST.prompt.positionalDelimiter && args.at(-1) !== "--") args.push("--")
    args.push(input.prompt)
  }
  return {
    command: custom.executable,
    args,
    stdin,
    resumeMode: resumeSessionId ? "native" : "none",
  }
}

function textCliAdapter(id: string, promptArgs: string[] = ["-p"]): ProviderAdapter {
  return {
    id,
    supportsResume: false,
    supportsContinue: false,
    outputFormat: "text",
    build: (input) => buildPromptCli(input, promptArgs),
    parseLine: (line, state) => textParse(line, state),
  }
}

function catalogTextAdapter(id: string): ProviderAdapter {
  return textCliAdapter(id, providerCatalogEntry(id)?.promptArgs ?? ["-p"])
}

function catalogJsonAdapter(id: string): ProviderAdapter {
  return {
    id,
    supportsResume: false,
    supportsContinue: false,
    outputFormat: "ndjson",
    build: (input) => buildPromptCli(input, providerCatalogEntry(id)?.promptArgs ?? ["--json"]),
    parseLine: (line, state) => genericParse(line, state, id),
  }
}

const adapters: Record<string, ProviderAdapter> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  codebuddy: codeBuddyAdapter,
  qwen: qwenAdapter,
  opencode: openCodeAdapter,
  antigravity: antigravityAdapter,
  doubao: doubaoAdapter,
  qoder: qoderAdapter,
  kimi: catalogTextAdapter("kimi"),
  stepcode: catalogTextAdapter("stepcode"),
  minimax: catalogTextAdapter("minimax"),
  mimo: catalogJsonAdapter("mimo"),
  aider: catalogTextAdapter("aider"),
  copilot: catalogTextAdapter("copilot"),
  goose: catalogTextAdapter("goose"),
  droid: catalogJsonAdapter("droid"),
  cline: catalogJsonAdapter("cline"),
}

/** First-class vendor adapters, keyed by providerId (excludes catalog/custom ones). */
export const PROVIDER_ADAPTERS: Readonly<Record<string, ProviderAdapter>> = adapters

/** Read-only health metadata aggregated from each provider package (diagnostics hint only). */
export const PROVIDER_HEALTH_PROFILES: Readonly<Record<string, ProviderHealthProfile>> = Object.fromEntries(
  [
    claudeHealthProfile,
    codexHealthProfile,
    codebuddyHealthProfile,
    qwenHealthProfile,
    doubaoHealthProfile,
    opencodeHealthProfile,
    antigravityHealthProfile,
    qoderHealthProfile,
  ].map((profile) => [profile.providerId, profile]),
)

export function adapterFor(provider: ProviderConfig): ProviderAdapter {
  if (provider.custom) {
    return {
      id: provider.id,
      supportsResume: !!provider.custom.resumeFlag,
      supportsContinue: false,
      outputFormat: provider.custom.outputFormat,
      build: buildCustom,
      parseLine: (line, state) =>
        provider.custom?.outputFormat === "ndjson"
          ? genericParse(line, state, provider.id)
          : textParse(line, state),
    }
  }
  const adapter = adapters[provider.id]
  if (!adapter) throw new Error(`不支持的 provider: ${provider.id}（可在配置中添加 custom 定义）`)
  return adapter
}
