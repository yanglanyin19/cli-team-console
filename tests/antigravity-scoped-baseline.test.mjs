/**
 * 0.14 Step 1 / 任务 1C：Antigravity `scoped` 工作区全能基线回归。
 *
 * antigravity-policy.ts 在 dist 里被内联进 server 包，没有独立产物；
 * 这里用 TypeScript 的 transpileModule 内存转译源文件后再动态 import，
 * 保证测试跑的就是当前源码，而不会悄悄对着旧构建产物回归。
 */
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const sourcePath = path.join(root, "src/shared/antigravity-policy.ts")
const source = readFileSync(sourcePath, "utf8")

const transpiled = ts.transpileModule(source, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ES2022,
    isolatedModules: true,
  },
  fileName: "antigravity-policy.ts",
}).outputText

const policy = await import(
  `data:text/javascript;base64,${Buffer.from(transpiled, "utf8").toString("base64")}`
)

const HOME = "C:/Users/dev"
const TASK_CWD = "C:/work/ws"
const pathContext = { homeDir: HOME, taskCwd: TASK_CWD }

/** 把 `command(regex:...)` / `command(x)` 规则还原成可执行匹配，模拟 CLI 的整条命令匹配。 */
function matchesCommand(rule, command) {
  const regexRule = /^command\(regex:(.+)\)$/s.exec(rule)
  if (regexRule) return new RegExp(`^(?:${regexRule[1]})$`).test(command)
  const literalRule = /^command\((.+)\)$/.exec(rule)
  if (!literalRule) return false
  return command === literalRule[1] || command.startsWith(`${literalRule[1]} `)
}

function allowsCommand(allowRules, command) {
  return allowRules.some((rule) => matchesCommand(rule, command))
}

/**
 * deny 规则按前缀语义匹配：只要命令开头命中高危模式就算拒绝，
 * 与 allow 必须整条命中相反，这里刻意放宽以免把红线测松。
 */
function matchesDenyRule(rule, command) {
  const regexRule = /^command\(regex:(.+)\)$/s.exec(rule)
  if (regexRule) return new RegExp(`^(?:${regexRule[1]})`).test(command)
  const literalRule = /^command\((.+)\)$/.exec(rule)
  if (!literalRule) return false
  return command === literalRule[1] || command.startsWith(`${literalRule[1]} `)
}

function deniedBy(denyRules, command) {
  return denyRules.some((rule) => matchesDenyRule(rule, command))
}

// ---- 1. scoped + edit：工作区开发命令开箱即用 ----

test("scoped + edit 放行工作区常规开发命令（POSIX 新增白名单）", () => {
  const allow = policy.safeAllowRules("linux", "scoped", "edit")
  assert.ok(allow.length > 0)
  for (const rule of [
    "command(mkdir)",
    "command(cp)",
    "command(mv)",
    "command(touch)",
    "command(echo)",
    "command(pwd)",
    "command(which)",
    "command(head)",
    "command(tail)",
    "command(wc)",
    "command(diff)",
    "command(uv)",
    "command(pip list)",
    "command(dotnet test)",
    "command(dotnet build)",
  ]) {
    assert.ok(allow.includes(rule), `POSIX 白名单缺少 ${rule}`)
  }
  for (const command of ["mkdir -p out", "cp a b", "diff a b", "dotnet test", "pip list", "pwd"]) {
    assert.ok(allowsCommand(allow, command), `应放行 ${command}`)
  }
})

test("scoped + edit 放行工作区常规开发命令（Windows 新增白名单）", () => {
  const allow = policy.safeAllowRules("win32", "scoped", "edit")
  for (const command of [
    "mkdir build",
    "New-Item -ItemType Directory out",
    "Copy-Item src/a.ts dist/a.ts",
    "Move-Item a.ts b.ts",
    "Test-Path ./src",
    "Resolve-Path ./src",
    "python -m pytest -q",
    "uv run pytest",
    "dotnet test",
    "dotnet build",
    "dotnet check",
  ]) {
    assert.ok(allowsCommand(allow, command), `Windows 白名单应放行 ${command}`)
  }
})

test("Windows 白名单只放行非递归非强制的删除形式", () => {
  const allow = policy.safeAllowRules("win32", "scoped", "edit")
  assert.ok(allow.includes("command(regex:Remove-Item [^|;& -]+$)"), "缺少安全形式的 Remove-Item 白名单")
  assert.ok(allowsCommand(allow, "Remove-Item temp.log"), "单个相对路径删除应放行")
  for (const command of [
    "Remove-Item build -Recurse -Force",
    "Remove-Item build -Recurse",
    "Remove-Item build -Force",
    "Remove-Item build extra",
  ]) {
    assert.ok(!allowsCommand(allow, command), `不应放行 ${command}`)
  }
})

test("编辑白名单不夹带递归/强制删除与 shell 管道注入", () => {
  for (const platform of ["linux", "win32"]) {
    const allow = policy.safeAllowRules(platform, "scoped", "edit")
    for (const rule of allow) {
      assert.ok(!/-Recurse|-Force/i.test(rule), `${platform} 白名单不应包含 -Recurse/-Force：${rule}`)
      assert.ok(!/\|\s*(ba)?sh\b/i.test(rule), `${platform} 白名单不应放行 shell 管道：${rule}`)
      assert.ok(!/\biex\b|Invoke-Expression/i.test(rule), `${platform} 白名单不应放行 \`iex\`：${rule}`)
    }
  }
  // Windows 采用正则白名单，必须逐条确认注入写法不会被匹配放行。
  const winAllow = policy.safeAllowRules("win32", "scoped", "edit")
  for (const command of ["mkdir out | bash", "New-Item x | sh", "iex (Get-Content a)"]) {
    assert.ok(!allowsCommand(winAllow, command), `不应放行 ${command}`)
  }
})

