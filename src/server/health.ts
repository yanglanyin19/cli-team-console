import type { ProviderConfig, ProviderHealth, ProviderInstallJob, SandboxCapability } from "../shared/types.js"
import { randomUUID } from "node:crypto"
import { readFile, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { detectSandboxCapability } from "./antigravity-policy.js"
import { providerSpawnEnv } from "./cli-env.js"
import { providerManifest } from "../shared/provider-manifest.js"
import { PROVIDER_CATALOG } from "../shared/providers.js"
import { featureEnabled, getWslDistroConfig } from "./features.js"
import { clearWhichCache, isWslCommand, runCommand, runCommandStreaming, refreshWindowsPath, which } from "./process.js"
import type { Store } from "./store.js"
import { formatError, isRecord, nowIso, oneLine, truncateBytes } from "./util.js"

const STANDALONE_COMMANDS = new Set([
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "bun",
  "brew",
  "git",
  "curl",
  "powershell",
  "pwsh",
  "cmd",
  "winget",
  "python",
  "python3",
  "pip",
  "pipx",
  "uv",
])

/** Tokens that represent a Python interpreter and must be resolved at runtime. */
const PYTHON_COMMANDS = new Set(["python", "python3", "pip"])

function stripAnsi(input: string): string {
  return input.replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, "")
}

function effectiveExecutable(provider: ProviderConfig): string {
  return provider.custom?.executable?.trim() || provider.executable
}

function normalizeCommandToken(value: string): string {
  return path.win32.basename(value.trim()).replace(/\.(?:exe|cmd|bat|ps1)$/i, "").toLowerCase()
}

const ILLEGAL_HTTP_HEADER_RE = /is not a legal HTTP header value/i

/**
 * When a user's `.npmrc` contains an invalid/placeholder `_authToken` (e.g.
 * non-ASCII text), Node's fetch rejects the header before reaching the registry.
 * Return one-shot retry argv skipping userconfig (preserving global prefix and
 * never reading/modifying credentials).
 */
export function buildNpmNoUserconfigRetryArgs(
  command: string,
  args: string[],
  output: string,
  platform: NodeJS.Platform = process.platform,
): string[] | null {
  if (normalizeCommandToken(command) !== "npm") return null
  if (!ILLEGAL_HTTP_HEADER_RE.test(output)) return null
  if (args.some((arg) => arg === "--userconfig" || arg.startsWith("--userconfig="))) return null
  return [...args, `--userconfig=${platform === "win32" ? "NUL" : "/dev/null"}`]
}

export function commandArgv(provider: ProviderConfig, argv: string[]): { command: string; args: string[] } | null {
  if (!argv.length) return null
  const first = argv[0]
  if (STANDALONE_COMMANDS.has(first) || first.includes("/") || first.includes("\\")) {
    return { command: first, args: argv.slice(1) }
  }
  const effective = effectiveExecutable(provider)
  const firstNorm = normalizeCommandToken(first)
  if (
    argv.length > 1 &&
    (firstNorm === normalizeCommandToken(provider.executable) || firstNorm === normalizeCommandToken(effective))
  ) {
    return { command: effective, args: argv.slice(1) }
  }
  return { command: effective, args: argv }
}

/** Derive the npm package name from a `npm install -g <pkg>` style command. */
export function deriveNpmPackage(argv: string[] | undefined): string | null {
  if (!argv || argv.length < 3) return null
  const first = argv[0]?.toLowerCase()
  if (first !== "npm" && first !== "pnpm" && first !== "yarn" && first !== "bun") return null
  const global = argv.some((item) => item === "-g" || item === "--global" || item === "-G")
  if (!global) return null
  for (const token of argv.slice(1)) {
    if (token.startsWith("-")) continue
    if (token === "install" || token === "i" || token === "add" || token === "global") continue
    const cleaned = token.replace(/@(?:latest|next|beta|canary|[\d^~<>=.*xX-][^\s]*)$/i, "")
    if (!cleaned || cleaned === token && token.startsWith("@") && token.split("/").length < 2) continue
    return cleaned
  }
  return null
}

/** Accept 2-part or 3-part version numbers for install detection. */
function looksLikeVersion(text: string): string | undefined {
  const cleaned = stripAnsi(text)
  const semver = /(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?)/.exec(cleaned)
  if (semver) return semver[1]
  return undefined
}

function extractVersion(text: string): string | undefined {
  const cleaned = stripAnsi(text)
  const semver = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(cleaned)
  if (semver) return semver[1]
  const line = cleaned.split(/\r?\n/).map((item) => item.trim()).find(Boolean)
  return line ? oneLine(line, 120) : undefined
}

function versionParts(version: string | undefined): number[] | null {
  if (!version) return null
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(version)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function percent(value: number): number | undefined {
  if (!Number.isFinite(value) || value < 0 || value > 100) return undefined
  return Math.round(value * 10) / 10
}

function parseQuotaPercent(text: string): { remainingPercent?: number; usedPercent?: number } {
  const remainingAfter = /(剩余|remaining|left)[^\d%]{0,16}(\d{1,3}(?:\.\d+)?)\s*%/i.exec(text)
  const remainingBefore = /(\d{1,3}(?:\.\d+)?)\s*%\s*(剩余|remaining|left)/i.exec(text)
  const usedAfter = /(已用|used|usage|consumed)[^\d%]{0,16}(\d{1,3}(?:\.\d+)?)\s*%/i.exec(text)
  const usedBefore = /(\d{1,3}(?:\.\d+)?)\s*%\s*(已用|used|usage|consumed)/i.exec(text)
  const remainingValue = percent(Number(remainingAfter?.[2] ?? remainingBefore?.[1]))
  const usedValue = percent(Number(usedAfter?.[2] ?? usedBefore?.[1]))
  if (remainingValue !== undefined) return { remainingPercent: remainingValue, usedPercent: percent(100 - remainingValue) }
  if (usedValue !== undefined) return { usedPercent: usedValue, remainingPercent: percent(100 - usedValue) }
  return {}
}

function compareVersions(a: number[], b: number[]): number {
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1
  }
  return 0
}

