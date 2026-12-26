import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { extractUiNonce } from "./helpers/session.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

// ---- fixtures ----

/** 1x1 transparent PNG. */
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

function jpegBase64() {
  // Minimal JPEG: SOI + APP0 + SOF0 (1x1) + EOI. Only the header is parsed.
  const bytes = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9,
  ])
  return bytes.toString("base64")
}

function webpBase64() {
  // RIFF/WEBP with a VP8X canvas of 1x1.
  const header = Buffer.alloc(30)
  header.write("RIFF", 0, "ascii")
  header.writeUInt32LE(22, 4)
  header.write("WEBP", 8, "ascii")
  header.write("VP8X", 12, "ascii")
  header.writeUInt32LE(10, 16)
  header[20] = 0x00
  header[24] = 0x00
  header[25] = 0x00
  header[26] = 0x00
  header[27] = 0x00
  header[28] = 0x00
  header[29] = 0x00
  return header.toString("base64")
}

function gifBase64() {
  // Minimal GIF89a header with 1x1 logical screen size.
  const bytes = Buffer.from([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
    0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00,
    0x00, 0x00, 0x00, 0xff, 0xff, 0xff,
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0x02, 0x02, 0x44, 0x01, 0x00, 0x3b,
  ])
  return bytes.toString("base64")
}

const SAFE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24"><g><circle cx="12" cy="12" r="10" fill="#5fd6ae"/><path d="M8 12l3 3 5-6" stroke="#141517" stroke-width="2" fill="none"/></g></svg>`

const MALICIOUS_SVGS = {
  script: `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`,
  onload: `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><circle cx="1" cy="1" r="1"/></svg>`,
  foreignObject: `<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div>x</div></foreignObject></svg>`,
  iframe: `<svg xmlns="http://www.w3.org/2000/svg"><iframe src="x"/></svg>`,
  embed: `<svg xmlns="http://www.w3.org/2000/svg"><embed src="x"/></svg>`,
  object: `<svg xmlns="http://www.w3.org/2000/svg"><object data="x"/></svg>`,
  animate: `<svg xmlns="http://www.w3.org/2000/svg"><circle cx="1" cy="1" r="1"><animate attributeName="r" to="9"/></circle></svg>`,
  set: `<svg xmlns="http://www.w3.org/2000/svg"><circle cx="1" cy="1" r="1"><set attributeName="r" to="9"/></circle></svg>`,
  javascriptHref: `<svg xmlns="http://www.w3.org/2000/svg"><circle cx="1" cy="1" r="1" fill="javascript:alert(1)"/></svg>`,
  dataHtml: `<svg xmlns="http://www.w3.org/2000/svg"><circle cx="1" cy="1" r="1" fill="data:text/html;base64,PHNjcmlwdD4="/></svg>`,
  externalHref: `<svg xmlns="http://www.w3.org/2000/svg"><circle cx="1" cy="1" r="1" fill="url(https://evil.example/x.png)"/></svg>`,
  externalUrl: `<svg xmlns="http://www.w3.org/2000/svg"><circle cx="1" cy="1" r="1" fill="url(//evil.example/x.png)"/></svg>`,
  cssImport: `<svg xmlns="http://www.w3.org/2000/svg"><circle cx="1" cy="1" r="1" fill="@import url(x.css)"/></svg>`,
  entity: `<!DOCTYPE svg [<!ENTITY x "y">]><svg xmlns="http://www.w3.org/2000/svg"><circle cx="1" cy="1" r="1"/></svg>`,
  encodedScript: `<svg xmlns="http://www.w3.org/2000/svg"><circle cx="1" cy="1" r="1" fill="&#106;avascript:alert(1)"/></svg>`,
  styleElement: `<svg xmlns="http://www.w3.org/2000/svg"><style>circle{fill:red}</style><circle cx="1" cy="1" r="1"/></svg>`,
  unknownElement: `<svg xmlns="http://www.w3.org/2000/svg"><image href="x.png"/></svg>`,
}

// ---- helpers ----

