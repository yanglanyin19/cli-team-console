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
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text)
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

// 0.31.0 archive mock inside ui-check (preview.mjs untouched). Outbound postMessage wrapper
// intercepts archive and includeArchived snapshot calls before preview's listener runs.
async function installArchiveMock() {
  return await evaluate(`(() => {
    if (window.__archiveMockInstalled) return true;
    window.__archiveMockInstalled = true;
    window.__archivedTasks = [];
    window.__archivedFull = {};
    snapshot.archivedCount = 0;
    const frameEl = document.getElementById('app');
    const reply = (id, structuredContent) => setTimeout(() => frameEl.contentWindow.postMessage({ jsonrpc: '2.0', id, result: { content: [], structuredContent } }, '*'), 0);
    window.postMessage = function (data, targetOrigin) {
      if (data && data.jsonrpc === '2.0' && data.method === 'tools/call') {
        const name = data.params && data.params.name, args = (data.params && data.params.arguments) || {};
        const arch = window.__archivedTasks;
        if (name === 'team_snapshot' && args.includeArchived === true) {
          const limit = typeof args.archivedLimit === 'number' ? args.archivedLimit : 30;
          window.__toolCalls.push({ name, args: JSON.parse(JSON.stringify(args)) });
          snapshot.archivedCount = arch.length;
          reply(data.id, { ...snapshot, archivedCount: arch.length, archivedSessions: arch.slice(0, limit) });
          return;
        }
        if (name === 'team_session_manage') {
          window.__toolCalls.push({ name, args: JSON.parse(JSON.stringify(args)) });
          if (args.action === 'archive') {
            const t = snapshot.tasks.find((x) => x.id === args.taskId);
            if (t) {
              window.__archivedFull[t.id] = JSON.parse(JSON.stringify(t));
              arch.unshift({ id: t.id, runId: t.runId, sessionId: t.sessionId, providerId: t.providerId, providerName: t.providerName, title: t.title, cwd: t.cwd, status: t.status, createdAt: t.createdAt, finishedAt: t.finishedAt, archivedAt: new Date().toISOString() });
              snapshot.tasks = snapshot.tasks.filter((x) => x.id !== t.id);
            }
            snapshot.revision += 1;
            snapshot.archivedCount = arch.length;
            reply(data.id, { action: 'archive', taskId: args.taskId, archived: true });
          } else if (args.action === 'unarchive') {
            const ai = arch.findIndex((a) => a.id === args.taskId);
            if (ai >= 0) arch.splice(ai, 1);
            const full = window.__archivedFull[args.taskId];
            if (full && !snapshot.tasks.some((t) => t.id === args.taskId)) snapshot.tasks = [...snapshot.tasks, full];
            snapshot.revision += 1;
            snapshot.archivedCount = arch.length;
            reply(data.id, { action: 'unarchive', taskId: args.taskId, archived: false, task: full });
          }
          return;
        }
      }
      window.dispatchEvent(new MessageEvent('message', { data, source: frameEl.contentWindow, origin: location.origin }));
    };
    return true;
  })()`);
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
  // 0. 0.28.0 默认落地对话页（无 ?view 参数时）
  await navigate(`${preview.url}/?theme=dark&material=solid&palette=obsidian&accent=cobalt`, 1200, 900)
  await waitFor(`!!document.querySelector('.chat-view')`)
  report.cases.push({
    name: "default-view-chat-without-view-query",
    ok: await evaluateApp(`(() => {
      const tab = document.querySelector('[data-view-tab="chat"]');
      return !!document.querySelector('.chat-view') && !!tab
        && (tab.getAttribute('aria-selected') === 'true' || tab.classList.contains('is-active'))
        && !document.querySelector('.flow-root');
    })()`),
  })

  // 1. Flow view & DAG canvas (desktop 1200x900, 显式 ?view=flow)
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=graphite`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-root') && document.querySelectorAll('.flow-node').length === 6`)
  report.cases.push({ name: "flow-desktop-no-overflow", ok: true, noOverflow: await noOverflow() })
  report.cases.push({
    name: "flow-scoped-no-removed-drawers",
    ok: await evaluateApp(`!document.querySelector('[data-open-diff]') && !document.querySelector('[data-open-playbooks]') && !document.body.textContent.includes('旧会话任务')`),
  })
  // 新 0.28.0 骨架：单层 46px .topbar，移除 .controlbar / .statusbar / 顶部指挥栏
  report.cases.push({
    name: "topbar-46px-single-shell-anchors",
    ok: await evaluateApp(`(() => {
      const topbars = [...document.querySelectorAll('.topbar')];
      const top = topbars[0];
      if (topbars.length !== 1 || !top || document.querySelector('.controlbar') || document.querySelector('.statusbar')) return false;
      if (document.querySelector('[data-conductor-bar]')) return false;
      const rect = top.getBoundingClientRect();
      const chatTab = top.querySelector('[data-view-tab="chat"]');
      const flowTab = top.querySelector('[data-view-tab="flow"]');
      const railToggle = top.querySelector('[data-session-rail-toggle]');
      const pill = top.querySelector('.connection-pill');
      const flowActive = !!flowTab && (flowTab.getAttribute('aria-selected') === 'true' || flowTab.classList.contains('is-active'));
      const title = (pill?.getAttribute('title') || '').trim();
      const aria = (pill?.getAttribute('aria-label') || '').trim();
      const diagOk = title.length >= 2 && aria.length >= 2 && /[#·]|同步|轮询|事件驱动|连接/.test(title + ' ' + aria);
      return Math.abs(rect.height - 46) <= 1 && !!chatTab && !!flowTab && flowActive && !!railToggle && !!pill && diagOk;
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

  // 232px 实色会话栏与顶部开关折叠
  report.cases.push({
    name: "session-rail-232-solid-and-toggle",
    ok: await evaluateApp(`(() => {
      const rail = document.querySelector('.session-rail');
      const toggle = document.querySelector('[data-session-rail-toggle]');
      if (!rail || !toggle || rail.hidden || toggle.getAttribute('aria-expanded') !== 'true') return false;
      const noBlur = (el) => { const cs = getComputedStyle(el); return (cs.backdropFilter || 'none') === 'none' && (cs.webkitBackdropFilter || 'none') === 'none'; };
      const before = rail.getBoundingClientRect().width;
      const solidOk = Math.abs(before - 232) <= 1 && noBlur(rail);
      toggle.click();
      const closedOk = rail.hidden === true && toggle.getAttribute('aria-expanded') === 'false';
      toggle.click();
      const reopened = !rail.hidden && Math.abs(rail.getBoundingClientRect().width - 232) <= 1;
      return solidOk && closedOk && reopened;
    })()`),
  })

  // 0.28.0 Stage D：设置页 180px 竖导航、顶栏搜索框、CLI 单行折叠与原位 AGY 权限
  await navigate(`${preview.url}/?theme=dark&view=chat&material=solid&palette=obsidian&accent=cobalt`, 1200, 900)
  await waitFor(`!!document.querySelector('.chat-view') && !!document.querySelector('.settings-btn')`)
  await evaluateApp(`(!document.querySelector('.settings-hub') && document.querySelector('.settings-btn')?.click(), true)`)
  await waitFor(`!!document.querySelector('.settings-hub-nav[role="tablist"]')`)
  // 等待默认模型目录读取与首轮重渲染收敛
  await waitFor(`[...document.querySelectorAll('.provider-card [data-provider-model]')].some((s) => s.options.length > 1)`)
  await new Promise(resolve => setTimeout(resolve, 120))
  // 左侧 180px 竖导航（width >= 760）与 .settings-header 顶栏内的 .settings-search
  const desktopSettingsNav = await evaluateApp(`(() => {
    const view = document.querySelector('.settings-view.settings-hub');
    const nav = document.querySelector('.settings-hub-nav[role="tablist"]');
    const panels = document.querySelector('.settings-hub-panels');
    const header = document.querySelector('.settings-header');
    const search = document.querySelector('.settings-search');
    const tabs = [...(nav?.querySelectorAll('[role="tab"]') || [])];
    const rects = tabs.map((t) => t.getBoundingClientRect());
    const navRect = nav?.getBoundingClientRect();
    const panelsRect = panels?.getBoundingClientRect();
    const headerRect = header?.getBoundingClientRect();
    const viewCols = view ? getComputedStyle(view).gridTemplateColumns.split(' ').filter(Boolean) : [];
    return {
      viewColumns: viewCols.length,
      firstColumnPx: viewCols.length ? Math.round(parseFloat(viewCols[0])) : 0,
      navWidth: navRect ? Math.round(navRect.width) : 0,
      orientation: nav?.getAttribute('aria-orientation') || '',
      tabCount: tabs.length,
      stacked: rects.length === 3 && rects.every((r, i) => i === 0 || r.top >= rects[i - 1].bottom - 1),
      leftOfPanels: !!navRect && !!panelsRect && navRect.right <= panelsRect.left + 1 && navRect.top >= (headerRect?.bottom ?? 0) - 1,
      headerSpansRow: !!headerRect && !!navRect && headerRect.width > navRect.width,
      searchInHeader: !!search && !!header && search.parentElement === header && header.contains(search),
      noHubToolbar: !document.querySelector('.settings-hub-toolbar'),
    };
  })()`)
  report.cases.push({
    name: "settings-nav-180-vertical-and-header-search",
    ok: desktopSettingsNav.viewColumns === 2
      && desktopSettingsNav.firstColumnPx === 180 && Math.abs(desktopSettingsNav.navWidth - 180) <= 1
      && desktopSettingsNav.orientation === "vertical" && desktopSettingsNav.tabCount === 3
      && desktopSettingsNav.stacked && desktopSettingsNav.leftOfPanels && desktopSettingsNav.headerSpansRow
      && desktopSettingsNav.searchInHeader && desktopSettingsNav.noHubToolbar,
    detail: desktopSettingsNav,
  })
  // 默认折叠态：单行卡片 .provider-body 全部 hidden，模型下拉不平铺
  const collapsedProviders = await evaluateApp(`(() => {
    const cards = [...document.querySelectorAll('.provider-card')];
    const collapsed = cards.filter((c) => !c.classList.contains('is-expanded'));
    const collapsedOk = collapsed.length > 0 && collapsed.every((c) => {
      const body = c.querySelector('.provider-body');
      const toggle = c.querySelector('.provider-head-toggle');
      return !!body && body.hidden === true && toggle?.getAttribute('aria-expanded') === 'false';
    });
    const visibleModelSelects = [...document.querySelectorAll('.provider-card .provider-body [data-provider-model]')].filter((el) => el.getClientRects().length > 0).length;
    const agyCard = document.querySelector('.provider-card[data-provider-id="antigravity"]');
    return {
      cards: cards.length,
      collapsed: collapsed.length,
      collapsedOk,
      visibleModelSelects,
      hasAgyCard: !!agyCard && agyCard.getClientRects().length > 0,
      agyExpandedInitially: !!agyCard?.classList.contains('is-expanded'),
    };
  })()`)
  // 点击 Antigravity 卡片 .provider-head-toggle：默认模型下拉与原位权限区同时可见
  await evaluateApp(`(() => {
    const card = document.querySelector('.provider-card[data-provider-id="antigravity"]');
    const toggle = card?.querySelector('.provider-head-toggle');
    if (toggle && toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
    return true;
  })()`)
  await waitFor(`(() => {
    const card = document.querySelector('.provider-card[data-provider-id="antigravity"]');
    const body = card?.querySelector('.provider-body');
    const toggle = card?.querySelector('.provider-head-toggle');
    const sel = card?.querySelector('[data-provider-model="antigravity"]');
    const profile = card?.querySelector('[data-agy-profile]');
    const opts = [...(profile?.querySelectorAll('[data-agy-profile-option]') || [])];
    const visible = (el) => !!el && el.getClientRects().length > 0;
    return card?.classList.contains('is-expanded') === true && toggle?.getAttribute('aria-expanded') === 'true'
      && body?.hidden === false && visible(sel) && visible(profile) && opts.length === 3 && opts.every(visible);
  })()`)
  const expandedAgy = await evaluateApp(`(() => {
    const card = document.querySelector('.provider-card[data-provider-id="antigravity"]');
    const body = card?.querySelector('.provider-body');
    const toggle = card?.querySelector('.provider-head-toggle');
    const sel = card?.querySelector('[data-provider-model="antigravity"]');
    const profile = card?.querySelector('[data-agy-profile]');
    const opts = [...(profile?.querySelectorAll('[data-agy-profile-option]') || [])];
    const visible = (el) => !!el && el.getClientRects().length > 0;
    return {
      expanded: card?.classList.contains('is-expanded') === true,
      ariaExpanded: toggle?.getAttribute('aria-expanded') || '',
      bodyHidden: body?.hidden ?? null,
      modelVisible: visible(sel),
      modelInBodyDefaults: !!sel && !!body && body.contains(sel) && !!body.querySelector('.provider-defaults')?.contains(sel),
      modelValue: sel?.value ?? null,
      modelOptions: sel?.options?.length ?? 0,
      profileVisible: visible(profile),
      profileInBody: !!profile && !!body && body.contains(profile),
      options: opts.map((b) => ({ value: b.dataset.agyProfileOption || '', checked: b.getAttribute('aria-checked') || '', visible: visible(b) })),
    };
  })()`)
  // 安全诊断 tab 不再重复渲染 [data-agy-profile]，仅保留 3 开关、看门狗与 Doctor
  await evaluateApp(`document.querySelector('.settings-hub-nav [data-settings-nav="safety"]')?.click()`)
  await waitFor(`document.querySelector('#settings-panel-safety')?.hidden === false`)
  const safetyNoAgyProfile = await evaluateApp(`(() => {
    const panel = document.querySelector('#settings-panel-safety');
    if (!panel || panel.hidden) return { ok: false, reason: 'safety-panel-hidden' };
    const switches = [...panel.querySelectorAll('input[data-feature-switch]')].map((i) => i.dataset.featureSwitch).sort();
    const profilesInSafety = panel.querySelectorAll('[data-agy-profile], [data-agy-profile-option]').length;
    const profilesTotal = document.querySelectorAll('[data-agy-profile]').length;
    const agyCard = document.querySelector('.provider-card[data-provider-id="antigravity"]');
    const text = panel.textContent || '';
    return {
      switches,
      profilesInSafety,
      profilesTotal,
      profileOnlyInline: profilesTotal === 1 && !!agyCard && agyCard.contains(document.querySelector('[data-agy-profile]')),
      hasWatchdog: text.includes('看门狗') && panel.querySelectorAll('.form-grid input, .form-grid select').length >= 4,
      hasDoctor: !!panel.querySelector('[data-doctor-section]') && !!panel.querySelector('[data-doctor-run]'),
      sections: ['运行开关', '看门狗', 'Doctor'].every((label) => text.includes(label)),
      mentionsInline: text.includes('CLI 团队'),
    };
  })()`)
  const agyOptionValues = expandedAgy.options.map((o) => o.value).sort()
  report.cases.push({
    name: "settings-cli-single-row-collapse-and-inline-agy",
    ok: collapsedProviders.collapsedOk && collapsedProviders.visibleModelSelects === 0 && collapsedProviders.hasAgyCard
      && !collapsedProviders.agyExpandedInitially
      && expandedAgy.expanded && expandedAgy.ariaExpanded === "true" && expandedAgy.bodyHidden === false
      && expandedAgy.modelVisible && expandedAgy.modelInBodyDefaults && expandedAgy.modelOptions > 1
      && expandedAgy.profileVisible && expandedAgy.profileInBody && expandedAgy.options.length === 3
      && expandedAgy.options.every((o) => o.visible) && agyOptionValues.join(",") === "scoped,strict,unrestricted"
      && expandedAgy.options.filter((o) => o.checked === "true").length === 1
      && safetyNoAgyProfile.ok !== false && safetyNoAgyProfile.profilesInSafety === 0
      && safetyNoAgyProfile.profileOnlyInline
      && safetyNoAgyProfile.switches.join(",") === "antigravityAcpTransport,doubaoAcpTransport,opencodeAcpTransport,taskWatchdog"
      && safetyNoAgyProfile.hasWatchdog && safetyNoAgyProfile.hasDoctor && safetyNoAgyProfile.sections && safetyNoAgyProfile.mentionsInline,
    detail: { collapsedProviders, expandedAgy, safetyNoAgyProfile },
  })

  // 2. Settings: 3-group ARIA APG tabs, keyboard nav, 3 user switches, 3+system solid themes
  await evaluateApp(`(!document.querySelector('.settings-hub') && document.querySelector('.settings-btn')?.click(), true)`)
  await waitFor(`!!document.querySelector('.settings-hub-nav[role="tablist"]')`)
  // 0.28.0 设置卡片为单行折叠态：先展开 codebuddy 卡片再读取模型下拉
  await evaluateApp(`(() => {
    const card = document.querySelector('.provider-card[data-provider-id="codebuddy"]') || document.querySelector('.provider-card');
    if (!card) return false;
    const toggle = card.querySelector('.provider-head-toggle');
    if (toggle && toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
    return true;
  })()`)
  await waitFor(`(() => { const cards = [...document.querySelectorAll('.provider-card')]; return cards.some(c => { const b = c.querySelector('.provider-body'); const s = c.querySelector('[data-provider-model]'); return (!b || !b.hidden) && !!s && s.options.length > 1; }); })()`)
  const modelAndAvatarCheck = await evaluateApp(`(() => {
    const pops = [...document.querySelectorAll('[data-avatar-popover]')];
    const triggers = [...document.querySelectorAll('[data-avatar-trigger]')];
    if (!pops.length || !triggers.length) return { ok: false, reason: 'missing-avatar-controls' };
    if (!pops.every((p) => p.hidden)) return { ok: false, reason: 'avatar-popover-not-collapsed' };
    triggers[0].click();
    const opened = !pops[0].hidden && triggers[0].getAttribute('aria-expanded') === 'true';
    triggers[0].click();
    const closed = pops[0].hidden && triggers[0].getAttribute('aria-expanded') === 'false';
    const expandedCard = [...document.querySelectorAll('.provider-card')].find(c => { const b = c.querySelector('.provider-body'); const s = c.querySelector('[data-provider-model]'); return (!b || !b.hidden) && s && s.options.length > 1; });
    const sel = expandedCard?.querySelector('[data-provider-model]') || [...document.querySelectorAll('[data-provider-model]')].find((el) => el.options.length > 1);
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
    const optical = await evaluateApp(`document.documentElement.dataset.material !== 'solid'`)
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

  // Safety tab: 4 user switches (opencodeAcpTransport replaced opencodeDaemonPool), no WSL/mergeWorktreeReview switches
  await evaluateApp(`(!document.querySelector('.settings-hub') && document.querySelector('.settings-btn')?.click(), true)`)
  await waitFor(`!!document.querySelector('.settings-hub-nav [data-settings-nav="safety"]')`)
  await evaluateApp(`document.querySelector('.settings-hub-nav [data-settings-nav="safety"]')?.click()`)
  await waitFor(`document.querySelectorAll('input[data-feature-switch]').length === 4`)
  report.cases.push({
    name: "settings-exactly-four-user-switches",
    ok: await evaluateApp(`(() => {
      const names = [...document.querySelectorAll('input[data-feature-switch]')].map((i) => i.dataset.featureSwitch).sort();
      return names.join(',') === 'antigravityAcpTransport,doubaoAcpTransport,opencodeAcpTransport,taskWatchdog';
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
  const delegateHiddenBefore = await evaluateApp(`![...document.querySelectorAll('button.session-rail-item')].some((b) => (b.textContent || '').includes('审查认证边界'))`)
  await evaluateApp(`(() => { const el = document.querySelector('.session-rail-check input'); if (!el) return; el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); })()`)
  await waitFor(`[...document.querySelectorAll('button.session-rail-item')].some((b) => (b.textContent || '').includes('审查认证边界'))`)
  report.cases.push({
    name: "chat-more-panel-resources-and-delegate-toggle",
    ok: delegateHiddenBefore,
  })

  // 4. 窄屏设置页零溢出（480px 覆盖全部 3 个 tab；对话与流程的五档宽度矩阵见下方 multi-viewport 用例）
  await navigate(`${preview.url}/?theme=dark&view=chat&preset=graphite`, 480, 900)
  await waitFor(`!!document.querySelector('.chat-view') && !!document.querySelector('.settings-btn')`)
  await evaluateApp(`(!document.querySelector('.settings-hub') && document.querySelector('.settings-btn')?.click(), true)`)
  await waitFor(`!!document.querySelector('.settings-hub-nav[role="tablist"]')`)
  const narrowSettingsOverflow = []
  for (const key of ["teams", "appearance", "safety"]) {
    await evaluateApp(`document.querySelector('.settings-hub-nav [data-settings-nav="${key}"]')?.click()`)
    await waitFor(`(() => { const panel = document.querySelector('#settings-panel-${key}'); return !!panel && panel.hidden === false; })()`)
    await new Promise(resolve => setTimeout(resolve, 80))
    narrowSettingsOverflow.push({ tab: key, noOverflow: await noOverflow() })
  }
  report.cases.push({
    name: "narrow-settings-480-no-overflow",
    ok: narrowSettingsOverflow.every((item) => item.noOverflow),
    noOverflow: narrowSettingsOverflow.every((item) => item.noOverflow),
    detail: narrowSettingsOverflow,
  })
  // 0.28.0 Stage D：width < 760 时竖导航转为横向 3 列分段胶囊
  const narrowSettingsNav = await evaluateApp(`(() => {
    const view = document.querySelector('.settings-view.settings-hub');
    const nav = document.querySelector('.settings-hub-nav[role="tablist"]');
    const panels = document.querySelector('.settings-hub-panels');
    const tabs = [...(nav?.querySelectorAll('[role="tab"]') || [])];
    const rects = tabs.map((t) => t.getBoundingClientRect());
    const navRect = nav?.getBoundingClientRect();
    const panelsRect = panels?.getBoundingClientRect();
    const navCols = nav ? getComputedStyle(nav).gridTemplateColumns.split(' ').filter(Boolean) : [];
    const viewCols = view ? getComputedStyle(view).gridTemplateColumns.split(' ').filter(Boolean) : [];
    const widths = rects.map((r) => Math.round(r.width));
    return {
      navColumns: navCols.length,
      viewColumns: viewCols.length,
      tabCount: tabs.length,
      widths,
      sameRow: rects.length === 3 && rects.every((r) => Math.abs(r.top - rects[0].top) <= 1),
      leftToRight: rects.length === 3 && rects[0].left < rects[1].left && rects[1].left < rects[2].left,
      equalWidth: widths.length === 3 && Math.max(...widths) - Math.min(...widths) <= 2,
      belowNav: !!navRect && !!panelsRect && panelsRect.top >= navRect.bottom - 1,
    };
  })()`)
  report.cases.push({
    name: "settings-nav-480-horizontal-three-column-capsule",
    ok: narrowSettingsNav.navColumns === 3 && narrowSettingsNav.viewColumns === 1 && narrowSettingsNav.tabCount === 3
      && narrowSettingsNav.sameRow && narrowSettingsNav.leftToRight && narrowSettingsNav.equalWidth && narrowSettingsNav.belowNav,
    detail: narrowSettingsNav,
  })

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
    const optical = await evaluateApp(`document.documentElement.dataset.material !== 'solid'`)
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
  await waitFor(`!!document.querySelector('.chat-view') && document.querySelectorAll('button.session-rail-item').length >= 1`)
  await evaluateApp(`(() => { const b = document.querySelector('button.session-rail-item[data-session-id="task_demo_1"]') || document.querySelector('button.session-rail-item'); if (!b) return false; b.click(); return true; })()`)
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
  // 0.28.0 抽屉边界以 46px .topbar 下沿与 .stage-body 下沿（替代已删除的 controlbar/statusbar）为基准
  const drawerBefore = await evaluateApp(`(() => {
    const d = document.querySelector('#flow-drawer');
    const b = d?.querySelector('.flow-drawer-body');
    const t = document.querySelector('.topbar [data-flow-drawer-toggle]') || document.querySelector('[data-flow-drawer-toggle]');
    const tb = document.querySelector('.topbar')?.getBoundingClientRect();
    const stage = document.querySelector('.stage-body')?.getBoundingClientRect();
    const dr = d?.getBoundingClientRect();
    return {
      visible: !!d && !d.hidden,
      open: d?.dataset.open,
      bodyHidden: b?.hidden,
      width: dr ? Math.round(dr.width) : 0,
      height: dr ? Math.round(dr.height) : 0,
      top: dr ? Math.round(dr.top) : 0,
      bottom: dr ? Math.round(dr.bottom) : 0,
      topbarBottom: tb ? Math.round(tb.bottom) : 0,
      stageBottom: stage ? Math.round(stage.bottom) : window.innerHeight,
      expanded: t?.getAttribute('aria-expanded'),
    };
  })()`)
  await evaluateApp(`(document.querySelector('.topbar [data-flow-drawer-toggle]') || document.querySelector('[data-flow-drawer-toggle]'))?.click()`)
  await waitFor(`document.querySelector('#flow-drawer')?.dataset.open === 'true' && document.querySelector('#flow-drawer .flow-drawer-body')?.hidden === false && !!document.querySelector('#flow-drawer .flow-root')`)
  const drawerExpanded = await evaluateApp(`(() => {
    const d = document.querySelector('#flow-drawer');
    const b = d.querySelector('.flow-drawer-body');
    const t = document.querySelector('.topbar [data-flow-drawer-toggle]') || document.querySelector('[data-flow-drawer-toggle]');
    const tb = document.querySelector('.topbar')?.getBoundingClientRect();
    const stage = document.querySelector('.stage-body')?.getBoundingClientRect();
    const dr = d.getBoundingClientRect();
    return {
      open: d.dataset.open,
      bodyHidden: b.hidden,
      width: Math.round(dr.width),
      top: Math.round(dr.top),
      bottom: Math.round(dr.bottom),
      topbarBottom: tb ? Math.round(tb.bottom) : 0,
      stageBottom: stage ? Math.round(stage.bottom) : window.innerHeight,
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
    const t = document.querySelector('.topbar [data-flow-drawer-toggle]') || document.querySelector('[data-flow-drawer-toggle]');
    const dr = d.getBoundingClientRect();
    return { open: d.dataset.open, bodyHidden: b.hidden, width: Math.round(dr.width), height: Math.round(dr.height), expanded: t?.getAttribute('aria-expanded'), contentChildren: d.querySelector('.flow-drawer-scroll')?.children.length ?? 0 };
  })()`)
  report.cases.push({
    name: "chat-flow-drawer-collapse-expand",
    ok: drawerBefore.visible && drawerBefore.open === "false" && drawerBefore.bodyHidden === true && drawerBefore.width <= 60
      && drawerBefore.height > 0 && drawerBefore.height <= 140
      && drawerBefore.top >= drawerBefore.topbarBottom - 1 && drawerBefore.bottom <= drawerBefore.stageBottom + 1
      && drawerExpanded.open === "true" && drawerExpanded.bodyHidden === false && drawerExpanded.width >= 300 && drawerExpanded.width <= 340
      && drawerExpanded.top >= drawerExpanded.topbarBottom - 1 && drawerExpanded.bottom <= drawerExpanded.stageBottom + 1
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

  // ---- W2A-3 新增 5 组关键用例 ----

  // A1-H1：团队覆写随 team_conductor_meeting 透传 workerOverrides
  await navigate(`${preview.url}/?theme=dark&view=chat&material=solid&palette=obsidian&accent=cobalt`, 1200, 900)
  await waitFor(`!!document.querySelector('.chat-view') && (document.querySelectorAll('#chat-model option').length || 0) > 1`)
  await evaluateApp(`document.querySelector('[data-chat-mode-toggle="team"]')?.click()`)
  try {
    await waitFor(`document.querySelector('.chat-view')?.dataset.chatMode === 'team' && document.querySelectorAll('[data-team-bar] [data-team-member]').length >= 2 && [...document.querySelectorAll('[data-team-bar] [data-member-model]')].some(s => [...s.options].some(o => o.value))`, 8000)
  } catch {}
  // OD-10：内嵌团队条头部保留 [data-conductor-provider] 下拉
  report.cases.push({
    name: "team-bar-embedded-conductor-provider-od10",
    ok: await evaluateApp(`(() => {
      const bar = document.querySelector('[data-team-bar]');
      const sel = bar?.querySelector('select[data-conductor-provider]') || document.querySelector('select[data-conductor-provider]');
      if (!bar || !sel || bar.hidden === true) return false;
      const cs = getComputedStyle(bar);
      return sel.options.length >= 2 && !!sel.value && (sel.getAttribute('aria-label') || '').includes('主控') && (cs.backdropFilter || 'none') === 'none';
    })()`),
  })
  const overrideTopic = `覆写透传议题 ${Date.now()}`
  const overrideSetup = await evaluateApp(`(() => {
    const topic = ${JSON.stringify(overrideTopic)};
    const members = [...document.querySelectorAll('[data-team-bar] [data-team-member]')];
    let chosen = null;
    for (const m of members) {
      const pid = m.dataset.teamMember;
      const ms = document.querySelector('[data-member-model="' + pid + '"]');
      if (ms && [...ms.options].some(o => o.value)) { chosen = { pid, ms }; break; }
    }
    if (!chosen) {
      for (const m of members) {
        const pid = m.dataset.teamMember;
        const es = document.querySelector('[data-member-effort="' + pid + '"]');
        if (es && [...es.options].some(o => o.value)) { chosen = { pid, ms: null }; break; }
      }
    }
    if (!chosen) return { ok: false, reason: 'no-overridable-member' };
    const pid = chosen.pid, ms = chosen.ms;
    const wrap = document.querySelector('[data-team-bar] [data-team-member="' + pid + '"]');
    const chip = wrap?.querySelector('[data-team-chip]');
    if (chip && chip.getAttribute('aria-pressed') !== 'true') chip.click();
    const gear = document.querySelector('[data-member-settings="' + pid + '"]');
    const pop = document.querySelector('[data-member-override="' + pid + '"]');
    const cb = document.querySelector('[data-member-use-default="' + pid + '"]');
    const dot = document.querySelector('[data-override-dot="' + pid + '"]');
    if (!gear || !pop || !cb || !dot) return { ok: false, reason: 'missing-controls', pid };
    if (pop.hidden) gear.click();
    if (pop.hidden) return { ok: false, reason: 'popover-closed', pid };
    cb.checked = false;
    cb.dispatchEvent(new Event('change', { bubbles: true }));
    let pickedModel = '';
    if (ms) {
      const opts = [...ms.options].filter(o => o.value);
      const alt = opts.find(o => o.value !== ms.value) || opts[0];
      if (alt) { ms.value = alt.value; ms.dispatchEvent(new Event('change', { bubbles: true })); pickedModel = ms.value; }
    }
    if (!pickedModel) {
      const es = document.querySelector('[data-member-effort="' + pid + '"]');
      const opt = es && [...es.options].find(o => o.value && o.value !== es.value);
      if (es && opt) { es.value = opt.value; es.dispatchEvent(new Event('change', { bubbles: true })); }
    }
    const dotOn = !dot.hidden && wrap?.dataset.overridden === 'true';
    gear.click();
    const input = document.querySelector('.chat-input, [data-chat-input]');
    input.value = topic;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const sendBtn = [...document.querySelectorAll('.chat-actions button')].find(b => /发起会议|发送/.test(b.textContent || '') && !b.disabled);
    if (!sendBtn) return { ok: false, reason: 'send-disabled', pid };
    sendBtn.click();
    return { ok: true, pid, pickedModel, dotOn, chipSelected: chip?.getAttribute('aria-pressed') === 'true' };
  })()`)
  let meetingCall = null
  const meetingDeadline = Date.now() + 8000
  while (Date.now() < meetingDeadline) {
    meetingCall = await evaluate(`(() => {
      const list = Array.isArray(window.__toolCalls) ? window.__toolCalls : [];
      const hits = list.filter(c => c && c.name === 'team_conductor_meeting' && c.args && c.args.topic === ${JSON.stringify(overrideTopic)});
      return hits.length ? hits[hits.length - 1] : null;
    })()`)
    if (meetingCall) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const ovPatch = meetingCall?.args?.workerOverrides?.[overrideSetup.pid]
  const ovNonEmpty = ovPatch && typeof ovPatch === "object" ? Object.values(ovPatch).some(v => typeof v === "string" && v.trim().length > 0) : false
  report.cases.push({
    name: "chat-team-override-sent-to-meeting",
    ok: Boolean(overrideSetup.ok && overrideSetup.dotOn && overrideSetup.chipSelected && meetingCall && ovNonEmpty)
      && Array.isArray(meetingCall?.args?.workerProviderIds) && meetingCall.args.workerProviderIds.includes(overrideSetup.pid)
      && (!overrideSetup.pickedModel || ovPatch.model === overrideSetup.pickedModel),
    detail: { overrideSetup, toolCallsCount: await evaluate(`Array.isArray(window.__toolCalls) ? window.__toolCalls.length : -1`), meetingArgs: meetingCall?.args ?? null },
  })

  // Stage C 状态提升：团队模式/参会成员/覆写琥珀点/草稿在设置页往返后全部保留
  await navigate(`${preview.url}/?theme=dark&view=chat&material=solid&palette=obsidian&accent=cobalt`, 1200, 900)
  await waitFor(`!!document.querySelector('.chat-view')`)
  await evaluateApp(`document.querySelector('[data-chat-mode-toggle="team"]')?.click()`)
  try {
    await waitFor(`document.querySelector('.chat-view')?.dataset.chatMode === 'team' && document.querySelectorAll('[data-team-bar] [data-team-chip]').length >= 2`)
  } catch {}
  const draftSetup = await evaluateApp(`(() => {
    const chips = [...document.querySelectorAll('[data-team-bar] [data-team-chip]')];
    const unselected = chips.find(c => c.getAttribute('aria-pressed') !== 'true');
    if (unselected) unselected.click();
    const selectedIds = [...document.querySelectorAll('[data-team-bar] [data-team-chip]')]
      .filter(c => c.getAttribute('aria-pressed') === 'true').map(c => c.dataset.teamChip).sort();
    let pid = selectedIds[0] || '';
    for (const id of selectedIds) {
      const ms = document.querySelector('[data-member-model="' + id + '"]');
      if (ms && [...ms.options].some(o => o.value)) { pid = id; break; }
    }
    const ms = document.querySelector('[data-member-model="' + pid + '"]');
    const gear = document.querySelector('[data-member-settings="' + pid + '"]');
    const cb = document.querySelector('[data-member-use-default="' + pid + '"]');
    if (!pid || !gear || !cb || !ms) return { ok: false, reason: 'missing-override-controls' };
    if (gear.getAttribute('aria-expanded') !== 'true') gear.click();
    cb.checked = false;
    cb.dispatchEvent(new Event('change', { bubbles: true }));
    const alt = [...ms.options].find(o => o.value && o.value !== ms.value) || [...ms.options].find(o => o.value);
    if (alt) { ms.value = alt.value; ms.dispatchEvent(new Event('change', { bubbles: true })); }
    const pickedModel = ms.value;
    if (!pickedModel) {
      const es = document.querySelector('[data-member-effort="' + pid + '"]');
      const opt = es && [...es.options].find(o => o.value && o.value !== es.value);
      if (es && opt) { es.value = opt.value; es.dispatchEvent(new Event('change', { bubbles: true })); }
    }
    const dot = document.querySelector('[data-override-dot="' + pid + '"]');
    const dotBefore = !!dot && !dot.hidden;
    if (gear.getAttribute('aria-expanded') === 'true') gear.click();
    const draft = '团队草稿往返保留 ' + Date.now();
    const input = document.querySelector('.chat-input, [data-chat-input]');
    input.value = draft;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return { ok: selectedIds.length >= 2 && dotBefore && Boolean(input.value), pid, selectedIds, pickedModel, draft };
  })()`)
  await evaluateApp(`(!document.querySelector('.settings-hub') && document.querySelector('.settings-btn')?.click(), true)`)
  await waitFor(`!!document.querySelector('.settings-hub')`)
  await evaluateApp(`(() => {
    const back = [...document.querySelectorAll('.settings-header button, .settings-hub button')].find(b => (b.textContent || '').includes('返回'));
    if (back) back.click();
    else (document.querySelector('.topbar [data-view-tab="chat"]') || document.querySelector('.settings-btn'))?.click();
    return true;
  })()`)
  try {
    await waitFor(`!document.querySelector('.settings-hub') && !!document.querySelector('.chat-view') && document.querySelectorAll('[data-team-bar] [data-team-member]').length >= 2`)
  } catch {}
  await new Promise(resolve => setTimeout(resolve, 250))
  const roundtripAfter = await evaluateApp(`(() => {
    const root = document.querySelector('.chat-view');
    const pid = ${JSON.stringify(draftSetup.pid || "")};
    const wrap = pid ? document.querySelector('[data-team-bar] [data-team-member="' + pid + '"]') : null;
    const dot = pid ? document.querySelector('[data-override-dot="' + pid + '"]') : null;
    const cb = pid ? document.querySelector('[data-member-use-default="' + pid + '"]') : null;
    const ms = pid ? document.querySelector('[data-member-model="' + pid + '"]') : null;
    return {
      chatMode: root?.dataset.chatMode,
      teamPressed: document.querySelector('[data-chat-mode-toggle="team"]')?.getAttribute('aria-pressed'),
      selectedIds: [...document.querySelectorAll('[data-team-bar] [data-team-chip]')].filter(c => c.getAttribute('aria-pressed') === 'true').map(c => c.dataset.teamChip).sort(),
      inputValue: document.querySelector('.chat-input, [data-chat-input]')?.value ?? null,
      dotVisible: !!dot && !dot.hidden,
      overridden: wrap?.dataset.overridden ?? null,
      useDefaultChecked: cb?.checked ?? null,
      modelValue: ms?.value ?? null,
    };
  })()`)
  report.cases.push({
    name: "settings-roundtrip-keeps-team-draft",
    ok: Boolean(draftSetup.ok)
      && roundtripAfter.chatMode === "team" && roundtripAfter.teamPressed === "true"
      && JSON.stringify(roundtripAfter.selectedIds) === JSON.stringify(draftSetup.selectedIds)
      && roundtripAfter.inputValue === draftSetup.draft
      && roundtripAfter.dotVisible && roundtripAfter.overridden === "true" && roundtripAfter.useDefaultChecked === false
      && (!draftSetup.pickedModel || roundtripAfter.modelValue === draftSetup.pickedModel),
    detail: { draftSetup, roundtripAfter },
  })

  // Stage C tool-group：连续 tool 聚合组展开态在流式追加后存活，且 unchanged/幂等刷新零 DOM mutation
  await navigate(`${preview.url}/?theme=dark&view=chat&material=solid&palette=obsidian&accent=cobalt`, 1200, 900)
  await waitFor(`!!document.querySelector('.chat-view')`)
  const tgTaskId = `task_tg_${Date.now()}`
  await evaluate(`(() => {
    const frame = document.getElementById('app');
    const now = new Date().toISOString();
    const task = {
      id: ${JSON.stringify(tgTaskId)}, runId: 'run_tg_check', sessionId: snapshot.currentSessionId || 'session_demo',
      providerId: 'claude', providerName: 'Claude Code', title: '工具分组流式测试', prompt: '连续执行多个工具',
      mode: 'read', model: '', reasoningEffort: '', contextWindow: '', status: 'running',
      createdAt: now, startedAt: now, cwd: 'D:/workspace/demo', dependsOn: [], executionMode: 'standalone',
      resumeMode: 'none', origin: 'chat', skillIds: [], injectedSkills: [],
      events: [
        { seq: 1, at: now, type: 'message', role: 'user', text: '连续执行多个工具检查' },
        { seq: 2, at: now, type: 'tool', role: 'assistant', text: '工具调用: Read src/a.ts' },
        { seq: 3, at: now, type: 'tool', role: 'assistant', text: '工具调用: Read src/b.ts' },
        { seq: 4, at: now, type: 'tool', role: 'assistant', text: '工具调用: Grep target' }
      ],
      progress: { phase: 'working', label: '执行中' }
    };
    snapshot.tasks = [...snapshot.tasks.filter(t => t.id !== task.id), task];
    snapshot.revision += 1;
    frame.contentWindow.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { content: [], structuredContent: { ...snapshot, view: '预览' } } }, '*');
    return true;
  })()`)
  try {
    await waitFor(`!!document.querySelector('button.session-rail-item[data-session-id="' + ${JSON.stringify(tgTaskId)} + '"]')`, 8000)
    await evaluateApp(`(() => { const b = document.querySelector('button.session-rail-item[data-session-id="' + ${JSON.stringify(tgTaskId)} + '"]'); if (!b) return false; b.click(); return true; })()`)
    await waitFor(`document.querySelectorAll('.chat-tool-group').length >= 1`, 8000)
  } catch {}
  const tgOpenBefore = await evaluateApp(`(() => {
    const g = document.querySelector('.chat-tool-group');
    if (!g) return { ok: false };
    const det = g.tagName === 'DETAILS' ? g : (g.querySelector('details') || g);
    if (!det.open) det.open = true;
    det.dispatchEvent(new Event('toggle'));
    return { ok: det.open === true, key: g.getAttribute('data-tool-group-key') || '', count: document.querySelectorAll('.chat-tool-group').length };
  })()`)
  // 展开状态下先测真实 unchanged 轮询零 DOM 变更（paint=0）
  await evaluateApp(`(() => {
    const win = document.defaultView, stream = document.querySelector('.chat-stream');
    win.__tgUnchangedMut = 0;
    const Obs = win.MutationObserver || MutationObserver;
    win.__tgUnchangedObs = new Obs(list => { for (const m of list) if (m.type === 'childList' || m.type === 'characterData') win.__tgUnchangedMut += 1; });
    win.__tgUnchangedObs.observe(stream, { childList: true, subtree: true, characterData: true });
    return true;
  })()`)
  const tgCallsBase = await evaluate(`window.__snapshotCalls || 0`)
  const tgUnchangedBase = await evaluate(`window.__snapshotUnchangedCalls || 0`)
  const tgPollDeadline = Date.now() + 9000
  while (Date.now() < tgPollDeadline) {
    const cur = await evaluate(`({ calls: window.__snapshotCalls || 0, unchanged: window.__snapshotUnchangedCalls || 0 })`)
    if (cur.calls >= tgCallsBase + 2 && cur.unchanged >= tgUnchangedBase + 2) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const tgPollDelta = await evaluate(`({ calls: (window.__snapshotCalls || 0) - ${tgCallsBase}, unchanged: (window.__snapshotUnchangedCalls || 0) - ${tgUnchangedBase}, mut: document.querySelector('#app').contentWindow.__tgUnchangedMut })`)
  await evaluateApp(`(() => { const win = document.defaultView; win.__tgUnchangedObs?.disconnect(); return true; })()`)

  // 流式追加第 4 条连续 tool 事件，验证同一 groupKey 仍保持 open
  await evaluate(`(() => {
    const frame = document.getElementById('app');
    const t = snapshot.tasks.find(item => item.id === ${JSON.stringify(tgTaskId)});
    if (!t) return false;
    const nextSeq = (t.events.at(-1)?.seq || 0) + 1;
    t.events.push({ seq: nextSeq, at: new Date().toISOString(), type: 'tool', role: 'assistant', text: '工具调用: Read appended-stream-marker.ts' });
    snapshot.revision += 1;
    frame.contentWindow.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { content: [], structuredContent: { ...snapshot, view: '预览' } } }, '*');
    return true;
  })()`)
  try {
    await waitFor(`(document.querySelector('.chat-stream')?.textContent || '').includes('appended-stream-marker')`, 6000)
  } catch {}
  await new Promise(resolve => setTimeout(resolve, 150))
  const tgAfterAppend = await evaluateApp(`(() => {
    const groups = [...document.querySelectorAll('.chat-tool-group')];
    const key = ${JSON.stringify(tgOpenBefore.key || "")};
    const g = (key && groups.find(el => (el.getAttribute('data-tool-group-key') || '') === key)) || groups[0];
    if (!g) return { found: false };
    const det = g.tagName === 'DETAILS' ? g : (g.querySelector('details') || g);
    return { found: true, sameKey: (g.getAttribute('data-tool-group-key') || '') === key, open: det.open === true, streamHasNew: (document.querySelector('.chat-stream')?.textContent || '').includes('appended-stream-marker') };
  })()`)
  // syncStream 幂等：同事件序列仅递增 revision 的重复快照不应重建对话流 DOM，且展开态不变
  await evaluateApp(`(() => {
    const win = document.defaultView, stream = document.querySelector('.chat-stream');
    win.__tgIdemMut = 0;
    const Obs = win.MutationObserver || MutationObserver;
    win.__tgIdemObs = new Obs(list => { for (const m of list) if (m.type === 'childList' || m.type === 'characterData') win.__tgIdemMut += 1; });
    win.__tgIdemObs.observe(stream, { childList: true, subtree: true, characterData: true });
    return true;
  })()`)
  await evaluate(`(() => {
    const frame = document.getElementById('app');
    for (let i = 0; i < 3; i += 1) {
      snapshot.revision += 1;
      frame.contentWindow.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { content: [], structuredContent: { ...snapshot, view: '预览幂等' } } }, '*');
    }
    return true;
  })()`)
  await new Promise(resolve => setTimeout(resolve, 350))
  const tgIdemResult = await evaluateApp(`(() => {
    const win = document.defaultView;
    win.__tgIdemObs?.disconnect();
    const groups = [...document.querySelectorAll('.chat-tool-group')];
    const key = ${JSON.stringify(tgOpenBefore.key || "")};
    const g = (key && groups.find(el => (el.getAttribute('data-tool-group-key') || '') === key)) || groups[0];
    const det = g ? (g.tagName === 'DETAILS' ? g : (g.querySelector('details') || g)) : null;
    return { mut: win.__tgIdemMut, open: !!det && det.open === true };
  })()`)
  report.cases.push({
    name: "tool-group-open-state-survives-stream",
    ok: tgOpenBefore.ok && tgPollDelta.unchanged >= 2 && tgPollDelta.mut === 0
      && tgAfterAppend.found && tgAfterAppend.open && tgAfterAppend.sameKey && tgAfterAppend.streamHasNew
      && tgIdemResult.mut === 0 && tgIdemResult.open,
    detail: { tgOpenBefore, tgPollDelta, tgAfterAppend, tgIdemResult },
  })

  // OD-12 极光合成对比度：4 色板 × 5 强调色 + solid / reduced-transparency / reduced-effects 下 opacity=0
  const palettes = [["obsidian", "dark"], ["warm", "dark"], ["crystal", "light"], ["alabaster", "light"]]
  const accents = ["cobalt", "cyan", "amber", "emerald", "iris"]
  const auroraCombos = []
  for (const [palette, themeAlias] of palettes) {
    for (const accent of accents) {
      await navigate(`${preview.url}/?theme=${themeAlias}&view=chat&material=obsidian-prism&palette=${palette}&accent=${accent}`, 1200, 900)
      try {
        await waitFor(`document.documentElement.dataset.palette === ${JSON.stringify(palette)} && document.documentElement.dataset.accent === ${JSON.stringify(accent)}`, 8000)
      } catch {}
      const m = await evaluateApp(`(() => {
        const cs = getComputedStyle(document.documentElement);
        const parseRgb = (input) => {
          const s = String(input || '').trim();
          if (!s) return null;
          if (s[0] === '#') {
            const full = s.length === 4 ? s.slice(1).split('').map(c => c + c).join('') : s.slice(1);
            return [parseInt(full.slice(0, 2), 16), parseInt(full.slice(2, 4), 16), parseInt(full.slice(4, 6), 16)];
          }
          const parts = s.split(/[^0-9.]+/).filter(Boolean).map(Number).filter(Number.isFinite);
          return parts.length >= 3 ? parts.slice(0, 3) : null;
        };
        const comp = (fg, bg, a) => fg.map((v, i) => v * a + bg[i] * (1 - a));
        const lum = (rgb) => { const l = rgb.map((v) => { const ch = v / 255; return ch <= 0.03928 ? ch / 12.92 : ((ch + 0.055) / 1.055) ** 2.4; }); return 0.2126 * l[0] + 0.7152 * l[1] + 0.0722 * l[2]; };
        const ratio = (a, b) => { const la = lum(a), lb = lum(b); const hi = Math.max(la, lb), lo = Math.min(la, lb); return (hi + 0.05) / (lo + 0.05); };
        const bg = parseRgb(cs.getPropertyValue('--bg-canvas'));
        const ink1 = parseRgb(cs.getPropertyValue('--ink-1'));
        const ink2 = parseRgb(cs.getPropertyValue('--ink-2'));
        const stops = [1, 2, 3].map(i => parseRgb(cs.getPropertyValue('--aurora-' + i + '-rgb')));
        const liveOpacity = parseFloat(cs.getPropertyValue('--aurora-opacity'));
        if (!bg || !ink1 || !ink2 || stops.some(s => !s)) return { ok: false, reason: 'token-parse-failed', bg, ink1, ink2, stops };
        // 名义极光强度（obsidian 0.45，其余 0.4）：--ink-1 按单层 rgb(r g b / opacity) 与 --bg-canvas 合成最严苛校验；
        // .aurora-backdrop 自身 opacity: var(--aurora-opacity) 叠加渐变 alpha，故 --ink-2 按实际两层合成有效 alpha 校验。
        const nominalAlpha = ${JSON.stringify(palette)} === 'obsidian' ? 0.45 : 0.4;
        const effAlpha = nominalAlpha * nominalAlpha;
        const ink1Ratios = [...stops.map(s => ratio(ink1, comp(s, bg, nominalAlpha))), ratio(ink1, bg)];
        const ink2Ratios = [...stops.map(s => ratio(ink2, comp(s, bg, effAlpha))), ratio(ink2, bg)];
        const minInk1 = Math.min(...ink1Ratios), minInk2 = Math.min(...ink2Ratios);
        return { ok: minInk1 >= 4.5 && minInk2 >= 4.5, liveOpacity, minInk1, minInk2 };
      })()`)
      auroraCombos.push({ palette, accent, ...m, minInk1: m?.minInk1 ? Number(m.minInk1.toFixed(2)) : m?.minInk1, minInk2: m?.minInk2 ? Number(m.minInk2.toFixed(2)) : m?.minInk2, ok: Boolean(m?.ok) })
    }
  }
  // material=solid 下 --aurora-opacity 必须为 0
  await navigate(`${preview.url}/?theme=dark&view=chat&material=solid&palette=obsidian&accent=cobalt`, 1200, 900)
  await waitFor(`document.documentElement.dataset.material === 'solid'`)
  const solidAuroraOpacity = await evaluateApp(`parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--aurora-opacity'))`)
  // 在光学材质页面上测 data-reduced-effects 与模拟 prefers-reduced-transparency
  await navigate(`${preview.url}/?theme=dark&view=chat&material=obsidian-prism&palette=obsidian&accent=cobalt`, 1200, 900)
  await waitFor(`document.documentElement.dataset.palette === 'obsidian'`)
  const reducedEffectsOpacity = await evaluateApp(`(() => {
    document.documentElement.dataset.reducedEffects = 'true';
    const v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--aurora-opacity'));
    delete document.documentElement.dataset.reducedEffects;
    return v;
  })()`)
  let reducedTransparencyState = { matched: false, opacity: -1, supported: false }
  try {
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-transparency", value: "reduce" }] }, sessionId)
    await new Promise(resolve => setTimeout(resolve, 80))
    reducedTransparencyState = await evaluateApp(`({ supported: true, matched: window.matchMedia('(prefers-reduced-transparency: reduce)').matches, opacity: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--aurora-opacity')) })`)
  } catch {
    reducedTransparencyState = { matched: false, opacity: -1, supported: false }
  } finally {
    try { await send("Emulation.setEmulatedMedia", { features: [] }, sessionId) } catch {}
  }
  const reducedTransparencyOk = !reducedTransparencyState.matched || reducedTransparencyState.opacity === 0
  report.cases.push({
    name: "aurora-contrast-4x5-wcag",
    ok: auroraCombos.every(c => c.ok) && solidAuroraOpacity === 0 && reducedEffectsOpacity === 0 && reducedTransparencyOk,
    detail: {
      minInk1Overall: Number(Math.min(...auroraCombos.map(c => c.minInk1)).toFixed(2)),
      minInk2Overall: Number(Math.min(...auroraCombos.map(c => c.minInk2)).toFixed(2)),
      solidAuroraOpacity, reducedEffectsOpacity, reducedTransparencyState,
      combos: auroraCombos,
    },
  })

  // 多视口零溢出：320 / 360 / 440 / 480 / 1100 五档宽度（对话、流程及窄屏会话抽屉展开）
  const viewportResults = []
  for (const w of [320, 360, 440, 480, 1100]) {
    await navigate(`${preview.url}/?theme=dark&view=chat&material=solid&palette=obsidian&accent=cobalt`, w, 800)
    await waitFor(`!!document.querySelector('.chat-view')`)
    const chatBase = await noOverflow()
    const topbarOverflow = (w === 320 || w === 440) ? await evaluateApp(`(() => {
      const top = document.querySelector('.topbar');
      if (!top) return false;
      const tr = top.getBoundingClientRect();
      if (top.scrollWidth > top.clientWidth + 1) return false;
      for (const el of top.querySelectorAll('*')) {
        if (el.hidden || el.closest('[hidden]')) continue;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (r.right > tr.right + 1 || r.left < tr.left - 1) return false;
      }
      return true;
    })()`) : true
    let railOverlay = true
    if (w < 760) {
      await evaluateApp(`(() => {
        const rail = document.querySelector('.session-rail');
        if (rail?.hidden) document.querySelector('[data-session-rail-toggle]')?.click();
        return true;
      })()`)
      await new Promise(resolve => setTimeout(resolve, 80))
      railOverlay = await noOverflow()
    }
    await navigate(`${preview.url}/?theme=dark&view=flow&material=solid&palette=obsidian&accent=cobalt`, w, 800)
    await waitFor(`!!document.querySelector('.flow-root')`)
    const flowBase = await noOverflow()
    viewportResults.push({ width: w, chatBase, topbarOverflow, railOverlay, flowBase, ok: chatBase && topbarOverflow && railOverlay && flowBase })
    report.cases.push({ name: `narrow-chat-${w}-no-overflow`, ok: chatBase && railOverlay && topbarOverflow, noOverflow: chatBase && railOverlay && topbarOverflow })
    report.cases.push({ name: `narrow-flow-${w}-no-overflow`, ok: flowBase, noOverflow: flowBase })
    if (w === 320 || w === 440) {
      report.cases.push({ name: `topbar-${w}-element-no-overflow`, ok: topbarOverflow, noOverflow: topbarOverflow })
    }
  }
  report.cases.push({
    name: "multi-viewport-no-overflow-320-360-440-480-1100",
    ok: viewportResults.every(r => r.ok),
    noOverflow: viewportResults.every(r => r.ok),
    detail: viewportResults,
  })

  // 玻璃配额与非玻璃表面扫描：solid=0、optical<=4 无嵌套，指定组件 backdrop-filter 严格为 none
  const nonGlassCheckExpr = `(() => {
    const keys = ['.session-rail', '.team-chips', '.chat-msg.is-user', '.chat-tool-group', '.sticky-approval-bar'];
    const out = {};
    for (const key of keys) {
      const els = [...document.querySelectorAll(key)];
      out[key] = { count: els.length, allNone: els.length > 0 && els.every(el => { const cs = getComputedStyle(el); return (cs.backdropFilter || 'none') === 'none' && (cs.webkitBackdropFilter || 'none') === 'none'; }) };
    }
    return out;
  })()`
  const glassQuotaResults = []
  for (const material of ["solid", "obsidian-prism", "liquid-glass", "frosted-glass"]) {
    await navigate(`${preview.url}/?theme=dark&view=chat&material=${material}&palette=obsidian&accent=cobalt`, 1200, 900)
    await waitFor(`!!document.querySelector('.chat-view')`)
    await evaluateApp(`(() => {
      if (document.querySelector('.chat-view')?.dataset.chatMode !== 'team') document.querySelector('[data-chat-mode-toggle="team"]')?.click();
      const rail = document.querySelector('.session-rail');
      if (rail?.hidden) document.querySelector('[data-session-rail-toggle]')?.click();
      return true;
    })()`)
    try {
      await waitFor(`document.querySelector('.team-chips')?.hidden === false`, 6000)
    } catch {}
    await evaluateApp(`(() => {
      const railToggle = document.querySelector('[data-session-rail-toggle]');
      if (document.querySelector('.session-rail')?.hidden) railToggle?.click();
      document.querySelector('button.session-rail-item[data-session-id="task_demo_1"]')?.click();
      if (document.querySelector('#flow-drawer')?.dataset.open !== 'true') {
        (document.querySelector('.topbar [data-flow-drawer-toggle]') || document.querySelector('[data-flow-drawer-toggle]'))?.click();
      }
      return true;
    })()`)
    try {
      await waitFor(`document.querySelectorAll('.chat-tool-group').length >= 1 && !!document.querySelector('.chat-msg.is-user') && !!document.querySelector('.sticky-approval-bar')`, 6000)
    } catch {}
    const scan = await evaluateApp(visibleBackdropScanExpr)
    const nonGlass = await evaluateApp(nonGlassCheckExpr)
    const optical = await evaluateApp(`document.documentElement.dataset.material !== 'solid'`)
    const allSolidNoBlur = Object.values(nonGlass).every(v => v.allNone)
    const quotaOk = optical
      ? scan.count >= 1 && scan.count <= OPTICAL_THEME_MAX_BACKDROP && scan.maxDepth <= 1
      : scan.count === SOLID_THEME_MAX_BACKDROP && scan.maxDepth <= 1
    glassQuotaResults.push({ material, optical, count: scan.count, maxDepth: scan.maxDepth, samples: scan.samples, nonGlass, ok: quotaOk && allSolidNoBlur })
  }
  report.cases.push({
    name: "glass-quota-and-solid-surfaces-no-backdrop",
    ok: glassQuotaResults.every(r => r.ok),
    detail: glassQuotaResults,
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

  // 4z. 0.31.0 Wave 3 M3 Must-Have: toolbar dedup, cwd custom collapse, grouped rail + sibling archive + archived restore
  await navigate(`${preview.url}/?theme=dark&view=chat&material=solid&palette=obsidian&accent=cobalt`, 1200, 900)
  await waitFor(`!!document.querySelector('.chat-view') && document.querySelectorAll('button.session-rail-item').length >= 1`)
  report.cases.push({
    name: "chat-toolbar-dedup-and-cwd-custom-collapse",
    ok: await evaluateApp(`(() => {
      const sel = document.querySelector('#chat-cwd-root'), input = document.querySelector('.chat-cwd-input'), title = document.querySelector('.chat-current-title');
      if (!sel || !input || !title || document.querySelector('#chat-session')) return false;
      const initialKnown = !!sel.value && input.hidden === true;
      sel.value = '';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      const customOpen = sel.value === '' && input.hidden === false;
      input.value = 'D:/custom-workdir/manual';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const manualVisible = input.hidden === false;
      const knownVal = [...sel.options].find((o) => o.value)?.value || '';
      sel.value = knownVal;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return initialKnown && customOpen && manualVisible && !!knownVal && input.hidden === true && title.textContent.length > 0;
    })()`),
  });

  await evaluate(`(() => {
    const frame = document.getElementById('app');
    const other = JSON.parse(JSON.stringify(snapshot.tasks.find(t => t.id === 'task_demo_5')));
    other.id = 'task_group_alpha'; other.title = '另一项目会话'; other.cwd = 'D:/workspace/alpha-web';
    other.sessionId = snapshot.currentSessionId || 'session_demo'; other.origin = 'chat'; other.status = 'succeeded';
    snapshot.tasks = [...snapshot.tasks.map(t => t.id === 'task_demo_5' ? { ...t, cwd: 'D:/workspace/beta-api' } : t), other];
    snapshot.revision += 1;
    frame.contentWindow.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { content: [], structuredContent: { ...snapshot, view: '分组测试' } } }, '*');
    return true;
  })()`)
  await waitFor(`document.querySelectorAll('.session-rail-group-head').length >= 2`)
  await installArchiveMock()

  report.cases.push({
    name: "session-rail-grouped-collapse-and-keyed-item",
    ok: await evaluateApp(`(() => {
      const heads = [...document.querySelectorAll('.session-rail-group-head')];
      const beta = heads.find((h) => (h.getAttribute('title') || '') === 'D:/workspace/beta-api');
      const itemBefore = document.querySelector('button.session-rail-item[data-session-id="task_demo_5"]');
      if (!beta || !itemBefore || beta.textContent.indexOf('beta-api') < 0) return false;
      itemBefore.__keepIdentity = true;
      beta.click();
      const collapsed = beta.getAttribute('aria-expanded') === 'false' && !document.querySelector('button.session-rail-item[data-session-id="task_demo_5"]');
      beta.click();
      const itemAfter = document.querySelector('button.session-rail-item[data-session-id="task_demo_5"]');
      return collapsed && beta.getAttribute('aria-expanded') === 'true' && !!itemAfter && itemAfter.__keepIdentity === true;
    })()`),
  });

  report.cases.push({
    name: "session-rail-archive-sibling-not-nested-and-disabled-active",
    ok: await evaluateApp(`(() => {
      const rail = document.querySelector('.session-rail');
      const det = document.querySelector('details.session-rail-archived');
      const rows = [...document.querySelectorAll('.session-rail-list .session-rail-row')];
      const cssText = [...document.styleSheets].flatMap((s) => { try { return [...s.cssRules].map((r) => r.cssText); } catch { return []; } }).join(' ');
      const structureOk = rows.length > 0 && rows.every((row) => {
        const item = row.querySelector('button.session-rail-item');
        const arc = row.querySelector(':scope > button.session-rail-archive');
        return item && arc && arc.parentElement === row && !item.contains(arc) && row.querySelectorAll('button button').length === 0
          && arc.getAttribute('title') === '归档' && arc.getAttribute('aria-label') === '归档会话';
      });
      const runningBtn = document.querySelector('button.session-rail-item[data-session-id="task_demo_1"]')?.parentElement?.querySelector('button.session-rail-archive');
      const termBtn = document.querySelector('button.session-rail-item[data-session-id="task_demo_5"]')?.parentElement?.querySelector('button.session-rail-archive');
      const discoverable = cssText.includes('.session-rail-row:hover') && cssText.includes(':focus-within') && (cssText.includes('hover: none') || cssText.includes('hover:none'));
      const st = (det?.querySelector('summary')?.textContent || '').trim(), summaryOk = st.startsWith('已归档（') && st.endsWith('）') && st.length >= 5;
      return !!rail && rail.lastElementChild === det && !!det && det.open === false && summaryOk && structureOk && runningBtn?.disabled === true && termBtn?.disabled === false && discoverable;
    })()`),
  });

  await evaluateApp(`document.querySelector('button.session-rail-item[data-session-id="task_demo_5"]')?.parentElement?.querySelector('button.session-rail-archive')?.click()`)
  await waitFor(`!document.querySelector('button.session-rail-item[data-session-id="task_demo_5"]') && (document.querySelector('.session-rail-archived summary')?.textContent || '').includes('1')`)
  const archiveTrace = await evaluate(`({ calls: window.__toolCalls.filter(c => c.name === 'team_session_manage'), toast: document.querySelector('#app').contentDocument.body.textContent.includes('已归档会话') })`)
  report.cases.push({
    name: "session-rail-archive-action-and-count-toast",
    ok: archiveTrace.toast && archiveTrace.calls.some((c) => c.args?.action === 'archive' && c.args?.taskId === 'task_demo_5'),
    detail: { calls: archiveTrace.calls.length, toast: archiveTrace.toast },
  });

  await evaluateApp(`(() => { const d = document.querySelector('details.session-rail-archived'); if (d && !d.open) d.querySelector('summary')?.click(); return true; })()`)
  await waitFor(`document.querySelector('details.session-rail-archived')?.open === true && document.querySelectorAll('.session-rail-restore').length >= 1`)
  const archivedLoad = await evaluate(`({ snapCalls: window.__toolCalls.filter(c => c.name === 'team_snapshot' && c.args?.includeArchived === true && c.args?.archivedLimit === 30).length, siblingOk: (() => { const doc = document.querySelector('#app').contentDocument; const r = doc.querySelector('.session-rail-restore'); const item = r?.parentElement?.querySelector('.session-rail-item'); return !!(r && item && r.parentElement === item.parentElement && !item.contains(r)); })() })`)
  await evaluateApp(`document.querySelector('.session-rail-restore')?.click()`)
  await waitFor(`!!document.querySelector('button.session-rail-item[data-session-id="task_demo_5"]') && !document.querySelector('.session-rail-restore')`)
  const unarchiveCalls = await evaluate(`window.__toolCalls.filter(c => c.name === 'team_session_manage' && c.args?.action === 'unarchive').length`)
  report.cases.push({
    name: "session-rail-archived-default-collapsed-expand-and-restore",
    ok: archivedLoad.snapCalls >= 1 && archivedLoad.siblingOk && unarchiveCalls >= 1,
    detail: { ...archivedLoad, unarchiveCalls },
  });

  // 4z-b. HD-03: 4 palettes x 5 accents (light palettes cyan/amber/emerald/iris + full matrix) CSS cascade AA
  await navigate(`${preview.url}/?theme=light&view=chat&material=solid&palette=crystal&accent=cyan`, 1200, 900)
  await waitFor(`!!document.querySelector('.chat-view') && document.documentElement.dataset.palette === 'crystal'`)
  const hd03Matrix = await evaluateApp(`(() => {
    const root = document.documentElement, cs = getComputedStyle(root);
    for (const p of ['--accent','--accent-strong','--accent-2','--accent-3','--accent-ink','--accent-soft','--accent-line']) root.style.removeProperty(p);
    const parse = (input) => {
      const t = String(input).trim();
      if (t.indexOf('rgb') === 0) { const inner = t.slice(t.indexOf('(') + 1, t.lastIndexOf(')')); return inner.split(',').slice(0, 3).map((x) => parseFloat(x)); }
      const h = t.replace('#', ''); const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
      return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16));
    };
    const lum = (rgb) => { const l = rgb.map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }); return 0.2126 * l[0] + 0.7152 * l[1] + 0.0722 * l[2]; };
    const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    const combos = [];
    for (const palette of ['obsidian', 'warm', 'crystal', 'alabaster']) {
      root.dataset.palette = palette;
      root.dataset.theme = palette === 'crystal' || palette === 'alabaster' ? 'light' : 'dark';
      for (const accent of ['cobalt', 'cyan', 'amber', 'emerald', 'iris']) {
        root.dataset.accent = accent;
        const c = getComputedStyle(root);
        const acc = parse(c.getPropertyValue('--accent')), ink = parse(c.getPropertyValue('--accent-ink')), bg = parse(c.getPropertyValue('--bg-canvas')), surface = parse(c.getPropertyValue('--surface'));
        const whiteRatio = ratio(acc, [255, 255, 255]);
        const onBg = ratio(acc, bg), inkOnAcc = ratio(ink, acc), onSurface = ratio(acc, surface);
        const light = palette === 'crystal' || palette === 'alabaster';
        const ok = inkOnAcc >= 4.5 && (light ? onBg >= 4.5 && whiteRatio >= 4.5 && onSurface >= 4.5 : true);
        combos.push({ palette, accent, light, inkOnAcc: Number(inkOnAcc.toFixed(2)), onBg: Number(onBg.toFixed(2)), whiteRatio: Number(whiteRatio.toFixed(2)), onSurface: Number(onSurface.toFixed(2)), ok });
      }
    }
    return { combos, lightCombos: combos.filter((c) => c.light), failed: combos.filter((c) => !c.ok) };
  })()`)
  report.cases.push({
    name: "hd03-4x5-palette-accent-wcag-aa-including-light",
    ok: hd03Matrix.combos.length === 20 && hd03Matrix.lightCombos.length === 10 && hd03Matrix.failed.length === 0,
    detail: { failed: hd03Matrix.failed, lightMinInkOnAcc: Math.min(...hd03Matrix.lightCombos.map((c) => c.inkOnAcc)), lightMinOnBg: Math.min(...hd03Matrix.lightCombos.map((c) => c.onBg)) },
  });

  // 4z-c. Markdown new syntax + diff +/- highlighting + zero auto <a> links
  await navigate(`${preview.url}/?theme=dark&view=chat&material=solid&palette=obsidian&accent=cobalt`, 1200, 900)
  await waitFor(`!!document.querySelector('.chat-view') && document.querySelectorAll('button.session-rail-item').length >= 1`)
  await evaluate(`(() => {
    const frame = document.getElementById('app');
    const now = new Date().toISOString();
    const bt = String.fromCharCode(96), md = ['**粗体文字** 与 *斜体文字* 和 ~~删除线~~', '', '1. 第一项', '2. 第二项', '', '> 引用内容', '', '访问 https://example.com 或 [文字](https://example.com)', '', bt+bt+bt+'diff', '@@ -1,2 +1,2 @@', '-old line', '+new line', bt+bt+bt].join(String.fromCharCode(10));
    const task = { id: 'task_md_w3ui', runId: 'run_md_w3ui', sessionId: snapshot.currentSessionId || 'session_demo', providerId: 'claude', providerName: 'Claude Code', title: 'Markdown W3 验证', prompt: 'markdown', mode: 'read', status: 'succeeded', createdAt: now, startedAt: now, finishedAt: now, cwd: 'D:/workspace/demo', dependsOn: [], executionMode: 'standalone', resumeMode: 'none', origin: 'chat', skillIds: [], injectedSkills: [], events: [{ seq: 1, at: now, type: 'message', role: 'user', text: '展示 markdown' }, { seq: 2, at: now, type: 'message', role: 'assistant', text: md }], progress: { phase: 'done', label: '已完成' } };
    snapshot.tasks = [...snapshot.tasks.filter(t => t.id !== task.id), task];
    snapshot.revision += 1;
    frame.contentWindow.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { content: [], structuredContent: { ...snapshot, view: 'Markdown W3' } } }, '*');
    return true;
  })()`)
  await waitFor(`!!document.querySelector('button.session-rail-item[data-session-id="task_md_w3ui"]')`)
  await evaluateApp(`document.querySelector('button.session-rail-item[data-session-id="task_md_w3ui"]')?.click()`)
  await waitFor(`!!document.querySelector('.chat-stream .md-diff-add') && !!document.querySelector('.chat-stream .md-quote')`)
  report.cases.push({
    name: "markdown-bold-em-del-ol-quote-diff-and-zero-links",
    ok: await evaluateApp(`(() => {
      const root = document.querySelector('.chat-stream');
      return !!root.querySelector('strong') && root.querySelector('strong').textContent === '粗体文字'
        && !!root.querySelector('em') && root.querySelector('em').textContent === '斜体文字'
        && !!root.querySelector('del') && !!root.querySelector('ol') && root.querySelectorAll('ol li').length === 2
        && !!root.querySelector('blockquote') && root.querySelector('blockquote').textContent.includes('引用内容')
        && root.querySelectorAll('a').length === 0
        && root.querySelector('.md-diff-hunk')?.textContent.includes('@@')
        && root.querySelector('.md-diff-del')?.textContent === '-old line'
        && root.querySelector('.md-diff-add')?.textContent === '+new line';
    })()`),
  });
  await evaluateApp(`document.querySelector('button.session-rail-item[data-session-id="task_demo_1"]')?.click(), true`)
  await waitFor(`document.querySelectorAll('.chat-tool-group .chat-tool-item').length >= 1`)
  report.cases.push({
    name: "structured-tool-rows-in-tool-group",
    ok: await evaluateApp(`(() => {
      const g = document.querySelector('.chat-tool-group'), item = g?.querySelector('.chat-tool-item'), name = g?.querySelector('.chat-tool-name'), brief = g?.querySelector('.chat-tool-brief'), detail = item?.querySelector('.chat-tool-detail');
      return !!g && !!item && item.tagName === 'DETAILS' && !!name && /Read|Edit/.test(name.textContent || '') && !!brief && !!detail && detail.textContent.includes('工具调用');
    })()`),
  });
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
