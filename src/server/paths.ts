import { existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ensureDir } from "./util.js"

const moduleDir = path.dirname(fileURLToPath(import.meta.url))

function looksLikePluginRoot(dir: string): boolean {
  return (
    existsSync(path.join(dir, "dist", "app.html")) ||
    existsSync(path.join(dir, ".mcp.json")) ||
    existsSync(path.join(dir, ".qoder-plugin", "plugin.json"))
  )
}

/** Resolve the installed plugin root for both `dist/server.mjs` and source execution. */
export function pluginRoot(): string {
  const fromEnv = process.env.CLI_TEAM_PLUGIN_ROOT || process.env.QODER_PLUGIN_ROOT
  if (fromEnv && existsSync(fromEnv)) return path.resolve(fromEnv)
  if (looksLikePluginRoot(moduleDir)) return moduleDir
  const parent = path.dirname(moduleDir)
  if (looksLikePluginRoot(parent)) return parent
  const grandParent = path.dirname(parent)
  if (looksLikePluginRoot(grandParent)) return grandParent
  return parent
}

export function distDir(): string {
  const root = pluginRoot()
  if (existsSync(path.join(root, "dist"))) return path.join(root, "dist")
  if (existsSync(path.join(moduleDir, "app.html"))) return moduleDir
  return path.join(root, "dist")
}

export function dataDir(): string {
  const explicit = process.env.CLI_TEAM_DATA_DIR || process.env.QODER_PLUGIN_DATA
  if (explicit && explicit.trim()) return path.resolve(explicit.trim())
  const qoderData = path.join(os.homedir(), ".qoder-cn", "plugins", "data", "cli-team-console")
  if (existsSync(path.join(os.homedir(), ".qoder-cn"))) return qoderData
  const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share")
  return path.join(base, "cli-team-console")
}

export interface ServerPaths {
  root: string
  data: string
  config: string
  runs: string
  health: string
  tasks: string
  logs: string
  worktrees: string
  bundles: string
  assets: string
  /** Controlled directory for validated custom avatars. */
  avatars: string
  tmp: string
  meetings: string
}

export function serverPaths(): ServerPaths {
  const data = dataDir()
  return {
    root: pluginRoot(),
    data,
    config: path.join(data, "config.json"),
    runs: path.join(data, "runs.json"),
    health: path.join(data, "health.json"),
    tasks: path.join(data, "tasks"),
    logs: path.join(data, "logs"),
    worktrees: path.join(data, "worktrees"),
    bundles: path.join(data, "bundles"),
    assets: path.join(data, "assets"),
    avatars: path.join(data, "avatars"),
    tmp: path.join(data, "tmp"),
    meetings: path.join(data, "meetings"),
  }
}

export async function ensureServerDirs(paths: ServerPaths): Promise<void> {
  await Promise.all([
    ensureDir(paths.data),
    ensureDir(paths.tasks),
    ensureDir(paths.logs),
    ensureDir(paths.worktrees),
    ensureDir(paths.bundles),
    ensureDir(paths.assets),
    ensureDir(paths.avatars),
    ensureDir(paths.tmp),
    ensureDir(paths.meetings),
  ])
}

export function builtinSkillBundlesDir(): string {
  return path.join(pluginRoot(), "skills", "cli-team", "assets", "bundles")
}
