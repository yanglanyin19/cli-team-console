/**
 * Provider usage normalization for S2-3.
 *
 * Truthful three-state contract:
 * - verified: empirically captured provider (qoder / codebuddy / opencode)
 *   produced a terminal summary (or complete step cumulative) whose arithmetic
 *   reconciliation against the streamed accumulation is within 0%..2%.
 * - partial: live intermediate counters, or the run was cancelled/failed/
 *   interrupted before a terminal summary arrived.
 * - unreported: providers empirically known not to report usage (doubao) and
 *   providers without captured evidence, as well as legacy tasks with no
 *   `usage` field.
 *
 * No byte/character estimation and no scanning of provider history logs: every
 * number here originates from a streamed UsageSample.
 */
import type { ProviderId } from "./types.js"

export type UsageStatus = "verified" | "partial" | "unreported"
export type UsageSampleKind = "delta" | "cumulative" | "final"
export type UsageOutcome = "completed" | "failed" | "cancelled" | "interrupted"

/** Empirically captured providers (tests/fixtures/usage/*.jsonl). */
export const USAGE_VERIFIED_PROVIDERS = ["qoder", "codebuddy", "opencode"] as const
const VERIFIED_SET: ReadonlySet<string> = new Set(USAGE_VERIFIED_PROVIDERS)

export function isUsageVerifiedProvider(providerId: string): boolean {
  return VERIFIED_SET.has(providerId)
}

export interface UsageSample {
  attempt: number
  invocationId: string
  providerId: ProviderId
  source: string
  kind: UsageSampleKind
  /** New input tokens (not cache reads). */
  input: number
  /** Cache read hit tokens. */
  cacheRead: number
  /** Cache creation/write tokens. */
  cacheCreation: number
  /** Output tokens. */
  output: number
  /** Optional reasoning tokens, stored separately and never mixed into output. */
  reasoning?: number
}

export interface TaskUsageSummary {
  status: UsageStatus
  providerId: ProviderId
  input: number
  cacheRead: number
  cacheCreation: number
  output: number
  reasoning?: number
  /** cacheRead / (input + cacheRead + cacheCreation); null when denominator is 0. */
  cacheHitRate: number | null
  /** Present when terminal summary differs from streamed accumulation by > 2%. */
  reconcileWarning?: string
  /** Sample sources that contributed to this summary (diagnostics only). */
  sources?: string[]
  updatedAt: string
}

interface UsageCounts {
  input: number
  cacheRead: number
  cacheCreation: number
  output: number
  reasoning?: number
}

interface UsageGroup {
  stream: UsageCounts
  hasStream: boolean
  final?: UsageCounts
  seenFingerprints: Set<string>
  sources: Set<string>
}

const RECONCILE_WARNING_THRESHOLD = 0.02

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0
}

export function computeCacheHitRate(input: number, cacheRead: number, cacheCreation: number): number | null {
  const denominator = input + cacheRead + cacheCreation
  if (!Number.isFinite(denominator) || denominator <= 0) return null
  return cacheRead / denominator
}

function emptyCounts(): UsageCounts {
  return { input: 0, cacheRead: 0, cacheCreation: 0, output: 0 }
}

function addCounts(target: UsageCounts, sample: UsageSample): void {
  target.input += count(sample.input)
  target.cacheRead += count(sample.cacheRead)
  target.cacheCreation += count(sample.cacheCreation)
  target.output += count(sample.output)
  if (typeof sample.reasoning === "number" && Number.isFinite(sample.reasoning)) {
    target.reasoning = count(target.reasoning) + count(sample.reasoning)
  }
}

function replaceCounts(sample: UsageSample): UsageCounts {
  const next: UsageCounts = {
    input: count(sample.input),
    cacheRead: count(sample.cacheRead),
    cacheCreation: count(sample.cacheCreation),
    output: count(sample.output),
  }
  if (typeof sample.reasoning === "number" && Number.isFinite(sample.reasoning)) {
    next.reasoning = count(sample.reasoning)
  }
  return next
}

function sampleFingerprint(sample: UsageSample): string {
  return [
    sample.providerId,
    sample.source,
    sample.kind,
    count(sample.input),
    count(sample.cacheRead),
    count(sample.cacheCreation),
    count(sample.output),
    typeof sample.reasoning === "number" ? count(sample.reasoning) : "",
  ].join("|")
}

