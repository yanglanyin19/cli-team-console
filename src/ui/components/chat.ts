import type {ChatSendKey,ProviderConfig,ProviderModels,TaskEvent,TeamSnapshot,TeamTask} from "../../shared/types.js"
import type {TaskUsageSummary} from "../../shared/usage.js"
import {CONTEXT_WINDOW_LABELS,resolveProviderCapabilities} from "../../shared/capabilities.js"
import type {App} from "../app.js"
import {el,icon} from "../dom.js"
import {isTaskActive,sessionScope} from "../model.js"
import {buildStickyApprovalBar,collectStickyApprovalItems} from "./flow.js"
import {planStreamUpdate} from "../stream-diff.js"
import {buildHostIsolationBanner,buildTokenHud,cliErrorNote,isHostOwnedInStandalone,isRateLimitTask} from "./shared.js"
import {buildTaskRecoveryBar,buildWatchdogPromptBar,type TakeoverPreviewData} from "./task-session.js"
import {detectSlashToken,filterSlashItems,slashSkillItems,type SlashItemView} from "../slash.js"
import {createConductorBar,type ConductorBarController} from "./conductor-bar.js"

type HS=HTMLSelectElement;type HE=HTMLElement;type HB=HTMLButtonElement;type HI=HTMLInputElement;type Ico=Parameters<typeof icon>[0];type PV=Promise<void>;type PB=Promise<boolean>
export interface ChatSkillItem{id:string;name:string;description:string;source:string;originLabel?:string;providerId?:string}
export interface ChatMcpItem{name:string;transport:string;source:string;snippet:string}
export interface ChatResources{skills:ChatSkillItem[];mcpServers:ChatMcpItem[];workspaceRoots:string[]}
export interface ChatHost{
snapshot:TeamSnapshot|null;isStandalone?:boolean;sessionExpired?:boolean;providers:ProviderConfig[];providerModels:Record<string,ProviderModels>;chatResources?:ChatResources|null;activeChatTaskId?:string|null;chatSendKey?:ChatSendKey
setChatSendKey?(m:ChatSendKey):void;setActiveChatTask?(t:string|null):void;customAvatarSource(p:string):string|null
loadProviderModels(p?:string,o?:{force?:boolean}):PV;loadChatResources?(p?:string):PV
startChatTurn?(i:{providerId:string;cwd:string;mode:"read"|"edit";model?:string;reasoningEffort?:string;contextWindow?:string;skillIds:string[];prompt:string}):PV;setConductorProvider?(p:string):PV
startTeamMeeting?(i:{topic:string;conductorProviderId:string;workerProviderIds:string[];mode:"parallel"|"roundtable";cwd?:string}):PB
sendChatTurn?(t:string,p:string,o?:{model?:string;reasoningEffort?:string;contextWindow?:string;skillIds?:string[];mode?:"read"|"edit"}):PV
closeChatSession?(t:string):PV;confirmCancelTask(t:TeamTask,o?:HB):PB;retryTask?(t:TeamTask,o?:HB):PB
decideWatchdog?(t:string,a:"continue"|"extend"|"terminate",m?:number):PB
takeoverTask?(t:TeamTask,p:string,o?:HB,c?:string):PB;previewTakeover?(t:string,p:string):Promise<TakeoverPreviewData>
respondApproval(t:TeamTask,d:"allow"|"deny",o?:HB,c?:string,a?:string):PB
respondApprovalBatch?(i:{items:Array<{taskId:string;approvalId:string;command?:string}>;decision:"allow"|"deny";batchDigest:string;note?:string}):PB
copyText(t:string,l:string):PV;notify(m:string,t?:"success"|"warn"|"error"|"info"):void;openSettings():void
}

const EFF:Record<string,string>={none:"无",minimal:"最小",low:"低",medium:"中",high:"高",xhigh:"极高",max:"最大"},CTX:Record<string,string>=CONTEXT_WINDOW_LABELS
const TIERS:[number,string][]=[[1048576,"1M"],[524288,"512K"],[262144,"256K"],[204800,"200K"],[131072,"128K"],[65536,"64K"],[32768,"32K"]]
function fmtTokens(n:number){for(const [v,t] of TIERS)if(Math.abs(n-v)<=v*0.01)return t;return n>=1e6?`${Math.round(n/1e5)/10}M`:`${Math.round(n/1e3)}K`}

export interface ContextBudgetInput{status?:"verified"|"partial"|"unreported";used?:number;contextMax?:number;cacheHitRate?:number|null;usage?:Pick<TaskUsageSummary,"status"|"input"|"cacheRead"|"cacheCreation"|"output"|"cacheHitRate">;modelSnapshot?:{contextMax?:number}}
export interface ContextBudgetBarResult{visible:boolean;status:"verified"|"partial"|"unreported";used:number|null;contextMax:number|null;percent:number|null;tone:"normal"|"warn"|"danger"|"muted";cacheHitRate:number|null;label:string}
const num=(v:unknown,m:number)=>typeof v==="number"&&Number.isFinite(v)&&v>=m?v:undefined
const hitText=(h:number|null)=>h===null?"缓存命中 —":`缓存命中 ${Math.round(h*100)}%`

