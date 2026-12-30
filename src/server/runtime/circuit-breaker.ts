/**
 * Provider-level circuit breaker (Stage 2.1):
 * 60s sliding window, 5 attributable failures -> open; cooldown
 * min(10min, max(30s, retryAfterMs ?? 0)); half-open single probe; never switches provider.
 */

import { readFileSync, writeFileSync, renameSync } from "node:fs"

/** Epoch of the P0-0 orphan-reaper fix: pre-fix failure/cooldown records are void. */
export const REAPER_EPOCH = "v0.30.0-p0-reaper-fix"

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
  /** Optional JSON persistence file; pre-fix records without matching reaperEpoch are dropped on load. */
  stateFile?: string
}

interface ProviderCircuitState {
  state: CircuitState
  failures: number[]
  retryAtMs: number
  halfOpenInFlight: number
  probeStartedAtMs: number
  reaperEpoch: string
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
  private readonly stateFile?: string
  private readonly states = new Map<string, ProviderCircuitState>()

  constructor(options: CircuitBreakerOptions = {}) {
    this.windowMs = options.windowMs ?? 60_000
    this.threshold = options.threshold ?? options.failureThreshold ?? 5
    this.halfOpenProbeTimeoutMs = Math.max(1_000, options.halfOpenProbeTimeoutMs ?? 60_000)
    this.now = options.now ?? (() => Date.now())
    this.stateFile = options.stateFile
    if (this.stateFile) {
      try {
        this.load(JSON.parse(readFileSync(this.stateFile, "utf8")))
      } catch {
        // Missing or unreadable state file: start clean.
      }
    }
  }

  private freshEntry(): ProviderCircuitState {
    return { state: "closed", failures: [], retryAtMs: 0, halfOpenInFlight: 0, probeStartedAtMs: 0, reaperEpoch: REAPER_EPOCH }
  }

  private entry(providerId: string): ProviderCircuitState {
    let entry = this.states.get(providerId)
    if (!entry) {
      entry = this.freshEntry()
      this.states.set(providerId, entry)
    }
    return entry
  }

  /** Persisted state export including the reaperEpoch stamp. */
  exportState(): Record<string, unknown> {
    const states: Record<string, unknown> = {}
    for (const [id, e] of this.states) {
      states[id] = { ...e, failures: [...e.failures] }
    }
    return { version: 1, reaperEpoch: REAPER_EPOCH, states }
  }

  /** Restore persisted circuit state, discarding every pre-fix / mismatched reaperEpoch record. */
  load(raw: unknown): void {
    if (!raw || typeof raw !== "object") return
    const rec = raw as Record<string, unknown>
    if (rec.reaperEpoch !== undefined && rec.reaperEpoch !== REAPER_EPOCH) return
    const source = rec.states && typeof rec.states === "object" ? (rec.states as Record<string, unknown>) : rec
    for (const [id, value] of Object.entries(source)) {
      if (!id || id === "reaperEpoch" || id === "version" || !value || typeof value !== "object") continue
      const v = value as Record<string, unknown>
      if (v.reaperEpoch !== REAPER_EPOCH) continue
      const state: CircuitState = v.state === "open" || v.state === "half-open" ? v.state : "closed"
      this.states.set(id, {
        state,
        failures: Array.isArray(v.failures) ? v.failures.filter((n): n is number => typeof n === "number" && Number.isFinite(n)) : [],
        retryAtMs: typeof v.retryAtMs === "number" && Number.isFinite(v.retryAtMs) ? v.retryAtMs : 0,
        halfOpenInFlight: 0,
        probeStartedAtMs: 0,
        reaperEpoch: REAPER_EPOCH,
      })
    }
  }

  private persistState(): void {
    if (!this.stateFile) return
    try {
      const tmp = `${this.stateFile}.tmp`
      writeFileSync(tmp, `${JSON.stringify(this.exportState())}\n`, { encoding: "utf8", mode: 0o600 })
      renameSync(tmp, this.stateFile)
    } catch {
      // Best-effort persistence; breaker remains authoritative in memory.
    }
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
    this.states.set(id, this.freshEntry())
    this.persistState()
    return this.project(this.states.get(id)!)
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
      this.persistState()
      return this.project(entry)
    }
    if (entry.state === "open") return this.project(entry)
    this.prune(entry, now)
    entry.failures.push(now)
    if (entry.failures.length >= this.threshold) this.open(entry, now, info.retryAfterMs)
    this.persistState()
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
    this.persistState()
  }
}

export { CircuitBreaker as ProviderCircuitBreaker }
export const providerCircuitBreaker = new CircuitBreaker()
export const circuitBreaker = providerCircuitBreaker
