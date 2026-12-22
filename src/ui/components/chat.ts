import type {ChatSendKey,ProviderConfig,ProviderModels,TaskEvent,TeamSnapshot,TeamTask} from "../../shared/types.js"
import type {TaskUsageSummary} from "../../shared/usage.js"
import {CONTEXT_WINDOW_LABELS,resolveProviderCapabilities} from "../../shared/capabilities.js"
import type {App} from "../app.js"
import {el,icon} from "../dom.js"
import {isTaskActive,sessionScope} from "../model.js"
import {buildStickyApprovalBar,collectStickyApprovalItems} from "./flow.js"
import {planStreamUpdate} from "../stream-diff.js"
import {buildHostIsolationBanner,buildReceiptBar,buildTokenHud,cliErrorNote,isHostOwnedInStandalone,isRateLimitTask,providerAvatar} from "./shared.js"
import {buildTaskRecoveryBar,buildWatchdogPromptBar,type TakeoverPreviewData} from "./task-session.js"
import {detectSlashToken,filterSlashItems,slashSkillItems,type SlashItemView} from "../slash.js"

export interface ChatSkillItem { id:string; name:string; description:string; source:string; originLabel?:string; providerId?:string }
export interface ChatMcpItem { name:string; transport:string; source:string; snippet:string }
export interface ChatResources { skills:ChatSkillItem[]; mcpServers:ChatMcpItem[]; workspaceRoots:string[] }
export interface ChatHost {
  snapshot:TeamSnapshot|null
  isStandalone?:boolean
  sessionExpired?:boolean
  providers:ProviderConfig[]
  providerModels:Record<string,ProviderModels>
  chatResources?:ChatResources|null
  activeChatTaskId?:string|null
  chatSendKey?:ChatSendKey
  setChatSendKey?(mode:ChatSendKey):void
  setActiveChatTask?(taskId:string|null):void
  customAvatarSource(providerId:string):string|null
  loadProviderModels(providerId?:string,options?:{force?:boolean}):Promise<void>
  loadChatResources?(providerId?:string):Promise<void>
  startChatTurn?(input:{providerId:string;cwd:string;mode:"read"|"edit";model?:string;reasoningEffort?:string;contextWindow?:string;skillIds:string[];prompt:string}):Promise<void>
  sendChatTurn?(taskId:string,prompt:string,overrides?:{model?:string;reasoningEffort?:string;contextWindow?:string;skillIds?:string[];mode?:"read"|"edit"}):Promise<void>
  closeChatSession?(taskId:string):Promise<void>
  confirmCancelTask(task:TeamTask,opener?:HTMLButtonElement):Promise<boolean>
  retryTask?(task:TeamTask,opener?:HTMLButtonElement):Promise<boolean>
  decideWatchdog?(taskId:string,action:"continue"|"extend"|"terminate",extendMs?:number):Promise<boolean>
  takeoverTask?(task:TeamTask,providerId:string,opener?:HTMLButtonElement,contextDigest?:string):Promise<boolean>
  previewTakeover?(taskId:string,providerId:string):Promise<TakeoverPreviewData>
  openWorktreeDiff?(task:TeamTask,opener?:HTMLElement):Promise<void>
  respondApproval(task:TeamTask,decision:"allow"|"deny",opener?:HTMLButtonElement,command?:string,approvalId?:string):Promise<boolean>
  respondApprovalBatch?(input:{items:Array<{taskId:string;approvalId:string;command?:string}>;decision:"allow"|"deny";batchDigest:string;note?:string}):Promise<boolean>
  copyText(text:string,label:string):Promise<void>
  notify(message:string,tone?:"success"|"warn"|"error"|"info"):void
  openSettings():void
}

const EFF:Record<string,string>={none:"无",minimal:"最小",low:"低",medium:"中",high:"高",xhigh:"极高",max:"最大"}
const CTX:Record<string,string>=CONTEXT_WINDOW_LABELS
function fmtTokens(n:number):string{const tiers:[number,string][]=[[1048576,"1M"],[524288,"512K"],[262144,"256K"],[204800,"200K"],[131072,"128K"],[65536,"64K"],[32768,"32K"]];for(const [v,t] of tiers){if(Math.abs(n-v)<=v*0.01)return t}return n>=1_000_000?`${Math.round(n/100_000)/10}M`:`${Math.round(n/1000)}K`}

/**
 * 上下文水位条三态契约（借鉴 Cline / Roo Code）：
 * - 仅当 usage 上报了真实 used/contextMax，或用 modelSnapshot.contextMax + 真实 usage 计数
 *   推导出用量与上限时，才显示进度条与百分比；
 * - unreported / 无真实 contextMax / 无法确定 used 时一律隐藏进度条，绝不估算或伪造数字。
 */
export interface ContextBudgetInput {
  status?: "verified" | "partial" | "unreported"
  used?: number
  contextMax?: number
  cacheHitRate?: number | null
  usage?: Pick<TaskUsageSummary, "status" | "input" | "cacheRead" | "cacheCreation" | "output" | "cacheHitRate">
  modelSnapshot?: { contextMax?: number }
}

export interface ContextBudgetBarResult {
  visible: boolean
  status: "verified" | "partial" | "unreported"
  used: number | null
  contextMax: number | null
  percent: number | null
  tone: "normal" | "warn" | "danger" | "muted"
  cacheHitRate: number | null
  label: string
}

function _positive(value:unknown):number|undefined{return typeof value==="number"&&Number.isFinite(value)&&value>0?value:undefined}
function _nonNegative(value:unknown):number|undefined{return typeof value==="number"&&Number.isFinite(value)&&value>=0?value:undefined}

export function computeContextBudgetBar(input?:ContextBudgetInput):ContextBudgetBarResult{
  const src=input??{}
  const rawStatus=src.status??src.usage?.status
  const status:"verified"|"partial"|"unreported"=rawStatus==="verified"?"verified":rawStatus==="partial"?"partial":"unreported"
  let cacheHitRate:number|null=null
  if(typeof src.cacheHitRate==="number"&&Number.isFinite(src.cacheHitRate))cacheHitRate=src.cacheHitRate
  else if(typeof src.usage?.cacheHitRate==="number"&&Number.isFinite(src.usage.cacheHitRate))cacheHitRate=src.usage.cacheHitRate
  const contextMax=_positive(src.contextMax)??_positive(src.modelSnapshot?.contextMax)??null
  let used:number|null=_nonNegative(src.used)??null
  if(used===null&&src.usage){
    const parts=[src.usage.input,src.usage.cacheRead,src.usage.cacheCreation,src.usage.output].map(_nonNegative)
    if(parts.some(p=>p!==undefined))used=parts.reduce<number>((sum,p)=>sum+(p??0),0)
  }
  if(status==="unreported"||contextMax===null||used===null||contextMax<=0){
    const label=status==="unreported"?"上下文用量未上报":contextMax===null?"未提供上下文上限，不显示水位":"上下文用量未上报"
    return {visible:false,status,used,contextMax,percent:null,tone:"muted",cacheHitRate,label}
  }
  const percent=Math.min(100,Math.max(0,Math.round((used/contextMax)*100)))
  const tone:"normal"|"warn"|"danger"=percent>=95?"danger":percent>=80?"warn":"normal"
  const hitText=cacheHitRate===null?"缓存命中 —":`缓存命中 ${Math.round(cacheHitRate*100)}%`
  const statusText=status==="partial"?" · 实时":""
  const label=`上下文 ${percent}% · ${fmtTokens(used)}/${fmtTokens(contextMax)} · ${hitText}${statusText}`
  return {visible:true,status,used,contextMax,percent,tone,cacheHitRate,label}
}

/** 顶部紧凑上下文水位条 DOM；未上报/无真实上限时回退到 buildTokenHud 的「未上报」语义。 */
export function buildContextBudgetBar(task:TeamTask):HTMLElement{
  const budget=computeContextBudgetBar({status:task.usage?.status,usage:task.usage,modelSnapshot:task.modelSnapshot})
  const wrap=el("div","ctx-budget");wrap.dataset.ctxBudget="";wrap.dataset.ctxState=budget.status
  if(!budget.visible){
    wrap.dataset.ctxTone="muted";wrap.appendChild(buildTokenHud(task));wrap.title=budget.label
    return wrap
  }
  wrap.dataset.ctxTone=budget.tone
  const bar=el("div","ctx-budget-bar");bar.setAttribute("role","progressbar")
  bar.setAttribute("aria-valuemin","0");bar.setAttribute("aria-valuemax","100");bar.setAttribute("aria-valuenow",String(budget.percent));bar.setAttribute("aria-label","上下文水位")
  const fill=el("div","ctx-budget-fill");fill.style.width=`${budget.percent}%`;bar.appendChild(fill)
  const label=el("span","ctx-budget-label",budget.status==="partial"?"上下文水位（实时）":"上下文水位")
  const pct=el("span","ctx-budget-pct",`${budget.percent}%`)
  const hit=el("span","ctx-budget-hit",budget.cacheHitRate===null?"缓存命中 —":`缓存命中 ${Math.round(budget.cacheHitRate*100)}%`)
  wrap.append(label,bar,pct,hit);wrap.title=budget.label
  return wrap
}

type Opt={value:string;text:string;disabled?:boolean;title?:string}

