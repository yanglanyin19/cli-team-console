import { spawn } from "node:child_process"
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { startPreview } from "./preview.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const artifacts = path.join(root, "artifacts")
await mkdir(artifacts, { recursive: true })
const pathDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)
const chromeNames = process.platform === "win32"
  ? ["chrome.exe", "msedge.exe"]
  : ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]
const chromeCandidates = [
  ...(process.env.CHROME_PATH?.trim() ? [process.env.CHROME_PATH.trim()] : []),
  ...(process.platform === "win32"
    ? [
        "C:/Program Files/Google/Chrome/Application/chrome.exe",
        "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
        "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
        "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
      ]
    : process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]
      : [
          "/usr/bin/google-chrome",
          "/usr/bin/google-chrome-stable",
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
        ]),
  ...pathDirs.flatMap((dir) => chromeNames.map((name) => path.join(dir, name))),
]
let chrome = ""
for (const candidate of chromeCandidates) {
  try { await access(candidate); chrome = candidate; break } catch {}
}
if (!chrome) throw new Error("Chrome/Chromium or Edge not found (set CHROME_PATH to override)")

const preview = await startPreview(0)
const profile = await mkdtemp(path.join(os.tmpdir(), "cli-team-cdp-"))
const child = spawn(chrome, [
  "--headless=new", "--disable-gpu", "--disable-extensions", "--disable-background-networking",
  "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=0",
  "--remote-allow-origins=*", `--user-data-dir=${profile}`, "about:blank",
], { stdio: "ignore", windowsHide: true })

async function waitForDevtools() {
  const file = path.join(profile, "DevToolsActivePort")
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { return (await readFile(file, "utf8")).split(/\r?\n/)[0] } catch {}
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error("DevToolsActivePort was not created")
}

const port = await waitForDevtools()
const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()
const socket = new WebSocket(version.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject })
let sequence = 0
const pending = new Map()
const exceptions = []
const securityErrors = []
socket.onmessage = event => {
  const message = JSON.parse(event.data)
  if (message.id && pending.has(message.id)) {
    const entry = pending.get(message.id)
    pending.delete(message.id)
    if (message.error) entry.reject(new Error(message.error.message))
    else entry.resolve(message.result)
  }
  if (message.method === "Runtime.exceptionThrown") exceptions.push(message.params.exceptionDetails)
  if (message.method === "Log.entryAdded" && message.params?.entry?.source === "security" && message.params?.entry?.level === "error") {
    securityErrors.push(message.params.entry.text)
  }
}
function send(method, params = {}, sessionId) {
  const id = ++sequence
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
  })
}

const { targetId } = await send("Target.createTarget", { url: "about:blank" })
const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true })
await send("Page.enable", {}, sessionId)
await send("Runtime.enable", {}, sessionId)
await send("Log.enable", {}, sessionId)

async function evaluate(expression) {
  const response = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId)
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.text)
  return response.result.value
}
async function evaluateApp(expression) {
  return await evaluate(`(() => { const doc = globalThis.document.querySelector('#app')?.contentDocument; if (!doc) return false; const document = doc; return (${expression}) })()`)
}
async function waitFor(expression, timeout = 10000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (await evaluateApp(expression)) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  let dbg = ""
  try {
    dbg = await evaluate(`(() => { const f=document.querySelector('#app'); const doc=f?.contentDocument; return JSON.stringify({href:location.href, frame:!!f, flow:!!doc?.querySelector('.flow-root'), text:doc?.body?.innerText?.slice(0,160)}) })()`)
  } catch {}
  throw new Error(`Timed out waiting for: ${expression} :: ${dbg} :: ${JSON.stringify(exceptions.slice(-1)).slice(0, 600)}`)
}
async function navigate(url, width, height) {
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }, sessionId)
  const navigation = await send("Page.navigate", { url }, sessionId)
  if (navigation.errorText) throw new Error(`Navigation failed: ${navigation.errorText}`)
  await waitFor(`document.readyState === 'complete' && document.body.textContent.includes('CLI 团队控制台')`)
}
async function noOverflow() {
  return await evaluateApp(`document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1`)
}

