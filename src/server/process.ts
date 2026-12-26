import { randomUUID } from "node:crypto"
import { spawn, type ChildProcess } from "node:child_process"
import { constants } from "node:fs"
import { access, lstat, open, readFile, stat } from "node:fs/promises"
import path from "node:path"
import { assertArgvBounds } from "../shared/provider-manifest.js"
import { formatError, truncateBytes } from "./util.js"

export interface SpawnSpec {
  file: string
  args: string[]
  /** Human-readable form for logs. Never executed through a shell. */
  display: string
  shim?: boolean
  /** Distro-local process: the host spawn must not receive the Linux cwd. */
  wsl?: boolean
}

export interface CommandResult {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  timedOut: boolean
  error?: string
  durationMs: number
}

const WINDOWS_DEFAULT_PATHEXT = [".COM", ".EXE", ".BAT", ".CMD"]

function windowsExtensions(): string[] {
  const fromEnv = (process.env.PATHEXT ?? "")
    .split(";")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
  return fromEnv.length ? fromEnv : WINDOWS_DEFAULT_PATHEXT.map((item) => item.toLowerCase())
}

async function isFile(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate)
    if (!info.isFile()) return false
    if (process.platform !== "win32") await access(candidate, constants.X_OK)
    return true
  } catch {
    // Windows App Execution Aliases (e.g. WindowsApps\winget.exe) are reparse
    // points that reject stat/realpath with EACCES. lstat can still see them.
    if (process.platform === "win32") {
      try {
        const info = await lstat(candidate)
        return info.isFile() || info.isSymbolicLink()
      } catch {
        return false
      }
    }
    return false
  }
}

async function isDirectory(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate)
    return info.isDirectory()
  } catch {
    return false
  }
}

function pathCandidates(command: string): string[] {
  if (process.platform === "win32" && !path.extname(command)) {
    return [...windowsExtensions().map((ext) => `${command}${ext}`), command]
  }
  return [command]
}

const WHICH_CACHE_TTL_MS = 60_000
const whichCache = new Map<string, { value: string | null; at: number }>()
const whichInflight = new Map<string, Promise<string | null>>()
let whichCacheGeneration = 0
let refreshPathInflight: Promise<boolean> | null = null

/** Clear cached executable lookups and parsed shims (e.g. after PATH updates). */
export function clearWhichCache(): void {
  whichCacheGeneration += 1
  whichCache.clear()
  whichInflight.clear()
  clearShimCache()
}

/** Locate an executable without invoking a shell (with short in-process TTL cache). */
export async function which(command: string): Promise<string | null> {
  if (!command.trim()) return null
  const pathValue = process.env.PATH ?? process.env.Path ?? ""
  const cacheKey = `${pathValue}\0${command}`
  const cached = whichCache.get(cacheKey)
  if (cached && Date.now() - cached.at < WHICH_CACHE_TTL_MS) {
    return cached.value
  }
  const pending = whichInflight.get(cacheKey)
  if (pending) return pending
  const generation = whichCacheGeneration
  let promise: Promise<string | null>
  promise = resolveWhichUncached(command, pathValue)
    .then((resolved) => {
      if (generation === whichCacheGeneration) {
        if (whichCache.size > 512) whichCache.clear()
        whichCache.set(cacheKey, { value: resolved, at: Date.now() })
      }
      return resolved
    })
    .finally(() => {
      if (whichInflight.get(cacheKey) === promise) whichInflight.delete(cacheKey)
    })
  whichInflight.set(cacheKey, promise)
  return promise
}

/**
 * Non-blocking startup prewarm for `which` lookups and Windows `.cmd`/`.bat`
 * shim parsing. Errors are swallowed: a slow or missing CLI must never block
 * initialize or the first snapshot.
 */
export async function prewarmCommandCache(commands: readonly string[]): Promise<void> {
  const unique = [...new Set(commands.map((item) => item.trim()).filter(Boolean))]
  await Promise.all(
    unique.map(async (command) => {
      try {
        const resolved = await which(command)
        if (!resolved) return
        if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(resolved)) {
          await parseCmdShim(resolved)
        }
      } catch {
        // best-effort warmup only
      }
    }),
  )
}