function fill(s:HTMLSelectElement,o:Opt[],cur:string){
  s.replaceChildren(...o.map(i=>{const e=document.createElement("option");e.value=i.value;e.textContent=i.text;if(i.disabled)e.disabled=true;if(i.title)e.title=i.title;return e}))
  if(!o.some(i=>i.value===cur)){const e=document.createElement("option");e.value=cur;e.textContent=cur||"默认";s.appendChild(e)}
  s.value=cur
}
// 仅当选项签名变化时重建，聚焦中的 select 不会被轮询打断。
function sync(s:HTMLSelectElement,sig:string,o:Opt[],cur:string){
  if(s.dataset.signature!==sig||!Array.from(s.options).some(i=>i.value===cur)){fill(s,o,cur);s.dataset.signature=sig}
  else if(s.value!==cur)s.value=cur
}
function field(l:string,c:HTMLElement){const w=el("label","chat-field");w.append(el("span","chat-field-label",l),c);return w}
function evText(e:TaskEvent){const t=e.text.replace(/\s+/g," ").trim();return t.length>1400?t.slice(0,1400)+"…":t||"（空事件）"}
function normCmp(t:string){return t.replace(/\s+/g," ").trim()}
function srcLabel(i:ChatSkillItem){return i.originLabel||(i.source==="builtin"?"内置技能":i.source==="trusted"?"受信目录":i.source||"来源")}
function isWslProv(p?:ProviderConfig){return Boolean(p&&(p.custom?.executable?.trim()||p.executable).startsWith("/"))}
function isMntPath(v:string){return /^\/mnt\/[a-z](\/|$)/i.test(v.trim())}
function isValidLinuxCwd(v:string){const t=v.trim();return t.startsWith("/")&&!isMntPath(t)&&!/(?:^|\/)\.\.(?:\/|$)/.test(t)}
function fillGroupedCli(s:HTMLSelectElement,sig:string,host:ProviderConfig[],wsl:ProviderConfig[],cur:string){
  if(s.dataset.signature===sig&&Array.from(s.options).some(i=>i.value===cur)){if(s.value!==cur)s.value=cur;return}
  const kids:HTMLElement[]=[]
  const mk=(p:ProviderConfig)=>{const o=document.createElement("option");o.value=p.id;o.textContent=p.name||p.id;return o}
  if(wsl.length>0){
    if(host.length>0){const g=document.createElement("optgroup");g.label="Windows 本机";for(const p of host)g.appendChild(mk(p));kids.push(g)}
    const gw=document.createElement("optgroup");gw.label="WSL（独立环境）";for(const p of wsl)gw.appendChild(mk(p));kids.push(gw)
  }else{for(const p of host)kids.push(mk(p))}
  s.replaceChildren(...kids)
  if(cur&&!Array.from(s.options).some(i=>i.value===cur)){const o=document.createElement("option");o.value=cur;o.textContent=cur;s.appendChild(o)}
  s.value=cur;s.dataset.signature=sig
}

type ChatBlock=
  |{kind:"user"|"assistant";sig:string;text:string;at:string;isResult?:boolean}
  |{kind:"tool";sig:string;event:TaskEvent}
  |{kind:"error";sig:string;event:TaskEvent}
  |{kind:"status-capsule";sig:string;lines:string[]}
  |{kind:"live";sig:string;text:string}

function buildChatBlocks(t:TeamTask):ChatBlock[]{
  const blocks:ChatBlock[]=[]
  const statusLines:string[]=[]
  let curAsst:{text:string;at:string;seq:number}|null=null
  const flushAsst=()=>{
    if(!curAsst)return
    blocks.push({kind:"assistant",sig:`a:${curAsst.seq}:${curAsst.text.length}`,text:curAsst.text,at:curAsst.at})
    curAsst=null
  }
  for(const e of t.events){
    const isNoise=e.type==="status"||e.role==="system"||(e.type==="raw"&&e.role!=="assistant"&&e.role!=="user")
    if(isNoise){
      const line=evText(e)
      if(line&&statusLines.at(-1)!==line)statusLines.push(line)
      continue
    }
    if(e.type==="tool"){
      flushAsst()
      blocks.push({kind:"tool",sig:`t:${e.seq}:${e.text.length}`,event:e})
      continue
    }
    if(e.type==="error"){
      flushAsst()
      blocks.push({kind:"error",sig:`e:${e.seq}:${e.text.length}`,event:e})
      continue
    }
    if(e.type==="message"&&e.role==="user"){
      flushAsst()
      const text=e.text.trim()||"（空消息）"
      blocks.push({kind:"user",sig:`u:${e.seq}:${text.length}`,text,at:e.at})
      continue
    }
    if(e.type==="message"&&e.role==="assistant"){
      const chunk=e.text.trim()
      if(!chunk)continue
      if(!curAsst)curAsst={text:chunk,at:e.at,seq:e.seq}
      else{curAsst={text:`${curAsst.text}\n${chunk}`,at:e.at,seq:e.seq}}
      continue
    }
    if(e.type==="result"){
      const res=e.text.trim()
      if(curAsst){
        const aNorm=normCmp(curAsst.text),rNorm=normCmp(res)
        if(!rNorm||aNorm===rNorm||aNorm.includes(rNorm)){flushAsst();continue}
        flushAsst()
      }
      if(res)blocks.push({kind:"assistant",sig:`r:${e.seq}:${res.length}`,text:res,at:e.at,isResult:true})
    }
  }
  flushAsst()
  if(statusLines.length>0){
    if(isTaskActive(t))blocks.push({kind:"live",sig:`l:${statusLines.length}:${statusLines.at(-1)}`,text:statusLines.at(-1)!})
    blocks.push({kind:"status-capsule",sig:`s:${statusLines.length}:${statusLines.at(-1)}`,lines:statusLines})
  }
  return blocks
}

export class ChatViewController {
  app:ChatHost
  snap:TeamSnapshot
  root:HTMLElement
  sessionSelect!:HTMLSelectElement
  providerSelect!:HTMLSelectElement
  modeSelect!:HTMLSelectElement
  cwdSelect!:HTMLSelectElement
  cwdInput!:HTMLInputElement
  cwdBanner!:HTMLElement
  envGuardBanner!:HTMLElement
  cwdCarry!:HTMLInputElement
  providerHint!:HTMLElement
  modelSelect!:HTMLSelectElement
  effortSelect!:HTMLSelectElement
  contextSelect!:HTMLSelectElement
  effortWrap!:HTMLElement
  contextWrap!:HTMLElement
  nextHint!:HTMLElement
  resourcesDetails!:HTMLDetailsElement
  resourcesBody!:HTMLElement
  banner!:HTMLElement
  readOnlyBar!:HTMLElement
  newChatBtn!:HTMLButtonElement
  stickySlot!:HTMLElement
  stream!:HTMLElement
  input!:HTMLTextAreaElement
  sendBtn!:HTMLButtonElement
  stopBtn!:HTMLButtonElement
  closeBtn!:HTMLButtonElement
  diffBtn!:HTMLButtonElement
  sendKeySelect!:HTMLSelectElement
  delegateToggle!:HTMLInputElement
  moreBtn!:HTMLButtonElement
  morePanel!:HTMLElement
  paramChips!:HTMLElement
  slashPanel!:HTMLElement
  slashItems:SlashItemView[]=[]
  slashActive=-1
  slashOpen=false
  slashStart=-1
  private paramChipsSig=""
  private drafts=new Map<string,string>()
  private submitting=false
  editConfirmBanner!:HTMLElement
  showDelegateTasks=false
  moreOpen=false
  onceEditAllowed=false
  sessionEditAllowed=false
  pendingSendKey:ChatSendKey|null=null
  providerId=""
  mode:"read"|"edit"="read"
  cwd=""
  hostCwd=""
  wslCwd=""
  lastEnvWsl:boolean|null=null
  carrySummary=false
  model=""
  effort=""
  context=""
  skillIds=new Set<string>()
  selectedTaskId:string|null=null
  syncedTaskKey=""
  streamTaskId:string|null=null
  streamHeadKey=""
  streamHead:HTMLElement[]=[]
  streamRows:HTMLElement[]=[]
  streamSigs:string[]=[]
  streamEmpty:HTMLElement|null=null
  rail:HTMLElement|null=null
  inspector:HTMLElement|null=null
  railKey=""
  inspectorKey=""
  bannerKey=""
  approvalKey=""
  resourcesSig=""
  resourcesRequestedFor=""

  constructor(app:ChatHost,snapshot:TeamSnapshot,container:HTMLElement){
    this.app=app;this.snap=snapshot
    this.selectedTaskId=typeof app.activeChatTaskId==="string"?app.activeChatTaskId:null
    this.root=el("section","chat-view")
    this.root.dataset.layout=snapshot.features?.sessionT3Layout?"t3":"adaptive"
    this.build()
    if(this.root.dataset.layout==="t3")this.buildT3()
    container.appendChild(this.root)
    this.patch(snapshot)
  }

  // 增量更新：绝不重建底部 textarea 或聚焦中的顶栏控件。
  patch(snapshot:TeamSnapshot):void{
    this.snap=snapshot
    const incoming=this.app.activeChatTaskId
    if(typeof incoming==="string"&&snapshot.tasks.some(t=>t.id===incoming))this.selectedTaskId=incoming
    else if(incoming===null)this.selectedTaskId=null
    if(this.selectedTaskId&&!snapshot.tasks.some(t=>t.id===this.selectedTaskId))this.selectedTaskId=null
    this.syncSelected();this.syncSessions();this.syncCli();this.syncCwd();this.syncParams()
    this.syncResources();this.syncBanner();this.syncApprovals();this.syncStream();this.syncComposer();this.syncT3()
  }