function redactInlinePii(text: string): string {
  return text
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]")
    .replace(/(?:bearer\s+[A-Za-z0-9._-]+|sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|glpat-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,})/gi, "[REDACTED_TOKEN]")
}

export function parseAuth(provider: ProviderConfig, stdout: string, stderr: string, code: number | null): {
  auth: ProviderHealth["auth"]
  detail: string
} {
  const output = stripAnsi(`${stdout}\n${stderr}`).trim()
  const lower = output.toLowerCase()
  if (provider.id === "qoder") {
    if (
      /not logged in|logged out|not authenticated|sign in|login required|token expired|session expired|auth expired|未登录|请登录|登录已过期|authentication required/i.test(lower) ||
      /auth\s*source\s*:\s*(none|empty|null|-)/i.test(lower)
    ) {
      return { auth: "logged_out", detail: "Qoder CLI 未登录或登录已过期，请运行 qodercli login 重新登录" }
    }
    if (code === 0 && output) {
      const authSource = redactInlinePii(/^auth\s*source\s*:\s*(.+)$/im.exec(output)?.[1]?.trim() ?? "")
      const loginMethod = redactInlinePii(/^login\s*method\s*:\s*(.+)$/im.exec(output)?.[1]?.trim() ?? "")
      const userType = redactInlinePii(/^user\s*type\s*:\s*(.+)$/im.exec(output)?.[1]?.trim() ?? "")
      if (authSource || loginMethod || userType) {
        const parts = [
          authSource ? `来源: ${authSource}` : "",
          loginMethod ? `方式: ${loginMethod}` : "",
          userType ? `类型: ${userType}` : "",
        ].filter(Boolean)
        return { auth: "logged_in", detail: `Qoder CLI 已登录（${parts.join("，")}）` }
      }
      const sanitized = output
        .split(/\r?\n/)
        .filter((line) => !/^\s*(username|email|avatar|token|cookie|secret)\s*:/i.test(line))
        .map((line) => redactInlinePii(line))
        .join(" ")
        .trim()
      return { auth: "logged_in", detail: oneLine(sanitized || "Qoder CLI 已登录", 240) }
    }
    if (code === 0 && !output) {
      return { auth: "unknown", detail: "qodercli status 返回成功但无输出，无法核实登录状态" }
    }
    return {
      auth: "unknown",
      detail: oneLine(
        output
          .split(/\r?\n/)
          .filter((line) => !/^\s*(username|email|avatar|token|cookie|secret)\s*:/i.test(line))
          .map((line) => redactInlinePii(line))
          .join(" ") || `qodercli status 退出码 ${code ?? "null"}`,
        240,
      ),
    }
  }
  if (output) {
    try {
      const parsed = JSON.parse(stdout)
      if (isRecord(parsed)) {
        if (parsed.loggedIn === false || parsed.authenticated === false || parsed.authMethod === "none") {
          return { auth: "logged_out", detail: "CLI 认证状态命令报告未登录" }
        }
        if (parsed.loggedIn === true || parsed.authenticated === true) {
          return { auth: "logged_in", detail: "CLI 认证状态命令报告已登录" }
        }
      }
    } catch {
      // Text status formats are handled below.
    }
  }
  if (provider.id === "opencode" && output) {
    try {
      const parsed = JSON.parse(stdout)
      const list = Array.isArray(parsed)
        ? parsed
        : (isRecord(parsed) && Array.isArray(parsed.providers) ? parsed.providers : null)
      if (list) {
        return list.length
          ? { auth: "logged_in", detail: `opencode auth list: ${list.length} 个已配置 provider` }
          : { auth: "unknown", detail: "opencode 未配置认证；免费模型可能仍可直接使用" }
      }
    } catch {
      // Fall through to text parsing.
    }
  }
  if (/not logged in|logged out|not authenticated|sign in|login required|未登录|请登录|authentication required/i.test(lower)) {
    return { auth: "logged_out", detail: oneLine(output || "CLI 报告未登录", 240) || "CLI 报告未登录" }
  }
  if (code === 0) {
    if (!output) return { auth: "unknown", detail: "认证状态命令成功但无输出，无法核实登录状态" }
    return { auth: "logged_in", detail: oneLine(output, 240) }
  }
  return { auth: "unknown", detail: oneLine(output || `认证状态命令退出码 ${code ?? "null"}`, 240) }
}

/** Human-readable label for the update-check source, derived from its argv. */
export function updateSourceLabel(argv: { command: string; args: string[] }): string {
  const command = argv.command.toLowerCase()
  const joined = argv.args.join(" ")
  if (command === "npm" || command === "pnpm" || command === "yarn" || command === "bun") return "npm registry"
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
  if (first === "npm" || first === "pnpm" || first === "yarn" || first === "bun") return "npm"
  if (first === "winget") return "winget"
  if (first === "powershell" || first === "pwsh") return "powershell"
  return "other"
}

function normalizeAnchorVersion(version: string | undefined): string | undefined {
  if (!version) return undefined
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(version.trim())
  return match ? match[1] : version.trim().replace(/^v/i, "")
}

/**
 * Compute a read-only protocol drift hint comparing the detected CLI version
 * against the provider manifest fixture anchor. Never mutates CLI flags.
 */