export function computeContextBudgetBar(input?:ContextBudgetInput):ContextBudgetBarResult{
const s=input??{},u=s.usage,rs=s.status??u?.status,status:ContextBudgetBarResult["status"]=rs==="verified"?"verified":rs==="partial"?"partial":"unreported",f=(v:unknown)=>num(v,0)
const h=s.cacheHitRate??u?.cacheHitRate,cacheHitRate=typeof h==="number"&&Number.isFinite(h)?h:null,contextMax=num(s.contextMax,1e-9)??num(s.modelSnapshot?.contextMax,1e-9)??null
let used=f(s.used)??null;if(used===null&&u){const p=[u.input,u.cacheRead,u.cacheCreation,u.output].map(f);if(p.some(x=>x!==undefined))used=p.reduce<number>((a,b)=>a+(b??0),0)}
const b={status,used,contextMax,cacheHitRate}
if(status==="unreported"||contextMax===null||used===null)return{...b,visible:false,percent:null,tone:"muted",label:status!=="unreported"&&contextMax===null?"未提供上下文上限，不显示水位":"上下文用量未上报"}
const percent=Math.min(100,Math.max(0,Math.round(used/contextMax*100))),tone=percent>=95?"danger":percent>=80?"warn":"normal"
return{...b,visible:true,percent,tone,label:`上下文 ${percent}% · ${fmtTokens(used)}/${fmtTokens(contextMax)} · ${hitText(cacheHitRate)}${status==="partial"?" · 实时":""}`}
}
export function buildContextBudgetBar(task:TeamTask):HE{
const b=computeContextBudgetBar({status:task.usage?.status,usage:task.usage,modelSnapshot:task.modelSnapshot}),w=box("ctx-budget")
w.dataset.ctxBudget="";w.dataset.ctxState=b.status;w.dataset.ctxTone=b.tone;w.title=b.label
if(!b.visible){w.append(buildTokenHud(task));return w}
const f=box("ctx-budget-fill"),bar=box("ctx-budget-bar",f);f.style.width=`${b.percent}%`;bar.setAttribute("role","progressbar")
w.append(span("ctx-budget-label",b.status==="partial"?"上下文水位（实时）":"上下文水位"),bar,span("ctx-budget-pct",`${b.percent}%`),span("ctx-budget-hit",hitText(b.cacheHitRate)))
return w
}

const span=(c:string,t:string)=>el("span",c,t)
const box=(c:string,...k:(Node|string)[])=>{const n=el("div",c);if(k.length)n.append(...k);return n}
const hidBox=(c:string,ds?:string)=>{const n=box(c);n.hidden=true;if(ds)n.dataset[ds]="";return n}
const btn=(c:string,t:string,on:()=>void=()=>undefined,ic?:Ico)=>{const b=el("button",c);b.type="button";if(ic)b.append(icon(ic,11));if(t)b.append(t);b.onclick=on;return b}
const sel=(id:string,al:string,on:(v:string)=>void)=>{const s=el("select","input input-compact");if(id)s.id=id;s.setAttribute("aria-label",al);s.onchange=()=>on(s.value);return s}
const fld=(l:string,c:HE)=>{const w=el("label","chat-field");w.append(span("chat-field-label",l),c);return w}
const evText=(e:TaskEvent)=>{const t=e.text.replace(/\s+/g," ").trim();return t.length>1400?t.slice(0,1400)+"…":t||"（空事件）"}
type Opt=[string,string]
const defOpt=(o:Opt[],d="默认"):Opt[]=>[["",d],...o]
function sync(s:HS,o:Opt[],cur:string,dis=false){const sig=o.map(i=>i[0]+i[1]).join()
if(s.dataset.signature!==sig||!Array.from(s.options).some(i=>i.value===cur)){const ns=o.map(([v,t])=>new Option(t,v));if(cur&&!o.some(i=>i[0]===cur))ns.push(new Option(cur,cur));s.replaceChildren(...ns);s.dataset.signature=sig}
if(s.value!==cur)s.value=cur;s.disabled=dis}

