import { access, readFile, readdir } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const failures = []
const check = (condition, message) => { if (!condition) failures.push(message) }
const exists = async relative => {
  try { await access(path.join(root, relative)); return true } catch { return false }
}

const manifest = JSON.parse(await readFile(path.join(root, ".qoder-plugin/plugin.json"), "utf8"))
check(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(manifest.name), "manifest.name must be kebab-case")
check(manifest.name === path.basename(root), "manifest.name must match the plugin directory")
check(/^\d+\.\d+\.\d+$/.test(manifest.version), "manifest.version must be semantic versioning")
check(typeof manifest.displayName === "string" && manifest.displayName.trim().length > 0, "manifest.displayName is required")

const mcp = JSON.parse(await readFile(path.join(root, ".mcp.json"), "utf8"))
check(mcp.mcpServers && typeof mcp.mcpServers === "object", ".mcp.json must contain mcpServers")
const server = mcp.mcpServers["cli-team-console"]
check(server?.command === "${QODER_NODE_RUNTIME}", "MCP server must use Qoder bundled Node.js")
check(Array.isArray(server?.args) && server.args.includes("${QODER_PLUGIN_ROOT}/dist/server.mjs"), "MCP server path is invalid")

for (const file of ["dist/server.mjs", "dist/app.html", "dist/app.js", "dist/app.css", "README.md", "THIRD_PARTY_NOTICES.md"]) {
  check(await exists(file), `missing required file: ${file}`)
}

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) files.push(...await walk(full))
    else files.push(full)
  }
  return files
}

const skillRoot = path.join(root, "skills")
for (const file of await walk(skillRoot)) {
  if (path.basename(file) !== "SKILL.md") continue
  const text = await readFile(file, "utf8")
  const match = text.match(/^---\n([\s\S]*?)\n---\n/)
  check(Boolean(match), `invalid SKILL.md frontmatter: ${path.relative(root, file)}`)
  if (match) {
    check(/^name:\s*\S.+/m.test(match[1]), `SKILL.md missing name: ${path.relative(root, file)}`)
    check(/^description:\s*\S.+/m.test(match[1]), `SKILL.md missing description: ${path.relative(root, file)}`)
  }
}

const runtimeFiles = [".mcp.json", ".qoder-plugin/plugin.json", "dist/server.mjs", "dist/app.html", "dist/app.js"]
for (const relative of runtimeFiles) {
  if (!(await exists(relative))) continue
  const text = await readFile(path.join(root, relative), "utf8")
  check(!/[A-Za-z]:\\Users\\/i.test(text), `machine-specific path found in ${relative}`)
  check(!/sk-[A-Za-z0-9]{20,}/.test(text), `possible API key found in ${relative}`)
}

if (failures.length) {
  console.error(failures.map(item => `- ${item}`).join("\n"))
  process.exit(1)
}
console.log(`Static checks passed for ${manifest.name}@${manifest.version}`)
