/**
 * Provider-level circuit breaker (Stage 2.1):
 * 60s sliding window, 5 attributable failures -> open; cooldown
 * min(10min, max(30s, retryAfterMs ?? 0)); half-open single probe; never switches provider.
 */

export type CircuitState = "closed" | "open" | "half-open"

export interface CircuitFailureInfo {
  category?: string
  retryAfterMs?: number
  retryable?: boolean
}

export interface CircuitCheckResult {
  allowed: boolean
  ok: boolean
  state: CircuitState
  retryAt?: string
  retryAtMs?: number
  message?: string
  error?: string
  probe?: boolean
}

export interface CircuitProviderSnapshot {
  state: CircuitState
  status: CircuitState
  failures: number
  failureCount: number
  retryAt?: string
  retryAtMs?: number
  halfOpenInFlight: number
}

export interface CircuitBreakerOptions {
  windowMs?: number
  threshold?: number
  failureThreshold?: number
  halfOpenProbeTimeoutMs?: number
  now?: () => number
}

interface ProviderCircuitState {
  state: CircuitState
  failures: number[]
  retryAtMs: number
  halfOpenInFlight: number
  probeStartedAtMs: number
}

const NON_ATTRIBUTABLE_RE =
  /cancel|abort|approval|permission_denied|denied|rejected|reject_|invalid[_\s-]?(?:param|argument|request|input)|param[_\s-]?(?:error|invalid)|validation|schema_error|interrupted/i

export class CircuitOpenError extends Error {
  readonly code = "provider_circuit_open"
  readonly retryAt?: string
  constructor(message: string, retryAt?: string) {
    super(message)
    this.name = "CircuitOpenError"
    this.retryAt = retryAt
  }
}

function cooldownMsOf(retryAfterMs?: number): number {
  const raw = typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) ? retryAfterMs : 0
  return Math.min(10 * 60_000, Math.max(30_000, raw))
}

export function isAttributableCircuitFailure(info: CircuitFailureInfo = {}): boolean {
  const category = typeof info.category === "string" ? info.category.trim() : ""
  return !category || !NON_ATTRIBUTABLE_RE.test(category)
}

export class CircuitBreaker {
  private readonly windowMs: number
  private readonly threshold: number
  private readonly halfOpenProbeTimeoutMs: number
  private readonly now: () => number
  private readonly states = new Map<string, ProviderCircuitState>()

  constructor(options: CircuitBreakerOptions = {}) {
    this.windowMs = options.windowMs ?? 60_000
    this.threshold = options.threshold ?? options.failureThreshold ?? 5
    this.halfOpenProbeTimeoutMs = Math.max(1_000, options.halfOpenProbeTimeoutMs ?? 60_000)
    this.now = options.now ?? (() => Date.now())
  }

  private entry(providerId: string): ProviderCircuitState {
    let entry = this.states.get(providerId)
    if (!entry) {
      entry = { state: "closed", failures: [], retryAtMs: 0, halfOpenInFlight: 0, probeStartedAtMs: 0 }
      this.states.set(providerId, entry)
    }
    return entry
  }

  private prune(entry: ProviderCircuitState, now: number): void {
    const cutoff = now - this.windowMs
    while (entry.failures.length && entry.failures[0] <= cutoff) entry.failures.shift()
  }

  private refresh(entry: ProviderCircuitState, now: number): void {
    if (entry.state === "open" && now >= entry.retryAtMs) {
      entry.state = "half-open"
      entry.halfOpenInFlight = 0
      entry.probeStartedAtMs = 0
    } else if (entry.state === "half-open" && entry.halfOpenInFlight > 0 && now - entry.probeStartedAtMs >= this.halfOpenProbeTimeoutMs) {
      entry.halfOpenInFlight = 0
      entry.probeStartedAtMs = 0
    }
  }

  private open(entry: ProviderCircuitState, now: number, retryAfterMs?: number): void {
    entry.state = "open"
    entry.retryAtMs = now + cooldownMsOf(retryAfterMs)
    entry.halfOpenInFlight = 0
    entry.probeStartedAtMs = 0
  }

