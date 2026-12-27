/**
 * SPEC-FIX-01: pure, table-testable startup-arg degradation retry gate.
 *
 * Four safety fences (never relaxed):
 *  (a) HTTP 5xx / 401 / 403 / 429 never trigger optional-arg retry;
 *  (b) `cliError.category` only allows `unknown` / `process_error` (or absent
 *      category for unstructured stderr failures with no cliError frame);
 *  (c) `!hadSideEffects` — assistant body text or tool calls forbid rerun;
 *  (d) NON_RETRYABLE (timeout / 0xC000013A (3221225786) / permission / quota /
 *      rate_limit / sdk_worker_removed) never match, even if an arg pattern hits.
 *
 * On top of `isRetryableStartupArgError`, only explicit OpenCode 1.19.6 startup
 * flag / `#variant` / `--thinking` rejection frames are appended.
 */
import { isRetryableStartupArgError } from "../shared/capabilities.js"

const ALLOWED_ARG_RETRY_CATEGORIES = new Set(["unknown", "process_error"])
const DEFINITIVE_NON_RETRY_CATEGORIES = new Set(["rate_limit", "quota_exhausted", "auth", "timeout"])

/** Mirrors capabilities.ts NON_RETRYABLE_PATTERNS plus explicit permission-denied markers. */
export const NON_RETRYABLE_STARTUP_PATTERNS: readonly RegExp[] = [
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
  /permission_denied/i,
  /权限被拒/,
]

/** Extra OpenCode startup-arg rejection frames (variant / thinking / flag level only). */
export const OPENCODE_STARTUP_ARG_PATTERNS: readonly RegExp[] = [
  /\bunknown\s+(?:variant|thinking)\b/i,
  /\bvariant\s+["'][^"']*["']\s+(?:is\s+)?(?:not\s+(?:supported|available|found)|unsupported|unknown|invalid)/i,
  /\b(?:variant|thinking)\b[^\n]{0,48}(?:not\s+supported|unsupported|not\s+available)/i,
  /--(?:thinking|variant|effort|reasoning-effort)\b[^\n]{0,48}(?:not\s+supported|unsupported|not\s+available|unknown|unrecognized)/i,
  /model\s+\S*#\S*\s+(?:could\s+not\s+be\s+found|does\s+not\s+exist)/i,
]

export function isHttpStatusBlockingArgRetry(httpStatus: number | undefined): boolean {
  return typeof httpStatus === "number" &&
    (httpStatus >= 500 || httpStatus === 401 || httpStatus === 403 || httpStatus === 429)
}

export function isCategoryAllowingArgRetry(category: string | undefined): boolean {
  return category === undefined || ALLOWED_ARG_RETRY_CATEGORIES.has(category)
}

export function isStartupArgRejectionText(text: string): boolean {
  if (typeof text !== "string" || !text.trim()) return false
  if (NON_RETRYABLE_STARTUP_PATTERNS.some((pattern) => pattern.test(text))) return false
  return isRetryableStartupArgError(text) || OPENCODE_STARTUP_ARG_PATTERNS.some((pattern) => pattern.test(text))
}

export interface StartupArgRetryInput {
  /** `!succeeded` for this invocation. */
  failed: boolean
  /** Caller permits retry (invocation had optional params that can be stripped). */
  allowArgRetry: boolean
  /** Env kill switch `CLI_TEAM_ERROR_RETRY !== "0"`; omitted means enabled. */
  argRetryEnabled?: boolean
  /** Set once an assistant message or any tool event was emitted. */
  hadSideEffects: boolean
  exitCode?: number | null
  httpStatus?: number
  category?: string
  permissionDenied?: boolean
  failureText: string
  stderrText?: string
}

export function shouldRetryStartupArgs(input: StartupArgRetryInput): boolean {
  if (!input.failed || !input.allowArgRetry || input.argRetryEnabled === false) return false
  if (input.hadSideEffects || input.permissionDenied) return false
  if (input.exitCode === 3221225786) return false
  if (isHttpStatusBlockingArgRetry(input.httpStatus)) return false
  if (!isCategoryAllowingArgRetry(input.category)) return false
  return isStartupArgRejectionText(`${input.failureText}\n${input.stderrText ?? ""}`)
}

/** Strip premature terminal-failure wording before handing retry facts to task-execution. */
export function formatArgRetryRejectionText(failure: string): string {
  return failure
    .replace(/\s*[·•]\s*不会自动重试/g, "")
    .replace(/\s*[·•]\s*CLI\s*调用失败\s*[:：]?\s*/g, " · ")
    .replace(/CLI\s*调用失败\s*[:：]?\s*/g, "")
    .replace(/(?:\s*[·•]\s*)+/g, " · ")
    .replace(/^\s*[·•]\s*/, "")
    .replace(/\s*[·•]\s*$/, "")
    .trim() || failure
}

/**
 * Adapter error events that might be superseded by an optional-arg retry are
 * held back; definitive failures (rate limit/quota/auth/timeout, 0xC000013A,
 * permission_denied) flush immediately so error visibility never regresses.
 */
export function shouldDeferStartupError(
  event: { text: string; cliError?: { category?: string }; data?: Record<string, unknown> },
  context: { allowArgRetry: boolean; hadSideEffects: boolean },
): boolean {
  if (!context.allowArgRetry || context.hadSideEffects) return false
  const category = event.cliError?.category
  if (category && DEFINITIVE_NON_RETRY_CATEGORIES.has(category)) return false
  if (/0xC000013A|3221225786/.test(event.text)) return false
  if (event.data?.kind === "permission_denied") return false
  return true
}
