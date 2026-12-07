import { build } from "esbuild"
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import path from "node:path"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const dist = path.join(root, "dist")

await rm(dist, { recursive: true, force: true })
await mkdir(dist, { recursive: true })

await build({
  entryPoints: [path.join(root, "src/server/index.ts")],
  outfile: path.join(dist, "server.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  minify: true,
  sourcemap: false,
})

await build({
  entryPoints: [path.join(root, "src/ui/main.ts")],
  outfile: path.join(dist, "app.js"),
  bundle: true,
  platform: "browser",
  format: "iife",
  target: ["chrome120"],
  minify: true,
  sourcemap: false,
  loader: { ".svg": "dataurl", ".png": "dataurl", ".webp": "dataurl" },
})

const html = await readFile(path.join(root, "src/ui/app.html"), "utf8")
const cssPath = path.join(dist, "app.css")
try {
  const css = await readFile(cssPath, "utf8")
  await writeFile(cssPath, css)
} catch {}

await writeFile(path.join(dist, "app.html"), html)
await mkdir(path.join(dist, "assets", "icons"), { recursive: true })
await cp(path.join(root, "assets", "icons"), path.join(dist, "assets", "icons"), { recursive: true })
const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"))
await writeFile(path.join(dist, "build.json"), JSON.stringify({ version: pkg.version || "0.14.0", builtAt: new Date().toISOString() }, null, 2))