function createClient(temp, extraEnv = {}) {
  const child = spawn(process.execPath, [path.join(root, "dist/server.mjs")], {
    env: { ...process.env, CLI_TEAM_DATA_DIR: temp, ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
  })
  let buffer = ""
  let stderr = ""
  let sequence = 0
  const pending = new Map()
  child.stderr.on("data", (chunk) => { stderr += chunk.toString() })
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString()
    let index
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      let message
      try { message = JSON.parse(line) } catch { continue }
      if (message.id === undefined || !pending.has(message.id)) continue
      const entry = pending.get(message.id)
      pending.delete(message.id)
      clearTimeout(entry.timer)
      if (message.error) entry.reject(new Error(message.error.message))
      else entry.resolve(message.result)
    }
  })
  function request(method, params = {}, timeout = 25000) {
    const id = ++sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`${method} timed out: ${stderr.slice(-1500)}`))
      }, timeout)
      pending.set(id, { resolve, reject, timer })
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    })
  }
  return { child, request }
}

async function initClient(client) {
  await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "avatar", version: "1.0.0" },
  })
  client.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)
}

async function closeClient(client) {
  await new Promise((resolve) => {
    if (client.child.exitCode !== null || client.child.signalCode !== null) return resolve()
    client.child.once("close", resolve)
    client.child.stdin.end()
    client.child.kill()
  })
}

function cleanup(temp) {
  return rm(temp, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
}

const clientNonces = new WeakMap()
async function call(client, name, args) {
  let nonce = clientNonces.get(client)
  if (!nonce) {
    const uiRes = await client.request("resources/read", { uri: "ui://cli-team-console/dashboard.html" })
    nonce = extractUiNonce(uiRes)
    assert.ok(nonce, "UI resource must expose a runtime sessionNonce")
    clientNonces.set(client, nonce)
  }
  return client.request("tools/call", { name, arguments: args, _meta: { sessionNonce: nonce } })
}

async function avatarFiles(temp) {
  try {
    return (await readdir(path.join(temp, "avatars"))).filter((name) => !name.endsWith(".tmp"))
  } catch {
    return []
  }
}

/** Bundle the pure avatar rules so the tests exercise the real source. */
async function loadAvatarModule(temp) {
  const { build } = await import("esbuild")
  const outfile = path.join(temp, "avatars.mjs")
  await build({
    entryPoints: [path.join(root, "src/shared/avatars.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
  })
  return import(pathToFileURL(outfile).href)
}

function bytesOf(text) {
  return new TextEncoder().encode(text)
}

// ---- pure validation ----

test("pure rules: accepts PNG/JPEG/WebP and a safe static SVG", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-avatar-pure-"))
  t.after(() => cleanup(temp))
  const avatars = await loadAvatarModule(temp)

  const png = avatars.validateAvatarUpload({ bytes: Buffer.from(PNG_BASE64, "base64"), fileName: "a.png", declaredMime: "image/png" })
  assert.equal(png.mime, "image/png")
  assert.equal(png.ext, "png")

  const jpeg = avatars.validateAvatarUpload({ bytes: Buffer.from(jpegBase64(), "base64"), fileName: "a.jpg", declaredMime: "image/jpeg" })
  assert.equal(jpeg.mime, "image/jpeg")
  assert.equal(jpeg.ext, "jpg")

  const webp = avatars.validateAvatarUpload({ bytes: Buffer.from(webpBase64(), "base64"), fileName: "a.webp", declaredMime: "image/webp" })
  assert.equal(webp.mime, "image/webp")

  const svg = avatars.validateAvatarUpload({ bytes: bytesOf(SAFE_SVG), fileName: "a.svg", declaredMime: "image/svg+xml" })
  assert.equal(svg.mime, "image/svg+xml")
  assert.equal(svg.ext, "svg")

  const gif = avatars.validateAvatarUpload({ bytes: Buffer.from(gifBase64(), "base64"), fileName: "a.gif", declaredMime: "image/gif" })
  assert.equal(gif.mime, "image/gif")
  assert.equal(gif.ext, "gif")

  // File names are always server-generated and never use the original name.
  assert.equal(avatars.avatarFileName("claude", "0123456789abcdef", "image/png"), "claude_0123456789abcdef.png")
  assert.equal(avatars.parseAvatarResourceUri("ui://cli-team-console/avatar/claude_0123456789abcdef.png?v=0123456789abcdef"), "claude_0123456789abcdef.png")
  assert.equal(avatars.parseAvatarResourceUri("ui://cli-team-console/avatar/claude.gif?v=0123456789abcdef"), "claude.gif")
  assert.equal(avatars.parseAvatarResourceUri("ui://cli-team-console/avatar/../../etc/passwd"), null)
})

test("pure rules: every malicious or unprovable SVG is rejected", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-avatar-svg-"))
  t.after(() => cleanup(temp))
  const avatars = await loadAvatarModule(temp)

  for (const [name, svg] of Object.entries(MALICIOUS_SVGS)) {
    assert.throws(
      () => avatars.validateAvatarUpload({ bytes: bytesOf(svg), fileName: "evil.svg", declaredMime: "image/svg+xml" }),
      (error) => error.name === "AvatarValidationError",
      `${name} must be rejected`,
    )
  }
})

test("pure rules: forged extensions, oversized files and traversal ids are rejected", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-avatar-forged-"))
  t.after(() => cleanup(temp))
  const avatars = await loadAvatarModule(temp)

  // A text file claiming to be a PNG.
  assert.throws(
    () => avatars.validateAvatarUpload({ bytes: bytesOf("just text"), fileName: "fake.png", declaredMime: "image/png" }),
    (error) => error.name === "AvatarValidationError",
  )
  // An executable claiming to be an SVG.
  assert.throws(
    () => avatars.validateAvatarUpload({ bytes: Buffer.from([0x4d, 0x5a, 0x90, 0x00]), fileName: "evil.svg" }),
    (error) => error.name === "AvatarValidationError",
  )
  // A real PNG with a mismatching declared MIME / extension.
  assert.throws(
    () => avatars.validateAvatarUpload({ bytes: Buffer.from(PNG_BASE64, "base64"), fileName: "a.png", declaredMime: "image/webp" }),
    (error) => error.name === "AvatarValidationError",
  )
  assert.throws(
    () => avatars.validateAvatarUpload({ bytes: Buffer.from(PNG_BASE64, "base64"), fileName: "a.svg" }),
    (error) => error.name === "AvatarValidationError",
  )
  // Over 2MB.
  assert.throws(
    () => avatars.validateAvatarUpload({ bytes: Buffer.alloc(2 * 1024 * 1024 + 1, 1) }),
    (error) => error.status === 413,
  )
  // Over 256KB of SVG text.
  assert.throws(
    () => avatars.validateAvatarUpload({ bytes: bytesOf(`<svg xmlns="http://www.w3.org/2000/svg">${" ".repeat(300 * 1024)}</svg>`) }),
    (error) => error.status === 413,
  )
  // Traversal and null bytes in the provider id / file name.
  for (const id of ["../evil", "..", "a/b", "a\\b", "evil\u0000", "/abs"]) {
    assert.throws(() => avatars.assertAvatarProviderId(id), (error) => error.name === "AvatarValidationError", id)
  }
  assert.throws(() => avatars.avatarFileName("../evil", "0123456789abcdef", "image/png"))
  assert.equal(avatars.isAvatarFileName("../../etc/passwd"), false)
  assert.equal(avatars.isAvatarFileName("claude_0123456789abcdef.png\u0000"), false)
})