async function resolveWhichUncached(command: string, pathValue: string): Promise<string | null> {
  const hasSeparator = command.includes("/") || command.includes("\\") || path.isAbsolute(command)
  if (hasSeparator) {
    for (const candidate of pathCandidates(path.resolve(command))) {
      if (await isFile(candidate)) return candidate
    }
    return null
  }
  const entries = pathValue.split(path.delimiter).map((entry) => entry.replace(/^"|"$/g, "")).filter(Boolean)
  if (process.platform === "win32" && !path.extname(command)) {
    // Prefer real Windows executables across the whole PATH before falling back
    // to extensionless files. Otherwise a Git Bash shim in an early directory
    // can shadow a real .exe in a later directory (e.g. agy vs agy.exe).
    for (const entry of entries) {
      for (const ext of windowsExtensions()) {
        const candidate = path.join(entry, `${command}${ext}`)
        if (await isFile(candidate)) return candidate
      }
    }
    for (const entry of entries) {
      const candidate = path.join(entry, command)
      if (await isFile(candidate)) return candidate
    }
    return null
  }
  for (const entry of entries) {
    const candidate = path.join(entry, command)
    if (await isFile(candidate)) return candidate
  }
  return null
}

function resolveShimPath(raw: string, shimDir: string): string {
  let value = raw.trim().replace(/^"|"$/g, "")
  value = value.replace(/%~dp0/gi, `${shimDir}${path.sep}`)
  value = value.replace(/%dp0%/gi, `${shimDir}${path.sep}`)
  value = value.replace(/%~dp0%/gi, `${shimDir}${path.sep}`)
  value = value.replace(/\//g, path.sep)
  return path.isAbsolute(value) ? path.normalize(value) : path.resolve(shimDir, value)
}

interface ParsedShim {
  file: string
  prefixArgs: string[]
}

async function isNodeEntry(file: string): Promise<boolean> {
  let handle
  try {
    handle = await open(file, "r")
    const buffer = Buffer.alloc(512)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    return /^\s*#![^\n]*\bnode\b/i.test(buffer.subarray(0, bytesRead).toString("utf8"))
  } catch {
    return false
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

const shimCache = new Map<string, { stamp: string; parsed: ParsedShim }>()

/** Clear the parsed-shim cache (e.g. after an npm install rewrote a launcher). */
export function clearShimCache(): void {
  shimCache.clear()
}

/**
 * npm/yarn .cmd shims are batch wrappers. Instead of running cmd.exe with an
 * untrusted command line, extract the Node script or native executable they
 * point at and spawn it directly. Unknown shims are refused.
 */
export async function parseCmdShim(shimPath: string): Promise<ParsedShim> {
  const resolvedShim = path.resolve(shimPath)
  let info
  try {
    info = await stat(resolvedShim)
  } catch (error) {
    throw new Error(`无法读取 Windows .cmd 启动器 ${shimPath}: ${formatError(error)}`)
  }
  // Shims are re-read on every spawn; the mtime:size stamp keeps a parse only
  // while the launcher is unchanged.
  const stamp = `${info.mtimeMs}:${info.size}`
  const cached = shimCache.get(resolvedShim)
  if (cached && cached.stamp === stamp) {
    return { file: cached.parsed.file, prefixArgs: [...cached.parsed.prefixArgs] }
  }
  const parsed = await parseCmdShimUncached(resolvedShim, info.size)
  if (shimCache.size > 256) shimCache.clear()
  shimCache.set(resolvedShim, { stamp, parsed: { file: parsed.file, prefixArgs: [...parsed.prefixArgs] } })
  return parsed
}

async function parseCmdShimUncached(shimPath: string, size: number): Promise<ParsedShim> {
  const shimDir = path.dirname(shimPath)
  let text = ""
  try {
    if (size > 512 * 1024) throw new Error("shim too large")
    text = await readFile(shimPath, "utf8")
  } catch (error) {
    throw new Error(`无法读取 Windows .cmd 启动器 ${shimPath}: ${formatError(error)}`)
  }

  const candidates: Array<{ value: string; index: number }> = []
  const collect = (pattern: RegExp, group = 1): void => {
    pattern.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = pattern.exec(text)) !== null) {
      const value = match[group] ?? match[2] ?? match[1]
      if (value) candidates.push({ value, index: match.index })
    }
  }
  collect(/"([^"]*?((?:%~?dp0%?|%dp0%|[A-Za-z]:[\\/]|\/)[^"]*\.(?:js|mjs|cjs)))"/gi)
  collect(/"([^"]*?((?:%~?dp0%?|%dp0%|[A-Za-z]:[\\/]|\/)[^"]*node_modules[\\/][^"]*[\\/]bin[\\/][^"]*))"/gi)
  // Unquoted `%~dp0...` script paths (common in hand-written shims). The
  // matched token is used verbatim; surrounding batch syntax is never executed.
  collect(/%~?dp0%?[^\s"'<>|]*?\.(?:js|mjs|cjs)(?=[\s"'<>|]|$)/gi, 0)

  const seen = new Set<string>()
  for (const candidate of candidates.sort((a, b) => b.index - a.index)) {
    const script = resolveShimPath(candidate.value, shimDir)
    if (seen.has(script)) continue
    seen.add(script)
    if (!(await isFile(script))) continue
    if (!/\.(?:js|mjs|cjs)$/i.test(script) && !(await isNodeEntry(script))) continue
    const localNode = path.join(shimDir, process.platform === "win32" ? "node.exe" : "node")
    const nodeExecutable = (await isFile(localNode)) ? localNode : process.execPath
    return { file: nodeExecutable, prefixArgs: [script] }
  }

  const nativePatterns = [
    /"([^"]*(?:%~?dp0%?)[^"]*\.exe)"/i,
    /"([^"]*node_modules[^"]*\.exe)"/i,
  ]
  for (const pattern of nativePatterns) {
    const match = pattern.exec(text)
    if (!match) continue
    const native = resolveShimPath(match[1], shimDir)
    if (path.basename(native).toLowerCase() === "node.exe") continue
    if (await isFile(native)) return { file: native, prefixArgs: [] }
  }
  // Unquoted `%~dp0...\tool.exe` launchers.
  const unquotedNative = /%~?dp0%?[^\s"'<>|]*?\.exe(?=[\s"'<>|]|$)/gi
  let nativeMatch: RegExpExecArray | null
  while ((nativeMatch = unquotedNative.exec(text)) !== null) {
    const native = resolveShimPath(nativeMatch[0], shimDir)
    if (path.basename(native).toLowerCase() === "node.exe") continue
    if (await isFile(native)) return { file: native, prefixArgs: [] }
  }

  throw new Error(
    `.cmd 启动器无法安全解析（${path.basename(shimPath)}）。请通过 Node/npm 安装该 CLI，或在配置中填写实际 .exe 路径；本插件不会把不可信参数交给 cmd.exe。`,
  )
}

/** Build a shell-free spawn specification for the resolved command. */
export async function buildSpawnSpec(command: string, args: string[]): Promise<SpawnSpec> {
  // V24: single-arg and total-argv bounds apply to Windows, POSIX and WSL spawns.
  assertArgvBounds([command, ...args], "CLI")
  const resolved = await which(command)
  if (!resolved) throw new Error(`未找到可执行文件: ${command}`)
  const lower = resolved.toLowerCase()
  if (process.platform === "win32" && (lower.endsWith(".cmd") || lower.endsWith(".bat"))) {
    const parsed = await parseCmdShim(resolved)
    const finalArgs = [...parsed.prefixArgs, ...args]
    return {
      file: parsed.file,
      args: finalArgs,
      display: [path.basename(resolved), ...args].join(" "),
      shim: true,
    }
  }
  return {
    file: resolved,
    args,
    display: [path.basename(resolved), ...args].join(" "),
  }
}

export async function commandExists(command: string): Promise<boolean> {
  return (await which(command)) !== null
}

export async function isDirectoryPath(candidate: string): Promise<boolean> {
  return isDirectory(candidate)
}

export async function isFilePath(candidate: string): Promise<boolean> {
  return isFile(candidate)
}

/**
 * PowerShell 5.1 writes redirected output in the legacy console code page,
 * which garbles Chinese/emoji when decoded as UTF-8. Prefix `-Command` payloads
 * with an explicit UTF-8 console encoding so install logs stay readable.
 */
export function withUtf8Console(command: string, args: string[]): string[] {
  const base = path.basename(command).toLowerCase()
  if (base !== "powershell" && base !== "powershell.exe" && base !== "pwsh" && base !== "pwsh.exe") return args
  const index = args.findIndex((arg) => {
    const lower = arg.toLowerCase()
    return lower === "-command" || lower === "-c"
  })
  if (index < 0 || index >= args.length - 1) return args
  const copy = [...args]
  copy[index + 1] =
    "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; " +
    copy[index + 1]
  return copy
}

/** Dedupe PATH entries (case-insensitive on Windows) while preserving order. */
export function mergePathEntries(current: string, additions: string[], delimiter = path.delimiter): string {
  const seen = new Set<string>()
  const output: string[] = []
  for (const raw of [...current.split(delimiter), ...additions]) {
    const entry = raw.trim().replace(/^"|"$/g, "")
    if (!entry) continue
    const key = process.platform === "win32" ? entry.toLowerCase() : entry
    if (seen.has(key)) continue
    seen.add(key)
    output.push(entry)
  }
  return output.join(delimiter)
}

/**
 * Installers (npm -g, PowerShell scripts) often append a new directory to the
 * *user* PATH. The running server keeps its original environment, so a freshly
 * installed launcher is invisible until restart. Re-read the persisted PATH and
 * merge it into process.env before the post-install probe.
 *
 * `CLI_TEAM_EXTRA_PATH` can supply additional directories (custom npm prefixes
 * and tests).
 */
export async function refreshWindowsPath(): Promise<boolean> {
  if (process.platform !== "win32") return false
  if (refreshPathInflight) return refreshPathInflight
  refreshPathInflight = doRefreshWindowsPath().finally(() => {
    refreshPathInflight = null
  })
  return refreshPathInflight
}

async function doRefreshWindowsPath(): Promise<boolean> {
  clearWhichCache()
  const additions: string[] = []
  const result = await runCommand(
    "powershell",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "[Environment]::GetEnvironmentVariable('Path','User'); [Environment]::GetEnvironmentVariable('Path','Machine')",
    ],
    { timeoutMs: 20_000 },
  ).catch(() => null)
  if (result && result.code === 0 && result.stdout.trim()) {
    for (const line of result.stdout.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed) additions.push(trimmed)
    }
  }
  const extra = process.env.CLI_TEAM_EXTRA_PATH
  if (extra) additions.push(extra)
  if (!additions.length) return false
  const current = process.env.PATH ?? process.env.Path ?? ""
  const merged = mergePathEntries(current, additions.flatMap((value) => value.split(path.delimiter)))
  if (merged === current) return false
  process.env.PATH = merged
  if (process.env.Path !== undefined) process.env.Path = merged
  clearWhichCache()
  return true
}

/** Run a short read-only helper command, never through a shell. */
export async function runCommand(
  command: string,
  args: string[],
  options: { cwd?: string; timeoutMs?: number; maxOutputBytes?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<CommandResult> {  const started = Date.now()
  const timeoutMs = Math.max(1000, Math.min(options.timeoutMs ?? 15_000, 120_000))
  const maxOutput = Math.max(1024, Math.min(options.maxOutputBytes ?? 256 * 1024, 4 * 1024 * 1024))
  let spec: SpawnSpec
  try {
    spec = await buildSpawnSpec(command, withUtf8Console(command, args))
  } catch (error) {
    return {
      code: null,
      signal: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      error: formatError(error),
      durationMs: Date.now() - started,
    }
  }

  return await new Promise<CommandResult>((resolve) => {
    let stdout = ""
    let stderr = ""
    let timedOut = false
    let settled = false
    let child: ChildProcess
    try {
      child = spawn(spec.file, spec.args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      })
    } catch (error) {
      resolve({
        code: null,
        signal: null,
        stdout,
        stderr,
        timedOut,
        error: formatError(error),
        durationMs: Date.now() - started,
      })
      return
    }

    const append = (current: string, chunk: Buffer): string => {
      if (current.length >= maxOutput) return current
      return current + chunk.toString("utf8").slice(0, maxOutput - current.length)
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = append(stdout, chunk)
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = append(stderr, chunk)
    })
    child.on("error", (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        code: null,
        signal: null,
        stdout,
        stderr,
        timedOut,
        error: formatError(error),
        durationMs: Date.now() - started,
      })
    })
    const timer = setTimeout(() => {
      timedOut = true
      void killProcessTree(child)
    }, timeoutMs)
    timer.unref()
    child.on("close", (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        code,
        signal,
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - started,
      })
    })
  })
}