export function computeProtocolDrift(
  providerId: string,
  detectedVersion?: string,
): NonNullable<ProviderHealth["protocolDrift"]> {
  const manifest = providerManifest(providerId)
  const capabilityVerified = manifest?.capabilityVerified ?? "unverified"
  const fixtureAnchor = manifest?.fixtureAnchor
  const detected = detectedVersion?.trim() || undefined
  if (capabilityVerified === "unverified" || !fixtureAnchor) {
    return {
      status: "unverified",
      capabilityVerified,
      ...(fixtureAnchor ? { fixtureAnchor } : {}),
      ...(detected ? { detectedVersion: detected } : {}),
      detail: "暂无实机采集的协议样本，能力与用量状态保持未验证",
    }
  }
  if (!detected) {
    return {
      status: "unverified",
      capabilityVerified,
      fixtureAnchor,
      detail: `基线版本 ${fixtureAnchor}，尚未检测到当前 CLI 版本`,
    }
  }
  const normalizedAnchor = normalizeAnchorVersion(fixtureAnchor)
  const normalizedDetected = normalizeAnchorVersion(detected)
  if (normalizedAnchor && normalizedDetected && normalizedAnchor === normalizedDetected) {
    return {
      status: "aligned",
      capabilityVerified,
      fixtureAnchor,
      detectedVersion: detected,
    }
  }
  return {
    status: "drift",
    capabilityVerified,
    fixtureAnchor,
    detectedVersion: detected,
    detail: `检测到 CLI 版本（${detected}）与协议基线（${fixtureAnchor}）不一致；仅作只读提示，不会自动改写调用参数`,
  }
}

export interface ProbeOptions {
  checkUpdate?: boolean
  force?: boolean
  /**
   * Bypass both the in-flight probe and the 15s cache. Used right after an
   * install/update so the reported state reflects the new binary immediately.
   */
  fresh?: boolean
  /** Skip slow fallback checks (such as `npm root -g`) during background probes. */
  lightweight?: boolean
  /** 请求取消信号：中断长批量探测与更新检查。 */
  signal?: AbortSignal
}

interface PythonResolution {
  /** argv prefix, e.g. ["py", "-3"] or ["python"] or ["uv", "run", "python"]. */
  prefix: string[]
  /** Human-readable interpreter description for errors. */
  label: string
  /** True when the resolved interpreter also has a usable pip module. */
  pip: boolean
}

export class HealthService {
  private store: Store
  private lastProbe = new Map<string, number>()
  private inflight = new Map<string, Promise<ProviderHealth>>()
  private pathRefreshedAt = 0
  private installJobs = new Map<string, ProviderInstallJob>()
  private installInflight = new Set<string>()
  private pythonPromise: Promise<PythonResolution | null> | null = null
  private npmRootPromise: Promise<string | null> | null = null
  private agySandbox?: { value: SandboxCapability; at: number }
  /** Exponential backoff after a probe throws; never used for rate/auth retries. */
  private probeFailures = new Map<string, { count: number; until: number }>()

  constructor(store: Store) {
    this.store = store
  }