test("pure rules: a custom selection without a usable file degrades to the built-in animal", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-avatar-normalize-"))
  t.after(() => cleanup(temp))
  const avatars = await loadAvatarModule(temp)

  assert.deepEqual(avatars.defaultAvatarConfig("claude"), { source: "builtin", builtinId: "claude" })
  assert.deepEqual(avatars.defaultAvatarConfig("unknown-cli"), { source: "builtin", builtinId: "custom" })

  // Legacy config without an avatar keeps the built-in animal.
  assert.deepEqual(avatars.normalizeAvatarConfig(undefined, { source: "builtin", builtinId: "codex" }), { source: "builtin", builtinId: "codex" })
  // A dangling custom reference never survives normalization.
  assert.deepEqual(avatars.normalizeAvatarConfig({ source: "custom" }, { source: "builtin", builtinId: "codex" }), { source: "builtin", builtinId: "codex" })
  // An unknown builtin id is dropped, not trusted.
  assert.deepEqual(avatars.normalizeAvatarConfig({ source: "builtin", builtinId: "vendor-logo" }), { source: "builtin", builtinId: "custom" })
  // A well-formed custom entry is preserved.
  const custom = avatars.normalizeAvatarConfig({
    source: "custom",
    customFile: "claude_0123456789abcdef.png",
    contentHash: "0123456789abcdef",
    updatedAt: 5,
  })
  assert.equal(custom.source, "custom")
  assert.equal(custom.customFile, "claude_0123456789abcdef.png")
})

// ---- server: storage, cleanup, distribution ----