const themeContrastExpr = `(() => {
  const cs = getComputedStyle(document.documentElement);
  const parse = (input) => {
    const text = String(input).trim();
    if (text.indexOf('rgb') === 0) {
      const inner = text.slice(text.indexOf('(') + 1, text.lastIndexOf(')'));
      const p = inner.split(',').map((x) => parseFloat(x.trim()));
      return { rgb: [p[0], p[1], p[2]], a: p.length > 3 ? p[3] : 1 };
    }
    const h = text.replace('#', '');
    const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
    return { rgb: [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)), a: 1 };
  };
  const comp = (c, base) => (c.a >= 1 ? c.rgb : c.rgb.map((v, i) => v * c.a + base[i] * (1 - c.a)));
  const lum = (rgb) => { const l = rgb.map((v) => { const ch = v / 255; return ch <= 0.03928 ? ch / 12.92 : ((ch + 0.055) / 1.055) ** 2.4; }); return 0.2126 * l[0] + 0.7152 * l[1] + 0.0722 * l[2]; };
  const contrast = (a, b) => { const la = lum(a), lb = lum(b); const hi = Math.max(la, lb), lo = Math.min(la, lb); return (hi + 0.05) / (lo + 0.05); };
  const bg = parse(cs.getPropertyValue('--bg'));
  const surface = comp(parse(cs.getPropertyValue('--surface')), bg.rgb);
  const text = parse(cs.getPropertyValue('--text')).rgb;
  return { theme: document.documentElement.dataset.theme, vsSurface: contrast(text, surface), vsBg: contrast(text, bg.rgb), backdrop: cs.backdropFilter || '' };
})()`