export interface StreamingCommandOptions {
  cwd?: string
  timeoutMs?: number
  maxOutputBytes?: number
  env?: NodeJS.ProcessEnv
  onLine?: (stream: "stdout" | "stderr", line: string) => void
}

/** Run a command and stream complete output lines to a callback. */
export async function runCommandStreaming(
  command: string,
  args: string[],
  options: StreamingCommandOptions = {},
): Promise<CommandResult> {
  const started = Date.now()
  const timeoutMs = Math.max(1000, Math.min(options.timeoutMs ?? 120_000, 10 * 60_000))
  const maxOutput = Math.max(1024, Math.min(options.maxOutputBytes ?? 512 * 1024, 4 * 1024 * 1024))
  let spec: SpawnSpec
  try {
    spec = await buildSpawnSpec(command, withUtf8Console(command, args))
  } catch (error) {
    return {
      code: null,
      signal: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      error: formatError(error),
      durationMs: Date.now() - started,
    }
  }

  return await new Promise<CommandResult>((resolve) => {
    let stdout = ""
    let stderr = ""
    let timedOut = false
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const outLines = new LineSplitter(1024 * 1024)
    const errLines = new LineSplitter(1024 * 1024)
    const emit = (stream: "stdout" | "stderr", lines: string[]): void => {
      if (!options.onLine) return
      for (const line of lines) {
        try {
          options.onLine(stream, line)
        } catch {
          // A consumer callback must not break the child process.
        }
      }
    }
    let child: ChildProcess
    try {
      child = spawn(spec.file, spec.args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      })
    } catch (error) {
      resolve({
        code: null,
        signal: null,
        stdout,
        stderr,
        timedOut,
        error: formatError(error),
        durationMs: Date.now() - started,
      })
      return
    }

    const append = (current: string, chunk: Buffer): string => {
      if (current.length >= maxOutput) return current
      return current + chunk.toString("utf8").slice(0, maxOutput - current.length)
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = append(stdout, chunk)
      emit("stdout", outLines.push(chunk.toString("utf8")))
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = append(stderr, chunk)
      emit("stderr", errLines.push(chunk.toString("utf8")))
    })
    const finish = (result: CommandResult): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      emit("stdout", outLines.flush())
      emit("stderr", errLines.flush())
      resolve(result)
    }
    child.on("error", (error) => {
      finish({
        code: null,
        signal: null,
        stdout,
        stderr,
        timedOut,
        error: formatError(error),
        durationMs: Date.now() - started,
      })
    })
    timer = setTimeout(() => {
      timedOut = true
      void killProcessTree(child)
    }, timeoutMs)
    timer.unref()
    child.on("close", (code, signal) => {
      finish({
        code,
        signal,
        stdout,
        stderr,
        timedOut,
        error: timedOut ? "命令超时，已终止进程树" : undefined,
        durationMs: Date.now() - started,
      })
    })
  })
}

