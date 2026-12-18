/**
 * WSL bridge primitives: host-side wsl.exe discovery, distro enumeration,
 * pure path mapping and spawn shaping.
 *
 * Nothing here writes to disk and no call goes through a shell on either
 * side: every WSL invocation is wsl.exe -d DISTRO -- ABSOLUTE_PATH ARGS.
 * wsl.exe re-parses its command line, so complex shell scripts are avoided;
 * directory scans and command lookups use find with plain tokens instead.
 */
import { getWslDistroConfig } from "./features.js"
import { providerSpawnEnv } from "./cli-env.js"
import { assertArgvBounds } from "../shared/provider-manifest.js"
import { isFilePath, runCommand, which } from "./process.js"
import { clearWslCache, wslCached } from "./wsl-cache.js"

export { clearWslCache }

/** Backslash is built from a char code so the source stays escape-free. */
const BS = String.fromCharCode(92)
const NUL = String.fromCharCode(0)
const REPLACEMENT = String.fromCharCode(0xfffd)

export const WSL_FALLBACK_EXE = ["C:", "Windows", "System32", "wsl.exe"].join(BS)
export const WSL_DEFAULT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export const WSL_FIND = "/usr/bin/find"
export const WSL_READLINK = "/usr/bin/readlink"
/** Roots scanned once per distro; missing roots are reported on stderr only. */
export const WSL_BIN_SCAN_ROOTS = ["/usr/local/bin", "/root/.local/bin", "/root/.nvm/versions/node", "/home"]

const DISTRO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/
// OPENCODE_CONFIG_CONTENT 由本进程构造并透传给发行版内的 opencode；它只影响
// 本次任务的上下文上限，不会写入用户 opencode.json，因此允许进入内层 env。
const INNER_ENV_KEYS = ["HOME", "LANG", "LC_ALL", "TERM", "NO_COLOR", "OPENCODE_CONFIG_CONTENT", "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY"]

export function assertDistroName(name: string): string {
  const trimmed = name.trim()
  if (!DISTRO_NAME.test(trimmed)) throw new Error(`非法 WSL 发行版名称：${name}`)
  return trimmed
}

export function assertCommandName(name: string): string {
  const trimmed = name.trim()
  if (!COMMAND_NAME.test(trimmed)) throw new Error(`非法 WSL 可执行文件名：${name}`)
  return trimmed
}

/**
 * wsl --list --quiet emits UTF-16LE. runCommand decodes chunks as UTF-8, so
 * the text arrives NUL-interleaved; a raw buffer is decoded directly.
 */
export function decodeWslList(raw: Buffer | string): string[] {
  const text = typeof raw === "string" ? raw : decodeWslBuffer(raw)
  return text
    .split(REPLACEMENT)
    .join("")
    .split(/\r?\n/)
    .map((line) => line.split(NUL).join("").trim())
    .filter((line) => line.length > 0)
}

function decodeWslBuffer(raw: Buffer): string {
  const body = raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe ? raw.subarray(2) : raw
  const looksUtf16 = body.length >= 2 && body[1] === 0
  return looksUtf16 ? body.toString("utf16le") : body.toString("utf8")
}

/** /mnt/c/work -> C:\work; null for anything that is not a drive mount. */
export function toWindowsPath(posix: string): string | null {
  const match = new RegExp("^/mnt/([a-z])(/.*)?$", "i").exec(posix.trim())
  if (!match) return null
  const rest = (match[2] ?? "").split("/").join(BS)
  return `${match[1].toUpperCase()}:${rest.length > 0 ? rest : BS}`
}

/** C:\work -> /mnt/c/work; null for non-drive paths. */
export function toWslPath(windows: string): string | null {
  const normalized = windows.trim().split(BS).join("/")
  const match = new RegExp("^([A-Za-z]):(?:/(.*))?$").exec(normalized)
  if (!match) return null
  const rest = match[2] ?? ""
  return rest.length > 0 ? `/mnt/${match[1].toLowerCase()}/${rest}` : `/mnt/${match[1].toLowerCase()}`
}

/** A resolved path under /mnt is a host mount, not a distro-local binary. */
export function isMntLanding(candidate: string): boolean {
  return new RegExp("^/mnt/[a-z](/|$)", "i").test(candidate.trim())
}

