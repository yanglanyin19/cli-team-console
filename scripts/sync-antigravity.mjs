import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const agySrc = path.join(root, ".antigravity-plugin")
const target = path.join(os.homedir(), ".gemini", "config", "plugins", "cli-team-console")

await mkdir(path.join(target, "assets"), { recursive: true })
await cp(path.join(agySrc, "plugin.json"), path.join(target, "plugin.json"))
await cp(path.join(agySrc, "assets", "logo.svg"), path.join(target, "assets", "logo.svg"))

await rm(path.join(target, "dist"), { recursive: true, force: true }).catch(() => undefined)
await cp(path.join(root, "dist"), path.join(target, "dist"), { recursive: true, force: true })

await rm(path.join(target, "skills"), { recursive: true, force: true }).catch(() => undefined)
await mkdir(path.join(target, "skills"), { recursive: true })
await cp(path.join(root, "skills", "cli-team"), path.join(target, "skills", "cli-team"), { recursive: true, force: true })

// Keep paths identical to .antigravity-plugin/mcp_config.json; only the
// command is pinned to the current Node runtime so the plugin works without
// relying on PATH resolution in the host.
const mcpConfig = JSON.parse(await readFile(path.join(agySrc, "mcp_config.json"), "utf8"))
const server = mcpConfig.mcpServers?.["cli-team-console"]
if (!server || typeof server !== "object") {
  throw new Error(".antigravity-plugin/mcp_config.json is missing mcpServers.cli-team-console")
}
if (!server.env || typeof server.env.CLI_TEAM_DATA_DIR !== "string" || !server.env.CLI_TEAM_DATA_DIR.trim()) {
  throw new Error(".antigravity-plugin/mcp_config.json must explicitly preserve env.CLI_TEAM_DATA_DIR")
}
server.command = process.execPath.replace(/\\/g, "/")
await writeFile(path.join(target, "mcp_config.json"), `${JSON.stringify(mcpConfig, null, 2)}\n`, "utf8")
console.log(`Synced cli-team-console to ${target}`)
