import test from "node:test"
import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { evaluateChunkGraph } from "../scripts/check.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

test("chunk graph accepts a reachable transitive chunk chain", () => {
  const problems = evaluateChunkGraph({
    files: {
      "server.mjs": "import { a } from \"./chunk-a.js\"\nconst b = await import(\"./chunk-b.js\")\n",
      "app.js": "console.log(1)\n",
      "chunk-a.js": "export const a = 1\n",
      "chunk-b.js": "export const b = 2\n",
    },
  })
  assert.deepEqual(problems, [])
})

test("chunk graph reports a missing chunk import", () => {
  const problems = evaluateChunkGraph({
    files: {
      "server.mjs": "import { a } from \"./chunk-missing.js\"\n",
      "app.js": "console.log(1)\n",
    },
  })
  assert.ok(problems.some((item) => item.includes("dist/server.mjs imports missing module chunk-missing.js")))
})

test("chunk graph reports an orphan chunk left by an older build", () => {
  const problems = evaluateChunkGraph({
    files: {
      "server.mjs": "import { a } from \"./chunk-a.js\"\n",
      "app.js": "console.log(1)\n",
      "chunk-a.js": "export const a = 1\n",
      "chunk-old.js": "export const stale = true\n",
    },
  })
  assert.ok(problems.some((item) => item.includes("dist/chunk-old.js is not reachable")))
})

test("chunk graph reports an empty chunk", () => {
  const problems = evaluateChunkGraph({
    files: {
      "server.mjs": "import { a } from \"./chunk-a.js\"\n",
      "app.js": "console.log(1)\n",
      "chunk-a.js": "",
    },
  })
  assert.ok(problems.some((item) => item.includes("dist/chunk-a.js is empty")))
})

test("chunk graph rejects an import that escapes dist", () => {
  const problems = evaluateChunkGraph({
    files: {
      "server.mjs": "import { a } from \"../outside.js\"\n",
      "app.js": "console.log(1)\n",
    },
  })
  assert.ok(problems.some((item) => item.includes("imports outside dist")))
})

test("built dist passes the chunk graph gate", async (t) => {
  const dist = path.join(root, "dist")
  let entries
  try {
    entries = await readdir(dist)
  } catch {
    t.skip("dist is not built")
    return
  }
  const files = {}
  for (const name of entries) {
    if (!name.endsWith(".js") && !name.endsWith(".mjs")) continue
    files[name] = await readFile(path.join(dist, name), "utf8")
  }
  assert.ok(files["server.mjs"], "dist/server.mjs must exist")
  assert.deepEqual(evaluateChunkGraph({ files }), [])
})
