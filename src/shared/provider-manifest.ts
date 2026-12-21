/**
 * Pure data manifest for built-in CLI providers.
 *
 * Captures the per-CLI invocation and parsing policy in one place so the
 * adapters, cli-env/health/ACP env shaping and usage normalization share a
 * single source of truth:
 * - resume/continue strategy (V20: never fall back to -c/--continue without
 *   a valid provider session id)
 * - positional prompt delimiter rule (V21: insert `--` before positional prompt)
 * - host environment variables stripped case-insensitively (V22)
 * - real-machine captured usage reporting metadata (R1 / S2-3)
 *
 * This file contains data and pure lookups only; it has no runtime side
 * effects and is safe for both server and shared consumers.
 */

export type ProviderOutputFormat = "text" | "ndjson"

export type ProviderParseStrategy =
  | "claude-compatible"
  | "codex"
  | "opencode"
  | "generic"
  | "antigravity"
  | "text"

export type ProviderPromptDelivery = "stdin" | "flag-value" | "positional"

export type ProviderUsageStrategy =
  | "claude-compatible-result"
  | "qoder-result"
  | "codebuddy-result"
  | "opencode-step-finish"
  | "codex-turn-completed"
  | "antigravity-result"
  | "none"
  | "acp-prompt-result"

export interface ProviderResumePolicy {
  supportsResume: boolean
  supportsContinue: boolean
  /** Native session-id resume flag; null when unsupported. */
  resumeFlag: string | null
  /** Continue flag; only ever emitted together with a valid session id. */
  continueFlag: string | null
  /** Strategy label for diagnostics/tests. */
  strategy: "session" | "none"
}

export interface ProviderPromptPolicy {
  delivery: ProviderPromptDelivery
  /** Insert `--` immediately before a positional prompt. */
  positionalDelimiter: boolean
  promptFlag: string | null
}

export interface ProviderUsagePolicy {
  /** true/false are real-machine verified; "unverified" means no captured fixture yet. */
  reported: boolean | "unverified"
  /** Where usage appears in the provider's NDJSON stream; null when unreported. */
  source: string | null
  fields: readonly string[]
  strategy: ProviderUsageStrategy
}

export type CapabilityVerificationStatus = "captured" | "documented" | "unverified"

export interface ProviderManifestEntry {
  id: string
  outputFormat: ProviderOutputFormat
  parse: ProviderParseStrategy
  resume: ProviderResumePolicy
  prompt: ProviderPromptPolicy
  /** Host QODER_* variables are stripped for every provider, case-insensitively. */
  stripQoderHostEnv: boolean
  /**
   * Protocol verification level (0.23.0 P0-6):
   * - `captured`: backed by sanitized real-machine fixture capture
   * - `documented`: backed by partial capture / official schema documentation
   * - `unverified`: no captured protocol fixture yet (usage treated as unreported)
   */
  capabilityVerified: CapabilityVerificationStatus
  /** Version anchor from the captured/documented fixture for read-only drift detection. */
  fixtureAnchor?: string
  usage: ProviderUsagePolicy
}

/**
 * Qoder desktop host injects these variables into child processes. They leak
 * into qodercli itself (breaking login / SDK worker detection) and into other
 * CLIs or ACP/health probes, so every out-of-process CLI spawn strips them.
 */
export const HOST_ENV_STRIP_KEYS = [
  "QODER_CONFIG_DIR",
  "QODERCLI_RUNTIME_PACKAGING",
  "QODER_PLUGIN_ROOT",
  "QODER_NODE_RUNTIME",
] as const

export const HOST_ENV_STRIP_PREFIXES = ["QODER_", "QODERCLI_"] as const

const NO_RESUME: ProviderResumePolicy = {
  supportsResume: false,
  supportsContinue: false,
  resumeFlag: null,
  continueFlag: null,
  strategy: "none",
}

function sessionResume(resumeFlag: string, continueFlag: string | null): ProviderResumePolicy {
  return {
    supportsResume: true,
    supportsContinue: continueFlag !== null,
    resumeFlag,
    continueFlag,
    strategy: "session",
  }
}

/**
 * Shared argv safety bounds (V24).
 */
export const MAX_ARG_CHARS = 20_000
export const MAX_ARGV_CHARS = 100_000

/** Validate argv bounds for Windows, POSIX and WSL spawn paths (pure). */
export function assertArgvBounds(argv: readonly string[], label = "CLI"): void {
  let total = 0
  for (const arg of argv) {
    if (typeof arg !== "string") throw new Error(`${label} 参数必须是字符串`)
    if (arg.includes("\u0000")) throw new Error(`${label} 参数包含 NUL 字符`)
    if (arg.length > MAX_ARG_CHARS) {
      throw new Error(`${label} 单个命令行参数过长（${arg.length} > ${MAX_ARG_CHARS}）；请缩短提示词或改用支持 stdin 的 CLI`)
    }
    total += arg.length + 1
    if (total > MAX_ARGV_CHARS) {
      throw new Error(`${label} 命令行总长度过长（超过 ${MAX_ARGV_CHARS}）；请缩短参数或改用支持 stdin 的 CLI`)
    }
  }
}