  private task():TeamTask|undefined{return this.selectedTaskId?this.snap.tasks.find(t=>t.id===this.selectedTaskId):undefined}
  private scoped():TeamTask[]{return sessionScope(this.snap).tasks}
  private visibleSessions():TeamTask[]{
    const list=this.scoped().filter(t=>t.events.length>0||t.id===this.selectedTaskId)
    return this.showDelegateTasks?list:list.filter(t=>t.origin==="chat"||t.id===this.selectedTaskId)
  }
  private sendKeyMode():ChatSendKey{
    if(this.pendingSendKey){
      if(this.snap.config.chatSendKey===this.pendingSendKey)this.pendingSendKey=null
      else return this.pendingSendKey
    }
    return this.snap.config.chatSendKey??this.app.chatSendKey??"enter"
  }
  private fallbackCli():string{return this.app.providers.find(p=>p.enabled)?.id??""}

  private draftKey():string{return this.selectedTaskId??"__new__"}
  private switchChatSession(nextId:string|null):void{
    if(this.input)this.drafts.set(this.draftKey(),this.input.value)
    this.selectedTaskId=nextId;this.syncedTaskKey="";this.closeSlash()
    if(this.input)this.input.value=this.drafts.get(this.draftKey())??""
    this.app.setActiveChatTask?.(nextId);this.patch(this.snap)
  }
  private build():void{
    const bar=el("div","chat-toolbar")
    const sg=el("div","chat-group")
    this.sessionSelect=el("select","input input-compact");this.sessionSelect.id="chat-session";this.sessionSelect.setAttribute("aria-label","对话会话")
    this.sessionSelect.addEventListener("change",()=>this.switchChatSession(this.sessionSelect.value||null))
    const nbtn=el("button","btn btn-quiet btn-small");nbtn.type="button";nbtn.append(icon("plus",11),document.createTextNode("新对话"))
    nbtn.addEventListener("click",()=>this.resetNewChat())
    this.newChatBtn=nbtn
    this.closeBtn=el("button","btn btn-danger-quiet btn-small");this.closeBtn.type="button";this.closeBtn.append(icon("close",11),document.createTextNode("关闭"))
    this.closeBtn.addEventListener("click",()=>void this.closeSession())
    sg.append(field("会话",this.sessionSelect),nbtn,this.closeBtn);bar.appendChild(sg)

    // 3-Chip 主入口栏：CLI / 模式 / 目录（含预设目录与手填路径）
    const chips=el("div","chat-chip-bar");chips.dataset.chatChips=""
    this.providerSelect=el("select","input input-compact");this.providerSelect.id="chat-provider";this.providerSelect.setAttribute("aria-label","CLI")
    this.providerSelect.addEventListener("change",()=>{this.onSwitchProvider(this.providerSelect.value)})
    const cliChip=el("div","chat-chip");cliChip.append(field("CLI",this.providerSelect))

    this.modeSelect=el("select","input input-compact");this.modeSelect.id="chat-mode";this.modeSelect.setAttribute("aria-label","模式")
    this.modeSelect.addEventListener("change",()=>this.onModeSelectChange())
    const modeChip=el("div","chat-chip");modeChip.append(field("模式",this.modeSelect))

    this.cwdSelect=el("select","input input-compact");this.cwdSelect.id="chat-cwd-root";this.cwdSelect.setAttribute("aria-label","工作目录预设")
    this.cwdSelect.addEventListener("change",()=>{if(!this.cwdSelect.value){this.cwdInput.focus();return}this.cwd=this.cwdSelect.value;this.cwdInput.value=this.cwd;this.syncCwd();this.syncParams();this.syncComposer()})
    const listId="chat-cwd-paths",list=el("datalist");list.id=listId
    this.cwdInput=el("input","input input-compact chat-cwd-input");this.cwdInput.type="text";this.cwdInput.setAttribute("list",listId);this.cwdInput.setAttribute("aria-label","工作目录");this.cwdInput.spellcheck=false;this.cwdInput.placeholder="工作目录路径"
    this.cwdInput.addEventListener("input",()=>{this.cwd=this.cwdInput.value;this.syncCwd();this.syncParams();this.syncComposer()})
    const pickBtn=el("button","btn btn-quiet btn-small chat-cwd-pick");pickBtn.type="button";pickBtn.dataset.cwdPick="";pickBtn.title="切换预设目录或编辑路径";pickBtn.textContent="目录"
    pickBtn.addEventListener("click",()=>{if(this.cwdSelect.options.length>1&&document.activeElement!==this.cwdSelect)this.cwdSelect.focus();else this.cwdInput.focus()})
    const cwdChip=el("div","chat-chip is-cwd");cwdChip.append(field("目录",this.cwdSelect),this.cwdInput,pickBtn,list)
    chips.append(cliChip,modeChip,cwdChip);bar.appendChild(chips)

    const cg=el("div","chat-group")
    this.diffBtn=el("button","btn btn-quiet btn-small");this.diffBtn.type="button";this.diffBtn.dataset.chatOpenDiff="";this.diffBtn.textContent="查看改动";this.diffBtn.hidden=true
    this.diffBtn.addEventListener("click",()=>{const t=this.task();if(t?.worktreePath)void this.app.openWorktreeDiff?.(t,this.diffBtn)})
    this.moreBtn=el("button","btn btn-quiet btn-small");this.moreBtn.type="button";this.moreBtn.dataset.chatMoreToggle="";this.moreBtn.textContent="更多选项"
    this.moreBtn.addEventListener("click",()=>{this.moreOpen=!this.moreOpen;this.morePanel.hidden=!this.moreOpen;this.moreBtn.classList.toggle("is-active",this.moreOpen)})
    cg.append(this.diffBtn,this.moreBtn);bar.appendChild(cg)
    this.root.appendChild(bar)

    // 单套自适应参数条：只显示当前生效 chips（模型/上下文/模式），其余折进「更多选项」。
    const paramBar=el("div","chat-param-bar");paramBar.dataset.chatParams=""
    this.modelSelect=el("select","input input-compact");this.modelSelect.id="chat-model";this.modelSelect.setAttribute("aria-label","模型")
    this.modelSelect.addEventListener("change",()=>{this.model=this.modelSelect.value;this.syncParams()})
    this.contextSelect=el("select","input input-compact");this.contextSelect.id="chat-context";this.contextSelect.setAttribute("aria-label","上下文窗口")
    this.contextSelect.addEventListener("change",()=>{this.context=this.contextSelect.value;this.syncParams()})
    this.contextWrap=field("上下文",this.contextSelect)
    const modelChip=el("div","chat-chip is-model-context");modelChip.append(field("模型",this.modelSelect),this.contextWrap)
    this.paramChips=el("div","chat-active-chips");this.paramChips.dataset.chatActiveChips=""
    paramBar.append(modelChip,this.paramChips)
    this.root.appendChild(paramBar)

    // 首次切换到可写（edit）模式确认条
    this.editConfirmBanner=el("div","chat-edit-confirm");this.editConfirmBanner.dataset.editConfirmBanner="";this.editConfirmBanner.hidden=true
    const confirmActs=el("div","chat-edit-confirm-actions")
    const mkConfirm=(label:string,kind:"once"|"session"|"always"|"cancel")=>{
      const btn=el("button",kind==="cancel"?"btn btn-quiet btn-small":"btn btn-small");btn.type="button";btn.dataset.editConfirm=kind;btn.textContent=label
      btn.addEventListener("click",()=>this.resolveEditConfirm(kind));return btn
    }
    confirmActs.append(mkConfirm("仅本次","once"),mkConfirm("本会话允许","session"),mkConfirm("始终允许","always"),mkConfirm("取消","cancel"))
    this.editConfirmBanner.append(el("span","chat-edit-confirm-text","确认开启可写（edit）模式？将允许 CLI 修改当前目录或隔离 worktree 文件。"),confirmActs)
    this.root.appendChild(this.editConfirmBanner)

    // 更多选项：思考强度 / 任务过滤 / 技能与 MCP（仅当前生效值显示在参数条 chips）
    this.morePanel=el("div","chat-more-panel");this.morePanel.hidden=true
    const delWrap=el("label","chat-delegate-toggle")
    this.delegateToggle=document.createElement("input");this.delegateToggle.type="checkbox";this.delegateToggle.dataset.chatShowDelegates=""
    this.delegateToggle.addEventListener("change",()=>{this.showDelegateTasks=this.delegateToggle.checked;this.syncSessions();this.syncT3()})
    delWrap.append(this.delegateToggle,document.createTextNode("会话列表含 MCP 任务"))
    const params=el("div","chat-params")
    this.effortSelect=el("select","input input-compact");this.effortSelect.setAttribute("aria-label","思考强度")
    this.effortSelect.addEventListener("change",()=>{this.effort=this.effortSelect.value;this.syncParams()})
    this.nextHint=el("span","chat-next-hint","下一条消息生效");this.nextHint.dataset.nextTurnHint="";this.nextHint.title="参数修改将在下一条消息生效";this.nextHint.hidden=true
    this.effortWrap=field("思考强度",this.effortSelect)
    params.append(delWrap,this.effortWrap,this.nextHint)
    this.resourcesDetails=el("details","chat-resources-drawer")
    const sum=el("summary","chat-resources-summary");sum.append(icon("book",12),document.createTextNode("技能与 MCP"))
    this.resourcesBody=el("div","chat-resources-body");this.resourcesDetails.append(sum,this.resourcesBody)
    this.morePanel.append(params,this.resourcesDetails)
    this.root.appendChild(this.morePanel)

    // 无可用 CLI 提示 / 切换目录提示
    this.providerHint=el("p","chat-provider-hint");this.providerHint.hidden=true
    const go=el("button","btn btn-quiet btn-small");go.type="button";go.textContent="去设置启用";go.addEventListener("click",()=>this.app.openSettings())
    this.providerHint.append(document.createTextNode("没有已启用的 CLI。"),go);this.root.appendChild(this.providerHint)
    this.cwdBanner=el("div","chat-cwd-banner");this.cwdBanner.hidden=true
    const cap=el("label","chat-cwd-carry");this.cwdCarry=el("input");this.cwdCarry.type="checkbox"
    this.cwdCarry.addEventListener("change",()=>{this.carrySummary=this.cwdCarry.checked})
    cap.append(this.cwdCarry,document.createTextNode("带入上轮摘要"))
    this.cwdBanner.append(el("span","chat-cwd-text","切换工作目录将开启新会话"),cap);this.root.appendChild(this.cwdBanner)
    this.envGuardBanner=el("div","chat-cwd-banner");this.envGuardBanner.dataset.wslCwdGuard="";this.envGuardBanner.hidden=true;this.root.appendChild(this.envGuardBanner)
    // 会话状态横幅 / 只读提示 / 吸顶审批 / 对话流
    this.readOnlyBar=el("div","chat-readonly-bar");this.readOnlyBar.dataset.readonlyBar="";this.readOnlyBar.hidden=true;this.root.appendChild(this.readOnlyBar)
    this.banner=el("div","chat-session-banner");this.banner.dataset.sessionBanner="";this.root.appendChild(this.banner)
    this.stickySlot=el("div","chat-sticky-slot");this.root.appendChild(this.stickySlot)
    this.stream=el("div","chat-stream");this.stream.setAttribute("role","log");this.stream.setAttribute("aria-live","polite");this.stream.setAttribute("aria-label","对话内容");this.root.appendChild(this.stream)
    // 底栏
    const comp=el("div","chat-composer")
    this.slashPanel=el("div","chat-slash-panel");this.slashPanel.id="chat-slash-panel";this.slashPanel.hidden=true;this.slashPanel.setAttribute("role","listbox");this.slashPanel.setAttribute("aria-label","斜杠命令")
    this.input=el("textarea","input textarea chat-input");this.input.dataset.chatInput="";this.input.rows=2;this.input.spellcheck=false;this.input.setAttribute("aria-label","输入消息");this.input.setAttribute("aria-controls","chat-slash-panel");this.input.setAttribute("aria-autocomplete","list")
    this.input.addEventListener("input",()=>{this.drafts.set(this.draftKey(),this.input.value);this.updateSlash()})
    this.input.addEventListener("keyup",e=>{if(["ArrowLeft","ArrowRight","Home","End"].includes(e.key)&&!e.isComposing)this.updateSlash()})
    this.input.addEventListener("keydown",e=>{
      if(e.isComposing||e.keyCode===229)return
      // 斜杠面板只吃“无修饰键”的导航键；Ctrl/Cmd/Alt+Enter 仍按发送处理，
      // Shift+Enter 仍是换行，避免面板打开时发送/换行被吞。
      const plain=!e.ctrlKey&&!e.metaKey&&!e.altKey
      if(this.slashOpen&&plain){
        if(e.key==="ArrowDown"){e.preventDefault();this.moveSlash(1);return}
        if(e.key==="ArrowUp"){e.preventDefault();this.moveSlash(-1);return}
        if(e.key==="Tab"){e.preventDefault();this.selectSlash();return}
        // Enter 只有在斜杠命令位于行首（前面仅空白）时才当作“选中命令”；
        // 像 `ls /` 这种句中斜杠按 Enter 应当原样发送，不能误选 /clear 清空整段。
        if(e.key==="Enter"&&!e.shiftKey&&this.slashAtLineStart()){e.preventDefault();this.selectSlash();return}
        if(e.key==="Escape"){e.preventDefault();this.closeSlash();return}
      }
      const mode=this.sendKeyMode()
      const hit=mode==="enter"?(e.key==="Enter"&&!e.shiftKey&&!e.ctrlKey&&!e.metaKey&&!e.altKey):(e.key==="Enter"&&(e.ctrlKey||e.metaKey))
      if(hit){e.preventDefault();void this.submit()}
    })
    const acts=el("div","chat-actions")
    const btnRow=el("div","chat-action-row")
    this.sendBtn=el("button","btn btn-primary btn-small");this.sendBtn.type="button";this.sendBtn.append(icon("send",12),document.createTextNode("发送"));this.sendBtn.addEventListener("click",()=>void this.submit())
    this.stopBtn=el("button","btn btn-danger-quiet btn-small");this.stopBtn.type="button";this.stopBtn.hidden=true;this.stopBtn.append(icon("stop",10),document.createTextNode("停止"));this.stopBtn.addEventListener("click",()=>void this.stop(this.stopBtn))
    btnRow.append(this.sendBtn,this.stopBtn)
    this.sendKeySelect=el("select","input input-compact chat-send-key");this.sendKeySelect.dataset.chatSendKey="";this.sendKeySelect.setAttribute("aria-label","发送快捷键")
    this.sendKeySelect.append(new Option("Enter 发送","enter"),new Option("Ctrl/Cmd+Enter","mod-enter"))
    this.sendKeySelect.addEventListener("change",()=>{const next:ChatSendKey=this.sendKeySelect.value==="mod-enter"?"mod-enter":"enter";this.pendingSendKey=next;this.syncComposer();this.app.setChatSendKey?.(next)})
    acts.append(btnRow,this.sendKeySelect);comp.append(this.slashPanel,this.input,acts);this.root.appendChild(comp)
  }

