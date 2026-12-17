import type { BuiltinProviderId } from "../shared/types.js"

interface VendorModel {
  id: string
  name: string
}

export const VENDOR_MODEL_CATALOG: Partial<Record<BuiltinProviderId, VendorModel[]>> = {
  claude: [
    { id: "default", name: "账户默认模型" },
    { id: "sonnet", name: "Sonnet 最新别名" },
    { id: "opus", name: "Opus 最新别名" },
    { id: "haiku", name: "Haiku 最新别名" },
    { id: "fable", name: "Fable 最新别名" },
    { id: "best", name: "Best 可用模型" },
    { id: "opusplan", name: "Opus Plan / Sonnet 执行" },
    { id: "sonnet[1m]", name: "Sonnet 1M 上下文" },
    { id: "opus[1m]", name: "Opus 1M 上下文" },
    { id: "claude-fable-5-2", name: "Claude Fable 5.2" },
    { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
    { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
    { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
    { id: "claude-sonnet-5", name: "Claude Sonnet 5" },
    { id: "claude-opus-5", name: "Claude Opus 5" },
  ],
  codex: [
    { id: "gpt-5-codex", name: "GPT-5 Codex" },
    { id: "gpt-5.1-codex", name: "GPT-5.1 Codex" },
    { id: "gpt-5.1-codex-max", name: "GPT-5.1 Codex Max" },
    { id: "gpt-5.1", name: "GPT-5.1" },
    { id: "gpt-5", name: "GPT-5" },
    { id: "codex-mini-latest", name: "Codex Mini" },
  ],
  opencode: [
    { id: "anthropic/claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
    { id: "anthropic/claude-opus-5-5", name: "Claude Opus 5.5" },
    { id: "openai/gpt-5", name: "GPT-5" },
    { id: "openai/gpt-6.1-sol", name: "GPT-6.1 Sol" },
    { id: "google/gemini-3.5-flash", name: "Gemini 3.5 Flash" },
    { id: "google/gemini-3.1-pro", name: "Gemini 3.1 Pro" },
    { id: "opencode/minimax-m2.5-free", name: "MiniMax M2.5 Free" },
  ],
  antigravity: [
    { id: "gemini-3.5-flash", name: "Gemini 3.5 Flash" },
    { id: "gemini-3.1-pro", name: "Gemini 3.1 Pro" },
    { id: "gemini-3.7-flash", name: "Gemini 3.7 Flash" },
    { id: "gemini-4-neon", name: "Gemini 4 Neon" },
    { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
    { id: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
    { id: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
    { id: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
    { id: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
    { id: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
    { id: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
    { id: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
    { id: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)" },
    { id: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
    { id: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
    { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
    { id: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
    { id: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
    { id: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
    { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
    { id: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
    { id: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
    { id: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
    { id: "gpt-oss-120b", name: "GPT-OSS-120B" },
  ],
  qwen: [
    { id: "qwen3-coder-plus", name: "Qwen3 Coder Plus" },
    { id: "qwen3-coder-flash", name: "Qwen3 Coder Flash" },
    { id: "qwen3-max", name: "Qwen3 Max" },
    { id: "qwen3.5-plus", name: "Qwen3.5 Plus" },
    { id: "qwen3.5-flash", name: "Qwen3.5 Flash" },
  ],

}