/** Host env for the wsl.exe child: host Qoder paths must not leak into the distro. */
export function buildWslHostEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return providerSpawnEnv("wsl", base)
}

/** env KEY=VALUE assignments for the inner process; PATH always comes first. */
export function buildWslInnerEnvArgs(pathValue: string, base: NodeJS.ProcessEnv = {}, marker = ""): string[] {
  const args = [`PATH=${pathValue}`]
  if (marker) args.push(`CLI_TEAM_WSL_TASK=${marker}`)
  for (const key of INNER_ENV_KEYS) {
    const value = base[key]
    if (typeof value === "string" && value.length > 0) args.push(`${key}=${value}`)
  }
  return args
}

/** wsl.exe -d DISTRO -- env PATH=... ABSOLUTE_PATH ARGS (never a shell). */
export function buildWslArgs(
  distro: string,
  command: string,
  args: string[],
  pathValue = WSL_DEFAULT_PATH,
  base: NodeJS.ProcessEnv = {},
  cwd?: string,
  marker = "",
): string[] {
  const argv = ["-d", assertDistroName(distro), ...(cwd ? ["--cd", cwd] : []), "--", "env", ...buildWslInnerEnvArgs(pathValue, base, marker), command, ...args]
  assertArgvBounds(argv, "WSL")
  return argv
}

/** Validate a distro-local cwd; host paths and /mnt mounts are never accepted. */
export async function validateWslCwd(cwd: string, roots: (string | undefined)[] = [], probe = probeWslDirectory): Promise<string> {
  const value = cwd.trim()
  if (!value || value.includes(NUL) || value.length > 1024) throw new Error("WSL cwd 为空、过长或含非法字符")
  const hostPath = toWslPath(value)
  if (hostPath) throw new Error(`WSL cwd 不接受宿主路径 ${value}（会映射为 ${hostPath}）；请使用发行版本地绝对路径`)
  if (isMntLanding(value)) {
    const windows = toWindowsPath(value) ?? value
    throw new Error(`WSL cwd 拒绝 /mnt 宿主挂载落点（${windows}）；请使用发行版本地绝对路径`)
  }
  if (!value.startsWith("/") || /(?:^|[/])[.][.](?:[/]|$)/.test(value)) throw new Error("WSL cwd 必须是不含 .. 的发行版本地绝对路径")
  const localRoots = roots.filter((root): root is string => typeof root === "string" && root.startsWith("/") && !isMntLanding(root))
  if (localRoots.length && !localRoots.some((root) => value === root || value.startsWith(root.endsWith("/") ? root : `${root}/`))) {
    throw new Error("WSL cwd 超出请求提供的发行版本地目录范围")
  }
  await probe(value)
  return value
}

async function probeWslDirectory(cwd: string): Promise<void> {
  const exe = await resolveWslExecutable()
  if (!exe) throw new Error("未找到 wsl.exe，无法校验 WSL cwd")
  const distro = getWslDistroConfig() || (await listDistros())[0]
  if (!distro) throw new Error("未找到可用的 WSL 发行版")
  const canonical = await runCommand(exe, ["-d", assertDistroName(distro), "--", WSL_READLINK, "-f", cwd], { timeoutMs: 15_000, env: buildWslHostEnv(process.env) })
  const resolved = canonical.stdout.trim()
  if (canonical.code !== 0 || !resolved.startsWith("/")) throw new Error(`WSL 发行版 ${distro} 内 cwd 无法解析：${cwd}`)
  if (isMntLanding(resolved)) throw new Error(`WSL cwd 实际落到宿主挂载 ${toWindowsPath(resolved) ?? resolved}，已拒绝`)
  const result = await runCommand(exe, ["-d", assertDistroName(distro), "--", "/usr/bin/test", "-d", resolved], { timeoutMs: 15_000, env: buildWslHostEnv(process.env) })
  if (result.code !== 0) throw new Error(`WSL 发行版 ${distro} 内 cwd 不存在或不是目录：${cwd}`)
}

export function resolveWslExecutable(): Promise<string | null> {
  return wslCached(`exe:${process.platform}:${process.env.PATH ?? process.env.Path ?? ""}`, async () => {
    if (process.platform !== "win32") return null
    const found = await which("wsl.exe")
    return found ?? ((await isFilePath(WSL_FALLBACK_EXE)) ? WSL_FALLBACK_EXE : null)
  })
}