  private alwaysAllowEdit():boolean{try{return localStorage.getItem("cli_team_edit_confirm")==="always"}catch{return false}}
  private onModeSelectChange():void{
    const next=this.modeSelect.value==="edit"?"edit":"read"
    if(next==="read"){
      this.mode="read";this.onceEditAllowed=false;this.editConfirmBanner.hidden=true;this.syncParams();return
    }
    if(this.alwaysAllowEdit()||this.sessionEditAllowed||this.onceEditAllowed){
      this.mode="edit";this.editConfirmBanner.hidden=true;this.syncParams();return
    }
    this.mode="read";this.modeSelect.value="read";this.editConfirmBanner.hidden=false;this.syncParams()
  }
  private resolveEditConfirm(kind:"once"|"session"|"always"|"cancel"):void{
    this.editConfirmBanner.hidden=true
    if(kind==="cancel"){this.mode="read";this.modeSelect.value="read";this.syncParams();return}
    if(kind==="once")this.onceEditAllowed=true
    else if(kind==="session")this.sessionEditAllowed=true
    else if(kind==="always"){this.sessionEditAllowed=true;try{localStorage.setItem("cli_team_edit_confirm","always")}catch{}}
    this.mode="edit";this.modeSelect.value="edit";this.syncParams()
  }
  private curIsWsl():boolean{return isWslProv(this.app.providers.find(p=>p.id===this.providerId))}
  private defaultWslCwd():string{return this.snap.config.wsl?.defaultCwd?.trim()||"/root"}
  private defaultHostCwd():string{
    const roots=(this.app.chatResources?.workspaceRoots??[]).filter(r=>r&&!r.startsWith("/"))
    return roots[0]??this.scoped().map(t=>t.cwd).find(c=>c&&!c.startsWith("/"))??""
  }
  private onSwitchProvider(nextId:string):void{
    const prevWsl=this.lastEnvWsl??this.curIsWsl()
    if(prevWsl&&isValidLinuxCwd(this.cwd))this.wslCwd=this.cwd.trim()
    else if(!prevWsl&&this.cwd.trim()&&!this.cwd.trim().startsWith("/"))this.hostCwd=this.cwd.trim()
    this.providerId=nextId
    const p=this.app.providers.find(x=>x.id===nextId)
    const nextWsl=isWslProv(p)
    if(nextWsl!==prevWsl){
      this.cwd=nextWsl?(this.wslCwd||this.defaultWslCwd()):(this.hostCwd||this.defaultHostCwd())
      if(this.cwdInput)this.cwdInput.value=this.cwd
    }
    this.lastEnvWsl=nextWsl
    this.model=p?.model??"";this.effort=p?.reasoningEffort??"";this.context=p?.contextWindow??""
    this.resourcesRequestedFor="";this.resourcesSig=""
    this.loadModels();this.syncCli();this.syncCwd();this.syncParams();this.syncResources();this.syncBanner();this.syncComposer()
  }
  private envGuardMsg():string{
    const wsl=this.curIsWsl(),c=this.cwd.trim()
    if(wsl){
      if(!c)return "当前为 WSL CLI（与 Windows 隔离），请在上方「目录」栏填写 Linux 目录（如 /root）。"
      if(!isValidLinuxCwd(c))return "当前为 WSL CLI（已与 Windows 目录隔离），不接受 Windows 或 /mnt 路径，请填写 Linux 路径（如 /root）或切回 Windows CLI。"
      return ""
    }
    if(c.startsWith("/"))return "当前为 Windows CLI（已与 WSL 隔离），不接受 Linux 路径，请填写 Windows 目录或切换为 WSL CLI。"
    return ""
  }

