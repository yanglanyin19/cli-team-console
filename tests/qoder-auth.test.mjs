import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build, stop } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
let tmpDir
let qoderMod
let healthMod
let envMod

async function bundle(entry, name) {
  const out = path.join(tmpDir, `${name}.mjs`)
  const res = await build({
    entryPoints: [path.join(root, entry)],
    outfile: out,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    write: false,
  })
  await writeFile(out, res.outputFiles[0].contents)
  return import(pathToFileURL(out).href)
}

before(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), "ctc-qoder-auth-"))
  qoderMod = await bundle("src/providers/qoder/index.ts", "qoder")
  healthMod = await bundle("src/server/health.ts", "health")
  envMod = await bundle("src/server/cli-env.ts", "cli-env")
})

after(async () => {
  await stop()
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
})

test("qoderEntry declares status auth probe command", () => {
  assert.deepEqual(qoderMod.qoderEntry.commands.auth, ["status"])
})

test("qoder parseAuth sanitizes username/email/avatar and detects logged_in and logged_out", () => {
  const provider = {
    id: "qoder",
    name: "Qoder CLI",
    executable: "qodercli",
    enabled: true,
    model: "",
    color: "#27bd51",
    installUrl: "https://docs.qoder.com/zh/cli/installation",
    homepageUrl: "https://qoder.com/cli",
    updateUrl: "https://docs.qoder.com/zh/cli/installation",
    commands: { version: ["--version"], auth: ["status"], update: ["qodercli", "update"] },
  }
  const okStatus = [
    "Version: 1.1.111",
    "Username: alice_secret",
    "Email: alice@example.com",
    "Avatar: https://qoder.com/users/uuid/avatars",
    "User Type: personal_standard",
    "Login Method: browser",
    "Auth Source: local",
  ].join("\n")

  const loggedIn = healthMod.parseAuth(provider, okStatus, "", 0)
  assert.equal(loggedIn.auth, "logged_in")
  assert.match(loggedIn.detail, /来源:\s*local/)
  assert.match(loggedIn.detail, /方式:\s*browser/)
  assert.doesNotMatch(loggedIn.detail, /alice|example\.com|avatars/)

  const expired = healthMod.parseAuth(provider, "", "Error: token expired, please login", 1)
  assert.equal(expired.auth, "logged_out")

  const authNone = healthMod.parseAuth(provider, "Auth Source: none\nLogin Method: none", "", 0)
  assert.equal(authNone.auth, "logged_out")

  const env = envMod.providerSpawnEnv("qoder", {
    PATH: "C:\\Windows",
    QODER_CONFIG_DIR: "C:\\Users\\test\\.qoder-cn",
    QODER_SDK_AUTH_PAYLOAD_FILE: "C:\\secret",
    QODERCLI_RUNTIME_PACKAGING: "desktop",
  })
  assert.equal(env.QODER_CONFIG_DIR, undefined)
  assert.equal(env.QODER_SDK_AUTH_PAYLOAD_FILE, undefined)
  assert.equal(env.QODERCLI_RUNTIME_PACKAGING, undefined)
  assert.equal(env.PATH, "C:\\Windows")
})

test("commandArgv strips duplicated self executable for update commands without breaking standalone or single-arg commands", () => {
  const mk = (id, executable, customExe) => ({
    id,
    name: id,
    executable,
    enabled: true,
    model: "",
    color: "#000000",
    installUrl: "",
    homepageUrl: "",
    updateUrl: "",
    commands: { version: ["--version"], auth: ["status"], update: [executable, "update"] },
    ...(customExe ? { custom: { executable: customExe } } : {}),
  })
  assert.deepEqual(healthMod.commandArgv(mk("qoder", "qodercli"), ["qodercli", "update"]), {
    command: "qodercli",
    args: ["update"],
  })
  assert.deepEqual(healthMod.commandArgv(mk("qoder", "qodercli", "C:\\tools\\qodercli.exe"), ["qodercli", "update"]), {
    command: "C:\\tools\\qodercli.exe",
    args: ["update"],
  })
  assert.deepEqual(healthMod.commandArgv(mk("claude", "claude"), ["claude", "update"]), {
    command: "claude",
    args: ["update"],
  })
  assert.deepEqual(healthMod.commandArgv(mk("opencode", "opencode"), ["opencode", "upgrade"]), {
    command: "opencode",
    args: ["upgrade"],
  })
  assert.deepEqual(healthMod.commandArgv(mk("agy", "agy"), ["agy", "update"]), {
    command: "agy",
    args: ["update"],
  })
  assert.deepEqual(healthMod.commandArgv(mk("qoder", "qodercli"), ["npm", "view", "@qoder-ai/qodercli", "version"]), {
    command: "npm",
    args: ["view", "@qoder-ai/qodercli", "version"],
  })
  assert.deepEqual(healthMod.commandArgv(mk("qoder", "qodercli"), ["status"]), {
    command: "qodercli",
    args: ["status"],
  })
  assert.deepEqual(healthMod.commandArgv(mk("qoder", "qodercli"), ["--version"]), {
    command: "qodercli",
    args: ["--version"],
  })
})

test("checkAllUpdates calls team_provider_probe instead of deprecated team_provider_check_updates", async () => {
  const { readFile } = await import("node:fs/promises")
  const appSource = await readFile(path.join(root, "src", "ui", "app.ts"), "utf8")
  const match = appSource.match(/async checkAllUpdates\([\s\S]*?\n  \}/)
  assert.ok(match, "checkAllUpdates method should exist in src/ui/app.ts")
  assert.match(match[0], /"team_provider_probe"/)
  assert.doesNotMatch(match[0], /"team_provider_check_updates"/)
})

test("buildNpmNoUserconfigRetryArgs retries once on illegal HTTP header errors without touching valid runs", () => {
  const args = ["install", "-g", "@bytedance/doubao-cli@latest", "--registry=https://registry.npmjs.org/"]
  const err = "npm error Bearer placeholder is not a legal HTTP header value"
  assert.deepEqual(healthMod.buildNpmNoUserconfigRetryArgs("npm", args, err, "win32"), [
    ...args,
    "--userconfig=NUL",
  ])
  assert.deepEqual(healthMod.buildNpmNoUserconfigRetryArgs("C:\\Program Files\\nodejs\\npm.cmd", args, err, "linux"), [
    ...args,
    "--userconfig=/dev/null",
  ])
  // Must not loop once --userconfig is already present.
  assert.equal(healthMod.buildNpmNoUserconfigRetryArgs("npm", [...args, "--userconfig=NUL"], err, "win32"), null)
  // Must not trigger for unrelated commands or errors.
  assert.equal(healthMod.buildNpmNoUserconfigRetryArgs("qodercli", ["update"], err, "win32"), null)
  assert.equal(healthMod.buildNpmNoUserconfigRetryArgs("npm", args, "E404 Not Found", "win32"), null)
})
