import { publicTask } from "../store.js"
import { assertId, assertPlainText, isRecord } from "../util.js"
import type { RequestContext } from "../tasks.js"
import {
  assertKeys,
  ok,
  optionalString,
  taskStatusSummary,
  type ToolCallResult,
  type ToolDependencies,
} from "./shared.js"

async function handleTeamApprove(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_approve"
  assertKeys(args, ["taskId", "approvalId", "decision", "note", "command"], name)
  const taskId = assertId(args.taskId, "taskId")
  const approvalId = args.approvalId === undefined ? undefined : assertId(args.approvalId, "approvalId")
  const decision = args.decision
  if (decision !== "allow" && decision !== "deny") throw new Error("decision 只能是 allow 或 deny")
  const note = optionalString(args.note, "note", 1000)
  const command = optionalString(args.command, "command", 4000)
  // appOnly 工具强制固定 actor="user"，防止混淆代理越权。
  const task = await deps.tasks.approve(taskId, decision, {
    actor: "user",
    approvalId,
    note,
    command,
  })
  return ok(`已回传授权决定：${decision}\n${taskStatusSummary(task)}`, { task: publicTask(task, 80) })
}

async function handleTeamApproveBatch(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_approve_batch"
  assertKeys(args, ["decision", "batchDigest", "items", "note"], name)
  const decision = args.decision
  if (decision !== "allow" && decision !== "deny") throw new Error("decision 只能是 allow 或 deny")
  const batchDigest = assertPlainText(args.batchDigest, "batchDigest", 64).trim()
  if (!batchDigest) throw new Error("batchDigest 不能为空")
  if (!Array.isArray(args.items) || !args.items.length || args.items.length > 32) {
    throw new Error("items 必须是 1..32 个待审项")
  }
  const items = args.items.map((rawItem, index) => {
    if (!isRecord(rawItem)) throw new Error(`items[${index}] 必须是对象`)
    assertKeys(rawItem, ["taskId", "approvalId", "command"], `items[${index}]`)
    const taskId = assertId(rawItem.taskId, `items[${index}].taskId`)
    const approvalId = assertId(rawItem.approvalId, `items[${index}].approvalId`)
    const command = optionalString(rawItem.command, `items[${index}].command`, 4000)
    return { taskId, approvalId, ...(command ? { command } : {}) }
  })
  const note = optionalString(args.note, "note", 1000)
  const updated = await deps.tasks.approveBatch({ items, decision, batchDigest, note })
  return ok(
    `已完成批量审批（${decision}，共 ${updated.length} 项，摘要 ${batchDigest}）`,
    { batchDigest, tasks: updated.map((task) => publicTask(task, 80)) },
  )
}

async function handleTeamHostReviewApproval(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_host_review_approval"
  assertKeys(args, ["taskId", "approvalId", "action", "hostAssessment", "note"], name)
  const taskId = assertId(args.taskId, "taskId")
  const approvalId = args.approvalId === undefined ? undefined : assertId(args.approvalId, "approvalId")
  const action = args.action
  if (action !== "allow" && action !== "deny" && action !== "escalate") {
    throw new Error("action 只能是 allow、deny 或 escalate")
  }
  const hostAssessment = assertPlainText(args.hostAssessment, "hostAssessment", 1000).trim()
  if (!hostAssessment) throw new Error("hostAssessment 不能为空")
  const note = optionalString(args.note, "note", 1000)
  const task = await deps.tasks.hostReviewApproval({
    taskId,
    approvalId,
    action,
    hostAssessment,
    note,
  })
  return ok(`宿主一审完成（${action}）：\n${taskStatusSummary(task)}`, { task: publicTask(task, 80) })
}