  private syncSelected():void{
    const t=this.task()
    if(!t){this.syncedTaskKey="";if(!this.providerId)this.providerId=this.fallbackCli();return}
    if(this.syncedTaskKey===t.id)return
    this.syncedTaskKey=t.id;this.providerId=t.providerId||this.providerId;this.mode=t.mode;this.cwd=t.cwd||this.cwd
    this.lastEnvWsl=this.curIsWsl()
    this.model=t.model||"";this.effort=t.reasoningEffort??"";this.context=t.contextWindow??"";this.carrySummary=false
    this.loadModels();this.requestResources()
  }

  private syncSessions():void{
    const ts=this.visibleSessions()
    this.delegateToggle.checked=this.showDelegateTasks
    const o:Opt[]=[{value:"",text:ts.length?"新对话":"暂无对话"}]
    for(const t of ts){const title=t.title.length>24?t.title.slice(0,23)+"…":t.title;o.push({value:t.id,text:`${title} · ${t.providerName||t.providerId}`})}
    sync(this.sessionSelect,`${this.showDelegateTasks}|${ts.map(t=>t.id).join("|")}`,o,this.selectedTaskId??"")
  }

  private syncCli():void{
    const en=this.app.providers.filter(p=>p.enabled)
    if(!en.some(p=>p.id===this.providerId))this.providerId=en[0]?.id??""
    const host=en.filter(p=>!isWslProv(p)),wsl=en.filter(p=>isWslProv(p))
    fillGroupedCli(this.providerSelect,`cli:${en.map(p=>`${p.id}:${p.name}:${isWslProv(p)?1:0}`).join(",")}`,host,wsl,this.providerId)
    this.providerSelect.disabled=en.length===0
    sync(this.modeSelect,"mode",[{value:"read",text:"只读"},{value:"edit",text:"可写"}],this.mode)
    this.providerHint.hidden=en.length>0
    if(this.lastEnvWsl===null&&this.providerId)this.lastEnvWsl=this.curIsWsl()
  }

  private syncCwd():void{
    const wsl=this.curIsWsl()
    const allRoots=this.app.chatResources?.workspaceRoots?.length?this.app.chatResources.workspaceRoots:[...new Set(this.scoped().map(t=>t.cwd).filter(Boolean))]
    const roots=wsl
      ?[...new Set([this.snap.config.wsl?.defaultCwd?.trim()??"",this.wslCwd,"/root",...this.scoped().map(t=>t.cwd)].filter(isValidLinuxCwd))]
      :allRoots.filter(r=>r&&!r.startsWith("/"))
    if(!this.cwd)this.cwd=wsl?(this.wslCwd||this.defaultWslCwd()):(roots[0]??"")
    const sig=`cwd:${wsl?"w":"h"}:${roots.join("|")}`
    sync(this.cwdSelect,sig,[{value:"",text:"自定义路径"},...roots.map(r=>({value:r,text:r}))],roots.includes(this.cwd)?this.cwd:"")
    const list=this.cwdInput.list
    if(list&&list.dataset.signature!==sig){list.replaceChildren(...roots.map(r=>{const e=el("option");e.value=r;return e}));list.dataset.signature=sig}
    if(document.activeElement!==this.cwdInput&&this.cwdInput.value!==this.cwd)this.cwdInput.value=this.cwd
    const t=this.task();const dirty=Boolean(t&&t.cwd&&this.cwd&&t.cwd!==this.cwd)
    this.cwdBanner.hidden=!dirty;this.cwdCarry.checked=this.carrySummary
    const guard=this.envGuardMsg();this.envGuardBanner.hidden=!guard;this.envGuardBanner.textContent=guard
  }

  private syncParams():void{
    const models=this.app.providerModels[this.providerId]?.models??[]
    this.syncModelSelect(models)
    const caps=resolveProviderCapabilities(this.providerId,this.snap.health[this.providerId]?.version)
    const eff:Opt[]=caps.reasoningEfforts.length?[{value:"",text:"默认"},...caps.reasoningEfforts.map(v=>({value:v,text:EFF[v]??v}))]:[{value:"",text:"当前 CLI 不支持思考强度"}]
    sync(this.effortSelect,`effort:${this.providerId}:${caps.reasoningEfforts.join(",")}`,eff,this.effort)
    this.effortSelect.disabled=caps.reasoningEfforts.length===0
    this.effortSelect.title=caps.reasoningEfforts.length?"":`${this.providerId||"该 CLI"} 不支持思考强度参数`
    this.effortWrap.hidden=caps.reasoningEfforts.length===0&&!this.effort
    const selectedModel=models.find(m=>m.id===this.model)
    const opencodeMax=this.providerId==="opencode"?selectedModel?.contextMax:undefined
    const ctx:Opt[]=caps.contextWindows.length?[{value:"",text:"默认"},...caps.contextWindows.map(v=>({value:v,text:CTX[v]??v}))]:opencodeMax?[{value:"",text:`自动（${fmtTokens(opencodeMax)}）`}]:[{value:"",text:"当前 CLI 不支持上下文窗口"}]
    const ctxSig=`context:${this.providerId}:${caps.contextWindows.join(",")}:${opencodeMax??""}`
    sync(this.contextSelect,ctxSig,ctx,this.context)
    this.contextSelect.disabled=caps.contextWindows.length===0&&!opencodeMax
    this.contextSelect.title=caps.contextWindows.length?"":opencodeMax?`OpenCode 模型上下文上限 ${fmtTokens(opencodeMax)}（${selectedModel?.contextSource==="user"?"用户覆盖":selectedModel?.contextSource==="config"?"opencode.json limit.context":"未知来源"}）`:`${this.providerId||"该 CLI"} 不支持上下文窗口参数`
    this.contextWrap.hidden=caps.contextWindows.length===0&&!opencodeMax&&!this.context
    const t=this.task()
    this.nextHint.hidden=!(t&&(this.model!==(t.model||"")||this.effort!==(t.reasoningEffort??"")||this.context!==(t.contextWindow??"")||this.mode!==t.mode))
    this.syncActiveChips(models,caps.reasoningEfforts.length>0,opencodeMax)
  }

  private syncModelSelect(models:import("../../shared/types.js").ProviderModelOption[]):void{
    const sig=`model:${this.providerId}:${models.map(m=>`${m.id}:${m.billing??""}:${m.contextMax??""}`).join(",")}`
    const label=(m:import("../../shared/types.js").ProviderModelOption)=>[m.name||m.id,m.billing==="free"?"免费":m.billing==="paid"?"付费":"",m.contextMax?`${fmtTokens(m.contextMax)} 上下文`:""].filter(Boolean).join(" · ")
    if(this.modelSelect.dataset.signature!==sig||!Array.from(this.modelSelect.options).some(o=>o.value===this.model)){
      const nodes:HTMLElement[]=[]
      const addOpt=(value:string,text:string,title?:string)=>{const o=document.createElement("option");o.value=value;o.textContent=text;if(title)o.title=title;return o}
      const mtitle=(m:import("../../shared/types.js").ProviderModelOption)=>[m.source,m.billingSource,m.contextSource?`上下文来源:${m.contextSource}`:""].filter(Boolean).join(" · ")
      nodes.push(addOpt("","默认模型"))
      if(this.providerId==="opencode"){
        const free=models.filter(m=>m.billing==="free")
        const custom=models.filter(m=>m.billing!=="free"&&(m.origin==="configured"||/TeamConfig|用户|opencode\.json/i.test(m.source)||m.id.startsWith("custom-")))
        const rest=models.filter(m=>m.billing!=="free"&&!custom.includes(m))
        const group=(label:string,list:typeof models)=>{if(!list.length)return;const g=document.createElement("optgroup");g.label=label;for(const m of list)g.appendChild(addOpt(m.id,label_(m),mtitle(m)));nodes.push(g)}
        const label_=label
        group("自带免费模型",free)
        group("自定义 / 配置模型",custom)
        group("其他模型（计费未知）",rest)
      }else{
        for(const m of models)nodes.push(addOpt(m.id,label(m),mtitle(m)))
      }
      if(this.model&&!nodes.some(n=>n instanceof HTMLOptionElement&&n.value===this.model))nodes.push(addOpt(this.model,this.model))
      this.modelSelect.replaceChildren(...nodes)
      this.modelSelect.dataset.signature=sig
    }
    if(this.modelSelect.value!==this.model)this.modelSelect.value=this.model
  }

  private syncActiveChips(models:Array<{id:string;name?:string;billing?:string;contextMax?:number;contextSource?:string}>,hasEffort:boolean,opencodeMax?:number):void{
    const selected=models.find(m=>m.id===this.model)
    const ctxText=this.context||(opencodeMax?fmtTokens(opencodeMax):"")
    const parts={
      model:this.model?(selected?.name||this.model):"默认模型",
      context:ctxText?ctxText:"默认上下文",
      mode:this.mode==="edit"?"可写":"只读",
      effort:this.effort?(`思考 ${EFF[this.effort]??this.effort}`):"",
      skills:this.skillIds.size?`技能 ${this.skillIds.size}`:"",
    }
    const sig=JSON.stringify(parts)+":"+String(hasEffort)
    if(sig===this.paramChipsSig)return
    this.paramChipsSig=sig
    this.paramChips.replaceChildren()
    const add=(text:string,cls:string,onClick?:()=>void)=>{const b=el("button",`chat-param-chip ${cls}`);b.type="button";b.textContent=text;if(onClick)b.addEventListener("click",onClick);this.paramChips.appendChild(b)}
    add(`模型 ${parts.model}`,"is-model")
    if(parts.context)add(`上下文 ${parts.context}`,"is-context",()=>{(this.contextWrap.hidden?this.modelSelect:this.contextSelect).focus()})
    add(`模式 ${parts.mode}`,"is-mode")
    if(parts.effort)add(parts.effort,"is-effort",()=>this.openMore())
    if(parts.skills)add(parts.skills,"is-skills",()=>this.openMore())
  }