function maxRelativeDiff(a: UsageCounts, b: UsageCounts): number {
  const fields: Array<keyof Pick<UsageCounts, "input" | "cacheRead" | "cacheCreation" | "output">> = [
    "input",
    "cacheRead",
    "cacheCreation",
    "output",
  ]
  let maxRatio = 0
  for (const field of fields) {
    const av = a[field]
    const bv = b[field]
    const denominator = Math.max(Math.abs(av), Math.abs(bv))
    if (denominator === 0) continue
    const ratio = Math.abs(av - bv) / denominator
    if (ratio > maxRatio) maxRatio = ratio
  }
  return maxRatio
}

export interface UsageAccumulatorOptions {
  providerId?: ProviderId
  /** Default attempt is only a fallback; each UsageSample carries its own key. */
  attempt?: number
  invocationId?: string
}

/**
 * Deduplicated, isolated usage accumulator.
 *
 * Groups are keyed by `(attempt, invocationId)` so retries and continuations
 * never overwrite another round or double-add repeated frames. Frames are
 * consumed directly from the stream parser (never through event coalescing).
 */
export class UsageAccumulator {
  private readonly defaultProviderId?: ProviderId
  private sampledProviderId?: ProviderId
  private readonly groups = new Map<string, UsageGroup>()
  private readonly sources = new Set<string>()
  private terminal = false
  private outcome: UsageOutcome = "completed"

  constructor(options?: UsageAccumulatorOptions | ProviderId) {
    if (typeof options === "string") {
      this.defaultProviderId = options
    } else if (options) {
      this.defaultProviderId = options.providerId
    }
  }

  add(sample: UsageSample): void {
    if (!sample || typeof sample !== "object") return
    const providerId = typeof sample.providerId === "string" && sample.providerId
      ? sample.providerId
      : this.defaultProviderId ?? "unknown"
    if (!this.sampledProviderId) this.sampledProviderId = providerId
    const attempt = Number.isInteger(sample.attempt) && sample.attempt > 0 ? sample.attempt : 1
    const invocationId = typeof sample.invocationId === "string" && sample.invocationId
      ? sample.invocationId
      : "default"
    const key = `${attempt}\u0000${invocationId}`
    let group = this.groups.get(key)
    if (!group) {
      group = { stream: emptyCounts(), hasStream: false, seenFingerprints: new Set(), sources: new Set() }
      this.groups.set(key, group)
    }
    const normalized: UsageSample = { ...sample, providerId, attempt, invocationId }
    const fingerprint = sampleFingerprint(normalized)
    if (group.seenFingerprints.has(fingerprint)) return
    group.seenFingerprints.add(fingerprint)
    group.sources.add(normalized.source || "unknown")
    this.sources.add(normalized.source || "unknown")

    if (normalized.kind === "delta") {
      addCounts(group.stream, normalized)
      group.hasStream = true
    } else if (normalized.kind === "cumulative") {
      group.stream = replaceCounts(normalized)
      group.hasStream = true
    } else if (normalized.kind === "final") {
      group.final = replaceCounts(normalized)
    }
  }

  /** Alias kept for callers that describe stream frames as pushes. */
  push(sample: UsageSample): void {
    this.add(sample)
  }

  record(sample: UsageSample): void {
    this.add(sample)
  }

  private aggregate(): { totals: UsageCounts; hasReasoning: boolean; warnings: string[]; groups: UsageGroup[] } {
    const totals = emptyCounts()
    let hasReasoning = false
    const warnings: string[] = []
    const groups = [...this.groups.values()]
    for (const group of groups) {
      const resolved = group.final ?? group.stream
      totals.input += resolved.input
      totals.cacheRead += resolved.cacheRead
      totals.cacheCreation += resolved.cacheCreation
      totals.output += resolved.output
      if (typeof resolved.reasoning === "number") {
        totals.reasoning = count(totals.reasoning) + resolved.reasoning
        hasReasoning = true
      }
      if (group.final && group.hasStream) {
        const ratio = maxRelativeDiff(group.stream, group.final)
        if (ratio > RECONCILE_WARNING_THRESHOLD) {
          warnings.push(
            `终态汇总与流中累计差异 ${(ratio * 100).toFixed(1)}%（超过 2%），保留终态原值不平摊`,
          )
        }
      }
    }
    return { totals, hasReasoning, warnings, groups }
  }