  listInstallJobs(tailLines = 40): ProviderInstallJob[] {
    const limit = Math.max(1, tailLines)
    return [...this.installJobs.values()]
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, 30)
      .map((job) => (job.lines.length > limit ? { ...job, lines: job.lines.slice(-limit) } : job))
  }

  /**
   * Resolve a working Python interpreter. The bare `python`/`pip` on some
   * Windows machines is broken (missing pyvenv.cfg); try `py -3`, then
   * `python`, then `python3`, then a uv-managed interpreter. Cached per process.
   */
  resolvePython(): Promise<PythonResolution | null> {
    if (!this.pythonPromise) {
      const pending = this.detectPython()
        .then((resolved) => {
          if (!resolved && this.pythonPromise === pending) this.pythonPromise = null
          return resolved
        })
        .catch(() => {
          if (this.pythonPromise === pending) this.pythonPromise = null
          return null
        })
      this.pythonPromise = pending
    }
    return this.pythonPromise
  }

  /**
   * Re-read the persisted Windows PATH (throttled to once per minute) so CLIs
   * the user installed outside this plugin — or before the host started — are
   * still detected as installed instead of being reported as missing.
   */
  private async refreshPathOnce(): Promise<boolean> {
    const now = Date.now()
    if (now - this.pathRefreshedAt < 60_000) return false
    const refreshed = await refreshWindowsPath().catch(() => false)
    // Only a successful refresh blocks the next attempt for a full minute; a
    // failed one (e.g. a PowerShell hiccup) must not hide newly installed CLIs.
    this.pathRefreshedAt = refreshed ? now : now - 55_000
    return refreshed
  }

  private async detectPython(): Promise<PythonResolution | null> {
    const candidates: Array<{ prefix: string[]; label: string; probe: string[] }> = [
      { prefix: ["py", "-3"], label: "py -3", probe: ["-c", "import sys;print(sys.version.split()[0])"] },
      { prefix: ["python"], label: "python", probe: ["-c", "import sys;print(sys.version.split()[0])"] },
      { prefix: ["python3"], label: "python3", probe: ["-c", "import sys;print(sys.version.split()[0])"] },
      { prefix: ["uv", "run", "python"], label: "uv run python", probe: ["-c", "import sys;print(sys.version.split()[0])"] },
    ]
    for (const candidate of candidates) {
      const result = await runCommand(candidate.prefix[0], [...candidate.prefix.slice(1), ...candidate.probe], {
        timeoutMs: 12_000,
      })
      if (result.code === 0 && looksLikeVersion(result.stdout)) {
        const pip = await runCommand(candidate.prefix[0], [...candidate.prefix.slice(1), "-m", "pip", "--version"], {
          timeoutMs: 12_000,
        })
        return { prefix: candidate.prefix, label: candidate.label, pip: pip.code === 0 }
      }
    }
    return null
  }

  /** Cached `npm root -g` lookup used for broken-launcher detection. */
  private npmGlobalRoot(): Promise<string | null> {
    if (!this.npmRootPromise) {
      this.npmRootPromise = (async () => {
        const result = await runCommand("npm", ["root", "-g"], { timeoutMs: 20_000 })
        if (result.code !== 0) return null
        const root = result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean)
        return root || null
      })().catch(() => null)
    }
    return this.npmRootPromise
  }

  /** Substitute a working Python interpreter for bare python/pip tokens. */
  private async resolveArgv(command: string, args: string[]): Promise<{ command: string; args: string[]; note?: string }> {
    const first = command.toLowerCase()
    if (!PYTHON_COMMANDS.has(first)) return { command, args }
    const python = await this.resolvePython()
    if (!python) {
      return {
        command,
        args,
        note: "未找到可用的 Python 解释器（py -3 / python / uv 均不可用），该命令无法执行",
      }
    }
    if (first === "pip") {
      return { command: python.prefix[0], args: [...python.prefix.slice(1), "-m", "pip", ...args] }
    }
    return { command: python.prefix[0], args: [...python.prefix.slice(1), ...args] }
  }

  /** Detect "package installed but launcher missing" for npm-installed CLIs. */
  private async detectBrokenLauncher(provider: ProviderConfig): Promise<{ packagePath: string; packageName: string } | null> {
    const packageName = deriveNpmPackage(provider.commands.install) ?? deriveNpmPackage(provider.commands.update)
    if (!packageName) return null
    const root = await this.npmGlobalRoot()
    if (!root) return null
    const packagePath = path.join(root, packageName)
    try {
      const info = await stat(path.join(packagePath, "package.json"))
      if (!info.isFile()) return null
      return { packagePath, packageName }
    } catch {
      return null
    }
  }

  async probeProvider(providerId: string, options: ProbeOptions = {}): Promise<ProviderHealth> {
    if (options.fresh) clearWhichCache()
    const existing = this.inflight.get(providerId)
    if (existing) {
      if (!options.fresh && !options.checkUpdate) return await existing
      // For update checks and post-install refreshes we need a result that
      // includes the new state, so let the old probe settle and run again.
      await existing.catch(() => undefined)
    }
    const backoff = this.probeFailures.get(providerId)
    if (!options.force && !options.fresh && backoff && backoff.until > Date.now()) {
      const cached = this.store.health[providerId]
      if (cached) return { ...cached, source: "stale-cache" as const, cachedAt: cached.checkedAt }
    }
    const last = this.lastProbe.get(providerId) ?? 0
    if (!options.force && !options.fresh && Date.now() - last < 15_000) {
      const cached = this.store.health[providerId]
      if (cached) {
        return { ...cached, source: "cache" as const, cachedAt: cached.checkedAt }
      }
    }
    let promise: Promise<ProviderHealth>
    promise = this.runProbe(providerId, options)
      .then((health) => {
        this.probeFailures.delete(providerId)
        return health
      })
      .catch((error) => {
        const previous = this.probeFailures.get(providerId)?.count ?? 0
        const count = previous + 1
        const until = Date.now() + Math.min(30_000 * 2 ** (count - 1), 5 * 60_000)
        this.probeFailures.set(providerId, { count, until })
        const cached = this.store.health[providerId]
        if (!options.force && !options.fresh && cached) {
          return { ...cached, source: "stale-cache" as const, cachedAt: cached.checkedAt }
        }
        throw error
      })
      .finally(() => {
        if (this.inflight.get(providerId) === promise) this.inflight.delete(providerId)
      })
    this.inflight.set(providerId, promise)
    return await promise
  }

  /** Probe (cached for 5 minutes) whether Antigravity's native terminal sandbox is available. */
  private async detectAntigravitySandbox(): Promise<SandboxCapability> {
    const now = Date.now()
    if (this.agySandbox && now - this.agySandbox.at < 5 * 60_000) return this.agySandbox.value
    let base = detectSandboxCapability(process.platform, os.release())
    if (process.platform === "linux" && base.available === "probe") {
      try {
        const raw = (await readFile("/proc/sys/kernel/unprivileged_userns_clone", "utf8")).trim()
        if (raw === "0") {
          base = {
            available: false,
            platform: "linux",
            reason: "Linux 已禁用 unprivileged user namespaces",
          }
        }
      } catch {
        // Missing or unreadable /proc entry keeps "probe" for runtime calibration.
      }
    }
    const value: SandboxCapability = {
      ...base,
      checkedAt: nowIso(),
    }
    this.agySandbox = { value, at: now }
    return value
  }

  /**
   * Calibrate sandbox availability from runtime stderr when `agy` warns that
   * `--mode auto` is unavailable (only narrows `"probe"` -> `false`).
   */
  markAntigravitySandboxUnavailable(reason: string): void {
    const checkedAt = nowIso()
    const current = this.store.health["antigravity"]
    if (current?.capabilities?.sandbox && current.capabilities.sandbox.available !== "probe") {
      return
    }
    const nextCapability: SandboxCapability = {
      available: false,
      platform: current?.capabilities?.sandbox?.platform ?? process.platform,
      reason: reason.trim() || "CLI 运行时报告原生终端沙箱不可用",
      checkedAt,
    }
    this.agySandbox = { value: nextCapability, at: Date.now() }
    if (current) {
      try {
        this.store.updateHealth("antigravity", {
          ...current,
          capabilities: { ...current.capabilities, sandbox: nextCapability },
        })
      } catch {
        // Ignore store persistence failure on calibration.
      }
    }
  }

  /**
   * Probe a CLI that lives inside a WSL distro. A resolved path under /mnt is
   * rejected so a host mount can never masquerade as a distro-local binary.
   */
  private async probeWsl(
    providerId: string,
    provider: ProviderConfig,
    executable: string,
    checkedAt: string,
    options: ProbeOptions,
    capabilities: ProviderHealth["capabilities"],
  ): Promise<ProviderHealth> {
    const wsl = await import("./wsl.js")
    const exe = await wsl.resolveWslExecutable()
    const distro = getWslDistroConfig() || (await wsl.listDistros())[0]
    const found = exe && distro ? await wsl.discoverWslCommand(distro, executable) : null
    const base = {
      providerId,
      quota: this.localQuota(providerId),
      update: { status: options.checkUpdate ? ("unsupported" as const) : ("unknown" as const) },
      capabilities,
      checkedAt,
      source: `wsl:${distro ?? "unknown"}` as const,
    }
    if (!found || !exe || !distro) {
      const missing: ProviderHealth = {
        ...base,
        installed: false,
        installState: "missing",
        auth: "unsupported",
        authDetail: "未检测到可执行文件，未读取任何凭证",
        detectionNote: exe && distro ? `WSL 发行版 ${distro} 内未找到可执行文件：${executable}` : "未找到可用的 wsl.exe 或 WSL 发行版",
      }
      this.lastProbe.set(providerId, Date.now())
      return this.store.updateHealth(providerId, missing)
    }
    const versionArgv = commandArgv(provider, provider.commands.version)
    const pathValue = [...found.dirs, wsl.WSL_DEFAULT_PATH].join(":")
    const versionResult = versionArgv
      ? await runCommand(exe, wsl.buildWslArgs(distro, found.path, versionArgv.args, pathValue), {
          timeoutMs: 12_000,
          env: wsl.buildWslHostEnv(process.env),
        })
      : null
    const version = looksLikeVersion(versionResult?.stdout || versionResult?.stderr || "")
    const health: ProviderHealth = {
      ...base,
      installed: !!version,
      installState: version ? "installed" : "broken",
      executablePath: found.path,
      version,
      protocolDrift: computeProtocolDrift(providerId, version),
      auth: "unknown",
      authDetail: "WSL 探测未读取任何凭证",
      detectionNote: version ? undefined : `WSL 发行版 ${distro} 内命中 ${found.path}，但版本命令失败`,
    }
    this.lastProbe.set(providerId, Date.now())
    return this.store.updateHealth(providerId, health)
  }

  private async runProbe(providerId: string, options: ProbeOptions): Promise<ProviderHealth> {
    const provider = this.store.config.providers[providerId]
    const checkedAt = nowIso()
    if (!provider) {
      throw new Error(`未知 provider: ${providerId}`)
    }
    const capabilities = providerId === "antigravity" ? { sandbox: await this.detectAntigravitySandbox() } : undefined
    const executable = effectiveExecutable(provider)
    if (featureEnabled("wslCliBridge") && isWslCommand(executable)) {
      return await this.probeWsl(providerId, provider, executable, checkedAt, options, capabilities)
    }
    let executablePath = await which(executable)
    if (!executablePath && (await this.refreshPathOnce())) {
      // Installed outside this plugin (or before the host started): the binary
      // only becomes visible after merging the persisted PATH.
      executablePath = await which(executable)
    }

    // `which` alone is not enough: a same-named shim (e.g. the VS Code Copilot
    // shim) can match but fail to run. Require a successful version command
    // with a parseable version before treating the CLI as installed.
    const versionArgv = commandArgv(provider, provider.commands.version)
    const authArgv = commandArgv(provider, provider.commands.auth)
    // Version, auth and quota are independent read-only commands. Run them
    // concurrently so a cold probe costs one spawn wave instead of three
    // sequential waits; if version fails, auth/quota results are discarded.
    const [versionResult, authResult, quota] = await Promise.all([
      executablePath && versionArgv
        ? runCommand(versionArgv.command, versionArgv.args, { timeoutMs: 12_000, env: providerSpawnEnv(providerId) })
        : Promise.resolve(null),
      executablePath && authArgv
        ? runCommand(authArgv.command, authArgv.args, { timeoutMs: 15_000, env: providerSpawnEnv(providerId) })
        : Promise.resolve(null),
      executablePath ? this.quotaFor(provider) : Promise.resolve(this.localQuota(providerId)),
    ])

    const versionOk = !!versionResult && versionResult.code === 0 && !!looksLikeVersion(versionResult.stdout || versionResult.stderr)

    if (!executablePath || !versionOk) {
      // Either nothing matched, or the matched file cannot produce a version.
      // Distinguish a broken launcher (npm package present) from truly missing.
      const broken = options.lightweight ? null : await this.detectBrokenLauncher(provider)
      if (broken) {
        const health: ProviderHealth = {
          providerId,
          installed: true,
          installState: "broken",
          repairable: true,
          executablePath: executablePath ?? undefined,
          packagePath: broken.packagePath,
          detectionNote: executablePath
            ? "可执行文件存在但版本命令失败，npm 包仍在；建议重跑一键安装修复启动器"
            : `npm 包 ${broken.packageName} 已安装，但启动器不可用（可能被自更新中断）；一键安装可修复`,
          auth: "unknown",
          authDetail: "启动器不可用，未执行认证检测",
          quota: this.localQuota(providerId),
          update: {
            status: options.checkUpdate ? "unsupported" : "unknown",
            detail: options.checkUpdate ? "启动器不可用，无法检查更新" : undefined,
          },
          capabilities,
          checkedAt,
          source: "live",
        }
        this.lastProbe.set(providerId, Date.now())
        return this.store.updateHealth(providerId, health)
      }
      const falsePositive = executablePath && !versionOk
      const health: ProviderHealth = {
        providerId,
        installed: false,
        installState: "missing",
        executablePath: falsePositive ? executablePath ?? undefined : undefined,
        detectionNote: falsePositive
          ? `命中 ${executablePath}，但版本命令失败（退出码 ${versionResult?.code ?? "null"}），判为未安装；可能是同名的其他工具 shim`
          : undefined,
        auth: "unsupported",
        authDetail: falsePositive ? "版本命令失败，未读取任何凭证" : "未检测到可执行文件，未读取任何凭证",
        quota: this.localQuota(providerId),
        update: {
          status: options.checkUpdate ? "unsupported" : "unknown",
          detail: options.checkUpdate ? "未安装，无法检查更新" : undefined,
        },
        capabilities,
        checkedAt,
        source: "live",
      }
      this.lastProbe.set(providerId, Date.now())
      return this.store.updateHealth(providerId, health)
    }

    const version = extractVersion(versionResult?.stdout || versionResult?.stderr || "")

    let auth: ProviderHealth["auth"] = "unknown"
    let authDetail = "未提供可核实的认证状态命令；未读取凭证文件"
    if (authResult) {
      if (authResult.error) {
        auth = "unknown"
        authDetail = `认证状态检查失败: ${authResult.error}`
      } else {
        const parsed = parseAuth(provider, authResult.stdout, authResult.stderr, authResult.code)
        auth = parsed.auth
        authDetail = parsed.detail
      }
    }

    let update: ProviderHealth["update"] = { status: "unknown" }
    if (options.checkUpdate) {
      update = await this.checkUpdate(provider, version)
    }

    const health: ProviderHealth = {
      providerId,
      installed: true,
      installState: "installed",
      executablePath,
      version,
      protocolDrift: computeProtocolDrift(providerId, version),
      auth,
      authDetail,
      quota,
      update,
      capabilities,
      checkedAt,
      source: "live",
    }
    this.lastProbe.set(providerId, Date.now())
    return this.store.updateHealth(providerId, health)
  }

  private async checkUpdate(provider: ProviderConfig, currentVersion: string | undefined): Promise<ProviderHealth["update"]> {
    const argv = commandArgv(provider, provider.commands.checkUpdate ?? [])
    if (!argv) {
      return {
        status: "unsupported",
        detail: provider.updateCheckNote
          ?? (provider.updateUrl
            ? `未配置只读更新检查命令；请打开官方更新页：${provider.updateUrl}`
            : "未配置只读更新检查命令"),
      }
    }
    const resolved = await this.resolveArgv(argv.command, argv.args)
    if (resolved.note) return { status: "unsupported", detail: resolved.note }
    let result = await runCommand(resolved.command, resolved.args, { timeoutMs: 30_000, maxOutputBytes: 256 * 1024, env: providerSpawnEnv(provider.id) })
    if (result.code !== 0) {
      const retryArgs = buildNpmNoUserconfigRetryArgs(resolved.command, resolved.args, `${result.stderr}\n${result.stdout}`)
      if (retryArgs) {
        result = await runCommand(resolved.command, retryArgs, { timeoutMs: 30_000, maxOutputBytes: 256 * 1024, env: providerSpawnEnv(provider.id) })
      }
    }
    const source = updateSourceLabel(argv)
    const channelMismatch =
      source === "npm registry" && (installChannel(provider) === "winget" || installChannel(provider) === "powershell")
    const base = { source, channelMismatch }
    if (result.error) return { status: "failed", detail: result.error, ...base }
    if (result.code !== 0) {
      return { status: "failed", detail: oneLine(result.stderr || result.stdout || `退出码 ${result.code}`, 400), ...base }
    }
    const latest = extractVersion(result.stdout)
    if (!latest) return { status: "unknown", detail: "无法从检查命令输出中解析版本号", ...base }
    const currentParts = versionParts(currentVersion)
    const latestParts = versionParts(latest)
    if (!currentParts || !latestParts) {
      return { status: "unknown", current: currentVersion, latest, detail: "版本号无法比较", ...base }
    }
    return {
      status: compareVersions(latestParts, currentParts) > 0 ? "available" : "current",
      current: currentVersion,
      latest,
      ...base,
    }
  }

  private localQuota(providerId: string): ProviderHealth["quota"] {
    const tasks = this.store.listTasks().filter((task) => task.providerId === providerId)
    const last = tasks.at(-1)
    const active = tasks.filter((task) => ["queued", "running", "waiting_approval"].includes(task.status)).length
    const succeeded = tasks.filter((task) => task.status === "succeeded").length
    const failed = tasks.filter((task) => task.status === "failed" || task.status === "interrupted").length
    const cancelled = tasks.filter((task) => task.status === "cancelled").length
    return {
      kind: "local_usage",
      label: "本地任务记录（非官方额度）",
      value: `${tasks.length} 个任务`,
      detail: last
        ? `最近任务 ${last.id}，状态 ${last.status}。此数字来自本插件本地数据，不代表服务商额度。`
        : "尚未通过本插件运行任务。此数字来自本插件本地数据，不代表服务商额度。",
      local: { total: tasks.length, active, succeeded, failed, cancelled },
    }
  }

  private async quotaFor(provider: ProviderConfig): Promise<ProviderHealth["quota"]> {
    const argv = commandArgv(provider, provider.commands.quota ?? [])
    if (!argv) return this.localQuota(provider.id)
    const resolved = await this.resolveArgv(argv.command, argv.args)
    if (resolved.note) {
      return { kind: "unknown", label: "官方额度未知", detail: resolved.note }
    }
    const result = await runCommand(resolved.command, resolved.args, { timeoutMs: 20_000, maxOutputBytes: 128 * 1024, env: providerSpawnEnv(provider.id) })
    if (result.code !== 0 || result.error) {
      return {
        kind: "unknown",
        label: "官方额度未知",
        detail: oneLine(result.error || result.stderr || result.stdout || "额度命令失败", 400),
      }
    }
    const output = stripAnsi(result.stdout || result.stderr)
    const value = oneLine(output, 400)
    return {
      kind: "official",
      label: "官方额度（配置命令）",
      value: value || "已返回空结果",
      detail: `由 provider ${provider.id} 的只读 quota 命令返回`,
      ...parseQuotaPercent(output),
    }
  }

  async probeMany(providerIds: string[], options: ProbeOptions = {}): Promise<Record<string, ProviderHealth>> {
    const ids = providerIds.filter((id) => !!this.store.config.providers[id]).slice(0, 40)
    const health: Record<string, ProviderHealth> = { ...this.store.health }
    const BATCH_SIZE = 4
    for (let index = 0; index < ids.length; index += BATCH_SIZE) {
      if (options.signal?.aborted) break
      const batch = ids.slice(index, index + BATCH_SIZE)
      const results = await Promise.allSettled(batch.map((id) => this.probeProvider(id, options)))
      results.forEach((result, offset) => {
        if (result.status === "fulfilled") health[batch[offset]] = result.value
      })
    }
    return health
  }

  /** Check updates for installed providers in small batches to avoid a network burst. */
  async checkUpdates(providerIds?: string[], options: { signal?: AbortSignal } = {}): Promise<Record<string, ProviderHealth>> {
    const ids = (providerIds ?? Object.keys(this.store.config.providers))
      .filter((id) => !!this.store.config.providers[id]?.enabled)
      .slice(0, 40)
    for (let index = 0; index < ids.length; index += 4) {
      if (options.signal?.aborted) break
      const batch = ids.slice(index, index + 4)
      await Promise.allSettled(batch.map((id) => this.probeProvider(id, { force: true, checkUpdate: true })))
    }
    return this.store.health
  }

  startProviderCommand(providerId: string, kind: "install" | "update"): ProviderInstallJob {
    const provider = this.store.config.providers[providerId]
    if (!provider) throw new Error(`未知 provider: ${providerId}`)
    if (this.installInflight.has(providerId)) throw new Error(`${provider.name} 已有安装或更新任务在运行`)
    const configured = kind === "install" ? provider.commands.install ?? [] : provider.commands.update
    const argv = commandArgv(provider, configured)
    if (!argv) throw new Error(kind === "install" ? "该 provider 未配置一键安装命令，请使用官方安装页" : "该 provider 未配置更新命令，请在官方页面手动更新")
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
    this.installInflight.add(providerId)
    this.store.bumpRevision()
    void this.runInstallJob(providerId, kind, argv, job)
    return job
  }

  /** True when an install/update job is running for the provider. */
  isInstalling(providerId: string): boolean {
    return this.installInflight.has(providerId)
  }

  private appendInstallLine(job: ProviderInstallJob, stream: "stdout" | "stderr" | "system", text: string): void {
    const line = truncateBytes(text, 4000)
    if (!line.trim() && stream !== "system") return
    job.lines.push({
      seq: job.lines.length + 1,
      at: nowIso(),
      stream,
      text: line,
    })
    if (job.lines.length > 500) job.lines.splice(0, job.lines.length - 500)
    this.store.bumpRevision()
  }

  private async runInstallJob(
    providerId: string,
    kind: "install" | "update",
    argv: { command: string; args: string[] },
    job: ProviderInstallJob,
  ): Promise<void> {
    try {
      const resolved = await this.resolveArgv(argv.command, argv.args)
      if (resolved.note) {
        job.command = [resolved.command, ...resolved.args].join(" ")
        this.appendInstallLine(job, "system", resolved.note)
        job.status = "failed"
        job.error = resolved.note
        job.finishedAt = nowIso()
        return
      }
      if (resolved.command !== argv.command) {
        // Reflect the interpreter substitution so the copied command is accurate.
        job.command = [resolved.command, ...resolved.args].join(" ")
        this.appendInstallLine(job, "system", `已使用 Python 解释器：${resolved.command} ${resolved.args.slice(0, 2).join(" ")}`)
      }
      if (isWslCommand(resolved.command)) {
        const msg = `当前暂不支持在插件内自动${kind === "install" ? "安装" : "更新"} WSL 发行版内 CLI（${resolved.command}）。请在对应 WSL 终端中手动执行更新命令，配置未被修改。`
        this.appendInstallLine(job, "system", msg)
        job.status = "failed"
        job.error = msg
        job.finishedAt = nowIso()
        return
      }
      // Pre-flight spawn-spec check for updates (and non-self install commands)
      // to fail fast with actionable guidance instead of cryptic ENOENT/EACCES.
      const providerExec = this.store.config.providers[providerId]?.executable ?? ""
      const isSelfInstall = kind === "install" && providerExec && path.basename(resolved.command).toLowerCase() === path.basename(providerExec).toLowerCase()
      if (!isSelfInstall) {
        const { buildSpawnSpec } = await import("./process.js")
        let preflightErr: unknown = null
        try {
          await buildSpawnSpec(resolved.command, resolved.args)
        } catch (err) {
          preflightErr = err
        }
        if (preflightErr) {
          await refreshWindowsPath().catch(() => false)
          clearWhichCache()
          preflightErr = null
          try {
            await buildSpawnSpec(resolved.command, resolved.args)
          } catch (err) {
            preflightErr = err
          }
        }
        if (preflightErr) {
          const detail = formatError(preflightErr)
          const msg = `更新/安装预检失败：无法执行「${resolved.command}」（${detail}）。请先确认包管理器或 CLI 已正确安装并加入 PATH，配置未被修改。`
          this.appendInstallLine(job, "system", msg)
          job.status = "failed"
          job.error = msg
          job.finishedAt = nowIso()
          return
        }
      }
      this.appendInstallLine(job, "system", `开始${kind === "install" ? "安装" : "更新"}：${job.command}`)
      let recentOutput = ""
      const captureLine = (stream: "stdout" | "stderr", line: string): void => {
        if (recentOutput.length < 8192) recentOutput += `${line}\n`
        this.appendInstallLine(job, stream, line)
      }
      let result = await runCommandStreaming(resolved.command, resolved.args, {
        timeoutMs: 10 * 60_000,
        maxOutputBytes: 2 * 1024 * 1024,
        env: providerSpawnEnv(providerId),
        onLine: captureLine,
      })
      if (result.code !== 0 && !result.timedOut) {
        const retryArgs = buildNpmNoUserconfigRetryArgs(resolved.command, resolved.args, recentOutput)
        if (retryArgs) {
          this.appendInstallLine(
            job,
            "system",
            "检测到本机 npm 配置存在非法 HTTP 请求头（如占位符 _authToken），已自动跳过无效 userconfig 并重试一次；建议清理 ~/.npmrc 中对应占位行。",
          )
          job.command = [resolved.command, ...retryArgs].join(" ")
          result = await runCommandStreaming(resolved.command, retryArgs, {
            timeoutMs: 10 * 60_000,
            maxOutputBytes: 2 * 1024 * 1024,
            env: providerSpawnEnv(providerId),
            onLine: (stream, line) => this.appendInstallLine(job, stream, line),
          })
        }
      }
      job.exitCode = result.code
      if (result.error) job.error = result.error
      if (result.code !== 0 && !job.error) job.error = `命令退出码 ${result.code ?? "null"}`
      if (result.timedOut) job.error = "安装或更新命令超时，已终止进程树"
      job.status = job.error ? "failed" : "succeeded"
      if (job.error) this.appendInstallLine(job, "system", `失败：${job.error}`)
      else this.appendInstallLine(job, "system", `${kind === "install" ? "安装" : "更新"}命令执行完成`)
      job.finishedAt = nowIso()
      // Only clear probe backoff and re-probe after a succeeded command; failed
      // updates keep existing failure backoff intact instead of hammering probes.
      if (job.status === "succeeded") {
        this.probeFailures.delete(providerId)
        await refreshWindowsPath().catch(() => false)
        clearWhichCache()
        const health = await this.probeProvider(providerId, { force: true, fresh: true, checkUpdate: false }).catch(() => undefined)
        if (health) job.health = health
      }
    } catch (error) {
      job.status = "failed"
      job.error = formatError(error)
      job.finishedAt = nowIso()
      this.appendInstallLine(job, "system", `失败：${job.error}`)
    } finally {
      this.installInflight.delete(providerId)
      this.store.bumpRevision()
    }
  }
}

