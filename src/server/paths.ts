import { existsSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { DataDirSource } from "../shared/types.js"

const moduleDir = path.dirname(fileURLToPath(import.meta.url))

function looksLikePluginRoot(dir: string): boolean {
  return (
    existsSync(path.join(dir, "dist", "app.html")) ||
    existsSync(path.join(dir, "plugin.json")) ||
    existsSync(path.join(dir, "mcp_config.json")) ||
    existsSync(path.join(dir, ".mcp.json")) ||
    existsSync(path.join(dir, ".qoder-plugin", "plugin.json"))
  )
}

let pluginRootMemo: { keyA: string | undefined; keyB: string | undefined; value: string } | null = null

/** Resolve the installed plugin root for both `dist/server.mjs` and source execution (memoized per env). */
export function pluginRoot(): string {
  const keyA = process.env.CLI_TEAM_PLUGIN_ROOT
  const keyB = process.env.QODER_PLUGIN_ROOT
  if (pluginRootMemo && pluginRootMemo.keyA === keyA && pluginRootMemo.keyB === keyB) return pluginRootMemo.value
  const fromEnv = keyA || keyB
  let value: string | undefined
  if (fromEnv && existsSync(fromEnv)) value = path.resolve(fromEnv)
  if (!value) {
    if (looksLikePluginRoot(moduleDir)) value = moduleDir
    else {
      const parent = path.dirname(moduleDir)
      if (looksLikePluginRoot(parent)) value = parent
      else {
        const grandParent = path.dirname(parent)
        value = looksLikePluginRoot(grandParent) ? grandParent : parent
      }
    }
  }
  pluginRootMemo = { keyA, keyB, value }
  return value
}

/**
 * True when a path points at the plugin installation directory itself.
 * Hosts often report the MCP server cwd as the "workspace root"; treating
 * that as a user workspace would make the plugin cache dir the default cwd.
 */
export function isPluginRootPath(candidate: unknown): boolean {
  if (typeof candidate !== "string" || !candidate.trim()) return false
  const resolved = path.resolve(candidate.trim())
  const root = pluginRoot()
  const normalize = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value)
  return normalize(resolved) === normalize(root)
}

export function distDir(): string {
  const root = pluginRoot()
  if (existsSync(path.join(root, "dist"))) return path.join(root, "dist")
  if (existsSync(path.join(moduleDir, "app.html"))) return moduleDir
  return path.join(root, "dist")
}

export interface ResolveDataDirOptions {
  env?: NodeJS.ProcessEnv
  home?: string
  exists?: (candidate: string) => boolean
  warn?: (message: string) => void
}

/**
 * Resolve the data directory. Emits an explicit warning when falling back to
 * legacy `~/.qoder-cn` without CLI_TEAM_DATA_DIR / CLI_TEAM_PROFILE_DIR / QODER_PLUGIN_DATA.
 */
export function resolveDataDirInfo(options: ResolveDataDirOptions = {}): { dir: string; source: DataDirSource } {
  const env = options.env ?? process.env
  const home = options.home ?? os.homedir()
  const exists = options.exists ?? existsSync
  const warn = options.warn ?? ((message: string) => {
    process.stderr.write(`${message}\n`)
  })
  const cliTeam = env.CLI_TEAM_DATA_DIR
  if (cliTeam && cliTeam.trim()) return { dir: path.resolve(cliTeam.trim()), source: "env_cli_team" }
  // Portable pocket: one directory carries the whole profile (config, runs, tasks,
  // health and avatars), so it can be copied between machines. CLI_TEAM_DATA_DIR wins.
  const profile = env.CLI_TEAM_PROFILE_DIR
  if (profile && profile.trim()) return { dir: path.resolve(profile.trim()), source: "env_cli_team" }
  const qoder = env.QODER_PLUGIN_DATA
  if (qoder && qoder.trim()) return { dir: path.resolve(qoder.trim()), source: "env_qoder" }
  if (exists(path.join(home, ".qoder-cn"))) {
    const dir = path.join(home, ".qoder-cn", "plugins", "data", "cli-team-console")
    warn(
      `cli-team-console: warning: falling back to legacy ~/.qoder-cn data dir (${dir}) because none of ` +
        `CLI_TEAM_DATA_DIR, CLI_TEAM_PROFILE_DIR, or QODER_PLUGIN_DATA is set. ` +
        `Set CLI_TEAM_DATA_DIR explicitly to avoid unintended cross-host sharing.`,
    )
    return { dir, source: "qoder_home" }
  }
  const base = env.XDG_DATA_HOME || path.join(home, ".local", "share")
  return { dir: path.join(base, "cli-team-console"), source: "xdg" }
}