  private openMore():void{this.moreOpen=true;this.morePanel.hidden=false;this.moreBtn.classList.add("is-active")}

  private resetNewChat():void{
    this.skillIds.clear();this.onceEditAllowed=false;this.switchChatSession(null)
  }

  private updateSlash():void{
    const caret=this.input.selectionStart??this.input.value.length
    const det=detectSlashToken(this.input.value,caret)
    if(!det){this.closeSlash();return}
    const skills=this.app.chatResources?.skills??[]
    const items=filterSlashItems(det.query,slashSkillItems(skills))
    if(items.length===0){this.closeSlash();return}
    const prevActiveId=this.slashItems[this.slashActive]?.id
    this.slashStart=det.start;this.slashItems=items;this.slashOpen=true
    // 过滤后按 id 重新定位选中项：直接沿用旧索引会在列表变短时漂移，
    // 指向另一条命令甚至越界。找不到就回到第一项。
    const remapped=prevActiveId?items.findIndex(item=>item.id===prevActiveId):-1
    this.slashActive=remapped>=0?remapped:0
    this.renderSlash()
    this.slashPanel.hidden=false;this.input.setAttribute("aria-expanded","true")
  }

  private renderSlash():void{
    this.slashPanel.replaceChildren()
    const labels:Record<string,string>={console:"控制台内置",cli:"CLI 原生 · 透传不拦截",skill:"技能 · 挂载注入"}
    let lastGroup=""
    this.slashItems.forEach((item,index)=>{
      if(item.group!==lastGroup){lastGroup=item.group;this.slashPanel.appendChild(el("div","chat-slash-group",labels[item.group]??item.group))}
      const row=el("button",`chat-slash-item${index===this.slashActive?" is-active":""}`);row.type="button";row.dataset.slashIndex=String(index);row.setAttribute("role","option");row.setAttribute("aria-selected",String(index===this.slashActive))
      row.append(el("span","chat-slash-label",item.label),el("span","chat-slash-desc",item.description))
      row.addEventListener("mousedown",e=>{e.preventDefault();this.slashActive=index;this.selectSlash()})
      this.slashPanel.appendChild(row)
    })
    this.slashPanel.appendChild(el("div","chat-slash-hint","↑↓ 选择 · Tab/Enter 选中 · Esc 关闭 · 无匹配按原文发送"))
    const active=this.slashPanel.querySelector<HTMLElement>(".chat-slash-item.is-active");active?.scrollIntoView({block:"nearest"})
  }

  private moveSlash(delta:number):void{
    if(!this.slashItems.length)return
    this.slashActive=(this.slashActive+delta+this.slashItems.length)%this.slashItems.length
    this.renderSlash()
  }

  private closeSlash():void{
    if(!this.slashOpen&&this.slashPanel.hidden)return
    this.slashOpen=false;this.slashItems=[];this.slashActive=-1;this.slashStart=-1
    this.slashPanel.hidden=true;this.slashPanel.replaceChildren();this.input.setAttribute("aria-expanded","false")
  }

  /** 斜杠命令是否位于当前行行首（前面只有空白）：决定 Enter 是选中还是发送。 */
  private slashAtLineStart():boolean{
    if(this.slashStart<0)return false
    const lineStart=this.input.value.lastIndexOf("\n",this.slashStart-1)+1
    return this.input.value.slice(lineStart,this.slashStart).trim()===""
  }

  /** 计算当前斜杠 token 的结束位置：从 slashStart 起取连续非空白字符。 */
  private slashTokenEnd(value:string):number{
    if(this.slashStart<0)return value.length
    const rest=value.slice(this.slashStart)
    const match=/^[^\s]*/.exec(rest)
    return this.slashStart+(match?match[0].length:0)
  }

  private selectSlash():void{
    const item=this.slashItems[this.slashActive]
    if(!item){this.closeSlash();return}
    const value=this.input.value
    const start=this.slashStart<0?(this.input.selectionStart??value.length)-1:this.slashStart
    // 结束位置必须按 token 本身计算，不能用当前光标：光标移到 token 前面再按
    // Enter 时，旧实现会把整段文本当 after 再拼回去（`hello /model hello /`）。
    const end=Math.max(start,this.slashTokenEnd(value))
    const before=value.slice(0,start),after=value.slice(end)
    if(item.group==="skill"&&item.skillId){
      this.input.value=before+after
      if(this.skillIds.has(item.skillId))this.skillIds.delete(item.skillId);else this.skillIds.add(item.skillId)
      const box=this.resourcesBody.querySelector<HTMLInputElement>(`input[data-skill-id="${CSS.escape(item.skillId)}"]`);if(box)box.checked=this.skillIds.has(item.skillId)
      this.closeSlash();this.syncParams();this.input.focus();return
    }
    if(item.group==="console"){
      const id=item.id
      if(id==="new"){this.closeSlash();this.resetNewChat();return}
      if(id==="stop"){this.closeSlash();void this.stop(this.stopBtn);return}
      if(id==="clear"){this.input.value="";this.closeSlash();this.input.focus();return}
      if(id==="settings"){this.closeSlash();this.app.openSettings();return}
      if(id==="help"){this.closeSlash();this.input.value=before+after;this.app.notify("斜杠命令：/model <id> /new /stop /clear /settings /help；CLI 原生命令原样透传；/usr/... 路径不拦截","info");this.input.focus();return}
    }
    const insert=item.insertText??""
    this.input.value=before+insert+after
    this.closeSlash()
    const nextCaret=before.length+insert.length
    try{this.input.setSelectionRange(nextCaret,nextCaret)}catch{}
    this.input.focus()
  }

  private loadModels():void{void this.app.loadProviderModels(this.providerId).then(()=>this.syncParams()).catch(()=>undefined)}

  private requestResources():void{
    if(this.app.chatResources||!this.app.loadChatResources||!this.providerId)return
    if(this.resourcesRequestedFor===this.providerId)return
    this.resourcesRequestedFor=this.providerId
    void this.app.loadChatResources(this.providerId).then(()=>{if(this.app.snapshot)this.patch(this.app.snapshot)}).catch(()=>undefined)
  }

  private syncResources():void{
    const r=this.app.chatResources??null
    if(!r){this.requestResources();if(this.resourcesSig==="missing")return;this.resourcesSig="missing";this.resourcesBody.replaceChildren(el("p","chat-resources-hint","宿主未提供技能与 MCP 清单。"));return}
    const sig=`${this.providerId}|${r.skills.map(s=>`${s.id}:${s.source}`).join(",")}|${r.mcpServers.map(m=>`${m.name}:${m.transport}`).join(",")}`
    if(sig===this.resourcesSig)return
    this.resourcesSig=sig;this.renderResources(r)
  }

  private renderResources(r:ChatResources):void{
    this.resourcesBody.replaceChildren()
    if(r.skills.length===0)this.resourcesBody.appendChild(el("p","chat-resources-hint","未提供可用技能。"))
    else{
      const groups=new Map<string,ChatSkillItem[]>()
      for(const s of r.skills){const k=srcLabel(s);groups.set(k,[...(groups.get(k)??[]),s])}
      for(const [k,items] of groups){
        const g=el("div","chat-skill-group");g.appendChild(el("span","chat-skill-source",k))
        for(const s of items){
          const row=el("label","chat-skill");const c=el("input");c.type="checkbox";c.value=s.id;c.dataset.skillId=s.id;c.checked=this.skillIds.has(s.id)
          c.addEventListener("change",()=>{if(c.checked)this.skillIds.add(s.id);else this.skillIds.delete(s.id)})
          const text=el("span","chat-skill-text");text.append(el("strong","",s.name||s.id),el("span","chat-skill-desc",s.description))
          row.append(c,text);row.title=s.description;g.appendChild(row)
        }
        this.resourcesBody.appendChild(g)
      }
    }
    const mcp=el("div","chat-mcp");mcp.appendChild(el("p","chat-mcp-note","原生继承目标 CLI 自身 MCP；宿主 Agent MCP 仅只读展示，不搬运凭证"))
    for(const m of r.mcpServers){
      const row=el("div","chat-mcp-item");const text=el("div","chat-mcp-text");text.append(el("strong","",m.name),el("span","chat-mcp-meta",`${m.transport} · ${m.source}`))
      const b=el("button","btn btn-quiet btn-small");b.type="button";b.dataset.chatMcpCopy=m.name;b.append(icon("copy",10),document.createTextNode("复制脱敏片段"));b.addEventListener("click",()=>void this.app.copyText(m.snippet,`MCP ${m.name} 片段`))
      row.append(text,b);mcp.appendChild(row)
    }
    this.resourcesBody.appendChild(mcp)
  }

