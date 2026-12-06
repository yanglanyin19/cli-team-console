import { cp, mkdir, rm, writeFile } from "node:fs/promises"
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

const mcpConfig = {
  mcpServers: {
    "cli-team-console": {
      command: process.execPath.replace(/\\/g, "/"),
      args: ["${PLUGIN_ROOT}/dist/server.mjs"],
      env: {
        CLI_TEAM_PLUGIN_ROOT: "${PLUGIN_ROOT}",
        CLI_TEAM_DATA_DIR: "${PLUGIN_DATA}",
      },
    },
  },
}
await writeFile(path.join(target, "mcp_config.json"), `${JSON.stringify(mcpConfig, null, 2)}\n`, "utf8")
console.log(`Synced cli-team-console to ${target}`)