/**
 * Process-wide frozen resolution of the data directory.
 *
 * The very first resolution wins for the whole lifetime of this process: if
 * `~/.qoder-cn` appears (or disappears) while the Server is running, the
 * directory reported by `serverIdentity()` must stay the one the Store was
 * constructed with.
 */
let frozenDataDirInfo: { dir: string; source: DataDirSource } | null = null

/**
 * Resolve the data directory now and freeze it for this process.
 *
 * Callers must treat the returned object as immutable; it is frozen, so any
 * attempt to mutate it throws in strict mode.
 */
export function freezeDataDirInfo(): { dir: string; source: DataDirSource } {
  if (!frozenDataDirInfo) frozenDataDirInfo = Object.freeze(resolveDataDirInfo())
  return frozenDataDirInfo
}

/**
 * The data directory of this process. Frozen on first use: a later change on
 * disk (`~/.qoder-cn` appearing, an env var being set) can never move it.
 */
export function dataDirInfo(): { dir: string; source: DataDirSource } {
  return frozenDataDirInfo ?? freezeDataDirInfo()
}

/**
 * Compatibility wrapper. Every other module must resolve through
 * `dataDirInfo()` so the reported source can never drift from the directory.
 * Built on the frozen value: no `existsSync` probe happens here.
 */
export function dataDir(): string {
  return freezeDataDirInfo().dir
}

export interface ServerPaths {
  root: string
  data: string
  config: string
  runs: string
  health: string
  modelsCache: string
  tasks: string
  /** Thread/Turn JSONL bridge directory; isolated from `tasks/` so DirWatcher never scans it. */
  threads: string
  logs: string
  bundles: string
  assets: string
  /** Controlled directory for validated custom avatars. */
  avatars: string
  /** 审批审计专用目录，与任务日志隔离。 */
  auditDir: string
  /** 审批决定落盘的 JSONL 文件。 */
  approvalAudit: string
  /** 进程归属写锁：防止另一活跃实例误抢写或误杀在跑任务。 */
  writerLock: string
  tmp: string
}

export function serverPaths(): ServerPaths {
  const data = dataDir()
  return {
    root: pluginRoot(),
    data,
    config: path.join(data, "config.json"),
    runs: path.join(data, "runs.json"),
    health: path.join(data, "health.json"),
    modelsCache: path.join(data, "models-cache.json"),
    tasks: path.join(data, "tasks"),
    threads: path.join(data, "threads"),
    logs: path.join(data, "logs"),
    bundles: path.join(data, "bundles"),
    assets: path.join(data, "assets"),
    avatars: path.join(data, "avatars"),
    auditDir: path.join(data, "audit"),
    approvalAudit: path.join(data, "audit", "approvals.jsonl"),
    writerLock: path.join(data, "writer.lock.json"),
    tmp: path.join(data, "tmp"),
  }
}

const ensureDir = async (dir: string): Promise<void> => { await mkdir(dir, { recursive: true }) }

export async function ensureServerDirs(paths: ServerPaths): Promise<void> {
  await Promise.all([
    ensureDir(paths.data),
    ensureDir(paths.tasks),
    ensureDir(paths.threads || path.join(paths.data, "threads")),
    ensureDir(paths.logs),
    ensureDir(paths.bundles),
    ensureDir(paths.assets),
    ensureDir(paths.avatars),
    ...(paths.auditDir ? [ensureDir(paths.auditDir)] : []),
    ensureDir(paths.tmp),
  ])
}

export function builtinSkillBundlesDir(): string {
  return path.join(pluginRoot(), "skills", "cli-team", "assets", "bundles")
}