const PROVIDER_ENTRIES: readonly ProviderManifestEntry[] = [
  {
    id: "claude",
    outputFormat: "ndjson",
    parse: "claude-compatible",
    resume: sessionResume("-r", null),
    prompt: { delivery: "stdin", positionalDelimiter: false, promptFlag: "-p" },
    stripQoderHostEnv: true,
    capabilityVerified: "unverified",
    usage: {
      reported: "unverified",
      source: "result.usage",
      fields: ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"],
      strategy: "claude-compatible-result",
    },
  },
  {
    id: "codex",
    outputFormat: "ndjson",
    parse: "codex",
    resume: sessionResume("resume", null),
    prompt: { delivery: "positional", positionalDelimiter: true, promptFlag: null },
    stripQoderHostEnv: true,
    capabilityVerified: "unverified",
    usage: {
      reported: "unverified",
      source: "turn.completed.usage",
      fields: ["input_tokens", "cached_input_tokens", "output_tokens"],
      strategy: "codex-turn-completed",
    },
  },
  {
    id: "codebuddy",
    outputFormat: "ndjson",
    parse: "generic",
    resume: sessionResume("-r", "-c"),
    // Multi-value options such as `--plugin-dir <dirs...>` must never swallow
    // the prompt, so `--` is mandatory before the positional prompt (N1).
    prompt: { delivery: "positional", positionalDelimiter: true, promptFlag: "-p" },
    stripQoderHostEnv: true,
    capabilityVerified: "captured",
    fixtureAnchor: "2.191.3",
    usage: {
      reported: true,
      source: "result.usage",
      fields: ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"],
      strategy: "codebuddy-result",
    },
  },
  {
    id: "qwen",
    outputFormat: "ndjson",
    parse: "generic",
    resume: sessionResume("--resume", "--continue"),
    prompt: { delivery: "positional", positionalDelimiter: true, promptFlag: "-p" },
    stripQoderHostEnv: true,
    capabilityVerified: "unverified",
    usage: {
      reported: "unverified",
      source: null,
      fields: [],
      strategy: "none",
    },
  },
  {
    id: "opencode",
    outputFormat: "ndjson",
    parse: "opencode",
    resume: sessionResume("--session", "--continue"),
    prompt: { delivery: "positional", positionalDelimiter: true, promptFlag: null },
    stripQoderHostEnv: true,
    capabilityVerified: "captured",
    fixtureAnchor: "v2.4.5",
    usage: {
      reported: true,
      source: "step_finish.part.tokens",
      fields: ["input", "output", "reasoning", "cache.read", "cache.write"],
      strategy: "opencode-step-finish",
    },
  },
  {
    id: "antigravity",
    outputFormat: "ndjson",
    parse: "antigravity",
    resume: sessionResume("--conversation", "-c"),
    prompt: { delivery: "flag-value", positionalDelimiter: false, promptFlag: "-p" },
    stripQoderHostEnv: true,
    // ACP 1.5.25 is live-captured (acp-permission-capture.json); headless usage is uncaptured.
    capabilityVerified: "documented",
    fixtureAnchor: "1.5.25",
    usage: {
      reported: "unverified",
      source: "result.usage",
      fields: ["input_tokens", "output_tokens"],
      strategy: "antigravity-result",
    },
  },
  {
    id: "doubao",
    outputFormat: "ndjson",
    parse: "claude-compatible",
    resume: NO_RESUME,
    prompt: { delivery: "flag-value", positionalDelimiter: false, promptFlag: "-p" },
    stripQoderHostEnv: true,
    capabilityVerified: "captured",
    fixtureAnchor: "2.40.2",
    usage: {
      reported: false,
      source: null,
      fields: [],
      strategy: "none",
    },
  },
  {
    id: "qoder",
    outputFormat: "ndjson",
    parse: "claude-compatible",
    resume: sessionResume("-r", "-c"),
    prompt: { delivery: "flag-value", positionalDelimiter: false, promptFlag: "-p" },
    stripQoderHostEnv: true,
    capabilityVerified: "captured",
    fixtureAnchor: "1.1.112",
    usage: {
      reported: true,
      source: "result.usage",
      fields: ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"],
      strategy: "qoder-result",
    },
  },
  {
    id: "kimi",
    outputFormat: "text",
    parse: "text",
    resume: NO_RESUME,
    prompt: { delivery: "flag-value", positionalDelimiter: false, promptFlag: "-p" },
    stripQoderHostEnv: true,
    capabilityVerified: "unverified",
    usage: { reported: "unverified", source: null, fields: [], strategy: "none" },
  },
  {
    id: "stepcode",
    outputFormat: "text",
    parse: "text",
    resume: NO_RESUME,
    prompt: { delivery: "flag-value", positionalDelimiter: false, promptFlag: "-p" },
    stripQoderHostEnv: true,
    capabilityVerified: "unverified",
    usage: { reported: "unverified", source: null, fields: [], strategy: "none" },
  },
  {
    id: "minimax",
    outputFormat: "text",
    parse: "text",
    resume: NO_RESUME,
    prompt: { delivery: "positional", positionalDelimiter: true, promptFlag: null },
    stripQoderHostEnv: true,
    capabilityVerified: "unverified",
    usage: { reported: "unverified", source: null, fields: [], strategy: "none" },
  },
  {
    id: "mimo",
    outputFormat: "ndjson",
    parse: "generic",
    resume: NO_RESUME,
    prompt: { delivery: "positional", positionalDelimiter: true, promptFlag: null },
    stripQoderHostEnv: true,
    capabilityVerified: "unverified",
    usage: { reported: "unverified", source: null, fields: [], strategy: "none" },
  },
  {
    id: "aider",
    outputFormat: "text",
    parse: "text",
    resume: NO_RESUME,
    prompt: { delivery: "flag-value", positionalDelimiter: false, promptFlag: "--message" },
    stripQoderHostEnv: true,
    capabilityVerified: "unverified",
    usage: { reported: "unverified", source: null, fields: [], strategy: "none" },
  },
  {
    id: "copilot",
    outputFormat: "text",
    parse: "text",
    resume: NO_RESUME,
    prompt: { delivery: "flag-value", positionalDelimiter: false, promptFlag: "-p" },
    stripQoderHostEnv: true,
    capabilityVerified: "unverified",
    usage: { reported: "unverified", source: null, fields: [], strategy: "none" },
  },
  {
    id: "goose",
    outputFormat: "text",
    parse: "text",
    resume: NO_RESUME,
    prompt: { delivery: "flag-value", positionalDelimiter: false, promptFlag: "-t" },
    stripQoderHostEnv: true,
    capabilityVerified: "unverified",
    usage: { reported: "unverified", source: null, fields: [], strategy: "none" },
  },
  {
    id: "droid",
    outputFormat: "ndjson",
    parse: "generic",
    resume: NO_RESUME,
    prompt: { delivery: "positional", positionalDelimiter: true, promptFlag: null },
    stripQoderHostEnv: true,
    capabilityVerified: "unverified",
    usage: { reported: "unverified", source: null, fields: [], strategy: "none" },
  },
  {
    id: "cline",
    outputFormat: "ndjson",
    parse: "generic",
    resume: NO_RESUME,
    prompt: { delivery: "positional", positionalDelimiter: true, promptFlag: null },
    stripQoderHostEnv: true,
    capabilityVerified: "unverified",
    usage: { reported: "unverified", source: null, fields: [], strategy: "none" },
  },
]

