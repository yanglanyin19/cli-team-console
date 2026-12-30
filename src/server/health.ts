import type { ProviderConfig, ProviderHealth, ProviderInstallJob, SandboxCapability } from "../shared/types.js"
import { randomUUID } from "node:crypto"
import { readFile, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { detectSandboxCapability } from "./antigravity-policy.js"
import { providerSpawnEnv } from "./cli-env.js"
import { providerManifest } from "../shared/provider-manifest.js"
import { buildSpawnSpec, clearWhichCache, runCommand, runCommandStreaming, refreshWindowsPath, which } from "./process.js"
import { REAPER_EPOCH } from "./runtime/circuit-breaker.js"
import type { Store } from "./store.js"
import { formatError, isRecord, nowIso, oneLine, truncateBytes } from "./util.js"

export { REAPER_EPOCH } from "./runtime/circuit-breaker.js"

const PRE_FIX_FAILURE_FIELDS = [
  "cooldownUntil", "cooldownUntilMs", "cooldownMs", "consecutiveFailures",
  "failureCount", "failures", "circuitState", "failureBackoffUntil", "lastFailureAt",
] as const

/**
 * Strip persisted pre-fix failure/cooldown penalties lacking matching `reaperEpoch`
 * and attach non-intrusive `retestPending` metadata on `antigravity` (D6: still selectable).
 */
export function decorateHealthSnapshot(health: ProviderHealth): ProviderHealth {
  if (!health || typeof health !== "object") return health
  const next: Record<string, unknown> = { ...(health as unknown as Record<string, unknown>) }
  if (next.reaperEpoch !== REAPER_EPOCH) {
    for (const field of PRE_FIX_FAILURE_FIELDS) delete next[field]
  }
  if (health.providerId === "antigravity") {
    next.reaperEpoch = REAPER_EPOCH
    next.retestPending = true
    next.healthNote = "P0-0 误杀修复后待复测"
  }
  return next as unknown as ProviderHealth
}

export function healthMapWithReaperGuard(map: Record<string, ProviderHealth>): Record<string, ProviderHealth> {
  const out: Record<string, ProviderHealth> = {}
  for (const [id, health] of Object.entries(map ?? {})) out[id] = decorateHealthSnapshot(health)
  return out
}

const STANDALONE_COMMANDS = new Set([
  "npm", "npx", "pnpm", "yarn", "bun", "brew", "git", "curl", "powershell", "pwsh", "cmd", "winget", "python", "python3", "pip", "pipx", "uv",
])
const PYTHON_COMMANDS = new Set(["python", "python3", "pip"])
const PM = ["npm", "pnpm", "yarn", "bun"]
const ILLEGAL_HTTP_HEADER_RE = /is not a legal HTTP header value/i

const stripAnsi = (input: string): string => input.replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, "")
const effectiveExecutable = (provider: ProviderConfig): string => provider.custom?.executable?.trim() || provider.executable
const normalizeCommandToken = (value: string): string => path.win32.basename(value.trim()).replace(/\.(?:exe|cmd|bat|ps1)$/i, "").toLowerCase()
const runOpts = (providerId: string, timeoutMs: number, maxOutputBytes?: number) => ({
  timeoutMs,
  ...(maxOutputBytes ? { maxOutputBytes } : {}),
  env: providerSpawnEnv(providerId),
})

export function buildNpmNoUserconfigRetryArgs(
  command: string,
  args: string[],
  output: string,
  platform: NodeJS.Platform = process.platform,
): string[] | null {
  if (normalizeCommandToken(command) !== "npm" || !ILLEGAL_HTTP_HEADER_RE.test(output)) return null
  if (args.some((arg) => arg === "--userconfig" || arg.startsWith("--userconfig="))) return null
  return [...args, `--userconfig=${platform === "win32" ? "NUL" : "/dev/null"}`]
}

export function commandArgv(provider: ProviderConfig, argv: string[]): { command: string; args: string[] } | null {
  if (!argv.length) return null
  const first = argv[0]
  if (STANDALONE_COMMANDS.has(first) || first.includes("/") || first.includes("\\")) return { command: first, args: argv.slice(1) }
  const effective = effectiveExecutable(provider)
  const firstNorm = normalizeCommandToken(first)
  if (argv.length > 1 && (firstNorm === normalizeCommandToken(provider.executable) || firstNorm === normalizeCommandToken(effective))) {
    return { command: effective, args: argv.slice(1) }
  }
  return { command: effective, args: argv }
}