/** WSL inner-process cleanup, scoped by a per-task random env marker. */
const WSL_TASK_ENV = "CLI_TEAM_WSL_TASK="
const WSL_DISTRO_SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const WSL_MARKER_SAFE = /^[A-Za-z0-9-]{8,80}$/

/** Extract the unique inner-process marker from a wsl.exe child, never from user input. */
export function wslCleanupTarget(child: ChildProcess): { distro: string; marker: string } | null {
  if (path.win32.basename(String(child.spawnfile ?? "")).toLowerCase() !== "wsl.exe") return null
  const args = child.spawnargs ?? []
  const distro = args[args.indexOf("-d") + 1] ?? ""
  const marker = args.find((arg) => arg.startsWith(WSL_TASK_ENV))?.slice(WSL_TASK_ENV.length) ?? ""
  return WSL_DISTRO_SAFE.test(distro) && WSL_MARKER_SAFE.test(marker) ? { distro, marker } : null
}

/** Shell-free /proc scan or kill argv; grep -l prints only matching environ paths. */
export function wslCleanupArgv(distro: string, marker: string, pids: string[] = []): string[] {
  if (pids.length) return ["-d", distro, "--", "/usr/bin/kill", "-KILL", ...pids]
  return ["-d", distro, "--", "/usr/bin/find", "/proc", "-maxdepth", "2", "-name", "environ", "-exec", "/usr/bin/grep", "-l", WSL_TASK_ENV + marker, "{}", "+"]
}

