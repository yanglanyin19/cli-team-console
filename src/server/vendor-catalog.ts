import type { BuiltinProviderId } from "../shared/types.js"

interface VendorModel {
  id: string
  name: string
}

/** Decode `id~name` entries separated by `;` (neither char occurs in model ids or labels). */
function m(encoded: string): VendorModel[] {
  return encoded.split(";").map((row) => {
    const sep = row.indexOf("~")
    return { id: row.slice(0, sep), name: row.slice(sep + 1) }
  })
}

export const VENDOR_MODEL_CATALOG: Partial<Record<BuiltinProviderId, VendorModel[]>> = {
  claude: m("default~账户默认模型;sonnet~Sonnet 最新别名;opus~Opus 最新别名;haiku~Haiku 最新别名;fable~Fable 最新别名;best~Best 可用模型;opusplan~Opus Plan / Sonnet 执行;sonnet[1m]~Sonnet 1M 上下文;opus[1m]~Opus 1M 上下文;claude-fable-5-2~Claude Fable 5.2;claude-opus-5-5~Claude Opus 5.5;claude-sonnet-5-5~Claude Sonnet 5.5;claude-haiku-5-5~Claude Haiku 5.5;claude-sonnet-5~Claude Sonnet 5;claude-opus-5~Claude Opus 5"),
  codex: m("gpt-5-codex~GPT-5 Codex;gpt-5.1-codex~GPT-5.1 Codex;gpt-5.1-codex-max~GPT-5.1 Codex Max;gpt-5.1~GPT-5.1;gpt-5~GPT-5;codex-mini-latest~Codex Mini"),
  opencode: m("anthropic/claude-sonnet-5-5~Claude Sonnet 5.5;anthropic/claude-opus-5-5~Claude Opus 5.5;openai/gpt-5~GPT-5;openai/gpt-6.1-sol~GPT-6.1 Sol;google/gemini-3.5-flash~Gemini 3.5 Flash;google/gemini-3.1-pro~Gemini 3.1 Pro;opencode/minimax-m2.5-free~MiniMax M2.5 Free"),
  antigravity: m("gemini-3.5-flash~Gemini 3.5 Flash;gemini-3.1-pro~Gemini 3.1 Pro;gemini-3.7-flash~Gemini 3.7 Flash;gemini-4-neon~Gemini 4 Neon;gemini-4-neon-high~Gemini 4 Neon (High);gemini-4-neon-medium~Gemini 4 Neon (Medium);gemini-4-neon-low~Gemini 4 Neon (Low);gemini-4-neon-xhigh~Gemini 4 Neon (XHigh);gemini-4-carbon-high~Gemini 4 Carbon (High);gemini-4-carbon-medium~Gemini 4 Carbon (Medium);gemini-4-carbon-low~Gemini 4 Carbon (Low);gemini-4-hydrogen-high~Gemini 4 Hydrogen (High);gemini-4-hydrogen-xhigh~Gemini 4 Hydrogen (XHigh);gemini-4-hydrogen-medium~Gemini 4 Hydrogen (Medium);gemini-4-hydrogen-low~Gemini 4 Hydrogen (Low);claude-sonnet-5-5~Claude Sonnet 5.5;claude-sonnet-5-5-high~Claude Sonnet 5.5 (High);claude-sonnet-5-5-medium~Claude Sonnet 5.5 (Medium);claude-sonnet-5-5-low~Claude Sonnet 5.5 (Low);claude-opus-5-5~Claude Opus 5.5;claude-opus-5-5-high~Claude Opus 5.5 (High);claude-opus-5-5-medium~Claude Opus 5.5 (Medium);claude-opus-5-5-low~Claude Opus 5.5 (Low);gpt-oss-120b~GPT-OSS-120B"),
  qwen: m("qwen3-coder-plus~Qwen3 Coder Plus;qwen3-coder-flash~Qwen3 Coder Flash;qwen3-max~Qwen3 Max;qwen3.5-plus~Qwen3.5 Plus;qwen3.5-flash~Qwen3.5 Flash"),
}