  private syncBanner():void{
    const t=this.task()
    const envLabel=this.curIsWsl()?"WSL 独立环境":"Windows 本机"
    const hostOwned=isHostOwnedInStandalone(this.app,t)
    const drift=t?this.snap.health?.[t.providerId]?.protocolDrift:undefined
    const key=t
      ?`${t.id}|${t.status}|${t.resumeMode}|${t.mode}|${t.model}|${t.worktreePath??""}|${hostOwned?1:0}|${t.usage?.status??""}|${t.usage?.output??0}|${t.degradedParams?.length??0}|${drift?.status??""}|${this.snap.features?.taskWatchdog?1:0}`
      :`new|${envLabel}`
    if(key===this.bannerKey)return
    this.bannerKey=key;this.banner.replaceChildren()
    if(!t){this.banner.appendChild(el("span","chat-badge is-idle",`新对话 · ${envLabel}`));this.banner.dataset.resume="none";this.diffBtn.hidden=true;return}
    const warm=(t as {acpWarmActive?:boolean}).acpWarmActive===true
    const label=warm?"ACP 热复用":t.resumeMode==="native"?"原生会话 · ID 续接":t.resumeMode==="context"?"非原生会话 · 摘要续接":"新会话"
    const badge=el("span","chat-badge",label);badge.dataset.resume=warm?"acp":t.resumeMode
    this.banner.append(badge,el("span","chat-banner-meta is-tabular",`${t.providerName||t.providerId} · ${t.mode==="edit"?"可写":"只读"} · ${t.model||"CLI 默认模型"}`))
    this.banner.appendChild(buildContextBudgetBar(t))
    this.banner.dataset.resume=warm?"acp":t.resumeMode
    this.diffBtn.hidden=!t.worktreePath
    if(hostOwned)this.banner.appendChild(buildHostIsolationBanner())
    this.banner.appendChild(buildReceiptBar(t,this.app.providers.find(p=>p.id===t.providerId),this.snap.health?.[t.providerId],{hostOwnedInStandalone:hostOwned}))
    if(t.status==="cancelled"||isRateLimitTask(t)||((t.status==="failed"||t.status==="interrupted")&&this.snap.features?.taskWatchdog===true)){
      this.banner.appendChild(buildTaskRecoveryBar(this.app,t))
    }
  }

  private syncApprovals():void{
    const items=collectStickyApprovalItems(this.scoped());const wd=this.scoped().filter(t=>t.watchdogPrompt)
    const key=items.map(i=>`${i.id}:${i.riskLevel??""}:${i.hostAssessment??""}`).join("|")+"|wd:"+wd.map(t=>`${t.id}:${t.watchdogPrompt?.id}`).join(",")
    if(key===this.approvalKey)return
    this.approvalKey=key;this.stickySlot.replaceChildren()
    if(items.length>0)this.stickySlot.appendChild(buildStickyApprovalBar(this.app as unknown as App,items))
    for(const t of wd){const bar=buildWatchdogPromptBar(this.app as unknown as App,t);if(bar)this.stickySlot.appendChild(bar)}
  }

  private syncStream():void{
    const t=this.task()
    const atBottom=this.stream.scrollHeight-this.stream.scrollTop-this.stream.clientHeight<30
    let changed=false
    if(!t){
      if(this.streamTaskId===null&&this.streamHeadKey==="empty")return
      this.streamTaskId=null;this.streamHeadKey="empty";this.streamHead=[];this.streamRows=[];this.streamSigs=[];this.streamEmpty=null
      this.stream.replaceChildren(el("p","chat-empty","选择上方会话继续，或直接输入开始新对话。"))
      return
    }
    const headKey=`${t.id}|${t.createdAt}|${t.prompt.length}|${(t.degradedParams??[]).map(p=>`${p.field}:${p.from}:${p.to??""}`).join(",")}`
    if(this.streamTaskId!==t.id){
      this.streamTaskId=t.id;this.streamHeadKey="";this.streamHead=[];this.streamRows=[];this.streamSigs=[];this.streamEmpty=null
      this.stream.replaceChildren();changed=true
    }
    if(headKey!==this.streamHeadKey){
      this.streamHeadKey=headKey;changed=true
      for(const n of this.streamHead)n.remove()
      const head:HTMLElement[]=[]
      if(t.degradedParams?.length){const d=el("div","chat-degrade");d.dataset.degradedParams="";for(const p of t.degradedParams)d.appendChild(el("span","chat-degrade-chip",`${p.field} ${p.from} → ${p.to||"省略"}`));head.push(d)}
      head.push(this.row(t,t.prompt,"user","用户",t.createdAt))
      this.stream.prepend(...head);this.streamHead=head
    }
    const blocks=buildChatBlocks(t)
    const sigs=blocks.map(b=>b.sig)
    const plan=planStreamUpdate(this.streamSigs,sigs)
    if(plan.drop>0||plan.append>0)changed=true
    for(let k=0;k<plan.drop;k++){const r=this.streamRows.pop();this.streamSigs.pop();r?.remove()}
    for(let k=plan.keep;k<sigs.length;k++){const r=this.blockRow(t,blocks[k]);this.stream.appendChild(r);this.streamRows.push(r);this.streamSigs.push(sigs[k])}
    if(blocks.length===0){
      if(!this.streamEmpty){this.streamEmpty=el("p","chat-empty","等待 CLI 响应…");this.stream.appendChild(this.streamEmpty);changed=true}
    }else if(this.streamEmpty){this.streamEmpty.remove();this.streamEmpty=null;changed=true}
    if(changed&&atBottom)requestAnimationFrame(()=>{this.stream.scrollTop=this.stream.scrollHeight})
  }

  // t3 三栏工作台：左会话栏 / 中对话 / 右检查器。只读展示，不复制审批动作。
  private buildT3():void{
    const center=el("div","chat-center")
    center.append(...Array.from(this.root.childNodes))
    const rail=el("aside","chat-rail");rail.setAttribute("aria-label","会话列表")
    const insp=el("aside","chat-inspector");insp.setAttribute("aria-label","工具事件与审批")
    this.root.append(rail,center,insp)
    this.rail=rail;this.inspector=insp
  }

  private syncT3():void{
    if(!this.rail||!this.inspector)return
    const ts=this.visibleSessions()
    const rk=`${this.showDelegateTasks}|${this.selectedTaskId??""}|${ts.map(t=>`${t.id}:${t.status}:${t.title}`).join("|")}`
    if(rk!==this.railKey){this.railKey=rk;this.renderRail(ts)}
    const t=this.task()
    const tools=t?t.events.filter(e=>e.type==="tool").slice(-20):[]
    const approvals=t?.pendingApprovals?.length??(t?.approval?1:0)
    const files=t?.modifiedFiles??[]
    const ik=`${t?.id??""}|${tools.length}|${tools.at(-1)?.seq??0}|${approvals}|${files.length}`
    if(ik!==this.inspectorKey){this.inspectorKey=ik;this.renderInspector(t,tools,approvals,files)}
  }

  private renderRail(ts:TeamTask[]):void{
    if(!this.rail)return
    const head=el("div","chat-rail-head");head.textContent="会话"
    const list=el("div","chat-rail-list")
    for(const t of ts){
      const b=el("button","chat-rail-item");b.type="button";b.dataset.railTask=t.id
      if(t.id===this.selectedTaskId)b.classList.add("is-active")
      b.append(el("span","chat-rail-title",t.title.length>18?t.title.slice(0,17)+"…":t.title),el("span","chat-rail-meta",`${t.providerName||t.providerId} · ${t.status}`))
      b.addEventListener("click",()=>this.switchChatSession(t.id))
      list.appendChild(b)
    }
    if(ts.length===0)list.appendChild(el("p","chat-rail-empty","暂无会话"))
    this.rail.replaceChildren(head,list)
  }

  private renderInspector(t:TeamTask|undefined,tools:TaskEvent[],approvals:number,files:string[]):void{
    if(!this.inspector)return
    const disc=el("p","chat-insp-disclaimer","工具事件与变更记录（非文件级 Diff）");disc.dataset.inspectorDisclaimer=""
    const kids:HTMLElement[]=[disc]
    const sec=(title:string,body:HTMLElement[])=>{const s=el("section","chat-insp-section");s.append(el("h3","chat-insp-title",title),...body);kids.push(s)}
    sec("审批",[el("p","chat-insp-note",approvals>0?`${approvals} 项待审批，请在对话区处理`:"当前没有待审批项")])
    sec("工具事件",tools.length?tools.map(e=>{const r=el("div","chat-insp-tool");r.textContent=evText(e).slice(0,160);return r}):[el("p","chat-insp-note","暂无工具事件")])
    sec("变更文件",files.length?files.slice(0,50).map(f=>{const r=el("div","chat-insp-file");r.textContent=f;return r}):[el("p","chat-insp-note","当前会话没有变更文件")])
    this.inspector.replaceChildren(...kids)
  }

  private row(task:TeamTask,text:string,tone:"user"|"assistant",roleText:string,at:string):HTMLElement{
    const r=el("article",`chat-msg is-${tone}`);const h=el("div","chat-msg-head")
    if(tone==="assistant")h.appendChild(providerAvatar(this.app as unknown as App,this.app.providers.find(p=>p.id===task.providerId),22))
    else h.appendChild(icon("user",13))
    h.append(el("span","chat-msg-role",roleText),el("span","chat-msg-time is-tabular",at?new Date(at).toLocaleTimeString("zh-CN",{hour:"2-digit",minute:"2-digit"}):""))
    const b=el("p","chat-msg-text",text);b.title=text;r.append(h,b);return r
  }