export function deriveNpmPackage(argv: string[] | undefined): string | null {
  if (!argv || argv.length < 3 || !PM.includes(argv[0]?.toLowerCase())) return null
  if (!argv.some((item) => item === "-g" || item === "--global" || item === "-G")) return null
  for (const token of argv.slice(1)) {
    if (token.startsWith("-") || token === "install" || token === "i" || token === "add" || token === "global") continue
    const cleaned = token.replace(/@(?:latest|next|beta|canary|[\d^~<>=.*xX-][^\s]*)$/i, "")
    if (!cleaned || (cleaned === token && token.startsWith("@") && token.split("/").length < 2)) continue
    return cleaned
  }
  return null
}

const SEMVER_LOOSE = /(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?)/
const SEMVER_FULL = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/

function looksLikeVersion(text: string): string | undefined {
  return SEMVER_LOOSE.exec(stripAnsi(text))?.[1]
}

function extractVersion(text: string): string | undefined {
  const cleaned = stripAnsi(text)
  const semver = SEMVER_FULL.exec(cleaned)?.[1]
  if (semver) return semver
  const line = cleaned.split(/\r?\n/).map((item) => item.trim()).find(Boolean)
  return line ? oneLine(line, 120) : undefined
}

function versionParts(version: string | undefined): number[] | null {
  const match = version ? /(\d+)\.(\d+)\.(\d+)/.exec(version) : null
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null
}

const compareVersions = (a: number[], b: number[]): number => a[0] !== b[0] ? (a[0] > b[0] ? 1 : -1) : a[1] !== b[1] ? (a[1] > b[1] ? 1 : -1) : a[2] === b[2] ? 0 : a[2] > b[2] ? 1 : -1

function parseQuotaPercent(text: string): { remainingPercent?: number; usedPercent?: number } {
  const pct = (value: number): number | undefined => (Number.isFinite(value) && value >= 0 && value <= 100 ? Math.round(value * 10) / 10 : undefined)
  const pair = (labelRe: string) => {
    const after = new RegExp(`(?:${labelRe})[^\\d%]{0,16}(\\d{1,3}(?:\\.\\d+)?)\\s*%`, "i").exec(text)
    const before = new RegExp(`(\\d{1,3}(?:\\.\\d+)?)\\s*%\\s*(?:${labelRe})`, "i").exec(text)
    return pct(Number(after?.[1] ?? before?.[1]))
  }
  const remaining = pair("剩余|remaining|left")
  const used = pair("已用|used|usage|consumed")
  if (remaining !== undefined) return { remainingPercent: remaining, usedPercent: pct(100 - remaining) }
  if (used !== undefined) return { usedPercent: used, remainingPercent: pct(100 - used) }
  return {}
}

function redactInlinePii(text: string): string {
  return text
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]")
    .replace(/(?:bearer\s+[A-Za-z0-9._-]+|sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|glpat-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,})/gi, "[REDACTED_TOKEN]")
}

const QODER_SECRET_LINE = /^\s*(username|email|avatar|token|cookie|secret)\s*:/i
const cleanAuthLines = (output: string): string =>
  output.split(/\r?\n/).filter((line) => !QODER_SECRET_LINE.test(line)).map(redactInlinePii).join(" ")
const LOGOUT_BASE = "not logged in|logged out|not authenticated|sign in|login required"
const QODER_LOGOUT_RE = new RegExp(`${LOGOUT_BASE}|token expired|session expired|auth expired|未登录|请登录|登录已过期|authentication required`, "i")
const GEN_LOGOUT_RE = new RegExp(`${LOGOUT_BASE}|未登录|请登录|authentication required`, "i")
const AUTH_NONE_RE = /auth\s*source\s*:\s*(none|empty|null|-)/i

