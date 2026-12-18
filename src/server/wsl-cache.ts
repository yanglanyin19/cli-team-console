/**
 * 5-minute in-memory cache for WSL discovery and path resolution.
 *
 * Each wsl.exe invocation spawns a cross-boundary process (tens to hundreds
 * of milliseconds), so repeated `--list --quiet` / `find` / `readlink` probes
 * during health checks and dispatch should share one result. Entries are kept
 * for 5 minutes and cleared explicitly when the bridge configuration changes.
 * Concurrent loads for the same key are single-flight.
 */
export const WSL_CACHE_TTL_MS = 5 * 60_000

export interface TtlSingleFlightCacheInfo {
  size: number
  inflight: number
  ttlMs: number
}

export class TtlSingleFlightCache<V = unknown> {
  private readonly entries = new Map<string, { value: V; at: number; expiresAt: number }>()
  private readonly inflight = new Map<string, Promise<V>>()
  private readonly clock: () => number
  private generation = 0

  constructor(private readonly ttlMs: number = WSL_CACHE_TTL_MS, now?: () => number) {
    this.clock = now ?? (() => Date.now())
  }

  get ttl(): number {
    return this.ttlMs
  }

  /** Return a cached value when fresh; otherwise load once and cache it. */
  getOrLoad(key: string, loader: () => Promise<V>): Promise<V> {
    const hit = this.entries.get(key)
    if (hit) {
      if (this.clock() < hit.expiresAt) return Promise.resolve(hit.value)
      this.entries.delete(key)
    }
    const pending = this.inflight.get(key)
    if (pending) return pending
    const generation = this.generation
    const promise = (async () => {
      try {
        const value = await loader()
        const at = this.clock()
        if (generation === this.generation) {
          if (this.entries.size >= 512) this.entries.clear()
          this.entries.set(key, { value, at, expiresAt: at + this.ttlMs })
        }
        return value
      } finally {
        this.inflight.delete(key)
      }
    })()
    this.inflight.set(key, promise)
    return promise
  }

  peek(key: string): { value: V; ageMs: number } | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    const now = this.clock()
    if (now >= entry.expiresAt) {
      this.entries.delete(key)
      return undefined
    }
    return { value: entry.value, ageMs: now - entry.at }
  }

  delete(key: string): boolean {
    return this.entries.delete(key)
  }

  clear(): void {
    this.entries.clear()
    this.generation += 1
  }

  info(): TtlSingleFlightCacheInfo {
    return { size: this.entries.size, inflight: this.inflight.size, ttlMs: this.ttlMs }
  }
}

const wslCache = new TtlSingleFlightCache()

export function wslCached<T>(key: string, loader: () => Promise<T>): Promise<T> {
  return wslCache.getOrLoad(key, loader) as Promise<T>
}

/** Drop every cached WSL discovery/path-resolution result. */
export function clearWslCache(): void {
  wslCache.clear()
}

export function wslCacheInfo(): TtlSingleFlightCacheInfo {
  return wslCache.info()
}
