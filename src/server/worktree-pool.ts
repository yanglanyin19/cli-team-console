/**
 * Phase 2 B3: warm worktree pool.
 *
 * For an explicitly warmed, active Git repository this keeps at most one
 * pre-created *detached* worktree ready in an isolated temp directory so a
 * subsequent edit task can claim a worktree instantly (no `git worktree add`
 * latency on the dispatch hot path).
 *
 * Safety invariants:
 *  - Prep/claim git commands only ever run *inside the throwaway slot dir* (or
 *    `git worktree add/remove` anchored at the repo root). The main working
 *    tree is never checked out, reset or otherwise modified.
 *  - Nothing is ever committed, pushed or merged.
 *  - Only repos that call `warm()` are touched; untouched repos are never
 *    scanned.
 *
 * Failure policy: `claim()` returns `null` when no slot is ready or any step
 * fails, so the caller can fall back to the normal on-demand worktree creation.
 */
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pathKey } from "./util.js"

export interface WorktreeWarmPoolOptions {
  /**
   * Base directory for slot worktrees. Defaults to a fresh subdir in the OS
   * temp dir. When omitted the pool owns (and removes) the base dir on shutdown.
   */
  baseDir?: string
}

export interface WorktreeClaim {
  /** Absolute detached-then-checked-out worktree path (safe for the caller to use). */
  worktreePath: string
  /** Branch created/reset inside the isolated slot. */
  branch: string
}

interface WarmSlot {
  dir: string
  ready: boolean
}

interface RepoState {
  repoRoot: string
  slots: WarmSlot[]
  preparing: Promise<void> | null
}

interface GitResult {
  code: number
  stdout: string
  stderr: string
}

/** Max prepared worktrees kept per warmed repo. Fixed at 1 by design. */
const MAX_WARM_PER_REPO = 1

function runGit(cwd: string, args: string[], timeoutMs = 30_000): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        let code = 0
        if (error) {
          const raw = (error as { code?: unknown }).code
          code = typeof raw === "number" ? raw : 1
        }
        resolve({
          code,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? (error?.message ?? "")),
        })
      },
    )
  })
}

function safeSlug(value: string): string {
  const slug = value
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
  return slug || "repo"
}

/** Reject branch names that could be parsed as a git option or are malformed. */
function isSafeBranch(branch: string): boolean {
  if (!branch || branch.length > 200) return false
  if (branch.startsWith("-")) return false
  if (branch.includes("..") || branch.includes(" ")) return false
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch)
}

export class WorktreeWarmPool {
  private readonly baseDirOption: string | null
  private resolvedBase: string | null = null
  private readonly states = new Map<string, RepoState>()
  private closed = false

  constructor(options: WorktreeWarmPoolOptions = {}) {
    this.baseDirOption = options.baseDir ? path.resolve(options.baseDir) : null
  }

  /**
   * Begin (or continue) maintaining a single prepared detached worktree for an
   * explicitly warmed active repo. Resolves once the current preparation
   * settles; callers that do not need to await can `void pool.warm(repo)`.
   */
  async warm(repoRoot: string): Promise<void> {
    if (this.closed) return
    const state = this.stateFor(repoRoot)
    if (state.slots.length >= MAX_WARM_PER_REPO) return
    await this.prepare(state)
  }

  /**
   * Claim a prepared worktree for `targetBranch`. If a ready slot exists and the
   * repo HEAD is valid, the slot is reset + checked out to the branch *inside
   * the isolated directory only*, a replacement slot is prepared in the
   * background, and the path is returned. Otherwise returns `null`.
   */
  async claim(repoRoot: string, targetBranch: string): Promise<WorktreeClaim | null> {
    if (this.closed) return null
    const state = this.states.get(pathKey(repoRoot))
    if (!state) return null
    const index = state.slots.findIndex((slot) => slot.ready)
    if (index < 0) return null
    if (!isSafeBranch(targetBranch)) return null

    // The repo HEAD must still be valid to base the worktree on.
    const head = await runGit(state.repoRoot, ["rev-parse", "--verify", "HEAD"])
    if (head.code !== 0) return null

    const [slot] = state.slots.splice(index, 1)
    // All work below runs inside the throwaway slot dir; the main worktree is
    // never touched.
    const reset = await runGit(slot.dir, ["reset", "--hard", "HEAD"], 30_000)
    if (reset.code !== 0) {
      await this.removeSlotDir(state.repoRoot, slot.dir)
      this.replenish(state)
      return null
    }
    const checkout = await runGit(slot.dir, ["checkout", "-B", targetBranch], 30_000)
    if (checkout.code !== 0) {
      await this.removeSlotDir(state.repoRoot, slot.dir)
      this.replenish(state)
      return null
    }
    // Replenish asynchronously so the next claim is instant.
    this.replenish(state)
    return { worktreePath: slot.dir, branch: targetBranch }
  }

