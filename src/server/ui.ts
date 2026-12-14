import { readdir, readFile, stat } from "node:fs/promises"
import path from "node:path"
import { distDir } from "./paths.js"
import { markUiNonceIssued, runtimeSessionNonce } from "./runtime-auth.js"
import { formatError } from "./util.js"

const UI_CHUNK_RE = /^ui-[A-Za-z0-9._-]+\.js$/

interface CachedUiBuild {
  key: string
  html: string
}

let cachedUiBuild: CachedUiBuild | null = null

async function fileStamp(file: string): Promise<string> {
  try {
    const info = await stat(file)
    return `${info.mtimeMs}:${info.size}`
  } catch {
    return "missing"
  }
}

export const UI_RESOURCE_URI = "ui://cli-team-console/dashboard.html"
export const UI_MIME_TYPE = "text/html;profile=mcp-app"
export const UI_RESOURCE_NAME = "CLI 团队控制台"
const MAX_UI_BYTES = 20_000_000

function escapeInlineStyle(css: string): string {
  return css.replace(/<\/style/gi, "<\\/style")
}

function escapeInlineScript(js: string): string {
  return js.replace(/<\/script/gi, "<\\/script")
}

async function readOptional(file: string): Promise<string> {
  try {
    return await readFile(file, "utf8")
  } catch {
    return ""
  }
}

function fallbackHtml(reason: string): string {
  const message = reason.replace(/[<>&]/g, (char) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[char] ?? char)
  return `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>CLI 团队控制台</title>
<style>
:root{color-scheme:dark;font-family:Segoe UI Variable,PingFang SC,Microsoft YaHei,system-ui,sans-serif;background:#17191d;color:#e8e8ea}
body{margin:0}#app{padding:24px;line-height:1.6}.hint{color:#9aa0a6}
</style>
</head>
<body>
<div id="app"><h1>CLI 团队控制台</h1><p class="hint">UI 资源未就绪：${message}</p><p class="hint">服务器仍在运行，MCP 工具可正常调用。</p></div>
</body>
</html>`
}

/** Build a self-contained HTML document from dist/app.html, app.css, app.js and lazy ui-*.js chunks. */
export async function buildUiHtml(): Promise<string> {
  markUiNonceIssued()
  const dist = distDir()
  const htmlPath = path.join(dist, "app.html")
  const cssPath = path.join(dist, "app.css")
  const jsPath = path.join(dist, "app.js")
  const entries = await readdir(dist).catch(() => [] as string[])
  const chunkNames = entries.filter((name) => UI_CHUNK_RE.test(name)).sort()
  const [htmlStamp, cssStamp, jsStamp, ...chunkStamps] = await Promise.all([
    fileStamp(htmlPath),
    fileStamp(cssPath),
    fileStamp(jsPath),
    ...chunkNames.map((name) => fileStamp(path.join(dist, name))),
  ])
  const cacheKey = `${dist}|${htmlStamp}|${cssStamp}|${jsStamp}|${chunkNames.map((n, i) => `${n}=${chunkStamps[i]}`).join(",")}`
  if (cachedUiBuild && cachedUiBuild.key === cacheKey && htmlStamp !== "missing") {
    return cachedUiBuild.html
  }
  let html: string
  try {
    html = await readFile(htmlPath, "utf8")
  } catch (error) {
    process.stderr.write(`cli-team-console: cannot read ${htmlPath}: ${formatError(error)}\n`)
    return fallbackHtml(`缺少 dist/app.html（${formatError(error)}）`)
  }
  const [css, js, ...chunkBodies] = await Promise.all([
    readOptional(cssPath),
    readOptional(jsPath),
    ...chunkNames.map((name) => readOptional(path.join(dist, name))),
  ])
  const nonceMeta = `<meta name="cli-team-nonce" content="${runtimeSessionNonce()}" />`
  const styleTag = css ? `${nonceMeta}\n<style>\n${escapeInlineStyle(css)}\n</style>` : nonceMeta
  // MCP App 宿主沙箱默认 CSP（default-src 'none'; script-src 'unsafe-inline'）禁止 data:/blob: 模块加载，
  // 必须将完整单文件脚本直接内联到 HTML <script> 中。
  const scriptTag = js ? `<script>\n${escapeInlineScript(js)}\n</script>` : ""

  let output = html
  if (output.includes("/* APP_STYLE */")) {
    output = output.replace("/* APP_STYLE */", () => styleTag)
  } else if (styleTag) {
    output = output.replace(/<\/head>/i, () => `${styleTag}\n</head>`)
  }
  if (output.includes("/* APP_SCRIPT */")) {
    output = output.replace("/* APP_SCRIPT */", () => scriptTag)
  } else if (scriptTag) {
    output = output.replace(/<\/body>/i, () => `${scriptTag}\n</body>`)
  }

  if (Buffer.byteLength(output, "utf8") > MAX_UI_BYTES) {
    throw new Error("UI HTML 超过 20MB 上限")
  }
  cachedUiBuild = { key: cacheKey, html: output }
  return output
}

export function uiResourceListEntry(): Record<string, unknown> {
  return {
    uri: UI_RESOURCE_URI,
    name: UI_RESOURCE_NAME,
    title: "团队控制台",
    description: "CLI 团队任务、会话、技能与 provider 状态。",
    mimeType: UI_MIME_TYPE,
    _meta: {
      ui: {
        prefersBorder: false,
      },
      "qoder/ui": {
        availableDisplayModes: ["inline", "fullscreen"],
        preferredDisplayMode: "fullscreen",
      },
    },
  }
}

export async function readUiResource(uri: string): Promise<Record<string, unknown>> {
  if (uri !== UI_RESOURCE_URI) throw new Error(`未知资源: ${uri}`)
  const html = await buildUiHtml()
  return {
    contents: [
      {
        uri,
        mimeType: UI_MIME_TYPE,
        text: html,
        _meta: {
          "qoder/ui": {
            availableDisplayModes: ["inline", "fullscreen"],
            preferredDisplayMode: "fullscreen",
          },
        },
      },
    ],
  }
}
