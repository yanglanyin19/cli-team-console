/**
 * Pure flow-canvas math: the persisted viewport state and the deterministic
 * layered layout.
 *
 * Nothing here touches the DOM. The UI only applies what these functions
 * return, which keeps the viewport rules (zoom bounds, anchor zoom, pan, fit,
 * reset) and the layout stability rules (a new node never moves the nodes that
 * were already placed) verifiable without a browser.
 */

export const FLOW_CANVAS_MIN_SCALE = 0.25
export const FLOW_CANVAS_MAX_SCALE = 2.5
/** Width of one node card in stage pixels. */
export const FLOW_CANVAS_NODE_WIDTH = 320
export const FLOW_CANVAS_NODE_GAP_X = 36
export const FLOW_CANVAS_NODE_GAP_Y = 44
export const FLOW_CANVAS_LANE_LABEL_HEIGHT = 30
export const FLOW_CANVAS_LANE_GAP = 26
export const FLOW_CANVAS_PADDING = 28
/** The avatar overhangs the card top; keep headroom so lanes never collide. */
export const FLOW_CANVAS_NODE_OVERHANG = 26
export const FLOW_CANVAS_DEFAULT_NODE_HEIGHT = 180

export interface FlowViewport {
  /** Stage translation in viewport pixels. */
  x: number
  y: number
  scale: number
  /** True once the user moved the viewport; auto-fit must not override it. */
  userAdjusted: boolean
}

export type FlowCanvasDirection = "left" | "right" | "up" | "down"

export function defaultViewport(): FlowViewport {
  return { x: 0, y: 0, scale: 1, userAdjusted: false }
}

export function clampFlowScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1
  return Math.min(FLOW_CANVAS_MAX_SCALE, Math.max(FLOW_CANVAS_MIN_SCALE, scale))
}

/** Never trust a transported or stored viewport: clamp it back into range. */
export function normalizeViewport(viewport: Partial<FlowViewport> | null | undefined): FlowViewport {
  if (!viewport) return defaultViewport()
  const scale = clampFlowScale(typeof viewport.scale === "number" ? viewport.scale : 1)
  const x = typeof viewport.x === "number" && Number.isFinite(viewport.x) ? viewport.x : 0
  const y = typeof viewport.y === "number" && Number.isFinite(viewport.y) ? viewport.y : 0
  return { x, y, scale, userAdjusted: viewport.userAdjusted === true }
}

/**
 * Zoom while keeping the stage point under the anchor fixed on screen.
 * The anchor is expressed in viewport pixels (pointer position).
 */
export function zoomViewportAt(
  viewport: FlowViewport,
  factor: number,
  anchorX: number,
  anchorY: number,
): FlowViewport {
  const base = normalizeViewport(viewport)
  if (!Number.isFinite(factor) || factor <= 0) return base
  const next = clampFlowScale(base.scale * factor)
  const ratio = next / base.scale
  return {
    x: anchorX - (anchorX - base.x) * ratio,
    y: anchorY - (anchorY - base.y) * ratio,
    scale: next,
    userAdjusted: true,
  }
}

export function panViewport(viewport: FlowViewport, dx: number, dy: number): FlowViewport {
  const base = normalizeViewport(viewport)
  const moveX = Number.isFinite(dx) ? dx : 0
  const moveY = Number.isFinite(dy) ? dy : 0
  return { x: base.x + moveX, y: base.y + moveY, scale: base.scale, userAdjusted: true }
}

/** Fit the whole stage into the viewport; never enlarges past 1x. */
export function fitViewport(
  contentWidth: number,
  contentHeight: number,
  viewWidth: number,
  viewHeight: number,
  padding = 20,
): FlowViewport {
  if (!(contentWidth > 0) || !(contentHeight > 0) || !(viewWidth > 0) || !(viewHeight > 0)) {
    return defaultViewport()
  }
  const availableWidth = Math.max(1, viewWidth - padding * 2)
  const availableHeight = Math.max(1, viewHeight - padding * 2)
  const scale = clampFlowScale(Math.min(1, availableWidth / contentWidth, availableHeight / contentHeight))
  return {
    x: Math.round((viewWidth - contentWidth * scale) / 2),
    y: Math.max(padding, Math.round((viewHeight - contentHeight * scale) / 2)),
    scale,
    userAdjusted: false,
  }
}

function round(value: number): number {
  return Math.round(value * 100) / 100
}

/** Stable transform string so an unchanged viewport never repaints. */
export function viewportTransform(viewport: FlowViewport): string {
  const next = normalizeViewport(viewport)
  return `translate(${round(next.x)}px, ${round(next.y)}px) scale(${round(next.scale)})`
}

export interface FlowCanvasLaneInput {
  lane: string
  label: string
  hint: string
  /** Task ids in projection order; the order is the layout's only input. */
  taskIds: readonly string[]
}

export interface FlowCanvasPlacement {
  taskId: string
  lane: string
  index: number
  x: number
  y: number
  width: number
  height: number
}

export interface FlowCanvasLaneBox {
  lane: string
  label: string
  hint: string
  x: number
  y: number
  width: number
  height: number
  taskIds: string[]
}

export interface FlowCanvasLayout {
  placements: FlowCanvasPlacement[]
  lanes: FlowCanvasLaneBox[]
  width: number
  height: number
}

/**
 * Deterministic layered layout: lanes stack top to bottom in the order they are
 * given, nodes fill a lane left to right in the given task order. A task's
 * position only depends on its lane and its index inside that lane, so a task
 * appended to a lane never moves the nodes that were already placed.
 */