export async function cleanupWslTask(child: ChildProcess): Promise<void> {
  const target = wslCleanupTarget(child)
  if (!target) return
  try {
    const wsl = await import("./wsl.js")
    const env = wsl.buildWslHostEnv(process.env)
    const found = await runCommand(child.spawnfile, wslCleanupArgv(target.distro, target.marker), { timeoutMs: 8000, env })
    const pids = found.stdout.split(String.fromCharCode(10)).map((line) => line.trim())
      .filter((line) => line.startsWith("/proc/") && line.endsWith("/environ"))
      .map((line) => line.slice(6, -8)).filter((pid) => /^[1-9][0-9]*$/.test(pid) && Number(pid) > 1).slice(0, 128)
    if (pids.length) await runCommand(child.spawnfile, wslCleanupArgv(target.distro, target.marker, pids), { timeoutMs: 5000, env })
  } catch {
    // Host taskkill below still runs; cleanup must never mask the original outcome.
  }
}

export interface ProcessTreeKillResult {
  ok: boolean
  /** True when exit state was actively verified against the OS/child. */
  verified: boolean
  pid?: number
  exitCode?: number | null | undefined
  error?: string
  method: "none" | "taskkill" | "posix"
}

function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** Kill a child and its descendants. Windows uses taskkill /T, POSIX kills the process group. */
export async function killProcessTree(child: ChildProcess, graceMs = 6000): Promise<ProcessTreeKillResult> {
  const pid = child.pid
  if (!pid) {
    try {
      child.kill()
      return { ok: true, verified: true, method: "none" }
    } catch (error) {
      return { ok: false, verified: true, error: formatError(error), method: "none" }
    }
  }
  if (process.platform === "win32") {
    await cleanupWslTask(child)
    let taskkillCode: number | null = null
    let taskkillError: string | undefined
    await new Promise<void>((resolve) => {
      let finished = false
      let timer: NodeJS.Timeout
      const done = (): void => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        resolve()
      }
      let killer: ChildProcess
      try {
        killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
          shell: false,
          windowsHide: true,
          stdio: "ignore",
        })
      } catch (error) {
        taskkillError = formatError(error)
        try { child.kill("SIGKILL") } catch { /* ignore */ }
        done()
        return
      }
      timer = setTimeout(() => {
        taskkillError = taskkillError ?? "taskkill 超时"
        try { child.kill("SIGKILL") } catch { /* ignore */ }
        done()
      }, graceMs)
      timer.unref()
      killer.on("error", (error) => {
        taskkillError = formatError(error)
        try { child.kill("SIGKILL") } catch { /* ignore */ }
        done()
      })
      killer.on("close", (code) => {
        taskkillCode = code
        if (code !== 0) {
          try { child.kill("SIGKILL") } catch { /* ignore */ }
        }
        done()
      })
    })
    // V12: never silently swallow taskkill failure; verify the target really exited.
    let alive = processIsAlive(pid)
    if (alive && taskkillCode === 0) {
      try { child.kill("SIGKILL") } catch { /* ignore */ }
    }
    const deadline = Date.now() + Math.min(graceMs, 2000)
    while (alive && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 40))
      alive = processIsAlive(pid)
    }
    if (!alive) {
      return { ok: true, verified: true, pid, exitCode: taskkillCode, method: "taskkill" }
    }
    const reason = taskkillError ?? `taskkill exit ${taskkillCode === null ? "null" : taskkillCode}`
    return {
      ok: false,
      verified: true,
      pid,
      exitCode: taskkillCode,
      error: `终止进程树失败（${reason}），目标进程 pid=${pid} 仍存活`,
      method: "taskkill",
    }
  }

  try {
    process.kill(-pid, "SIGTERM")
  } catch {
    try {
      child.kill("SIGTERM")
    } catch {
      return { ok: true, verified: true, pid, method: "posix" }
    }
  }
  let closedBeforeTimeout = false
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        process.kill(-pid, "SIGKILL")
      } catch {
        try {
          child.kill("SIGKILL")
        } catch {
          // Process already gone.
        }
      }
      resolve()
    }, graceMs)
    timer.unref()
    child.once("close", () => {
      closedBeforeTimeout = true
      clearTimeout(timer)
      resolve()
    })
  })
  const alive = processIsAlive(pid)
  if (!alive) return { ok: true, verified: true, pid, method: "posix" }
  return {
    ok: false,
    verified: true,
    pid,
    error: `POSIX 终止进程组后 pid=${pid} 仍存活${closedBeforeTimeout ? "" : "（等待 close 超时）"}`,
    method: "posix",
  }
}

