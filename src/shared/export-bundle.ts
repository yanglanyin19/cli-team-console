/**
 * One-click, redacted session export bundle, inspired by VS Code / Cursor
 * "copy / export transcript" flows.
 *
 * A bundle captures a single run: its DAG topology, per-task timing detail, a
 * redacted event stream and the approval / merge audit summaries. Every string
 * passes through the repository's second-pass redaction rules so credentials
 * and PII never leave the process. Output is capped at `MAX_BUNDLE_BYTES`.
 *
 * Lives in `src/shared/` (not `src/server/`) so the browser UI can reuse the
 * redacted export without violating the UI → server architecture gate.
 */
import { redactSensitiveText } from "./team-context.js"
import { layoutDag } from "./task-dag.js"

export const MAX_BUNDLE_BYTES = 512 * 1024

export interface ExportRun {
  id: string
  title?: string
  status?: string
  createdAt?: string
  executionMode?: string
  taskIds?: readonly string[]
}

export interface ExportTaskEvent {
  seq?: number
  at?: string
  type?: string
  role?: string
  text?: string
}

export interface ExportTask {
  id: string
  title?: string
  providerName?: string
  providerId?: string
  status?: string
  startedAt?: string
  finishedAt?: string
  createdAt?: string
  attempt?: number
  dependsOn?: readonly string[]
  result?: string
  error?: string
  events?: readonly ExportTaskEvent[]
}

export interface ExportApproval {
  id?: string
  taskId?: string
  question?: string
  status?: string
  decision?: string
  riskLevel?: string
  actor?: string
  requestedAt?: string
  resolvedAt?: string
}

export interface ExportMerge {
  taskId?: string
  status?: string
  branch?: string
  mergeCommit?: string
  mergedAt?: string
  revertedAt?: string
  repoRoot?: string
}

export interface SessionExportInput {
  run: ExportRun
  tasks: readonly ExportTask[]
  approvals?: readonly ExportApproval[]
  merges?: readonly ExportMerge[]
  format: "markdown" | "json"
}

export interface SessionExportBundle {
  filename: string
  mimeType: string
  content: string
  redactionCount: number
  truncated: boolean
}

interface TaskReport {
  id: string
  title: string
  providerName: string
  providerId: string
  status: string
  attempt: number
  startedAt: string | null
  finishedAt: string | null
  durationMs: number | null
  dependsOn: string[]
  result: string | null
  error: string | null
  events: Required<ExportTaskEvent>[]
}

interface BundleModel {
  run: { id: string; title: string; status: string; createdAt: string; executionMode: string; taskIds: string[] }
  dag: { layers: string[][]; edges: Array<{ from: string; to: string }>; implicitRoot: string[]; cyclic: string[] }
  tasks: TaskReport[]
  approvals: Required<ExportApproval>[]
  merges: Required<ExportMerge>[]
}

function durationMs(startedAt?: string, finishedAt?: string): number | null {
  if (!startedAt || !finishedAt) return null
  const start = Date.parse(startedAt)
  const end = Date.parse(finishedAt)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null
  return end - start
}