const report = { mockOnly: true, cases: [], failed: [], exceptions, securityErrors: 0 }
try {
  // 1. Flow view & DAG canvas (desktop 1200x900)
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=graphite`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-root') && document.querySelectorAll('.flow-node').length === 6`)
  report.cases.push({ name: "flow-desktop-no-overflow", ok: true, noOverflow: await noOverflow() })
  report.cases.push({
    name: "flow-scoped-no-removed-drawers",
    ok: await evaluateApp(`!document.querySelector('[data-open-diff]') && !document.querySelector('[data-open-playbooks]') && !document.body.textContent.includes('旧会话任务')`),
  })
  report.cases.push({
    name: "view-tabs-three-nav",
    ok: await evaluateApp(`(() => {
      const tabs=[...document.querySelectorAll('.view-tab')];
      const texts=tabs.map(t=>(t.textContent||'').trim());
      return tabs.length === 3 && texts.some(t=>t.includes('流程')) && texts.some(t=>t.includes('对话')) && texts.some(t=>t.includes('设置'));
    })()`),
  })
  report.cases.push({
    name: "flow-canvas-ready-with-edges",
    ok: await evaluateApp(`!!document.querySelector('.flow-canvas[data-canvas-ready="true"]') && document.querySelectorAll('svg.flow-canvas-edges path').length >= 4`),
  })

  // Connection pill dot reflects data-state="connected" using --success color
  report.cases.push({
    name: "connection-pill-green-when-connected",
    ok: await evaluateApp(`(() => {
      const pill = document.querySelector('.connection-pill[data-state="connected"]');
      const dot = pill?.querySelector('.connection-dot');
      if (!dot) return false;
      const probe = document.createElement('span');
      probe.style.backgroundColor = 'var(--success)';
      document.body.appendChild(probe);
      const expected = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return getComputedStyle(dot).backgroundColor === expected;
    })()`),
  })

  // 2. Settings: 3-group ARIA APG tabs, keyboard nav, 3 user switches, 3+system solid themes
  await evaluateApp(`document.querySelector('.settings-btn')?.click()`)
  await waitFor(`!!document.querySelector('.settings-hub-nav[role="tablist"]')`)
  await waitFor(`(() => { const s = [...document.querySelectorAll('[data-provider-model]')].find(el => el.options.length > 1); return !!s; })()`)
  const modelAndAvatarCheck = await evaluateApp(`(() => {
    const pops = [...document.querySelectorAll('[data-avatar-popover]')];
    const triggers = [...document.querySelectorAll('[data-avatar-trigger]')];
    if (!pops.length || !triggers.length) return { ok: false, reason: 'missing-avatar-controls' };
    if (!pops.every((p) => p.hidden)) return { ok: false, reason: 'avatar-popover-not-collapsed' };
    triggers[0].click();
    const opened = !pops[0].hidden && triggers[0].getAttribute('aria-expanded') === 'true';
    triggers[0].click();
    const closed = pops[0].hidden && triggers[0].getAttribute('aria-expanded') === 'false';
    const sel = [...document.querySelectorAll('[data-provider-model]')].find((el) => el.options.length > 1);
    if (!sel) return { ok: false, reason: 'missing-model-options' };
    const nextOpt = [...sel.options].find((o) => o.value && o.value !== sel.value);
    if (!nextOpt) return { ok: false, reason: 'no-alternate-model' };
    sel.value = nextOpt.value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: opened && closed, reason: opened && closed ? '' : 'toggle-failed', picked: nextOpt.value };
  })()`)
  await waitFor(`!!document.querySelector('[data-autosave-state="saved"]')`)
  report.cases.push({
    name: "settings-provider-default-model-and-collapsed-avatar",
    ok: modelAndAvatarCheck.ok && await evaluateApp(`!document.querySelector('.toast-error')`),
    detail: modelAndAvatarCheck,
  })
  report.cases.push({
    name: "settings-three-aria-tabs-and-keyboard",
    ok: await evaluateApp(`(() => {
      const nav = document.querySelector('.settings-hub-nav');
      const tabs = [...nav.querySelectorAll('[role="tab"]')];
      const panels = [...document.querySelectorAll('[role="tabpanel"]')];
      if (tabs.length !== 3 || panels.length !== 3) return false;
      const keys = tabs.map((t) => t.dataset.settingsNav);
      if (keys.join(',') !== 'teams,appearance,safety') return false;
      const first = tabs[0];
      first.focus();
      first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      const active = tabs.find((t) => t.getAttribute('aria-selected') === 'true');
      const visible = panels.filter((p) => !p.hidden);
      return !!active && active.dataset.settingsNav === 'appearance' && visible.length === 1 && visible[0].id === active.getAttribute('aria-controls');
    })()`),
    noOverflow: await noOverflow(),
  })

  // Appearance tab: no redundant #setting-theme select, clicking card saves via { patch }
  await evaluateApp(`document.querySelector('.settings-hub-nav [data-settings-nav="appearance"]')?.click()`)
  await waitFor(`!!document.querySelector('[data-theme-card="paper"]')`)
  const noRedundantThemeSelect = await evaluateApp(`!document.querySelector('#setting-theme')`)
  await evaluateApp(`document.querySelector('[data-theme-card="paper"]')?.click()`)
  await waitFor(`document.documentElement.dataset.theme === 'paper' && !!document.querySelector('[data-autosave-state="saved"]')`)
  report.cases.push({
    name: "settings-theme-card-saves-via-patch",
    ok: noRedundantThemeSelect && await evaluateApp(`!document.querySelector('.toast-error')`),
  })

  // Check 3 solid themes + system contrast >= 4.5:1 and zero backdrop-filter
  await waitFor(`!!document.querySelector('[data-settings-panel="appearance"], [data-settings-nav="appearance"]')`)
  for (const themeId of ["graphite", "paper", "mist"]) {
    await navigate(`${preview.url}/?theme=${themeId === "graphite" ? "dark" : "light"}&view=flow&preset=${themeId}`, 1200, 900)
    await waitFor(`document.documentElement.dataset.theme === ${JSON.stringify(themeId)}`)
    const measured = await evaluateApp(themeContrastExpr)
    report.cases.push({
      name: `theme-${themeId}-solid-contrast`,
      ok: measured.theme === themeId && measured.vsSurface >= 4.5 && measured.vsBg >= 4.5 && !String(measured.backdrop).includes('blur'),
      detail: measured,
    })
  }
  // Legacy theme migration in UI ("forest" -> "graphite")
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=forest`, 1200, 900)
  await waitFor(`document.documentElement.dataset.theme === 'graphite'`)
  report.cases.push({ name: "legacy-theme-forest-migrates-to-graphite", ok: true })

  // High-contrast toggle hook
  report.cases.push({
    name: "high-contrast-attribute-applies",
    ok: await evaluateApp(`(() => {
      const before = getComputedStyle(document.documentElement).getPropertyValue('--text-3').trim();
      document.documentElement.dataset.contrast = 'high';
      const after = getComputedStyle(document.documentElement).getPropertyValue('--text-3').trim();
      delete document.documentElement.dataset.contrast;
      return !!before && !!after && before !== after;
    })()`),
  })

  // Safety tab: 3 user switches, no WSL/mergeWorktreeReview switches
  await evaluateApp(`document.querySelector('.settings-btn')?.click()`)
  await waitFor(`!!document.querySelector('.settings-hub-nav [data-settings-nav="safety"]')`)
  await evaluateApp(`document.querySelector('.settings-hub-nav [data-settings-nav="safety"]')?.click()`)
  await waitFor(`document.querySelectorAll('input[data-feature-switch]').length === 3`)
  report.cases.push({
    name: "settings-exactly-three-user-switches",
    ok: await evaluateApp(`(() => {
      const names = [...document.querySelectorAll('input[data-feature-switch]')].map((i) => i.dataset.featureSwitch).sort();
      return names.join(',') === 'antigravityAcpTransport,doubaoAcpTransport,taskWatchdog';
    })()`),
  })

  // 3. Chat read-only mode disables write buttons
  await navigate(`${preview.url}/?theme=dark&view=chat&preset=graphite&readOnly=1`, 1200, 900)
  await waitFor(`!!document.querySelector('.chat-view')`)
  report.cases.push({
    name: "readonly-chat-disables-write-actions",
    ok: await evaluateApp(`(() => {
      const bar = document.querySelector('[data-readonly-bar]');
      const send = [...document.querySelectorAll('.chat-actions button')].find(b => b.textContent?.includes('发送'));
      return !!bar && !bar.hidden && !!send && send.disabled === true;
    })()`),
  })

  // 3b. Chat cwd options auto-filled, no duplicate default chips, more panel resources & delegate toggle
  await navigate(`${preview.url}/?theme=dark&view=chat&preset=graphite`, 1200, 900)
  await waitFor(`!!document.querySelector('.chat-view') && (document.querySelector('#chat-cwd-root')?.options?.length || 0) >= 2`)
  report.cases.push({
    name: "chat-cwd-options-and-no-duplicate-chips",
    ok: await evaluateApp(`(() => {
      const sel = document.querySelector('#chat-cwd-root');
      const chips = document.querySelector('.chat-active-chips');
      return !!sel && sel.options.length >= 2 && !!sel.value && !!chips && chips.children.length === 0;
    })()`),
  })
  await evaluateApp(`document.querySelector('[data-chat-more-toggle]')?.click()`)
  await waitFor(`!document.querySelector('.chat-more-panel')?.hidden && document.querySelectorAll('[data-chat-skill]').length >= 1`)
  const delegateHiddenBefore = await evaluateApp(`![...document.querySelector('#chat-session').options].some((o) => (o.textContent || '').includes('审查认证边界'))`)
  await evaluateApp(`(() => { const el = document.querySelector('[data-chat-show-delegate]'); if (!el) return; el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); })()`)
  await waitFor(`[...document.querySelector('#chat-session').options].some((o) => (o.textContent || '').includes('审查认证边界'))`)
  report.cases.push({
    name: "chat-more-panel-resources-and-delegate-toggle",
    ok: delegateHiddenBefore,
  })

  // 4. Narrow drawer / mobile widths zero overflow
  for (const [w, h, view] of [[480, 900, "flow"], [320, 700, "flow"], [480, 900, "chat"]]) {
    await navigate(`${preview.url}/?theme=dark&view=${view}&preset=graphite`, w, h)
    await waitFor(view === "flow" ? `!!document.querySelector('.flow-root')` : `!!document.querySelector('.chat-view')`)
    report.cases.push({ name: `narrow-${view}-${w}-no-overflow`, ok: true, noOverflow: await noOverflow() })
  }
  await evaluateApp(`document.querySelector('.settings-btn')?.click()`)
  await waitFor(`!!document.querySelector('.settings-hub')`)
  report.cases.push({ name: "narrow-settings-480-no-overflow", ok: true, noOverflow: await noOverflow() })

  // 5. Strict MCP App CSP renders non-empty DOM with 0 security errors
  const cspBefore = securityErrors.length
  const exBefore = exceptions.length
  await send("Page.navigate", { url: `${preview.url}/app?csp=strict` }, sessionId)
  let mountedLen = 0
  for (let i = 0; i < 60; i += 1) {
    mountedLen = await evaluate(`document.querySelector('#app')?.innerHTML?.length || 0`)
    if (mountedLen > 0) break
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  report.cases.push({
    name: "strict-mcp-app-csp-renders-nonempty-dom",
    ok: mountedLen > 0 && securityErrors.length === cspBefore && exceptions.length === exBefore,
  })

  report.securityErrors = securityErrors.length
  report.failed = report.cases.filter((item) => item.ok === false || item.noOverflow === false)
  report.ok = report.failed.length === 0 && exceptions.length === 0 && securityErrors.length === 0
  await writeFile(path.join(artifacts, "ui-check.json"), JSON.stringify(report, null, 2))
  if (!report.ok) throw new Error(`UI checks failed: ${JSON.stringify({ failed: report.failed, exceptions: exceptions.length, securityErrors: securityErrors.length })}`)
  console.log(`UI interaction checks passed (mock only): ${report.cases.length} cases, securityErrors=0`)
} finally {
  socket.close()
  if (child.exitCode === null && child.signalCode === null) {
    await new Promise(resolve => {
      child.once("close", resolve)
      child.kill()
    })
  }
  await new Promise(resolve => preview.server.close(resolve))
  await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }).catch(() => undefined)
}
