/**
 * CLI 能力矩阵与参数两级回退核心模块。
 *
 * 该文件可被服务端与 UI 共同导入，零 Node 专属内置依赖，只包含纯函数与常量。
 * 能力矩阵以实机只读探针采集的真实基线为准；未枚举到的内置/自定义 CLI 采用保守默认。
 */

export interface ProviderCapabilitySpec {
  providerId: string
  version?: string
  reasoningEfforts: readonly string[]
  contextWindows: readonly string[]
  supportsNativeResume: boolean
  supportsContinue: boolean
}

export interface ParamDegradation {
  field: "reasoningEffort" | "contextWindow"
  from: string
  to: string
  reason: string
}

export interface ParamResolution {
  effective: string
  degraded?: ParamDegradation
  valid: boolean
}

/** 思考强度从弱到强的完整梯度，用于就近降级计算。 */
const EFFORT_GRADIENT = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const

const FULL_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const
const AGY_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const
const DOUBAO_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const
const CONTEXT_400K_1M = ["400k", "1m"] as const
// qodercli 1.1.110 rejects "400k"/"1m" with "Invalid context window: ... Must be a positive integer".
// Declare only positive-integer strings; the documented k/m inputs are canonicalized before matching.
const CONTEXT_QODER = ["400000", "1000000"] as const
const EMPTY_LIST: readonly string[] = []

interface CapabilityEntry {
  reasoningEfforts: readonly string[]
  contextWindows: readonly string[]
  supportsNativeResume: boolean
  supportsContinue: boolean
}

/** 实机探针基线；未列出的 CLI 一律回退到保守默认。 */
const CAPABILITY_MATRIX: Record<string, CapabilityEntry> = {
  qoder: {
    reasoningEfforts: FULL_EFFORTS,
    contextWindows: CONTEXT_QODER,
    supportsNativeResume: true,
    supportsContinue: true,
  },
  antigravity: {
    // 实测 1.5.25 不支持 minimal
    reasoningEfforts: AGY_EFFORTS,
    contextWindows: EMPTY_LIST,
    supportsNativeResume: true,
    supportsContinue: true,
  },
  codebuddy: {
    reasoningEfforts: FULL_EFFORTS,
    contextWindows: CONTEXT_400K_1M,
    supportsNativeResume: true,
    supportsContinue: true,
  },
  doubao: {
    reasoningEfforts: DOUBAO_EFFORTS,
    contextWindows: EMPTY_LIST,
    // 与 provider-manifest.ts (NO_RESUME) 及 headless 适配器对齐：豆包 headless 不使用 --resume/-c/--continue。
    supportsNativeResume: false,
    supportsContinue: false,
  },
  opencode: {
    // opencode v2.4.5 支持 --model provider/model#variant + --thinking + --standalone
    reasoningEfforts: ["minimal", "low", "medium", "high", "max"],
    contextWindows: EMPTY_LIST,
    supportsNativeResume: true,
    supportsContinue: true,
  },
  codex: {
    reasoningEfforts: FULL_EFFORTS,
    contextWindows: EMPTY_LIST,
    supportsNativeResume: true,
    supportsContinue: false,
  },
  claude: {
    reasoningEfforts: EMPTY_LIST,
    contextWindows: EMPTY_LIST,
    supportsNativeResume: true,
    supportsContinue: false,
  },
  qwen: {
    reasoningEfforts: EMPTY_LIST,
    contextWindows: EMPTY_LIST,
    supportsNativeResume: true,
    supportsContinue: true,
  },
}

/** 未在探针枚举到的内置 CLI：保守默认，无思考强度/上下文窗口。 */
const CONSERVATIVE_DEFAULT: CapabilityEntry = {
  reasoningEfforts: EMPTY_LIST,
  contextWindows: EMPTY_LIST,
  supportsNativeResume: false,
  supportsContinue: false,
}

export function resolveProviderCapabilities(providerId: string, version?: string): ProviderCapabilitySpec {
  const entry = CAPABILITY_MATRIX[providerId] ?? CONSERVATIVE_DEFAULT
  const spec: ProviderCapabilitySpec = {
    providerId,
    reasoningEfforts: entry.reasoningEfforts,
    contextWindows: entry.contextWindows,
    supportsNativeResume: entry.supportsNativeResume,
    supportsContinue: entry.supportsContinue,
  }
  if (version && version.trim()) spec.version = version.trim()
  return spec
}

function findSupported(supported: readonly string[], requestedLower: string): string | undefined {
  return supported.find((item) => item.toLowerCase() === requestedLower)
}

function effortIndex(value: string): number {
  return EFFORT_GRADIENT.indexOf(value.toLowerCase() as (typeof EFFORT_GRADIENT)[number])
}

/**
 * 在受支持列表里找最接近的合法档位。
 * 已知梯度内的请求按索引距离就近收敛（平局取更保守的低档）；
 * 未知字符串优先回退到 medium，其次取中间档，最后取首个可用档。
 */