/** Line-delimited stream splitter with a hard buffer bound. */
export class LineSplitter {
  private buffer = ""
  private overflowed = false
  private readonly maxBytes: number

  constructor(maxBytes = 4 * 1024 * 1024) {
    this.maxBytes = maxBytes
  }

  push(chunk: string): string[] {
    this.buffer += chunk
    const lines: string[] = []
    let newlineIndex = this.buffer.indexOf("\n")
    while (newlineIndex !== -1) {
      const raw = this.buffer.slice(0, newlineIndex)
      this.buffer = this.buffer.slice(newlineIndex + 1)
      if (this.overflowed) {
        this.overflowed = false
      } else {
        lines.push(raw.endsWith("\r") ? raw.slice(0, -1) : raw)
      }
      newlineIndex = this.buffer.indexOf("\n")
    }
    if (Buffer.byteLength(this.buffer, "utf8") > this.maxBytes) {
      lines.push(truncateBytes(this.buffer, this.maxBytes))
      this.buffer = ""
      this.overflowed = true
    }
    return lines
  }

  flush(): string[] {
    const remaining = this.buffer
    this.buffer = ""
    if (!remaining.trim() || this.overflowed) {
      this.overflowed = false
      return []
    }
    return [remaining.endsWith("\r") ? remaining.slice(0, -1) : remaining]
  }
}