type ChatBlock={kind:"user"|"assistant";sig:string;text:string;at:string;isResult?:boolean}|{kind:"tool";sig:string;event:TaskEvent}|{kind:"error";sig:string;event:TaskEvent}|{kind:"status-capsule";sig:string;lines:string[]}|{kind:"live";sig:string;text:string}
const det=(cls:string,t:string,b:string)=>{const d=el("details",cls);d.append(el("summary","chat-capsule-summary",t),el("pre","chat-capsule-body",b));return d}
export function buildChatBlocks(t:TeamTask):ChatBlock[]{
const B:ChatBlock[]=[],L:string[]=[];let cur:{text:string;at:string;seq:number}|null=null
const flush=()=>{if(cur){B.push({kind:"assistant",sig:`a${cur.seq}:${cur.text.length}`,text:cur.text,at:cur.at});cur=null}}
for(const e of t.events){
if(e.type==="status"||e.role==="system"||(e.type==="raw"&&e.role!=="assistant"&&e.role!=="user")){const l=evText(e);if(l&&L.at(-1)!==l)L.push(l);continue}
if(e.type==="tool"||e.type==="error"){flush();B.push({kind:e.type,sig:`${e.type[0]}${e.seq}:${e.text.length}`,event:e});continue}
if(e.type==="message"){const x=e.text.trim();if(e.role==="user"){flush();B.push({kind:"user",sig:`u${e.seq}:${(x||"（空消息）").length}`,text:x||"（空消息）",at:e.at})}else if(e.role==="assistant"&&x)cur={text:cur?`${cur.text}\n${x}`:x,at:e.at,seq:e.seq};continue}
if(e.type==="result"){const r=e.text.trim();if(cur){const a=cur.text.replace(/\s+/g," ").trim(),n=r.replace(/\s+/g," ").trim();flush();if(!n||a===n||a.includes(n))continue}if(r)B.push({kind:"assistant",sig:`r${e.seq}:${r.length}`,text:r,at:e.at,isResult:true})}
}
flush();if(L.length){const l=L.at(-1)!,n=L.length;if(isTaskActive(t))B.push({kind:"live",sig:`l${n}:${l}`,text:l});B.push({kind:"status-capsule",sig:`s${n}:${l}`,lines:L})}
return B
}

