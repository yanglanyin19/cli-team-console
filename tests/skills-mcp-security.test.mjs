import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test, { after, before } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
let buildDir = ""
let skillsModule = null
let mcpModule = null
let fixture = null
let fixturePathsValue = null

before(async () => {
  buildDir = await mkdtemp(path.join(os.tmpdir(), "cli-team-security-build-"))
  await build({
    entryPoints: [path.join(repoRoot, "src", "server", "skills.ts"), path.join(repoRoot, "src", "server", "mcp-discovery.ts")],
    outdir: buildDir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    logLevel: "silent",
  })
  skillsModule = await import(pathToFileURL(path.join(buildDir, "skills.mjs")).href)
  mcpModule = await import(pathToFileURL(path.join(buildDir, "mcp-discovery.mjs")).href)

  fixture = await mkdtemp(path.join(os.tmpdir(), "cli-team-security-fixture-"))
  const home = path.join(fixture, "home")
  const workspace = path.join(fixture, "workspace")
  const outside = path.join(fixture, "outside")
  const antigravity = path.join(home, ".gemini", "antigravity")
  const skillsRoot = path.join(antigravity, "skills")
  const safeA = path.join(skillsRoot, "safe-a")

  await mkdir(safeA, { recursive: true })
  await mkdir(path.join(safeA, "nested"), { recursive: true })
  await mkdir(path.join(skillsRoot, "lower-case"), { recursive: true })
  await mkdir(path.join(home, ".gemini", "antigravity-cli", "skills", "safe-b"), { recursive: true })
  await mkdir(workspace, { recursive: true })
  await mkdir(outside, { recursive: true })

  await writeFile(
    path.join(safeA, "SKILL.md"),
    "---\nname: safe-a\ndescription: Safe host skill\n---\n\n# Safe A\n",
    "utf8",
  )
  await writeFile(
    path.join(safeA, "nested", "SKILL.md"),
    "---\nname: nested-illegal\ndescription: Must not be discovered\n---\n\nnested-secret-content\n",
    "utf8",
  )
  await writeFile(
    path.join(home, ".gemini", "antigravity-cli", "skills", "safe-b", "SKILL.md"),
    "---\nname: safe-b\ndescription: Safe CLI skill\n---\n\n# Safe B\n",
    "utf8",
  )
  await writeFile(path.join(skillsRoot, "SKILL.md"), "same-level-secret-content\n", "utf8")
  await writeFile(path.join(skillsRoot, "lower-case", "skill.md"), "lower-case-secret-content\n", "utf8")
  await writeFile(path.join(antigravity, "settings.json"), '{"token":"settings-secret-content"}\n', "utf8")
  await writeFile(path.join(antigravity, "credentials.json"), '{"password":"credentials-secret-content"}\n', "utf8")
  await writeFile(path.join(skillsRoot, "credentials.json"), '{"password":"skills-credentials-secret-content"}\n', "utf8")
  await writeFile(path.join(skillsRoot, ".env"), "ENV_SECRET=dotenv-secret-content\n", "utf8")
  await writeFile(path.join(outside, "SKILL.md"), "---\nname: escape-secret\ndescription: Outside\n---\n\noutside-secret-content\n", "utf8")
  await writeFile(path.join(outside, "credentials.json"), '{"token":"outside-credentials-secret-content"}\n', "utf8")
  await symlink(outside, path.join(skillsRoot, "escape-dir"), "junction")

  await writeFile(
    path.join(antigravity, "mcp_config.json"),
    JSON.stringify(
      {
        mcpServers: {
          "safe-mcp": {
            type: "sse",
            command: "C:\\Tools\\mcp-server.exe",
            args: [
              "--api-key",
              "ghp_secret1234567890",
              "--token=sk-test-secret-1234567890abcdef",
              "OPENAI_API_KEY=sk-test-secret-1234567890abcdef",
              "normal-arg",
            ],
            env: {
              OPENAI_API_KEY: "sk-test-secret-1234567890abcdef",
              SAFE_VALUE: "must-also-be-redacted",
            },
            headers: {
              Authorization: "Bearer secret-jwt-token",
              "X-Safe": "must-also-be-redacted",
            },
            url: "https://user:pass@mcp.example.com/sse?api_key=leak123#fragment",
            token: "unknown-field-secret",
            credentials: { password: "unknown-credentials-secret" },
          },
          "http-mcp": {
            transport: "http",
            url: "https://mcp.example.com/api?token=leak123",
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  )
  await writeFile(
    path.join(workspace, ".mcp.json"),
    JSON.stringify(
      {
        mcpServers: {
          "stdio-mcp": {
            command: "/usr/local/bin/stdio-mcp",
            args: ["-k", "short-secret-value", "--password=another-secret-value"],
            env: { API_KEY: "sk-test-secret-1234567890abcdef" },
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  )

  fixturePathsValue = { home, workspace, antigravity, skillsRoot, safeA, outside }
})

after(async () => {
  fixturePathsValue = null
  if (fixture) await rm(fixture, { recursive: true, force: true })
  if (buildDir) await rm(buildDir, { recursive: true, force: true })
})

function fixturePaths() {
  assert.ok(fixturePathsValue, "security fixture must be initialized")
  return fixturePathsValue
}

function testConfig() {
  return {
    version: 1,
    selectionMode: "manual",
    maxParallel: 1,
    defaultView: "flow",
    dialogLayout: "right",
    trustedSkillDirectories: [],
    appearance: { catAssets: {}, theme: "system", accentColor: "", backgroundColor: "", surfaceColor: "" },
    providers: { antigravity: { id: "antigravity", enabled: true } },
    members: {},
  }
}

test("dual-source skill discovery is strict and never reads sibling secrets", async () => {
  const { home, skillsRoot } = fixturePaths()
  const catalog = await skillsModule.dualSourceSkillCatalog(testConfig(), { homeDir: home })
  const serialized = JSON.stringify(catalog)
  const safeA = catalog.find((skill) => skill.id === "safe-a")
  const safeB = catalog.find((skill) => skill.id === "safe-b")

  assert.ok(safeA)
  assert.equal(safeA.source, "host")
  assert.equal(safeA.originLabel, "Antigravity")
  assert.ok(safeB)
  assert.equal(safeB.source, "cli")
  assert.equal(safeB.providerId, "antigravity")
  assert.equal(catalog.some((skill) => skill.id === "escape-secret"), false)
  assert.equal(catalog.some((skill) => skill.id === "nested-illegal"), false)
  assert.equal(catalog.some((skill) => skill.id === "lower-case"), false)
  assert.equal(skillsModule.isStrictGlobalSkillFile(path.join(skillsRoot, "lower-case", "SKILL.md"), skillsRoot), false)

  for (const forbidden of [
    "settings.json",
    "credentials.json",
    ".env",
    "escape-dir",
    "settings-secret-content",
    "credentials-secret-content",
    "dotenv-secret-content",
    "outside-secret-content",
    "same-level-secret-content",
    "nested-secret-content",
    "lower-case-secret-content",
  ]) {
    assert.equal(serialized.includes(forbidden), false, `catalog leaked ${forbidden}`)
  }
})

test("skill path resolution rejects sibling secrets, illegal nesting, and symlink escapes", async () => {
  const { home, antigravity, skillsRoot, safeA } = fixturePaths()
  const config = testConfig()
  const roots = [antigravity, home]

  const selected = await skillsModule.resolveSelectedSkills({ skillIds: ["safe-a"] }, config, roots, { homeDir: home })
  assert.equal(selected.length, 1)
  assert.equal(selected[0].id, "safe-a")

  for (const candidate of [
    path.join(antigravity, "settings.json"),
    path.join(antigravity, "credentials.json"),
    path.join(skillsRoot, "credentials.json"),
    path.join(skillsRoot, ".env"),
    path.join(skillsRoot, "SKILL.md"),
    path.join(skillsRoot, "lower-case", "skill.md"),
    path.join(safeA, "nested", "SKILL.md"),
    path.join(skillsRoot, "escape-dir"),
  ]) {
    await assert.rejects(
      () => skillsModule.resolveSelectedSkills({ skillPaths: [candidate] }, config, roots, { homeDir: home }),
      undefined,
      `expected strict rejection for ${candidate}`,
    )
  }
})

test("MCP discovery returns sanitized summaries without credentials or host paths", async () => {
  const { home, workspace } = fixturePaths()
  const summaries = await mcpModule.discoverHostMcpServers({ homeDir: home, workspaceDirs: [workspace, workspace] })
  const serialized = JSON.stringify(summaries)
  const safeMcp = summaries.find((item) => item.name === "safe-mcp")
  const httpMcp = summaries.find((item) => item.name === "http-mcp")
  const stdioMcp = summaries.find((item) => item.name === "stdio-mcp")

  assert.ok(safeMcp)
  assert.equal(safeMcp.transport, "sse")
  assert.equal(safeMcp.source, "Antigravity")
  assert.ok(httpMcp)
  assert.equal(httpMcp.transport, "http")
  assert.equal(httpMcp.source, "Antigravity")
  assert.ok(stdioMcp)
  assert.equal(stdioMcp.transport, "stdio")
  assert.equal(stdioMcp.source, "工作区 .mcp.json")
  assert.equal(summaries.filter((item) => item.name === "stdio-mcp").length, 1)

  const parsedSafe = JSON.parse(safeMcp.snippet).mcpServers["safe-mcp"]
  assert.equal(parsedSafe.command, "mcp-server.exe")
  assert.equal(parsedSafe.url, "https://mcp.example.com/sse")
  assert.deepEqual(parsedSafe.env, { OPENAI_API_KEY: "<REDACTED>", SAFE_VALUE: "<REDACTED>" })
  assert.deepEqual(parsedSafe.headers, { Authorization: "<REDACTED>", "X-Safe": "<REDACTED>" })
  assert.deepEqual(parsedSafe.args, [
    "--api-key",
    "<REDACTED>",
    "--token=<REDACTED>",
    "OPENAI_API_KEY=<REDACTED>",
    "normal-arg",
  ])
  assert.equal(Object.hasOwn(parsedSafe, "token"), false)
  assert.equal(Object.hasOwn(parsedSafe, "credentials"), false)

  const parsedStdio = JSON.parse(stdioMcp.snippet).mcpServers["stdio-mcp"]
  assert.equal(parsedStdio.command, "stdio-mcp")
  assert.deepEqual(parsedStdio.args, ["-k", "<REDACTED>", "--password=<REDACTED>"])
  assert.deepEqual(parsedStdio.env, { API_KEY: "<REDACTED>" })

  for (const forbidden of [
    "sk-test-secret",
    "secret-jwt-token",
    "user:pass",
    "leak123",
    "ghp_secret",
    "short-secret-value",
    "another-secret-value",
    "unknown-field-secret",
    "unknown-credentials-secret",
    fixturePaths().home,
    fixturePaths().workspace,
    os.userInfo().username,
  ]) {
    assert.equal(serialized.includes(forbidden), false, `MCP discovery leaked ${forbidden}`)
  }
})
