import { buildTeamContext, type ContextTaskFact } from "../shared/team-context.js"
import type { ProviderId, TeamTask } from "../shared/types.js"
import { featureEnabled } from "./features.js"
import type { Store } from "./store.js"
import { resolveProviderEnv } from "./task-worktree.js"

export interface TaskRecoveryResult {
  task: TeamTask
  context?: ReturnType<typeof buildTeamContext>
}

/** User-triggered recovery only; never invoked automatically by the watchdog. */
export class TaskRecovery {
  private contexts = new Map<string, string>()

  constructor(
    private readonly store: Store,
    private readonly pump: () => void,
    /** V14: clears stale cancel/interrupt flags on the TaskManager runtime. */
    private readonly onReset?: (taskId: string) => void,
  ) {}

  consumeContext(taskId: string): string {
    const context = this.contexts.get(taskId) ?? ""
    this.contexts.delete(taskId)
    return context
  }

  private assertRecoverable(task: TeamTask): void {
    if (!featureEnabled("taskWatchdog")) throw new Error("taskWatchdog 未开启；恢复工具仅用于开发隔离与故障回退。")
    if (task.status !== "failed" && task.status !== "interrupted") {
      throw new Error(`仅失败或中断任务可恢复，当前状态=${task.status}`)
    }
  }

  async retry(taskId: string, reason = "用户原地重试"): Promise<TeamTask> {
    const task = this.store.getTask(taskId)
    if (!task) throw new Error(`任务不存在: ${taskId}`)
    this.assertRecoverable(task)
    await this.store.updateTask(taskId, (current) => {
      current.status = "queued"
      current.attempt += 1
      current.error = undefined
      current.exitCode = undefined
      current.finishedAt = undefined
      current.pendingApprovals = undefined
      current.watchdogPrompt = undefined
      current.watchdogTerminated = undefined
      current.progress = { phase: "queued", label: "等待原地重试" }
    }, true)
    const updated = this.store.getTask(taskId)!
    this.store.appendEvent(taskId, {
      type: "status",
      role: "system",
      text: `原地重试已排队（attempt=${updated.attempt}）；未更换模型、未扩大权限。`,
      data: { kind: "task_retry", reason, attempt: updated.attempt },
    })
    this.onReset?.(taskId)
    this.pump()
    return updated
  }

  async takeover(taskId: string, providerId: ProviderId, reason = "用户换人接盘"): Promise<TaskRecoveryResult> {
    const task = this.store.getTask(taskId)
    if (!task) throw new Error(`任务不存在: ${taskId}`)
    this.assertRecoverable(task)
    const target = this.store.config.providers[providerId]
    if (!target || !target.enabled) throw new Error(`目标 provider 不存在或未启用: ${providerId}`)
    if (target.id === task.providerId) throw new Error("换人接盘必须选择不同的 provider")
    const targetEnv = resolveProviderEnv(target, this.store.config.wsl?.distro ?? "")
    const isPosixCwd = task.cwd.startsWith("/")
    if (targetEnv.host === "wsl") {
      if (!isPosixCwd || /^\/mnt(?:\/|$)/.test(task.cwd)) {
        throw new Error(`WSL CLI 不支持接管 Windows 或 /mnt 路径任务: ${task.cwd}`)
      }
      if (task.worktreePath) {
        throw new Error("WSL CLI 不支持接管带 worktree 的任务")
      }
    } else if (process.platform === "win32" && isPosixCwd) {
      throw new Error(`Windows CLI 不支持接管 WSL Linux 路径任务: ${task.cwd}`)
    }

    // Reuse the one existing team-context projection: whitelist, redaction,
    // budget and the read-only/non-instructional wrapper are unchanged.
    const failedFact: ContextTaskFact = {
      id: task.id,
      sessionId: task.sessionId,
      providerId: task.providerId,
      providerName: task.providerName,
      title: task.title,
      status: task.status,
      result: task.result,
      error: task.error,
      dependsOn: task.dependsOn,
    }
    const context = buildTeamContext({
      scope: task.memberSnapshot?.contextScope ?? "current_session",
      tasks: [failedFact, ...this.store.listTasks().filter((item) => item.id !== task.id)],
      sessionId: task.sessionId,
      upstreamTaskIds: [task.id, ...task.dependsOn],
    })
    await this.store.updateTask(taskId, (current) => {
      current.providerId = target.id
      current.providerName = target.name
      current.status = "queued"
      current.attempt += 1
      current.providerSessionId = undefined
      current.resumeMode = "context"
      current.error = undefined
      current.exitCode = undefined
      current.finishedAt = undefined
      current.pendingApprovals = undefined
      current.watchdogPrompt = undefined
      current.watchdogTerminated = undefined
      current.progress = { phase: "queued", label: `等待 ${target.name} 接盘` }
    }, true)
    const updated = this.store.getTask(taskId)!
    this.contexts.set(taskId, context.text)
    this.store.appendEvent(taskId, {
      type: "status",
      role: "system",
      text: `换人接盘已排队：${task.providerName} → ${target.name}（attempt=${updated.attempt}）；模型与权限保持不变。`,
      data: {
        kind: "task_takeover",
        reason,
        fromProviderId: task.providerId,
        toProviderId: target.id,
        attempt: updated.attempt,
        contextTaskIds: context.includedTaskIds,
        contextRedactions: context.redactionCount,
      },
    })
    this.onReset?.(taskId)
    this.pump()
    return { task: updated, context }
  }
}
