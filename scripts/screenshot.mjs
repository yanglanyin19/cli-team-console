import { spawn } from "node:child_process"
import { access, mkdir, rm } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { startPreview } from "./preview.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const output = path.join(root, "artifacts", "screenshots")
await mkdir(output, { recursive: true })

const candidates = [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
]
let chrome = ""
for (const candidate of candidates) {
  try { await access(candidate); chrome = candidate; break } catch {}
}
if (!chrome) throw new Error("Chrome or Edge not found")

const preview = await startPreview(0)
const cases = [
  { name: "flow-dark-1200", width: 1200, height: 900, theme: "dark", view: "flow", preset: "dark" },
  { name: "flow-light-768", width: 768, height: 900, theme: "light", view: "flow", preset: "light" },
  { name: "flow-sakura-1200", width: 1200, height: 900, theme: "light", view: "flow", preset: "sakura" },
  { name: "settings-dark-1200", width: 1200, height: 900, theme: "dark", view: "flow", screen: "settings", preset: "dark" },
  { name: "settings-catalog-dark-1200", width: 1200, height: 1400, theme: "dark", view: "flow", screen: "settings-catalog", preset: "dark" },
  { name: "settings-install-dark-1200", width: 1200, height: 1500, theme: "dark", view: "flow", screen: "settings-install", preset: "dark" },
  { name: "settings-light-768", width: 768, height: 900, theme: "light", view: "flow", screen: "settings", preset: "light" },
  { name: "settings-model-dark-768", width: 768, height: 900, theme: "dark", view: "flow", screen: "settings-model", preset: "dark" },
  { name: "settings-advanced-dark-768", width: 768, height: 900, theme: "dark", view: "flow", screen: "settings-advanced", preset: "dark" },
  { name: "inline-approval-dark-1200", width: 1200, height: 900, theme: "dark", view: "flow", screen: "detail", preset: "dark" },
  { name: "meetings-dark-1200", width: 1200, height: 1400, theme: "dark", view: "flow", screen: "meetings", preset: "dark" },
  { name: "meetings-light-1200", width: 1200, height: 1400, theme: "light", view: "flow", screen: "meetings", preset: "light" },
]

try {
  for (const item of cases) {
    const file = path.join(output, `${item.name}.png`)
    const profileDir = path.join(output, `.chrome-${item.name}`)
    const args = [
      "--headless=new",
      "--disable-gpu",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--metrics-recording-only",
      "--no-first-run",
      "--no-default-browser-check",
      "--hide-scrollbars",
      "--force-device-scale-factor=1",
      `--user-data-dir=${profileDir}`,
      `--window-size=${item.width},${item.height}`,
      "--virtual-time-budget=6000",
      `--screenshot=${file}`,
      `${preview.url}/?theme=${item.theme}&view=${item.view}&preset=${item.preset}${item.screen ? `&screen=${item.screen}` : ""}`,
    ]
    await new Promise((resolve, reject) => {
      const child = spawn(chrome, args, { stdio: "ignore", windowsHide: true })
      const timer = setTimeout(() => { child.kill(); reject(new Error(`Chrome timed out: ${item.name}`)) }, 30000)
      child.on("error", error => { clearTimeout(timer); reject(error) })
      child.on("close", code => {
        clearTimeout(timer)
        if (code === 0) resolve()
        else reject(new Error(`Chrome exited ${code}: ${item.name}`))
      })
    })
    console.log(path.relative(root, file))
    await rm(profileDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
  }
} finally {
  await new Promise(resolve => preview.server.close(resolve))
}