test("server: default animals stay intact and no vendor logo is configured", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-avatar-default-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)

  const snapshot = await call(client, "team_snapshot", {})
  assert.equal(snapshot.isError, undefined, JSON.stringify(snapshot))
  const providers = snapshot.structuredContent.config.providers
  assert.ok(Object.keys(providers).length > 0)
  for (const [id, provider] of Object.entries(providers)) {
    assert.equal(provider.avatar.source, "builtin", `${id} must default to a built-in animal`)
    assert.ok(provider.avatar.builtinId, `${id} must name a built-in animal`)
    assert.equal(provider.avatar.customFile, undefined, `${id} must not reference a custom file`)
  }
  assert.deepEqual(await avatarFiles(temp), [], "no avatar file may exist before an upload")
  assert.equal(snapshot.structuredContent.features.avatarCustomUpload, undefined, "avatarCustomUpload is permanently on and removed from switch registry")
})

test("server: uploads a valid avatar, renames it and serves it with security headers", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-avatar-upload-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)

  const uploaded = await call(client, "team_avatar_upload", {
    providerId: "claude",
    dataBase64: PNG_BASE64,
    fileName: "my-logo.png",
    mime: "image/png",
  })
  assert.equal(uploaded.isError, undefined, JSON.stringify(uploaded))
  const { avatar, url, mime } = uploaded.structuredContent
  assert.equal(avatar.source, "custom")
  assert.equal(mime, "image/png")
  // Server-forced name: the original file name is discarded.
  assert.match(avatar.customFile, /^claude_[0-9a-f]{16}\.png$/)
  assert.equal(url, `ui://cli-team-console/avatar/${avatar.customFile}?v=${avatar.contentHash}`)

  const files = await avatarFiles(temp)
  assert.deepEqual(files, [avatar.customFile])
  const stored = await readFile(path.join(temp, "avatars", avatar.customFile))
  assert.equal(stored.toString("base64"), PNG_BASE64)

  // Persisted in the config and visible in the snapshot.
  const snapshot = await call(client, "team_snapshot", {})
  assert.equal(snapshot.structuredContent.config.providers.claude.avatar.customFile, avatar.customFile)
  assert.equal(snapshot.structuredContent.assets.avatars.claude.customFile, avatar.customFile)

  // Controlled read carries the mandatory headers.
  const read = await call(client, "team_avatar_read", { providerId: "claude" })
  assert.equal(read.isError, undefined, JSON.stringify(read))
  assert.equal(read.structuredContent.mime, "image/png")
  assert.equal(read.structuredContent.headers["Content-Type"], "image/png")
  assert.equal(read.structuredContent.headers["X-Content-Type-Options"], "nosniff")
  assert.equal(read.structuredContent.headers["Content-Security-Policy"], "default-src 'none'; img-src 'self'; sandbox")

  // The same file is reachable through the controlled resource route.
  const resource = await client.request("resources/read", { uri: url })
  assert.equal(resource.contents[0].mimeType, "image/png")
  assert.equal(resource.contents[0].blob, PNG_BASE64)
  assert.equal(resource.contents[0]._meta.headers["X-Content-Type-Options"], "nosniff")

  // A safe static SVG and the other raster formats are accepted too.
  for (const [name, base64, type, ext] of [
    ["a.jpg", jpegBase64(), "image/jpeg", "jpg"],
    ["a.webp", webpBase64(), "image/webp", "webp"],
    ["a.gif", gifBase64(), "image/gif", "gif"],
    ["a.svg", Buffer.from(SAFE_SVG).toString("base64"), "image/svg+xml", "svg"],
  ]) {
    const result = await call(client, "team_avatar_upload", { providerId: "claude", dataBase64: base64, fileName: name, mime: type })
    assert.equal(result.isError, undefined, `${name}: ${JSON.stringify(result)}`)
    assert.equal(result.structuredContent.mime, type)
    assert.match(result.structuredContent.avatar.customFile, new RegExp(`\\.${ext}$`))
  }
})