function nearestSupportedEffort(supported: readonly string[], requestedLower: string): string {
  const index = effortIndex(requestedLower)
  if (index >= 0) {
    let best: string | undefined
    let bestDistance = Number.POSITIVE_INFINITY
    for (const candidate of supported) {
      const candidateIndex = effortIndex(candidate)
      if (candidateIndex < 0) continue
      const distance = Math.abs(candidateIndex - index)
      if (distance < bestDistance) {
        bestDistance = distance
        best = candidate
      }
    }
    if (best) return best
  }
  const medium = supported.find((item) => item.toLowerCase() === "medium")
  if (medium) return medium
  const middle = supported[Math.floor((supported.length - 1) / 2)]
  return middle ?? supported[0]
}

function parseContextSize(value: string): number {
  const match = /^(\d+(?:\.\d+)?)([km])$/i.exec(value.trim())
  if (!match) return Number.POSITIVE_INFINITY
  const amount = Number(match[1])
  return match[2].toLowerCase() === "k" ? amount * 1_000 : amount * 1_000_000
}

/** Numeric-aware parser used only for qoder, whose capability list is integer-only. */
function parseContextSizeNumeric(value: string): number {
  const match = /^(\d+(?:\.\d+)?)([km])?$/i.exec(value.trim())
  if (!match) return Number.POSITIVE_INFINITY
  const amount = Number(match[1])
  const unit = match[2]?.toLowerCase()
  if (unit === "k") return amount * 1_000
  if (unit === "m") return amount * 1_000_000
  return amount
}

/** qodercli only accepts positive integers; keep the documented k/m inputs working. */
function canonicalQoderContextWindow(value: string): string {
  if (value === "400k") return "400000"
  if (value === "1m") return "1000000"
  return value
}

/** Canonical wire value for providers with integer-only context windows. */
export function canonicalContextWindowValue(providerId: string, value: string): string {
  const trimmed = value.trim()
  if (providerId !== "qoder") return trimmed
  return canonicalQoderContextWindow(trimmed.toLowerCase())
}

/** 统一 UI 展示的上下文窗口标签（Qoder 内部值 400000/1000000 与 400k/1m 均显示为 400K/1M）。 */
export const CONTEXT_WINDOW_LABELS: Record<string, string> = {
  "400k": "400K",
  "400000": "400K",
  "1m": "1M",
  "1000000": "1M",
}

/**
 * 上下文窗口降级：优先取不超过请求值的最大受支持档；
 * 请求值过小或无法解析时回退到最小（最保守）受支持档。
 */
function conservativeContextWindow(
  supported: readonly string[],
  requestedLower: string,
  parse: (value: string) => number = parseContextSize,
): string {
  const requestedSize = parse(requestedLower)
  if (Number.isFinite(requestedSize)) {
    let floor: string | undefined
    for (const candidate of supported) {
      const size = parse(candidate)
      if (size <= requestedSize && (floor === undefined || size > parse(floor))) {
        floor = candidate
      }
    }
    if (floor) return floor
  }
  let smallest = supported[0]
  let smallestSize = parse(smallest)
  for (const candidate of supported) {
    const size = parse(candidate)
    if (size < smallestSize) {
      smallest = candidate
      smallestSize = size
    }
  }
  return smallest
}

export function resolveEffortDegradation(providerId: string, requested?: string, version?: string): ParamResolution {
  const requestedText = typeof requested === "string" ? requested.trim() : ""
  if (!requestedText) return { effective: "", valid: true }
  const spec = resolveProviderCapabilities(providerId, version)
  const requestedLower = requestedText.toLowerCase()
  const matched = findSupported(spec.reasoningEfforts, requestedLower)
  if (matched) return { effective: matched, valid: true }
  if (spec.reasoningEfforts.length === 0) {
    return {
      effective: "",
      valid: false,
      degraded: {
        field: "reasoningEffort",
        from: requestedText,
        to: "",
        reason: `${providerId} 不支持思考强度参数，已显式省略`,
      },
    }
  }
  const nearest = nearestSupportedEffort(spec.reasoningEfforts, requestedLower)
  const known = effortIndex(requestedLower) >= 0
  return {
    effective: nearest,
    valid: false,
    degraded: {
      field: "reasoningEffort",
      from: requestedText,
      to: nearest,
      reason: known
        ? `${providerId} 不支持思考强度 ${requestedText}，已就近降级为 ${nearest}`
        : `${providerId} 无法识别思考强度 ${requestedText}，已回退为最接近的可用档位 ${nearest}`,
    },
  }
}

