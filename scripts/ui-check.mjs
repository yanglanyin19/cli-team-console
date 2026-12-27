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

// Full-DOM visible backdrop-filter scan (solid themes must have zero visible
// glass nodes; future optical modes may allow up to 4 non-nested nodes).
const visibleBackdropScanExpr = `(() => {
  const glass = [];
  for (const el of document.querySelectorAll('*')) {
    if (el.hidden) continue;
    if (el.closest('[hidden]')) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    const backdrop = cs.backdropFilter || cs.webkitBackdropFilter || '';
    if (!backdrop || backdrop === 'none') continue;
    glass.push({ el, backdrop });
  }
  const glassSet = new Set(glass.map((item) => item.el));
  let maxDepth = 0;
  for (const { el } of glass) {
    let depth = 0;
    for (let node = el; node; node = node.parentElement) {
      if (glassSet.has(node)) depth += 1;
    }
    if (depth > maxDepth) maxDepth = depth;
  }
  const samples = glass.slice(0, 5).map(({ el, backdrop }) => ({
    tag: el.tagName.toLowerCase(),
    id: el.id || '',
    className: typeof el.className === 'string' ? el.className : '',
    backdrop,
  }));
  return { count: glass.length, maxDepth, samples };
})()`

const SOLID_THEME_MAX_BACKDROP = 0
const OPTICAL_THEME_MAX_BACKDROP = 4

// 0.27.0 palette contrast: primary (--ink-1 / --text) and tertiary (--ink-3 /
// --text-3) must both hit WCAG 4.5:1 against --bg and --surface.
const paletteContrastExpr = `(() => {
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
  const ratio = (a, b) => { const la = lum(a), lb = lum(b); const hi = Math.max(la, lb), lo = Math.min(la, lb); return (hi + 0.05) / (lo + 0.05); };
  const bgColor = parse(cs.getPropertyValue('--bg'));
  const bg = bgColor.rgb;
  const surface = comp(parse(cs.getPropertyValue('--surface')), bg);
  const ink1 = parse(cs.getPropertyValue('--ink-1')).rgb;
  const ink3 = parse(cs.getPropertyValue('--ink-3')).rgb;
  const text = parse(cs.getPropertyValue('--text')).rgb;
  const text3 = parse(cs.getPropertyValue('--text-3')).rgb;
  return {
    palette: document.documentElement.dataset.palette,
    material: document.documentElement.dataset.material,
    themeAlias: document.documentElement.dataset.theme,
    ink1VsBg: ratio(ink1, bg),
    ink1VsSurface: ratio(ink1, surface),
    ink3VsBg: ratio(ink3, bg),
    ink3VsSurface: ratio(ink3, surface),
    textVsBg: ratio(text, bg),
    text3VsSurface: ratio(text3, surface),
    colors: {
      bg: cs.getPropertyValue('--bg').trim(),
      surface: cs.getPropertyValue('--surface').trim(),
      ink1: cs.getPropertyValue('--ink-1').trim(),
      ink3: cs.getPropertyValue('--ink-3').trim(),
    },
    colorScheme: document.documentElement.style.colorScheme || cs.colorScheme || '',
  };
})()`

