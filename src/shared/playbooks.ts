import type { DelegateInput, DelegateTaskInput, ProviderId, TaskExecutionMode, TaskMode } from "./types.js"

export type PlaybookId = "code-review-panel" | "plan-pk" | "pipeline"

export interface PlaybookSpec {
  id: PlaybookId
  title: string
  description: string
  executionMode: TaskExecutionMode
  mode: TaskMode
  recommendedCount: number
  stepLabels: string[]
}

export const PLAYBOOKS: readonly PlaybookSpec[] = [
  {
    id: "code-review-panel",
    title: "多 CLI 代码审查评审席",
    description: "并行派发多个 CLI 从实现风险、边界安全与可维护性角度进行只读代码审查并汇总。",
    executionMode: "parallel",
    mode: "read",
    recommendedCount: 3,
    stepLabels: ["并行审查 #1", "并行审查 #2", "并行审查 #3"],
  },
  {
    id: "plan-pk",
    title: "多 CLI 方案对比 PK",
    description: "针对同一目标并行产出多套独立技术方案，便于对比架构选型、代价与回退路径。",
    executionMode: "parallel",
    mode: "read",
    recommendedCount: 2,
    stepLabels: ["方案 A", "方案 B"],
  },
  {
    id: "pipeline",
    title: "串行流水线：规划 → 实现 → 审查",
    description: "基于 DAG 依赖串联三步：先只读规划、再可写实现、最后只读复核。",
    executionMode: "serial",
    mode: "edit",
    recommendedCount: 3,
    stepLabels: ["1/3 方案规划 (read)", "2/3 实现 (edit)", "3/3 验收审查 (read)"],
  },
]

export function listPlaybooks(): PlaybookSpec[] {
  return [...PLAYBOOKS]
}

export function buildPlaybookDelegateInput(
  playbookId: string,
  input: {
    prompt: string
    cwd?: string
    providerIds: ProviderId[]
    title?: string
    modelOverrides?: Partial<Record<ProviderId, string>>
  },
): DelegateInput {
  const spec = PLAYBOOKS.find((item) => item.id === playbookId)
  if (!spec) {
    throw new Error(`未知 Playbook 模板: ${playbookId}`)
  }
  const cleanPrompt = input.prompt.trim()
  if (!cleanPrompt) {
    throw new Error("Playbook 目标提示词不能为空")
  }
  const providers = [...new Set(input.providerIds.map((p) => p.trim()).filter(Boolean))]
  if (providers.length === 0) {
    throw new Error("没有可用的已启用 CLI，请先在设置中启用至少一个 CLI")
  }

  const optionalModel = (providerId: ProviderId): { model?: string } => {
    const model = input.modelOverrides?.[providerId]?.trim()
    return model ? { model } : {}
  }

  if (spec.id === "code-review-panel") {
    if (providers.length < 2) {
      throw new Error("多 CLI 代码审查评审席至少需要 2 个不同 CLI，已阻止单 CLI 自审")
    }
    const REVIEW_FOCUS = [
      "正确性、边界条件与安全漏洞",
      "架构边界、并发/生命周期与资源泄漏风险",
      "可维护性、测试覆盖与回归风险",
    ] as const
    const count = Math.min(providers.length, 3)
    const tasks: DelegateTaskInput[] = Array.from({ length: count }, (_, idx) => {
      const providerId = providers[idx]
      const focus = REVIEW_FOCUS[idx] ?? REVIEW_FOCUS[0]
      return {
        providerId,
        title: `${spec.title} · 视角 ${idx + 1}（${focus}）`,
        mode: "read",
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...optionalModel(providerId),
        prompt: [
          `[Playbook: code-review-panel | 审查视角 #${idx + 1}]`,
          `本席审查重点：${focus}。请聚焦该视角深入核查，避免泛泛而谈。`,
          cleanPrompt,
          "请输出结构化只读审查结论：1) 核心发现与问题级别；2) 潜在边界/回归风险；3) 最小改动修复建议（不直接修改文件）。",
        ].join("\n\n"),
      }
    })
    return {
      title: input.title?.trim() || `${spec.title}：${cleanPrompt.slice(0, 32)}`,
      executionMode: "parallel",
      tasks,
    }
  }

  if (spec.id === "plan-pk") {
    if (providers.length < 2) {
      throw new Error("多 CLI 方案对比 PK 至少需要 2 个不同 CLI，已阻止单 CLI 自比")
    }
    const count = Math.min(providers.length, 3)
    const tasks: DelegateTaskInput[] = Array.from({ length: count }, (_, idx) => {
      const providerId = providers[idx]
      return {
        providerId,
        title: `${spec.title} · 方案 ${String.fromCharCode(65 + idx)}`,
        mode: "read",
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...optionalModel(providerId),
        prompt: [
          `[Playbook: plan-pk | 方案 ${String.fromCharCode(65 + idx)}]`,
          cleanPrompt,
          "请给出一套可落地的只读设计方案，并明确：1) 模块拆分与文件清单；2) 关键假设与依赖风险；3) 验收标准与回退开关。",
        ].join("\n\n"),
      }
    })
    return {
      title: input.title?.trim() || `${spec.title}：${cleanPrompt.slice(0, 32)}`,
      executionMode: "parallel",
      tasks,
    }
  }

  // pipeline: 规划 (read) -> 实现 (edit) -> 审查 (read)
  if (providers.length < 2) {
    throw new Error("流水线验收审查至少需要 2 个不同 CLI，已阻止实现者自审")
  }
  const p0 = providers[0]
  const p1 = providers[1]
  const p2 = providers.length >= 3 ? providers[2] : providers[0]
  const tasks: DelegateTaskInput[] = [
    {
      providerId: p0,
      title: "流水线 1/3 · 只读规划",
      mode: "read",
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...optionalModel(p0),
      prompt: `[Playbook: pipeline | Step 1/3 规划]\n目标：${cleanPrompt}\n\n请只读分析代码并输出清晰的实现步骤与验证清单，不要修改文件。`,
    },
    {
      providerId: p1,
      title: "流水线 2/3 · 实现",
      mode: "edit",
      dependsOnIndexes: [0],
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...optionalModel(p1),
      prompt: `[Playbook: pipeline | Step 2/3 实现]\n目标：${cleanPrompt}\n\n请基于上游规划完成最小改动实现并运行相关检查，汇报改动文件与结果。`,
    },
    {
      providerId: p2,
      title: "流水线 3/3 · 验收审查",
      mode: "read",
      dependsOnIndexes: [1],
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...optionalModel(p2),
      prompt: `[Playbook: pipeline | Step 3/3 审查]\n目标：${cleanPrompt}\n\n请结合上游摘要与 Step 2 汇报的改动文件与结果，只读核查前面步骤的产出、测试结论与潜在遗漏风险，给出最终验收意见。`,
    },
  ]
  return {
    title: input.title?.trim() || `${spec.title}：${cleanPrompt.slice(0, 32)}`,
    executionMode: "serial",
    tasks,
  }
}