function buildModel(input: SessionExportInput): BundleModel {
  const tasks: TaskReport[] = input.tasks.map((task) => {
    const events = (task.events ?? []).map((event, index) => ({
      seq: typeof event.seq === "number" ? event.seq : index + 1,
      at: event.at ?? "",
      type: event.type ?? "raw",
      role: event.role ?? "",
      text: event.text ?? "",
    }))
    return {
      id: task.id,
      title: task.title ?? task.id,
      providerName: task.providerName ?? "",
      providerId: task.providerId ?? "",
      status: task.status ?? "unknown",
      attempt: typeof task.attempt === "number" && task.attempt >= 1 ? task.attempt : 1,
      startedAt: task.startedAt ?? null,
      finishedAt: task.finishedAt ?? null,
      durationMs: durationMs(task.startedAt, task.finishedAt),
      dependsOn: [...(task.dependsOn ?? [])],
      result: task.result ?? null,
      error: task.error ?? null,
      events,
    }
  })
  const layout = layoutDag(tasks.map((task) => ({ id: task.id, dependsOn: task.dependsOn })))
  const approvals = (input.approvals ?? []).map((approval) => ({
    id: approval.id ?? "",
    taskId: approval.taskId ?? "",
    question: approval.question ?? "",
    status: approval.status ?? "",
    decision: approval.decision ?? "",
    riskLevel: approval.riskLevel ?? "",
    actor: approval.actor ?? "",
    requestedAt: approval.requestedAt ?? "",
    resolvedAt: approval.resolvedAt ?? "",
  }))
  const merges = (input.merges ?? []).map((merge) => ({
    taskId: merge.taskId ?? "",
    status: merge.status ?? "",
    branch: merge.branch ?? "",
    mergeCommit: merge.mergeCommit ?? "",
    mergedAt: merge.mergedAt ?? "",
    revertedAt: merge.revertedAt ?? "",
    repoRoot: merge.repoRoot ?? "",
  }))
  return {
    run: {
      id: input.run.id,
      title: input.run.title ?? input.run.id,
      status: input.run.status ?? "",
      createdAt: input.run.createdAt ?? "",
      executionMode: input.run.executionMode ?? "",
      taskIds: [...(input.run.taskIds ?? [])],
    },
    dag: { layers: layout.layers, edges: layout.edges, implicitRoot: layout.implicitRoot, cyclic: layout.cyclic },
    tasks,
    approvals,
    merges,
  }
}

function cell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ")
}

function buildMarkdown(model: BundleModel): string {
  const lines: string[] = []
  lines.push(`# 会话导出：${model.run.title}`)
  lines.push("")
  lines.push(`- Run: ${model.run.id}`)
  if (model.run.status) lines.push(`- 状态: ${model.run.status}`)
  if (model.run.createdAt) lines.push(`- 创建时间: ${model.run.createdAt}`)
  if (model.run.executionMode) lines.push(`- 执行模式: ${model.run.executionMode}`)
  lines.push(`- 任务数: ${model.tasks.length}`)
  lines.push("")

  lines.push("## DAG 拓扑")
  lines.push("")
  model.dag.layers.forEach((layer, index) => {
    lines.push(`- 第 ${index + 1} 层: ${layer.length ? layer.join(", ") : "—"}`)
  })
  if (model.dag.edges.length) {
    lines.push(`- 依赖边: ${model.dag.edges.map((edge) => `${edge.from} → ${edge.to}`).join(", ")}`)
  }
  if (model.dag.implicitRoot.length) lines.push(`- 无依赖根: ${model.dag.implicitRoot.join(", ")}`)
  if (model.dag.cyclic.length) lines.push(`- 成环任务: ${model.dag.cyclic.join(", ")}`)
  lines.push("")

  lines.push("## 任务明细")
  lines.push("")
  lines.push("| 任务 | 提供方 | 状态 | 尝试 | 开始 | 结束 | 耗时(ms) |")
  lines.push("| --- | --- | --- | --- | --- | --- | --- |")
  for (const task of model.tasks) {
    lines.push(
      `| ${cell(task.title)} | ${cell(task.providerName)} | ${task.status} | ${task.attempt} | ` +
        `${task.startedAt ?? "—"} | ${task.finishedAt ?? "—"} | ${task.durationMs ?? "—"} |`,
    )
  }
  for (const task of model.tasks) {
    if (task.result) lines.push(`- [${task.id}] 结果: ${task.result}`)
    if (task.error) lines.push(`- [${task.id}] 错误: ${task.error}`)
  }
  lines.push("")

  lines.push("## 事件流")
  lines.push("")
  const events = model.tasks.flatMap((task) => task.events.map((event) => ({ taskId: task.id, event })))
  if (!events.length) {
    lines.push("- （无事件）")
  } else {
    for (const { taskId, event } of events) {
      const role = event.role ? ` ${event.role}` : ""
      lines.push(`- [${taskId}#${event.seq} ${event.at} ${event.type}${role}] ${event.text}`)
    }
  }
  lines.push("")

  lines.push("## 审批审计")
  lines.push("")
  if (!model.approvals.length) {
    lines.push("- （无审批记录）")
  } else {
    for (const approval of model.approvals) {
      lines.push(
        `- [${approval.taskId || approval.id}] ${approval.status || "unknown"}` +
          `${approval.decision ? ` / ${approval.decision}` : ""}` +
          `${approval.riskLevel ? ` / ${approval.riskLevel}` : ""}` +
          `${approval.actor ? ` / ${approval.actor}` : ""} · ${approval.question}`,
      )
    }
  }
  lines.push("")

  lines.push("## 合并审计")
  lines.push("")
  if (!model.merges.length) {
    lines.push("- （无合并记录）")
  } else {
    for (const merge of model.merges) {
      lines.push(
        `- [${merge.taskId}] ${merge.status}` +
          `${merge.branch ? ` · ${merge.branch}` : ""}` +
          `${merge.mergeCommit ? ` · ${merge.mergeCommit}` : ""}` +
          `${merge.mergedAt ? ` · ${merge.mergedAt}` : ""}` +
          `${merge.revertedAt ? ` · 回滚 ${merge.revertedAt}` : ""}`,
      )
    }
  }
  return lines.join("\n")
}