const nodataImageScanExpr = `(() => {
  const bad = [];
  for (const el of document.querySelectorAll('*')) {
    for (const attr of ['src', 'href', 'poster', 'srcset']) {
      const value = el.getAttribute ? (el.getAttribute(attr) || '') : '';
      if (/data:image/i.test(value)) bad.push({ tag: el.tagName.toLowerCase(), attr, sample: value.slice(0, 60) });
    }
    const style = getComputedStyle(el);
    if (/data:image/i.test(style.backgroundImage || '')) {
      bad.push({ tag: el.tagName.toLowerCase(), attr: 'background-image', sample: String(style.backgroundImage).slice(0, 60) });
    }
  }
  for (const sheet of document.styleSheets) {
    try {
      for (const rule of sheet.cssRules) {
        if (/data:image/i.test(rule.cssText)) bad.push({ tag: 'stylesheet', attr: 'cssRule', sample: rule.cssText.slice(0, 60) });
      }
    } catch {}
  }
  return {
    badCount: bad.length,
    bad: bad.slice(0, 5),
    imgCount: document.querySelectorAll('img').length,
    mountedLength: document.querySelector('#app')?.innerHTML?.length || 0,
    colorScheme: document.documentElement.style.colorScheme || '',
  };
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
    const backdropScan = await evaluateApp(visibleBackdropScanExpr)
    const optical = await evaluateApp(`document.documentElement.dataset.optics === 'optical'`)
    const backdropOk = optical
      ? backdropScan.count <= OPTICAL_THEME_MAX_BACKDROP && backdropScan.maxDepth <= 1
      : backdropScan.count === SOLID_THEME_MAX_BACKDROP
    report.cases.push({
      name: `theme-${themeId}-solid-contrast`,
      ok: measured.theme === themeId && measured.vsSurface >= 4.5 && measured.vsBg >= 4.5 && !String(measured.backdrop).includes('blur') && backdropOk,
      detail: { ...measured, backdropScan, optical },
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

  // 4b. Preview query appearance dimensions + legacy preset compatibility
  await navigate(`${preview.url}/?theme=dark&view=flow&material=liquid-glass&palette=warm&accent=amber`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-root') && document.documentElement.dataset.material === 'liquid-glass' && document.documentElement.dataset.palette === 'warm' && document.documentElement.dataset.accent === 'amber'`)
  const queryAppearance = await evaluateApp(`(() => ({
    material: document.documentElement.dataset.material,
    palette: document.documentElement.dataset.palette,
    accent: document.documentElement.dataset.accent,
    theme: document.documentElement.dataset.theme,
    accentValue: document.documentElement.style.getPropertyValue('--accent').trim(),
  }))()`)
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=forest`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-root') && document.documentElement.dataset.palette === 'obsidian'`)
  const legacyPreset = await evaluateApp(`(() => ({
    palette: document.documentElement.dataset.palette,
    theme: document.documentElement.dataset.theme,
    material: document.documentElement.dataset.material,
    accent: document.documentElement.dataset.accent,
  }))()`)
  report.cases.push({
    name: "preview-query-appearance-and-legacy-preset",
    ok: queryAppearance.material === "liquid-glass" && queryAppearance.palette === "warm" && queryAppearance.accent === "amber"
      && queryAppearance.accentValue === "#fbbf24"
      && legacyPreset.palette === "obsidian" && legacyPreset.theme === "graphite"
      && legacyPreset.material === "obsidian-prism" && legacyPreset.accent === "cobalt",
    detail: { queryAppearance, legacyPreset },
  })

  // 4c. Full-DOM visible backdrop-filter matrix: solid=0, 3 optical materials <=4 and maxDepth<=1
  for (const material of ["solid", "obsidian-prism", "liquid-glass", "frosted-glass"]) {
    await navigate(`${preview.url}/?theme=dark&view=chat&material=${material}&palette=obsidian&accent=cobalt`, 1200, 900)
    await waitFor(`!!document.querySelector('.chat-view') && document.documentElement.dataset.material === ${JSON.stringify(material)}`)
    await evaluateApp(`document.querySelector('[data-flow-drawer-toggle]')?.click()`)
    await waitFor(`document.querySelector('#flow-drawer')?.dataset.open === 'true' && !!document.querySelector('#flow-drawer .flow-root')`)
    const scan = await evaluateApp(visibleBackdropScanExpr)
    const optical = await evaluateApp(`document.documentElement.dataset.optics === 'optical'`)
    const expectOptical = material !== "solid"
    const ok = optical === expectOptical
      && (expectOptical
        ? scan.count >= 1 && scan.count <= OPTICAL_THEME_MAX_BACKDROP && scan.maxDepth <= 1
        : scan.count === SOLID_THEME_MAX_BACKDROP)
    report.cases.push({
      name: `material-${material}-backdrop-scan`,
      ok,
      detail: { material, optical, count: scan.count, maxDepth: scan.maxDepth, samples: scan.samples },
    })
  }

  // 4d. Four base palettes: primary + tertiary text >= 4.5:1 vs --bg and --surface
  for (const [palette, theme] of [["obsidian", "dark"], ["warm", "dark"], ["crystal", "light"], ["alabaster", "light"]]) {
    await navigate(`${preview.url}/?theme=${theme}&view=flow&material=solid&palette=${palette}&accent=cobalt`, 1200, 900)
    await waitFor(`!!document.querySelector('.flow-root') && document.documentElement.dataset.palette === ${JSON.stringify(palette)} && document.documentElement.dataset.material === 'solid'`)
    const measured = await evaluateApp(paletteContrastExpr)
    const ratios = [
      measured.ink1VsBg, measured.ink1VsSurface,
      measured.ink3VsBg, measured.ink3VsSurface,
      measured.textVsBg, measured.text3VsSurface,
    ]
    report.cases.push({
      name: `palette-${palette}-contrast`,
      ok: measured.palette === palette && ratios.every((value) => value >= 4.5),
      detail: {
        palette,
        themeAlias: measured.themeAlias,
        ink1VsBg: Number(measured.ink1VsBg.toFixed(2)),
        ink1VsSurface: Number(measured.ink1VsSurface.toFixed(2)),
        ink3VsBg: Number(measured.ink3VsBg.toFixed(2)),
        ink3VsSurface: Number(measured.ink3VsSurface.toFixed(2)),
        minRatio: Number(Math.min(...ratios).toFixed(2)),
        colors: measured.colors,
        colorScheme: measured.colorScheme,
      },
    })
  }

  // 4e. Chat syncStream / unchanged polling: no DOM rebuild and zero Web Storage writes
  await navigate(`${preview.url}/?theme=dark&view=chat&material=solid&palette=obsidian&accent=cobalt`, 1200, 900)
  await waitFor(`!!document.querySelector('.chat-view') && (document.querySelector('#chat-session')?.options?.length || 0) >= 2`)
  await evaluateApp(`(() => { const s = document.querySelector('#chat-session'); const opt = [...s.options].find((o) => o.value); if (!opt) return false; s.value = opt.value; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`)
  await waitFor(`document.querySelectorAll('.chat-stream > *').length >= 1`)
  const streamBaseline = await evaluateApp(`(() => {
    const frameWindow = document.defaultView;
    const stream = document.querySelector('.chat-stream');
    frameWindow.__uiCheckStreamMutations = 0;
    frameWindow.__uiCheckStorageWrites = 0;
    const Observable = frameWindow.MutationObserver || MutationObserver;
    frameWindow.__uiCheckStreamObserver = new Observable(() => { frameWindow.__uiCheckStreamMutations += 1; });
    frameWindow.__uiCheckStreamObserver.observe(stream, { childList: true, subtree: true, characterData: true });
    const storageProto = frameWindow.Storage?.prototype;
    if (storageProto && !frameWindow.__uiCheckStoragePatched) {
      frameWindow.__uiCheckStoragePatched = true;
      for (const name of ['setItem', 'removeItem', 'clear']) {
        const original = storageProto[name];
        if (typeof original === 'function') {
          storageProto[name] = function (...args) {
            frameWindow.__uiCheckStorageWrites += 1;
            return original.apply(this, args);
          };
        }
      }
    }
    return { children: stream.children.length, html: stream.innerHTML.length, storageKeys: frameWindow.localStorage.length + frameWindow.sessionStorage.length };
  })()`)
  const snapshotCallsStart = await evaluate(`window.__snapshotCalls || 0`)
  const snapshotUnchangedStart = await evaluate(`window.__snapshotUnchangedCalls || 0`)
  const pollDeadline = Date.now() + 8000
  while (Date.now() < pollDeadline) {
    const calls = await evaluate(`window.__snapshotCalls || 0`)
    const unchanged = await evaluate(`window.__snapshotUnchangedCalls || 0`)
    if (calls >= snapshotCallsStart + 2 && unchanged >= snapshotUnchangedStart + 2) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const pollDelta = await evaluate(`({ calls: (window.__snapshotCalls || 0), unchanged: (window.__snapshotUnchangedCalls || 0) })`)
  const unchangedPollState = await evaluateApp(`(() => { const frameWindow = document.defaultView; const stream = document.querySelector('.chat-stream'); return { mutations: frameWindow.__uiCheckStreamMutations || 0, storageWrites: frameWindow.__uiCheckStorageWrites || 0, storageKeys: frameWindow.localStorage.length + frameWindow.sessionStorage.length, children: stream.children.length, htmlLength: stream.innerHTML.length }; })()`)
  report.cases.push({
    name: "chat-unchanged-poll-stream-no-paint-no-storage",
    ok: pollDelta.calls >= snapshotCallsStart + 2 && pollDelta.unchanged >= snapshotUnchangedStart + 2
      && unchangedPollState.mutations === 0
      && unchangedPollState.storageWrites === 0 && unchangedPollState.storageKeys === 0
      && unchangedPollState.children === streamBaseline.children && unchangedPollState.htmlLength === streamBaseline.html,
    detail: { snapshotCallsStart, snapshotUnchangedStart, pollDelta, streamBaseline, unchangedPollState },
  })
  // Direct repeated no-op snapshot patches (same tasks/events, bumped revision) must keep stream DOM identical.
  const duplicatePosts = await evaluate(`(() => {
    const frame = globalThis.document.querySelector('#app');
    if (!frame || !frame.contentWindow) return 0;
    const base = JSON.parse(JSON.stringify(snapshot));
    let count = 0;
    for (let i = 1; i <= 3; i += 1) {
      base.revision = snapshot.revision + i;
      frame.contentWindow.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { content: [], structuredContent: { ...base, view: '预览重复' } } }, '*');
      count += 1;
    }
    return count;
  })()`)
  await new Promise(resolve => setTimeout(resolve, 350))
  const idempotentState = await evaluateApp(`(() => { const frameWindow = document.defaultView; const stream = document.querySelector('.chat-stream'); return { mutations: frameWindow.__uiCheckStreamMutations || 0, storageWrites: frameWindow.__uiCheckStorageWrites || 0, storageKeys: frameWindow.localStorage.length + frameWindow.sessionStorage.length, children: stream.children.length, htmlLength: stream.innerHTML.length }; })()`)
  report.cases.push({
    name: "chat-syncstream-repeated-snapshot-idempotent",
    ok: duplicatePosts === 3 && idempotentState.mutations === 0 && idempotentState.storageWrites === 0
      && idempotentState.storageKeys === 0
      && idempotentState.children === streamBaseline.children && idempotentState.htmlLength === streamBaseline.html,
    detail: { duplicatePosts, streamBaseline, idempotentState },
  })

  // 4f. Chat solo/team mode switch, participant capsule bar, gear override popover
  await navigate(`${preview.url}/?theme=dark&view=chat&material=solid&palette=obsidian&accent=cobalt`, 1200, 900)
  await waitFor(`!!document.querySelector('.chat-view') && (document.querySelectorAll('#chat-model option').length || 0) > 1`)
  await evaluateApp(`document.querySelector('[data-chat-mode-toggle="team"]')?.click()`)
  await waitFor(`document.querySelector('.chat-view')?.dataset.chatMode === 'team' && document.querySelectorAll('[data-team-bar] [data-team-member]').length >= 2`)
  const teamModeCheck = await evaluateApp(`(() => {
    const root = document.querySelector('.chat-view');
    const bar = document.querySelector('[data-team-bar]');
    const params = document.querySelector('[data-chat-params]');
    const members = [...document.querySelectorAll('[data-team-bar] [data-team-member]')];
    const chips = [...document.querySelectorAll('[data-team-bar] [data-team-chip]')];
    const selected = chips.filter((c) => c.getAttribute('aria-pressed') === 'true');
    if (!root || !bar || !params || members.length < 2 || chips.length < 2) return { ok: false, reason: 'missing-elements' };
    const rt = document.querySelector('[data-team-mode="roundtable"]');
    rt?.click();
    const roundtable = rt?.getAttribute('aria-checked') === 'true' && document.querySelector('[data-team-mode="parallel"]')?.getAttribute('aria-checked') === 'false';
    document.querySelector('[data-team-mode="parallel"]')?.click();
    const parallel = document.querySelector('[data-team-mode="parallel"]')?.getAttribute('aria-checked') === 'true';
    const first = chips[0];
    const before = first.getAttribute('aria-pressed') === 'true';
    first.click();
    const toggled = (first.getAttribute('aria-pressed') === 'true') !== before && first.classList.contains('is-selected') !== before;
    first.click();
    const restored = (first.getAttribute('aria-pressed') === 'true') === before;
    const teamVisible = bar.hidden === false && params.hidden === true;
    document.querySelector('[data-chat-mode-toggle="solo"]')?.click();
    const solo = root.dataset.chatMode === 'solo' && bar.hidden === true && params.hidden === false
      && document.querySelector('[data-chat-mode-toggle="solo"]')?.getAttribute('aria-pressed') === 'true';
    return { ok: teamVisible && roundtable && parallel && toggled && restored && solo && selected.length >= 1, teamVisible, roundtable, parallel, toggled, restored, solo, selected: selected.length };
  })()`)
  report.cases.push({
    name: "chat-solo-team-mode-and-participant-bar",
    ok: teamModeCheck.ok,
    detail: teamModeCheck,
  })
  await evaluateApp(`document.querySelector('[data-chat-mode-toggle="team"]')?.click()`)
  await waitFor(`document.querySelector('.chat-view')?.dataset.chatMode === 'team' && document.querySelectorAll('[data-team-bar] [data-team-member]').length >= 2`)
  const overrideCheck = await evaluateApp(`(() => {
    const first = document.querySelector('[data-team-bar] [data-team-member]');
    const pid = first?.dataset.teamMember;
    if (!pid) return { ok: false, reason: 'no-member' };
    const gear = document.querySelector('[data-member-settings="' + pid + '"]');
    const pop = document.querySelector('[data-member-override="' + pid + '"]');
    const cb = document.querySelector('[data-member-use-default="' + pid + '"]');
    const dot = document.querySelector('[data-override-dot="' + pid + '"]');
    const modelSel = document.querySelector('[data-member-model="' + pid + '"]');
    const probe = document.createElement('span');
    probe.style.backgroundColor = 'var(--warn)';
    document.body.appendChild(probe);
    const warnColor = getComputedStyle(probe).backgroundColor;
    probe.remove();
    if (!gear || !pop || !cb || !dot || !modelSel) return { ok: false, reason: 'missing-controls', pid };
    gear.click();
    const opened = pop.hidden === false && gear.getAttribute('aria-expanded') === 'true' && modelSel.disabled === true && cb.checked === true;
    cb.checked = false;
    cb.dispatchEvent(new Event('change', { bubbles: true }));
    const overridden = first.dataset.overridden === 'true' && dot.hidden === false
      && getComputedStyle(dot).backgroundColor === warnColor && gear.classList.contains('has-override') && modelSel.disabled === false;
    cb.checked = true;
    cb.dispatchEvent(new Event('change', { bubbles: true }));
    const cleared = first.dataset.overridden === 'false' && dot.hidden === true && !gear.classList.contains('has-override');
    gear.click();
    const closed = pop.hidden === true && gear.getAttribute('aria-expanded') === 'false';
    return { ok: opened && overridden && cleared && closed, pid, opened, overridden, cleared, closed, warnColor };
  })()`)
  report.cases.push({
    name: "chat-team-member-override-popover-amber-dot",
    ok: overrideCheck.ok,
    detail: overrideCheck,
  })

  // 4g. Chat right-side flow drawer collapse / expand
  await navigate(`${preview.url}/?theme=dark&view=chat&material=solid&palette=obsidian&accent=cobalt`, 1200, 900)
  await waitFor(`!!document.querySelector('.chat-view') && !document.querySelector('#flow-drawer')?.hidden`)
  const drawerBefore = await evaluateApp(`(() => {
    const d = document.querySelector('#flow-drawer');
    const b = d?.querySelector('.flow-drawer-body');
    const t = document.querySelector('[data-flow-drawer-toggle]');
    const cb = document.querySelector('.controlbar')?.getBoundingClientRect();
    const sb = document.querySelector('.statusbar')?.getBoundingClientRect();
    const st = document.querySelector('[data-view-tab="settings"]')?.getBoundingClientRect();
    const dr = d?.getBoundingClientRect();
    return {
      visible: !!d && !d.hidden,
      open: d?.dataset.open,
      bodyHidden: b?.hidden,
      width: dr ? Math.round(dr.width) : 0,
      height: dr ? Math.round(dr.height) : 0,
      top: dr ? Math.round(dr.top) : 0,
      bottom: dr ? Math.round(dr.bottom) : 0,
      controlbarBottom: cb ? Math.round(cb.bottom) : 0,
      statusbarTop: sb ? Math.round(sb.top) : 0,
      settingsRight: st ? Math.round(st.right) : 0,
      expanded: t?.getAttribute('aria-expanded'),
    };
  })()`)
  await evaluateApp(`document.querySelector('[data-flow-drawer-toggle]')?.click()`)
  await waitFor(`document.querySelector('#flow-drawer')?.dataset.open === 'true' && document.querySelector('#flow-drawer .flow-drawer-body')?.hidden === false && !!document.querySelector('#flow-drawer .flow-root')`)
  const drawerExpanded = await evaluateApp(`(() => {
    const d = document.querySelector('#flow-drawer');
    const b = d.querySelector('.flow-drawer-body');
    const t = document.querySelector('[data-flow-drawer-toggle]');
    const cb = document.querySelector('.controlbar')?.getBoundingClientRect();
    const sb = document.querySelector('.statusbar')?.getBoundingClientRect();
    const dr = d.getBoundingClientRect();
    return {
      open: d.dataset.open,
      bodyHidden: b.hidden,
      width: Math.round(dr.width),
      top: Math.round(dr.top),
      bottom: Math.round(dr.bottom),
      controlbarBottom: cb ? Math.round(cb.bottom) : 0,
      statusbarTop: sb ? Math.round(sb.top) : 0,
      expanded: t?.getAttribute('aria-expanded'),
      nodes: d.querySelectorAll('.flow-node').length,
      contentChildren: d.querySelector('.flow-drawer-scroll')?.children.length ?? 0,
    };
  })()`)
  await evaluateApp(`document.querySelector('#flow-drawer .flow-drawer-close')?.click()`)
  await waitFor(`document.querySelector('#flow-drawer')?.dataset.open === 'false' && document.querySelector('#flow-drawer .flow-drawer-body')?.hidden === true`)
  const drawerCollapsed = await evaluateApp(`(() => {
    const d = document.querySelector('#flow-drawer');
    const b = d.querySelector('.flow-drawer-body');
    const t = document.querySelector('[data-flow-drawer-toggle]');
    const dr = d.getBoundingClientRect();
    return { open: d.dataset.open, bodyHidden: b.hidden, width: Math.round(dr.width), height: Math.round(dr.height), expanded: t?.getAttribute('aria-expanded'), contentChildren: d.querySelector('.flow-drawer-scroll')?.children.length ?? 0 };
  })()`)
  report.cases.push({
    name: "chat-flow-drawer-collapse-expand",
    ok: drawerBefore.visible && drawerBefore.open === "false" && drawerBefore.bodyHidden === true && drawerBefore.width <= 60
      && drawerBefore.height > 0 && drawerBefore.height <= 140
      && drawerBefore.top >= drawerBefore.controlbarBottom - 1 && drawerBefore.bottom <= drawerBefore.statusbarTop + 1
      && drawerExpanded.open === "true" && drawerExpanded.bodyHidden === false && drawerExpanded.width >= 300 && drawerExpanded.width <= 340
      && drawerExpanded.top >= drawerExpanded.controlbarBottom - 1 && drawerExpanded.bottom <= drawerExpanded.statusbarTop + 1
      && drawerExpanded.nodes >= 1 && drawerExpanded.contentChildren >= 1 && drawerExpanded.expanded === "true"
      && drawerCollapsed.open === "false" && drawerCollapsed.bodyHidden === true && drawerCollapsed.width <= 60
      && drawerCollapsed.height > 0 && drawerCollapsed.height <= 140
      && drawerCollapsed.contentChildren === 0 && drawerCollapsed.expanded === "false",
    detail: { drawerBefore, drawerExpanded, drawerCollapsed },
  })

  // 4g-2. Preview mock team_conductor_meeting accepts optional workerOverrides
  await evaluateApp(`(() => {
    const win = document.defaultView;
    win.__uiCheckMeetingResponse = null;
    win.__uiCheckMeetingListener = (event) => {
      if (event.data && typeof event.data.id === 'string' && event.data.id.startsWith('ui-check-meeting-')) win.__uiCheckMeetingResponse = event.data;
    };
    win.addEventListener('message', win.__uiCheckMeetingListener);
    return true;
  })()`)
  await evaluate(`(() => {
    const frame = globalThis.document.querySelector('#app');
    const id = 'ui-check-meeting-' + Date.now();
    const data = {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: {
        name: 'team_conductor_meeting',
        arguments: {
          topic: '覆写测试会议',
          conductorProviderId: 'claude',
          workerProviderIds: ['claude', 'codex'],
          workerOverrides: { codex: { model: 'gpt-5.5-mini', reasoningEffort: 'high', contextWindow: '400k' } },
          readOnly: true,
        },
      },
    };
    globalThis.dispatchEvent(new MessageEvent('message', { data, source: frame.contentWindow, origin: globalThis.location.origin }));
    return id;
  })()`)
  await new Promise(resolve => setTimeout(resolve, 150))
  const meetingResponse = await evaluateApp(`(() => {
    const win = document.defaultView;
    const r = win.__uiCheckMeetingResponse;
    win.removeEventListener('message', win.__uiCheckMeetingListener);
    if (!r) return null;
    const tasks = r.result?.structuredContent?.tasks ?? [];
    return {
      isError: Boolean(r.result?.isError),
      workerOverrides: r.result?.structuredContent?.meeting?.workerOverrides ?? null,
      tasks: tasks.map((t) => ({ providerId: t.providerId, model: t.model, reasoningEffort: t.reasoningEffort, contextWindow: t.contextWindow })),
    };
  })()`)
  const codexTask = meetingResponse?.tasks?.find((t) => t.providerId === "codex")
  report.cases.push({
    name: "preview-meeting-mock-accepts-worker-overrides",
    ok: Boolean(meetingResponse) && meetingResponse.isError === false
      && meetingResponse.tasks?.length === 2
      && codexTask?.model === "gpt-5.5-mini" && codexTask?.reasoningEffort === "high" && codexTask?.contextWindow === "400k"
      && Boolean(meetingResponse.workerOverrides && meetingResponse.workerOverrides.codex),
    detail: meetingResponse,
  })

  // 4h. Settings 3-tab four-dimension controls: patch-only saves and focus-preserving sliders
  await navigate(`${preview.url}/?theme=dark&view=flow&material=solid&palette=obsidian&accent=cobalt`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-root') && !!document.querySelector('.settings-btn')`)
  await evaluateApp(`document.querySelector('.settings-btn')?.click()`)
  await waitFor(`!!document.querySelector('.settings-hub-nav')`)
  await evaluateApp(`document.querySelector('.settings-hub-nav [data-settings-nav="appearance"]')?.click()`)
  await waitFor(`!!document.querySelector('[data-material-card="solid"]') && !!document.querySelector('[data-palette-card="obsidian"]')`)
  const settingsControls = await evaluateApp(`(() => ({
    tabs: [...document.querySelectorAll('.settings-hub-nav [role="tab"]')].map((t) => t.dataset.settingsNav),
    materials: [...document.querySelectorAll('[data-material-card]')].map((n) => n.dataset.materialCard),
    palettes: [...document.querySelectorAll('[data-palette-card]')].map((n) => n.dataset.paletteCard),
    accents: [...document.querySelectorAll('[data-accent-card]')].map((n) => n.dataset.accentCard),
    colorPicker: !!document.querySelector('[data-accent-color-picker]'),
    blurSliders: document.querySelectorAll('[data-glass-blur]').length,
    prismSliders: document.querySelectorAll('[data-prism-intensity]').length,
  }))()`)
  const sortedEq = (a, b) => a.length === b.length && [...a].sort().join(",") === [...b].sort().join(",")
  report.cases.push({
    name: "settings-four-dimension-controls-present",
    ok: settingsControls.tabs.join(",") === "teams,appearance,safety"
      && sortedEq(settingsControls.materials, ["obsidian-prism", "liquid-glass", "frosted-glass", "solid"])
      && sortedEq(settingsControls.palettes, ["obsidian", "warm", "crystal", "alabaster"])
      && sortedEq(settingsControls.accents, ["cobalt", "cyan", "amber", "emerald", "iris"])
      && settingsControls.colorPicker && settingsControls.blurSliders === 1 && settingsControls.prismSliders === 1,
    detail: settingsControls,
  })
  const patchStart = await evaluate(`Array.isArray(window.__configPatches) ? window.__configPatches.length : 0`)
  await evaluateApp(`document.querySelector('[data-material-card="liquid-glass"]')?.click()`)
  await waitFor(`document.documentElement.dataset.material === 'liquid-glass' && document.querySelector('[data-autosave-state="saved"]') !== null && (window.__configPatches?.length || 0) > ${patchStart}`)
  const materialPatch = await evaluate(`window.__configPatches?.at(-1) ?? null`)
  await waitFor(`!!document.querySelector('[data-palette-card="warm"]')`)
  await evaluateApp(`document.querySelector('[data-palette-card="warm"]')?.click()`)
  await waitFor(`document.documentElement.dataset.palette === 'warm' && document.querySelector('[data-autosave-state="saved"]') !== null && (window.__configPatches?.length || 0) > ${patchStart + 1}`)
  const palettePatch = await evaluate(`window.__configPatches?.at(-1) ?? null`)
  await waitFor(`!!document.querySelector('[data-accent-card="amber"]')`)
  await evaluateApp(`document.querySelector('[data-accent-card="amber"]')?.click()`)
  await waitFor(`document.documentElement.dataset.accent === 'amber' && document.querySelector('[data-autosave-state="saved"]') !== null && (window.__configPatches?.length || 0) > ${patchStart + 2}`)
  const accentPatch = await evaluate(`window.__configPatches?.at(-1) ?? null`)
  const isSinglePatch = (patch, key, value) => patch && Object.keys(patch).join(",") === "appearance"
    && patch.appearance && Object.keys(patch.appearance).join(",") === key && patch.appearance[key] === value
  report.cases.push({
    name: "settings-four-dimensions-patch-save",
    ok: isSinglePatch(materialPatch, "material", "liquid-glass")
      && isSinglePatch(palettePatch, "palette", "warm")
      && isSinglePatch(accentPatch, "accentPreset", "amber")
      && await evaluateApp(`document.documentElement.dataset.material === 'liquid-glass' && document.documentElement.dataset.palette === 'warm' && document.documentElement.dataset.accent === 'amber' && document.documentElement.style.getPropertyValue('--accent').trim() === '#fbbf24' && !document.querySelector('.toast-error')`),
    detail: { materialPatch, palettePatch, accentPatch },
  })
  // Optical sliders: live preview + debounced patch save must keep focus and DOM identity.
  await waitFor(`!!document.querySelector('[data-glass-blur]')`)
  await evaluateApp(`(() => {
    const inp = document.querySelector('[data-glass-blur]');
    inp.__uiCheckKeep = 'glass-blur';
    inp.focus();
    inp.value = '36';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    return document.activeElement === inp;
  })()`)
  const blurPreview = await evaluateApp(`(() => ({ focused: document.activeElement === document.querySelector('[data-glass-blur]'), css: getComputedStyle(document.documentElement).getPropertyValue('--glass-blur').trim() }))()`)
  await evaluateApp(`(() => {
    const inp = document.querySelector('[data-glass-blur]');
    if (!inp || document.activeElement !== inp) return false;
    inp.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`)
  await waitFor(`document.querySelector('[data-autosave-state="saved"]') !== null && (window.__configPatches?.length || 0) > ${patchStart + 3}`)
  await new Promise(resolve => setTimeout(resolve, 150))
  const blurState = await evaluateApp(`(() => {
    const inp = document.querySelector('[data-glass-blur]');
    return { exists: !!inp, focused: document.activeElement === inp, marker: inp?.__uiCheckKeep ?? null, connected: inp?.isConnected === true, value: inp?.value ?? null, css: getComputedStyle(document.documentElement).getPropertyValue('--glass-blur').trim() };
  })()`)
  const blurPatch = await evaluate(`window.__configPatches?.at(-1) ?? null`)
  await evaluateApp(`(() => {
    const inp = document.querySelector('[data-prism-intensity]');
    if (!inp) return false;
    inp.__uiCheckKeep = 'prism-intensity';
    inp.focus();
    inp.value = '40';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    return document.activeElement === inp;
  })()`)
  const prismPreview = await evaluateApp(`(() => ({ focused: document.activeElement === document.querySelector('[data-prism-intensity]'), css: getComputedStyle(document.documentElement).getPropertyValue('--prism-intensity').trim() }))()`)
  await evaluateApp(`(() => {
    const inp = document.querySelector('[data-prism-intensity]');
    if (!inp || document.activeElement !== inp) return false;
    inp.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`)
  await waitFor(`document.querySelector('[data-autosave-state="saved"]') !== null && (window.__configPatches?.length || 0) > ${patchStart + 4}`)
  await new Promise(resolve => setTimeout(resolve, 150))
  const prismState = await evaluateApp(`(() => {
    const inp = document.querySelector('[data-prism-intensity]');
    return { exists: !!inp, focused: document.activeElement === inp, marker: inp?.__uiCheckKeep ?? null, connected: inp?.isConnected === true, value: inp?.value ?? null, css: getComputedStyle(document.documentElement).getPropertyValue('--prism-intensity').trim(), blurCss: getComputedStyle(document.documentElement).getPropertyValue('--glass-blur').trim() };
  })()`)
  const prismPatch = await evaluate(`window.__configPatches?.at(-1) ?? null`)
  report.cases.push({
    name: "settings-optics-sliders-patch-save-keeps-focus",
    ok: blurPreview.focused && blurPreview.css === "36px" && blurState.exists && blurState.focused && blurState.marker === "glass-blur" && blurState.connected && blurState.value === "36" && blurState.css === "36px"
      && isSinglePatch(blurPatch, "glassBlur", 36)
      && prismPreview.focused && prismPreview.css === "0.4" && prismState.exists && prismState.focused && prismState.marker === "prism-intensity" && prismState.connected && prismState.value === "40" && prismState.css === "0.4" && prismState.blurCss === "36px"
      && isSinglePatch(prismPatch, "prismIntensity", 0.4)
      && !await evaluateApp(`!!document.querySelector('.toast-error')`),
    detail: { blurPreview, blurState, blurPatch, prismPreview, prismState, prismPatch },
  })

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

  // 5b. Strict-nodata CSP: zero data:image payloads, zero CSP violations/exceptions
  const nodataFixture = await fetch(`${preview.url}/app?csp=strict-nodata`)
  const nodataCsp = nodataFixture.headers.get("content-security-policy") || ""
  const nodataSecurityBefore = securityErrors.length
  const nodataExceptionsBefore = exceptions.length
  await send("Page.navigate", { url: `${preview.url}/app?csp=strict-nodata` }, sessionId)
  let nodataMounted = 0
  for (let i = 0; i < 60; i += 1) {
    nodataMounted = await evaluate(`document.querySelector('#app')?.innerHTML?.length || 0`)
    if (nodataMounted > 0) break
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  await new Promise(resolve => setTimeout(resolve, 500))
  const nodataScan = await evaluate(nodataImageScanExpr)
  const nodataNewSecurity = securityErrors.slice(nodataSecurityBefore)
  const nodataNewExceptions = exceptions.slice(nodataExceptionsBefore)
  report.cases.push({
    name: "strict-nodata-csp-zero-security-errors-and-data-image",
    ok: nodataFixture.status === 200
      && /img-src 'self'/.test(nodataCsp) && !/data:/.test(nodataCsp)
      && nodataMounted > 0
      && nodataScan.badCount === 0
      && nodataNewSecurity.length === 0
      && nodataNewExceptions.length === 0,
    detail: {
      status: nodataFixture.status,
      csp: nodataCsp,
      mountedLength: nodataMounted,
      ...nodataScan,
      newSecurityErrors: nodataNewSecurity.slice(0, 5),
      newExceptions: nodataNewExceptions.length,
    },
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