export async function canExecute(file: string): Promise<boolean> {
  try {
    await access(file, constants.F_OK)
    return true
  } catch {
    return false
  }
}

export interface OrphanSweepOptions {
  /** PIDs of children we spawned; only their direct children are swept. */
  parentPids: number[]
  /** Optional image-name allow-list (extra safety). */
  imageNames?: string[]
  /** Only processes started at/after this timestamp are considered. */
  since: number
  /** How long to keep polling for late-spawned orphans. */
  windowMs?: number
  intervalMs?: number
  onLog?: (message: string) => void
}

interface WindowsProcessRow {
  pid: number
  parentPid: number
  startedAt: number
  name: string
}

/** List processes via CIM (no shell), tolerating PowerShell unavailability. */
async function listWindowsProcesses(): Promise<WindowsProcessRow[]> {
  if (process.platform !== "win32") return []
  const script =
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CreationDate,Name | ConvertTo-Json -Compress"
  const result = await runCommand("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
    timeoutMs: 20_000,
    maxOutputBytes: 2 * 1024 * 1024,
  })
  if (result.code !== 0 || !result.stdout.trim()) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    return []
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed]
  const output: WindowsProcessRow[] = []
  for (const row of rows) {
    if (!row || typeof row !== "object") continue
    const record = row as Record<string, unknown>
    const pid = Number(record.ProcessId)
    const parentPid = Number(record.ParentProcessId)
    const name = typeof record.Name === "string" ? record.Name.toLowerCase() : ""
    if (!Number.isFinite(pid) || !name) continue
    let startedAt = 0
    const raw = record.CreationDate
    if (typeof raw === "string") {
      const match = /\/Date\((\d+)\)\//.exec(raw)
      startedAt = match ? Number(match[1]) : Date.parse(raw)
    } else if (typeof raw === "number") {
      startedAt = raw
    }
    output.push({ pid, parentPid: Number.isFinite(parentPid) ? parentPid : 0, startedAt: Number.isFinite(startedAt) ? startedAt : 0, name })
  }
  return output
}

/**
 * Kill late children of a CLI process we spawned (agy is known to leave
 * background processes after its parent exits). Safety rules: only direct
 * children of the PIDs we spawned, only processes started at/after our spawn
 * time; an optional image-name allow-list narrows it further. Every kill is
 * logged for audit.
 */
