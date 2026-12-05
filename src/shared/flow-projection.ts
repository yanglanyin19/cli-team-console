/**
 * Read-only flow projections.
 *
 * The write path keeps a single task fact record; this module derives two
 * read projections from it and reports where they disagree. The legacy
 * projection reproduces the old "sort by status" flow so the new DAG
 * projection can be compared against it without touching stored facts.
 */

import type {
  FlowDiagnostics,
  FlowProjection,
  FlowProjectionDifference,
  FlowProjectionNode,
  TaskExecutionMode,
  TaskStatus,
} from "./types.js"
import {
  CYCLIC_LANE,
  IMPLICIT_ROOT_LANE,
  layoutDag,
  normalizeAttempt,
  normalizeDependsOn,
} from "./task-dag.js"

export interface ProjectionTask {
  id: string
  status: TaskStatus
  createdAt: string
  dependsOn?: readonly string[]
  order?: number
  executionMode?: TaskExecutionMode
  attempt?: number
  blockedByUpstream?: readonly string[]
}

/** Rank used by the legacy flow view to fake a causal order out of statuses. */
export function legacyStatusRank(status: TaskStatus): number {
  if (status === "running") return 0
  if (status === "waiting_approval") return 1
  if (status === "queued") return 2
  if (status === "succeeded") return 3
  if (status === "failed" || status === "interrupted" || status === "blocked_by_upstream") return 4
  return 5
}

function node(
  task: ProjectionTask,
  lane: string,
  layer: number,
  implicit: boolean,
): FlowProjectionNode {
  return {
    taskId: task.id,
    lane,
    layer,
    dependsOn: normalizeDependsOn(task.dependsOn),
    status: task.status,
    attempt: normalizeAttempt(task.attempt),
    blockedByUpstream: normalizeDependsOn(task.blockedByUpstream),
    implicit,
  }
}

/** Old read path: order by status rank, then creation time. No real edges. */
export function legacyStatusProjection(tasks: readonly ProjectionTask[]): FlowProjection {
  const ordered = [...tasks].sort(
    (a, b) =>
      legacyStatusRank(a.status) - legacyStatusRank(b.status) ||
      a.createdAt.localeCompare(b.createdAt) ||
      a.id.localeCompare(b.id),
  )
  return {
    kind: "legacy_status",
    order: ordered.map((task) => task.id),
    nodes: ordered.map((task) => node(task, `status:${task.status}`, legacyStatusRank(task.status), false)),
    edges: [],
    implicitRoot: [],
    cyclic: [],
  }
}

function baseOrder(tasks: readonly ProjectionTask[], runTaskIds?: readonly string[]): ProjectionTask[] {
  const runIndex = new Map<string, number>()
  for (const [index, id] of (runTaskIds ?? []).entries()) runIndex.set(id, index)
  const byCreation = [...tasks].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  )
  const fallbackIndex = new Map(byCreation.map((task, index) => [task.id, index]))
  const indexOf = (task: ProjectionTask): number => runIndex.get(task.id) ?? fallbackIndex.get(task.id) ?? 0
  return [...tasks].sort((a, b) => {
    const orderA = typeof a.order === "number" ? a.order : null
    const orderB = typeof b.order === "number" ? b.order : null
    if (orderA !== null && orderB !== null && orderA !== orderB) return orderA - orderB
    return indexOf(a) - indexOf(b)
  })
}

/** New read path: order by run order + explicit dependencies, never by status. */
export function dagProjection(tasks: readonly ProjectionTask[], runTaskIds?: readonly string[]): FlowProjection {
  const base = baseOrder(tasks, runTaskIds)
  const layout = layoutDag(base.map((task) => ({ id: task.id, dependsOn: normalizeDependsOn(task.dependsOn) })))
  const implicit = new Set(layout.implicitRoot)
  const cyclic = new Set(layout.cyclic)
  const byId = new Map(base.map((task) => [task.id, task]))
  const order = [
    ...layout.layers.flat(),
    ...layout.cyclic,
  ]
  const nodes = order
    .map((id) => byId.get(id))
    .filter((task): task is ProjectionTask => !!task)
    .map((task) => {
      const isImplicit = implicit.has(task.id)
      const layer = layout.layerOf.get(task.id) ?? 0
      const lane = cyclic.has(task.id)
        ? CYCLIC_LANE
        : isImplicit
          ? IMPLICIT_ROOT_LANE
          : `layer:${layer}`
      return node(task, lane, layer, isImplicit)
    })
  return {
    kind: "dag_topology",
    order,
    nodes,
    edges: layout.edges,
    implicitRoot: layout.implicitRoot,
    cyclic: layout.cyclic,
  }
}