export class ChatViewController{
app:ChatHost;snap:TeamSnapshot;root:HE
sessionSelect!:HS;providerSelect!:HS;modeSelect!:HS;cwdSelect!:HS;modelSelect!:HS;effortSelect!:HS;contextSelect!:HS;sendKeySelect!:HS
cwdInput!:HI;cwdCarry!:HI;delegateToggle!:HI
cwdBanner!:HE;envGuardBanner!:HE;providerHint!:HE;effortWrap!:HE;contextWrap!:HE;nextHint!:HE;resourcesBody!:HE;banner!:HE;readOnlyBar!:HE
stickySlot!:HE;stream!:HE;paramChips!:HE;morePanel!:HE;editConfirmBanner!:HE;resourcesDetails!:HTMLDetailsElement
newChatBtn!:HB;sendBtn!:HB;stopBtn!:HB;closeBtn!:HB;moreBtn!:HB;input!:HTMLTextAreaElement;slashPanel!:HE
slashItems:SlashItemView[]=[];slashActive=-1;slashOpen=false;slashStart=-1
showDelegateTasks=false;moreOpen=false;onceEditAllowed=false;sessionEditAllowed=false;pendingSendKey:ChatSendKey|null=null
providerId="";mode:"read"|"edit"="read";cwd="";cwdTouched=false;hostCwd="";carrySummary=false;model="";effort="";context=""
skillIds=new Set<string>();selectedTaskId:string|null=null;syncedTaskKey=""
streamTaskId:string|null=null;streamHeadKey="";streamRows:HE[]=[];streamSigs:string[]=[]
streamEmpty:HE|null=null;bannerKey="";approvalKey="";resourcesSig=""
paramChipsSig="";submitting=false;conductorBar?:ConductorBarController

constructor(app:ChatHost,snapshot:TeamSnapshot,container:HE){this.app=app;this.snap=snapshot;this.selectedTaskId=typeof app.activeChatTaskId==="string"?app.activeChatTaskId:null;this.root=el("section","chat-view");this.root.dataset.layout="adaptive";this.build();container.append(this.root);this.patch(snapshot)}
patch(snapshot:TeamSnapshot){const s=this;s.snap=snapshot;const inc=s.app.activeChatTaskId,has=(id:string|null)=>id&&snapshot.tasks.some(t=>t.id===id);if(inc!==undefined)s.selectedTaskId=has(inc)?inc:null;else if(!has(s.selectedTaskId))s.selectedTaskId=null;s.syncSelected();s.syncSessions();s.syncCli();s.syncCwd();s.syncParams();s.conductorBar?.sync(s.snap,s.cwd);s.syncResources();s.syncBanner();s.syncApprovals();s.syncStream();s.syncComposer()}
task(){return this.selectedTaskId?this.snap.tasks.find(t=>t.id===this.selectedTaskId):undefined}
scoped(){return sessionScope(this.snap).tasks}
sendKeyMode():ChatSendKey{return this.snap.config.chatSendKey??this.app.chatSendKey??"enter"}
switchChatSession(nextId:string|null){this.selectedTaskId=nextId;this.syncedTaskKey="";this.closeSlash();this.app.setActiveChatTask?.(nextId);this.patch(this.snap)}

build(){
const s=this,B="btn btn-quiet btn-small",p=()=>s.syncParams()
s.sessionSelect=sel("chat-session","对话会话",v=>s.switchChatSession(v||null))
s.newChatBtn=btn(B,"新对话",()=>s.resetNewChat(),"plus");s.closeBtn=btn("btn btn-danger-quiet btn-small","关闭",()=>void s.closeSession(),"close")
s.providerSelect=sel("chat-provider","CLI",v=>s.onSwitchProvider(v));s.modeSelect=sel("chat-mode","模式",()=>s.onModeSelectChange())
s.cwdSelect=sel("chat-cwd-root","目录",v=>{s.cwdTouched=true;s.cwd=v;s.cwdInput.value=v;s.syncCwd();if(!v)s.cwdInput.focus()});s.cwdInput=el("input","input input-compact chat-cwd-input");s.cwdInput.placeholder="输入项目目录路径…";s.cwdInput.setAttribute("aria-label","自定义工作目录路径");s.cwdInput.oninput=()=>{s.cwdTouched=true;s.cwd=s.cwdInput.value;s.syncCwd()}
s.modelSelect=sel("chat-model","模型",v=>{s.model=v;p()});s.contextSelect=sel("chat-context","窗口",v=>{s.context=v;p()});s.effortSelect=sel("","强度",v=>{s.effort=v;p()})
s.contextWrap=fld("上下文",s.contextSelect);s.effortWrap=fld("强度",s.effortSelect)
s.moreBtn=btn(B,"更多",()=>{s.moreOpen=!s.moreOpen;s.morePanel.hidden=!s.moreOpen;s.moreBtn.classList.toggle("is-active",s.moreOpen);s.moreBtn.setAttribute("aria-expanded",String(s.moreOpen));if(s.moreOpen)s.requestResources()});s.moreBtn.dataset.chatMoreToggle="";s.moreBtn.setAttribute("aria-expanded","false")
s.paramChips=box("chat-active-chips");s.paramChips.dataset.chatActiveChips=""
s.morePanel=hidBox("chat-more-panel");s.nextHint=hidBox("chat-next-hint")
s.delegateToggle=el("input");s.delegateToggle.type="checkbox";s.delegateToggle.checked=s.showDelegateTasks;s.delegateToggle.dataset.chatShowDelegate=""
s.delegateToggle.onchange=()=>{s.showDelegateTasks=s.delegateToggle.checked;s.syncSessions()}
const delegateLabel=el("label","chat-cwd-carry");delegateLabel.append(s.delegateToggle,span("","显示派发任务会话"))
s.resourcesBody=box("chat-resources-body");s.resourcesDetails=el("details","chat-resources-drawer");s.morePanel.append(s.effortWrap,delegateLabel,s.resourcesBody)
s.editConfirmBanner=hidBox("chat-edit-confirm","editConfirmBanner");s.cwdBanner=hidBox("chat-cwd-banner");s.envGuardBanner=hidBox("chat-cwd-banner");s.cwdCarry=el("input")
s.providerHint=hidBox("chat-provider-hint");s.readOnlyBar=hidBox("chat-readonly-bar","readonlyBar");s.banner=box("chat-session-banner");s.banner.dataset.sessionBanner=""
s.stickySlot=box("chat-sticky-slot");s.stream=box("chat-stream")
s.slashPanel=hidBox("chat-slash-panel");s.slashPanel.id="chat-slash-panel"
s.input=el("textarea","input textarea chat-input");s.input.dataset.chatInput="";s.input.rows=2;s.input.spellcheck=false;s.input.placeholder="输入消息";s.input.setAttribute("aria-expanded","false");s.input.oninput=()=>s.updateSlash();s.input.onkeydown=e=>s.onKey(e)
s.sendBtn=btn("btn btn-primary btn-small","发送",()=>void s.submit(),"send");s.stopBtn=btn("btn btn-danger-quiet btn-small","停止",()=>void s.stop(s.stopBtn));s.stopBtn.hidden=true
s.sendKeySelect=sel("","发送键",v=>{s.app.setChatSendKey?.(v as ChatSendKey)});s.sendKeySelect.dataset.chatSendKey="";s.sendKeySelect.append(new Option("Enter","enter"),new Option("Ctrl+Enter","mod-enter"))
const cb=createConductorBar(s.app);s.conductorBar=cb
const chips=box("chat-chip-bar",box("chat-chip",fld("CLI",s.providerSelect)),box("chat-chip",fld("模式",s.modeSelect)),box("chat-chip is-cwd",fld("目录",s.cwdSelect),s.cwdInput));chips.dataset.chatChips=""
const pb=box("chat-param-bar",box("chat-chip is-model-context",fld("模型",s.modelSelect),s.contextWrap),s.paramChips);pb.dataset.chatParams=""
s.root.append(cb.root,box("chat-toolbar",fld("会话",s.sessionSelect),s.newChatBtn,s.closeBtn,chips,s.moreBtn),pb,s.editConfirmBanner,s.morePanel,s.providerHint,s.cwdBanner,s.readOnlyBar,s.banner,s.stickySlot,s.stream,box("chat-composer",s.slashPanel,s.input,box("chat-actions",s.sendBtn,s.stopBtn,s.sendKeySelect)))
}

onKey(e:KeyboardEvent){
const s=this;if(e.isComposing||e.keyCode===229)return;const k=e.key,plain=!e.ctrlKey&&!e.metaKey&&!e.altKey;let fn:(()=>void)|null=null
if(s.slashOpen&&plain){
if(k==="ArrowDown"||k==="ArrowUp")fn=()=>s.moveSlash(k==="ArrowDown"?1:-1)
else if(k==="Tab"||(k==="Enter"&&!e.shiftKey&&s.slashStart>=0&&s.input.value.slice(s.input.value.lastIndexOf("\n",s.slashStart-1)+1,s.slashStart).trim()===""))fn=()=>s.selectSlash()
else if(k==="Escape")fn=()=>s.closeSlash()
}
if(fn){e.preventDefault();fn();return}
if(k==="Enter"&&(s.sendKeyMode()==="enter"?plain&&!e.shiftKey:e.ctrlKey||e.metaKey)){e.preventDefault();void s.submit()}
}
onModeSelectChange(){const s=this;s.mode=s.modeSelect.value==="edit"?"edit":"read";s.syncParams()}
resolveEditConfirm(kind:"once"|"session"|"always"|"cancel"){const s=this;s.mode=kind==="cancel"?"read":"edit";s.modeSelect.value=s.mode;s.syncParams()}
onSwitchProvider(nextId:string){const s=this;s.providerId=nextId;const p=s.app.providers.find(x=>x.id===nextId);s.model=p?.model??"";s.effort=p?.reasoningEffort??"";s.context=p?.contextWindow??"";s.resourcesSig="";s.loadModels();s.requestResources();s.syncCli();s.syncCwd();s.syncParams();s.syncResources();s.syncBanner();s.syncComposer()}
syncSelected(){const s=this,t=s.task();if(!t){s.syncedTaskKey="";if(!s.providerId)s.providerId=s.app.providers.find(p=>p.enabled)?.id??"";return}if(s.syncedTaskKey===t.id)return;s.syncedTaskKey=t.id;s.providerId=t.providerId||s.providerId;s.mode=t.mode;s.cwd=t.cwd||s.cwd;s.model=t.model||"";s.effort=t.reasoningEffort??"";s.context=t.contextWindow??"";s.loadModels()}
syncSessions(){const s=this,all=s.scoped().filter(t=>t.events.length>0||t.id===s.selectedTaskId),ts=s.showDelegateTasks?all:all.filter(t=>t.origin==="chat"||t.id===s.selectedTaskId);sync(s.sessionSelect,[["",ts.length?"新对话":"暂无"],...ts.map(t=>[t.id,t.title.slice(0,24)] as Opt)],s.selectedTaskId??"")}
syncCli(){const s=this,en=s.app.providers.filter(p=>p.enabled);if(!en.some(p=>p.id===s.providerId))s.providerId=en[0]?.id??"";sync(s.providerSelect,en.map(p=>[p.id,p.name||p.id]),s.providerId,!en.length);sync(s.modeSelect,[["read","只读"],["edit","可写"]],s.mode);s.providerHint.hidden=en.length>0}
syncCwd(){
const s=this,seen=new Set<string>(),roots:string[]=[]
const push=(r?:string)=>{const v=(r??"").trim();if(!v)return;const k=v.toLowerCase();if(!seen.has(k)){seen.add(k);roots.push(v)}}
for(const r of s.app.chatResources?.workspaceRoots??[])push(r)
for(const r of s.snap.workspaceRoots??[])push(r)
if(!roots.length){for(let i=s.snap.tasks.length-1;i>=0;i--)push(s.snap.tasks[i].cwd)}
if(!s.cwd&&!s.cwdTouched&&roots.length)s.cwd=roots[0]
sync(s.cwdSelect,[["","自定义…"],...roots.map(r=>[r,r] as Opt)],roots.includes(s.cwd)?s.cwd:"")
if(document.activeElement!==s.cwdInput&&s.cwdInput.value!==s.cwd)s.cwdInput.value=s.cwd
}
syncParams(){
const s=this,models=s.app.providerModels[s.providerId]?.models??[],caps=resolveProviderCapabilities(s.providerId,s.snap.health[s.providerId]?.version),ne=caps.reasoningEfforts.length,nc=caps.contextWindows.length,opMax=s.providerId==="opencode"?models.find(m=>m.id===s.model)?.contextMax:undefined
sync(s.modelSelect,defOpt(models.map(m=>[m.id,m.name||m.id] as Opt),"默认模型"),s.model)
sync(s.effortSelect,ne?defOpt(caps.reasoningEfforts.map(v=>[v,EFF[v]??v] as Opt)):[["","不支持强度"]],s.effort,!ne);s.effortWrap.hidden=!ne&&!s.effort
sync(s.contextSelect,nc?defOpt(caps.contextWindows.map(v=>[v,CTX[v]??v] as Opt)):opMax?[["",`自动（${fmtTokens(opMax)}）`]]:[["","不支持窗口"]],s.context,!nc&&!opMax);s.contextWrap.hidden=!nc&&!opMax&&!s.context
s.syncActiveChips(models,ne>0,opMax)
}
syncActiveChips(_models:Array<{id:string;name?:string}>,_hasEffort?:boolean,_opMax?:number){
const s=this,e=s.effort?`思考 ${EFF[s.effort]??s.effort}`:"",sk=s.skillIds.size?`技能 ${s.skillIds.size}`:"",sig=e+sk
if(sig===s.paramChipsSig)return;s.paramChipsSig=sig;s.paramChips.replaceChildren()
const add=(t:string,cl:string,on?:()=>void)=>s.paramChips.append(btn(`chat-param-chip ${cl}`,t,on))
if(e)add(e,"is-effort",()=>s.openMore());if(sk)add(sk,"is-skills",()=>s.openMore())
}
openMore(){this.moreOpen=true;this.morePanel.hidden=false;this.moreBtn.classList.add("is-active");this.moreBtn.setAttribute("aria-expanded","true");this.requestResources()}
resetNewChat(){this.skillIds.clear();this.switchChatSession(null)}

updateSlash(){
const s=this,det=detectSlashToken(s.input.value,s.input.selectionStart??s.input.value.length),items=det?filterSlashItems(det.query,slashSkillItems(s.app.chatResources?.skills??[])):[]
if(!det||!items.length){s.closeSlash();return}
const prev=s.slashItems[s.slashActive]?.id,i=prev?items.findIndex(x=>x.id===prev):-1
s.slashStart=det.start;s.slashItems=items;s.slashOpen=true;s.slashActive=i>=0?i:0;s.renderSlash();s.slashPanel.hidden=false;s.input.setAttribute("aria-expanded","true")
}
renderSlash(){
const s=this;s.slashPanel.replaceChildren();let lg=""
s.slashItems.forEach((it,i)=>{if(it.group!==lg){lg=it.group;s.slashPanel.append(box("chat-slash-group",lg))}const row=btn(`chat-slash-item${i===s.slashActive?" is-active":""}`,"",()=>{s.slashActive=i;s.selectSlash()});row.append(span("chat-slash-label",it.label),span("chat-slash-desc",it.description));row.dataset.slashIndex=String(i);s.slashPanel.append(row)})
s.slashPanel.append(box("chat-slash-hint","↑↓ 选择 · Tab/Enter 选中 · Esc"))
}
moveSlash(d:number){if(this.slashItems.length){this.slashActive=(this.slashActive+d+this.slashItems.length)%this.slashItems.length;this.renderSlash()}}
closeSlash(){const s=this;if(!s.slashOpen&&s.slashPanel.hidden)return;s.slashOpen=false;s.slashItems=[];s.slashActive=-1;s.slashStart=-1;s.slashPanel.hidden=true;s.slashPanel.replaceChildren();s.input.setAttribute("aria-expanded","false")}
selectSlash(){
const s=this,it=s.slashItems[s.slashActive];if(!it){s.closeSlash();return}
const v=s.input.value,st=s.slashStart<0?v.length:s.slashStart,a=v.slice(0,st),b=v.slice(st+(v.slice(st).match(/^\S*/)?.[0].length||0))
s.closeSlash()
if(it.group==="skill"&&it.skillId){s.input.value=a+b;s.skillIds.has(it.skillId)?s.skillIds.delete(it.skillId):s.skillIds.add(it.skillId);s.resourcesSig="";s.syncParams();s.syncResources();s.input.focus();return}
if(it.group==="console"){const m:Record<string,()=>void>={new:()=>s.resetNewChat(),stop:()=>void s.stop(s.stopBtn),clear:()=>{s.input.value=""}};if(m[it.id]){m[it.id]();s.input.focus();return}}
const ins=it.insertText||"";s.input.value=a+ins+b;s.input.focus()
try{s.input.setSelectionRange(a.length+ins.length,a.length+ins.length)}catch{}
}

loadModels(){void this.app.loadProviderModels(this.providerId).then(()=>this.syncParams()).catch(()=>undefined)}
requestResources(){void this.app.loadChatResources?.(this.providerId||undefined)}
syncResources(){
const s=this,res=s.app.chatResources
if(!res){if(s.resourcesSig==="loading")return;s.resourcesSig="loading";s.resourcesBody.replaceChildren(span("chat-skill-source","正在读取技能与 MCP 清单…"));return}
const sig=`${s.providerId}|${[...s.skillIds].sort().join(",")}|${res.skills.map(k=>k.id).join(",")}|${res.mcpServers.map(m=>m.name).join(",")}`
if(sig===s.resourcesSig)return;s.resourcesSig=sig;s.resourcesBody.replaceChildren()
if(res.skills.length){
s.resourcesBody.append(span("chat-field-label",`技能（${res.skills.length}）`))
for(const sk of res.skills){
const row=el("label","chat-skill"),cb=el("input");cb.type="checkbox";cb.checked=s.skillIds.has(sk.id);cb.dataset.chatSkill=sk.id
cb.onchange=()=>{cb.checked?s.skillIds.add(sk.id):s.skillIds.delete(sk.id);s.resourcesSig="";s.syncParams()}
row.append(cb,span("",sk.name||sk.id),span("chat-skill-source",sk.originLabel||sk.source))
row.title=sk.description||sk.id;s.resourcesBody.append(row)
}}
if(res.mcpServers.length){
s.resourcesBody.append(span("chat-field-label",`MCP 服务（${res.mcpServers.length}，只读）`))
for(const mc of res.mcpServers){s.resourcesBody.append(box("chat-mcp-item",span("",mc.name),span("chat-mcp-meta",`${mc.transport} · ${mc.source}`)))}}
if(!res.skills.length&&!res.mcpServers.length)s.resourcesBody.append(span("chat-skill-source","暂未发现技能或 MCP 服务"))
}

syncBanner(){
const s=this,t=s.task(),ho=isHostOwnedInStandalone(s.app,t),k=t?`${t.id}|${t.status}|${t.resumeMode}|${t.mode}|${t.model}|${t.events.length}`:"new"
if(k===s.bannerKey)return;s.bannerKey=k;s.banner.replaceChildren()
if(!t){s.banner.append(span("chat-badge is-idle","新对话"));s.banner.dataset.resume="none";return}
const m=t.resumeMode;s.banner.dataset.resume=m
s.banner.append(span("chat-badge",m==="native"?"原生":"摘要"),span("chat-banner-meta is-tabular",t.providerName||t.providerId),buildContextBudgetBar(t))
if(ho)s.banner.append(buildHostIsolationBanner())
if(t.status==="cancelled"||isRateLimitTask(t)||t.status==="failed"&&s.snap.features?.taskWatchdog)s.banner.append(buildTaskRecoveryBar(s.app,t))
}
syncApprovals(){
const s=this,it=collectStickyApprovalItems(s.scoped()),wd=s.scoped().filter(t=>t.watchdogPrompt),key=it.map(i=>i.id).join()+wd.map(t=>t.id).join()
if(key===s.approvalKey)return;s.approvalKey=key;s.stickySlot.replaceChildren()
if(it.length)s.stickySlot.append(buildStickyApprovalBar(s.app as unknown as App,it))
for(const t of wd){const b=buildWatchdogPromptBar(s.app as unknown as App,t);if(b)s.stickySlot.append(b)}
}
syncStream(){
const s=this,t=s.task(),atBottom=s.stream.scrollHeight-s.stream.scrollTop-s.stream.clientHeight<30,rst=()=>{s.streamRows=[];s.streamSigs=[];s.streamEmpty=null};let ch=false
if(!t){if(s.streamHeadKey==="empty")return;s.streamTaskId=null;s.streamHeadKey="empty";rst();s.stream.replaceChildren(el("p","chat-empty","选择会话或输入开始"));return}
if(s.streamTaskId!==t.id){s.streamTaskId=t.id;s.streamHeadKey="";rst();s.stream.replaceChildren(this.row(t,t.prompt,"user","用户",t.createdAt));ch=true}
const blocks=buildChatBlocks(t),sigs=blocks.map(b=>b.sig),plan=planStreamUpdate(s.streamSigs,sigs)
if(plan.drop>0||plan.append>0)ch=true
for(let k=0;k<plan.drop;k++){s.streamRows.pop()?.remove();s.streamSigs.pop()}
for(let k=plan.keep;k<sigs.length;k++){const r=s.blockRow(t,blocks[k]);s.stream.append(r);s.streamRows.push(r);s.streamSigs.push(sigs[k])}
if(!blocks.length){if(!s.streamEmpty){s.stream.append(s.streamEmpty=el("p","chat-empty","等待响应…"));ch=true}}else if(s.streamEmpty){s.streamEmpty.remove();s.streamEmpty=null;ch=true}
if(ch&&atBottom)requestAnimationFrame(()=>{s.stream.scrollTop=s.stream.scrollHeight})
}
row(task:TeamTask,text:string,tone:"user"|"assistant",roleText:string,at?:string){
const r=el("article",`chat-msg is-${tone}`),h=box("chat-msg-head",icon(tone==="assistant"?"terminal":"user",13),span("chat-msg-role",roleText));r.append(h,el("p","chat-msg-text",text));return r
}
blockRow(task:TeamTask,b:ChatBlock):HE{
if(b.kind==="user"||b.kind==="assistant"){const r=this.row(task,b.text,b.kind,b.kind==="user"?"用户":(task.providerName||task.providerId||"CLI"));if(b.isResult)r.classList.add("is-result");return r}
if(b.kind==="live")return box("chat-live-status",span("chat-live-dot",""),span("",b.text))
if(b.kind==="tool")return det("chat-capsule",evText(b.event).slice(0,90),b.event.text.trim()||"（空事件）")
if(b.kind==="status-capsule")return det("chat-capsule is-meta",`执行记录（${b.lines.length} 条）`,b.lines.join("\n"))
if(b.kind!=="error")return el("div")
const r=this.row(task,evText(b.event),"user","错误");r.className="chat-msg is-error";const n=cliErrorNote(b.event.cliError,"chat-error-note");if(n)r.append(n);return r
}

syncComposer(){
const s=this,t=s.task(),busy=Boolean(t&&isTaskActive(t)),exp=s.app.sessionExpired===true,ro=s.snap.scheduler?.readOnlyMode===true,ho=isHostOwnedInStandalone(s.app,t),lock=exp||ro||ho
s.input.disabled=exp||ho;s.sendBtn.disabled=lock||busy||s.submitting||!s.providerId;s.sendBtn.textContent=s.submitting?"发送中":"发送"
s.stopBtn.hidden=!busy;s.stopBtn.disabled=lock;s.closeBtn.disabled=lock||!t;s.newChatBtn.disabled=exp||ro
const msg=exp?"会话已过期":ho?"原宿主管理":ro?`只读：${s.snap.scheduler?.readOnlyReason?.trim()||"禁用"}`:""
s.readOnlyBar.hidden=!msg;s.readOnlyBar.textContent=msg;s.sendKeySelect.value=s.sendKeyMode()
}
async closeSession(){const s=this,t=s.task();if(!t||!s.app.closeChatSession)return;try{await s.app.closeChatSession(t.id);s.switchChatSession(null)}catch(e){s.app.notify(String(e),"warn")}}
async stop(b:HB){const t=this.task();if(t)await this.app.confirmCancelTask(t,b)}

async submit(){
const s=this;if(s.submitting||s.app.sessionExpired)return;s.closeSlash();let p=s.input.value.trim();if(!p)return
const t=s.task();if(isHostOwnedInStandalone(s.app,t))return
const mc=/^\/model\s+(\S+)(?:\s+([\s\S]*))?$/.exec(p)
if(mc){s.model=mc[1];s.syncParams();p=(mc[2]||"").trim();if(!p){s.input.value="";return}}
const cwd=s.cwd.trim(),nw=Boolean(t&&t.cwd&&cwd&&cwd!==t.cwd),ov={model:s.model||undefined,reasoningEffort:s.effort||undefined,contextWindow:s.context||undefined,skillIds:[...s.skillIds]}
s.submitting=true;s.syncComposer()
try{
if(t&&!nw){if(!s.app.sendChatTurn)throw Error("sendChatTurn 未接线");await s.app.sendChatTurn(t.id,p,{...ov,model:t.model&&!s.model?"":ov.model,mode:s.mode})}
else{if(!s.app.startChatTurn||!s.providerId)throw Error("请先启用 CLI");if(nw&&t)await s.app.closeChatSession?.(t.id).catch(()=>undefined);await s.app.startChatTurn({providerId:s.providerId,cwd:cwd||t?.cwd||"",mode:s.mode,...ov,prompt:p})}
s.input.value=""
}catch(e){s.app.notify(`发送失败:${e instanceof Error?e.message:e}`,"error")}
finally{s.submitting=false;s.syncComposer()}
}
}

export function renderChat(app:ChatHost,snapshot:TeamSnapshot,container:HTMLElement):ChatViewController{return new ChatViewController(app,snapshot,container)}