function deepRedact(value: unknown): { value: unknown; count: number } {
  if (typeof value === "string") {
    const result = redactSensitiveText(value)
    return { value: result.text, count: result.count }
  }
  if (Array.isArray(value)) {
    let count = 0
    const out = value.map((entry) => {
      const result = deepRedact(entry)
      count += result.count
      return result.value
    })
    return { value: out, count }
  }
  if (value && typeof value === "object") {
    let count = 0
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const result = deepRedact(entry)
      count += result.count
      out[key] = result.value
    }
    return { value: out, count }
  }
  return { value, count: 0 }
}

function truncateUtf8(input: string, maxBytes: number): string {
  const buffer = Buffer.from(input, "utf8")
  if (buffer.length <= maxBytes) return input
  const marker = "\n…[bundle truncated]"
  const reserve = Buffer.byteLength(marker, "utf8")
  const end = Math.max(0, maxBytes - reserve)
  const text = buffer.subarray(0, end).toString("utf8").replace(/\uFFFD+$/u, "")
  return `${text}${marker}`
}

function buildFilename(runId: string, createdAt: string | undefined, ext: string): string {
  const parsed = createdAt ? Date.parse(createdAt) : NaN
  const stamp = (Number.isFinite(parsed) ? new Date(parsed) : new Date()).toISOString().replace(/[:.]/g, "-")
  const safeId = String(runId).replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "") || "run"
  return `session-${safeId}-${stamp}.${ext}`
}

/** Build a redacted, size-capped export bundle for one run. */
export function buildSessionExportBundle(input: SessionExportInput): SessionExportBundle {
  if (!input || typeof input !== "object" || !input.run || !Array.isArray(input.tasks)) {
    throw new Error("buildSessionExportBundle 需要 run 与 tasks")
  }
  const format = input.format
  if (format !== "markdown" && format !== "json") {
    throw new Error(`不支持的导出格式：${String(format)}`)
  }
  const model = buildModel(input)

  let content: string
  let redactionCount: number
  if (format === "json") {
    const redacted = deepRedact(model)
    content = JSON.stringify(redacted.value, null, 2)
    redactionCount = redacted.count
  } else {
    const redacted = redactSensitiveText(buildMarkdown(model))
    content = redacted.text
    redactionCount = redacted.count
  }

  const truncated = Buffer.byteLength(content, "utf8") > MAX_BUNDLE_BYTES
  if (truncated) content = truncateUtf8(content, MAX_BUNDLE_BYTES)

  return {
    filename: buildFilename(model.run.id, input.run.createdAt, format === "json" ? "json" : "md"),
    mimeType: format === "json" ? "application/json" : "text/markdown",
    content,
    redactionCount,
    truncated,
  }
}
