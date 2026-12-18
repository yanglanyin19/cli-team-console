import { build } from "esbuild"
import { execFileSync } from "node:child_process"
import { cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import path from "node:path"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const dist = path.join(root, "dist")

await rm(dist, { recursive: true, force: true })
await mkdir(dist, { recursive: true })

// Build in memory and write with Node fs: some endpoint-security setups deny
// esbuild's own file writes while Node fs writes still work. Output is identical.
async function bundle(options) {
  const result = await build({ ...options, write: false })
  for (const file of result.outputFiles) {
    await mkdir(path.dirname(file.path), { recursive: true })
    await writeFile(file.path, file.contents)
  }
}

await bundle({
  entryPoints: { server: path.join(root, "src/server/index.ts") },
  outdir: dist,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  splitting: true,
  minify: true,
  sourcemap: false,
})

await bundle({
  entryPoints: [path.join(root, "src/ui/main.ts")],
  outfile: path.join(dist, "app.js"),
  bundle: true,
  platform: "browser",
  format: "iife",
  target: ["chrome120"],
  minify: true,
  sourcemap: false,
  charset: "utf8",
  loader: { ".svg": "dataurl", ".png": "dataurl", ".webp": "dataurl" },
})

// The entry is emitted as server.js by the splitter; the manifest expects server.mjs.
await rename(path.join(dist, "server.js"), path.join(dist, "server.mjs"))

const html = await readFile(path.join(root, "src/ui/app.html"), "utf8")

await writeFile(path.join(dist, "app.html"), html)
await mkdir(path.join(dist, "assets", "icons"), { recursive: true })
await cp(path.join(root, "assets", "icons"), path.join(dist, "assets", "icons"), { recursive: true })
const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"))
function gitOutput(args) {
  try {
    return execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
  } catch {
    return ""
  }
}
const commit = gitOutput(["rev-parse", "--short", "HEAD"]) || "unknown"
const dirty = gitOutput(["status", "--porcelain"]).length > 0
await writeFile(
  path.join(dist, "build.json"),
  JSON.stringify({ version: pkg.version || "0.15.0", builtAt: new Date().toISOString(), commit, dirty }, null, 2),
)