export function resolveContextDegradation(providerId: string, requested?: string, version?: string): ParamResolution {
  const requestedText = typeof requested === "string" ? requested.trim() : ""
  if (!requestedText) return { effective: "", valid: true }
  const spec = resolveProviderCapabilities(providerId, version)
  const requestedLower = requestedText.toLowerCase()
  const qoder = providerId === "qoder"
  const candidate = canonicalContextWindowValue(providerId, requestedLower)
  const matched = findSupported(spec.contextWindows, candidate)
  if (matched) return { effective: matched, valid: true }
  if (spec.contextWindows.length === 0) {
    return {
      effective: "",
      valid: false,
      degraded: {
        field: "contextWindow",
        from: requestedText,
        to: "",
        reason: `${providerId} 不支持上下文窗口参数，已显式省略`,
      },
    }
  }
  const fallback = conservativeContextWindow(
    spec.contextWindows,
    candidate,
    qoder ? parseContextSizeNumeric : parseContextSize,
  )
  return {
    effective: fallback,
    valid: false,
    degraded: {
      field: "contextWindow",
      from: requestedText,
      to: fallback,
      reason: `${providerId} 不支持上下文窗口 ${requestedText}（支持：${spec.contextWindows.join("/")}），已降级为 ${fallback}`,
    },
  }
}

/** qodercli new versions require a positive integer context window. */
export function qoderContextWindowArg(value: string): string {
  const trimmed = value.trim().toLowerCase()
  if (trimmed === "400k") return "400000"
  if (trimmed === "1m") return "1000000"
  if (/^\d+$/.test(trimmed)) {
    const numeric = Number(trimmed)
    return Number.isSafeInteger(numeric) && numeric > 0 ? String(numeric) : ""
  }
  return ""
}

const MODEL_EFFORT_SUFFIX = /-(minimal|low|medium|high|xhigh|max)$/i

/** Antigravity model ids may encode the effort suffix; combining it with --effort conflicts. */
export function modelEffortSuffix(model: string | undefined): string | undefined {
  if (!model) return undefined
  return MODEL_EFFORT_SUFFIX.exec(model.trim())?.[1]?.toLowerCase()
}

// V23: provider 专属的启动/参数降级错误模式。原先由 provider-manifest.ts 提供，
// 但该模块整体仅服务端使用；把它内联到 capabilities.ts 可避免 5.3KB 数据被打入
// 浏览器 dist/app.js。capabilities.ts 仍保持“纯函数 + 常量、零 Node 依赖”。
const EXTRA_STARTUP_ARG_PATTERNS: readonly RegExp[] = [
  /invalid option/i,
  /invalid argument/i,
  /option .* not recognized/i,
  /is not a valid (?:option|argument)/i,
  /unsupported option/i,
  /unknown (?:option|flag|argument)/i,
  /(?:unknown|invalid|unsupported|unrecognized).{0,48}--(?:thinking|standalone|reasoning-effort|context-window|effort|autocompact)/i,
  /invalid\s+(?:variant|model\s+variant)/i,
  /variant\s+(?:unavailable|not\s+available|not\s+supported|unsupported)/i,
  /model\s+\S*#\S*\s+(?:is\s+)?(?:not\s+supported|invalid|unsupported|not\s+found|unknown)/i,
]

/** 只有严格白名单里的启动参数错误才允许带降级参数重试一次。 */
const STARTUP_ARG_PATTERNS: readonly RegExp[] = [
  /unknown option/i,
  /unknown flag/i,
  /unrecognized option/i,
  /unexpected argument/i,
  /invalid value .* for .*(--effort|--reasoning-effort|--context-window|--autocompact)/i,
  /unsupported\s+(reasoning|effort|context)/i,
  /invalid reasoning effort/i,
  /flag provided but not defined/i,
  /conflicts?\s+with\s+--effort/i,
  /invalid\s+context\s+window/i,
  // V23: provider 专属启动/参数降级错误模式已内联于上（EXTRA_STARTUP_ARG_PATTERNS）。
  ...EXTRA_STARTUP_ARG_PATTERNS,
]

/** 绝不允许触发重试的失败文本：崩溃、限流、配额、鉴权、超时、权限。 */
const NON_RETRYABLE_PATTERNS: readonly RegExp[] = [
  /0xC000013A/i,
  /3221225786/,
  /sdk_worker_removed/i,
  /429/,
  /rate limit/i,
  /quota/i,
  /unauthorized/i,
  /auth/i,
  /timeout/i,
  /permission/i,
  // OD-08：同步网络错误词排除，避免与 task-headless-retry.ts 副本漂移。
  /fetch\s+failed/i,
  /ECONNRESET/i,
  /ETIMEDOUT/i,
  /ENOTFOUND/i,
  /ECONNREFUSED/i,
  /socket\s+hang\s+up/i,
  /network\s+error/i,
]

export function isRetryableStartupArgError(text: string): boolean {
  if (typeof text !== "string" || !text.trim()) return false
  if (NON_RETRYABLE_PATTERNS.some((pattern) => pattern.test(text))) return false
  return STARTUP_ARG_PATTERNS.some((pattern) => pattern.test(text))
}

/** qodercli removed its SDK worker; exit 42 is terminal and must never be retried. */
export function isQoderSdkWorkerRemoved(providerId: string, exitCode: number | null | undefined, text: string): boolean {
  return providerId === "qoder" && exitCode === 42 && /sdk_worker_removed/i.test(text)
}
