import type { CliErrorCategory, CliInvocationError } from "./types.js"

/** Hard caps so a hostile or huge upstream payload can never flood the UI. */
const MAX_MESSAGE_CHARS = 500
const MAX_RAW_SUMMARY_CHARS = 500

const CATEGORY_LABEL: Record<CliErrorCategory, string> = {
  rate_limit: "触发限流",
  quota_exhausted: "免费额度耗尽",
  auth: "认证失败",
  timeout: "调用超时",
  process_error: "CLI 进程错误",
  unknown: "CLI 调用失败",
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asText(value: unknown): string {
  if (typeof value === "string") return value.trim()
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return ""
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value)
  return undefined
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value
}

/** Never throws: an unparsable response body simply yields no inner error. */
function safeParseJson(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

/** `error.response.body` → inner `error` object (string JSON or already-parsed object). */
function innerErrorOf(response: unknown): Record<string, unknown> | undefined {
  if (!isRecord(response)) return undefined
  const body = response.body
  const parsed = typeof body === "string" ? safeParseJson(body) : body
  if (!isRecord(parsed)) return undefined
  if (isRecord(parsed.error)) return parsed.error
  return undefined
}

function classify(errorType: string, code: string, message: string, httpStatus: number | undefined): CliErrorCategory {
  const markers = `${errorType} ${code} ${message}`.toLowerCase()
  if (
    httpStatus === 429 ||
    errorType === "provider.free-limit" ||
    code === "FreeUsageLimitError" ||
    /free.?usage.?limit|quota/.test(markers)
  ) {
    return "quota_exhausted"
  }
  if (/rate.?limit|too many requests/.test(markers)) return "rate_limit"
  if (httpStatus === 401 || httpStatus === 403 || /unauthor|forbidden|authentication|invalid.?api.?key|login/.test(markers)) {
    return "auth"
  }
  if (/timeout|timed out|etimedout/.test(markers)) return "timeout"
  if (/spawn|enoent|exit code|process/.test(markers)) return "process_error"
  return "unknown"
}

/** Only quota/rate-limit/auth/timeout failures are safe to retry later; nothing is retried automatically. */
function retryableFor(category: CliErrorCategory): boolean {
  return category === "timeout"
}

/**
 * Extract a structured failure from an NDJSON error payload.
 * Only whitelisted fields are read (message / type / status / retryAfterMs);
 * request headers, credentials and the raw response body are never copied.
 */
export function parseCliInvocationError(payload: unknown): CliInvocationError | undefined {
  if (!isRecord(payload)) return undefined
  const error = payload.error
  if (!isRecord(error)) return undefined
  const inner = innerErrorOf(error.response)

  const errorType = asText(error.type) || asText(inner?.type) || undefined
  const code = asText(inner?.type) || asText(error.code) || undefined
  const message =
    truncate(asText(error.message) || asText(inner?.message), MAX_MESSAGE_CHARS) ||
    truncate(asText(error.error) || asText(inner?.error), MAX_MESSAGE_CHARS)
  const httpStatus = asNumber(error.status) ?? asNumber(inner?.status)
  const retryAfterMs = asNumber(error.retryAfterMs)

  if (!errorType && !code && !message && httpStatus === undefined && retryAfterMs === undefined) return undefined

  const category = classify(errorType ?? "", code ?? "", message, httpStatus)
  const base = asNumber(payload.timestamp) ?? Date.now()
  const retryAt =
    retryAfterMs !== undefined && retryAfterMs > 0 && Number.isFinite(base + retryAfterMs)
      ? new Date(base + retryAfterMs).toISOString()
      : undefined

  const rawSummary = truncate(
    [
      errorType ? `type=${errorType}` : "",
      code ? `code=${code}` : "",
      httpStatus !== undefined ? `status=${httpStatus}` : "",
      retryAfterMs !== undefined ? `retryAfterMs=${retryAfterMs}` : "",
      message ? `message=${message}` : "",
    ]
      .filter(Boolean)
      .join(" "),
    MAX_RAW_SUMMARY_CHARS,
  )

  return {
    errorType,
    code,
    message: message || CATEGORY_LABEL[category],
    httpStatus,
    retryAfterMs,
    retryAt,
    retryable: retryableFor(category),
    category,
    rawSummary: rawSummary || undefined,
  }
}

/** Validate a persisted / transported error object; returns undefined when unusable. */
export function normalizeCliInvocationError(value: unknown): CliInvocationError | undefined {
  if (!isRecord(value)) return undefined
  const rawCategory = value.category
  if (typeof rawCategory !== "string" || !(rawCategory in CATEGORY_LABEL)) return undefined
  const message = asText(value.message)
  if (!message) return undefined
  const category = rawCategory as CliErrorCategory
  return {
    errorType: asText(value.errorType) || undefined,
    code: asText(value.code) || undefined,
    message: truncate(message, MAX_MESSAGE_CHARS),
    httpStatus: asNumber(value.httpStatus),
    retryAfterMs: asNumber(value.retryAfterMs),
    retryAt: asText(value.retryAt) || undefined,
    // Derived from the category, never trusted from the payload.
    retryable: retryableFor(category),
    category,
    rawSummary: asText(value.rawSummary) ? truncate(asText(value.rawSummary), MAX_RAW_SUMMARY_CHARS) : undefined,
  }
}

/** `约 17 小时 4 分 50 秒` — readable cooldown for the UI. */
export function formatRetryAfter(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return ""
  const totalSeconds = Math.round(ms / 1000)
  const days = Math.floor(totalSeconds / 86400)
  const hours = Math.floor((totalSeconds % 86400) / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  const parts: string[] = []
  if (days) parts.push(`${days} 天`)
  if (hours) parts.push(`${hours} 小时`)
  if (minutes) parts.push(`${minutes} 分`)
  if (seconds || !parts.length) parts.push(`${seconds} 秒`)
  return `约 ${parts.join(" ")}`
}

/** Short reason line: `HTTP 429 · 免费额度耗尽 · 预计约 17 小时 4 分 50 秒后可重试`. */
export function cliErrorHeadline(error: CliInvocationError): string {
  const parts: string[] = []
  if (error.httpStatus !== undefined) parts.push(`HTTP ${error.httpStatus}`)
  parts.push(CATEGORY_LABEL[error.category])
  const wait = formatRetryAfter(error.retryAfterMs)
  if (wait) parts.push(`预计${wait}后可重试`)
  if (!error.retryable) parts.push("不会自动重试")
  return parts.join(" · ")
}

/** Full readable reason: headline plus the upstream message. */
export function describeCliError(error: CliInvocationError): string {
  const headline = cliErrorHeadline(error)
  return error.message && error.message !== headline ? `${headline}：${error.message}` : headline
}