  private summary(): TaskUsageSummary {
    const { totals, hasReasoning, warnings, groups } = this.aggregate()
    const providerId = this.defaultProviderId ?? this.sampledProviderId ?? "unknown"
    const verifiedProvider = isUsageVerifiedProvider(providerId)
    let status: UsageStatus
    if (!verifiedProvider) {
      status = "unreported"
    } else if (!this.terminal) {
      status = "partial"
    } else if (groups.length === 0) {
      status = "partial"
    } else if (warnings.length > 0) {
      status = "partial"
    } else if (!this.allGroupsResolved(providerId, groups)) {
      status = "partial"
    } else {
      status = "verified"
    }
    return {
      status,
      providerId,
      input: totals.input,
      cacheRead: totals.cacheRead,
      cacheCreation: totals.cacheCreation,
      output: totals.output,
      ...(hasReasoning ? { reasoning: totals.reasoning ?? 0 } : {}),
      cacheHitRate: computeCacheHitRate(totals.input, totals.cacheRead, totals.cacheCreation),
      ...(warnings.length ? { reconcileWarning: warnings.join("；") } : {}),
      ...(this.sources.size ? { sources: [...this.sources] } : {}),
      updatedAt: new Date().toISOString(),
    }
  }

  private allGroupsResolved(providerId: string, groups: UsageGroup[]): boolean {
    for (const group of groups) {
      if (group.final) continue
      // OpenCode has no final result line: complete step_finish cumulative
      // counts as the terminal summary only when the run completed normally.
      if (providerId === "opencode" && this.outcome === "completed" && group.hasStream) continue
      return false
    }
    return true
  }

  /** Current snapshot without changing terminal state. */
  snapshot(): TaskUsageSummary {
    return this.summary()
  }

  summaryNow(): TaskUsageSummary {
    return this.summary()
  }

  getSummary(): TaskUsageSummary {
    return this.summary()
  }

  finalize(input?: UsageOutcome | { outcome?: UsageOutcome; completed?: boolean }): TaskUsageSummary {
    this.terminal = true
    if (typeof input === "string") {
      this.outcome = input
    } else if (input) {
      this.outcome = input.outcome ?? (input.completed === false ? "failed" : "completed")
    } else {
      this.outcome = "completed"
    }
    return this.summary()
  }
}

export function normalizeTaskUsage(raw: unknown): TaskUsageSummary | undefined {
  if (!isRecord(raw)) return undefined
  const status = raw.status
  if (status !== "verified" && status !== "partial" && status !== "unreported") return undefined
  if (typeof raw.providerId !== "string" || !raw.providerId) return undefined
  const numericFields = ["input", "cacheRead", "cacheCreation", "output"] as const
  const counts: Record<string, number> = {}
  for (const field of numericFields) {
    const value = raw[field]
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined
    counts[field] = value
  }
  const cacheHitRate =
    typeof raw.cacheHitRate === "number" && Number.isFinite(raw.cacheHitRate)
      ? raw.cacheHitRate
      : raw.cacheHitRate === null
        ? null
        : computeCacheHitRate(counts.input, counts.cacheRead, counts.cacheCreation)
  const reasoning =
    typeof raw.reasoning === "number" && Number.isFinite(raw.reasoning) && raw.reasoning >= 0
      ? raw.reasoning
      : undefined
  const sources = Array.isArray(raw.sources)
    ? raw.sources.filter((item): item is string => typeof item === "string")
    : undefined
  return {
    status,
    providerId: raw.providerId,
    input: counts.input,
    cacheRead: counts.cacheRead,
    cacheCreation: counts.cacheCreation,
    output: counts.output,
    ...(reasoning !== undefined ? { reasoning } : {}),
    cacheHitRate,
    ...(typeof raw.reconcileWarning === "string" && raw.reconcileWarning
      ? { reconcileWarning: raw.reconcileWarning }
      : {}),
    ...(sources && sources.length ? { sources } : {}),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
  }
}