  /** Remove every unused prepared slot (claimed slots belong to the caller). */
  async shutdown(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const states = [...this.states.values()]
    this.states.clear()
    // Let any in-flight preparation observe `closed` and clean its own slot.
    const pending = states.map((state) => state.preparing).filter((item): item is Promise<void> => !!item)
    await Promise.allSettled(pending)
    for (const state of states) {
      const remaining = state.slots.splice(0)
      for (const slot of remaining) {
        await this.removeSlotDir(state.repoRoot, slot.dir)
      }
    }
  }

  /** Test/debug view of a warmed repo. */
  debugState(repoRoot: string): { ready: number; preparing: boolean; slots: string[] } {
    const state = this.states.get(pathKey(repoRoot))
    if (!state) return { ready: 0, preparing: false, slots: [] }
    return {
      ready: state.slots.filter((slot) => slot.ready).length,
      preparing: !!state.preparing,
      slots: state.slots.map((slot) => slot.dir),
    }
  }

  /** Await any in-flight replenishment for a warmed repo (test/debug helper). */
  async waitForReplenish(repoRoot: string): Promise<void> {
    const state = this.states.get(pathKey(repoRoot))
    if (!state) return
    let guard = 0
    while (state.preparing && guard < 20) {
      guard += 1
      await state.preparing.catch(() => undefined)
    }
  }

  // ---- internals ---------------------------------------------------------

  private stateFor(repoRoot: string): RepoState {
    const key = pathKey(repoRoot)
    let state = this.states.get(key)
    if (!state) {
      state = { repoRoot, slots: [], preparing: null }
      this.states.set(key, state)
    }
    return state
  }

  private prepare(state: RepoState): Promise<void> {
    if (this.closed) return Promise.resolve()
    if (state.slots.length >= MAX_WARM_PER_REPO) return Promise.resolve()
    if (state.preparing) return state.preparing
    const promise = this.doPrepare(state).finally(() => {
      if (state.preparing === promise) state.preparing = null
    })
    state.preparing = promise
    return promise
  }

  private replenish(state: RepoState): void {
    if (this.closed) return
    if (state.slots.length >= MAX_WARM_PER_REPO || state.preparing) return
    void this.prepare(state).catch(() => undefined)
  }

  private async doPrepare(state: RepoState): Promise<void> {
    if (this.closed) return
    // Only prepare for repos whose HEAD is valid (has at least one commit).
    const head = await runGit(state.repoRoot, ["rev-parse", "--verify", "HEAD"])
    if (head.code !== 0) return
    let base: string
    try {
      base = await this.ensureBase()
    } catch {
      return
    }
    const dir = path.join(base, `${safeSlug(path.basename(state.repoRoot))}-${randomUUID().slice(0, 8)}`)
    const add = await runGit(state.repoRoot, ["worktree", "add", "--detach", dir, "HEAD"], 60_000)
    if (add.code !== 0) {
      await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }).catch(() => undefined)
      return
    }
    if (this.closed) {
      await this.removeSlotDir(state.repoRoot, dir)
      return
    }
    state.slots.push({ dir, ready: true })
  }

  private async ensureBase(): Promise<string> {
    if (this.resolvedBase) return this.resolvedBase
    if (this.baseDirOption) {
      await mkdir(this.baseDirOption, { recursive: true })
      this.resolvedBase = this.baseDirOption
    } else {
      this.resolvedBase = os.tmpdir()
    }
    return this.resolvedBase
  }

  private async removeSlotDir(repoRoot: string, dir: string): Promise<void> {
    await runGit(repoRoot, ["worktree", "remove", "--force", dir], 20_000)
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }).catch(() => undefined)
    await runGit(repoRoot, ["worktree", "prune"], 15_000)
  }
}