export interface WslDiscoveredCli {
  id: string
  name: string
  executable: string
  path: string
  alreadyAdded: boolean
}

export interface WslDiscoveryResult {
  available: boolean
  distros: string[]
  distro: string
  commands: WslDiscoveredCli[]
  note?: string
}

/** Read-only discovery of known CLIs inside a WSL distro (rejects /mnt paths). */
export async function discoverWslClis(store: Store, requestedDistro?: string): Promise<WslDiscoveryResult> {
  const wsl = await import("./wsl.js")
  const exe = await wsl.resolveWslExecutable()
  if (!exe) return { available: false, distros: [], distro: "", commands: [], note: "未检测到 wsl.exe" }
  const distros = await wsl.listDistros()
  if (distros.length === 0) return { available: false, distros: [], distro: "", commands: [], note: "未检测到已安装的 WSL 发行版" }
  const picked = requestedDistro?.trim() ? wsl.assertDistroName(requestedDistro.trim()) : getWslDistroConfig() || distros[0]
  const distro = distros.includes(picked) ? picked : distros[0]
  const dirs = await wsl.listDistroBinDirs(distro)
  if (dirs.length === 0) return { available: true, distros, distro, commands: [], note: `${distro} 内未发现可用 bin 目录` }
  const existing = Object.values(store.config.providers)
  const seenExec = new Set<string>()
  const candidates = PROVIDER_CATALOG.filter((entry) => {
    if (seenExec.has(entry.executable)) return false
    seenExec.add(entry.executable)
    return true
  })
  const resolved = await Promise.all(
    candidates.map(async (entry): Promise<WslDiscoveredCli | null> => {
      const candidate = await wsl.resolveWslCommandPath(distro, entry.executable, dirs)
      if (!candidate) return null
      const realPath = await wsl.verifyWslBinary(distro, candidate)
      if (!realPath) return null
      const alreadyAdded = existing.some((p) => {
        const exec = p.custom?.executable?.trim() || p.executable
        return p.id === `wsl-${entry.id}` || exec === candidate || exec === realPath
      })
      return { id: entry.id, name: entry.name, executable: entry.executable, path: candidate, alreadyAdded }
    }),
  )
  return {
    available: true,
    distros,
    distro,
    commands: resolved.filter((item): item is WslDiscoveredCli => item !== null),
  }
}
