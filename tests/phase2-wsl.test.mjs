/**
 * Phase 2 WSL bridge tests: UTF-16LE distro decoding, pure path mapping,
 * /mnt landing rejection, spawn-env shaping and the bridge switch gate.
 * Modules are bundled from src so the tests exercise the real implementations.
 */
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build, stop } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const NUL = String.fromCharCode(0)
const CR = String.fromCharCode(13)
const LF = String.fromCharCode(10)
const BS = String.fromCharCode(92)

let tmpRoot
let wsl
let proc
let features

async function bundle(entry) {
  const outfile = path.join(tmpRoot, entry.replace(/[^a-z0-9]/gi, "_") + ".mjs")
  await build({ entryPoints: [path.join(root, entry)], bundle: true, platform: "node", format: "esm", outfile, logLevel: "error" })
  return await import(pathToFileURL(outfile).href)
}

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), "phase2-wsl-"))
  wsl = await bundle("src/server/wsl.ts")
  proc = await bundle("src/server/process.ts")
  features = await bundle("src/server/features.ts")
})

after(async () => {
  await stop()
  await rm(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
})

test("wsl --list output decodes from UTF-16LE and from UTF-8-mangled text", () => {
  const raw = Buffer.from("Ubuntu-24.04" + CR + LF + "Debian" + CR + LF, "utf16le")
  assert.deepEqual(wsl.decodeWslList(raw), ["Ubuntu-24.04", "Debian"])
  const mangled = ["U", "b", "u", "n", "t", "u"].join(NUL) + CR + NUL + LF + NUL
  assert.deepEqual(wsl.decodeWslList(mangled), ["Ubuntu"])
  assert.deepEqual(wsl.decodeWslList(""), [])
})

test("path mapping is pure and symmetric", () => {
  assert.equal(wsl.toWindowsPath("/mnt/c/work/x"), ["C:", "work", "x"].join(BS))
  assert.equal(wsl.toWslPath(["C:", "work", "x"].join(BS)), "/mnt/c/work/x")
  assert.equal(wsl.toWindowsPath("/usr/bin/node"), null)
  assert.equal(wsl.toWslPath("/usr/bin/node"), null)
  assert.equal(wsl.toWindowsPath("/mnt/c"), ["C:", ""].join(BS))
})

test("a /mnt landing is rejected as a false positive", () => {
  assert.equal(wsl.isMntLanding("/mnt/c/tools/qodercli"), true)
  assert.equal(wsl.isMntLanding("/mnt/d"), true)
  assert.equal(wsl.isMntLanding("/root/.nvm/versions/node/v26.15.0/bin/node"), false)
  assert.equal(wsl.isMntLanding("/usr/local/bin/opencode"), false)
})

test("host env strips Qoder paths and inner env is whitelisted", () => {
  const host = wsl.buildWslHostEnv({
    QODER_CONFIG_DIR: "a",
    QODER_PLUGIN_ROOT: "b",
    QODER_NODE_RUNTIME: "c",
    PATH: "keep",
    SECRET_TOKEN: "drop",
  })
  assert.deepEqual(Object.keys(host).sort(), ["PATH", "SECRET_TOKEN"].sort())
  const inner = wsl.buildWslInnerEnvArgs("/usr/bin:/bin", { HOME: "/root", TERM: "dumb", SECRET_TOKEN: "no" })
  assert.deepEqual(inner, ["PATH=/usr/bin:/bin", "HOME=/root", "TERM=dumb"])
})

test("wsl argv is shell-free and rejects unsafe names", () => {
  assert.deepEqual(wsl.buildWslArgs("Ubuntu-24.04", "/usr/bin/node", ["--version"], "/usr/bin:/bin", { HOME: "/root" }), [
    "-d",
    "Ubuntu-24.04",
    "--",
    "env",
    "PATH=/usr/bin:/bin",
    "HOME=/root",
    "/usr/bin/node",
    "--version",
  ])
  assert.throws(() => wsl.assertDistroName("bad name; rm -rf /"), /非法 WSL 发行版名称/)
  assert.throws(() => wsl.assertCommandName("../../etc/passwd"), /非法 WSL 可执行文件名/)
})

test("the WSL bridge switch ships disabled by default", () => {
  delete process.env.CLI_TEAM_WSL_CLI_BRIDGE
  assert.equal(features.featureEnabled("wslCliBridge"), false)
  process.env.CLI_TEAM_WSL_CLI_BRIDGE = "1"
  assert.equal(features.featureEnabled("wslCliBridge"), true)
  delete process.env.CLI_TEAM_WSL_CLI_BRIDGE
})

test("only absolute POSIX commands are treated as distro-local", () => {
  assert.equal(proc.isWslCommand("/root/.nvm/versions/node/v26.15.0/bin/node", "win32"), true)
  assert.equal(proc.isWslCommand("/root/.nvm/versions/node/v26.15.0/bin/node", "linux"), false)
  assert.equal(proc.isWslCommand("/root/.nvm/versions/node/v26.15.0/bin/node", "darwin"), false)
  assert.equal(proc.isWslCommand("node", "win32"), false)
  assert.equal(proc.isWslCommand("C:" + BS + "Windows" + BS + "System32" + BS + "wsl.exe", "win32"), false)
})

test("a distro-local command is refused while the bridge switch is off", { skip: process.platform !== "win32" }, async () => {
  delete process.env.CLI_TEAM_WSL_CLI_BRIDGE
  await assert.rejects(() => proc.resolveSpawnSpec("/usr/bin/node", ["--version"]), /需开启「WSL CLI 桥接」开关/)
})

test("a host command still resolves through the normal shell-free path", async () => {
  const spec = await proc.resolveSpawnSpec("node", ["--version"])
  assert.ok(spec.file.length > 0)
  assert.deepEqual(spec.args, ["--version"])
})

test("a distro-local CLI can never be handed a host worktree", () => {
  const isWin = process.platform === "win32"
  assert.equal(proc.wslWorktreeBlocked("/usr/bin/node"), isWin)
  assert.equal(proc.wslWorktreeBlocked("/root/.nvm/versions/node/v26.15.0/bin/node"), isWin)
  assert.equal(proc.wslWorktreeBlocked("node"), false)
  assert.equal(proc.wslWorktreeBlocked(undefined), false)
})

test("WSL cwd rejects host paths, /mnt mounts and traversal before probing", async () => {
  const host = ["C:", "work", "project"].join(BS)
  await assert.rejects(wsl.validateWslCwd(host, [], async () => {}), /\/mnt\/c\/work\/project/)
  await assert.rejects(wsl.validateWslCwd("/mnt/c/work/project", [], async () => {}), /C:/)
  await assert.rejects(wsl.validateWslCwd("relative/work", [], async () => {}), /绝对路径/)
  await assert.rejects(wsl.validateWslCwd("/work/../outside", [], async () => {}), /绝对路径/)
  let probed = ""
  assert.equal(await wsl.validateWslCwd("/work/project", [], async (cwd) => { probed = cwd }), "/work/project")
  assert.equal(probed, "/work/project")
  await assert.rejects(wsl.validateWslCwd("/missing", [], async () => { throw new Error("cwd 不存在") }), /cwd 不存在/)
})

test("WSL cwd honors distro-local roots and ignores host roots", async () => {
  await assert.rejects(wsl.validateWslCwd("/outside", ["/work"], async () => {}), /超出请求/)
  assert.equal(await wsl.validateWslCwd("/work/project", ["/work"], async () => {}), "/work/project")
  assert.equal(await wsl.validateWslCwd("/work/project", [hostPathForTest()], async () => {}), "/work/project")
})

function hostPathForTest() {
  return ["D:", "workspace"].join(BS)
}

test("WSL task argv carries --cd and a unique cleanup marker without a shell", () => {
  const argv = wsl.buildWslArgs("Ubuntu-24.04", "/usr/bin/node", ["--version"], "/usr/bin:/bin", { HOME: "/root" }, "/work/project", "marker-123")
  assert.deepEqual(argv, [
    "-d", "Ubuntu-24.04", "--cd", "/work/project", "--", "env", "PATH=/usr/bin:/bin",
    "CLI_TEAM_WSL_TASK=marker-123", "HOME=/root", "/usr/bin/node", "--version",
  ])
  assert.ok(!argv.includes("sh") && !argv.includes("-c"))
})

test("WSL orphan cleanup is scoped by distro and exact env marker", () => {
  const child = {
    spawnfile: ["C:", "Windows", "System32", "wsl.exe"].join(BS),
    spawnargs: ["wsl.exe", "-d", "Ubuntu-24.04", "--", "env", "CLI_TEAM_WSL_TASK=marker-123", "/usr/bin/node"],
  }
  assert.deepEqual(proc.wslCleanupTarget(child), { distro: "Ubuntu-24.04", marker: "marker-123" })
  assert.equal(proc.wslCleanupTarget({ spawnfile: "node.exe", spawnargs: [] }), null)
  assert.equal(proc.wslCleanupTarget({ spawnfile: "wsl.exe", spawnargs: ["-d", "Ubuntu-24.04"] }), null)
  assert.deepEqual(proc.wslCleanupArgv("Ubuntu-24.04", "marker-123", ["123", "456"]), [
    "-d", "Ubuntu-24.04", "--", "/usr/bin/kill", "-KILL", "123", "456",
  ])
  const find = proc.wslCleanupArgv("Ubuntu-24.04", "marker-123")
  assert.ok(find.includes("/proc") && find.includes("environ") && find.includes("-exec") && find.includes("CLI_TEAM_WSL_TASK=marker-123"))
  assert.ok(!find.includes("sh") && !find.includes("-c"))
})

test("find -L is passed before the scan roots so shim CLIs are discovered", () => {
  const argv = wsl.wslFindBinaryArgs("qodercli", ["/usr/local/bin", "/root/.local/bin"])
  assert.deepEqual(argv, [
    "-L", "/usr/local/bin", "/root/.local/bin",
    "-maxdepth", "1", "-type", "f", "-name", "qodercli", "-perm", "-u+x", "-print",
  ])
  assert.equal(argv[0], "-L")
  for (const name of ["qodercli", "codebuddy", "doubao", "opencode"]) {
    assert.ok(wsl.wslFindBinaryArgs(name, ["/usr/bin"]).includes(name))
  }
  assert.throws(() => wsl.wslFindBinaryArgs("../../etc/passwd", ["/usr/bin"]), /非法 WSL 可执行文件名/)
})

test("provider custom.executable wins over the legacy executable for WSL decisions", async () => {
  const effectiveExecutable = (provider) => provider.custom?.executable?.trim() || provider.executable
  assert.equal(effectiveExecutable({ executable: "qodercli", custom: { executable: " /usr/local/bin/qodercli " } }), "/usr/local/bin/qodercli")
  assert.equal(effectiveExecutable({ executable: "/usr/bin/node", custom: { executable: "   " } }), "/usr/bin/node")
  const isWin = process.platform === "win32"
  assert.equal(proc.wslWorktreeBlocked(effectiveExecutable({ executable: "/usr/bin/node", custom: { executable: "  " } })), isWin)
  assert.equal(proc.wslWorktreeBlocked(effectiveExecutable({ executable: "node", custom: { executable: "" } })), false)
  assert.equal(proc.wslWorktreeBlocked(effectiveExecutable({ executable: "qodercli", custom: { executable: " /usr/bin/node " } })), isWin)

  const tasksSource = [
    await readFile(path.join(root, "src/server/tasks.ts"), "utf8"),
    await readFile(path.join(root, "src/server/task-worktree.ts"), "utf8"),
  ].join("\n")
  assert.doesNotMatch(tasksSource, /provider\??\.executable\?\.startsWith/)
  const uses = tasksSource.match(/provider\??\.custom\?\.executable\?\.trim\(\) \|\| provider\??\.executable/g) ?? []
  assert.ok(uses.length >= 2, "all provider gating sites must resolve custom.executable first")
})

test("cleanupWslTask is exported and never throws for non-WSL or missing wsl.exe children", async () => {
  assert.equal(typeof proc.cleanupWslTask, "function")
  await proc.cleanupWslTask({ spawnfile: "node.exe", spawnargs: [] })
  await proc.cleanupWslTask({
    spawnfile: path.join(tmpRoot, "missing-wsl.exe"),
    spawnargs: ["wsl.exe", "-d", "Ubuntu-24.04", "--", "env", "CLI_TEAM_WSL_TASK=marker-123", "/usr/bin/node"],
  })
})

test("TeamConfig.wsl drives runtime switch when env var is unset, while env overrides", () => {
  delete process.env.CLI_TEAM_WSL_CLI_BRIDGE
  delete process.env.CLI_TEAM_WSL_DISTRO
  features.setWslRuntimeConfig({ enabled: true, distro: "Ubuntu-24.04" })
  assert.equal(features.featureEnabled("wslCliBridge"), true)
  assert.equal(features.getWslDistroConfig(), "Ubuntu-24.04")

  process.env.CLI_TEAM_WSL_CLI_BRIDGE = "0"
  process.env.CLI_TEAM_WSL_DISTRO = "Debian"
  assert.equal(features.featureEnabled("wslCliBridge"), false)
  assert.equal(features.getWslDistroConfig(), "Debian")

  delete process.env.CLI_TEAM_WSL_CLI_BRIDGE
  delete process.env.CLI_TEAM_WSL_DISTRO
  features.setWslRuntimeConfig({ enabled: false, distro: "" })
  assert.equal(features.featureEnabled("wslCliBridge"), false)
  assert.equal(features.getWslDistroConfig(), "")
})

test("discoverWslCommand accepts direct multi-segment paths and health does not misreport wsl.exe missing", async () => {
  const wslSrc = await readFile(path.join(root, "src/server/wsl.ts"), "utf8")
  const healthSrc = await readFile(path.join(root, "src/server/health.ts"), "utf8")
  const procSrc = await readFile(path.join(root, "src/server/process.ts"), "utf8")
  assert.match(wslSrc, /discoverWslCommand\(distro:\s*string,\s*commandOrPath:\s*string\)/)
  assert.match(wslSrc, /"\/usr\/bin\/test",\s*"-x"/)
  assert.match(healthSrc, /discoverWslCommand\(distro,\s*executable\)/)
  assert.match(healthSrc, /detectionNote:\s*exe && distro \?/)
  assert.match(procSrc, /discoverWslCommand\(distro,\s*command\)/)
})

test("strict Windows/WSL isolation in auto-selection and tool dispatch", async () => {
  const schedulerSrc = await readFile(path.join(root, "src/server/task-scheduler.ts"), "utf8")
  const toolsSrc = [
    await readFile(path.join(root, "src/server/tools.ts"), "utf8"),
    await readFile(path.join(root, "src/server/tools/dispatch.ts"), "utf8"),
  ].join("\n")
  assert.match(schedulerSrc, /chooseAutoProvider\(providers:\s*Record<string,\s*ProviderConfig>,\s*tasks:\s*TeamTask\[\],\s*wantWsl = false\)/)
  assert.match(toolsSrc, /Windows CLI（.*）与 WSL 已彻底隔离/)
})
