import { spawn, type ChildProcess } from "node:child_process"
import { constants } from "node:fs"
import { access, lstat, open, readFile, stat } from "node:fs/promises"
import path from "node:path"
import { assertArgvBounds } from "../shared/provider-manifest.js"
import { parseDarwinPsLstart } from "./process-identity.js"
import { formatError } from "./util.js"

export interface SpawnSpec {
  file: string
  args: string[]
  /** Human-readable form for logs. Never executed through a shell. */
  display: string
  shim?: boolean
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
  value = value.replace(/%~?dp0%?/gi, `${shimDir}${path.sep}`)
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

  const nativeMatches = [
    ...text.matchAll(/"([^"]*(?:%~?dp0%?|node_modules)[^"]*\.exe)"/gi),
    ...text.matchAll(/%~?dp0%?[^\s"'<>|]*?\.exe(?=[\s"'<>|]|$)/gi),
  ]
  for (const match of nativeMatches) {
    const native = resolveShimPath(match[1] ?? match[0], shimDir)
    if (path.basename(native).toLowerCase() === "node.exe") continue
    if (await isFile(native)) return { file: native, prefixArgs: [] }
  }

  throw new Error(
    `.cmd 启动器无法安全解析（${path.basename(shimPath)}）。请通过 Node/npm 安装该 CLI，或在配置中填写实际 .exe 路径；本插件不会把不可信参数交给 cmd.exe。`,
  )
}

/** Build a shell-free spawn specification for the resolved command. */
export async function buildSpawnSpec(command: string, args: string[]): Promise<SpawnSpec> {
  // V24: single-arg and total-argv bounds apply to Windows and POSIX spawns.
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

interface ExecDefaults { timeout: number; maxTimeout: number; maxOutput: number }

async function execCollect(
  command: string,
  args: string[],
  options: StreamingCommandOptions,
  def: ExecDefaults,
  streamLines: boolean,
): Promise<CommandResult> {
  const started = Date.now()
  const timeoutMs = Math.max(1000, Math.min(options.timeoutMs ?? def.timeout, def.maxTimeout))
  const maxOutput = Math.max(1024, Math.min(options.maxOutputBytes ?? def.maxOutput, 4 * 1024 * 1024))
  let spec: SpawnSpec
  try {
    spec = await buildSpawnSpec(command, withUtf8Console(command, args))
  } catch (error) {
    return { code: null, signal: null, stdout: "", stderr: "", timedOut: false, error: formatError(error), durationMs: Date.now() - started }
  }
  return new Promise<CommandResult>((resolve) => {
    let stdout = ""
    let stderr = ""
    let timedOut = false
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const outLines = streamLines ? new LineSplitter(1024 * 1024) : null
    const errLines = streamLines ? new LineSplitter(1024 * 1024) : null
    const onLine = options.onLine
    const emit = (stream: "stdout" | "stderr", lines: string[]): void => {
      if (!onLine) return
      for (const line of lines) {
        try { onLine(stream, line) } catch { /* consumer callback must not break child */ }
      }
    }
    let child: ChildProcess
    try {
      child = spawn(spec.file, spec.args, { cwd: options.cwd, env: options.env ?? process.env, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
    } catch (error) {
      resolve({ code: null, signal: null, stdout, stderr, timedOut, error: formatError(error), durationMs: Date.now() - started })
      return
    }
    const append = (cur: string, chunk: Buffer): string =>
      cur.length >= maxOutput ? cur : cur + chunk.toString("utf8").slice(0, maxOutput - cur.length)
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = append(stdout, chunk)
      if (outLines) emit("stdout", outLines.push(chunk.toString("utf8")))
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = append(stderr, chunk)
      if (errLines) emit("stderr", errLines.push(chunk.toString("utf8")))
    })
    const finish = (result: CommandResult): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (outLines && errLines) {
        emit("stdout", outLines.flush())
        emit("stderr", errLines.flush())
      }
      resolve(result)
    }
    child.on("error", (error) => finish({ code: null, signal: null, stdout, stderr, timedOut, error: formatError(error), durationMs: Date.now() - started }))
    timer = setTimeout(() => {
      timedOut = true
      void killProcessTree(child)
    }, timeoutMs)
    timer.unref()
    child.on("close", (code, signal) => finish(streamLines
      ? { code, signal, stdout, stderr, timedOut, error: timedOut ? "命令超时，已终止进程树" : undefined, durationMs: Date.now() - started }
      : { code, signal, stdout, stderr, timedOut, durationMs: Date.now() - started }))
  })
}

/** Run a short read-only helper command, never through a shell. */
export async function runCommand(
  command: string,
  args: string[],
  options: { cwd?: string; timeoutMs?: number; maxOutputBytes?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<CommandResult> {
  return execCollect(command, args, options, { timeout: 15_000, maxTimeout: 120_000, maxOutput: 256 * 1024 }, false)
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
  return execCollect(command, args, options, { timeout: 120_000, maxTimeout: 10 * 60_000, maxOutput: 512 * 1024 }, true)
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

/** Unified liveness check: EPERM means the process exists (access denied to signal), ESRCH means dead. */
export function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** Collect descendant PIDs of `roots` (excluding the roots themselves) from a process table snapshot. */
function collectDescendantPids(rows: WindowsProcessRow[], roots: ReadonlySet<number>): Set<number> {
  const byParent = new Map<number, number[]>()
  for (const row of rows) {
    const list = byParent.get(row.parentPid) ?? []
    list.push(row.pid)
    byParent.set(row.parentPid, list)
  }
  const found = new Set<number>()
  const queue = [...roots]
  while (queue.length) {
    const current = queue.shift() as number
    for (const childPid of byParent.get(current) ?? []) {
      if (found.has(childPid) || roots.has(childPid) || childPid === process.pid) continue
      found.add(childPid)
      queue.push(childPid)
    }
  }
  return found
}

function runTaskkill(pid: number, timeoutMs: number): Promise<{ code: number | null; error?: string }> {
  return new Promise((resolve) => {
    let finished = false
    let timer: NodeJS.Timeout | undefined
    const done = (code: number | null, error?: string): void => {
      if (finished) return
      finished = true
      if (timer) clearTimeout(timer)
      resolve({ code, ...(error ? { error } : {}) })
    }
    let killer: ChildProcess
    try {
      killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      })
    } catch (error) {
      done(null, formatError(error))
      return
    }
    timer = setTimeout(() => {
      try { killer.kill("SIGKILL") } catch { /* ignore */ }
      done(null, "taskkill 超时")
    }, timeoutMs)
    timer.unref()
    killer.on("error", (error) => done(null, formatError(error)))
    killer.on("close", (code) => done(code))
  })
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
    // Snapshot descendants BEFORE killing the root: once the root exits, taskkill /T on a
    // dead root cannot find its orphan subtree (P0-0 dead-root false verified:true bug).
    let knownDescendants = new Set<number>()
    try {
      knownDescendants = collectDescendantPids(await listWindowsProcesses({ fresh: true }), new Set([pid]))
      knownDescendants.delete(pid)
    } catch {
      knownDescendants = new Set()
    }
    const first = await runTaskkill(pid, graceMs)
    invalidateWindowsProcessCache()
    const taskkillCode = first.code
    const taskkillError = first.error
    if (taskkillCode !== 0) {
      try { child.kill("SIGKILL") } catch { /* ignore */ }
    }
    // Root already dead (or taskkill failed on it): still terminate surviving known descendants.
    for (const dpid of knownDescendants) {
      if (dpid === process.pid || !processIsAlive(dpid)) continue
      try { process.kill(dpid, "SIGKILL") } catch { /* already gone */ }
    }
    const deadline = Date.now() + Math.min(graceMs, 2000)
    let alive = processIsAlive(pid)
    let survivingDesc = [...knownDescendants].filter((d) => d !== process.pid && processIsAlive(d))
    if ((alive || survivingDesc.length) && taskkillCode === 0) {
      try { child.kill("SIGKILL") } catch { /* ignore */ }
    }
    while ((alive || survivingDesc.length) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 40))
      alive = processIsAlive(pid)
      survivingDesc = [...knownDescendants].filter((d) => d !== process.pid && processIsAlive(d))
    }
    // Verification bypasses the 1500ms TTL cache so post-kill state is never stale.
    invalidateWindowsProcessCache()
    if (alive || survivingDesc.length > 0) {
      const postRows = await listWindowsProcesses({ fresh: true }).catch(() => [] as WindowsProcessRow[])
      const lateDesc = collectDescendantPids(postRows, new Set([pid]))
      for (const dpid of lateDesc) {
        if (dpid === process.pid || !processIsAlive(dpid)) continue
        try { process.kill(dpid, "SIGKILL") } catch { /* already gone */ }
        if (!survivingDesc.includes(dpid)) survivingDesc.push(dpid)
      }
      alive = processIsAlive(pid)
      survivingDesc = survivingDesc.filter((d) => processIsAlive(d))
    }
    if (!alive && survivingDesc.length === 0) {
      return { ok: true, verified: true, pid, exitCode: taskkillCode, method: "taskkill" }
    }
    if (!alive) {
      return {
        ok: false,
        verified: false,
        pid,
        exitCode: taskkillCode,
        error: `根进程 pid=${pid} 已退出，但已知子进程仍存活（pid=${survivingDesc.join(", ")}），无法确认进程树已清理`,
        method: "taskkill",
      }
    }
    const reason = taskkillError ?? `taskkill exit ${taskkillCode === null ? "null" : taskkillCode}`
    return {
      ok: false,
      verified: true,
      pid,
      exitCode: taskkillCode,
      error: `终止进程树失败（${reason}），目标进程 pid=${pid} 仍存活${survivingDesc.length ? `，另有 ${survivingDesc.length} 个子进程仍存活` : ""}`,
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

const MAX_LINE_NUL_RUN = 4
const MAX_LINE_NULS = 32

/** Take the longest UTF-8 prefix within `maxBytes`, without allocating the whole piece. */
function takePrefixBytes(piece: string, maxBytes: number): string {
  if (maxBytes <= 0) return ""
  if (Buffer.byteLength(piece, "utf8") <= maxBytes) return piece
  let bytes = 0
  let end = 0
  while (end < piece.length) {
    const cp = piece.codePointAt(end) ?? 0
    const size = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
    if (bytes + size > maxBytes) break
    bytes += size
    end += cp > 0xffff ? 2 : 1
  }
  return piece.slice(0, end)
}

/** Line-delimited stream splitter with a hard buffer bound and binary-flood guard. */
export class LineSplitter {
  private buffer = ""
  /** While true, remaining bytes are scanned for `\n` with zero concatenation. */
  private d = false
  private bL = false
  private nR = 0
  private nT = 0
  private readonly mB: number

  constructor(maxBytes = 256 * 1024) {
    this.mB = maxBytes
  }

  push(chunk: string): string[] {
    const lines: string[] = []
    let start = 0
    while (start < chunk.length) {
      const nl = chunk.indexOf("\n", start)
      const end = nl === -1 ? chunk.length : nl
      if (!this.d) {
        const piece = chunk.slice(start, end)
        const room = Math.max(0, this.mB - Buffer.byteLength(this.buffer, "utf8"))
        const overflow = Buffer.byteLength(piece, "utf8") > room
        const limited = overflow ? takePrefixBytes(piece, room) : piece
        if (this.hN(limited)) {
          this.d = true
          this.bL = true
          this.buffer = ""
        } else {
          this.buffer += limited
          if (overflow) this.d = true
        }
      }
      if (nl === -1) break
      if (!this.bL) lines.push(this.tL())
      this.reset()
      start = nl + 1
    }
    return lines
  }

  flush(): string[] {
    if (this.d || this.bL) {
      this.reset()
      return []
    }
    const remaining = this.buffer
    this.reset()
    if (!remaining.trim()) return []
    return [remaining.endsWith("\r") ? remaining.slice(0, -1) : remaining]
  }

  private hN(piece: string): boolean {
    for (let index = 0; index < piece.length; index += 1) {
      if (piece.charCodeAt(index) === 0) {
        this.nR += 1
        this.nT += 1
        if (this.nR >= MAX_LINE_NUL_RUN || this.nT >= MAX_LINE_NULS) return true
      } else {
        this.nR = 0
      }
    }
    return false
  }

  private tL(): string {
    const line = this.buffer
    return line.endsWith("\r") ? line.slice(0, -1) : line
  }

  private reset(): void {
    this.buffer = ""
    this.d = false
    this.bL = false
    this.nR = 0
    this.nT = 0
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
  /** Root PIDs we spawned; their surviving descendants may be swept. Never treat excludePids as roots. */
  rootPids?: number[]
  /** Backward-compatible alias for rootPids (used only when rootPids is undefined). */
  parentPids?: number[]
  /** PIDs that must NEVER be killed (e.g. live sibling CLI tasks). */
  excludePids?: number[]
  /** Explicit opt-in to legacy global image-name kill branch (default OFF). */
  allowGlobalByName?: boolean
  /** Injectable process table provider (defaults to fresh cross-platform listProcesses). */
  listProcesses?: () => Promise<WindowsProcessRow[]>
  /** Injectable killer returning true when the target was terminated. */
  killPid?: (pid: number) => Promise<boolean>
  /** Optional image-name allow-list (narrows root-descendant sweep). */
  imageNames?: string[]
  /** Only processes started at/after this timestamp are considered. */
  since: number
  /** How long to keep polling for late-spawned orphans. */
  windowMs?: number
  intervalMs?: number
  onLog?: (message: string) => void
}

export interface WindowsProcessRow {
  pid: number
  parentPid: number
  startedAt: number
  name: string
}

const WINDOWS_PROCESS_CACHE_TTL_MS = 1500
let windowsProcessCache: { at: number; generation: number; rows: WindowsProcessRow[] } | null = null
let windowsProcessInflight: { generation: number; promise: Promise<WindowsProcessRow[]> } | null = null
let windowsProcessGeneration = 0
let posixProcessCache: { at: number; rows: WindowsProcessRow[] } | null = null

/** Drop cached process-table rows and fence off in-flight pre-invalidation snapshots. */
export function invalidateWindowsProcessCache(): void {
  windowsProcessCache = null
  posixProcessCache = null
  windowsProcessGeneration += 1
}

async function listWindowsProcessesUncached(): Promise<WindowsProcessRow[]> {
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

/** List Windows processes via CIM (single-flight per cache generation; `fresh` bypasses TTL). */
export function listWindowsProcesses(options?: { fresh?: boolean }): Promise<WindowsProcessRow[]> {
  if (process.platform !== "win32") return Promise.resolve([])
  const generation = windowsProcessGeneration
  const cached = windowsProcessCache
  if (!options?.fresh && cached && cached.generation === generation && Date.now() - cached.at < WINDOWS_PROCESS_CACHE_TTL_MS) {
    return Promise.resolve(cached.rows)
  }
  if (windowsProcessInflight && windowsProcessInflight.generation === generation) {
    return windowsProcessInflight.promise
  }
  const promise = listWindowsProcessesUncached()
    .then((rows) => {
      if (generation === windowsProcessGeneration) windowsProcessCache = { at: Date.now(), generation, rows }
      return rows
    })
    .catch(() => [] as WindowsProcessRow[])
    .finally(() => {
      if (windowsProcessInflight?.promise === promise) windowsProcessInflight = null
    })
  windowsProcessInflight = { generation, promise }
  return promise
}

const PS_LSTART_ROW_RE =
  /^\s*(\d+)\s+(\d+)\s+((?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+?)\s*$/

async function listPosixProcessesUncached(): Promise<WindowsProcessRow[]> {
  const result = await runCommand("ps", ["-eo", "pid=,ppid=,lstart=,comm="], {
    timeoutMs: 10_000,
    maxOutputBytes: 2 * 1024 * 1024,
    env: { ...process.env, LC_ALL: "C" },
  })
  if (result.code !== 0 || !result.stdout.trim()) return []
  const rows: WindowsProcessRow[] = []
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = PS_LSTART_ROW_RE.exec(line)
    if (!match) continue
    const pid = Number(match[1])
    const parentPid = Number(match[2])
    const iso = parseDarwinPsLstart(match[3])
    const startedAt = iso ? Date.parse(iso) : 0
    const comm = (match[4] ?? "").trim()
    if (!Number.isInteger(pid) || pid <= 0 || !comm) continue
    rows.push({ pid, parentPid: Number.isFinite(parentPid) ? parentPid : 0, startedAt: Number.isFinite(startedAt) ? startedAt : 0, name: path.basename(comm).toLowerCase() })
  }
  return rows
}

/** Cross-platform process table: Windows CIM or POSIX `ps -eo pid=,ppid=,lstart=,comm=` (LC_ALL=C). */
export async function listProcesses(options?: { fresh?: boolean }): Promise<WindowsProcessRow[]> {
  if (process.platform === "win32") return listWindowsProcesses(options)
  if (process.platform !== "darwin" && process.platform !== "linux") return []
  const cached = posixProcessCache
  if (!options?.fresh && cached && Date.now() - cached.at < WINDOWS_PROCESS_CACHE_TTL_MS) return cached.rows
  const rows = await listPosixProcessesUncached().catch(() => [] as WindowsProcessRow[])
  if (!options?.fresh) posixProcessCache = { at: Date.now(), rows }
  return rows
}

/**
 * Kill late children/descendants of root PIDs we spawned (never by global name
 * unless explicitly opted in, and never PIDs in excludePids or this process).
 * Every kill is logged for audit.
 */
export async function sweepOrphans(options: OrphanSweepOptions): Promise<number[]> {
  const { since } = options
  const rootsList = options.rootPids ?? options.parentPids ?? []
  const roots = new Set(rootsList.filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid))
  const excludeSet = new Set((options.excludePids ?? []).filter((pid) => Number.isFinite(pid)))
  excludeSet.add(process.pid)
  const allowByName = options.allowGlobalByName === true || process.env.CLI_TEAM_ORPHAN_SWEEP_LEGACY === "1"
  const wanted = options.imageNames?.length
    ? new Set(options.imageNames.map((name) => name.toLowerCase()))
    : null
  if (!roots.size && !(allowByName && wanted?.size)) return []
  const windowMs = Math.max(200, Math.min(options.windowMs ?? 4000, 15_000))
  const intervalMs = Math.max(50, Math.min(options.intervalMs ?? 1000, 3000))
  const listTable = options.listProcesses ?? (() => listProcesses({ fresh: true }))
  const killed = new Set<number>()
  const deadline = Date.now() + windowMs
  while (Date.now() < deadline) {
    const rows = await listTable().catch(() => [] as WindowsProcessRow[])
    const descendants = collectDescendantPids(rows, roots)
    const candidates = rows.filter((row) => {
      if (row.pid === process.pid || excludeSet.has(row.pid) || roots.has(row.pid) || killed.has(row.pid)) return false
      const byParent = descendants.has(row.pid)
      const byName =
        allowByName &&
        !!wanted &&
        wanted.has(row.name) &&
        Number.isFinite(row.startedAt) &&
        row.startedAt > 0 &&
        row.startedAt >= since - 1000
      if (!byParent && !byName) return false
      if (byParent && !byName && wanted && options.imageNames?.length && !wanted.has(row.name)) return false
      if (byParent && (!Number.isFinite(row.startedAt) || row.startedAt <= 0 || row.startedAt < since - 1000)) return false
      return true
    })
    for (const row of candidates) {
      try {
        let ok = false
        if (options.killPid) {
          ok = (await options.killPid(row.pid)) === true
        } else if (process.platform === "win32") {
          const res = await runTaskkill(row.pid, Math.max(1000, intervalMs * 2))
          ok = res.code === 0 || !processIsAlive(row.pid)
        } else {
          try { process.kill(row.pid, "SIGKILL"); ok = true } catch { ok = !processIsAlive(row.pid) }
        }
        invalidateWindowsProcessCache()
        if (ok || (!options.killPid && !processIsAlive(row.pid))) {
          killed.add(row.pid)
          options.onLog?.(`已清理延迟残留进程 ${row.name} pid=${row.pid} parent=${row.parentPid}`)
        } else {
          options.onLog?.(`清理残留进程 ${row.name} pid=${row.pid} 失败`)
        }
      } catch (error) {
        invalidateWindowsProcessCache()
        options.onLog?.(`清理残留进程 ${row.name} pid=${row.pid} 失败：${formatError(error)}`)
      }
    }
    // Keep polling until the deadline even when a pass has no candidates, so
    // late-spawned siblings/children within the window are still caught.
    const remainingMs = deadline - Date.now()
    if (remainingMs > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, remainingMs)))
  }
  return [...killed]
}

/** Resolve a host spawn spec directly. */
export async function resolveSpawnSpec(command: string, args: string[]): Promise<SpawnSpec> {
  return await buildSpawnSpec(command, args)
}
