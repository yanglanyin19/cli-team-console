/**
 * Phase 3 conversation-stream tests: the incremental repaint planner and the
 * event fingerprint that decides which rendered rows stay frozen in the DOM.
 * The module is bundled from src so the tests exercise the real implementation.
 */
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build, stop } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

let tmpRoot
let mod

async function bundle(entry) {
  const outfile = path.join(tmpRoot, entry.replace(/[^a-z0-9]/gi, "_") + ".mjs")
  await build({ entryPoints: [path.join(root, entry)], bundle: true, platform: "node", format: "esm", outfile, logLevel: "error" })
  return await import(pathToFileURL(outfile).href)
}

function ev(seq, over) {
  return Object.assign({ seq, at: "2026-12-11T00:00:00.000Z", type: "message", role: "assistant", text: "row " + seq }, over)
}

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), "phase3-stream-"))
  mod = await bundle("src/ui/stream-diff.ts")
})

after(async () => {
  await stop()
  await rm(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
})

test("event fingerprint is stable for identical events and sensitive to every rendered field", () => {
  const base = mod.eventSignature(ev(7))
  assert.equal(mod.eventSignature(ev(7)), base)
  assert.notEqual(mod.eventSignature(ev(8)), base)
  assert.notEqual(mod.eventSignature(ev(7, { type: "tool" })), base)
  assert.notEqual(mod.eventSignature(ev(7, { role: "system" })), base)
  assert.notEqual(mod.eventSignature(ev(7, { at: "2026-12-11T00:00:01.000Z" })), base)
  assert.notEqual(mod.eventSignature(ev(7, { text: "row 7!" })), base)
  assert.notEqual(mod.eventSignature(ev(7, { text: "row 77" })), base)
  assert.notEqual(mod.eventSignature(ev(7, { cliError: { category: "quota", code: "A", message: "m", retryable: false } })), base)
  assert.notEqual(
    mod.eventSignature(ev(7, { cliError: { category: "quota", code: "B", message: "m", retryable: false } })),
    mod.eventSignature(ev(7, { cliError: { category: "quota", code: "A", message: "m", retryable: false } })),
  )
})

test("append-only growth renders exactly the new rows", () => {
  const prev = [1, 2, 3].map((n) => mod.eventSignature(ev(n)))
  const next = [1, 2, 3, 4].map((n) => mod.eventSignature(ev(n)))
  assert.deepEqual(mod.planStreamUpdate(prev, next), { keep: 3, drop: 0, append: 1 })
})

test("a rewritten middle row only drops and re-renders the diverging tail", () => {
  const prev = [1, 2, 3, 4, 5].map((n) => mod.eventSignature(ev(n)))
  const next = [1, 2, 3, 4, 5].map((n) => mod.eventSignature(n === 3 ? ev(n, { text: "changed" }) : ev(n)))
  assert.deepEqual(mod.planStreamUpdate(prev, next), { keep: 2, drop: 3, append: 3 })
})

test("truncation and reset are planned without touching the surviving prefix", () => {
  const prev = [1, 2, 3, 4].map((n) => mod.eventSignature(ev(n)))
  const next = [1, 2].map((n) => mod.eventSignature(ev(n)))
  assert.deepEqual(mod.planStreamUpdate(prev, next), { keep: 2, drop: 2, append: 0 })
  assert.deepEqual(mod.planStreamUpdate([], next), { keep: 0, drop: 0, append: 2 })
  assert.deepEqual(mod.planStreamUpdate(prev, []), { keep: 0, drop: 4, append: 0 })
  assert.deepEqual(mod.planStreamUpdate(prev, prev), { keep: 4, drop: 0, append: 0 })
})

test("a 500-event conversation repaints one row per new event instead of all of them", () => {
  const events = []
  for (let n = 1; n <= 500; n += 1) events.push(ev(n))
  const rendered = events.map(mod.eventSignature)
  events.push(ev(501))
  const next = events.map(mod.eventSignature)
  const plan = mod.planStreamUpdate(rendered, next)
  assert.deepEqual(plan, { keep: 500, drop: 0, append: 1 })
  const touched = plan.drop + plan.append
  assert.equal(touched, 1)
  assert.ok(touched * 10 <= 500, "incremental repaint must touch at least 10x fewer rows than a full rebuild")
})
