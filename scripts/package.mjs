import { readFile, readdir, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { zipSync } from "fflate"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const output = path.join(root, "cli-team-console.zip")
const include = [".qoder-plugin", ".mcp.json", "dist", "skills", "LICENSE", "README.md", "README.en.md", "CHANGELOG.md", "CHANGELOG.en.md", "ARCHITECTURE.md", "THIRD_PARTY_NOTICES.md", "package.json"]
const excludedDirectories = new Set([".git", "node_modules", "__MACOSX"])
const excludedFiles = name => name === ".DS_Store" || name === ".env" || name.startsWith(".env.")

async function walk(relative) {
  const full = path.join(root, relative)
  const info = await stat(full)
  if (info.isFile()) return [relative]
  const entries = await readdir(full)
  const files = []
  for (const entry of entries.sort()) {
    if (excludedDirectories.has(entry) || excludedFiles(entry)) continue
    files.push(...await walk(`${relative}/${entry}`))
  }
  return files
}

const files = {}
for (const item of include) {
  for (const relative of await walk(item)) {
    files[relative] = new Uint8Array(await readFile(path.join(root, relative)))
  }
}
if (!files[".qoder-plugin/plugin.json"] || !files[".mcp.json"]) {
  throw new Error("ZIP root is missing .qoder-plugin/plugin.json or .mcp.json")
}
const archive = zipSync(files, { level: 9 })
if (archive.byteLength > 20 * 1024 * 1024) throw new Error(`Plugin ZIP exceeds 20 MB: ${archive.byteLength} bytes`)
await writeFile(output, archive)
console.log(`Packaged cli-team-console.zip (${archive.byteLength} bytes, ${Object.keys(files).length} files)`)
