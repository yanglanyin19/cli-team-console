import { build } from "esbuild"
import { execFileSync } from "node:child_process"
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import path from "node:path"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const dist = path.join(root, "dist")
const artifacts = path.join(root, "artifacts")
const wantMetafile = process.argv.includes("--metafile")

await rm(dist, { recursive: true, force: true })
await mkdir(dist, { recursive: true })

// Build in memory and write with Node fs: some endpoint-security setups deny
// esbuild's own file writes while Node fs writes still work. Output is identical.
async function bundle(options) {
  const result = await build({ ...options, write: false, ...(wantMetafile ? { metafile: true } : {}) })
  for (const file of result.outputFiles) {
    await mkdir(path.dirname(file.path), { recursive: true })
    await writeFile(file.path, file.contents)
  }
  return result
}

const serverBuild = await bundle({
  entryPoints: { server: path.join(root, "src/server/index.ts") },
  outdir: dist,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  splitting: true,
  minify: true,
  sourcemap: false,
  charset: "utf8",
})

const uiBuild = await bundle({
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

if (wantMetafile) {
  await mkdir(artifacts, { recursive: true })
  await writeFile(path.join(artifacts, "meta-server.json"), JSON.stringify(serverBuild.metafile, null, 2))
  await writeFile(path.join(artifacts, "meta-ui.json"), JSON.stringify(uiBuild.metafile, null, 2))

  const sizes = new Map()
  let distTotal = 0
  for (const entry of await readdir(dist, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    const bytes = (await stat(path.join(dist, entry.name))).size
    sizes.set(entry.name, bytes)
    distTotal += bytes
  }
  const serverChunks = [...sizes.entries()]
    .filter(([name]) => (name.endsWith(".js") || name.endsWith(".mjs")) && name !== "app.js")
    .sort((a, b) => b[1] - a[1])
  const serverTotal = serverChunks.reduce((sum, [, bytes]) => sum + bytes, 0)
  const appJsOutput = Object.entries(uiBuild.metafile.outputs).find(([name]) => name === "app.js" || name.endsWith("/app.js"))
  const inputs = Object.entries(appJsOutput?.[1]?.inputs ?? {})
    .map(([input, info]) => ({
      file: path.relative(root, path.resolve(root, input)).split(path.sep).join("/"),
      bytes: info.bytesInOutput,
    }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 15)

  console.log(`dist total: ${distTotal} B`)
  console.log(`server chunks: ${serverTotal} B (${serverChunks.length} files)`)
  for (const [name, bytes] of serverChunks.slice(0, 10)) console.log(`  ${name}: ${bytes} B`)
  console.log(`app.js: ${sizes.get("app.js") ?? 0} B, app.css: ${sizes.get("app.css") ?? 0} B`)
  console.log("app.js metafile inputs top 15 (bytesInOutput):")
  for (const item of inputs) console.log(`  ${item.bytes} B  ${item.file}`)
}
