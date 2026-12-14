import type { ProviderHealth, ProviderId } from "../shared/types.js"
import type { HealthService } from "./health.js"
import { runCommand } from "./process.js"
import { serverIdentity } from "./process-identity.js"
import type { Store } from "./store.js"
import { nowIso } from "./util.js"

const SENSITIVE_TEXT_RE =
  /(?:username|email|avatar|token|cookie|secret|password|api[_-]?key|bearer\s+[A-Za-z0-9._-]+|sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|glpat-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/i

export interface DoctorIssue {
  severity: "warn" | "error"
  code: string
  providerId?: string
  title: string
  suggestion: string
}

export interface DoctorProviderSummary {
  providerId: string
  name: string
  enabled: boolean
  installed: boolean
  installState?: ProviderHealth["installState"]
  version?: string
  auth: ProviderHealth["auth"]
  authDetail?: string
  source?: string
}

export interface DoctorReport {
  generatedAt: string
  overallStatus: "healthy" | "degraded" | "issues"
  environment: {
    nodeVersion: string
    gitVersion?: string
    platform: string
    arch: string
    dataDirSource: string
    readOnlyMode: boolean
    wslEnabled: boolean
    wslDistro?: string
  }
  providers: DoctorProviderSummary[]
  issues: DoctorIssue[]
  sanitizedTextSummary: string
}

/** 严格脱敏诊断文本，移除任何账号、邮箱、Token 或密钥线索。 */
export function sanitizeDoctorDetail(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const kept = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !SENSITIVE_TEXT_RE.test(line))
    .join(" | ")
  return kept ? kept.slice(0, 200) : undefined
}

async function detectGitVersion(): Promise<string | undefined> {
  const res = await runCommand("git", ["--version"], { timeoutMs: 4000 }).catch(() => null)
  if (!res || res.code !== 0) return undefined
  return res.stdout.trim().slice(0, 80) || undefined
}

/**
 * 一键环境与 CLI 诊断（严格脱敏，仅汇总版本/认证状态/沙箱/写锁与可操作建议）。
 */
export async function runDoctorDiagnostics(input: {
  store: Store
  health: HealthService
  providerId?: ProviderId
}): Promise<DoctorReport> {
  const { store, health, providerId } = input
  const targetIds = providerId
    ? [providerId]
    : Object.values(store.config.providers)
        .filter((p) => p.enabled)
        .map((p) => p.id)

  const [gitVersion, healthMap] = await Promise.all([
    detectGitVersion(),
    targetIds.length
      ? health.probeMany(targetIds, { force: Boolean(providerId), checkUpdate: false })
      : Promise.resolve({} as Record<string, ProviderHealth>),
  ])

  const issues: DoctorIssue[] = []
  const nodeMajor = Number(process.versions.node.split(".")[0])
  if (!Number.isFinite(nodeMajor) || nodeMajor < 22) {
    issues.push({
      severity: "error",
      code: "node_too_old",
      title: `Node.js 版本过低（${process.version}）`,
      suggestion: "请升级至 Node >= 22 后重启控制台 Server。",
    })
  }
  if (!gitVersion) {
    issues.push({
      severity: "warn",
      code: "git_missing",
      title: "未检测到 git 命令",
      suggestion: "请安装 Git 并加入 PATH，以支持 worktree 隔离与 Diff 审查。",
    })
  }
  if (store.isReadOnly?.()) {
    issues.push({
      severity: "warn",
      code: "store_readonly",
      title: "当前实例处于只读写锁降级模式",
      suggestion: sanitizeDoctorDetail(store.readOnlyReasonText?.()) ?? "检测到另一活跃写入实例，写入操作需在主实例执行。",
    })
  }

  const providers: DoctorProviderSummary[] = targetIds.map((id) => {
    const cfg = store.config.providers[id]
    const h = healthMap[id] ?? store.health[id]
    const installed = h?.installed === true
    const auth = h?.auth ?? "unknown"
    const authDetail = sanitizeDoctorDetail(h?.authDetail)
    if (!installed) {
      issues.push({
        severity: "error",
        code: "provider_missing",
        providerId: id,
        title: `${cfg?.name || id} 未安装或启动器不可用`,
        suggestion: h?.repairable ? `可在设置中点击一键安装/修复 ${cfg?.name || id}。` : `请检查 ${cfg?.executable || id} 是否在 PATH 中。`,
      })
    } else if (auth === "logged_out") {
      issues.push({
        severity: "warn",
        code: "provider_logged_out",
        providerId: id,
        title: `${cfg?.name || id} 登录态失效或未登录`,
        suggestion: `请在本地终端运行 ${cfg?.executable || id} 重新登录后再点击重测。`,
      })
    }
    return {
      providerId: id,
      name: cfg?.name || id,
      enabled: cfg?.enabled !== false,
      installed,
      installState: h?.installState,
      version: h?.version,
      auth,
      ...(authDetail ? { authDetail } : {}),
      source: h?.source,
    }
  })

  const hasError = issues.some((i) => i.severity === "error")
  const overallStatus = hasError ? "issues" : issues.length > 0 ? "degraded" : "healthy"
  const lines = [
    `环境诊断（${overallStatus}）：Node ${process.version}，Git ${gitVersion ?? "未检测到"}，写锁=${store.isReadOnly?.() ? "只读降级" : "主写"}`,
    ...providers.map((p) => `- ${p.name} (${p.providerId}): ${p.installed ? `installed ${p.version ?? ""}`.trim() : "missing"} | auth=${p.auth}${p.authDetail ? ` (${p.authDetail})` : ""}`),
    ...(issues.length ? ["发现项：", ...issues.map((i) => `  [${i.severity}] ${i.title} -> ${i.suggestion}`)] : ["所有检查项均正常，未发现异常。"]),
  ]

  return {
    generatedAt: nowIso(),
    overallStatus,
    environment: {
      nodeVersion: process.version,
      ...(gitVersion ? { gitVersion } : {}),
      platform: process.platform,
      arch: process.arch,
      dataDirSource: serverIdentity().dataDirSource,
      readOnlyMode: store.isReadOnly?.() === true,
      wslEnabled: store.config.wsl?.enabled === true,
      ...(store.config.wsl?.enabled && store.config.wsl.distro ? { wslDistro: store.config.wsl.distro } : {}),
    },
    providers,
    issues,
    sanitizedTextSummary: lines.join("\n"),
  }
}