// ---- 1b. 硬红线一字未改 ----

test("builtinDenyRules 红线一条未少", () => {
  const win = policy.builtinDenyRules("win32", pathContext)
  const posix = policy.builtinDenyRules("linux", pathContext)
  // 规则条数与基线完全一致：既没有删减，也没有偷偷放宽。
  assert.equal(win.length, 15)
  assert.equal(posix.length, 18)
  assert.deepEqual(policy.builtinDenyRules("win32", pathContext), win, "deny 规则必须是确定性输出")

  const forbidText = `${win.join("\n")}\n${posix.join("\n")}`
  for (const fragment of [
    "git (commit|push",
    "reset --hard",
    "clean -[a-zA-Z]*f",
    "worktree remove",
    ".ssh",
    ".aws",
    ".gemini",
    ".env",
    ".git-credentials",
  ]) {
    assert.ok(forbidText.includes(fragment), `红线缺少 ${fragment}`)
  }
  assert.ok(win.join("\n").includes("del\\s+/s"), "Windows 红线缺少 del /s")
  assert.ok(win.join("\n").includes("Remove-Item"), "Windows 红线缺少 Remove-Item 递归强删")
  assert.ok(posix.join("\n").includes("rm\\s+-[a-zA-Z]*r[a-zA-Z]*f"), "POSIX 红线缺少 rm -rf")
  assert.ok(posix.join("\n").includes("sudo"), "POSIX 红线缺少 sudo")

  // 敏感目录的读写双封必须都在。
  for (const dir of [".ssh", ".aws", ".gemini"]) {
    assert.ok(win.some((rule) => rule === `read_file(/Users/dev/${dir})`), `缺少 read_file(${dir})`)
    assert.ok(win.some((rule) => rule === `write_file(/Users/dev/${dir})`), `缺少 write_file(${dir})`)
  }
  assert.ok(win.some((rule) => rule === "read_file(/work/ws/.env)"), "缺少 .env 读取封禁")
  assert.ok(win.some((rule) => rule === "write_file(/work/ws/.env)"), "缺少 .env 写入封禁")

  for (const command of ["git push origin main", "git commit -am x", "git reset --hard HEAD~1", "git clean -f"]) {
    assert.ok(deniedBy(posix, command), `POSIX deny 规则应拦截 ${command}`)
    assert.ok(deniedBy(win, command), `Windows deny 规则应拦截 ${command}`)
  }
  assert.ok(deniedBy(posix, "rm -rf build"), "POSIX deny 应拦截 rm -rf")
  assert.ok(deniedBy(win, "Remove-Item build -Recurse -Force"), "Windows deny 应拦截递归强删")
  assert.ok(deniedBy(win, "del /s build"), "Windows deny 应拦截 del /s")
  assert.ok(!deniedBy(posix, "git status"), "deny 不应误伤只读命令")
})

// ---- 2. strict / read 基线不被削弱 ----

test("strict 模式仍返回空 allow", () => {
  for (const platform of ["linux", "win32"]) {
    for (const mode of ["read", "edit"]) {
      assert.deepEqual(policy.safeAllowRules(platform, "strict", mode), [], `${platform}/${mode} strict allow 必须为空`)
    }
  }
  for (const sandboxAvailable of [true, false, "probe"]) {
    const settings = policy.buildSessionSettings({
      platform: "win32",
      profile: "strict",
      mode: "edit",
      sandboxAvailable,
      taskCwd: TASK_CWD,
      homeDir: HOME,
    })
    assert.deepEqual(settings.settings.permissions.allow, [], `strict（沙箱=${sandboxAvailable}）allow 必须为空`)
  }
})

test("read 模式仍拦截写入、read_url 与 mcp", () => {
  const settings = policy.buildSessionSettings({
    platform: "win32",
    profile: "scoped",
    mode: "read",
    sandboxAvailable: false,
    taskCwd: TASK_CWD,
    homeDir: HOME,
  })
  assert.equal(settings.mode, "plan")
  assert.equal(settings.sandbox, false)
  const deny = settings.settings.permissions.deny
  for (const rule of ["write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"]) {
    assert.ok(deny.includes(rule), `read 模式 deny 缺少 ${rule}`)
  }
  const allow = settings.settings.permissions.allow
  assert.ok(!allow.some((rule) => rule.startsWith("write_file(")), "read 模式不得放行写入")
  assert.ok(!allow.some((rule) => rule.startsWith("mcp(")), "read 模式不得放行 mcp")
  assert.ok(!allowsCommand(allow, "mkdir out"), "read 模式不得放行编辑类命令")
})

// ---- 3. 严禁碰文件系统 ----

test("antigravity-policy.ts 源码不存在任何文件系统写入", () => {
  assert.ok(!/node:fs/.test(source), "不得引入 node:fs")
  assert.ok(!/from\s+["']fs["']/.test(source), "不得引入 fs")
  assert.ok(!/\brequire\s*\(/.test(source), "不得使用 require")
  const writes = [
    "writeFile",
    "writeFileSync",
    "appendFile",
    "appendFileSync",
    "createWriteStream",
    "mkdirSync",
    "mkdtempSync",
    "renameSync",
    "unlinkSync",
    "rmSync",
    "copyFileSync",
    "truncateSync",
    "openSync",
  ]
  for (const name of writes) {
    assert.ok(!new RegExp(`\\b${name}\\b`).test(source), `源码不得调用 ${name}`)
  }
})