test("server: replacing an avatar deletes the previous file and resetting clears them all", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-avatar-replace-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)

  const first = await call(client, "team_avatar_upload", { providerId: "codex", dataBase64: PNG_BASE64, fileName: "a.png", mime: "image/png" })
  assert.equal(first.isError, undefined, JSON.stringify(first))
  const firstFile = first.structuredContent.avatar.customFile
  assert.deepEqual(await avatarFiles(temp), [firstFile])

  const second = await call(client, "team_avatar_upload", {
    providerId: "codex",
    dataBase64: Buffer.from(SAFE_SVG).toString("base64"),
    fileName: "b.svg",
    mime: "image/svg+xml",
  })
  assert.equal(second.isError, undefined, JSON.stringify(second))
  const secondFile = second.structuredContent.avatar.customFile
  assert.notEqual(secondFile, firstFile)
  // The orphan is gone; only the current avatar remains.
  assert.deepEqual(await avatarFiles(temp), [secondFile])

  // Another CLI keeps its own file untouched.
  const other = await call(client, "team_avatar_upload", { providerId: "qwen", dataBase64: PNG_BASE64, fileName: "a.png", mime: "image/png" })
  assert.equal(other.isError, undefined, JSON.stringify(other))
  assert.equal((await avatarFiles(temp)).length, 2)

  // Switching to a built-in animal removes the custom file of that CLI only.
  const selected = await call(client, "team_avatar_select", { providerId: "codex", builtinId: "claude" })
  assert.equal(selected.isError, undefined, JSON.stringify(selected))
  assert.deepEqual(selected.structuredContent.avatar, { source: "builtin", builtinId: "claude", updatedAt: selected.structuredContent.avatar.updatedAt })
  assert.deepEqual(await avatarFiles(temp), [other.structuredContent.avatar.customFile])

  // Reset restores the CLI's own default animal and clears its file.
  const reset = await call(client, "team_avatar_select", { providerId: "qwen" })
  assert.equal(reset.isError, undefined, JSON.stringify(reset))
  assert.equal(reset.structuredContent.avatar.source, "builtin")
  assert.equal(reset.structuredContent.avatar.builtinId, "qwen")
  assert.deepEqual(await avatarFiles(temp), [])
})

test("server: malicious uploads are refused and never touch the disk", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-avatar-reject-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)

  const cases = []
  for (const [name, svg] of Object.entries(MALICIOUS_SVGS)) {
    cases.push([`svg:${name}`, { providerId: "claude", dataBase64: Buffer.from(svg).toString("base64"), fileName: "evil.svg", mime: "image/svg+xml" }])
  }
  cases.push(["forged extension", { providerId: "claude", dataBase64: Buffer.from("plain text").toString("base64"), fileName: "fake.png", mime: "image/png" }])
  cases.push(["executable", { providerId: "claude", dataBase64: Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03]).toString("base64"), fileName: "evil.exe" }])
  cases.push(["mime mismatch", { providerId: "claude", dataBase64: PNG_BASE64, fileName: "a.png", mime: "image/svg+xml" }])
  cases.push(["over 2MB", { providerId: "claude", dataBase64: Buffer.alloc(2 * 1024 * 1024 + 16, 0x41).toString("base64"), fileName: "big.png", mime: "image/png" }])
  cases.push(["traversal id", { providerId: "../evil", dataBase64: PNG_BASE64, fileName: "a.png", mime: "image/png" }])
  cases.push(["null byte id", { providerId: "claude\u0000", dataBase64: PNG_BASE64, fileName: "a.png", mime: "image/png" }])
  cases.push(["unknown provider", { providerId: "not-a-cli", dataBase64: PNG_BASE64, fileName: "a.png", mime: "image/png" }])
  cases.push(["unsupported mime", { providerId: "claude", dataBase64: PNG_BASE64, fileName: "a.png", mime: "image/bmp" }])

  for (const [label, args] of cases) {
    const result = await call(client, "team_avatar_upload", args)
    assert.equal(result.isError, true, `${label} must be rejected: ${JSON.stringify(result)}`)
    assert.deepEqual(await avatarFiles(temp), [], `${label} must not write a file`)
  }

  // The config was never switched to a custom avatar.
  const snapshot = await call(client, "team_snapshot", {})
  assert.equal(snapshot.structuredContent.config.providers.claude.avatar.source, "builtin")

  // Path traversal on the read route is refused as well.
  for (const uri of [
    "ui://cli-team-console/avatar/../../config.json",
    "ui://cli-team-console/avatar/config.json",
    "ui://cli-team-console/avatar/claude_0123456789abcdef.png/../../x",
  ]) {
    await assert.rejects(
      () => client.request("resources/read", { uri }),
      (error) => /头像文件名无效|not found|Resource/i.test(error.message),
      uri,
    )
  }
})

