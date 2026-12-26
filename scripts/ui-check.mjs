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
        "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
        "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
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
  let dbg=""; try { dbg = await evaluate(`(() => { const f=document.querySelector('#app'); const doc=f?.contentDocument; return JSON.stringify({href:location.href, frame:!!f, view:doc?.querySelector('.chat-view')?.dataset?.layout ?? null, flow:!!doc?.querySelector('.flow-root'), main:doc?.querySelector('.main-view')?.getAttribute('aria-label') ?? null, text:doc?.body?.innerText?.slice(0,120)}) })()`) } catch {}
  throw new Error(`Timed out waiting for: ${expression} :: ${dbg} :: ${JSON.stringify(exceptions.slice(-1)).slice(0,600)}`)
}
async function navigate(url, width, height) {
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }, sessionId)
  const navigation = await send("Page.navigate", { url }, sessionId)
  if (navigation.errorText) throw new Error(`Navigation failed: ${navigation.errorText}`)
  try {
    await waitFor(`document.readyState === 'complete' && !!document.querySelector('.settings-btn')`)
    await waitFor(`document.body.textContent.includes('CLI 团队控制台')`)
  } catch (error) {
    const debug = await evaluate(`(() => { const frame = document.querySelector('#app'); const doc = frame?.contentDocument; return JSON.stringify({href:location.href,ready:document.readyState,frameReady:doc?.readyState,frameText:doc?.body?.innerText?.slice(0,500),frameHtml:doc?.documentElement?.innerHTML?.slice(0,300),frames:[...document.querySelectorAll('iframe')].map(item=>item.src)}) })()`)
    throw new Error(`${error.message}\n${debug}`)
  }
}
async function noOverflow() {
  return await evaluateApp(`document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1`)
}

