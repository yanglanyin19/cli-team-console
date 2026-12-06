import { spawn } from "node:child_process"
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { startPreview } from "./preview.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const artifacts = path.join(root, "artifacts")
await mkdir(artifacts, { recursive: true })
const chromeCandidates = [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
]
let chrome = ""
for (const candidate of chromeCandidates) {
  try { await access(candidate); chrome = candidate; break } catch {}
}
if (!chrome) throw new Error("Chrome or Edge not found")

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
socket.onmessage = event => {
  const message = JSON.parse(event.data)
  if (message.id && pending.has(message.id)) {
    const entry = pending.get(message.id)
    pending.delete(message.id)
    if (message.error) entry.reject(new Error(message.error.message))
    else entry.resolve(message.result)
  }
  if (message.method === "Runtime.exceptionThrown") exceptions.push(message.params.exceptionDetails)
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
  throw new Error(`Timed out waiting for: ${expression}`)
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
    name: "provider-availability-warnings",
    ok: await evaluateApp(`(() => { const doubao=document.querySelector('.provider-card[data-provider-id="doubao"]'); const antigravity=document.querySelector('.provider-card[data-provider-id="antigravity"]'); return !!doubao && !doubao.textContent.includes('个人可用性提示') && !doubao.textContent.includes('需团队订阅') && !!antigravity && antigravity.textContent.includes('有条件可用') && antigravity.textContent.includes('香港/澳门') })()`),
  })
  report.cases.push({
    name: "restored-tools-standard-one-click",
    ok: await evaluateApp(`(() => {
      return ['doubao','antigravity'].every(id => {
        const card=document.querySelector('.provider-card[data-provider-id="'+id+'"]');
        if(!card) return false;
        const action=[...card.querySelectorAll('button')].find(b=>/一键(安装|更新|修复)/.test(b.textContent));
        return !!action && card.textContent.includes('安装命令：') && card.textContent.includes('更新命令：');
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

  await waitFor(`!!document.querySelector('#setting-theme')`)
  report.cases.push({
    name: "theme-presets-available",
    ok: await evaluateApp(`(() => { const select=document.querySelector('#setting-theme'); return !!select && select.options.length >= 7 })()`),
  })
  await evaluateApp(`(() => { const select=document.querySelector('#setting-theme'); select.value='forest'; select.dispatchEvent(new Event('change',{bubbles:true})) })()`)
  await waitFor(`document.documentElement.dataset.theme === 'forest'`, 8000)
  await evaluateApp(`(() => { const input=document.querySelector('[data-theme-color="accentColor"]'); input.value='#ff00aa'; input.dispatchEvent(new Event('input',{bubbles:true})); const button=[...document.querySelectorAll('button')].find(item=>item.textContent.includes('应用配色')); button?.click() })()`)
  await waitFor(`getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() === '#ff00aa'`, 8000)
  report.cases.push({ name: "theme-custom-accent", ok: true })

  await evaluateApp(`(() => { const select=document.querySelector('.provider-add-row select'); if(select){select.value='minimax'; select.dispatchEvent(new Event('change',{bubbles:true}))} const button=[...document.querySelectorAll('.provider-add-row button')].find(item=>item.textContent.includes('添加 CLI')); button?.click() })()`)
  await waitFor(`!!document.querySelector('.provider-card[data-provider-id="minimax"]')`, 8000)
  report.cases.push({
    name: "optional-cli-add-and-links",
    ok: await evaluateApp(`(() => { const card=document.querySelector('.provider-card[data-provider-id="minimax"]'); const img=card?.querySelector('img'); const install=[...card.querySelectorAll('button')].find(b=>b.textContent.includes('安装文档')); const home=[...card.querySelectorAll('button')].find(b=>b.textContent.includes('官网')); return !!img && img.complete && img.naturalWidth>0 && card.textContent.includes('未检测') && !!install && !!home })()`),
  })
  await evaluateApp(`document.querySelector('.provider-card[data-provider-id="minimax"] .provider-head-toggle').click()`)
  await waitFor(`!document.querySelector('.provider-card[data-provider-id="minimax"] .provider-body').hidden`)
  await evaluateApp(`(() => { const card=document.querySelector('.provider-card[data-provider-id="minimax"]'); const button=[...card.querySelectorAll('.provider-actions button')].find(item=>item.textContent.includes('一键安装')); button?.click() })()`)
  await waitFor(`!!document.querySelector('.provider-card[data-provider-id="minimax"] .install-log')`, 8000)
  await waitFor(`document.querySelector('.provider-card[data-provider-id="minimax"]').dataset.installStatus === 'installed'`, 10000)
  report.cases.push({
    name: "one-click-install-streaming-and-version",
    ok: await evaluateApp(`(() => { const card=document.querySelector('.provider-card[data-provider-id="minimax"]'); const log=card.querySelector('.install-log')?.textContent ?? ''; return log.includes('Resolving package metadata') && log.includes('安装命令执行完成') && card.textContent.includes('已安装 v1.2.3') && !!card.querySelector('.install-command code') })()`),
  })
  await evaluateApp(`(() => { const card=document.querySelector('.provider-card[data-provider-id="minimax"]'); const button=[...card.querySelectorAll('button')].find(item=>item.textContent.includes('移除工具')); button?.click() })()`)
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

  // ---- 0.10.0: 会议视图与「安装文档/官网」双链接 ----
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-root')`)
  report.cases.push({
    name: "view-tabs-flow-and-meetings",
    ok: await evaluateApp(`(() => { const tabs=[...document.querySelectorAll('.view-tab')]; return tabs.length === 2 && tabs.some(t=>t.textContent.includes('任务流程')) && tabs.some(t=>t.textContent.includes('会议')) })()`),
  })
  await evaluateApp(`[...document.querySelectorAll('.view-tab')].find(t=>t.textContent.includes('会议'))?.click()`)
  await waitFor(`document.body.textContent.includes('MULTI-CLI')`)
  await waitFor(`document.querySelector('[data-minutes-hint]')?.textContent.includes('MCP roots')`)
  report.cases.push({
    name: "meetings-view-renders",
    ok: await evaluateApp(`(() => { const doc=document.body.textContent; return !!document.querySelector('.meeting-layout') && !!document.querySelector('.meeting-create') && !!document.querySelector('.meeting-history') && !!document.querySelector('#meeting-minutes-dir') && doc.includes('新建会议') && doc.includes('结论') })()`),
    noOverflow: await noOverflow(),
  })
  report.cases.push({
    name: "meeting-history-replay",
    ok: await evaluateApp(`(() => { const item=document.querySelector('.meeting-history-item'); return !!item && document.querySelectorAll('.meeting-sync .meeting-utterance').length >= 3 && !!document.querySelector('.meeting-conclusion') })()`),
  })
  report.cases.push({
    name: "meeting-origin-line",
    ok: await evaluateApp(`(() => {
      const el = document.querySelector('.meeting-origin');
      if (!el) return false;
      const text = el.textContent || '';
      return /PID\\s*\\d+/.test(text) && /[A-Za-z]:[\\\\/]/.test(text);
    })()`),
  })
  report.cases.push({
    name: "meeting-history-origin-badges-and-no-filtering",
    ok: await evaluateApp(`(() => {
      const items = [...document.querySelectorAll('.meeting-history-item')];
      const ids = items.map(item => item.dataset.meetingId).sort();
      const expected = ['meeting_demo_1','meeting_demo_fallback','meeting_demo_legacy','meeting_demo_foreign_running','meeting_demo_pid_reuse'].sort();
      if (ids.length !== expected.length) return false;
      if (ids.some((id, index) => id !== expected[index])) return false;
      return items.every(item => !!item.querySelector('.meeting-origin-badge'));
    })()`),
  })
  report.cases.push({
    name: "meeting-conclusion-file-and-expand",
    ok: await evaluateApp(`(() => {
      const file=document.querySelector('.meeting-conclusion-file');
      const fileOk=!!file && file.textContent.includes('meeting_demo_1.md') && !file.classList.contains('is-missing');
      const utterance=document.querySelector('.meeting-utterance');
      const toggle=utterance?.querySelector('.meeting-utterance-expand');
      toggle?.click();
      const expanded=!!document.querySelector('.meeting-utterance.is-expanded');
      return fileOk && !!toggle && expanded;
    })()`),
  })
  report.cases.push({
    name: "meeting-summary-collapsed-by-default",
    ok: await evaluateApp(`(() => {
      const text=document.querySelector('.meeting-summary-text');
      const toggle=document.querySelector('.meeting-summary-toggle');
      return !!text && !!toggle && toggle.getAttribute('aria-expanded') === 'false' && !text.textContent.includes('主要分歧');
    })()`),
  })
  await evaluateApp(`document.querySelector('.meeting-summary-toggle')?.click()`)
  await waitFor(`document.querySelector('.meeting-summary-toggle')?.getAttribute('aria-expanded') === 'true'`)
  report.cases.push({
    name: "meeting-summary-expand-full",
    ok: await evaluateApp(`document.querySelector('.meeting-summary-text')?.textContent.includes('主要分歧') === true`),
  })

  // ---- P1-3: 会议治理 UI ----
  report.cases.push({
    name: "meeting-chair-badge",
    ok: await evaluateApp(`(() => {
      const chip=document.querySelector('.meeting-speaker.is-chair');
      const badge=chip?.querySelector('.meeting-chair-badge');
      return !!chip && chip.dataset.providerId === 'claude' && !!badge && badge.textContent === '主席';
    })()`),
  })
  report.cases.push({
    name: "meeting-governance-panel",
    ok: await evaluateApp(`(() => {
      const panel=document.querySelector('.meeting-governance');
      if(!panel) return false;
      const chair=panel.querySelector('.meeting-chair-badge')?.textContent ?? '';
      const decision=panel.querySelector('[data-decision-status]');
      const quorum=panel.querySelector('.meeting-governance-quorum');
      const dissent=panel.querySelector('[data-dissent-provider="codebuddy"]');
      const dissentNote=dissent?.querySelector('.meeting-governance-error');
      const text=panel.textContent;
      return chair.includes('主席')
        && !!decision && decision.dataset.decisionStatus === 'partial_quorum' && decision.textContent.includes('部分达标')
        && !!quorum && quorum.dataset.quorumMet === 'false' && quorum.textContent.includes('2') && quorum.textContent.includes('3')
        && !!dissent && dissent.textContent.includes('CLI 退出码 1')
        && !!dissentNote && dissentNote.textContent.includes('HTTP 429') && (dissentNote.title ?? '').includes('free quota exhausted')
        && text.includes('轮流发言并携带完整记录')
        && text.includes('会丢失跨轮反驳所需的上下文')
        && text.includes('有效发言方 2 个')
        && !!panel.querySelector('[data-requires-approval="true"]')
        && !!panel.querySelector('[data-review-action="approved"]')
        && !!panel.querySelector('[data-review-action="override"]')
        && !!panel.querySelector('[data-adr-export]');
    })()`),
    noOverflow: await noOverflow(),
  })
  // ---- P0-B：三态（裁决 / 总结 / 主席）与解析告警必须分别可见 ----
  report.cases.push({
    name: "B-T5-meeting-three-stage-status",
    ok: await evaluateApp(`(() => {
      const panel=document.querySelector('.meeting-governance');
      if(!panel) return false;
      const decision=panel.querySelector('[data-decision-status]');
      const summary=panel.querySelector('[data-summary-status]');
      const chair=panel.querySelector('[data-chair-status]');
      if(!decision||!summary||!chair) return false;
      const texts=[decision.textContent.trim(),summary.textContent.trim(),chair.textContent.trim()];
      if(new Set(texts).size!==3) return false;
      if(summary.dataset.summaryStatus!=='ok') return false;
      if(chair.dataset.chairStatus!=='ok') return false;
      if(!summary.textContent.includes('总结阶段：正常')) return false;
      if(!chair.textContent.includes('主席阶段：正常')) return false;
      const warn=panel.querySelector('[data-parse-warnings="true"]');
      if(!warn) return false;
      const warnText=warn.textContent;
      return warnText.includes('解析告警')
        && warnText.includes('主席终裁已过滤 2 行疑似原始转储')
        && warnText.includes('未采纳异议第 3 条缺少理由分隔符');
    })()`),
    noOverflow: await noOverflow(),
  })
  report.cases.push({
    name: "B-T5b-meeting-history-stage-status",
    ok: await evaluateApp(`(() => {
      const item=[...document.querySelectorAll('.meeting-history-item')].find(el=>el.textContent.includes('为控制台设计会议功能'));
      if(!item) return false;
      const text=item.textContent;
      return text.includes('总结：正常') && text.includes('主席：正常');
    })()`),
  })
  await evaluateApp(`document.querySelector('[data-adr-export]')?.click()`)
  await waitFor(`!!document.querySelector('[data-adr-preview]')`, 8000)
  report.cases.push({
    name: "meeting-adr-export-readonly",
    ok: await evaluateApp(`(() => {
      const preview=document.querySelector('[data-adr-preview]');
      const text=preview?.textContent ?? '';
      return text.includes('# ADR') && text.includes('采纳要点') && text.includes('未采纳异议') && text.includes('残余风险') && text.includes('缺席与异议记录') && text.includes('不含任何任务归属');
    })()`),
  })
  await evaluateApp(`document.querySelector('[data-review-action="approved"]')?.click()`)
  await waitFor(`document.querySelector('.meeting-governance-review-status')?.textContent.includes('人工已确认') === true`, 8000)
  report.cases.push({
    name: "meeting-human-approve",
    ok: await evaluateApp(`(() => {
      const panel=document.querySelector('.meeting-governance');
      return !!panel && panel.textContent.includes('人工已确认') && !panel.querySelector('[data-requires-approval="true"]');
    })()`),
  })
  await evaluateApp(`(() => {
    document.querySelector('[data-review-action="override"]')?.click();
    const form=document.querySelector('.meeting-governance-override');
    const areas=[...(form?.querySelectorAll('textarea') ?? [])];
    if(areas[0]) areas[0].value='人工采纳点 A';
    if(areas[1]) areas[1].value='异议 B：人工理由';
    if(areas[2]) areas[2].value='人工风险 C';
    [...(form?.querySelectorAll('button') ?? [])].find(button=>button.textContent.includes('提交人工覆写'))?.click();
  })()`)
  await waitFor(`document.querySelector('[data-decision-status]')?.dataset.decisionStatus === 'human_override'`, 8000)
  report.cases.push({
    name: "meeting-human-override",
    ok: await evaluateApp(`(() => {
      const panel=document.querySelector('.meeting-governance');
      const text=panel?.textContent ?? '';
      return text.includes('人工已覆写') && text.includes('人工采纳点 A') && text.includes('异议 B') && text.includes('人工理由') && text.includes('人工风险 C');
    })()`),
  })
  // Create a meeting through the form: the UI must always send the resolved
  // minutes directory explicitly (the preview host records it).
  await evaluateApp(`(() => {
    const topic=document.querySelector('#meeting-topic'); if(!topic) return;
    topic.value='UI 创建会议'; topic.dispatchEvent(new Event('input',{bubbles:true}));
    const boxes=[...document.querySelectorAll('.meeting-participant input:not([disabled])')].slice(0,2);
    boxes.forEach(box=>{ box.checked=true; box.dispatchEvent(new Event('change',{bubbles:true})); });
    const submit=[...document.querySelectorAll('.meeting-create button')].find(b=>b.textContent.includes('创建并开始'));
    submit?.click();
  })()`)
  await waitFor(`window.parent.__lastMeetingCwd === 'D:/workspace/demo'`, 8000)
  report.cases.push({ name: "meeting-create-sends-explicit-cwd", ok: true })
  await evaluateApp(`[...document.querySelectorAll('.meeting-history-item')].find(item=>item.textContent.includes('数据目录兜底示例'))?.click()`)
  await waitFor(`document.querySelector('.meeting-active')?.textContent.includes('数据目录兜底示例')`)
  report.cases.push({
    name: "workspace-data-fallback-notice",
    ok: await evaluateApp(`(() => {
      const text=document.querySelector('.meeting-active')?.textContent ?? '';
      return text.includes('插件数据目录（兜底）') && text.includes('未能解析会话工作空间，已降级到插件数据目录');
    })()`),
  })
  await evaluateApp(`[...document.querySelectorAll('.meeting-history-item')].find(item=>item.textContent.includes('0.10 历史会议'))?.click()`)
  await waitFor(`document.querySelector('.meeting-active')?.textContent.includes('0.10 历史会议')`)
  report.cases.push({
    name: "legacy-minutes-copy",
    ok: await evaluateApp(`(() => {
      const text=document.querySelector('.meeting-active')?.textContent ?? '';
      return text.includes('该会议在 0.11.0 之前结束，未生成纪要文件') && !text.includes('无法解析当前工作空间目录');
    })()`),
  })
  await evaluateApp(`[...document.querySelectorAll('.meeting-history-item')].find(item=>item.textContent.includes('会议功能'))?.click()`)
  await evaluateApp(`(() => { const tabs=[...document.querySelectorAll('.view-tab')]; tabs.find(t=>t.textContent.includes('任务流程'))?.click() })()`)
  await waitFor(`!!document.querySelector('.flow-root')`)
  await evaluateApp(`document.querySelector('.settings-btn').click()`)
  await waitFor(`document.body.textContent.includes('团队设置')`)
  await evaluateApp(`document.querySelector('.provider-card[data-provider-id="codebuddy"] .provider-head-toggle').click()`)
  await waitFor(`!document.querySelector('.provider-card[data-provider-id="codebuddy"] .provider-body').hidden`)
  report.cases.push({
    name: "provider-dual-links",
    ok: await evaluateApp(`(() => { const card=document.querySelector('.provider-card[data-provider-id="codebuddy"]'); const install=[...card.querySelectorAll('button')].find(b=>b.textContent.includes('安装文档')); const home=[...card.querySelectorAll('button')].find(b=>b.textContent.includes('官网')); return !!install && !!home && install !== home })()`),
  })
  report.cases.push({
    name: "broken-install-state-and-repair",
    ok: await evaluateApp(`(() => { const card=document.querySelector('.provider-card[data-provider-id="opencode"]'); return !!card && card.dataset.installStatus==='broken' && card.textContent.includes('安装损坏') && [...card.querySelectorAll('button')].some(b=>b.textContent.includes('一键修复安装')) })()`),
  })
  await evaluateApp(`document.querySelector('.settings-back')?.click()`)

  // ---- 正交回退开关的 UI 降级 ----
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark&switches=chairGovernance:0`, 1200, 900)
  await evaluateApp(`[...document.querySelectorAll('.view-tab')].find(t=>t.textContent.includes('会议'))?.click()`)
  await waitFor(`!!document.querySelector('.meeting-governance')`)
  report.cases.push({
    name: "switch-chair-governance-off-readonly",
    ok: await evaluateApp(`(() => {
      const panel=document.querySelector('.meeting-governance');
      const chairSelect=document.querySelector('#meeting-chair');
      return !!panel && panel.textContent.includes('主席治理开关已关闭')
        && !panel.querySelector('[data-review-action]')
        && !!panel.querySelector('[data-adr-export]')
        && !!chairSelect && chairSelect.hidden === true;
    })()`),
  })
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark&switches=meetingOrder:0`, 1200, 900)
  await evaluateApp(`[...document.querySelectorAll('.view-tab')].find(t=>t.textContent.includes('会议'))?.click()`)
  await evaluateApp(`(() => {
    const boxes=[...document.querySelectorAll('.meeting-participant input:not([disabled])')].slice(0,2);
    boxes.forEach(box=>{ if(!box.checked){ box.checked=true; box.dispatchEvent(new Event('change',{bubbles:true})); } });
  })()`)
  await waitFor(`!!document.querySelector('.meeting-order-item')`)
  report.cases.push({
    name: "switch-meeting-order-off-no-reorder",
    ok: await evaluateApp(`(() => {
      const items=[...document.querySelectorAll('.meeting-order-item')];
      return items.length >= 2 && !document.querySelector('.meeting-order-move')
        && items.every(item => item.tabIndex === -1)
        && document.body.textContent.includes('顺序开关已关闭');
    })()`),
  })
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark&switches=memberView:0`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-root')`)
  await evaluateApp(`document.querySelector('.settings-btn').click()`)
  await waitFor(`document.body.textContent.includes('团队设置')`)
  report.cases.push({
    name: "switch-member-view-off-provider-fallback",
    ok: await evaluateApp(`(() => {
      const note=document.querySelector('.members-section [data-member-view="off"]');
      return !!note && note.textContent.includes('回退为 Provider 基础视图') && !document.querySelector('.member-grid');
    })()`),
  })
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark&switches=flowDataSource:0`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-root')`)
  report.cases.push({
    name: "switch-flow-data-source-off-legacy-projection",
    ok: await evaluateApp(`(() => {
      const note=document.querySelector('[data-flow-projection="legacy_status"]');
      return !!note && note.textContent.includes('旧的状态排序') && document.querySelectorAll('.flow-node').length >= 6;
    })()`),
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

  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark&switches=flowCanvas:0`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-root') && document.querySelectorAll('.flow-node').length === 6`)
  report.cases.push({
    name: "switch-flow-canvas-off-static-lanes",
    ok: await evaluateApp(`(() => {
      return !document.querySelector('.flow-canvas')
        && document.querySelectorAll('.flow-lane').length >= 1
        && !!document.querySelector('.flow-grid')
        && document.querySelectorAll('.flow-node').length === 6
        && !document.querySelector('[data-flow-projection="legacy_status"]');
    })()`),
    noOverflow: await noOverflow(),
  })

  // ---- B-6 / B-9 / N-3 / N-6：主席完整原文、他进程停会保护、人工覆写校验、PID 复用识别 ----
  await navigate(`${preview.url}/?theme=dark&view=flow&preset=dark`, 1200, 900)
  await waitFor(`!!document.querySelector('.flow-root')`)
  await evaluateApp(`[...document.querySelectorAll('.view-tab')].find(t=>t.textContent.includes('会议'))?.click()`)
  await waitFor(`!!document.querySelector('.meeting-active[data-meeting-id="meeting_demo_1"]')`)

  report.cases.push({
    name: "B6-ui-chair-final-text-beyond-4000",
    ok: await evaluateApp(`(() => {
      const node = document.querySelector('[data-chair-final-text="true"]');
      const text = node?.textContent ?? '';
      return !!node && text.length > 4000 && text.includes('CHAIR-FINAL-TAIL-MARKER-END');
    })()`),
    noOverflow: await noOverflow(),
  })

  await evaluateApp(`(() => {
    document.querySelector('[data-review-action="override"]')?.click();
    const form = document.querySelector('.meeting-governance-override');
    const rejected = form?.querySelector('textarea[data-override-field="rejectedDissents"]');
    if (rejected) rejected.value = ':理由';
    const submit = [...(form?.querySelectorAll('button') ?? [])].find(b => b.textContent.includes('提交人工覆写'));
    submit?.click();
  })()`)
  report.cases.push({
    name: "N3-ui-override-rejects-empty-point-or-reason",
    ok: await evaluateApp(`(() => {
      const form = document.querySelector('.meeting-governance-override');
      const err = form?.querySelector('.inline-error');
      const submit = [...(form?.querySelectorAll('button') ?? [])].find(b => b.textContent.includes('提交人工覆写'));
      const decision = document.querySelector('[data-decision-status]');
      return !!err && !err.hidden && (err.textContent ?? '').trim().length > 0
        && !!submit && !submit.disabled
        && decision?.dataset.decisionStatus === 'partial_quorum';
    })()`),
  })

  await evaluateApp(`document.querySelector('.meeting-history-item[data-meeting-id="meeting_demo_foreign_running"]')?.click()`)
  await waitFor(`!!document.querySelector('.meeting-active[data-meeting-id="meeting_demo_foreign_running"]')`)
  report.cases.push({
    name: "B9-ui-foreign-running-has-no-usable-stop",
    ok: await evaluateApp(`(() => {
      const active = document.querySelector('.meeting-active[data-meeting-id="meeting_demo_foreign_running"]');
      if (!active) return false;
      const stopButtons = [...active.querySelectorAll('button')].filter(b => b.textContent.includes('停止会议'));
      const hasUsableStop = stopButtons.some(b => !b.disabled);
      return !hasUsableStop && !!active.querySelector('.meeting-foreign-running');
    })()`),
  })

  await evaluateApp(`document.querySelector('.meeting-history-item[data-meeting-id="meeting_demo_pid_reuse"]')?.click()`)
  await waitFor(`!!document.querySelector('.meeting-active[data-meeting-id="meeting_demo_pid_reuse"]')`)
  report.cases.push({
    name: "N6-ui-pid-reuse-is-foreign",
    ok: await evaluateApp(`(() => {
      const active = document.querySelector('.meeting-active[data-meeting-id="meeting_demo_pid_reuse"]');
      if (!active) return false;
      const origin = active.querySelector('.meeting-origin');
      const notice = active.querySelector('.meeting-foreign-running');
      const stopButtons = [...active.querySelectorAll('button')].filter(b => b.textContent.includes('停止会议'));
      const hasUsableStop = stopButtons.some(b => !b.disabled);
      return origin?.dataset.foreign === 'true' && !!notice && !hasUsableStop;
    })()`),
  })

  await evaluateApp(`document.querySelector('.meeting-history-item[data-meeting-id="meeting_demo_legacy"]')?.click()`)
  await waitFor(`!!document.querySelector('.meeting-active[data-meeting-id="meeting_demo_legacy"]') && document.querySelector('.meeting-active')?.textContent.includes('0.10 历史会议')`)
  report.cases.push({
    name: "N-legacy-derived-stage-status",
    ok: await evaluateApp(`(() => {
      const panel = document.querySelector('.meeting-governance');
      if (!panel) return false;
      const summary = panel.querySelector('[data-summary-status]');
      const chair = panel.querySelector('[data-chair-status]');
      return !!summary && summary.dataset.summaryStatus === 'ok' && (summary.textContent ?? '').includes('总结阶段：正常')
        && !!chair && chair.dataset.chairStatus === 'skipped' && (chair.textContent ?? '').includes('主席阶段：已跳过');
    })()`),
  })
  await evaluateApp(`document.querySelector('.meeting-history-item[data-meeting-id="meeting_demo_1"]')?.click()`)
  await waitFor(`!!document.querySelector('.meeting-active[data-meeting-id="meeting_demo_1"]')`)

  // ---- Antigravity 权限编辑器（§3.6） ----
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
      const profile=card.querySelector('select[data-agy-profile]');
      const extra=card.querySelector('textarea[data-agy-extra-commands]');
      const deny=card.querySelector('details[data-agy-builtin-deny]');
      const save=card.querySelector('button[data-agy-save]');
      const sandbox=card.querySelector('[data-agy-sandbox]');
      return !!profile && profile.value==='scoped' && !!extra && !!deny && !!save
        && !!sandbox && sandbox.textContent.includes('沙箱不可用');
    })()`),
  })
  await evaluateApp(`(() => {
    const area=document.querySelector('.provider-card[data-provider-id="antigravity"] textarea[data-agy-extra-commands]');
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
      return !!bar && bar.textContent.includes('降级') && bar.textContent.includes('sandbox_unavailable');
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

  report.ok = report.cases.every(item => item.noOverflow !== false && item.ok !== false) && exceptions.length === 0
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