test("server: a deleted or corrupted avatar falls back instead of erroring the UI", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-avatar-corrupt-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)

  const uploaded = await call(client, "team_avatar_upload", { providerId: "kimi", dataBase64: PNG_BASE64, fileName: "a.png", mime: "image/png" })
  assert.equal(uploaded.isError, undefined, JSON.stringify(uploaded))
  const file = path.join(temp, "avatars", uploaded.structuredContent.avatar.customFile)

  // Corrupt the stored bytes: the read must fail so the UI keeps the animal.
  await writeFile(file, "not an image at all")
  const corrupted = await call(client, "team_avatar_read", { providerId: "kimi" })
  assert.equal(corrupted.isError, true, JSON.stringify(corrupted))
  assert.match(JSON.stringify(corrupted), /已损坏|不是受支持的图片格式|类型/)

  // The stored config still points at the (now unusable) file; the UI falls back.
  const snapshot = await call(client, "team_snapshot", {})
  assert.equal(snapshot.structuredContent.config.providers.kimi.avatar.source, "custom")

  // Deleting the file entirely behaves the same way.
  await rm(file, { force: true })
  const missing = await call(client, "team_avatar_read", { providerId: "kimi" })
  assert.equal(missing.isError, true, JSON.stringify(missing))
  assert.match(JSON.stringify(missing), /不存在/)

  // Resetting brings the CLI back to its built-in animal.
  const reset = await call(client, "team_avatar_select", { providerId: "kimi" })
  assert.equal(reset.isError, undefined, JSON.stringify(reset))
  assert.equal(reset.structuredContent.avatar.source, "builtin")
  assert.equal(reset.structuredContent.avatar.builtinId, "kimi")
})

test("server: the config patch cannot smuggle an avatar reference", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-avatar-patch-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)

  const patched = await call(client, "team_config_set", {
    patch: { providers: { claude: { avatar: { source: "custom", customFile: "../../config.json", contentHash: "0123456789abcdef" } } } },
  })
  assert.equal(patched.isError, true, JSON.stringify(patched))
  assert.match(JSON.stringify(patched), /头像只能通过/)

  const snapshot = await call(client, "team_snapshot", {})
  assert.equal(snapshot.structuredContent.config.providers.claude.avatar.source, "builtin")
})

test("server: an unknown built-in animal is refused", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-avatar-builtin-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)

  const result = await call(client, "team_avatar_select", { providerId: "claude", builtinId: "openai-logo" })
  assert.equal(result.isError, true, JSON.stringify(result))
  assert.match(JSON.stringify(result), /未知内置动物形象/)
})

test("server: custom avatar upload stays permanently enabled in v0.25.0", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-avatar-switch-"))
  const client = createClient(temp, { CLI_TEAM_AVATAR_CUSTOM_UPLOAD: "0" })
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)

  const snapshot = await call(client, "team_snapshot", {})
  assert.equal("avatarCustomUpload" in snapshot.structuredContent.features, false)

  const uploaded = await call(client, "team_avatar_upload", { providerId: "claude", dataBase64: PNG_BASE64, fileName: "a.png", mime: "image/png" })
  assert.equal(uploaded.isError, undefined, JSON.stringify(uploaded))
  assert.equal((await avatarFiles(temp)).length, 1)

  // Built-in animals stay fully usable.
  const selected = await call(client, "team_avatar_select", { providerId: "claude", builtinId: "codex" })
  assert.equal(selected.isError, undefined, JSON.stringify(selected))
  assert.equal(selected.structuredContent.avatar.builtinId, "codex")
})

test("server: pocket directory avatars hot-load safely without mutating config", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cli-team-avatar-pocket-"))
  const client = createClient(temp)
  t.after(async () => {
    await closeClient(client)
    await cleanup(temp)
  })
  await initClient(client)

  await call(client, "team_snapshot", {})
  await writeFile(path.join(temp, "avatars", "codex.gif"), Buffer.from(gifBase64(), "base64"))
  await writeFile(path.join(temp, "avatars", "qwen.png"), Buffer.from("corrupt"))

  const snapshot = await call(client, "team_snapshot", {})
  assert.equal(snapshot.structuredContent.assets.avatars.codex?.source, "custom")
  assert.equal(snapshot.structuredContent.assets.avatars.codex?.customFile, "codex.gif")
  assert.equal(snapshot.structuredContent.config.providers.codex.avatar.source, "builtin")
  assert.equal(snapshot.structuredContent.assets.avatars.qwen, undefined)

  const read = await call(client, "team_avatar_read", { providerId: "codex" })
  assert.equal(read.isError, undefined, JSON.stringify(read))
  assert.equal(read.structuredContent.mime, "image/gif")
})
