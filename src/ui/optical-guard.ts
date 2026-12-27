/**
 * Session-memory optical perf guard (OD-04).
 *
 * Sampling state lives only in module memory: no persisted config writes and
 * no Web Storage, so sandboxed hosts never hit SecurityError and there is no
 * second source of truth to get out of sync.
 */

export interface OpticalGuardState {
  effectiveMaterialOverride: "solid" | null
  manualLock: boolean
  degradedReason: string | null
}

export type OpticalGuardListener = (state: OpticalGuardState) => void

const STARTUP_GUARD_MS = 3_000
const RESUME_GUARD_MS = 300
const RESIZE_GUARD_MS = 200
const SUSPEND_FRAME_MS = 250
const WINDOW_MS = 1_000
const MIN_WINDOW_SAMPLES = 5
const P95_THRESHOLD_MS = 22
const BAD_WINDOWS_TO_DEGRADE = 2
const LONG_FRAME_MS = 50
const LONG_FRAME_SPAN_MS = 2_000
const LONG_FRAME_COUNT = 3

function detectLowEndHardware(): boolean {
  const nav = typeof navigator === "undefined" ? undefined : (navigator as Navigator & { deviceMemory?: number })
  const memory = nav?.deviceMemory
  if (typeof memory !== "number") return false
  const cores = nav?.hardwareConcurrency || 8
  return memory <= 2 || (cores <= 2 && memory <= 4)
}

let effectiveMaterialOverride: "solid" | null = detectLowEndHardware() ? "solid" : null
let degradedReason: string | null = effectiveMaterialOverride === "solid" ? "low-end-hardware" : null
let manualLock = false
const listeners = new Set<OpticalGuardListener>()

function snapshot(): OpticalGuardState {
  return { effectiveMaterialOverride, manualLock, degradedReason }
}

function notify(): void {
  const state = snapshot()
  for (const listener of listeners) {
    try {
      listener(state)
    } catch {
      // UI listener failures must not break the sampling loop.
    }
  }
}

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now()
}

export function getOpticalGuardState(): OpticalGuardState {
  return snapshot()
}

export function getEffectiveMaterialOverride(): "solid" | null {
  return effectiveMaterialOverride
}

export function isOpticalDegraded(): boolean {
  return effectiveMaterialOverride === "solid"
}

export function subscribeOpticalGuard(listener: OpticalGuardListener): () => void {
  listeners.add(listener)
  listener(snapshot())
  return () => {
    listeners.delete(listener)
  }
}

function degrade(reason: string): void {
  if (manualLock || effectiveMaterialOverride === "solid") return
  effectiveMaterialOverride = "solid"
  degradedReason = reason
  notify()
}

/** Called when the user explicitly switches back to an optical material. */
export function lockManualMaterial(): void {
  manualLock = true
  effectiveMaterialOverride = null
  degradedReason = null
  stopActiveLoop()
  notify()
}

// ---- rAF sampler -----------------------------------------------------------

let teardownActive: (() => void) | null = null

function stopActiveLoop(): void {
  if (!teardownActive) return
  const teardown = teardownActive
  teardownActive = null
  teardown()
}

export function stopOpticalGuard(): void {
  stopActiveLoop()
}

interface Sampler {
  resetAll(): void
  record(dt: number, ts: number): void
}

function createSampler(ts: number): Sampler {
  let windowStart = ts
  let samples: number[] = []
  let consecutiveBad = 0
  let longFrames: number[] = []

  const resetAll = () => {
    windowStart = 0
    samples = []
    consecutiveBad = 0
    longFrames = []
  }

  const p95 = (values: number[]): number => {
    const sorted = [...values].sort((a, b) => a - b)
    const index = Math.max(0, Math.ceil(sorted.length * 0.95) - 1)
    return sorted[index]
  }

  const record = (dt: number, current: number) => {
    if (!windowStart) windowStart = current
    samples.push(dt)
    if (dt > LONG_FRAME_MS) longFrames.push(current)
    while (longFrames.length && longFrames[0] < current - LONG_FRAME_SPAN_MS) longFrames.shift()
    if (longFrames.length >= LONG_FRAME_COUNT) {
      degrade("long-frames")
      resetAll()
      return
    }
    if (current - windowStart >= WINDOW_MS) {
      if (samples.length >= MIN_WINDOW_SAMPLES) {
        if (p95(samples) > P95_THRESHOLD_MS) {
          consecutiveBad += 1
          if (consecutiveBad >= BAD_WINDOWS_TO_DEGRADE) {
            degrade("low-fps")
            resetAll()
            return
          }
        } else {
          consecutiveBad = 0
        }
      }
      samples = []
      windowStart = current
    }
  }

  return { resetAll, record }
}

export function startOpticalGuard(listener?: OpticalGuardListener): () => void {
  if (listener) {
    listeners.add(listener)
    listener(snapshot())
  }
  if (teardownActive) {
    return () => {
      if (listener) listeners.delete(listener)
    }
  }
  if (typeof window === "undefined" || typeof document === "undefined" || typeof window.requestAnimationFrame !== "function") {
    return () => {
      if (listener) listeners.delete(listener)
    }
  }

  const win = window
  const doc = document
  const startupUntil = nowMs() + STARTUP_GUARD_MS
  let resumeGuardUntil = 0
  let resizeGuardUntil = 0
  let lastTs = 0
  let rafId = 0
  let running = true
  let sampler = createSampler(nowMs())

  const onVisibilityChange = () => {
    sampler.resetAll()
    lastTs = 0
    if (!doc.hidden) resumeGuardUntil = nowMs() + RESUME_GUARD_MS
  }
  const onResize = () => {
    resizeGuardUntil = nowMs() + RESIZE_GUARD_MS
  }

  const tick = (frameTs: number) => {
    if (!running) return
    if (manualLock) {
      running = false
      return
    }
    rafId = win.requestAnimationFrame(tick)
    if (lastTs === 0) {
      lastTs = frameTs
      return
    }
    const dt = frameTs - lastTs
    lastTs = frameTs
    if (dt <= 0) return
    const muted =
      doc.hidden ||
      frameTs < startupUntil ||
      frameTs < resumeGuardUntil ||
      frameTs < resizeGuardUntil
    if (muted || dt > SUSPEND_FRAME_MS) {
      // Excluded frames: hidden tab, startup, post-resume, post-resize, or OS suspend.
      sampler.resetAll()
      return
    }
    sampler.record(dt, frameTs)
  }

  const teardown = () => {
    running = false
    if (rafId) win.cancelAnimationFrame(rafId)
    doc.removeEventListener?.("visibilitychange", onVisibilityChange)
    win.removeEventListener?.("resize", onResize)
  }

  doc.addEventListener?.("visibilitychange", onVisibilityChange)
  win.addEventListener?.("resize", onResize, { passive: true })
  sampler = createSampler(nowMs())
  rafId = win.requestAnimationFrame(tick)
  teardownActive = () => {
    teardown()
    if (listener) listeners.delete(listener)
  }
  return teardownActive
}