async function handleTeamReviewChanges(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_review_changes"
  assertKeys(args, ["taskId", "filePath", "maxDiffBytes"], name)
  const taskId = assertId(args.taskId, "taskId")
  const filePath = optionalString(args.filePath, "filePath", 512)
  const maxDiffBytes = args.maxDiffBytes === undefined ? undefined : Number(args.maxDiffBytes)
  if (maxDiffBytes !== undefined && (!Number.isInteger(maxDiffBytes) || maxDiffBytes < 4096 || maxDiffBytes > 524288)) {
    throw new Error("maxDiffBytes 必须是 4096..524288 的整数")
  }
  const { reviewWorktreeChanges } = await import("../worktree-merge.js")
  const review = await reviewWorktreeChanges(deps.store, { taskId, filePath, maxDiffBytes })
  return ok(
    `Worktree ${review.branch ?? review.taskId} 共 ${review.files.length} 个变更文件（Diff ${review.totalDiffBytes}B${review.diffTruncated ? "，已截断" : ""}）。`,
    { ...review },
  )
}

async function handleTeamMergePreview(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_merge_preview"
  assertKeys(args, ["taskId"], name)
  const taskId = assertId(args.taskId, "taskId")
  const { previewWorktreeMerge } = await import("../worktree-merge.js")
  const preview = await previewWorktreeMerge(deps.store, { taskId })
  return ok(
    preview.canMerge
      ? `合并预检通过：${preview.changedFiles.length} 个变更文件无冲突，主工作区干净。`
      : `合并预检未就绪：${preview.reason ?? "存在阻塞项"}`,
    { ...preview },
  )
}

async function handleTeamMergeApply(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_merge_apply"
  assertKeys(args, ["taskId", "confirmToken", "commitMessage", "removeWorktree", "confirmRemoveWorktree"], name)
  const taskId = assertId(args.taskId, "taskId")
  const confirmToken = assertPlainText(args.confirmToken, "confirmToken", 200).trim()
  const commitMessage = optionalString(args.commitMessage, "commitMessage", 500)
  const removeWorktree = args.removeWorktree === true
  const confirmRemoveWorktree = args.confirmRemoveWorktree === true
  const { applyWorktreeMerge } = await import("../worktree-merge.js")
  const merged = await applyWorktreeMerge(deps.store, {
    taskId,
    confirmToken,
    commitMessage,
    removeWorktree,
    confirmRemoveWorktree,
  })
  return ok(
    `已安全合并到主分支（commit ${merged.mergeCommit.slice(0, 7)}，备份 ${merged.backupRef}${merged.worktreeRemoved ? "，worktree 已清理" : ""}）。`,
    { ...merged },
  )
}

async function handleTeamMergeUndo(
  args: Record<string, unknown>,
  _context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult> {
  const name = "team_merge_undo"
  assertKeys(args, ["taskId", "preferFastReset"], name)
  const taskId = assertId(args.taskId, "taskId")
  const preferFastReset = args.preferFastReset === true
  const { undoWorktreeMerge } = await import("../worktree-merge.js")
  const undone = await undoWorktreeMerge(deps.store, { taskId, preferFastReset })
  return ok(
    `已撤销合并（${undone.method === "reset_merge" ? "git reset --merge" : "git revert -m 1"}，提交 ${undone.revertCommit.slice(0, 7)}）。`,
    { ...undone },
  )
}

export async function reviewTool(
  name: string,
  args: Record<string, unknown>,
  context: RequestContext,
  deps: ToolDependencies,
): Promise<ToolCallResult | undefined> {
  switch (name) {
    case "team_approve":
      return await handleTeamApprove(args, context, deps)
    case "team_approve_batch":
      return await handleTeamApproveBatch(args, context, deps)
    case "team_host_review_approval":
      return await handleTeamHostReviewApproval(args, context, deps)
    case "team_review_changes":
      return await handleTeamReviewChanges(args, context, deps)
    case "team_merge_preview":
      return await handleTeamMergePreview(args, context, deps)
    case "team_merge_apply":
      return await handleTeamMergeApply(args, context, deps)
    case "team_merge_undo":
      return await handleTeamMergeUndo(args, context, deps)
    default:
      return undefined
  }
}