export function layoutFlowCanvas(
  lanes: readonly FlowCanvasLaneInput[],
  sizes: ReadonlyMap<string, { width?: number; height?: number }> = new Map(),
): FlowCanvasLayout {
  const placements: FlowCanvasPlacement[] = []
  const laneBoxes: FlowCanvasLaneBox[] = []
  let cursorY = FLOW_CANVAS_PADDING
  let widest = 0

  for (const lane of lanes) {
    const taskIds = [...lane.taskIds]
    const nodesTop = cursorY + FLOW_CANVAS_LANE_LABEL_HEIGHT + FLOW_CANVAS_NODE_OVERHANG
    let laneHeight = 0
    let laneWidth = 0
    taskIds.forEach((taskId, index) => {
      const measured = sizes.get(taskId)
      const width = measured?.width && measured.width > 0 ? measured.width : FLOW_CANVAS_NODE_WIDTH
      const height = measured?.height && measured.height > 0 ? measured.height : FLOW_CANVAS_DEFAULT_NODE_HEIGHT
      const x = FLOW_CANVAS_PADDING + index * (FLOW_CANVAS_NODE_WIDTH + FLOW_CANVAS_NODE_GAP_X)
      placements.push({ taskId, lane: lane.lane, index, x, y: nodesTop, width, height })
      laneHeight = Math.max(laneHeight, height)
      laneWidth = Math.max(laneWidth, x + width - FLOW_CANVAS_PADDING)
    })
    const boxHeight = FLOW_CANVAS_LANE_LABEL_HEIGHT + FLOW_CANVAS_NODE_OVERHANG + laneHeight
    laneBoxes.push({
      lane: lane.lane,
      label: lane.label,
      hint: lane.hint,
      x: FLOW_CANVAS_PADDING,
      y: cursorY,
      width: Math.max(FLOW_CANVAS_NODE_WIDTH, laneWidth),
      height: boxHeight,
      taskIds,
    })
    widest = Math.max(widest, laneWidth)
    cursorY += boxHeight + FLOW_CANVAS_LANE_GAP
  }

  const width = FLOW_CANVAS_PADDING * 2 + Math.max(FLOW_CANVAS_NODE_WIDTH, widest)
  const height = Math.max(
    FLOW_CANVAS_PADDING * 2,
    cursorY - FLOW_CANVAS_LANE_GAP + FLOW_CANVAS_PADDING,
  )
  return { placements, lanes: laneBoxes, width, height }
}

export interface FlowCanvasBox {
  x: number
  y: number
  width: number
  height: number
}

/** Cubic connector from the bottom of the upstream card to the top of the downstream one. */
export function flowCanvasEdgePath(from: FlowCanvasBox, to: FlowCanvasBox): string {
  const startX = round(from.x + from.width / 2)
  const startY = round(from.y + from.height)
  const endX = round(to.x + to.width / 2)
  const endY = round(to.y)
  const span = Math.max(24, Math.abs(endY - startY) / 2)
  const direction = endY >= startY ? 1 : -1
  return [
    `M ${startX} ${startY}`,
    `C ${startX} ${round(startY + span * direction)}`,
    `${endX} ${round(endY - span * direction)}`,
    `${endX} ${endY}`,
  ].join(" ")
}

function center(box: FlowCanvasBox): { x: number; y: number } {
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

/**
 * Nearest node in a direction, used by keyboard navigation. Candidates must
 * actually lie in that direction; ties prefer the one closest to the axis.
 */
export function nearestNodeInDirection(
  placements: readonly FlowCanvasPlacement[],
  fromTaskId: string,
  direction: FlowCanvasDirection,
): string | null {
  const origin = placements.find((item) => item.taskId === fromTaskId)
  if (!origin) return null
  const from = center(origin)
  let best: { taskId: string; score: number } | null = null
  for (const candidate of placements) {
    if (candidate.taskId === fromTaskId) continue
    const point = center(candidate)
    const dx = point.x - from.x
    const dy = point.y - from.y
    const primary = direction === "left" ? -dx : direction === "right" ? dx : direction === "up" ? -dy : dy
    const secondary = direction === "left" || direction === "right" ? Math.abs(dy) : Math.abs(dx)
    if (primary <= 4) continue
    const score = primary + secondary * 2
    if (!best || score < best.score) best = { taskId: candidate.taskId, score }
  }
  return best?.taskId ?? null
}

/** Screen-space box of a placement under a viewport (used to keep focus visible). */
export function placementInViewport(placement: FlowCanvasBox, viewport: FlowViewport): FlowCanvasBox {
  const next = normalizeViewport(viewport)
  return {
    x: placement.x * next.scale + next.x,
    y: placement.y * next.scale + next.y,
    width: placement.width * next.scale,
    height: placement.height * next.scale,
  }
}

/** Minimal pan that brings a box back inside the viewport. */
export function panIntoView(
  viewport: FlowViewport,
  box: FlowCanvasBox,
  viewWidth: number,
  viewHeight: number,
  margin = 12,
): FlowViewport {
  const base = normalizeViewport(viewport)
  if (!(viewWidth > 0) || !(viewHeight > 0)) return base
  let dx = 0
  let dy = 0
  if (box.x < margin) dx = margin - box.x
  else if (box.x + box.width > viewWidth - margin) dx = viewWidth - margin - (box.x + box.width)
  if (box.y < margin) dy = margin - box.y
  else if (box.y + box.height > viewHeight - margin) dy = viewHeight - margin - (box.y + box.height)
  if (!dx && !dy) return base
  return panViewport(base, dx, dy)
}
