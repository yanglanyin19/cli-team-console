import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

// Bundle the real module into a throwaway directory; the policy module is pure
// so it can be exercised without touching dist/ or the filesystem.
async function loadPolicy(t) {
  const { build } = await import("esbuild")
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-agy-policy-"))
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }))
  const outfile = path.join(temp, "antigravity-policy.mjs")
  await build({
    entryPoints: [path.join(root, "src/server/antigravity-policy.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
  })
  return import(pathToFileURL(outfile).href)
}

test("win32 build 19045 disables the native sandbox and downgrades scoped edit", async (t) => {
  const policy = await loadPolicy(t)

  const capability = policy.detectSandboxCapability("win32", "10.0.19045")
  assert.equal(capability.available, false)
  assert.equal(capability.platform, "win32")
  assert.match(capability.reason, /Build 19045/)

  const settings = policy.buildSessionSettings({
    platform: "win32",
    profile: "scoped",
    mode: "edit",
    sandboxAvailable: false,
    taskCwd: "C:\\repo",
    homeDir: "C:\\Users\\hapicomputer",
  })
  assert.equal(settings.mode, "accept-edits")
  assert.equal(settings.sandbox, false)
  assert.equal(settings.settings.agentMode, "accept-edits")
  assert.equal(settings.settings.toolPermission, "request-review")
  assert.ok(settings.settings.permissions.allow.length > 0)
  assert.ok(settings.settings.permissions.allow.every((rule) => rule.startsWith("command(regex:")))
  assert.ok(settings.settings.permissions.deny.includes("read_file(/Users/hapicomputer/.ssh)"))
  assert.ok(settings.settings.permissions.deny.every((rule) => !rule.includes("unsandboxed(")))
})

test("darwin edit runs sandboxed in auto mode with POSIX allow rules", async (t) => {
  const policy = await loadPolicy(t)

  assert.deepEqual(policy.detectSandboxCapability("darwin", ""), {
    available: true,
    platform: "darwin",
    reason: "macOS sandbox-exec available",
  })

  const settings = policy.buildSessionSettings({
    platform: "darwin",
    profile: "scoped",
    mode: "edit",
    sandboxAvailable: true,
    taskCwd: "/repo",
    homeDir: "/Users/me",
  })
  assert.equal(settings.mode, "auto")
  assert.equal(settings.sandbox, true)
  assert.equal(settings.settings.agentMode, "auto")
  assert.ok(settings.settings.permissions.allow.length > 0)
  assert.ok(settings.settings.permissions.allow.every((rule) => !rule.includes("regex:")))
})

test("read mode is plan-only and strict read allows nothing", async (t) => {
  const policy = await loadPolicy(t)

  const read = policy.buildSessionSettings({
    platform: "linux",
    profile: "scoped",
    mode: "read",
    sandboxAvailable: "probe",
    taskCwd: "/repo",
    homeDir: "/home/me",
  })
  assert.equal(read.mode, "plan")
  assert.equal(read.sandbox, false)
  assert.equal(read.settings.agentMode, "plan")
  assert.ok(read.settings.permissions.deny.includes("write_file(*)"))
  assert.ok(!read.settings.permissions.deny.includes("command(*)"))
  assert.ok(read.settings.permissions.allow.length > 0)

  const strict = policy.buildSessionSettings({
    platform: "linux",
    profile: "strict",
    mode: "read",
    sandboxAvailable: "probe",
    taskCwd: "/repo",
    homeDir: "/home/me",
  })
  assert.deepEqual(strict.settings.permissions.allow, [])
  assert.ok(strict.settings.permissions.deny.includes("command(*)"))
})

test("normalizeRulePath converts Windows paths and keeps POSIX untouched", async (t) => {
  const policy = await loadPolicy(t)

  assert.equal(policy.normalizeRulePath("C:\\Users\\x", "win32"), "/Users/x")
  assert.equal(policy.normalizeRulePath("C:/Users/x"), "/Users/x")
  assert.equal(policy.normalizeRulePath("/home/user", "linux"), "/home/user")
})

test("validateExtraAllowCommands rejects wildcards, danger, unsandboxed, long rules and overflow", async (t) => {
  const policy = await loadPolicy(t)

  const longRule = "command(" + "a".repeat(192) + ")"
  assert.equal(longRule.length, 201)

  const negatives = [
    "command(*)",
    "command(git push)",
    "command(rm -rf /)",
    "unsandboxed(x)",
    "read_file(~/.ssh)",
    longRule,
  ]
  const rejected = policy.validateExtraAllowCommands(negatives)
  assert.deepEqual(rejected.accepted, [])
  assert.deepEqual(rejected.rejected.map((entry) => entry.index), [1, 2, 3, 4, 5, 6])
  assert.deepEqual(rejected.rejected.map((entry) => entry.rule), negatives)
  assert.equal(rejected.rejected[0].reason, "不允许全局通配")
  assert.equal(rejected.rejected[3].reason, "unsandboxed 仅企业版可用")
  assert.equal(rejected.rejected[5].reason, "规则过长（上限 200 字符）")

  const many = Array.from({ length: 33 }, (_, index) => `command(echo ${index})`)
  const overflow = policy.validateExtraAllowCommands(many)
  assert.equal(overflow.accepted.length, 32)
  assert.equal(overflow.overflowFrom, 33)
  assert.ok(overflow.rejected.some((entry) => entry.index === 33))
})

test("every platform/profile/mode keeps all builtin deny rules", async (t) => {
  const policy = await loadPolicy(t)

  const home = { win32: "C:\\Users\\me", linux: "/home/me", darwin: "/Users/me" }
  const cwd = { win32: "C:\\repo", linux: "/repo", darwin: "/repo" }
  for (const platform of ["win32", "linux", "darwin"]) {
    const expected = policy.builtinDenyRules(platform, { homeDir: home[platform], taskCwd: cwd[platform] })
    for (const profile of ["strict", "scoped", "unrestricted"]) {
      for (const mode of ["read", "edit"]) {
        for (const sandboxAvailable of [true, false, "probe"]) {
          const settings = policy.buildSessionSettings({
            platform,
            profile,
            mode,
            sandboxAvailable,
            taskCwd: cwd[platform],
            homeDir: home[platform],
          })
          for (const rule of expected) {
            assert.ok(
              settings.settings.permissions.deny.includes(rule),
              `${platform}/${profile}/${mode}/${sandboxAvailable} missing ${rule}`,
            )
          }
        }
      }
    }
  }
})

test("meeting sessions are plan-only with exactly five deny wildcards", async (t) => {
  const policy = await loadPolicy(t)

  const raw = policy.buildMeetingSessionSettings()
  assert.ok(raw.length <= 512)
  const parsed = JSON.parse(raw)
  assert.deepEqual(parsed.permissions.allow, [])
  assert.deepEqual(parsed.permissions.ask, undefined)
  assert.deepEqual(
    [...parsed.permissions.deny].sort(),
    ["command(*)", "execute_url(*)", "mcp(*)", "read_url(*)", "write_file(*)"].sort(),
  )
})

test("unrestricted gate follows the documented order", async (t) => {
  const policy = await loadPolicy(t)

  const now = Date.parse("2026-12-06T00:00:00.000Z")
  const base = {
    profile: "unrestricted",
    confirmedAt: new Date(now - 60_000).toISOString(),
    now,
    mode: "edit",
    worktreePath: "/data/worktrees/t1",
    cwd: "/data/worktrees/t1",
    scopedHeadlessEnabled: true,
  }

  assert.deepEqual(policy.resolveUnrestricted({ ...base, scopedHeadlessEnabled: false }), {
    allowed: false,
    reasonCode: "unrestricted_switch_off",
  })
  assert.deepEqual(policy.resolveUnrestricted({ ...base, mode: "read" }), {
    allowed: false,
    reasonCode: "unrestricted_read_forbidden",
  })
  assert.deepEqual(policy.resolveUnrestricted({ ...base, worktreePath: undefined }), {
    allowed: false,
    reasonCode: "unrestricted_requires_worktree",
  })
  assert.deepEqual(policy.resolveUnrestricted({ ...base, worktreePath: "/data/other" }), {
    allowed: false,
    reasonCode: "unrestricted_requires_worktree",
  })
  assert.deepEqual(policy.resolveUnrestricted({ ...base, confirmedAt: undefined }), {
    allowed: false,
    reasonCode: "unrestricted_not_confirmed",
  })
  assert.deepEqual(
    policy.resolveUnrestricted({ ...base, confirmedAt: new Date(now - 25 * 3600 * 1000).toISOString() }),
    { allowed: false, reasonCode: "unrestricted_not_confirmed" },
  )
  assert.deepEqual(policy.resolveUnrestricted(base), { allowed: true })
  assert.deepEqual(policy.resolveUnrestricted({ ...base, profile: "scoped" }), { allowed: false })

  // The effective cwd (worktree tasks run in the worktree) may equal the
  // worktree path or live inside it; anywhere else is rejected.
  assert.deepEqual(
    policy.resolveUnrestricted({ ...base, worktreePath: "/data/worktrees/t2", cwd: "/data/worktrees/t2" }),
    { allowed: true },
  )
  assert.deepEqual(
    policy.resolveUnrestricted({ ...base, worktreePath: "/data/worktrees/t1", cwd: "/data/worktrees/t1/sub" }),
    { allowed: true },
  )
  assert.deepEqual(
    policy.resolveUnrestricted({ ...base, worktreePath: "/data/worktrees/t1", cwd: "/repo/root" }),
    { allowed: false, reasonCode: "unrestricted_requires_worktree" },
  )
  assert.deepEqual(
    policy.resolveUnrestricted({
      ...base,
      worktreePath: "C:\\data\\worktrees\\t1",
      cwd: "C:\\data\\worktrees\\T1\\Sub",
    }),
    { allowed: true },
  )
})

test("global rules snippet is deterministic and guards destructive actions", async (t) => {
  const policy = await loadPolicy(t)

  const at = "2026-12-06T00:00:00.000Z"
  const snippet = policy.buildGlobalRulesSnippet("win32", false, at)
  const parsed = JSON.parse(snippet.json)
  assert.ok(Array.isArray(parsed.permissions.allow))
  assert.deepEqual(parsed.permissions.ask, [])
  assert.ok(snippet.allow.length > 0 && snippet.allow.every((rule) => rule.startsWith("command(regex:")))
  assert.ok(snippet.allow.every((rule) => !rule.includes("(*)")))

  const denyText = snippet.deny.join("\n")
  for (const token of ["git (commit|push|merge", "reset --hard", "sudo", "Remove-Item"]) {
    assert.ok(denyText.includes(token), `win32 deny missing ${token}`)
  }
  assert.ok(snippet.deny.some((rule) => rule.includes(".ssh")))
  assert.ok(snippet.deny.some((rule) => rule.includes(".env")))
  assert.ok(snippet.deny.every((rule) => !rule.includes("(*)")))

  // `rm -rf` is a POSIX baseline guardrail; Windows uses Remove-Item/del/rd.
  const posixDeny = policy.buildGlobalRulesSnippet("linux", false, at).deny.join("\n")
  assert.ok(posixDeny.includes("rm\\s+-[a-zA-Z]*r"))

  assert.equal(snippet.generatedAt, at)
  const again = policy.buildGlobalRulesSnippet("win32", false, at)
  assert.equal(snippet.json, again.json)
  assert.equal(snippet.markdown, again.markdown)
})