function stdoutLines(result: { stdout: string }): string[] {
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("/") && !line.includes(" "))
}

export function listDistros(): Promise<string[]> {
  return wslCached("distros", async () => {
    const exe = await resolveWslExecutable()
    if (!exe) return []
    const result = await runCommand(exe, ["--list", "--quiet"], { timeoutMs: 15_000 })
    return result.code !== 0 ? [] : decodeWslList(result.stdout).filter((name) => DISTRO_NAME.test(name))
  })
}

/** One find pass over the common bin roots; missing roots only warn on stderr. */
export function listDistroBinDirs(distro: string): Promise<string[]> {
  return wslCached(`bindirs:${distro}`, async () => {
    const exe = await resolveWslExecutable()
    if (!exe) return []
    const args = ["-d", assertDistroName(distro), "--", WSL_FIND, ...WSL_BIN_SCAN_ROOTS, "-maxdepth", "6", "-type", "d", "-name", "bin", "-print"]
    const result = await runCommand(exe, args, { timeoutMs: 20_000, env: buildWslHostEnv(process.env) })
    return [...new Set(stdoutLines(result))]
  })
}

/** find -L follows symlinks so shim CLIs (qodercli/codebuddy/doubao/opencode) are found. */
export function wslFindBinaryArgs(name: string, dirs: string[]): string[] {
  return ["-L", ...dirs, "-maxdepth", "1", "-type", "f", "-name", assertCommandName(name), "-perm", "-u+x", "-print"]
}

/** One find pass over the known bin dirs; only executable files match. */
export function resolveWslCommandPath(distro: string, name: string, dirs: string[]): Promise<string | null> {
  return wslCached(`cmdpath:${distro}:${name}:${dirs.join(":")}`, async () => {
    const exe = await resolveWslExecutable()
    if (!exe || dirs.length === 0) return null
    const args = ["-d", assertDistroName(distro), "--", WSL_FIND, ...wslFindBinaryArgs(name, dirs)]
    const result = await runCommand(exe, args, { timeoutMs: 20_000, env: buildWslHostEnv(process.env) })
    return stdoutLines(result)[0] ?? null
  })
}

/** readlink -f inside the distro; a /mnt landing is rejected as a false positive. */
export function verifyWslBinary(distro: string, candidate: string): Promise<string | null> {
  return wslCached(`verify:${distro}:${candidate}`, async () => {
    const exe = await resolveWslExecutable()
    if (!exe) return null
    const result = await runCommand(exe, ["-d", assertDistroName(distro), "--", WSL_READLINK, "-f", candidate], { timeoutMs: 15_000, env: buildWslHostEnv(process.env) })
    if (result.code !== 0) return null
    const resolved = result.stdout.trim()
    return !resolved.startsWith("/") || isMntLanding(resolved) ? null : resolved
  })
}

/** Full discovery for one command or absolute path inside one distro; null means not a WSL CLI. */
export function discoverWslCommand(distro: string, commandOrPath: string): Promise<{ path: string; dirs: string[] } | null> {
  return wslCached(`discover:${distro}:${commandOrPath}`, async () => {
    const dirs = await listDistroBinDirs(distro)
    const trimmed = commandOrPath.trim()
    if (trimmed.startsWith("/") && trimmed.indexOf("/", 1) > 0 && !trimmed.includes(NUL) && !/(?:^|[/])[.][.](?:[/]|$)/.test(trimmed)) {
      const resolved = await verifyWslBinary(distro, trimmed)
      const exe = resolved ? await resolveWslExecutable() : null
      if (resolved && exe) {
        const ok = await runCommand(exe, ["-d", assertDistroName(distro), "--", "/usr/bin/test", "-x", resolved], { timeoutMs: 15_000, env: buildWslHostEnv(process.env) })
        if (ok.code === 0) return { path: resolved, dirs }
      }
    }
    const name = trimmed.split("/").filter(Boolean).at(-1) ?? trimmed
    if (dirs.length === 0 || !name) return null
    const candidate = await resolveWslCommandPath(distro, name, dirs)
    if (!candidate) return null
    const resolved = await verifyWslBinary(distro, candidate)
    return resolved ? { path: resolved, dirs } : null
  })
}