  private blockRow(task:TeamTask,b:ChatBlock):HTMLElement{
    if(b.kind==="user"||b.kind==="assistant"){
      const r=this.row(task,b.text,b.kind,b.kind==="user"?"用户":(task.providerName||task.providerId||"CLI"),b.at)
      if(b.isResult)r.classList.add("is-result")
      return r
    }
    if(b.kind==="live"){
      const d=el("div","chat-live-status")
      d.append(el("span","chat-live-dot"),el("span","",b.text))
      return d
    }
    if(b.kind==="status-capsule"){
      const d=document.createElement("details");d.className="chat-capsule is-meta";d.dataset.eventType="status"
      const sum=el("summary","chat-capsule-summary");sum.append(icon("clock",11),el("span","chat-capsule-text",`执行记录（${b.lines.length} 条）`))
      d.append(sum,el("pre","chat-capsule-body",b.lines.join("\n")))
      return d
    }
    if(b.kind==="tool"){
      const text=evText(b.event),d=document.createElement("details");d.className="chat-capsule";d.dataset.eventType="tool"
      const sum=el("summary","chat-capsule-summary");sum.append(icon("terminal",11),el("span","chat-capsule-text",text.length>90?text.slice(0,89)+"…":text))
      d.append(sum,el("pre","chat-capsule-body",b.event.text.trim()||"（空事件）"))
      return d
    }
    if(b.kind!=="error")return el("div")
    const ev=b.event,text=evText(ev),r=el("article","chat-msg is-error"),h=el("div","chat-msg-head")
    h.append(icon("alert",12),el("span","chat-msg-role","错误"))
    r.append(h,el("p","chat-msg-text",text))
    const n=cliErrorNote(ev.cliError,"chat-error-note");if(n)r.appendChild(n)
    return r
  }

  private syncComposer():void{
    const t=this.task();const busy=Boolean(t&&isTaskActive(t))
    const expired=this.app.sessionExpired===true
    const readOnly=this.snap.scheduler?.readOnlyMode===true
    const hostOwned=isHostOwnedInStandalone(this.app,t)
    const locked=expired||readOnly||hostOwned
    this.input.disabled=expired||hostOwned
    this.sendBtn.disabled=locked||busy||this.submitting||!this.providerId||!this.app.providers.some(p=>p.enabled)||Boolean(this.envGuardMsg())
    this.sendBtn.textContent=this.submitting?"发送中…":"发送"
    this.sendBtn.title=expired?"会话已过期，输入已锁定":hostOwned?"此任务归原宿主管理":readOnly?"只读模式：发送已禁用":""
    this.stopBtn.hidden=!busy;this.stopBtn.disabled=locked
    this.closeBtn.disabled=locked||!t
    this.newChatBtn.disabled=expired||readOnly
    if(expired){
      this.readOnlyBar.hidden=false
      this.readOnlyBar.textContent="会话已过期，输入已锁定，请从终端重新打开控制台链接。"
    }else if(hostOwned){
      this.readOnlyBar.hidden=false
      this.readOnlyBar.textContent="此任务归原宿主管理，请回原窗口操作。"
    }else if(readOnly){
      const reason=this.snap.scheduler?.readOnlyReason?.trim()
      this.readOnlyBar.hidden=false
      this.readOnlyBar.textContent=`只读模式：${reason||"写入已禁用"}，派发/发送/审批/取消/合并已禁用。`
    }else{this.readOnlyBar.hidden=true;this.readOnlyBar.textContent=""}
    const mode=this.sendKeyMode()
    if(this.sendKeySelect.value!==mode)this.sendKeySelect.value=mode
    this.input.placeholder=expired?"会话已过期，已锁定输入":mode==="enter"?"输入消息，Enter 发送 · Shift+Enter 换行（支持 @cli 与 /model）":"输入消息，Ctrl/Cmd+Enter 发送 · Enter 换行（支持 @cli 与 /model）"
  }

  private async closeSession():Promise<void>{
    const t=this.task();if(!t)return
    if(!this.app.closeChatSession){this.app.notify("关闭会话能力尚未接线","warn");return}
    try{await this.app.closeChatSession(t.id);this.selectedTaskId=null;this.syncedTaskKey="";this.app.setActiveChatTask?.(null);this.patch(this.snap)}
    catch(err){this.app.notify(`关闭会话失败：${err instanceof Error?err.message:String(err)}`,"warn")}
  }

  private async stop(b:HTMLButtonElement):Promise<void>{const t=this.task();if(t)await this.app.confirmCancelTask(t,b)}

  private buildPreviousSummary(t:TeamTask):string{
    const lastReply=[...t.events].reverse().find(e=>e.type==="result"||(e.type==="message"&&e.role==="assistant"))?.text??t.result??""
    const snippet=lastReply.replace(/\s+/g," ").trim().slice(0,1200)
    return `<previous-chat-summary>\n上一段对话标题：${t.title}\n原工作目录：${t.cwd}${snippet?`\n摘要：${snippet}`:""}\n</previous-chat-summary>`
  }

  private async submit():Promise<void>{
    if(this.submitting||this.app.sessionExpired)return
    this.closeSlash()
    let prompt=this.input.value.trim();if(!prompt)return
    const guard=this.envGuardMsg()
    if(guard){this.app.notify(guard,"warn");return}
    let t=this.task()
    if(isHostOwnedInStandalone(this.app,t)){this.app.notify("此任务归原宿主管理，请回原窗口操作","warn");return}
    const mention=prompt.match(/^@([A-Za-z0-9._:-]+)\s+([\s\S]+)$/)
    if(mention){
      const target=this.app.providers.find(p=>p.enabled&&p.id.toLowerCase()===mention[1].toLowerCase())
      if(target){
        if(t&&t.providerId!==target.id){this.app.notify(`当前会话已绑定 ${t.providerName||t.providerId}，请点击「新对话」后再用 @${target.id} 发送`,"warn");return}
        if(this.providerId!==target.id){
          this.onSwitchProvider(target.id)
          this.app.notify(`已切换到 ${target.name||target.id}`,"info")
        }
        prompt=mention[2].trim();if(!prompt)return
      }
    }
    const modelCmd=prompt.match(/^\/model\s+([^\s]+)(?:\s+([\s\S]*))?$/)
    if(modelCmd){
      const arg=modelCmd[1]
      const models=this.app.providerModels[this.providerId]?.models??[]
      const matched=models.find(m=>m.id===arg)??models.find(m=>m.id.toLowerCase()===arg.toLowerCase()||(m.name&&m.name.toLowerCase()===arg.toLowerCase()))
      this.model=matched?matched.id:arg;this.syncParams();this.app.notify(`已切换模型为 ${this.model}`,"info")
      const rest=(modelCmd[2]??"").trim()
      if(!rest){this.input.value="";this.drafts.delete(this.draftKey());return}
      prompt=rest
    }
    const skillIds=[...this.skillIds]
    const nextCwd=this.cwd.trim()
    const cwdChanged=Boolean(t&&t.cwd&&nextCwd&&nextCwd!==t.cwd)
    const sentKey=this.draftKey()
    this.submitting=true
    this.syncComposer()
    try{
      if(t&&!cwdChanged){
        if(!this.app.sendChatTurn)throw new Error("sendChatTurn 尚未接线")
        // 已有任务选「默认模型」时 model 为空串：必须显式传空以清除 task.model，
        // 否则 `model||undefined` 会丢掉空串，任务继续跑旧模型却显示默认。
        const modelOverride=t.model&&!this.model?"":(this.model||undefined)
        await this.app.sendChatTurn(t.id,prompt,{model:modelOverride,reasoningEffort:this.effort||undefined,contextWindow:this.context||undefined,skillIds,mode:this.mode})
      }else{
        if(!this.providerId){this.app.notify("请先在设置中启用一个 CLI","warn");this.app.openSettings();return}
        if(!this.app.startChatTurn)throw new Error("startChatTurn 尚未接线")
        let finalPrompt=prompt
        if(cwdChanged&&t){
          await this.app.closeChatSession?.(t.id).catch(()=>undefined)
          if(this.carrySummary)finalPrompt=`${this.buildPreviousSummary(t)}\n\n${prompt}`
          this.carrySummary=false
        }
        await this.app.startChatTurn({providerId:this.providerId,cwd:nextCwd||t?.cwd||"",mode:this.mode,model:this.model||undefined,reasoningEffort:this.effort||undefined,contextWindow:this.context||undefined,skillIds,prompt:finalPrompt})
      }
      this.drafts.delete(sentKey)
      if(this.draftKey()===sentKey||!t)this.input.value=""
      this.closeSlash()
      if(this.onceEditAllowed){this.onceEditAllowed=false;this.mode="read";this.syncCli();this.syncParams()}
    }catch(err){
      // 保留草稿不自动重试
      this.drafts.set(sentKey,this.input.value||prompt)
      this.app.notify(`发送失败（草稿已保留，未自动重试）：${err instanceof Error?err.message:String(err)}`,"error")
    }finally{
      this.submitting=false
      this.syncComposer()
    }
  }
}

export function renderChat(app:ChatHost,snapshot:TeamSnapshot,container:HTMLElement):ChatViewController{return new ChatViewController(app,snapshot,container)}
