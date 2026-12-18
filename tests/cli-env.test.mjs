import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build, stop } from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

let tmpDir
let providerSpawnEnv

before(async () => {
  tmpDir = await mkdtemp(path.join(tmpdir(), "ctc-cli-env-"))
  const outfile = path.join(tmpDir, "cli-env.mjs")
  await build({
    entryPoints: [path.join(root, "src", "server", "cli-env.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    sourcemap: false,
  })
  ;({ providerSpawnEnv } = await import(pathToFileURL(outfile).href))
})

after(async () => {
  await stop()
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
})

const QODER_HOST_KEYS = [
  "QODER_AGENT_SDK_DAEMON",
  "QODER_AGENT_SDK_ENTRYPOINT",
  "QODER_AGENT_SDK_VERSION",
  "QODER_AGENT_SDK_WORKER_RUNTIME",
  "QODER_SDK_AUTH_PAYLOAD_FILE",
  "QODER_SDK_CUSTOM_BASE_URL_BYOK",
  "QODERCLI_RUNTIME_PACKAGING",
  "QODER_CONFIG_DIR",
]

function baseEnv() {
  return {
    PATH: "C:\\Windows\\System32",
    HOME: "C:\\Users\\test",
    TEMP: "C:\\temp",
    TMP: "C:\\temp",
    LANG: "zh_CN.UTF-8",
    TERM: "xterm-256color",
    HTTP_PROXY: "http://proxy.invalid:8080",
    HTTPS_PROXY: "http://proxy.invalid:8080",
    NO_PROXY: "localhost",
    ALL_PROXY: "http://proxy.invalid:8080",
    SystemRoot: "C:\\Windows",
    ComSpec: "C:\\Windows\\System32\\cmd.exe",
    USERPROFILE: "C:\\Users\\test",
    APPDATA: "C:\\Users\\test\\AppData\\Roaming",
    LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local",
    CLI_TEAM_TEST_KEEP: "keep-me",
    QODER_AGENT_SDK_FUTURE: "remove-by-prefix",
    QODER_SDK_FUTURE: "remove-by-prefix",
    ...Object.fromEntries(QODER_HOST_KEYS.map((key) => [key, "host-injected"])),
  }
}

test("qoder spawn env removes host SDK/worker vars and desktop config dir", () => {
  const env = providerSpawnEnv("qoder", baseEnv())
  for (const key of QODER_HOST_KEYS) {
    assert.equal(key in env, false, `${key} must be removed for qoder`)
  }
  assert.equal("QODER_AGENT_SDK_FUTURE" in env, false, "QODER_AGENT_SDK_ prefix must be removed")
  assert.equal("QODER_SDK_FUTURE" in env, false, "QODER_SDK_ prefix must be removed")
  for (const key of [
    "PATH",
    "HOME",
    "TEMP",
    "TMP",
    "LANG",
    "TERM",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "ALL_PROXY",
    "SystemRoot",
    "ComSpec",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "CLI_TEAM_TEST_KEEP",
  ]) {
    assert.equal(env[key], baseEnv()[key], `${key} must be preserved for qoder`)
  }
})

test("qoder spawn env does not mutate the caller's base env", () => {
  const base = baseEnv()
  providerSpawnEnv("qoder", base)
  for (const key of [...QODER_HOST_KEYS, "QODER_AGENT_SDK_FUTURE", "QODER_SDK_FUTURE", "PATH"]) {
    assert.ok(key in base, `${key} must remain in the caller object`)
  }
  assert.equal(base.QODER_CONFIG_DIR, "host-injected")
})

test("qoder spawn env matches host-injected keys case-insensitively", () => {
  const env = providerSpawnEnv("qoder", {
    PATH: "p",
    qoder_config_dir: "x",
    qoder_agent_sdk_future: "y",
    qoder_sdk_future: "z",
    QoderCli_Runtime_Packaging: "w",
    KEEP: "k",
  })
  assert.deepEqual(env, { PATH: "p", KEEP: "k" }, "lowercase/mixed-case qoder host vars must be removed too")
})

test("V22: non-qoder providers also strip QODER_* host vars case-insensitively", () => {
  const base = { ...baseEnv(), qoder_config_dir: "low", QoderCli_Runtime_Packaging: "mix", PATH: "p" }
  const env = providerSpawnEnv("opencode", base)
  for (const key of [...QODER_HOST_KEYS, "QODER_AGENT_SDK_FUTURE", "QODER_SDK_FUTURE"]) {
    assert.equal(key in env, false, `${key} must be removed for opencode`)
  }
  assert.equal("qoder_config_dir" in env, false)
  assert.equal("QoderCli_Runtime_Packaging" in env, false)
  assert.equal(env.PATH, "p")
  assert.equal(env.CLI_TEAM_TEST_KEEP, "keep-me")
  assert.notStrictEqual(env, base, "the returned env must be a copy")
})

test("unknown providers also strip QODER_* host vars", () => {
  const base = { PATH: "p", QODER_CONFIG_DIR: "host", CLI_TEAM_TEST_KEEP: "k" }
  const env = providerSpawnEnv("custom-cli", base)
  assert.deepEqual(env, { PATH: "p", CLI_TEAM_TEST_KEEP: "k" })
})