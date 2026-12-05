import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function cleanup(temp) {
  return rm(temp, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
}

async function loadModule(temp, name, entry) {
  const { build } = await import("esbuild")
  const outfile = path.join(temp, `${name}.mjs`)
  await build({
    entryPoints: [path.join(root, entry)],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
  })
  return import(pathToFileURL(outfile).href)
}

async function loadCanvas(t) {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-flow-canvas-"))
  t.after(() => cleanup(temp))
  return loadModule(temp, "flow-canvas", "src/shared/flow-canvas.ts")
}

// ---- viewport state ----

test("viewport scale stays inside the 0.25x-2.5x bounds", async (t) => {
  const canvas = await loadCanvas(t)
  assert.equal(canvas.FLOW_CANVAS_MIN_SCALE, 0.25)
  assert.equal(canvas.FLOW_CANVAS_MAX_SCALE, 2.5)
  assert.equal(canvas.clampFlowScale(0.1), 0.25)
  assert.equal(canvas.clampFlowScale(1), 1)
  assert.equal(canvas.clampFlowScale(9), 2.5)
  assert.equal(canvas.clampFlowScale(Number.NaN), 1)

  const start = canvas.defaultViewport()
  assert.deepEqual(start, { x: 0, y: 0, scale: 1, userAdjusted: false })
  // Repeated zoom in saturates at the upper bound and never drifts past it.
  let viewport = start
  for (let index = 0; index < 40; index += 1) viewport = canvas.zoomViewportAt(viewport, 1.2, 0, 0)
  assert.equal(viewport.scale, 2.5)
  for (let index = 0; index < 60; index += 1) viewport = canvas.zoomViewportAt(viewport, 0.8, 0, 0)
  assert.equal(viewport.scale, 0.25)
})

test("anchored zoom keeps the stage point under the pointer fixed", async (t) => {
  const canvas = await loadCanvas(t)
  const viewport = { x: 40, y: -25, scale: 1, userAdjusted: true }
  const anchor = { x: 300, y: 180 }
  // Stage coordinates of the point under the anchor before the zoom.
  const stageX = (anchor.x - viewport.x) / viewport.scale
  const stageY = (anchor.y - viewport.y) / viewport.scale
  const zoomed = canvas.zoomViewportAt(viewport, 1.6, anchor.x, anchor.y)
  assert.equal(zoomed.scale, 1.6)
  assert.equal(zoomed.userAdjusted, true)
  assert.ok(Math.abs(zoomed.x + stageX * zoomed.scale - anchor.x) < 1e-6)
  assert.ok(Math.abs(zoomed.y + stageY * zoomed.scale - anchor.y) < 1e-6)

  // Zooming back with the inverse factor restores the original viewport.
  const restored = canvas.zoomViewportAt(zoomed, 1 / 1.6, anchor.x, anchor.y)
  assert.ok(Math.abs(restored.x - viewport.x) < 1e-6)
  assert.ok(Math.abs(restored.y - viewport.y) < 1e-6)
  assert.ok(Math.abs(restored.scale - viewport.scale) < 1e-9)
})

test("pan moves the stage and marks the viewport as user adjusted", async (t) => {
  const canvas = await loadCanvas(t)
  const panned = canvas.panViewport(canvas.defaultViewport(), -120, 64)
  assert.deepEqual(panned, { x: -120, y: 64, scale: 1, userAdjusted: true })
  // Panning never changes the scale.
  assert.equal(canvas.panViewport(panned, 10, 10).scale, 1)
})

test("fit centres the stage, never enlarges past 1x and resets to a clean viewport", async (t) => {
  const canvas = await loadCanvas(t)
  const fitted = canvas.fitViewport(1200, 900, 600, 400)
  assert.ok(fitted.scale < 1 && fitted.scale >= canvas.FLOW_CANVAS_MIN_SCALE)
  assert.equal(fitted.userAdjusted, false, "an automatic fit is not a user adjustment")
  // The whole stage is visible inside the viewport.
  assert.ok(fitted.x >= -1 && fitted.y >= -1)
  assert.ok(fitted.x + 1200 * fitted.scale <= 600 + 1)
  assert.ok(fitted.y + 900 * fitted.scale <= 400 + 1)

  // A small stage is never blown up past 1x.
  assert.equal(canvas.fitViewport(100, 100, 800, 600).scale, 1)
  // An unmeasurable stage or viewport falls back to the default.
  assert.deepEqual(canvas.fitViewport(0, 0, 600, 400), canvas.defaultViewport())

  assert.deepEqual(canvas.defaultViewport(), { x: 0, y: 0, scale: 1, userAdjusted: false })
})

test("a stored viewport is normalized before it is restored", async (t) => {
  const canvas = await loadCanvas(t)
  assert.deepEqual(canvas.normalizeViewport({ x: 12, y: -8, scale: 9, userAdjusted: true }), {
    x: 12,
    y: -8,
    scale: 2.5,
    userAdjusted: true,
  })
  assert.deepEqual(canvas.normalizeViewport({ scale: 0.01 }), { x: 0, y: 0, scale: 0.25, userAdjusted: false })
  assert.deepEqual(canvas.normalizeViewport(null), canvas.defaultViewport())
  assert.deepEqual(canvas.normalizeViewport({ x: Number.NaN, y: Number.NaN, scale: Number.NaN }), canvas.defaultViewport())
  // The transform string is stable for an unchanged viewport, so a poll that
  // restores it repaints nothing.
  const viewport = { x: 10, y: 20, scale: 1.5, userAdjusted: true }
  assert.equal(canvas.viewportTransform(viewport), canvas.viewportTransform({ ...viewport }))
  assert.equal(canvas.viewportTransform(viewport), "translate(10px, 20px) scale(1.5)")
})

// ---- deterministic layout ----

function lane(id, taskIds) {
  return { lane: id, label: id, hint: "", taskIds }
}

test("the layered layout is deterministic and lanes never overlap", async (t) => {
  const canvas = await loadCanvas(t)
  const lanes = [lane("implicit_root", ["a", "b"]), lane("layer:1", ["c"]), lane("layer:2", ["d", "e"])]
  const first = canvas.layoutFlowCanvas(lanes)
  const second = canvas.layoutFlowCanvas(lanes)
  assert.deepEqual(first, second, "same input must produce the same layout")
  assert.equal(first.placements.length, 5)

  const byId = new Map(first.placements.map((item) => [item.taskId, item]))
  // Nodes in a lane fill left to right, lanes stack top to bottom.
  assert.ok(byId.get("b").x > byId.get("a").x)
  assert.equal(byId.get("a").y, byId.get("b").y)
  assert.ok(byId.get("c").y > byId.get("a").y)
  assert.ok(byId.get("d").y > byId.get("c").y)
  for (const box of first.lanes) {
    const nodes = box.taskIds.map((id) => byId.get(id))
    for (const node of nodes) {
      assert.ok(node.y >= box.y + canvas.FLOW_CANVAS_LANE_LABEL_HEIGHT, "node sits below its lane label")
      assert.ok(node.y + node.height <= box.y + box.height + 1, "node fits inside its lane box")
    }
  }
  // Every placement stays inside the reported stage size.
  for (const placement of first.placements) {
    assert.ok(placement.x + placement.width <= first.width + 1)
    assert.ok(placement.y + placement.height <= first.height + 1)
  }
})

test("a new node never moves the nodes that were already placed", async (t) => {
  const canvas = await loadCanvas(t)
  const before = canvas.layoutFlowCanvas([lane("layer:0", ["a", "b"]), lane("layer:1", ["c"])])
  const after = canvas.layoutFlowCanvas([lane("layer:0", ["a", "b", "new"]), lane("layer:1", ["c"])])
  const previous = new Map(before.placements.map((item) => [item.taskId, item]))
  for (const placement of after.placements) {
    const old = previous.get(placement.taskId)
    if (!old) continue
    assert.equal(placement.x, old.x, `${placement.taskId} must not jump horizontally`)
    assert.equal(placement.y, old.y, `${placement.taskId} must not jump vertically`)
  }
  const added = after.placements.find((item) => item.taskId === "new")
  assert.ok(added && added.x > previous.get("b").x, "the new node is appended to its lane")

  // A whole new lane below does not move the lanes above it either.
  const grown = canvas.layoutFlowCanvas([lane("layer:0", ["a", "b", "new"]), lane("layer:1", ["c"]), lane("layer:2", ["d"])])
  const grownById = new Map(grown.placements.map((item) => [item.taskId, item]))
  assert.equal(grownById.get("a").y, previous.get("a").y)
  assert.equal(grownById.get("c").y, previous.get("c").y)
})

test("measured node sizes are honoured and missing sizes fall back", async (t) => {
  const canvas = await loadCanvas(t)
  const sizes = new Map([["a", { width: 320, height: 420 }]])
  const layout = canvas.layoutFlowCanvas([lane("layer:0", ["a", "b"])], sizes)
  const byId = new Map(layout.placements.map((item) => [item.taskId, item]))
  assert.equal(byId.get("a").height, 420)
  assert.equal(byId.get("b").height, canvas.FLOW_CANVAS_DEFAULT_NODE_HEIGHT)
  // The lane grows to fit its tallest node.
  assert.equal(layout.lanes[0].height, canvas.FLOW_CANVAS_LANE_LABEL_HEIGHT + canvas.FLOW_CANVAS_NODE_OVERHANG + 420)
})

// ---- edges + keyboard navigation ----

test("edges run from the bottom of the upstream card to the top of the downstream one", async (t) => {
  const canvas = await loadCanvas(t)
  const from = { x: 0, y: 0, width: 320, height: 200 }
  const to = { x: 356, y: 320, width: 320, height: 200 }
  const path = canvas.flowCanvasEdgePath(from, to)
  assert.match(path, /^M 160 200 C /)
  assert.match(path, /516 320$/)
  // The same boxes always produce the same path string.
  assert.equal(path, canvas.flowCanvasEdgePath(from, to))
})

test("directional keyboard navigation picks the nearest node in that direction", async (t) => {
  const canvas = await loadCanvas(t)
  const layout = canvas.layoutFlowCanvas([lane("layer:0", ["a", "b"]), lane("layer:1", ["c"])])
  assert.equal(canvas.nearestNodeInDirection(layout.placements, "a", "right"), "b")
  assert.equal(canvas.nearestNodeInDirection(layout.placements, "b", "left"), "a")
  assert.equal(canvas.nearestNodeInDirection(layout.placements, "a", "down"), "c")
  assert.equal(canvas.nearestNodeInDirection(layout.placements, "c", "up"), "a")
  // Nothing lies to the left of the leftmost node.
  assert.equal(canvas.nearestNodeInDirection(layout.placements, "a", "left"), null)
  assert.equal(canvas.nearestNodeInDirection(layout.placements, "missing", "right"), null)
})

test("panning a focused node back into view is minimal and idempotent", async (t) => {
  const canvas = await loadCanvas(t)
  const viewport = { x: 0, y: 0, scale: 1, userAdjusted: true }
  const outside = { x: 900, y: 700, width: 320, height: 200 }
  const moved = canvas.panIntoView(viewport, outside, 600, 400)
  assert.ok(moved.x < viewport.x && moved.y < viewport.y)
  const visible = canvas.placementInViewport(outside, moved)
  assert.ok(visible.x >= 0 && visible.x + visible.width <= 600)
  assert.ok(visible.y >= 0 && visible.y + visible.height <= 400)
  // Already inside: no movement at all.
  const inside = { x: 20, y: 20, width: 100, height: 100 }
  assert.deepEqual(canvas.panIntoView(viewport, inside, 600, 400), viewport)
  // A viewport without a size never moves.
  assert.deepEqual(canvas.panIntoView(viewport, outside, 0, 0), viewport)
})