  private fastFail(id: string, entry: ProviderCircuitState, now: number): CircuitCheckResult {
    const retryAtMs = entry.retryAtMs > now ? entry.retryAtMs : now
    const retryAt = new Date(retryAtMs).toISOString()
    const message = `${id} 熔断${entry.state === "half-open" ? "半开试探中" : "已开启"}，快速失败（retryAt=${retryAt}），未切换 provider`
    return { allowed: false, ok: false, state: entry.state, retryAt, retryAtMs, message, error: message }
  }

  /** Read-only check that never consumes a half-open probe slot. */
  peek(providerId: string): CircuitCheckResult { return this.evalCheck(providerId, false) }

  check(providerId: string): CircuitCheckResult { return this.evalCheck(providerId, true) }

  private evalCheck(providerId: string, reserve: boolean): CircuitCheckResult {
    const id = String(providerId || "").trim()
    const now = this.now()
    const entry = this.entry(id)
    this.refresh(entry, now)
    this.prune(entry, now)
    if (entry.state === "open") return this.fastFail(id, entry, now)
    if (entry.state === "half-open") {
      if (entry.halfOpenInFlight >= 1) return this.fastFail(id, entry, now)
      if (reserve) { entry.halfOpenInFlight += 1; entry.probeStartedAtMs = now }
      return { allowed: true, ok: true, state: "half-open", probe: true }
    }
    return { allowed: true, ok: true, state: "closed" }
  }

  /** Release a reserved half-open probe slot (e.g. cancelled/interrupted/aborted before completion). */
  releaseProbe(providerId: string): void {
    const entry = this.states.get(String(providerId || "").trim())
    if (!entry || entry.state !== "half-open") return
    if (entry.halfOpenInFlight > 0) entry.halfOpenInFlight -= 1
    if (entry.halfOpenInFlight === 0) entry.probeStartedAtMs = 0
  }

  /** Throw CircuitOpenError (Chinese message + ISO retryAt) when the provider is not dispatchable. */
  assertAllowed(providerId: string): CircuitCheckResult {
    const result = this.check(providerId)
    if (!result.allowed) throw new CircuitOpenError(result.message!, result.retryAt)
    return result
  }

  recordSuccess(providerId: string): CircuitProviderSnapshot {
    const id = String(providerId || "").trim()
    const entry: ProviderCircuitState = { state: "closed", failures: [], retryAtMs: 0, halfOpenInFlight: 0, probeStartedAtMs: 0 }
    this.states.set(id, entry)
    return this.project(entry)
  }

  recordFailure(providerId: string, info: CircuitFailureInfo = {}): CircuitProviderSnapshot {
    const id = String(providerId || "").trim()
    const now = this.now()
    const entry = this.entry(id)
    this.refresh(entry, now)
    if (!isAttributableCircuitFailure(info)) {
      this.releaseProbe(id)
      return this.project(entry)
    }
    if (entry.state === "half-open") {
      this.open(entry, now, info.retryAfterMs)
      return this.project(entry)
    }
    if (entry.state === "open") return this.project(entry)
    this.prune(entry, now)
    entry.failures.push(now)
    if (entry.failures.length >= this.threshold) this.open(entry, now, info.retryAfterMs)
    return this.project(entry)
  }

  private project(entry: ProviderCircuitState): CircuitProviderSnapshot {
    return {
      state: entry.state,
      status: entry.state,
      failures: entry.failures.length,
      failureCount: entry.failures.length,
      ...(entry.state === "open" || entry.state === "half-open"
        ? { retryAt: new Date(entry.retryAtMs).toISOString(), retryAtMs: entry.retryAtMs }
        : {}),
      halfOpenInFlight: entry.halfOpenInFlight,
    }
  }

  snapshot(): Record<string, CircuitProviderSnapshot> {
    const now = this.now()
    const out: Record<string, CircuitProviderSnapshot> = {}
    for (const [id, entry] of this.states) {
      this.refresh(entry, now)
      this.prune(entry, now)
      out[id] = this.project(entry)
    }
    return out
  }

  reset(providerId?: string): void {
    if (providerId === undefined) this.states.clear()
    else this.states.delete(providerId)
  }
}

export { CircuitBreaker as ProviderCircuitBreaker }
export const providerCircuitBreaker = new CircuitBreaker()
export const circuitBreaker = providerCircuitBreaker
