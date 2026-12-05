import type { TaskStatus, TeamTask } from "../shared/types.js"

export type Tone = "neutral" | "running" | "waiting" | "done" | "failed" | "muted" | "queued"

export interface StatusMeta {
  label: string
  catLabel: string
  catState: CatState
  tag: string
  tone: Tone
}

export type CatState = "idle" | "queued" | "running" | "waiting_approval" | "succeeded" | "failed" | "cancelled" | "interrupted" | "blocked_by_upstream" | "disabled"

export const STATUS_META: Record<TaskStatus, StatusMeta> = {
  queued: { label: "排队", catLabel: "排队等位", catState: "queued", tag: "排队", tone: "queued" },
  running: { label: "干活中", catLabel: "敲键盘干活", catState: "running", tag: "工作中", tone: "running" },
  waiting_approval: { label: "等审批", catLabel: "喝茶等审批", catState: "waiting_approval", tag: "等审批", tone: "waiting" },
  succeeded: { label: "完成", catLabel: "完成，喝茶", catState: "succeeded", tag: "完成", tone: "done" },
  failed: { label: "失败", catLabel: "趴下报错", catState: "failed", tag: "报错", tone: "failed" },
  cancelled: { label: "已取消", catLabel: "已离开", catState: "cancelled", tag: "离开", tone: "muted" },
  interrupted: { label: "已中断", catLabel: "已离开", catState: "interrupted", tag: "离开", tone: "muted" },
  blocked_by_upstream: { label: "上游阻塞", catLabel: "等上游结果", catState: "blocked_by_upstream", tag: "被阻塞", tone: "failed" },
}

export const CAT_STATE_LABEL: Record<CatState, string> = {
  idle: "待命",
  queued: "排队等位",
  running: "敲键盘干活",
  waiting_approval: "喝茶等审批",
  succeeded: "完成，喝茶",
  failed: "趴下报错",
  cancelled: "已离开",
  interrupted: "已离开",
  blocked_by_upstream: "等上游结果",
  disabled: "已停用",
}

export const PHASE_STEPS: Array<{ phase: TeamTask["progress"]["phase"]; label: string }> = [
  { phase: "queued", label: "排队" },
  { phase: "starting", label: "启动" },
  { phase: "working", label: "执行" },
  { phase: "reviewing", label: "复核" },
  { phase: "finishing", label: "收尾" },
  { phase: "done", label: "完成" },
]

export function phaseIndex(task: TeamTask): number {
  const index = PHASE_STEPS.findIndex((step) => step.phase === task.progress.phase)
  return index < 0 ? 0 : index
}

export function phaseLabel(task: TeamTask): string {
  const step = PHASE_STEPS[phaseIndex(task)]
  return task.progress.label || step.label
}

export function progressTone(task: TeamTask): Tone {
  if (task.status === "failed" || task.status === "blocked_by_upstream") return "failed"
  if (task.status === "waiting_approval") return "waiting"
  if (task.status === "succeeded") return "done"
  if (task.status === "cancelled" || task.status === "interrupted") return "muted"
  if (task.status === "running") return "running"
  return "queued"
}

export function statusMeta(status: TaskStatus): StatusMeta {
  return STATUS_META[status]
}

export function summaryTone(value: number, tone: Tone): string {
  return value > 0 ? `stat stat-${tone}` : "stat stat-empty"
}