export function parseAuth(provider: ProviderConfig, stdout: string, stderr: string, code: number | null): {
  auth: ProviderHealth["auth"]
  detail: string
} {
  const output = stripAnsi(`${stdout}\n${stderr}`).trim()
  const mk = (auth: ProviderHealth["auth"], detail: string) => ({ auth, detail })
  if (provider.id === "qoder") {
    if (QODER_LOGOUT_RE.test(output) || AUTH_NONE_RE.test(output)) return mk("logged_out", "Qoder CLI 未登录或已过期，请运行 qodercli login")
    if (code === 0 && output) {
      const pick = (label: string) => redactInlinePii(new RegExp(`^${label}\\s*:\\s*(.+)$`, "im").exec(output)?.[1]?.trim() ?? "")
      const parts = [[pick("auth\\s*source"), "来源"], [pick("login\\s*method"), "方式"], [pick("user\\s*type"), "类型"]]
        .filter(([v]) => v).map(([v, k]) => `${k}: ${v}`)
      if (parts.length) return mk("logged_in", `Qoder CLI 已登录（${parts.join("，")}）`)
      return mk("logged_in", oneLine(cleanAuthLines(output) || "Qoder CLI 已登录", 240))
    }
    return mk("unknown", code === 0 ? "qodercli status 无输出，未核实登录" : oneLine(cleanAuthLines(output) || `qodercli status 退出码 ${code ?? "null"}`, 240))
  }
  if (output) {
    try {
      const parsed = JSON.parse(stdout)
      if (isRecord(parsed)) {
        if (parsed.loggedIn === false || parsed.authenticated === false || parsed.authMethod === "none") return mk("logged_out", "认证命令报告未登录")
        if (parsed.loggedIn === true || parsed.authenticated === true) return mk("logged_in", "认证命令报告已登录")
      }
      if (provider.id === "opencode") {
        const list = Array.isArray(parsed) ? parsed : isRecord(parsed) && Array.isArray(parsed.providers) ? parsed.providers : null
        if (list) return list.length ? mk("logged_in", `opencode auth list: ${list.length} 个已配置 provider`) : mk("unknown", "opencode 未配置认证，免费模型仍可用")
      }
    } catch {
      // Text status formats handled below.
    }
  }
  if (GEN_LOGOUT_RE.test(output)) return mk("logged_out", oneLine(output || "CLI 未登录", 240))
  if (code === 0) return output ? mk("logged_in", oneLine(output, 240)) : mk("unknown", "认证成功但无输出，未核实登录")
  return mk("unknown", oneLine(output || `认证命令退出码 ${code ?? "null"}`, 240))
}

export function updateSourceLabel(argv: { command: string; args: string[] }): string {
  const command = argv.command.toLowerCase()
  const joined = argv.args.join(" ")
  if (PM.includes(command)) return "npm registry"
  if (command === "curl") {
    if (joined.includes("pypi.org")) return "PyPI"
    if (joined.includes("api.github.com")) return "GitHub Releases"
    if (joined.includes("stepfun.com")) return "官方 latest.json"
    if (joined.includes("factory.ai")) return "官方安装脚本"
    return "官方 HTTP 源"
  }
  return "自定义命令"
}

function installChannel(provider: ProviderConfig): "npm" | "winget" | "powershell" | "other" | "none" {
  const first = (provider.commands.install ?? [])[0]?.toLowerCase()
  if (!first) return "none"
  if (PM.includes(first)) return "npm"
  return first === "winget" ? "winget" : first === "powershell" || first === "pwsh" ? "powershell" : "other"
}

function normalizeAnchorVersion(version: string | undefined): string | undefined {
  if (!version) return undefined
  const trimmed = version.trim()
  return /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(trimmed)?.[1] ?? trimmed.replace(/^v/i, "")
}

export function computeProtocolDrift(providerId: string, detectedVersion?: string): NonNullable<ProviderHealth["protocolDrift"]> {
  const manifest = providerManifest(providerId)
  const capabilityVerified = manifest?.capabilityVerified ?? "unverified"
  const fixtureAnchor = manifest?.fixtureAnchor
  const detected = detectedVersion?.trim() || undefined
  const base = { capabilityVerified, ...(fixtureAnchor ? { fixtureAnchor } : {}), ...(detected ? { detectedVersion: detected } : {}) }
  if (capabilityVerified === "unverified" || !fixtureAnchor) {
    return { status: "unverified", ...base, detail: "暂无实机协议样本，保持未验证" }
  }
  if (!detected) return { status: "unverified", ...base, detail: `基线 ${fixtureAnchor}，未检测到当前版本` }
  const anchorVersion = normalizeAnchorVersion(fixtureAnchor)
  if (anchorVersion && anchorVersion === normalizeAnchorVersion(detected)) {
    return { status: "aligned", ...base }
  }
  return { status: "drift", ...base, detail: `CLI 版本 ${detected} 与基线 ${fixtureAnchor} 不一致（仅提示，不改写参数）` }
}