export const PROVIDER_MANIFEST: Readonly<Record<string, ProviderManifestEntry>> = Object.fromEntries(
  PROVIDER_ENTRIES.map((entry) => [entry.id, entry]),
)

export const PROVIDER_MANIFEST_IDS: readonly string[] = PROVIDER_ENTRIES.map((entry) => entry.id)

/** Conservative manifest for custom providers (positional prompt is delimited). */
export const CUSTOM_PROVIDER_MANIFEST: ProviderManifestEntry = {
  id: "custom",
  outputFormat: "ndjson",
  parse: "generic",
  resume: sessionResume("--resume", null),
  prompt: { delivery: "positional", positionalDelimiter: true, promptFlag: null },
  stripQoderHostEnv: true,
  capabilityVerified: "unverified",
  usage: { reported: "unverified", source: null, fields: [], strategy: "none" },
}

export function providerManifest(providerId: string): ProviderManifestEntry | undefined {
  return PROVIDER_MANIFEST[providerId]
}

/**
 * Resolve effective usage reporting status.
 * Uncaptured / unverified providers are forced to `"unreported"` so UI and
 * diagnostics never imply live-verified token accounting without a fixture.
 */
export function effectiveUsageStatus(entry: ProviderManifestEntry | undefined): "reported" | "unreported" {
  if (!entry || entry.capabilityVerified === "unverified") return "unreported"
  return entry.usage.reported === true ? "reported" : "unreported"
}

/** All providers strip the Qoder desktop host variables; kept as a pure predicate for callers. */
export function shouldStripQoderHostEnv(_providerId?: string): true {
  void _providerId
  return true
}