export async function sweepOrphans(options: OrphanSweepOptions): Promise<number[]> {
  if (process.platform !== "win32") return []
  const { since } = options
  const parentPids = new Set(options.parentPids.filter((pid) => Number.isFinite(pid) && pid > 0))
  if (!parentPids.size) return []
  const windowMs = Math.max(1000, Math.min(options.windowMs ?? 4000, 15_000))
  const intervalMs = Math.max(250, Math.min(options.intervalMs ?? 1000, 3000))
  const wanted = options.imageNames?.length
    ? new Set(options.imageNames.map((name) => name.toLowerCase()))
    : null
  const killed = new Set<number>()
  const deadline = Date.now() + windowMs
  while (Date.now() < deadline) {
    const rows = await listWindowsProcesses()
    for (const row of rows) {
      // Safety: either a direct child of a process we spawned, or an image we
      // explicitly declared leaky (e.g. agy.exe) that started after this spawn.
      // Never touches unrelated user processes of other images.
      const byParent = parentPids.has(row.parentPid)
      const byName = !!wanted && wanted.has(row.name) && (!row.startedAt || row.startedAt >= since - 1000)
      if (!byParent && !byName) continue
      if (byParent && wanted && !wanted.has(row.name) && options.imageNames?.length) continue
      if (row.startedAt && row.startedAt < since - 1000) continue
      if (killed.has(row.pid)) continue
      if (row.pid === process.pid) continue
      try {
        const killer = spawn("taskkill", ["/PID", String(row.pid), "/T", "/F"], {
          shell: false,
          windowsHide: true,
          stdio: "ignore",
        })
        const exitCode = await new Promise<number | null>((resolve) => {
          killer.on("close", (code) => resolve(code))
          killer.on("error", () => resolve(null))
        })
        if (exitCode === 0 || !processIsAlive(row.pid)) {
          killed.add(row.pid)
          options.onLog?.(`已清理延迟残留进程 ${row.name} pid=${row.pid} parent=${row.parentPid}`)
        } else {
          options.onLog?.(`清理残留进程 ${row.name} pid=${row.pid} 失败：taskkill exit ${exitCode === null ? "null" : exitCode}`)
        }
      } catch (error) {
        options.onLog?.(`清理残留进程 ${row.name} pid=${row.pid} 失败：${formatError(error)}`)
      }
    }
    if (killed.size) break
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return [...killed]
}

/** A command that starts with "/" lives inside a WSL distro only on a Windows host. */
export function isWslCommand(command: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32" && command.startsWith("/")
}

/**
 * Resolve a spawn spec, routing distro-local commands through wsl.exe when the
 * bridge switch is on. wsl.js is imported lazily so this module keeps no
 * load-time cycle with it.
 */
export async function resolveSpawnSpec(
  command: string,
  args: string[],
  cwd?: string,
  innerEnv: Record<string, string> = {},
): Promise<SpawnSpec> {
  if (!isWslCommand(command)) return await buildSpawnSpec(command, args)
  const { featureEnabled, getWslDistroConfig } = await import("./features.js")
  if (!featureEnabled("wslCliBridge")) {
    throw new Error("该 CLI 位于 WSL 发行版内，需开启「WSL CLI 桥接」开关后才能执行。")
  }
  const wsl = await import("./wsl.js")
  const exe = await wsl.resolveWslExecutable()
  if (!exe) throw new Error("未找到 wsl.exe：宿主 PATH 不可见，且系统目录兜底路径不存在。")
  const distro = getWslDistroConfig() || (await wsl.listDistros())[0]
  if (!distro) throw new Error("未找到可用的 WSL 发行版。")
  const found = await wsl.discoverWslCommand(distro, command)
  if (!found) throw new Error(`WSL 发行版 ${distro} 内未找到可执行文件：${command}`)
  const pathValue = [...found.dirs, wsl.WSL_DEFAULT_PATH].join(":")
  const marker = randomUUID()
  return {
    file: exe,
    // 任务级 env（如 OPENCODE_CONFIG_CONTENT）必须显式进入 wsl.exe -- env 列表，
    // 否则宿主 env 不会自动透传到发行版内层进程。
    args: wsl.buildWslArgs(distro, found.path, args, pathValue, innerEnv, cwd, marker),
    wsl: true,
    display: `wsl.exe -d ${distro} -- ${found.path} ${args.join(" ")}`.trim(),
  }
}

/** A distro-local CLI may never be handed a host worktree (first phase). */
export function wslWorktreeBlocked(executable: string | undefined): boolean {
  return typeof executable === "string" && isWslCommand(executable)
}