const report = { cases: [], exceptions }
try {
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-root') && document.querySelectorAll('.flow-node').length === 6 && !document.querySelector('.flow-node .task-session')`)
  report.cases.push({ name: "single-task-flow", noOverflow: await noOverflow() })
  report.cases.push({
    name: "flow-scoped-to-current-session",
    ok: await evaluateApp(`document.querySelectorAll('.flow-node').length === 6 && !document.body.textContent.includes('旧会话任务')`),
  })
  report.cases.push({
    name: "compact-flow-cards",
    ok: await evaluateApp(`(() => {
      const cards=[...document.querySelectorAll('.flow-node')];
      return cards.length === 6 && cards.every(card => {
        const rect=card.getBoundingClientRect();
        const maxHeight=card.querySelector('.inline-approval') ? 460 : 260;
        return !card.querySelector('.task-session') && rect.height <= maxHeight && getComputedStyle(card).gridColumnStart === 'auto';
      });
    })()`),
  })
  report.cases.push({
    name: "flow-card-cli-identity-and-signal",
    ok: await evaluateApp(`(() => {
      const card=document.querySelector('.flow-node[data-task-id="task_demo_1"]');
      return !!card && card.querySelector('.flow-node-identity strong')?.textContent.includes('Claude') && card.querySelector('.flow-node-identity .mono')?.textContent === 'claude' && !!card.querySelector('.flow-node-event') && !!card.querySelector('.flow-progress');
    })()`),
  })
  report.cases.push({
    name: "execution-mode-indicator",
    ok: await evaluateApp(`(() => { const mode=document.querySelector('.flow-exec-mode'); return !!mode && /串行|并行|空闲|已结束|等待执行/.test(mode.textContent) && ['parallel','serial','cwd','idle','waiting'].includes(mode.dataset.execMode) })()`),
  })
  report.cases.push({
    name: "full-session-dialog",
    ok: await evaluateApp(`(() => { const card=document.querySelector('.flow-node'); const open=[...card.querySelectorAll('button')].find(b=>b.textContent.includes('打开会话')); open?.click(); return !!document.querySelector('.task-dialog') && !!document.querySelector('.task-dialog .task-session') })()`),
  })
  await waitFor(`document.activeElement && document.activeElement.closest('.task-dialog')`)
  report.cases.push({ name: "dialog-initial-focus", ok: true })
  await evaluateApp(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))`)
  await waitFor(`!document.querySelector('.task-dialog')`)
  report.cases.push({
    name: "flow-card-open-session-action",
    ok: await evaluateApp(`(() => { const card=document.querySelector('.flow-node'); return !!card && !card.querySelector('.task-session') && [...card.querySelectorAll('button')].some(button=>button.textContent.includes('打开会话')) })()`),
  })

  await waitFor(`!!document.querySelector('.flow-node[data-provider-id="codebuddy"] .inline-approval')`)
  report.cases.push({
    name: "inline-approval-visible-and-editable",
    ok: await evaluateApp(`(() => { const panel=document.querySelector('.inline-approval'); const input=panel?.querySelector('textarea'); return !!panel && !!input && input.value==='npm test' && panel.textContent.includes('批准') && panel.textContent.includes('拒绝') })()`),
  })
  await evaluateApp(`(() => { const panel=document.querySelector('.inline-approval'); const input=panel?.querySelector('textarea'); if(input) input.value='npm test -- --runInBand'; const allow=[...panel.querySelectorAll('button')].find(button=>button.textContent.includes('批准')); allow?.click() })()`)
  await waitFor(`!document.querySelector('.inline-approval')`, 8000)
  report.cases.push({ name: "inline-approval-roundtrip", ok: true })

  await evaluateApp(`document.querySelector('.settings-btn').click()`)
  await waitFor(`document.body.textContent.includes('团队设置') && document.querySelectorAll('.provider-card').length >= 9`)
  report.cases.push({ name: "settings-open", noOverflow: await noOverflow() })
  report.cases.push({
    name: "core-nine-and-optional-catalog",
    ok: await evaluateApp(`(() => {
      const ids=[...document.querySelectorAll('.provider-card')].map(card=>card.dataset.providerId);
      const core=['claude','codex','codebuddy','qwen','doubao','kimi','stepcode','opencode','antigravity','qoder'];
      const iconsOk=core.every(id=>{const img=document.querySelector('.provider-card[data-provider-id="'+id+'"] img');return !!img&&img.complete&&img.naturalWidth>0});
      const options=[...document.querySelectorAll('.provider-add-row select option')].map(option=>option.value);
      const optional=['minimax','mimo','aider','copilot','goose','droid','cline'];
      const removed=['gemini','iflow','crush','amp','cursor','continue','trae'];
      return core.every(id=>ids.includes(id)) && removed.every(id=>!ids.includes(id)&&!options.includes(id)) && iconsOk && document.body.textContent.includes('其他 CLI 工具') && optional.every(id=>options.includes(id));
    })()`),
  })
  report.cases.push({
    name: "settings-active-cli-only-and-inactive-collapsed",
    ok: await evaluateApp(`(() => {
      const inactive=document.querySelector('details[data-inactive-cli-drawer]');
      const options=[...document.querySelectorAll('.provider-add-row select option')].map(o=>o.textContent||'');
      const shortNames=options.length>0 && options.every(t=>t.length<=24 && !t.includes('headless'));
      return !!inactive && inactive.open===false && !!inactive.querySelector('.provider-card[data-provider-id="opencode"]') && shortNames;
    })()`),
  })
  await evaluateApp(`document.querySelector('[data-settings-nav="environment"]')?.click()`)
  await waitFor(`!document.querySelector('[data-wsl-settings]')?.hidden`)
  report.cases.push({
    name: "settings-wsl-card-and-fold-sections",
    ok: await evaluateApp(`(() => {
      const wsl=document.querySelector('[data-wsl-settings]');
      const customFold=document.querySelector('details.settings-custom-fold');
      const membersFold=document.querySelector('details.members-section');
      const trustFold=document.querySelector('details.trust-section');
      return !!wsl && !!wsl.querySelector('#setting-wsl-enabled') && !!wsl.querySelector('#setting-wsl-distro') && !!wsl.querySelector('[data-wsl-scan]')
        && !!customFold && customFold.open===false && !!membersFold && membersFold.open===false && !!trustFold && trustFold.open===false;
    })()`),
  })
  await evaluateApp(`document.querySelector('[data-wsl-scan]')?.click()`)
  await waitFor(`!!document.querySelector('.wsl-discover-item')`, 8000)
  report.cases.push({
    name: "settings-wsl-discover-render",
    noOverflow: await noOverflow(),
    ok: await evaluateApp(`(() => {
      const sec = document.querySelector('[data-wsl-settings]');
      const fold = sec?.querySelector('details[data-wsl-discover-fold]');
      const btns = [...(sec?.querySelectorAll('.wsl-discover-item button') ?? [])];
      if (!sec || !fold || fold.open !== true || btns.length < 2) return false;
      const secRight = sec.getBoundingClientRect().right;
      const fit = btns.every(b => b.getBoundingClientRect().right <= secRight + 1);
      fold.querySelector('summary')?.click();
      const collapsed = fold.open === false;
      return fit && collapsed && (sec.textContent ?? '').includes('/usr/local/bin/qodercli');
    })()`),
  })
  await evaluateApp(`(() => {
    const fold = document.querySelector('details[data-wsl-discover-fold]');
    if (fold) fold.open = true;
    const addBtn = [...document.querySelectorAll('.wsl-discover-item button')].find(b => b.textContent?.includes('加入团队'));
    addBtn?.click();
  })()`)
  await evaluateApp(`document.querySelector('[data-settings-nav="providers"]')?.click()`)
  await waitFor(`!!document.querySelector('[data-cli-group="wsl"] .provider-card')`, 8000)
  report.cases.push({
    name: "settings-windows-wsl-grouped",
    ok: await evaluateApp(`(() => {
      const host = document.querySelector('[data-cli-group="host"]');
      const wsl = document.querySelector('[data-cli-group="wsl"]');
      const cwdInput = document.querySelector('#setting-wsl-default-cwd');
      return !!host && !!wsl && !!cwdInput
        && !!host.querySelector('.provider-card[data-provider-id="codebuddy"]')
        && !host.querySelector('.provider-card[data-provider-id="wsl-qoder"]')
        && !!wsl.querySelector('.provider-card[data-provider-id="wsl-qoder"]');
    })()`),
  })
  report.cases.push({
    name: "provider-availability-warnings",
    ok: await evaluateApp(`(() => { const doubao=document.querySelector('.provider-card[data-provider-id="doubao"]'); const antigravity=document.querySelector('.provider-card[data-provider-id="antigravity"]'); return !!doubao && !doubao.textContent.includes('个人可用性提示') && !doubao.textContent.includes('需团队订阅') && !!antigravity && antigravity.textContent.includes('有条件可用') && antigravity.textContent.includes('香港/澳门') })()`),
  })
  report.cases.push({
    name: "restored-tools-standard-one-click",
    ok: await evaluateApp(`(() => {
      return ['doubao','antigravity'].every(id => {
        const card=document.querySelector('.provider-card[data-provider-id="'+id+'"]');
        if(!card) return false;
        const primary=card.querySelector('.provider-primary-action');
        const moreText=card.querySelector('.provider-more-list')?.textContent ?? '';
        return !!primary && /检测|一键(安装|更新|修复)/.test(primary.textContent ?? '')
          && moreText.includes('复制安装命令') && moreText.includes('复制更新命令')
          && card.textContent.includes('安装命令：') && card.textContent.includes('更新命令：');
      });
    })()`),
  })
  report.cases.push({
    name: "no-update-endpoint-notes",
    ok: await evaluateApp(`(() => {
      return ['antigravity'].every(id => {
        const card=document.querySelector('.provider-card[data-provider-id="'+id+'"]');
        return !!card && card.textContent.includes('无公开版本端点');
      });
    })()`),
  })
  report.cases.push({
    name: "update-available-badge",
    ok: await evaluateApp(`document.querySelector('.provider-card[data-provider-id="codebuddy"]')?.textContent.includes('可更新') === true`),
  })
  await evaluateApp(`(() => { const button=[...document.querySelectorAll('.provider-update-row button')].find(item=>item.textContent.includes('检查全部更新')); button?.click() })()`)
  await waitFor(`document.querySelector('.provider-card[data-provider-id="codebuddy"]')?.textContent.includes('可更新') === true`, 8000)
  report.cases.push({ name: "manual-update-check", ok: true })
  await waitFor(`document.querySelectorAll('.provider-body:not([hidden])').length === 0`)
  report.cases.push({ name: "provider-cards-default-collapsed", ok: true })
  await evaluateApp(`document.querySelector('.provider-card[data-provider-id="codebuddy"] .provider-head-toggle').click()`)
  await waitFor(`!document.querySelector('.provider-card[data-provider-id="codebuddy"] .provider-body').hidden`)
  await waitFor(`document.querySelectorAll('.provider-model .model-combobox').length >= 5`)
  report.cases.push({
    name: "update-source-label",
    ok: await evaluateApp(`(() => { const card=document.querySelector('.provider-card[data-provider-id="codebuddy"]'); return card.textContent.includes('检测源 npm registry') && card.textContent.includes('与安装渠道可能不同') })()`),
  })
  report.cases.push({
    name: "provider-reasoning-context-and-model",
    ok: await evaluateApp(`(() => { const card=document.querySelector('.provider-card[data-provider-id="codebuddy"]'); const effort=card.querySelector('#effort-codebuddy'); const context=card.querySelector('#context-codebuddy'); return !!effort && effort.options.length >= 7 && !!context && context.options.length === 3 && !!card.querySelector('input[role="combobox"]') })()`),
  })
  await evaluateApp(`document.querySelector('.provider-card[data-provider-id="codebuddy"] input[role="combobox"]').focus()`)
  await waitFor(`!!document.querySelector('.provider-card[data-provider-id="codebuddy"] .model-options:not([hidden])')`)
  report.cases.push({
    name: "model-menu-lists-all-discovered-models",
    ok: await evaluateApp(`document.querySelectorAll('.provider-card[data-provider-id="codebuddy"] .model-option').length >= 4`),
  })
  report.cases.push({
    name: "model-source-labels",
    ok: await evaluateApp(`(() => {
      const card = document.querySelector('.provider-card[data-provider-id="codebuddy"]');
      const hint = card.querySelector('.model-source-hint')?.textContent ?? '';
      const meta = [...card.querySelectorAll('.model-option-meta')].map((node) => node.textContent).join('|');
      return hint.includes('CLI 实时') && hint.includes('用户配置') && hint.includes('内置回退')
        && meta.includes('CLI 实时') && meta.includes('用户配置') && meta.includes('内置回退');
    })()`),
  })
  report.cases.push({
    name: "unsupported-model-warning",
    ok: await evaluateApp(`(() => { const card=document.querySelector('.provider-card[data-provider-id="codebuddy"]'); const input=card.querySelector('input[role="combobox"]'); input.value='definitely-unsupported-model'; input.dispatchEvent(new Event('input',{bubbles:true})); const warning=card.querySelector('.model-warning'); return !!warning && !warning.hidden && warning.textContent.includes('不会静默改用其他模型') })()`),
  })
  report.cases.push({
    name: "step-a5-qoder-labels-doubao-hidden-autosave-scope",
    ok: await evaluateApp(`(() => {
      const qoder=document.querySelector('.provider-card[data-provider-id="qoder"]');
      const doubao=document.querySelector('.provider-card[data-provider-id="doubao"]');
      const qCtx=[...(qoder?.querySelectorAll('#context-qoder option')??[])].map(o=>o.textContent);
      const dCtxSel=doubao?.querySelector('#context-doubao');
      const dCtxNote=doubao?.querySelector('[data-unsupported-param="contextWindow"]');
      const cbSelect=document.querySelector('#effort-codebuddy');
      if(cbSelect){cbSelect.value='low';cbSelect.dispatchEvent(new Event('change',{bubbles:true}));}
      const cbPill=document.querySelector('.autosave-pill[data-autosave-scope="provider:codebuddy"]');
      const qPill=document.querySelector('.autosave-pill[data-autosave-scope="provider:qoder"]');
      return qCtx.includes('400K') && qCtx.includes('1M') && !!dCtxSel && dCtxSel.hidden===true && !!dCtxNote
        && cbPill?.dataset.autosaveState==='dirty' && qPill?.dataset.autosaveState==='idle';
    })()`),
  })

  await waitFor(`!!document.querySelector('#setting-theme')`)
  report.cases.push({
    name: "theme-presets-available",
    ok: await evaluateApp(`(() => { const select=document.querySelector('#setting-theme'); return !!select && select.options.length >= 7 })()`),
  })
  await evaluateApp(`(() => { const select=document.querySelector('#setting-theme'); select.value='forest'; select.dispatchEvent(new Event('change',{bubbles:true})) })()`)
  await waitFor(`document.documentElement.dataset.theme === 'forest'`, 8000)
  await evaluateApp(`(() => { const input=document.querySelector('[data-theme-color="accentColor"]'); input.value='#ff00aa'; input.dispatchEvent(new Event('input',{bubbles:true})); input.dispatchEvent(new Event('change',{bubbles:true})); })()`)
  await waitFor(`getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() === '#ff00aa'`, 8000)
  report.cases.push({ name: "theme-custom-accent", ok: true })
  report.cases.push({
    name: "settings-autosave-and-scope-note",
    ok: await evaluateApp(`(() => {
      const pill = document.querySelector('.settings-autosave .autosave-pill');
      const note = document.querySelector('.settings-autosave .settings-scope-note');
      return !!pill && pill.dataset.autosaveState === 'saved'
        && !!note && note.textContent.includes('仅对新派发任务生效，不追溯运行中任务');
    })()`),
  })

  // ---- V06: 工具返回 isError:true 必须显示失败，不得假成功 ----
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark&failConfigSave=1`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-root')`)
  await evaluateApp(`document.querySelector('.settings-btn').click()`)
  await waitFor(`!!document.querySelector('.provider-card[data-provider-id="codebuddy"]')`, 8000)
  await evaluateApp(`document.querySelector('.provider-card[data-provider-id="codebuddy"] .provider-head-toggle')?.click()`)
  await waitFor(`!document.querySelector('.provider-card[data-provider-id="codebuddy"] .provider-body')?.hidden`, 8000)
  await evaluateApp(`(() => {
    const select=document.querySelector('#effort-codebuddy');
    if(select){ select.value='low'; select.dispatchEvent(new Event('change',{bubbles:true})); }
  })()`)
  await waitFor(`(() => {
    const pill=document.querySelector('.autosave-pill[data-autosave-scope="provider:codebuddy"]');
    const toast=[...document.querySelectorAll('.toast')].find(item=>item.textContent?.includes('模拟保存失败'));
    return pill?.dataset.autosaveState==='error' && !!toast && toast.classList.contains('toast-error');
  })()`, 8000)
  report.cases.push({
    name: "V06-tool-isError-surfaces-error-not-fake-success",
    ok: await evaluateApp(`(() => {
      const pill=document.querySelector('.autosave-pill[data-autosave-scope="provider:codebuddy"]');
      const pillText=pill?.textContent??'';
      const toast=[...document.querySelectorAll('.toast')].find(item=>item.textContent?.includes('模拟保存失败'));
      return !!pill && pill.dataset.autosaveState==='error'
        && pillText.includes('失败：模拟保存失败')
        && !!toast && toast.classList.contains('toast-error') && toast.textContent.includes('模拟保存失败')
        && !document.querySelector('.toast-success');
    })()`),
  })

  await evaluateApp(`(() => { const select=document.querySelector('.provider-add-row select'); if(select){select.value='minimax'; select.dispatchEvent(new Event('change',{bubbles:true}))} const button=[...document.querySelectorAll('.provider-add-row button')].find(item=>item.textContent.includes('添加 CLI')); button?.click() })()`)
  await waitFor(`!!document.querySelector('.provider-card[data-provider-id="minimax"]')`, 8000)
  await evaluateApp(`document.querySelector('.provider-card[data-provider-id="minimax"] .provider-head-toggle').click()`)
  await waitFor(`!document.querySelector('.provider-card[data-provider-id="minimax"] .provider-body').hidden`)
  report.cases.push({
    name: "optional-cli-add-and-links",
    ok: await evaluateApp(`(() => {
      const card=document.querySelector('.provider-card[data-provider-id="minimax"]');
      const img=card?.querySelector('img');
      const more=card?.querySelector('details.provider-more-menu');
      if (more) more.open = true;
      const install=[...(card?.querySelectorAll('.provider-more-list button') ?? [])].find(b=>b.textContent.includes('安装文档'));
      const home=[...(card?.querySelectorAll('.provider-more-list button') ?? [])].find(b=>b.textContent.includes('官网'));
      return !!img && img.complete && img.naturalWidth>0 && card.textContent.includes('未检测') && !!install && !!home;
    })()`),
  })
  await evaluateApp(`(() => { const card=document.querySelector('.provider-card[data-provider-id="minimax"]'); const button=card.querySelector('.provider-actions .provider-primary-action'); button?.click() })()`)
  await waitFor(`!!document.querySelector('.provider-card[data-provider-id="minimax"] .install-log')`, 8000)
  await waitFor(`document.querySelector('.provider-card[data-provider-id="minimax"]').dataset.installStatus === 'installed'`, 10000)
  report.cases.push({
    name: "one-click-install-streaming-and-version",
    ok: await evaluateApp(`(() => { const card=document.querySelector('.provider-card[data-provider-id="minimax"]'); const log=card.querySelector('.install-log')?.textContent ?? ''; return log.includes('Resolving package metadata') && log.includes('安装命令执行完成') && card.textContent.includes('已安装 v1.2.3') && !!card.querySelector('.install-command code') })()`),
  })
  await evaluateApp(`(() => { const card=document.querySelector('.provider-card[data-provider-id="minimax"]'); const more=card.querySelector('details.provider-more-menu'); if(more) more.open=true; const button=[...card.querySelectorAll('.provider-more-list button')].find(item=>item.textContent.includes('移除可选 CLI')); button?.click() })()`)
  await waitFor(`!!document.querySelector('.confirm-actions .btn-danger')`, 4000)
  await evaluateApp(`document.querySelector('.confirm-actions .btn-danger')?.click()`)
  await waitFor(`!document.querySelector('.provider-card[data-provider-id="minimax"]')`, 8000)
  report.cases.push({ name: "optional-cli-remove", ok: true })

  await evaluateApp(`document.querySelector('.settings-back').click()`)
  await waitFor(`!!document.querySelector('.flow-root')`)

  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark&simulate=1`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-node[data-task-id="task_demo_1"] .flow-node-event')`)
  const beforeLive = await evaluateApp(`document.querySelector('.flow-node[data-task-id="task_demo_1"] .flow-node-event')?.textContent`)
  await new Promise(resolve => setTimeout(resolve, 2600))
  const afterLive = await evaluateApp(`document.querySelector('.flow-node[data-task-id="task_demo_1"] .flow-node-event')?.textContent`)
  report.cases.push({ name: "flow-signal-live-refresh", ok: beforeLive !== afterLive })

  await navigate(`${preview.url}/?theme=light&view=flow&preset=sand`, 768, 900)
  await waitFor(`!!document.querySelector('.flow-root') && !document.querySelector('.flow-node .task-session')`)
  report.cases.push({ name: "flow-light-768", noOverflow: await noOverflow() })

  await navigate(`${preview.url}/?theme=dark&view=flow&preset=sakura`, 480, 900)
  await waitFor(`!!document.querySelector('.flow-root')`)
  report.cases.push({ name: "flow-sakura-480", noOverflow: await noOverflow() })

  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark`, 320, 700)
  await waitFor(`!!document.querySelector('.flow-root')`)
  report.cases.push({ name: "flow-dark-320", noOverflow: await noOverflow() })
  await evaluateApp(`document.querySelector('.settings-btn').click()`)
  await waitFor(`document.body.textContent.includes('团队设置')`)
  report.cases.push({ name: "settings-dark-320", noOverflow: await noOverflow() })

  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark&screen=idle`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-root')`)
  report.cases.push({
    name: "finished-run-execution-indicator",
    ok: await evaluateApp(`(() => { const mode=document.querySelector('.flow-exec-mode'); return !!mode && mode.dataset.execMode === 'idle' && mode.textContent.includes('已结束') && !mode.textContent.includes('并行') })()`),
  })

  // ---- 三段主导航（流程 · 对话 · 设置）与「安装文档/官网」双链接 ----
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-root')`)
  report.cases.push({
    name: "view-tabs-three-nav",
    ok: await evaluateApp(`(() => {
      const tabs=[...document.querySelectorAll('.view-tab')];
      const texts=tabs.map(t=>(t.textContent||'').trim());
      return tabs.length === 3
        && texts.some(t=>t.includes('流程'))
        && texts.some(t=>t.includes('对话'))
        && texts.some(t=>t.includes('设置'))
        && !document.body.textContent.includes('新建会议');
    })()`),
  })
  await evaluateApp(`document.querySelector('.settings-btn').click()`)
  await waitFor(`document.body.textContent.includes('团队设置')`)
  await evaluateApp(`document.querySelector('.provider-card[data-provider-id="codebuddy"] .provider-head-toggle').click()`)
  await waitFor(`!document.querySelector('.provider-card[data-provider-id="codebuddy"] .provider-body').hidden`)
  report.cases.push({
    name: "provider-dual-links-and-collapsed-avatar",
    ok: await evaluateApp(`(() => {
      const card=document.querySelector('.provider-card[data-provider-id="codebuddy"]');
      const more=card?.querySelector('details.provider-more-menu');
      if (more) more.open = true;
      const install=[...(card?.querySelectorAll('.provider-more-list button') ?? [])].find(b=>b.textContent.includes('安装文档'));
      const home=[...(card?.querySelectorAll('.provider-more-list button') ?? [])].find(b=>b.textContent.includes('官网'));
      const avatarFold=card?.querySelector('details.avatar-fold');
      const primary=card?.querySelector('.provider-actions .provider-primary-action');
      return !!install && !!home && install !== home && !!avatarFold && avatarFold.open === false && !!primary;
    })()`),
  })
  report.cases.push({
    name: "broken-install-state-and-repair",
    ok: await evaluateApp(`(() => { const card=document.querySelector('.provider-card[data-provider-id="opencode"]'); return !!card && card.dataset.installStatus==='broken' && card.textContent.includes('安装损坏') && card.querySelector('.provider-actions .provider-primary-action')?.textContent.includes('一键修复安装'); })()`),
  })
  await evaluateApp(`document.querySelector('.settings-back')?.click()`)

  // ---- v0.25.0: 已固化默认开启的成员视图 / DAG 投影 / 画布均恒常生效 ----
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-root')`)
  report.cases.push({
    name: "flow-dag-permanently-enabled",
    ok: await evaluateApp(`!document.querySelector('[data-flow-projection="legacy_status"]') && document.querySelectorAll('.flow-node').length >= 6`),
    noOverflow: await noOverflow(),
  })

  // ---- P2-1: 任务流程画布（3b） ----
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-canvas[data-canvas-ready="true"]')`)
  report.cases.push({
    name: "flow-canvas-structure",
    ok: await evaluateApp(`(() => {
      const canvas=document.querySelector('.flow-canvas');
      const stage=document.querySelector('.flow-canvas-stage');
      const nodes=[...document.querySelectorAll('.flow-canvas-nodes .flow-node')];
      const actions=[...document.querySelectorAll('.flow-canvas-toolbar [data-canvas-action]')].map(item=>item.dataset.canvasAction);
      return !!canvas && !!stage && nodes.length === 6
        && !!document.querySelector('svg.flow-canvas-edges')
        && document.querySelectorAll('.flow-canvas-lane').length >= 2
        && ['zoom-in','zoom-out','fit','reset'].every(action=>actions.includes(action))
        && !!canvas.getAttribute('aria-label') && canvas.tabIndex === 0
        && nodes.every(node=>node.tabIndex === 0 && !!node.getAttribute('aria-label') && !!node.dataset.taskId)
        && stage.style.transform.includes('translate(');
    })()`),
    noOverflow: await noOverflow(),
  })
  report.cases.push({
    name: "flow-canvas-dag-edges",
    ok: await evaluateApp(`(() => {
      const paths=[...document.querySelectorAll('svg.flow-canvas-edges path')];
      return paths.length >= 4 && paths.every(path=>(path.getAttribute('d')||'').startsWith('M ') && !!path.dataset.edge);
    })()`),
  })
  report.cases.push({
    name: "flow-canvas-wheel-zoom-bounds",
    ok: await evaluateApp(`(() => {
      const canvas=document.querySelector('.flow-canvas');
      const rect=canvas.getBoundingClientRect();
      const wheel=(deltaY)=>canvas.dispatchEvent(new WheelEvent('wheel',{deltaY,clientX:rect.left+rect.width/2,clientY:rect.top+rect.height/2,bubbles:true,cancelable:true}));
      for(let index=0;index<60;index+=1) wheel(-240);
      const max=Number(canvas.dataset.scale);
      for(let index=0;index<140;index+=1) wheel(240);
      const min=Number(canvas.dataset.scale);
      return max === 2.5 && min === 0.25 && canvas.dataset.userAdjusted === 'true';
    })()`),
  })
  report.cases.push({
    name: "flow-canvas-drag-pan",
    ok: await evaluateApp(`(() => {
      const canvas=document.querySelector('.flow-canvas');
      const rect=canvas.getBoundingClientRect();
      const x=rect.left+14, y=rect.top+14;
      const beforeX=Number(canvas.dataset.viewportX), beforeY=Number(canvas.dataset.viewportY);
      canvas.dispatchEvent(new PointerEvent('pointerdown',{pointerId:1,button:0,clientX:x,clientY:y,bubbles:true}));
      canvas.dispatchEvent(new PointerEvent('pointermove',{pointerId:1,button:0,clientX:x+90,clientY:y+40,bubbles:true}));
      canvas.dispatchEvent(new PointerEvent('pointerup',{pointerId:1,button:0,clientX:x+90,clientY:y+40,bubbles:true}));
      return canvas.dataset.userAdjusted === 'true'
        && Number(canvas.dataset.viewportX) === beforeX + 90
        && Number(canvas.dataset.viewportY) === beforeY + 40;
    })()`),
  })
  report.cases.push({
    name: "flow-canvas-fit-and-reset",
    ok: await evaluateApp(`(() => {
      const canvas=document.querySelector('.flow-canvas');
      const click=(action)=>[...document.querySelectorAll('[data-canvas-action]')].find(item=>item.dataset.canvasAction===action)?.click();
      click('fit');
      const fitted=Number(canvas.dataset.scale);
      click('reset');
      return fitted > 0 && fitted <= 1
        && Number(canvas.dataset.scale) === 1
        && Number(canvas.dataset.viewportX) === 0
        && Number(canvas.dataset.viewportY) === 0
        && canvas.dataset.userAdjusted === 'false';
    })()`),
  })
  report.cases.push({
    name: "flow-canvas-keyboard",
    ok: await evaluateApp(`(() => {
      const canvas=document.querySelector('.flow-canvas');
      const first=document.querySelector('.flow-canvas-nodes .flow-node');
      first.focus();
      first.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true,cancelable:true}));
      const moved=document.activeElement !== first && document.activeElement.classList.contains('flow-node');
      canvas.focus();
      canvas.dispatchEvent(new KeyboardEvent('keydown',{key:'+',bubbles:true,cancelable:true}));
      const zoomed=Number(canvas.dataset.scale) > 1;
      canvas.dispatchEvent(new KeyboardEvent('keydown',{key:'0',bubbles:true,cancelable:true}));
      return moved && zoomed && Number(canvas.dataset.scale) === 1;
    })()`),
  })

  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark&simulate=1`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-canvas[data-canvas-ready="true"]')`)
  await evaluateApp(`(() => {
    const canvas=document.querySelector('.flow-canvas');
    const rect=canvas.getBoundingClientRect();
    canvas.dispatchEvent(new WheelEvent('wheel',{deltaY:-300,clientX:rect.left+200,clientY:rect.top+150,bubbles:true,cancelable:true}));
    const node=document.querySelector('.flow-canvas-nodes .flow-node');
    node.focus();
    globalThis.__flowNode=node;
    globalThis.__flowViewport=canvas.dataset.scale+':'+canvas.dataset.viewportX+':'+canvas.dataset.viewportY;
    globalThis.__flowSignal=document.querySelector('.flow-node[data-task-id="task_demo_1"] .flow-node-event')?.textContent ?? '';
  })()`)
  await new Promise(resolve => setTimeout(resolve, 2600))
  report.cases.push({
    name: "flow-canvas-poll-keeps-viewport-focus-and-nodes",
    ok: await evaluateApp(`(() => {
      const canvas=document.querySelector('.flow-canvas');
      const node=document.querySelector('.flow-canvas-nodes .flow-node');
      const viewport=canvas.dataset.scale+':'+canvas.dataset.viewportX+':'+canvas.dataset.viewportY;
      const signal=document.querySelector('.flow-node[data-task-id="task_demo_1"] .flow-node-event')?.textContent ?? '';
      return viewport === globalThis.__flowViewport
        && node === globalThis.__flowNode
        && document.activeElement === globalThis.__flowNode
        && signal !== globalThis.__flowSignal;
    })()`),
  })

  // ---- flow / settings 验证收口（画布在 v0.25.0 固化常开） ----
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-canvas[data-canvas-ready="true"]') && document.querySelectorAll('.flow-node').length === 6`)
  report.cases.push({
    name: "flow-canvas-permanently-enabled",
    ok: await evaluateApp(`!!document.querySelector('.flow-canvas') && document.querySelectorAll('.flow-node').length === 6 && !document.querySelector('[data-flow-projection="legacy_status"]')`),
    noOverflow: await noOverflow(),
  })

  // ---- Antigravity 权限编辑器（0.13.0 Step 2 精简后契约） ----
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-root')`)
  await evaluateApp(`document.querySelector('.settings-btn').click()`)
  await waitFor(`document.body.textContent.includes('团队设置') && !!document.querySelector('.provider-card[data-provider-id="antigravity"]')`)
  await evaluateApp(`document.querySelector('.provider-card[data-provider-id="antigravity"] .provider-head-toggle').click()`)
  await waitFor(`!document.querySelector('.provider-card[data-provider-id="antigravity"] .provider-body').hidden`)
  report.cases.push({
    name: "AGY-settings-permission-editor",
    ok: await evaluateApp(`(() => {
      const card=document.querySelector('.provider-card[data-provider-id="antigravity"]');
      const group=card.querySelector('[role="radiogroup"][data-agy-profile]');
      const scopedBtn=card.querySelector('[data-agy-profile-option="scoped"]');
      const drawer=card.querySelector('details[data-agy-advanced]');
      const extra=card.querySelector('textarea[data-agy-extra-commands]');
      const deny=card.querySelector('details[data-agy-builtin-deny]');
      const save=card.querySelector('button[data-agy-save]');
      const sandbox=card.querySelector('[data-agy-sandbox]');
      return !!group && scopedBtn?.getAttribute('aria-checked')==='true'
        && !!drawer && drawer.open===false && !!extra && !!deny && !!save
        && !!sandbox && sandbox.textContent.includes('沙箱不可用');
    })()`),
  })
  await evaluateApp(`(() => {
    const card=document.querySelector('.provider-card[data-provider-id="antigravity"]');
    const drawer=card?.querySelector('details[data-agy-advanced]');
    if(drawer) drawer.open=true;
    const area=card?.querySelector('textarea[data-agy-extra-commands]');
    if(!area) return;
    area.value='command(*)\\ncommand(git status)';
    area.dispatchEvent(new Event('input',{bubbles:true}));
    area.dispatchEvent(new Event('blur',{bubbles:true}));
  })()`)
  await waitFor(`document.querySelectorAll('.provider-card[data-provider-id="antigravity"] ul[data-agy-rejected] li').length > 0`)
  report.cases.push({
    name: "AGY-settings-rejects-wildcard",
    ok: await evaluateApp(`(() => {
      const list=document.querySelector('.provider-card[data-provider-id="antigravity"] ul[data-agy-rejected]');
      const text=list?.textContent ?? '';
      return text.includes('不允许全局通配') && !text.includes('command(git status)');
    })()`),
  })
  report.cases.push({
    name: "AGY-settings-acp-readonly-snippet",
    ok: await evaluateApp(`(() => {
      const card=document.querySelector('.provider-card[data-provider-id="antigravity"]');
      const details=card?.querySelector('details[data-agy-acp-snippet]');
      if(!details || details.open) return false;
      details.open=true;
      const jsonText=details.querySelector('[data-agy-acp-snippet-json]')?.textContent ?? '';
      const copyBtn=details.querySelector('button[data-agy-copy-snippet]');
      const hasApplyBtn=[...details.querySelectorAll('button')].some(b=>/一键写入|应用到全局/.test(b.textContent ?? ''));
      let validJson=false;
      try { const p=JSON.parse(jsonText); validJson=Array.isArray(p?.permissions?.allow)&&Array.isArray(p?.permissions?.deny); } catch {}
      return !!copyBtn && !hasApplyBtn && validJson;
    })()`),
  })

  // ---- 主视图聚焦输入时，轮询不得重建 DOM 打断焦点 ----
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark&simulate=1`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-node[data-task-id="task_demo_4"] .inline-approval textarea')`)
  report.cases.push({
    name: "flow-sticky-approval-bar",
    ok: await evaluateApp(`(() => {
      const bar=document.querySelector('[data-sticky-approval]');
      const title=bar?.querySelector('.sticky-approval-title');
      const cmd=bar?.querySelector('.sticky-approval-command');
      return !!bar && !!title && title.textContent.includes('待审批') && !!cmd;
    })()`),
  })
  await evaluateApp(`(() => {
    const input = document.querySelector('.flow-node[data-task-id="task_demo_4"] .inline-approval textarea');
    if (!input) return;
    input.focus();
    input.value = 'npm test -- --draft-keep';
    globalThis.__approvalInput = input;
  })()`)
  await new Promise(resolve => setTimeout(resolve, 1600))
  report.cases.push({
    name: "flow-poll-defers-while-input-focused",
    ok: await evaluateApp(`(() => {
      const input = document.querySelector('.flow-node[data-task-id="task_demo_4"] .inline-approval textarea');
      return !!input && input === globalThis.__approvalInput
        && document.activeElement === input
        && input.value === 'npm test -- --draft-keep';
    })()`),
  })

  // ---- 能力矩阵下拉裁剪与非法值显式标红 ----
  await evaluateApp(`document.querySelector('.settings-btn')?.click()`)
  await waitFor(`document.body.textContent.includes('团队设置') && !!document.querySelector('#effort-antigravity')`)
  report.cases.push({
    name: "capability-matrix-antigravity-effort-trimmed",
    ok: await evaluateApp(`(() => {
      const sel=document.querySelector('#effort-antigravity');
      if(!sel) return false;
      const values=[...sel.options].map(o=>o.value);
      return values.includes('low') && values.includes('max') && !values.includes('minimal');
    })()`),
  })
  const injectedInvalidEffort = await evaluate(`(() => {
    if (typeof snapshot === 'undefined' || !snapshot?.config?.providers?.antigravity) return false;
    snapshot.config.providers.antigravity.reasoningEffort = 'minimal';
    snapshot.revision = (snapshot.revision || 0) + 1;
    if (typeof send === 'function') {
      send({jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[],structuredContent:Object.assign({},snapshot,{view:'预览'})}});
    }
    return true;
  })()`)
  if (!injectedInvalidEffort) throw new Error("无法注入 Antigravity minimal 能力矩阵告警用例")
  await waitFor(`!!document.querySelector('.provider-card[data-provider-id="antigravity"] .field-invalid-warn')`)
  report.cases.push({
    name: "capability-matrix-invalid-effort-warning",
    ok: await evaluateApp(`(() => {
      const card=document.querySelector('.provider-card[data-provider-id="antigravity"]');
      const warn=card?.querySelector('.field-invalid-warn');
      return !!warn && warn.textContent.includes('minimal') && warn.textContent.includes('显式降级');
    })()`),
  })

  // ---- Antigravity 会话告警（§5.5）：切到独立的 unrestricted 审计任务 ----
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-root')`)
  const switchedAuditSession = await evaluate(`(() => {
    if (typeof snapshot === 'undefined') return false;
    snapshot.currentSessionId = 'session_unrestricted_audit';
    snapshot.revision = (snapshot.revision || 0) + 1;
    if (typeof send === 'function') {
      send({jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[],structuredContent:Object.assign({},snapshot,{view:'预览'})}});
    }
    return true;
  })()`)
  if (!switchedAuditSession) throw new Error("无法切换到 unrestricted 审计会话")
  await waitFor(`!!document.querySelector('.flow-node[data-task-id="task_demo_unrestricted_audit"]')`, 8000)
  await evaluateApp(`document.querySelector('.flow-node[data-task-id="task_demo_unrestricted_audit"] .flow-node-title')?.click()`)
  await waitFor(`!!document.querySelector('.task-dialog .task-session')`, 8000)
  report.cases.push({
    name: "AGY-session-permission-denials",
    ok: await evaluateApp(`(() => {
      const box=document.querySelector('.task-dialog [data-permission-denials]');
      return !!box && box.textContent.includes('因权限限制被跳过');
    })()`),
  })
  report.cases.push({
    name: "AGY-session-mode-downgraded",
    ok: await evaluateApp(`(() => {
      const bar=document.querySelector('.task-dialog [data-mode-downgraded]');
      return !!bar && bar.textContent.includes('降级') && !bar.textContent.includes('sandbox_unavailable') && bar.title.includes('sandbox_unavailable');
    })()`),
  })
  report.cases.push({
    name: "AGY-session-unrestricted-badge",
    ok: await evaluateApp(`(() => {
      const badge=document.querySelector('.task-dialog [data-unrestricted-badge]');
      return !!badge && badge.textContent.includes('高权限免审')
        && !!document.querySelector('.task-dialog .task-session');
    })()`),
  })
  report.cases.push({
    name: "AGY-session-acp-rule-denied",
    ok: await evaluateApp(`(() => {
      const bar=document.querySelector('.task-dialog [data-acp-rule-denied]');
      const btn=bar?.querySelector('button[data-acp-copy-rules-jump]');
      return !!bar && !!btn && bar.textContent.includes('命令被全局权限规则直接拒绝');
    })()`),
  })

  // ---- Step 2 并发实例号与并发上限控件 ----
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-node[data-task-id="task_demo_1"] .flow-instance-tag[data-instance-number="1"]')`, 8000)
  report.cases.push({
    name: "flow-instance-number-badge",
    ok: await evaluateApp(`(() => {
      const tag=document.querySelector('.flow-node[data-task-id="task_demo_1"] .flow-instance-tag[data-instance-number="1"]');
      return !!tag && tag.textContent.trim() === '#1';
    })()`),
  })
  await evaluateApp(`document.querySelector('.settings-btn')?.click()`)
  await waitFor(`!!document.querySelector('#setting-max-parallel')`, 8000)
  report.cases.push({
    name: "settings-concurrency-controls",
    ok: await evaluateApp(`(() => {
      const g=document.querySelector('#setting-max-parallel');
      const p=document.querySelector('#setting-max-parallel-per-provider');
      return !!g && g.getAttribute('min')==='1' && g.getAttribute('max')==='32'
        && !!p && p.getAttribute('min')==='1' && p.getAttribute('max')==='16';
    })()`),
  })

  // ---- 0.15.0 独立对话（Chat）Tab 强断言验收 ----
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark`, 1200, 900)
  await waitFor(`!!document.querySelector('[data-view-tab="chat"]')`, 8000)
  await evaluateApp(`document.querySelector('[data-view-tab="chat"]')?.click()`)
  await waitFor(`!!document.querySelector('.chat-view') && !!document.querySelector('[data-chat-mcp-copy]')`, 8000)
  report.cases.push({
    name: "chat-view-toolbar-and-composer",
    noOverflow: await noOverflow(),
    ok: await evaluateApp(`(() => {
      const view=document.querySelector('.chat-view');
      const toolbar=view?.querySelector('.chat-toolbar');
      const chips=view?.querySelector('[data-chat-chips]');
      const session=view?.querySelector('#chat-session');
      const cli=view?.querySelector('#chat-provider');
      const mode=view?.querySelector('#chat-mode');
      const cwdRoot=view?.querySelector('#chat-cwd-root');
      const pick=view?.querySelector('[data-cwd-pick]');
      const input=view?.querySelector('textarea[data-chat-input]');
      return !!toolbar && !!chips && !!session && !!cli && !!mode && !!cwdRoot && !!pick && !!input;
    })()`),
  })
  report.cases.push({
    name: "chat-first-edit-mode-confirmation",
    ok: await (async () => {
      await evaluateApp(`(() => {
        try { localStorage.removeItem('cli_team_edit_confirm'); } catch {}
        const mode=document.querySelector('#chat-mode');
        if(mode){ mode.value='edit'; mode.dispatchEvent(new Event('change',{bubbles:true})); }
      })()`)
      await waitFor(`document.querySelector('[data-edit-confirm-banner]')?.hidden === false`, 6000)
      const stayedRead = await evaluateApp(`document.querySelector('#chat-mode')?.value === 'read'`)
      await evaluateApp(`document.querySelector('[data-edit-confirm="once"]')?.click()`)
      await waitFor(`document.querySelector('#chat-mode')?.value === 'edit' && document.querySelector('[data-edit-confirm-banner]')?.hidden === true`, 6000)
      await evaluateApp(`(() => {
        const mode=document.querySelector('#chat-mode');
        if(mode){ mode.value='read'; mode.dispatchEvent(new Event('change',{bubbles:true})); }
      })()`)
      // Test "always" persistence into localStorage
      await evaluateApp(`(() => {
        const mode=document.querySelector('#chat-mode');
        if(mode){ mode.value='edit'; mode.dispatchEvent(new Event('change',{bubbles:true})); }
      })()`)
      await waitFor(`document.querySelector('[data-edit-confirm-banner]')?.hidden === false`, 6000)
      await evaluateApp(`document.querySelector('[data-edit-confirm="always"]')?.click()`)
      await waitFor(`document.querySelector('#chat-mode')?.value === 'edit' && document.querySelector('[data-edit-confirm-banner]')?.hidden === true`, 6000)
      const persisted = await evaluateApp(`localStorage.getItem('cli_team_edit_confirm') === 'always'`)
      await evaluateApp(`(() => {
        try { localStorage.removeItem('cli_team_edit_confirm'); } catch {}
        const mode=document.querySelector('#chat-mode');
        if(mode){ mode.value='read'; mode.dispatchEvent(new Event('change',{bubbles:true})); }
      })()`)
      return stayedRead && persisted
    })(),
  })
  report.cases.push({
    name: "chat-resources-drawer-opt-in-and-mcp-note",
    ok: await evaluateApp(`(() => {
      const drawer=document.querySelector('.chat-resources-drawer');
      if(!drawer) return false;
      drawer.open=true;
      const note=drawer.querySelector('.chat-mcp-note')?.textContent??'';
      const boxes=[...drawer.querySelectorAll('input[type=checkbox][data-skill-id]')];
      const copy=drawer.querySelector('[data-chat-mcp-copy]');
      return boxes.length>0 && boxes.every(box=>!box.checked) && note.includes('原生继承目标 CLI 自身 MCP') && !!copy;
    })()`),
  })
  report.cases.push({
    name: "chat-session-banner-and-sticky-slot",
    ok: await evaluateApp(`(() => {
      const view=document.querySelector('.chat-view');
      const banner=view?.querySelector('[data-session-banner]');
      const text=banner?.textContent??'';
      const known=/ACP 热复用|原生会话 · ID 续接|非原生会话 · 摘要续接|新对话/.test(text);
      const send=view?.querySelector('.chat-actions button');
      return !!banner && known && !!send && !!view.querySelector('.chat-sticky-slot');
    })()`),
  })
  report.cases.push({
    name: "chat-filter-delegates-and-clean-stream",
    ok: await (async () => {
      await evaluateApp(`(() => {
        const sel=document.querySelector('#chat-session');
        if(sel){ sel.value='task_demo_1'; sel.dispatchEvent(new Event('change',{bubbles:true})); }
      })()`)
      await waitFor(`document.querySelectorAll('.chat-stream details.chat-capsule[data-event-type="status"]').length === 1`, 8000)
      return await evaluateApp(`(() => {
        const sysMsgs=[...document.querySelectorAll('.chat-stream .chat-msg')].filter(m=>m.querySelector('.chat-msg-role')?.textContent==='系统');
        const statusPre=document.querySelector('.chat-stream details.chat-capsule[data-event-type="status"] .chat-capsule-body')?.textContent??'';
        const sel=document.querySelector('#chat-session');
        const beforeCount=sel?.options.length??0;
        const toggle=document.querySelector('input[data-chat-show-delegates]');
        if(toggle){ toggle.checked=true; toggle.dispatchEvent(new Event('change',{bubbles:true})); }
        const afterCount=sel?.options.length??0;
        if(toggle){ toggle.checked=false; toggle.dispatchEvent(new Event('change',{bubbles:true})); }
        return sysMsgs.length===0 && statusPre.split('\\n').filter(Boolean).length===2 && afterCount>beforeCount;
      })()`)
    })(),
  })
  report.cases.push({
    name: "chat-send-key-default-enter-and-switch",
    ok: await (async () => {
      await evaluateApp(`(() => {
        const nbtn=[...document.querySelectorAll('.chat-toolbar button')].find(b=>b.textContent?.includes('新对话'));
        nbtn?.click();
      })()`)
      await waitFor(`document.querySelector('#chat-session')?.value === ''`, 8000)
      await evaluateApp(`(() => {
        const input=document.querySelector('textarea[data-chat-input]');
        if(!input) return;
        input.value='测试回车拦截';
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',shiftKey:true,bubbles:true,cancelable:true}));
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true,cancelable:true}));
      })()`)
      const notSentYet = await evaluateApp(`document.querySelector('textarea[data-chat-input]')?.value === '测试回车拦截'`)
      await evaluateApp(`(() => {
        const input=document.querySelector('textarea[data-chat-input]');
        input?.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
      })()`)
      await waitFor(`document.querySelector('.chat-stream')?.textContent?.includes('测试回车拦截')`, 8000)
      await evaluateApp(`(() => {
        const sel=document.querySelector('select[data-chat-send-key]');
        if(sel){ sel.value='mod-enter'; sel.dispatchEvent(new Event('change',{bubbles:true})); }
        const input=document.querySelector('textarea[data-chat-input]');
        if(input){
          input.value='测试组合键发送';
          input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
        }
      })()`)
      const plainEnterBlocked = await evaluateApp(`document.querySelector('textarea[data-chat-input]')?.value === '测试组合键发送'`)
      await evaluateApp(`(() => {
        const input=document.querySelector('textarea[data-chat-input]');
        input?.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',ctrlKey:true,bubbles:true,cancelable:true}));
      })()`)
      await waitFor(`document.querySelector('.chat-stream')?.textContent?.includes('测试组合键发送')`, 8000)
      return notSentYet && plainEnterBlocked
    })(),
  })
  report.cases.push({
    name: "chat-send-message-roundtrip",
    ok: await (async () => {
      await evaluateApp(`(() => {
        const input=document.querySelector('textarea[data-chat-input]');
        const sendBtn=[...(document.querySelectorAll('.chat-actions button') ?? [])].find(b=>b.textContent?.includes('发送'));
        if(!input || !sendBtn) return false;
        input.focus();
        input.value='检查 0.15.0 对话送信闭环';
        sendBtn.click();
        return true;
      })()`)
      await waitFor(`document.querySelector('.chat-stream')?.textContent?.includes('检查 0.15.0 对话送信闭环')`, 8000)
      return true
    })(),
  })
  report.cases.push({
    name: "chat-wsl-optgroup-and-cwd-isolation",
    ok: await (async () => {
      await evaluate(`(() => {
        snapshot.config.providers['wsl-doubao'] = { id: 'wsl-doubao', name: '豆包 CLI (WSL)', executable: '/root/.nvm/versions/node/v26.15.0/bin/doubao', enabled: true, model: '', color: '#e05252', commands: { version: ['--version'], auth: [], update: [] } };
        snapshot.revision = (snapshot.revision || 0) + 1;
        send({jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[],structuredContent:Object.assign({},snapshot,{view:'预览'})}});
      })()`)
      await waitFor(`document.querySelectorAll('#chat-provider optgroup').length === 2`, 8000)
      await evaluateApp(`(() => {
        const nbtn=[...document.querySelectorAll('.chat-toolbar button')].find(b=>b.textContent?.includes('新对话'));
        nbtn?.click();
        const cli=document.querySelector('#chat-provider');
        if(cli){ cli.value='wsl-doubao'; cli.dispatchEvent(new Event('change',{bubbles:true})); }
      })()`)
      await waitFor(`document.querySelector('.chat-cwd-input')?.value === '/root'`, 8000)
      await evaluateApp(`(() => {
        const inp=document.querySelector('.chat-cwd-input');
        if(inp){ inp.value='D:\\\\work'; inp.dispatchEvent(new Event('input',{bubbles:true})); }
      })()`)
      const guardActive = await evaluateApp(`(() => {
        const g=document.querySelector('[data-wsl-cwd-guard]');
        const sendBtn=[...(document.querySelectorAll('.chat-actions button') ?? [])].find(b=>b.textContent?.includes('发送'));
        return !!g && !g.hidden && g.textContent.includes('Windows') && sendBtn?.disabled === true;
      })()`)
      await evaluateApp(`(() => {
        const cli=document.querySelector('#chat-provider');
        if(cli){ cli.value='codebuddy'; cli.dispatchEvent(new Event('change',{bubbles:true})); }
      })()`)
      await waitFor(`document.querySelector('.chat-cwd-input')?.value !== '/root'`, 8000)
      const backOk = await evaluateApp(`(() => {
        const g=document.querySelector('[data-wsl-cwd-guard]');
        const inp=document.querySelector('.chat-cwd-input');
        return !!g && g.hidden === true && !!inp && !inp.value.startsWith('/');
      })()`)
      return guardActive && backOk
    })(),
  })
  await navigate(`${preview.url}/?theme=dark&view=chat&preset=dark`, 360, 760)
  await waitFor(`!!document.querySelector('.chat-view .chat-stream')`, 8000)
  report.cases.push({
    name: "chat-narrow-container-360px",
    noOverflow: await noOverflow(),
    ok: await evaluateApp(`(() => {
      const view=document.querySelector('.chat-view');
      const stream=view?.querySelector('.chat-stream');
      return !!stream && stream.getAttribute('role')==='log'
        && getComputedStyle(view).containerType==='inline-size';
    })()`),
  })

  // ---- v0.25.0 自适应对话工作台 + Conductor Bar 强断言验收 ----
  await navigate(`${preview.url}/?theme=dark&view=chat&preset=dark`, 1280, 900)
  await waitFor(`!!document.querySelector('.chat-view[data-layout="adaptive"]') && !!document.querySelector('[data-conductor-bar]')`, 8000)
  report.cases.push({
    name: "chat-adaptive-and-conductor-bar",
    noOverflow: await noOverflow(),
    ok: await evaluateApp(`(() => {
      const bar = document.querySelector('[data-conductor-bar]');
      const toggle = bar?.querySelector('.conductor-meeting-btn');
      const drawer = bar?.querySelector('.conductor-meeting-drawer');
      if (!bar || !toggle || !drawer) return false;
      const ariaCtrl = toggle.getAttribute('aria-controls');
      if (!ariaCtrl || drawer.id !== ariaCtrl) return false;
      if (toggle.getAttribute('aria-expanded') !== 'false' || !drawer.hidden) return false;
      toggle.click();
      const opened = toggle.getAttribute('aria-expanded') === 'true' && !drawer.hidden;
      toggle.click();
      return opened && toggle.getAttribute('aria-expanded') === 'false' && drawer.hidden;
    })()`),
  })
  await evaluateApp(`(() => { const d = document.querySelector('[data-chat-show-delegates]'); if (d && !d.checked) { d.checked = true; d.dispatchEvent(new Event('change', { bubbles: true })); } const s = document.querySelector('#chat-session'); if (s) { s.value = 'task_demo_1'; s.dispatchEvent(new Event('change', { bubbles: true })); } })()`)
  await waitFor(`document.querySelectorAll('.chat-stream details.chat-capsule[data-event-type="tool"]').length >= 1`, 8000)
  report.cases.push({
    name: "chat-tool-event-collapsible-capsule",
    ok: await evaluateApp(`(() => {
      const caps=[...document.querySelectorAll('.chat-stream details.chat-capsule[data-event-type="tool"]')];
      return caps.length >= 1 && caps.every(c => c.open === false && !!c.querySelector('.chat-capsule-summary') && !!c.querySelector('.chat-capsule-body'));
    })()`),
  })
  const flowRendersBefore = await evaluateApp(`document.querySelector('.main-view')?.dataset.flowRenders ?? ''`)
  await evaluate(`(() => {
    for (let i = 0; i < 3; i += 1) {
      snapshot.revision = (snapshot.revision || 0) + 1;
      const t = snapshot.tasks.find(x => x.id === 'task_demo_1');
      if (t) t.events.push({ seq: t.events.length + 1, at: new Date().toISOString(), type: 'message', role: 'assistant', text: '轮询事件 #' + i });
      send({jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[],structuredContent:Object.assign({},snapshot,{view:'预览'})}});
    }
  })()`)
  await waitFor(`document.querySelector('.chat-stream')?.textContent?.includes('轮询事件 #2')`, 8000)
  const flowRendersAfter = await evaluateApp(`document.querySelector('.main-view')?.dataset.flowRenders ?? ''`)
  report.cases.push({
    name: "chat-view-flow-sleep-zero-rerenders",
    ok: flowRendersBefore === "0" && flowRendersAfter === flowRendersBefore,
  })
  await evaluate(`(() => {
    window.__recoveryCalls = [];
    window.addEventListener('message', (event) => {
      const m = event.data;
      if (m?.method === 'tools/call' && (m.params?.name === 'team_task_retry' || m.params?.name === 'team_task_takeover')) {
        window.__recoveryCalls.push(m.params);
      }
    });
    const origSend = window.send;
    window.send = (msg) => {
      const sc = msg?.result?.structuredContent;
      if (msg?.id && sc && Object.keys(sc).length === 1 && sc.task?.id === 'task_demo_5') {
        return origSend({
          ...msg,
          result: {
            content: [],
            structuredContent: {
              ...sc,
              takeoverRelay: {
                taskId: 'task_demo_5',
                text: '<relay-data>sanitized preview</relay-data>',
                contextDigest: 'digest_preview_023',
                includedTaskIds: ['task_demo_5'],
                redactionCount: 2,
                truncated: true,
                charCount: 39,
                createdAt: new Date().toISOString()
              },
              takeoverCheck: { canTakeover: true }
            }
          }
        });
      }
      return origSend(msg);
    };
  })()`)
  await evaluate(`(() => {
    snapshot.features = Object.assign({}, snapshot.features, { taskWatchdog: true });
    snapshot.revision = (snapshot.revision || 0) + 1;
    send({jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[],structuredContent:Object.assign({},snapshot,{view:'预览'})}});
  })()`)
  await evaluateApp(`(() => { const s = document.querySelector('#chat-session'); if (s) { s.value = 'task_demo_5'; s.dispatchEvent(new Event('change', { bubbles: true })); } })()`)
  await waitFor(`!!document.querySelector('[data-task-recovery]')`, 8000)
  await evaluateApp(`document.querySelector('[data-task-retry]')?.click()`)
  await waitFor(`document.querySelector('[data-task-retry]')?.disabled === false`, 8000)
  await evaluateApp(`document.querySelector('[data-task-takeover]')?.click()`)
  await waitFor(`!!document.querySelector('[data-takeover-preview="task_demo_5"]') && !!document.querySelector('[data-takeover-confirm="task_demo_5"]')`, 8000).catch(async (e) => {
    const info = await evaluateApp(`JSON.stringify({slot:document.querySelector('.takeover-preview-slot')?.innerHTML?.slice(0,300), saw:window.parent.__sawPreviewReq ?? null, calls:window.parent.__recoveryCalls ?? null, hasSend:typeof window.parent.send})`)
    throw new Error(`${e.message} INFO=${info}`)
  })
  const previewOk = await evaluateApp(`(() => {
    const p = document.querySelector('[data-takeover-preview="task_demo_5"]');
    return !!p && p.textContent.includes('脱敏 2 处') && p.textContent.includes('已截断') && p.textContent.includes('digest_pre');
  })()`)
  await evaluateApp(`document.querySelector('[data-takeover-confirm="task_demo_5"]')?.click()`)
  await waitFor(`document.querySelector('.takeover-preview-slot')?.hidden === true`, 8000)
  report.cases.push({
    name: "chat-task-watchdog-recovery-bar",
    ok: previewOk && await evaluate(`window.__recoveryCalls?.some(c => c.name === 'team_task_retry' && c.arguments?.taskId === 'task_demo_5') && window.__recoveryCalls?.some(c => c.name === 'team_task_takeover' && c.arguments?.taskId === 'task_demo_5' && c.arguments?.contextDigest === 'digest_preview_023')`),
  })
  await evaluateApp(`document.querySelector('.settings-btn')?.click()`)
  await waitFor(`!!document.querySelector('.provider-card[data-provider-id="codex"]')`, 8000)
  await evaluate(`(() => {
    snapshot.health.codex = Object.assign({}, snapshot.health.codex, { source: 'wsl:Ubuntu-24.04' });
    snapshot.revision = (snapshot.revision || 0) + 1;
    send({jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[],structuredContent:Object.assign({},snapshot,{view:'预览'})}});
  })()`)
  await waitFor(`!!document.querySelector('.provider-card[data-provider-id="codex"] [data-wsl-source="Ubuntu-24.04"]')`, 8000)
  report.cases.push({
    name: "settings-wsl-source-pill",
    ok: await evaluateApp(`document.querySelector('.provider-card[data-provider-id="codex"] [data-wsl-source="Ubuntu-24.04"]')?.textContent?.includes('WSL · Ubuntu-24.04') === true`),
  })
  await navigate(`${preview.url}/?theme=dark&view=chat&preset=dark`, 360, 760)
  await waitFor(`!!document.querySelector('.chat-view[data-layout="adaptive"]')`, 8000)
  report.cases.push({
    name: "chat-narrow-360-no-overflow",
    noOverflow: await noOverflow(),
    ok: await evaluateApp(`!!document.querySelector('.chat-view[data-layout="adaptive"]') && !!document.querySelector('[data-conductor-bar]')`),
  })
  // ---- Custom avatar: MCP resource channel with tool-call fallback ----
  const avatarSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#ff00ff"/></svg>'
  const avatarSrc = 'data:image/svg+xml;base64,' + Buffer.from(avatarSvg).toString('base64')
  const avatarVisible = `[...document.querySelectorAll('.provider-avatar img')].some(img=>img.src===${JSON.stringify(avatarSrc)})`
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark&avatarResource=1`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-root')`)
  await waitFor(avatarVisible, 8000)
  report.cases.push({
    name: "custom-avatar-mcp-resource-channel",
    ok: await evaluate(`window.__avatarResourceReads >= 1 && window.__avatarToolReads === 0`),
  })
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark&avatarResource=1&avatarResourceError=1`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-root')`)
  await waitFor(avatarVisible, 8000)
  report.cases.push({
    name: "custom-avatar-tool-fallback",
    ok: await evaluate(`window.__avatarResourceReads >= 1 && window.__avatarToolReads >= 1`),
  })
  // Verify read-only Diff drawer works even when mergeWorktreeReview is default OFF
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark`, 480, 900)
  await waitFor(`!!document.querySelector('[data-open-diff="task_demo_1"]')`, 8000)
  await evaluateApp(`document.querySelector('[data-open-diff="task_demo_1"]')?.click()`)
  await waitFor(`!!document.querySelector('[data-diff-drawer="task_demo_1"] [data-merge-apply="task_demo_1"]')`, 8000)
  report.cases.push({
    name: "readonly-diff-drawer-when-merge-flag-off",
    noOverflow: await noOverflow(),
    ok: await evaluateApp(`(() => {
      const btn=document.querySelector('[data-diff-drawer="task_demo_1"] [data-merge-apply="task_demo_1"]');
      return !!btn && btn.disabled === true;
    })()`),
  })
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark&switches=mergeWorktreeReview:1`, 480, 900)
  await waitFor(`!!document.querySelector('[data-open-diff="task_demo_1"]')`, 8000)
  await evaluateApp(`document.querySelector('[data-open-diff="task_demo_1"]')?.click()`)
  await waitFor(`!!document.querySelector('[data-diff-drawer="task_demo_1"] .diff-line.is-add')`, 8000)
  report.cases.push({
    name: "lazy-diff-drawer-importmap-and-preflight",
    noOverflow: await noOverflow(),
    ok: await evaluateApp(`(() => {
      const drawer=document.querySelector('[data-diff-drawer="task_demo_1"]');
      const badge=drawer?.querySelector('[data-preflight-status="clean"]');
      const applyBtn=drawer?.querySelector('[data-merge-apply="task_demo_1"]');
      return !!drawer && !!badge && !!applyBtn && !applyBtn.disabled && drawer.textContent.includes('src/demo.ts');
    })()`),
  })
  report.cases.push({
    name: "diff-drawer-merge-apply-and-24h-undo",
    ok: await (async () => {
      await evaluateApp(`document.querySelector('[data-merge-apply="task_demo_1"]')?.click()`)
      await waitFor(`!!document.querySelector('[data-diff-drawer="task_demo_1"] [data-preflight-status="merged"]') && !!document.querySelector('[data-merge-undo="task_demo_1"]')`, 8000)
      await evaluateApp(`document.querySelector('[data-merge-undo="task_demo_1"]')?.click()`)
      await waitFor(`!!document.querySelector('[data-diff-drawer="task_demo_1"] [data-preflight-status="clean"]')`, 8000)
      await evaluateApp(`document.querySelector('[data-diff-drawer="task_demo_1"] .diff-drawer-head button')?.click()`)
      return true
    })(),
  })
  report.cases.push({
    name: "lazy-playbooks-drawer-launch-and-conclusion-card",
    ok: await (async () => {
      await evaluateApp(`document.querySelector('[data-open-playbooks]')?.click()`)
      await waitFor(`!!document.querySelector('[data-playbooks-drawer="1"] [data-playbook-card="pipeline"]')`, 8000)
      const cardCount = await evaluateApp(`document.querySelectorAll('[data-playbook-card]').length`)
      await evaluateApp(`(() => {
        const ta=document.querySelector('[data-playbook-prompt]');
        if(ta){ ta.value='测试 Playbook 结论卡'; }
        document.querySelector('[data-playbook-launch]')?.click();
      })()`)
      await waitFor(`!!document.querySelector('[data-conclusion-card]')`, 8000)
      return cardCount === 3
    })(),
  })
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark`, 1200, 900)
  await waitFor(`!!document.querySelector('.settings-btn')`, 8000)
  await evaluateApp(`document.querySelector('.settings-btn')?.click()`)
  await waitFor(`!!document.querySelector('[data-settings-nav="environment"]')`, 8000)
  await evaluateApp(`document.querySelector('[data-settings-nav="environment"]')?.click()`)
  await waitFor(`!!document.querySelector('[data-doctor-run]')`, 8000)
  await evaluateApp(`document.querySelector('[data-doctor-run]')?.click()`)
  await waitFor(`document.querySelector('[data-doctor-output]')?.textContent?.includes('环境诊断（healthy）')`, 8000)
  report.cases.push({
    name: "settings-advanced-doctor-diagnostic",
    noOverflow: await noOverflow(),
    ok: await evaluateApp(`document.querySelector('[data-doctor-copy]')?.hidden === false`),
  })
  // ---- Batch 3 (S3-2): Token HUD three-state, read-only buttons, session_expired ----
  await navigate(`${preview.url}/?theme=dark&view=chat&preset=dark&usageState=verified`, 1200, 900)
  await waitFor(`!!document.querySelector('.chat-view')`, 8000)
  await evaluateApp(`(() => { const sel=document.querySelector('#chat-session'); if(sel){ sel.value='task_demo_1'; sel.dispatchEvent(new Event('change',{bubbles:true})); } })()`)
  await waitFor(`!!document.querySelector('[data-session-banner] [data-token-hud]')`, 8000)
  report.cases.push({
    name: "chat-token-hud-verified",
    ok: await evaluateApp(`(() => {
      const hud=document.querySelector('[data-session-banner] [data-token-hud]');
      const txt=hud?.textContent??'';
      return !!hud && hud.dataset.usageStatus==='verified'
        && txt.includes('缓存读') && txt.includes('命中') && txt.includes('输入') && txt.includes('输出') && txt.includes('verified');
    })()`),
  })

  await navigate(`${preview.url}/?theme=dark&view=chat&preset=dark&usageState=partial`, 1200, 900)
  await waitFor(`!!document.querySelector('.chat-view')`, 8000)
  await evaluateApp(`(() => { const sel=document.querySelector('#chat-session'); if(sel){ sel.value='task_demo_1'; sel.dispatchEvent(new Event('change',{bubbles:true})); } })()`)
  await waitFor(`!!document.querySelector('[data-token-hud][data-usage-status="partial"]')`, 8000)
  report.cases.push({
    name: "chat-token-hud-partial",
    ok: await evaluateApp(`(() => { const hud=document.querySelector('[data-token-hud][data-usage-status="partial"]'); return !!hud && (hud.textContent??'').includes('实时/未终态'); })()`),
  })

  await navigate(`${preview.url}/?theme=dark&view=chat&preset=dark&usageState=unreported`, 1200, 900)
  await waitFor(`!!document.querySelector('.chat-view')`, 8000)
  await evaluateApp(`(() => { const sel=document.querySelector('#chat-session'); if(sel){ sel.value='task_demo_1'; sel.dispatchEvent(new Event('change',{bubbles:true})); } })()`)
  await waitFor(`!!document.querySelector('[data-token-hud][data-usage-status="unreported"]')`, 8000)
  report.cases.push({
    name: "chat-token-hud-unreported",
    ok: await evaluateApp(`(() => { const hud=document.querySelector('[data-token-hud][data-usage-status="unreported"]'); const txt=hud?.textContent??''; return !!hud && txt.trim()==='Tokens 未上报' && !/[0-9]/.test(txt); })()`),
  })

  await navigate(`${preview.url}/?theme=dark&view=chat&preset=dark&readOnly=1`, 1200, 900)
  await waitFor(`!!document.querySelector('.chat-view')`, 8000)
  report.cases.push({
    name: "readonly-chat-disables-write-actions",
    ok: await evaluateApp(`(() => {
      const bar=document.querySelector('[data-readonly-bar]');
      const send=[...document.querySelectorAll('.chat-actions button')].find(b=>b.textContent?.includes('发送'));
      const nbtn=[...document.querySelectorAll('.chat-toolbar button')].find(b=>b.textContent?.includes('新对话'));
      return !!bar && bar.hidden===false && (bar.textContent??'').includes('只读模式')
        && !!send && send.disabled===true && !!nbtn && nbtn.disabled===true;
    })()`),
  })
  await evaluateApp(`document.querySelector('.settings-btn')?.click()`)
  await waitFor(`!!document.querySelector('[data-settings-readonly]')`, 8000)
  report.cases.push({
    name: "readonly-settings-banner-and-disabled-save",
    ok: await evaluateApp(`(() => {
      const bar=document.querySelector('[data-settings-readonly]');
      const agySave=document.querySelector('[data-agy-save]');
      return !!bar && (bar.textContent??'').includes('只读模式') && (!agySave || agySave.disabled===true);
    })()`),
  })

  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark&expireAfter=1`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-root')`, 8000)
  await waitFor(`!!document.querySelector('[data-session-expired]')`, 10000)
  const expiredCallsBefore = await evaluate(`window.__snapshotCalls || 0`)
  await new Promise(resolve => setTimeout(resolve, 1600))
  const expiredCallsAfter = await evaluate(`window.__snapshotCalls || 0`)
  report.cases.push({
    name: "session-expired-guide-and-poll-stopped",
    ok: await evaluateApp(`(() => {
      const dialog=document.querySelector('.session-expired-dialog');
      const txt=dialog?.textContent ?? '';
      const poll=document.querySelector('.statusbar-poll')?.textContent ?? '';
      return !!dialog && txt.includes('会话已过期') && txt.includes('终端') && poll.includes('会话已过期');
    })()`) && (expiredCallsAfter - expiredCallsBefore) <= 1,
  })

  // ---- 0.23.0 P0-5 / F11 / F12 / D1 / D2 / D7 UI checks ----
  const BANNED_LAYER1 = ["revision", "ui/initialize", "blocked_by_upstream", "sandbox_unavailable", "mergeWorktreeReview", "checkpoint/resume", "shadowActive", "估算 tokens"]
  const collectVisibleTextExpr = `(() => {
    const out = [];
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) { const t = node.textContent.trim(); if (t) out.push(t); return; }
      if (node.nodeType !== 1) return;
      if (node.hidden || node.getAttribute('aria-hidden') === 'true') return;
      const tag = node.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEMPLATE') return;
      const cs = getComputedStyle(node);
      if (cs.display === 'none' || cs.visibility === 'hidden') return;
      if (tag === 'DETAILS' && !node.open) {
        const s = node.querySelector(':scope > summary');
        if (s) walk(s);
        return;
      }
      for (const child of node.childNodes) walk(child);
    };
    walk(document.body);
    return out.join(' ');
  })()`
  const checkBanned = async (label) => {
    const text = await evaluateApp(collectVisibleTextExpr)
    const hit = BANNED_LAYER1.filter((term) => String(text).includes(term))
    report.cases.push({ name: `layer1-no-banned-terms-${label}`, ok: hit.length === 0, ...(hit.length ? { hit } : {}) })
  }

  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-root')`, 8000)
  await checkBanned("flow")

  // Diff drawer Settings jump + no visible mergeWorktreeReview
  await evaluateApp(`document.querySelector('[data-open-diff="task_demo_1"]')?.click()`)
  await waitFor(`!!document.querySelector('[data-diff-drawer="task_demo_1"] [data-open-merge-settings]')`, 8000)
  await checkBanned("diff-drawer")
  await evaluateApp(`document.querySelector('[data-open-merge-settings]')?.click()`)
  await waitFor(`!!document.querySelector('[data-feature-switch="mergeWorktreeReview"]')`, 8000)
  await checkBanned("settings")
  report.cases.push({
    name: "settings-max-5-user-switches",
    ok: await evaluateApp(`(() => {
      const expert = document.querySelector('[data-expert-overrides]');
      const all = [...document.querySelectorAll('input[data-feature-switch]')];
      return !expert && all.length >= 1 && all.length <= 5;
    })()`),
  })
  report.cases.push({
    name: "settings-single-panel-aria-tabs-and-keyboard",
    ok: await evaluateApp(`(() => {
      const nav = document.querySelector('.settings-hub-nav');
      if (!nav || nav.getAttribute('role') !== 'tablist') return false;
      const tabs = [...nav.querySelectorAll('[role="tab"]')];
      const panels = [...document.querySelectorAll('[role="tabpanel"]')];
      if (tabs.length !== 6 || panels.length !== 6) return false;
      const visible = panels.filter((p) => !p.hidden);
      if (visible.length !== 1) return false;
      const active = tabs.find((t) => t.getAttribute('aria-selected') === 'true');
      if (!active || active.getAttribute('aria-controls') !== visible[0].id) return false;
      active.focus();
      active.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      const nextVisible = panels.filter((p) => !p.hidden);
      const nextActive = tabs.find((t) => t.getAttribute('aria-selected') === 'true');
      return nextVisible.length === 1 && !!nextActive && nextActive !== active && nextActive.getAttribute('aria-controls') === nextVisible[0].id;
    })()`),
  })

  // Receipt bar + cancelled retry + draft isolation & preservation on mocked failure
  await navigate(`${preview.url}/?theme=dark&view=chat&preset=dark`, 1200, 900)
  await waitFor(`!!document.querySelector('.chat-view')`, 8000)
  await evaluate(`(() => {
    const t = snapshot.tasks.find(x => x.id === 'task_demo_1');
    if (t) t.status = 'cancelled';
    snapshot.health.claude = Object.assign({}, snapshot.health.claude, {
      protocolDrift: { status: 'drift', capabilityVerified: 'unverified', fixtureAnchor: '1.0.0', detectedVersion: '2.0.0', detail: 'version changed' }
    });
    snapshot.revision = (snapshot.revision || 0) + 1;
    send({jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[],structuredContent:Object.assign({},snapshot,{view:'预览'})}});
  })()`)
  await evaluateApp(`(() => {
    const inp = document.querySelector('textarea[data-chat-input]');
    if (inp) { inp.value = '新对话草稿A'; inp.dispatchEvent(new Event('input', { bubbles: true })); }
    const sel = document.querySelector('#chat-session');
    if (sel) { sel.value = 'task_demo_1'; sel.dispatchEvent(new Event('change', { bubbles: true })); }
  })()`)
  await waitFor(`!!document.querySelector('[data-receipt-bar="task_demo_1"]') && !!document.querySelector('[data-task-retry="task_demo_1"]')`, 8000)
  await checkBanned("chat-receipt")
  const receiptInfo = await evaluateApp(`(() => {
    const r = document.querySelector('[data-receipt-bar="task_demo_1"]');
    const sum = r?.querySelector('summary')?.textContent || '';
    const tech = r?.querySelector('.receipt-bar-tech')?.textContent || '';
    const retry = document.querySelector('[data-task-retry="task_demo_1"]')?.textContent || '';
    const takeover = document.querySelector('[data-task-takeover="task_demo_1"]')?.textContent || '';
    const diffBtn = document.querySelector('[data-chat-open-diff]');
    return {
      ok: !!r && r.open === false && sum.includes('回执') && sum.includes('版本有偏移')
        && tech.includes('resumeMode:') && tech.includes('protocolDrift:')
        && retry.includes('再试一次') && takeover.includes('换个 CLI')
        && !!diffBtn && diffBtn.hidden === false,
      sum, retry, takeover, diffHidden: diffBtn?.hidden ?? null, hasTech: tech.includes('protocolDrift:')
    };
  })()`)
  report.cases.push({ name: "receipt-bar-and-cancelled-recovery", ...receiptInfo })

  // Draft isolation across sessions + preservation on mocked failure
  const draftOk = await evaluateApp(`(() => {
    const inp = document.querySelector('textarea[data-chat-input]');
    const switchedEmpty = inp && inp.value === '';
    if (inp) { inp.value = '会话1失败草稿'; inp.dispatchEvent(new Event('input', { bubbles: true })); }
    const sel = document.querySelector('#chat-session');
    if (sel) { sel.value = ''; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    const restoredNew = inp && inp.value === '新对话草稿A';
    if (sel) { sel.value = 'task_demo_1'; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    const restoredOne = inp && inp.value === '会话1失败草稿';
    return switchedEmpty && restoredNew && restoredOne;
  })()`)
  await evaluate(`(() => {
    const origSend = window.send;
    window.send = (msg) => {
      const sc = msg?.result?.structuredContent;
      if (msg?.id && sc && Object.keys(sc).length === 1 && sc.task?.id === 'task_demo_1') {
        return origSend({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: 'mock send failure' }] } });
      }
      return origSend(msg);
    };
  })()`)
  await evaluateApp(`(() => {
    const sendBtn = [...document.querySelectorAll('.chat-actions button')].find(b => b.textContent?.includes('发送'));
    sendBtn?.click();
  })()`)
  await new Promise(resolve => setTimeout(resolve, 250))
  const preservedOnFail = await evaluateApp(`document.querySelector('textarea[data-chat-input]')?.value === '会话1失败草稿'`)
  report.cases.push({ name: "chat-draft-isolation-and-preserve-on-failure", ok: draftOk && preservedOnFail })

  // D7 Standalone isolation banner for host-owned task
  await evaluateApp(`(() => {
    let m = document.querySelector('meta[name="cli-team-standalone"]');
    if (!m) { m = document.createElement('meta'); m.name = 'cli-team-standalone'; document.head.appendChild(m); }
    m.content = '1';
  })()`)
  await evaluate(`(() => {
    snapshot.revision = (snapshot.revision || 0) + 1;
    send({jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[],structuredContent:Object.assign({},snapshot,{view:'预览'})}});
  })()`)
  await waitFor(`!!document.querySelector('[data-standalone-host-banner]')`, 8000)
  report.cases.push({
    name: "standalone-d7-host-isolation-banner",
    ok: await evaluateApp(`(() => {
      const b = document.querySelector('[data-standalone-host-banner]');
      const inp = document.querySelector('textarea[data-chat-input]');
      const sendBtn = [...document.querySelectorAll('.chat-actions button')].find(x => x.textContent?.includes('发送'));
      return !!b && b.textContent.includes('此任务归原宿主管理，请回原窗口操作') && inp?.disabled === true && sendBtn?.disabled === true;
    })()`),
  })

  // ---- 0.24.0 Phase 4: styles-features.css mounted + layer1 checks on chat/task-session ----
  await navigate(`${preview.url}/?theme=dark&view=chat&preset=dark`, 1200, 900)
  await waitFor(`!!document.querySelector('.chat-view')`, 8000)
  await evaluate(`(() => {
    const t = snapshot.tasks.find(x => x.id === 'task_demo_1');
    if (t) {
      t.usage = { status: 'verified', providerId: t.providerId || 'claude', input: 12000, cacheRead: 8000, cacheCreation: 0, output: 1000, cacheHitRate: 0.4 };
      t.modelSnapshot = Object.assign({}, t.modelSnapshot || {}, { model: t.model || 'claude-sonnet-4', contextMax: 100000 });
    }
    snapshot.revision = (snapshot.revision || 0) + 1;
    send({jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[],structuredContent:Object.assign({},snapshot,{view:'预览'})}});
  })()`)
  await evaluateApp(`(() => {
    const sel = document.querySelector('#chat-session');
    if (sel) { sel.value = 'task_demo_1'; sel.dispatchEvent(new Event('change', { bubbles: true })); }
  })()`)
  await waitFor(`!!document.querySelector('.ctx-budget-bar')`, 8000)
  await checkBanned("chat")
  const ctxBarStyle = await evaluateApp(`(() => {
    const bar = document.querySelector('.ctx-budget-bar');
    if (!bar) return { ok: false, reason: 'missing' };
    const cs = getComputedStyle(bar);
    return {
      ok: cs.width === '96px' && cs.height === '6px' && parseFloat(cs.borderTopLeftRadius) >= 100,
      width: cs.width, height: cs.height, radius: cs.borderTopLeftRadius,
    };
  })()`)
  report.cases.push({ name: "features-css-ctx-budget-bar-styled", ...ctxBarStyle })

  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-node[data-task-id="task_demo_1"]')`, 8000)
  await evaluateApp(`document.querySelector('.flow-node[data-task-id="task_demo_1"] .flow-node-title')?.click()`)
  await waitFor(`!!document.querySelector('.task-dialog .event-filter-bar')`, 8000)
  await checkBanned("task-session")
  const filterBarStyle = await evaluateApp(`(() => {
    const bar = document.querySelector('.task-dialog .event-filter-bar');
    if (!bar) return { ok: false, reason: 'missing' };
    const cs = getComputedStyle(bar);
    return {
      ok: cs.display === 'flex' && cs.paddingTop === '6px' && cs.paddingLeft === '8px' && cs.borderTopLeftRadius === '8px',
      display: cs.display, padding: cs.padding, radius: cs.borderTopLeftRadius,
    };
  })()`)
  report.cases.push({ name: "features-css-event-filter-bar-styled", ...filterBarStyle })
  await evaluateApp(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))`)
  await waitFor(`!document.querySelector('.task-dialog')`, 8000)

  // ---- 0.24.0 Phase 3: four new material themes + narrow settings hub ----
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
    return { theme: document.documentElement.dataset.theme, vsSurface: contrast(text, surface), vsBg: contrast(text, bg.rgb) };
  })()`
  const NEW_THEMES_0240 = ["liquid-glass", "frosted-glass", "parchment", "prism"]
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-root')`, 8000)
  await evaluateApp(`document.querySelector('.settings-btn')?.click()`)
  await waitFor(`!!document.querySelector('#setting-theme')`, 8000)
  for (const themeId of NEW_THEMES_0240) {
    await evaluateApp(`(() => { const sel = document.querySelector('#setting-theme'); if (!sel) return false; sel.value = ${JSON.stringify(themeId)}; sel.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`)
    await waitFor(`document.documentElement.dataset.theme === ${JSON.stringify(themeId)}`, 8000)
    const measured = await evaluateApp(themeContrastExpr)
    const themeOk = measured && measured.theme === themeId && measured.vsSurface >= 4.5 && measured.vsBg >= 4.5
    report.cases.push({
      name: `theme-${themeId}-applied-and-contrast`,
      ok: themeOk,
      ...(themeOk ? {} : { detail: measured }),
    })
    const shot = await send("Page.captureScreenshot", { format: "png" }, sessionId)
    await writeFile(path.join(artifacts, `theme-${themeId}.png`), Buffer.from(shot.data, "base64"))
  }
  await evaluateApp(`(() => { const sel = document.querySelector('#setting-theme'); if (sel) { sel.value = 'liquid-glass'; sel.dispatchEvent(new Event('change', { bubbles: true })); } })()`)
  await waitFor(`document.documentElement.dataset.theme === 'liquid-glass'`, 8000)
  report.cases.push({
    name: "liquid-glass-nav-reduced-effects-degradation",
    ok: await evaluateApp(`(() => {
      const nav = document.querySelector('.settings-hub-nav');
      if (!nav) return false;
      const withGlass = getComputedStyle(nav).backdropFilter || getComputedStyle(nav).webkitBackdropFilter || '';
      document.documentElement.dataset.reducedEffects = 'true';
      const degraded = getComputedStyle(nav).backdropFilter || getComputedStyle(nav).webkitBackdropFilter || '';
      delete document.documentElement.dataset.reducedEffects;
      return withGlass.includes('blur') && (degraded === 'none' || degraded === '');
    })()`),
  })
  await evaluateApp(`(() => { const sel = document.querySelector('#setting-theme'); if (sel) { sel.value = 'dark'; sel.dispatchEvent(new Event('change', { bubbles: true })); } })()`)
  await waitFor(`document.documentElement.dataset.theme === 'dark'`, 8000)

  // 480px (< 580px) narrow sidebar: settings hub must not overflow horizontally
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark`, 480, 900)
  await waitFor(`!!document.querySelector('.flow-root')`, 8000)
  await evaluateApp(`document.querySelector('.settings-btn')?.click()`)
  await waitFor(`!!document.querySelector('.settings-hub')`, 8000)
  report.cases.push({ name: "settings-hub-narrow-480-no-overflow", noOverflow: await noOverflow() })

  // 严格复现 Antigravity MCP App 沙箱 CSP：确认单文件内联脚本可正常挂载 DOM 且无安全报错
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
  report.ok = report.cases.every(item => item.noOverflow !== false && item.ok !== false) && exceptions.length === 0 && securityErrors.length === 0
  await writeFile(path.join(artifacts, "ui-check.json"), JSON.stringify(report, null, 2))
  if (!report.ok) throw new Error(`UI checks failed: ${JSON.stringify(report)}`)
  console.log("UI interaction checks passed")
} finally {
  socket.close()
  if (child.exitCode === null && child.signalCode === null) {
    await new Promise(resolve => {
      child.once("close", resolve)
      child.kill()
    })
  }
  await new Promise(resolve => preview.server.close(resolve))
  await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
}