export interface ProbeOptions {
  checkUpdate?: boolean
  force?: boolean
  fresh?: boolean
  lightweight?: boolean
  signal?: AbortSignal
}

interface PythonResolution {
  prefix: string[]
  label: string
  pip: boolean
}

export class HealthService {
  private store: Store
  private lA = new Map<string, number>()
  private iF = new Map<string, Promise<ProviderHealth>>()
  private pA = 0
  private installJobs = new Map<string, ProviderInstallJob>()
  private rJ = new Set<string>()
  private pyP: Promise<PythonResolution | null> | null = null
  private nP: Promise<string | null> | null = null
  private sC?: { value: SandboxCapability; at: number }
  private pF = new Map<string, { count: number; until: number }>()
  get probeFailures(): Map<string, { count: number; until: number }> { return this.pF }

  constructor(store: Store) {
    this.store = store
    // In-memory guard on load: never penalize antigravity with pre-reaper-fix records.
    this.store.health = healthMapWithReaperGuard(this.store.health)
  }

  listInstallJobs(tailLines = 40): ProviderInstallJob[] {
    const limit = Math.max(1, tailLines)
    return [...this.installJobs.values()]
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, 30)
      .map((job) => (job.lines.length > limit ? { ...job, lines: job.lines.slice(-limit) } : job))
  }

  rP(): Promise<PythonResolution | null> {
    if (!this.pyP) {
      const pending = this.dPy()
        .then((resolved) => {
          if (!resolved && this.pyP === pending) this.pyP = null
          return resolved
        })
        .catch(() => {
          if (this.pyP === pending) this.pyP = null
          return null
        })
      this.pyP = pending
    }
    return this.pyP
  }

  private async rPa(): Promise<boolean> {
    const now = Date.now()
    if (now - this.pA < 60_000) return false
    const refreshed = await refreshWindowsPath().catch(() => false)
    this.pA = refreshed ? now : now - 55_000
    return refreshed
  }

  private async dPy(): Promise<PythonResolution | null> {
    const probe = ["-c", "import sys;print(sys.version.split()[0])"]
    for (const prefix of [["py", "-3"], ["python"], ["python3"], ["uv", "run", "python"]]) {
      const result = await runCommand(prefix[0], [...prefix.slice(1), ...probe], { timeoutMs: 12_000 })
      if (result.code === 0 && looksLikeVersion(result.stdout)) {
        const pip = await runCommand(prefix[0], [...prefix.slice(1), "-m", "pip", "--version"], { timeoutMs: 12_000 })
        return { prefix, label: prefix.join(" "), pip: pip.code === 0 }
      }
    }
    return null
  }

  private nR(): Promise<string | null> {
    if (!this.nP) {
      this.nP = (async () => {
        const result = await runCommand("npm", ["root", "-g"], { timeoutMs: 20_000 })
        return result.code === 0 ? result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || null : null
      })().catch(() => null)
    }
    return this.nP
  }

  private async rA(command: string, args: string[]): Promise<{ command: string; args: string[]; note?: string }> {
    const first = command.toLowerCase()
    if (!PYTHON_COMMANDS.has(first)) return { command, args }
    const python = await this.rP()
    if (!python) return { command, args, note: "无可用 Python（py/python/uv 均不可用）" }
    const extra = first === "pip" ? ["-m", "pip"] : []
    return { command: python.prefix[0], args: [...python.prefix.slice(1), ...extra, ...args] }
  }

  private async dB(provider: ProviderConfig): Promise<{ packagePath: string; packageName: string } | null> {
    const packageName = deriveNpmPackage(provider.commands.install) ?? deriveNpmPackage(provider.commands.update)
    if (!packageName) return null
    const root = await this.nR()
    if (!root) return null
    const packagePath = path.join(root, packageName)
    try {
      return (await stat(path.join(packagePath, "package.json"))).isFile() ? { packagePath, packageName } : null
    } catch {
      return null
    }
  }

  private cH(providerId: string, source: "cache" | "stale-cache"): ProviderHealth | undefined {
    const cached = this.store.health[providerId]
    return cached ? decorateHealthSnapshot({ ...cached, source, cachedAt: cached.checkedAt }) : undefined
  }

  async probeProvider(providerId: string, options: ProbeOptions = {}): Promise<ProviderHealth> {
    if (options.fresh) clearWhichCache()
    const existing = this.iF.get(providerId)
    if (existing) {
      if (!options.fresh && !options.checkUpdate) return await existing
      await existing.catch(() => {})
    }
    const backoff = this.pF.get(providerId)
    if (!options.force && !options.fresh) {
      if (backoff && backoff.until > Date.now()) {
        const c = this.cH(providerId, "stale-cache")
        if (c) return c
      }
      if (Date.now() - (this.lA.get(providerId) ?? 0) < 15_000) {
        const c = this.cH(providerId, "cache")
        if (c) return c
      }
    }
    const promise = this.runProbe(providerId, options)
      .then((health) => {
        this.pF.delete(providerId)
        return health
      })
      .catch((error) => {
        const count = (this.pF.get(providerId)?.count ?? 0) + 1
        this.pF.set(providerId, { count, until: Date.now() + Math.min(30_000 * 2 ** (count - 1), 5 * 60_000) })
        const fallback = !options.force && !options.fresh ? this.cH(providerId, "stale-cache") : undefined
        if (fallback) return fallback
        throw error
      })
      .finally(() => {
        if (this.iF.get(providerId) === promise) this.iF.delete(providerId)
      })
    this.iF.set(providerId, promise)
    return await promise
  }

  private async dSb(): Promise<SandboxCapability> {
    const now = Date.now()
    if (this.sC && now - this.sC.at < 5 * 60_000) return this.sC.value
    let base = detectSandboxCapability(process.platform, os.release())
    if (process.platform === "linux" && base.available === "probe") {
      try {
        if ((await readFile("/proc/sys/kernel/unprivileged_userns_clone", "utf8")).trim() === "0") {
          base = { available: false, platform: "linux", reason: "Linux 已禁用 unprivileged user namespaces" }
        }
      } catch {
        // Unreadable /proc keeps runtime calibration.
      }
    }
    const value: SandboxCapability = { ...base, checkedAt: nowIso() }
    this.sC = { value, at: now }
    return value
  }

  markAntigravitySandboxUnavailable(reason: string): void {
    const checkedAt = nowIso()
    const current = this.store.health["antigravity"]
    if (current?.capabilities?.sandbox && current.capabilities.sandbox.available !== "probe") return
    const nextCapability: SandboxCapability = {
      available: false,
      platform: current?.capabilities?.sandbox?.platform ?? process.platform,
      reason: reason.trim() || "CLI 报告原生终端沙箱不可用",
      checkedAt,
    }
    this.sC = { value: nextCapability, at: Date.now() }
    if (current) {
      try {
        this.store.updateHealth("antigravity", { ...current, capabilities: { ...current.capabilities, sandbox: nextCapability } })
      } catch {
        // Ignore persistence failure on calibration.
      }
    }
  }

  private async runProbe(providerId: string, options: ProbeOptions): Promise<ProviderHealth> {
    const provider = this.store.config.providers[providerId]
    if (!provider) throw new Error(`未知 provider: ${providerId}`)
    const capabilities = providerId === "antigravity" ? { sandbox: await this.dSb() } : undefined
    const executable = effectiveExecutable(provider)
    let executablePath = await which(executable)
    if (!executablePath && (await this.rPa())) executablePath = await which(executable)

    const versionArgv = commandArgv(provider, provider.commands.version)
    const authArgv = commandArgv(provider, provider.commands.auth)
    const localQuota = this.lQ(providerId)
    const [versionResult, authResult, quota] = await Promise.all([
      executablePath && versionArgv ? runCommand(versionArgv.command, versionArgv.args, runOpts(providerId, 12_000)) : Promise.resolve(null),
      executablePath && authArgv ? runCommand(authArgv.command, authArgv.args, runOpts(providerId, 15_000)) : Promise.resolve(null),
      executablePath ? this.qF(provider) : Promise.resolve(localQuota),
    ])
    const versionOk = !!versionResult && versionResult.code === 0 && !!looksLikeVersion(versionResult.stdout || versionResult.stderr)
    const base = { providerId, capabilities, checkedAt: nowIso(), source: "live" as const }
    let health: ProviderHealth

    if (!executablePath || !versionOk) {
      const broken = options.lightweight ? null : await this.dB(provider)
      const updStatus = options.checkUpdate ? "unsupported" : "unknown"
      const upMsg = broken ? "启动器不可用，无法检查更新" : "未安装，无法检查更新"
      health = {
        ...base,
        installed: !!broken,
        installState: broken ? "broken" : "missing",
        ...(broken ? { repairable: true, packagePath: broken.packagePath } : {}),
        executablePath: executablePath || undefined,
        detectionNote: broken
          ? executablePath ? "版本失败但 npm 包仍在，建议重装启动器" : `npm 包 ${broken.packageName} 已装但启动器缺失，一键安装可修复`
          : executablePath ? `命中 ${executablePath} 但版本失败(退出码 ${versionResult?.code ?? "null"})，疑似同名 shim` : undefined,
        auth: broken ? "unknown" : "unsupported",
        authDetail: broken ? "启动器不可用，未做认证检测" : executablePath ? "版本失败，未读凭证" : "未检测到可执行文件，未读凭证",
        quota: localQuota,
        update: { status: updStatus, detail: options.checkUpdate ? upMsg : undefined },
      }
    } else {
      const version = extractVersion(versionResult?.stdout || versionResult?.stderr || "")
      let auth: ProviderHealth["auth"] = "unknown"
      let authDetail = "无可核实的认证命令；未读取凭证"
      if (authResult) {
        if (authResult.error) authDetail = `认证检查失败: ${authResult.error}`
        else ({ auth, detail: authDetail } = parseAuth(provider, authResult.stdout, authResult.stderr, authResult.code))
      }
      const update = options.checkUpdate ? await this.cU(provider, version) : { status: "unknown" as const }
      health = {
        ...base,
        installed: true,
        installState: "installed",
        executablePath: executablePath!,
        version,
        protocolDrift: computeProtocolDrift(providerId, version),
        auth,
        authDetail,
        quota,
        update,
      }
    }
    this.lA.set(providerId, Date.now())
    return this.store.updateHealth(providerId, decorateHealthSnapshot(health))
  }

  private async cU(provider: ProviderConfig, currentVersion: string | undefined): Promise<ProviderHealth["update"]> {
    const argv = commandArgv(provider, provider.commands.checkUpdate ?? [])
    if (!argv) {
      return {
        status: "unsupported",
        detail: provider.updateCheckNote ?? (provider.updateUrl ? `无只读更新检查；官方页：${provider.updateUrl}` : "未配置只读更新检查"),
      }
    }
    const resolved = await this.rA(argv.command, argv.args)
    if (resolved.note) return { status: "unsupported", detail: resolved.note }
    const opts = runOpts(provider.id, 30_000, 256 * 1024)
    let result = await runCommand(resolved.command, resolved.args, opts)
    if (result.code !== 0) {
      const retryArgs = buildNpmNoUserconfigRetryArgs(resolved.command, resolved.args, `${result.stderr}\n${result.stdout}`)
      if (retryArgs) result = await runCommand(resolved.command, retryArgs, opts)
    }
    const source = updateSourceLabel(argv)
    const channel = installChannel(provider)
    const base = { source, channelMismatch: source === "npm registry" && (channel === "winget" || channel === "powershell") }
    if (result.error || result.code !== 0) {
      return { status: "failed", detail: result.error || oneLine(result.stderr || result.stdout || `退出码 ${result.code}`, 400), ...base }
    }
    const latest = extractVersion(result.stdout)
    if (!latest) return { status: "unknown", detail: "无法解析最新版本号", ...base }
    const currentParts = versionParts(currentVersion)
    const latestParts = versionParts(latest)
    if (!currentParts || !latestParts) return { status: "unknown", current: currentVersion, latest, detail: "版本号无法比较", ...base }
    return { status: compareVersions(latestParts, currentParts) > 0 ? "available" : "current", current: currentVersion, latest, ...base }
  }

  private lQ(providerId: string): ProviderHealth["quota"] {
    const tasks = this.store.listTasks().filter((task) => task.providerId === providerId)
    const counts = { active: 0, succeeded: 0, failed: 0, cancelled: 0 }
    for (const t of tasks) {
      if (t.status === "queued" || t.status === "running" || t.status === "waiting_approval") counts.active += 1
      else if (t.status === "succeeded") counts.succeeded += 1
      else if (t.status === "failed" || t.status === "interrupted") counts.failed += 1
      else if (t.status === "cancelled") counts.cancelled += 1
    }
    const last = tasks.at(-1)
    return {
      kind: "local_usage",
      label: "本地任务(非官方额度)",
      value: `${tasks.length} 个任务`,
      detail: (last ? `最近 ${last.id} (${last.status})。` : "尚未运行任务。") + "非服务商额度。",
      local: { total: tasks.length, ...counts },
    }
  }

  private async qF(provider: ProviderConfig): Promise<ProviderHealth["quota"]> {
    const unk = (detail: string): ProviderHealth["quota"] => ({ kind: "unknown", label: "官方额度未知", detail })
    const argv = commandArgv(provider, provider.commands.quota ?? [])
    if (!argv) return this.lQ(provider.id)
    const resolved = await this.rA(argv.command, argv.args)
    if (resolved.note) return unk(resolved.note)
    const result = await runCommand(resolved.command, resolved.args, runOpts(provider.id, 20_000, 128 * 1024))
    if (result.code !== 0 || result.error) return unk(oneLine(result.error || result.stderr || result.stdout || "额度命令失败", 400))
    const output = stripAnsi(result.stdout || result.stderr)
    return {
      kind: "official",
      label: "官方额度（配置命令）",
      value: oneLine(output, 400) || "空结果",
      detail: `provider ${provider.id} quota 命令`,
      ...parseQuotaPercent(output),
    }
  }

  async probeMany(providerIds: string[], options: ProbeOptions = {}): Promise<Record<string, ProviderHealth>> {
    const ids = providerIds.filter((id) => !!this.store.config.providers[id]).slice(0, 40)
    const health: Record<string, ProviderHealth> = { ...this.store.health }
    for (let index = 0; index < ids.length; index += 4) {
      if (options.signal?.aborted) break
      const batch = ids.slice(index, index + 4)
      const results = await Promise.allSettled(batch.map((id) => this.probeProvider(id, options)))
      results.forEach((result, offset) => {
        if (result.status === "fulfilled") health[batch[offset]] = result.value
      })
    }
    return health
  }

  async checkUpdates(providerIds?: string[], options: { signal?: AbortSignal } = {}): Promise<Record<string, ProviderHealth>> {
    const ids = (providerIds ?? Object.keys(this.store.config.providers)).filter((id) => !!this.store.config.providers[id]?.enabled)
    await this.probeMany(ids, { force: true, checkUpdate: true, signal: options.signal })
    return this.store.health
  }

  startProviderCommand(providerId: string, kind: "install" | "update"): ProviderInstallJob {
    const provider = this.store.config.providers[providerId]
    if (!provider) throw new Error(`未知 provider: ${providerId}`)
    if (this.rJ.has(providerId)) throw new Error(`${provider.name} 已有安装或更新任务在运行`)
    const argv = commandArgv(provider, kind === "install" ? provider.commands.install ?? [] : provider.commands.update)
    if (!argv) throw new Error(kind === "install" ? "未配置一键安装命令，请用官方安装页" : "未配置更新命令，请手动更新")
    const job: ProviderInstallJob = {
      id: `job_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      providerId,
      kind,
      command: [argv.command, ...argv.args].join(" "),
      status: "running",
      lines: [],
      startedAt: nowIso(),
    }
    this.installJobs.set(providerId, job)
    this.rJ.add(providerId)
    this.store.bumpRevision()
    void this.rj(providerId, kind, argv, job)
    return job
  }

  iI(providerId: string): boolean {
    return this.rJ.has(providerId)
  }

  private aL(job: ProviderInstallJob, stream: "stdout" | "stderr" | "system", text: string): void {
    const line = truncateBytes(text, 4000)
    if (!line.trim() && stream !== "system") return
    job.lines.push({ seq: job.lines.length + 1, at: nowIso(), stream, text: line })
    if (job.lines.length > 500) job.lines.splice(0, job.lines.length - 500)
    this.store.bumpRevision()
  }

  private async rj(providerId: string, kind: "install" | "update", argv: { command: string; args: string[] }, job: ProviderInstallJob): Promise<void> {
    const streamOpts = (onLine: (stream: "stdout" | "stderr", line: string) => void) =>
      ({ timeoutMs: 600_000, maxOutputBytes: 2 * 1024 * 1024, env: providerSpawnEnv(providerId), onLine })
    const failWithLine = (msg: string, logText = `失败：${msg}`): void => {
      job.status = "failed"
      job.error = msg
      job.finishedAt = nowIso()
      this.aL(job, "system", logText)
    }

    try {
      const resolved = await this.rA(argv.command, argv.args)
      job.command = [resolved.command, ...resolved.args].join(" ")
      if (resolved.note) {
        failWithLine(resolved.note, resolved.note)
        return
      }
      if (resolved.command !== argv.command) {
        this.aL(job, "system", `已使用 Python：${resolved.command} ${resolved.args.slice(0, 2).join(" ")}`)
      }
      const providerExec = this.store.config.providers[providerId]?.executable ?? ""
      const isSelfInstall = kind === "install" && providerExec && path.basename(resolved.command).toLowerCase() === path.basename(providerExec).toLowerCase()
      if (!isSelfInstall) {
        const trySpec = () => buildSpawnSpec(resolved.command, resolved.args).then(() => null, (err) => err)
        let preflightErr = await trySpec()
        if (preflightErr) {
          await refreshWindowsPath().catch(() => false)
          clearWhichCache()
          preflightErr = await trySpec()
        }
        if (preflightErr) {
          failWithLine(`更新/安装预检失败：无法执行「${resolved.command}」（${formatError(preflightErr)}），请确认在 PATH 中，未改配置`)
          return
        }
      }
      this.aL(job, "system", `开始${kind === "install" ? "安装" : "更新"}：${job.command}`)
      let recentOutput = ""
      let result = await runCommandStreaming(resolved.command, resolved.args, streamOpts((stream, line) => {
        if (recentOutput.length < 8192) recentOutput += `${line}\n`
        this.aL(job, stream, line)
      }))
      if (result.code !== 0 && !result.timedOut) {
        const retryArgs = buildNpmNoUserconfigRetryArgs(resolved.command, resolved.args, recentOutput)
        if (retryArgs) {
          this.aL(job, "system", "npm userconfig 非法 HTTP 头，已跳过并重试一次；建议清理 ~/.npmrc。")
          job.command = [resolved.command, ...retryArgs].join(" ")
          result = await runCommandStreaming(resolved.command, retryArgs, streamOpts((stream, line) => this.aL(job, stream, line)))
        }
      }
      job.exitCode = result.code
      if (result.error) job.error = result.error
      if (result.code !== 0 && !job.error) job.error = `命令退出码 ${result.code ?? "null"}`
      if (result.timedOut) job.error = "安装/更新命令超时，已终止进程树"
      job.status = job.error ? "failed" : "succeeded"
      this.aL(job, "system", job.error ? `失败：${job.error}` : `${kind === "install" ? "安装" : "更新"}完成`)
      job.finishedAt = nowIso()
      if (job.status === "succeeded") {
        this.pF.delete(providerId)
        await refreshWindowsPath().catch(() => false)
        clearWhichCache()
        const health = await this.probeProvider(providerId, { force: true, fresh: true, checkUpdate: false }).catch(() => {})
        if (health) job.health = health
      }
    } catch (error) {
      failWithLine(formatError(error))
    } finally {
      this.rJ.delete(providerId)
      this.store.bumpRevision()
    }
  }
}