/**
 * Switch-aware read projection used by the flow board: the DAG projection while
 * `flow.dataSource` is on, the legacy status projection once it is off. Pure and
 * read-only — the stored task facts and the single write path are untouched.
 */
export function selectFlowProjection(
  tasks: readonly ProjectionTask[],
  runTaskIds: readonly string[] | undefined,
  useDag: boolean,
): FlowProjection {
  return useDag ? dagProjection(tasks, runTaskIds) : legacyStatusProjection(tasks)
}

/** Every disagreement between the two projections, each with a readable reason. */
export function compareFlowProjections(
  legacy: FlowProjection,
  dag: FlowProjection,
): FlowProjectionDifference[] {
  const differences: FlowProjectionDifference[] = []
  const legacyNodes = new Map(legacy.nodes.map((item) => [item.taskId, item]))
  const legacyIndex = new Map(legacy.order.map((id, index) => [id, index]))
  const dagIndex = new Map(dag.order.map((id, index) => [id, index]))
  const legacyEdges = new Set(legacy.edges.map((edge) => `${edge.from}->${edge.to}`))

  for (const item of dag.nodes) {
    const before = legacyNodes.get(item.taskId)
    if (!before) continue
    const from = legacyIndex.get(item.taskId) ?? -1
    const to = dagIndex.get(item.taskId) ?? -1
    if (from !== to) {
      differences.push({
        taskId: item.taskId,
        kind: "order",
        legacy: `第 ${from + 1} 位`,
        dag: `第 ${to + 1} 位`,
        explanation:
          `旧投影按状态排序推断先后（${before.lane}），新投影按 run 顺序与 dependsOn 拓扑分层（${item.lane}）。`,
      })
    }
    // `implicit_root` is the absence of a structural claim, so it is only
    // explained through the order difference; a topology layer or a cyclic
    // lane is a position the legacy projection could never express.
    if (before.lane !== item.lane && !item.implicit) {
      differences.push({
        taskId: item.taskId,
        kind: "lane",
        legacy: before.lane,
        dag: item.lane,
        explanation: `该任务有显式依赖，新投影把它放到拓扑分层 ${item.lane}；旧投影只能按状态分组。`,
      })
    }
    if (item.blockedByUpstream.length) {
      differences.push({
        taskId: item.taskId,
        kind: "blocked",
        legacy: "无上游阻塞概念",
        dag: `blocked_by_upstream: ${item.blockedByUpstream.join(", ")}`,
        explanation: "新投影区分自身失败与上游失败级联跳过；旧投影只能看到状态排序。",
      })
    }
  }

  for (const edge of dag.edges) {
    if (legacyEdges.has(`${edge.from}->${edge.to}`)) continue
    differences.push({
      taskId: edge.to,
      kind: "edge",
      legacy: "无显式连线",
      dag: `${edge.from} → ${edge.to}`,
      explanation: "新投影按 dependsOn 画真实依赖连线；旧投影没有任何显式依赖边。",
    })
  }

  return differences
}

/**
 * Runs both projections over the same task facts. Read-only: the result is a
 * diagnostic report and is never written back into the task records.
 */
export function buildFlowDiagnostics(
  tasks: readonly ProjectionTask[],
  runTaskIds?: readonly string[],
  generatedAt = new Date().toISOString(),
): FlowDiagnostics {
  const legacy = legacyStatusProjection(tasks)
  const dag = dagProjection(tasks, runTaskIds)
  const differences = compareFlowProjections(legacy, dag)
  return {
    generatedAt,
    equal: differences.length === 0,
    differenceCount: differences.length,
    differences,
  }
}
