/**
 * Pure dependency-graph helpers shared by the server, the UI and the tests.
 * They only read task facts: nothing here writes or mutates a task record.
 */

import type { TaskExecutionMode } from "./types.js"

/** Lane that collects every task without an explicit dependency. */
export const IMPLICIT_ROOT_LANE = "implicit_root"

/** Lane for tasks whose dependencies form a cycle and cannot be layered. */
export const CYCLIC_LANE = "cyclic"

/** Trim, drop empties and duplicates while keeping the first occurrence. */
export function normalizeDependsOn(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of value) {
    if (typeof raw !== "string") continue
    const id = raw.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  return result
}

/** Legacy data and unknown values fall back to `standalone`. */
export function normalizeExecutionMode(value: unknown): TaskExecutionMode {
  return value === "serial" || value === "parallel" ? value : "standalone"
}

/** Legacy data and unknown values fall back to the first attempt. */
export function normalizeAttempt(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : 1
}

export interface DagNode {
  id: string
  dependsOn: readonly string[]
}

export class TaskDependencyCycleError extends Error {
  readonly cycle: string[]

  constructor(cycle: string[]) {
    super(`任务依赖成环，已拒绝：${cycle.join(" → ")}`)
    this.name = "TaskDependencyCycleError"
    this.cycle = cycle
  }
}

/**
 * Returns the cycle path (the first node repeated at the end) or null.
 * Dependencies pointing at unknown ids cannot close a cycle and are ignored.
 */
export function detectCycle(dependsOn: ReadonlyMap<string, readonly string[]>): string[] | null {
  const state = new Map<string, "visiting" | "done">()
  const stack: string[] = []

  const visit = (id: string): string[] | null => {
    const current = state.get(id)
    if (current === "done") return null
    if (current === "visiting") {
      const start = stack.indexOf(id)
      return [...stack.slice(start < 0 ? 0 : start), id]
    }
    state.set(id, "visiting")
    stack.push(id)
    for (const dependency of dependsOn.get(id) ?? []) {
      if (!dependsOn.has(dependency)) continue
      const found = visit(dependency)
      if (found) return found
    }
    stack.pop()
    state.set(id, "done")
    return null
  }

  for (const id of dependsOn.keys()) {
    const found = visit(id)
    if (found) return found
  }
  return null
}

/** Throws a readable error when the dependency graph contains a cycle. */
export function assertAcyclic(dependsOn: ReadonlyMap<string, readonly string[]>): void {
  const cycle = detectCycle(dependsOn)
  if (cycle) throw new TaskDependencyCycleError(cycle)
}

export interface DagLayout {
  /** Task ids per topological layer; index 0 holds the tasks with no in-graph dependency. */
  layers: string[][]
  layerOf: Map<string, number>
  /** Task ids that declared no dependency at all. */
  implicitRoot: string[]
  /** Task ids left unlayered because their dependencies form a cycle. */
  cyclic: string[]
  edges: Array<{ from: string; to: string }>
}

/**
 * Deterministic layering: a task sits one layer below its deepest in-graph
 * dependency. Cycles never throw here (the write path rejects them); the
 * affected ids are reported in `cyclic` so the read path stays renderable.
 */
export function layoutDag(nodes: readonly DagNode[]): DagLayout {
  const known = new Map<string, readonly string[]>()
  for (const node of nodes) known.set(node.id, node.dependsOn)
  const edges: Array<{ from: string; to: string }> = []
  const remaining = new Map<string, number>()
  const dependents = new Map<string, string[]>()
  for (const node of nodes) {
    const inGraph = node.dependsOn.filter((id) => known.has(id) && id !== node.id)
    remaining.set(node.id, inGraph.length)
    for (const dependency of inGraph) {
      edges.push({ from: dependency, to: node.id })
      const list = dependents.get(dependency) ?? []
      list.push(node.id)
      dependents.set(dependency, list)
    }
  }

  const layerOf = new Map<string, number>()
  const layers: string[][] = []
  let frontier = nodes.filter((node) => (remaining.get(node.id) ?? 0) === 0).map((node) => node.id)
  while (frontier.length) {
    const layerIndex = layers.length
    layers.push(frontier)
    for (const id of frontier) layerOf.set(id, layerIndex)
    const next: string[] = []
    for (const id of frontier) {
      for (const dependent of dependents.get(id) ?? []) {
        const left = (remaining.get(dependent) ?? 0) - 1
        remaining.set(dependent, left)
        if (left === 0) next.push(dependent)
      }
    }
    frontier = next
  }

  const cyclic = nodes.filter((node) => !layerOf.has(node.id)).map((node) => node.id)
  const implicitRoot = nodes.filter((node) => node.dependsOn.length === 0).map((node) => node.id)
  return { layers, layerOf, implicitRoot, cyclic, edges }
}
