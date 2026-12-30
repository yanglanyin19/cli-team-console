import type{ChatSendKey,ProviderConfig,ProviderModels,TaskEvent,TeamSnapshot,TeamTask}from"../../shared/types.js"
import type{TaskUsageSummary}from"../../shared/usage.js"
import{CONTEXT_WINDOW_LABELS,resolveProviderCapabilities}from"../../shared/capabilities.js"
import{CHECKPOINT_PROMPT}from"../../shared/team-context.js" // [CTC_CHECKPOINT] prompt prefix is shared; zero implicit LLM
import type{App}from"../app.js"
import{el,icon}from"../dom.js"
import{isTaskActive,sessionScope}from"../model.js"
import{buildStickyApprovalBar,collectStickyApprovalItems}from"./flow.js"
import{planStreamUpdate}from"../stream-diff.js"
import{buildHostIsolationBanner,buildTokenHud,cliErrorNote,isHostOwnedInStandalone,isRateLimitTask}from"./shared.js"
import{buildDeliveryVerdictBadge,buildTaskRecoveryBar,buildWatchdogPromptBar,hasCrashRecoveryEvent,type TakeoverPreviewData}from"./task-session.js"
import{detectSlashToken,filterSlashItems,slashSkillItems,type SlashItemView}from"../slash.js"
import{createTeamComposerBar,type TeamComposerBarController,type WorkerOverridePatch}from"./conductor-bar.js"
import{renderSafeMarkdown}from"./markdown.js"

type HS=HTMLSelectElement;type HE=HTMLElement;type HB=HTMLButtonElement;type HI=HTMLInputElement;type Ico=Parameters<typeof icon>[0];type PV=Promise<void>;type PB=Promise<boolean>
export interface ChatSkillItem{id:string;name:string;description:string;source:string;originLabel?:string;providerId?:string}
export interface ChatMcpItem{name:string;transport:string;source:string;snippet:string}
export interface ChatResources{skills:ChatSkillItem[];mcpServers:ChatMcpItem[];workspaceRoots:string[]}
export interface ChatUiState{teamMode:"solo"|"team";teamMeetingMode:"parallel"|"roundtable";selectedWorkerIds:string[];workerOverrides:Record<string,WorkerOverridePatch>;draftText:string;showDelegateTasks:boolean;sessionFilter?:string}
export interface ChatHost{
snapshot:TeamSnapshot|null;isStandalone?:boolean;sessionExpired?:boolean;providers:ProviderConfig[];providerModels:Record<string,ProviderModels>;chatResources?:ChatResources|null;activeChatTaskId?:string|null;chatSendKey?:ChatSendKey
chatState?:ChatUiState;registerPopoverClose?(fn:()=>void):()=>void;closeActivePopover?():void
setChatSendKey?(m:ChatSendKey):void;setActiveChatTask?(t:string|null):void;customAvatarSource(p:string):string|null
loadProviderModels(p?:string,o?:{force?:boolean}):PV;loadChatResources?(p?:string):PV
startChatTurn?(i:{providerId:string;cwd:string;mode:"read"|"edit";model?:string;reasoningEffort?:string;contextWindow?:string;skillIds:string[];prompt:string}):PV;setConductorProvider?(p:string):PV
startTeamMeeting?(i:{topic:string;conductorProviderId:string;workerProviderIds:string[];mode:"parallel"|"roundtable";cwd?:string;workerOverrides?:Record<string,{model?:string;reasoningEffort?:string;contextWindow?:string}>}):PB
sendChatTurn?(t:string,p:string,o?:{model?:string;reasoningEffort?:string;contextWindow?:string;skillIds?:string[];mode?:"read"|"edit";providerId?:string}):PV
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

export type ChatBlock={kind:"user"|"assistant";key:string;sig:string;text:string;at:string;isResult?:boolean}|{kind:"tool-group";key:string;sig:string;groupKey:string;events:TaskEvent[]}|{kind:"error";key:string;sig:string;event:TaskEvent}|{kind:"status-capsule";key:string;sig:string;lines:string[]}|{kind:"live";key:string;sig:string;text:string}|{kind:"divider";key:string;sig:string;text:string}
const CHAT_SAMPLES=["帮我梳理这个项目的目录结构与核心模块","审查当前改动并指出潜在风险与测试缺口","为最近的修改补充单元测试与验证步骤"]
const det=(cls:string,t:string,b:string)=>{const d=el("details",cls);d.append(el("summary","chat-capsule-summary",t),el("pre","chat-capsule-body",b));return d}
const toolSummary=(b:Extract<ChatBlock,{kind:"tool-group"}>)=>`工具调用（${b.events.length} 次） · ${evText(b.events[0]).slice(0,48)}`
const toolList=(b:Extract<ChatBlock,{kind:"tool-group"}>)=>{const w=box("chat-capsule-body chat-tool-list");for(const[e,i]of b.events.map((e,i)=>[e,i]as const)){const s=evText(e).replace(/^工具调用[:：]\s*/,""),m=/^(\S+)\s*([\s\S]*)$/.exec(s),name=(m?.[1]??"工具").slice(0,32),brief=(m?.[2]||s).slice(0,96),d=el("details","chat-tool-item"),sum=el("summary","chat-capsule-summary chat-tool-head");sum.append(span("chat-tool-name",`${i+1}. ${name}`),span("chat-tool-brief",brief));const pre=el("pre","chat-capsule-body chat-tool-detail",evText(e));d.append(sum,pre);w.append(d)}return w}
const eventKind=(e:TaskEvent)=>typeof e.data?.kind==="string"?e.data.kind:""
const NOISE_STATUS=/(?:任务已排队|任务开始执行|任务已启动|已启动|CLI 会话已初始化|会话已初始化|进程已启动|启动 CLI|开始执行|排队中|正在启动|复用\s*ACP\s*热会话)/i
/** Pipeline status noise is mapped to pulse/micro-capsules, never stream text. */
export function isPipelineStatusEvent(e:TaskEvent):boolean{
const kind=eventKind(e)
if(kind==="acp_hot_reused"||kind==="startup_arg_retry"||kind==="param_degraded"||kind==="thread_checkpoint_due"||kind==="provider_switch")return true
if(e.type!=="status"&&e.role!=="system"&&e.type!=="raw")return false
return NOISE_STATUS.test(e.text??"")
}
const lastEventOf=(events:TaskEvent[],...kinds:string[])=>{for(let i=events.length-1;i>=0;i--)if(kinds.includes(eventKind(events[i])))return events[i];return undefined}
export function buildChatBlocks(t:TeamTask):ChatBlock[]{
const B:ChatBlock[]=[],L:string[]=[],tools:TaskEvent[]=[];let cur:{text:string;at:string;seq:number;firstSeq:number}|null=null
const flush=()=>{if(cur){B.push({kind:"assistant",key:`a:${cur.firstSeq}`,sig:`a${cur.seq}:${cur.text.length}`,text:cur.text,at:cur.at});cur=null}}
const flushTools=()=>{if(!tools.length)return;const f=tools[0],l=tools[tools.length-1];let len=0;for(const e of tools)len+=e.text?.length??0;B.push({kind:"tool-group",key:`tg:${f.seq}`,groupKey:`tg:${f.seq}`,sig:`tg${f.seq}:${l.seq}:${tools.length}:${len}`,events:[...tools]});tools.length=0}
for(const e of t.events){
if(e.type==="status"||e.role==="system"||(e.type==="raw"&&e.role!=="assistant"&&e.role!=="user")){
const kind=eventKind(e)
if(kind==="provider_switch"){
const d=e.data??{},toId=String(d.toProviderId??d.providerId??t.providerId??""),name=String(d.toProviderName??d.providerName??(toId===t.providerId?t.providerName:toId)??toId)
const turns=Number.isFinite(Number(d.carriedTurns))?Math.max(0,Math.round(Number(d.carriedTurns))):0
flushTools();flush();B.push({kind:"divider",key:`d:${e.seq}`,sig:`d${e.seq}:${toId}:${turns}`,text:`已原地切换至 ${name||toId||"CLI"} · 自动衔接前文 ${turns} 轮对话`});continue
}
if(isPipelineStatusEvent(e))continue
const l=evText(e);if(l&&L.at(-1)!==l)L.push(l);continue
}
if(e.type==="tool"){flush();tools.push(e);continue}
if(e.type==="error"){flushTools();flush();B.push({kind:"error",key:`e:${e.seq}`,sig:`e${e.seq}:${e.text.length}`,event:e});continue}
if(e.type==="message"){const x=e.text.trim();if(e.role==="user"){flushTools();flush();B.push({kind:"user",key:`u:${e.seq}`,sig:`u${e.seq}:${(x||"（空消息）").length}`,text:x||"（空消息）",at:e.at})}else if(e.role==="assistant"){flushTools();if(x)cur={text:cur?`${cur.text}\n${x}`:x,at:e.at,seq:e.seq,firstSeq:cur?cur.firstSeq:e.seq}}continue}
if(e.type==="result"){flushTools();const r=e.text.trim();if(cur){const a=cur.text.replace(/\s+/g," ").trim(),n=r.replace(/\s+/g," ").trim();flush();if(!n||a===n||a.includes(n))continue}if(r)B.push({kind:"assistant",key:`a:${e.seq}`,sig:`r${e.seq}:${r.length}`,text:r,at:e.at,isResult:true})}
}
flushTools();flush();if(L.length){const l=L.at(-1)!,n=L.length;if(isTaskActive(t))B.push({kind:"live",key:"l",sig:`l${n}:${l}`,text:l});B.push({kind:"status-capsule",key:"s",sig:`s${n}:${l}`,lines:L})}
return B
}

const HOT_CAPSULE_MS=600

export class ChatViewController{
app:ChatHost;snap:TeamSnapshot;root:HE
currentTitle!:HE;providerSelect!:HS;modeSelect!:HS;cwdSelect!:HS;modelSelect!:HS;effortSelect!:HS;contextSelect!:HS;sendKeySelect!:HS
cwdInput!:HI;cwdCarry!:HI
cwdBanner!:HE;envGuardBanner!:HE;providerHint!:HE;effortWrap!:HE;contextWrap!:HE;nextHint!:HE;resourcesBody!:HE;banner!:HE;readOnlyBar!:HE
stickySlot!:HE;stream!:HE;paramChips!:HE;paramBar!:HE;morePanel!:HE;editConfirmBanner!:HE;resourcesDetails!:HTMLDetailsElement
pulseSlot!:HE;pulseFlash!:HE;pulseStatic!:HE;checkpointBanner!:HE;checkpointBtn!:HB;modeToggle!:HE;teamBar!:TeamComposerBarController;modeBtns!:Record<"solo"|"team",HB>
newChatBtn!:HB;sendBtn!:HB;stopBtn!:HB;closeBtn!:HB;moreBtn!:HB;input!:HTMLTextAreaElement;slashPanel!:HE
slashItems:SlashItemView[]=[];slashActive=-1;slashOpen=false;slashStart=-1
moreOpen=false;onceEditAllowed=false;sessionEditAllowed=false;pendingSendKey:ChatSendKey|null=null
providerId="";mode:"read"|"edit"="read";cwd="";cwdTouched=false;cwdCustom=false;hostCwd="";carrySummary=false;model="";effort="";context=""
skillIds=new Set<string>();selectedTaskId:string|null=null;syncedTaskKey=""
streamTaskId:string|null=null;streamHeadKey="";streamRows:HE[]=[];streamSigs:string[]=[];streamKeys:string[]=[]
streamEmpty:HE|null=null;bannerKey="";approvalKey="";resourcesSig=""
paramChipsSig="";submitting=false
blocksTaskId="";blocksSig="";blocks:ChatBlock[]=[];nearBottom=true;scrollRaf=0;streamObs:ResizeObserver|null=null
pulseFlashKey="";pulseFlashTimer=0;pulseStaticKey="";checkpointBusy=false;checkpointAck=new Map<string,{attempt:number;seq:number}>()
teamMode:"solo"|"team"="solo";openToolGroups=new Set<string>();popoverUnreg?:()=>void

constructor(app:ChatHost,snapshot:TeamSnapshot,container:HE){this.app=app;const cs=app.chatState;if(cs)this.teamMode=cs.teamMode;this.snap=snapshot;this.selectedTaskId=typeof app.activeChatTaskId==="string"?app.activeChatTaskId:null;this.root=el("section","chat-view");this.root.dataset.layout="adaptive";this.root.dataset.chatMode=this.teamMode;this.build();container.append(this.root);this.popoverUnreg=app.registerPopoverClose?.(()=>this.closeLocalPopovers());this.patch(snapshot)}
patch(snapshot:TeamSnapshot){const s=this;s.snap=snapshot;const inc=s.app.activeChatTaskId,has=(id:string|null)=>id&&snapshot.tasks.some(t=>t.id===id);if(inc!==undefined)s.selectedTaskId=has(inc)?inc:null;else if(!has(s.selectedTaskId))s.selectedTaskId=null;s.syncSelected();s.syncSessions();s.syncCli();s.syncCwd();s.syncParams();s.syncTeamBar();s.syncResources();s.syncBanner();s.syncApprovals();s.syncPulse();s.syncCheckpoint();s.syncStream();s.syncComposer()}
task(){return this.selectedTaskId?this.snap.tasks.find(t=>t.id===this.selectedTaskId):undefined}
scoped(){return sessionScope(this.snap).tasks}
sendKeyMode():ChatSendKey{return this.snap.config.chatSendKey??this.app.chatSendKey??"enter"}
switchChatSession(nextId:string|null){this.selectedTaskId=nextId;this.syncedTaskKey="";this.closeSlash();this.app.setActiveChatTask?.(nextId);this.patch(this.snap)}

build(){
const s=this,B="btn btn-quiet btn-small",p=()=>s.syncParams()
s.currentTitle=span("chat-chip chat-current-title","新对话");s.currentTitle.dataset.chatCurrentTitle=""
s.newChatBtn=btn(B,"新对话",()=>s.resetNewChat(),"plus");s.closeBtn=btn("btn btn-danger-quiet btn-small","关闭",()=>void s.closeSession(),"close")
s.providerSelect=sel("chat-provider","CLI",v=>s.onSwitchProvider(v));s.modeSelect=sel("chat-mode","模式",()=>s.onModeSelectChange())
s.cwdSelect=sel("chat-cwd-root","目录",v=>{s.cwdTouched=true;s.cwdCustom=!v;if(v){s.cwd=v;s.cwdInput.value=v}s.syncCwd();if(!v)s.cwdInput.focus()});s.cwdInput=el("input","input input-compact chat-cwd-input");s.cwdInput.placeholder="输入项目目录路径…";s.cwdInput.setAttribute("aria-label","自定义工作目录路径");s.cwdInput.oninput=()=>{s.cwdTouched=true;s.cwdCustom=true;s.cwd=s.cwdInput.value;s.syncCwd()}
s.modelSelect=sel("chat-model","模型",v=>{s.model=v;p()});s.contextSelect=sel("chat-context","窗口",v=>{s.context=v;p()});s.effortSelect=sel("","强度",v=>{s.effort=v;p()})
s.contextWrap=fld("上下文",s.contextSelect);s.effortWrap=fld("强度",s.effortSelect)
s.moreBtn=btn(B,"更多",()=>{if(s.moreOpen)s.closeMore();else s.openMore()});s.moreBtn.dataset.chatMoreToggle="";s.moreBtn.setAttribute("aria-expanded","false")
s.paramChips=box("chat-active-chips");s.paramChips.dataset.chatActiveChips=""
s.morePanel=hidBox("chat-more-panel");s.nextHint=hidBox("chat-next-hint")
// delegate visibility is controlled by the sidebar checkbox


s.resourcesBody=box("chat-resources-body");s.resourcesDetails=el("details","chat-resources-drawer");s.morePanel.append(s.effortWrap,s.resourcesBody)
s.editConfirmBanner=hidBox("chat-edit-confirm","editConfirmBanner");s.cwdBanner=hidBox("chat-cwd-banner");s.envGuardBanner=hidBox("chat-cwd-banner");s.cwdCarry=el("input")
s.providerHint=hidBox("chat-provider-hint");s.readOnlyBar=hidBox("chat-readonly-bar","readonlyBar");s.banner=box("chat-session-banner");s.banner.dataset.sessionBanner=""
s.stickySlot=box("chat-sticky-slot");s.stream=box("chat-stream")
s.stream.addEventListener("scroll",()=>{s.captureNearBottom()},{passive:true})
if(typeof ResizeObserver!=="undefined"){try{s.streamObs=new ResizeObserver(()=>{if(s.stream.isConnected)s.captureNearBottom()});s.streamObs.observe(s.stream)}catch{}}
s.slashPanel=hidBox("chat-slash-panel");s.slashPanel.id="chat-slash-panel"
s.input=el("textarea","input textarea chat-input");s.input.dataset.chatInput="";s.input.rows=2;s.input.spellcheck=false;s.input.placeholder=s.teamMode==="team"?"输入团队会议议题…":"输入消息";s.input.value=s.app.chatState?.draftText??"";s.input.setAttribute("aria-expanded","false");s.input.oninput=()=>{s.syncDraft();s.updateSlash()};s.input.onkeydown=e=>s.onKey(e)
s.sendBtn=btn("btn btn-primary btn-small","发送",()=>void s.submit(),"send");s.stopBtn=btn("btn btn-danger-quiet btn-small","停止",()=>void s.stop(s.stopBtn));s.stopBtn.hidden=true
s.sendKeySelect=sel("","发送键",v=>{s.app.setChatSendKey?.(v as ChatSendKey)});s.sendKeySelect.dataset.chatSendKey="";s.sendKeySelect.append(new Option("Enter","enter"),new Option("Ctrl+Enter","mod-enter"))
const cs=s.app.chatState
s.teamBar=createTeamComposerBar({
onConductorChange:p=>{void s.app.setConductorProvider?.(p)},
onOpenPopover:()=>s.exclusivePopovers(),
initialMode:cs?.teamMeetingMode,initialSelectedWorkerIds:cs?.selectedWorkerIds,initialWorkerOverrides:cs?.workerOverrides,
onStateChange:st=>{if(s.app.chatState){s.app.chatState.teamMeetingMode=st.mode;s.app.chatState.selectedWorkerIds=[...st.selectedWorkerIds];s.app.chatState.workerOverrides={...st.workerOverrides}}},
})
s.teamBar.root.hidden=s.teamMode!=="team"
s.modeToggle=box("chat-action-row");s.modeToggle.setAttribute("role","group");s.modeToggle.setAttribute("aria-label","单聊或团队模式");s.modeBtns={} as Record<"solo"|"team",HB>
for(const [k,label] of [["solo","单聊"],["team","团队"]] as const){const on=k===s.teamMode,b=btn(`chat-param-chip chat-mode-btn${on?" is-active is-overridden":""}`,label,()=>s.setChatMode(k));b.dataset.chatModeToggle=k;b.setAttribute("aria-pressed",String(on));s.modeBtns[k]=b;s.modeToggle.append(b)}
s.pulseSlot=box("chat-active-chips chat-pulse-capsules");s.pulseSlot.dataset.chatPulseCapsules="";s.pulseSlot.setAttribute("aria-live","polite")
s.pulseFlash=span("chat-chip chat-pulse-capsule is-flash","");s.pulseFlash.dataset.pulseCapsule="acp_hot_reused";s.pulseFlash.hidden=true
s.pulseStatic=span("chat-chip chat-pulse-capsule is-warn","");s.pulseStatic.hidden=true
s.pulseSlot.append(s.pulseFlash,s.pulseStatic)
s.checkpointBanner=box("chat-cwd-banner checkpoint-banner");s.checkpointBanner.dataset.checkpointBanner="";s.checkpointBanner.hidden=true
s.checkpointBtn=btn("btn btn-primary btn-small","生成检查点摘要",()=>void s.runCheckpoint(),"sparkle");s.checkpointBtn.dataset.checkpointAction=""
s.checkpointBanner.append(s.checkpointBtn)
const chips=box("chat-chip-bar",box("chat-chip",fld("CLI",s.providerSelect)),box("chat-chip",fld("模式",s.modeSelect)),box("chat-chip is-cwd",fld("目录",s.cwdSelect),s.cwdInput));chips.dataset.chatChips=""
const pb=box("chat-param-bar",box("chat-chip is-model-context",fld("模型",s.modelSelect),s.contextWrap),s.paramChips);pb.dataset.chatParams="";s.paramBar=pb
s.root.append(box("chat-toolbar",s.currentTitle,s.newChatBtn,s.closeBtn,chips,s.moreBtn),pb,s.editConfirmBanner,s.morePanel,s.providerHint,s.cwdBanner,s.readOnlyBar,s.banner,s.pulseSlot,s.checkpointBanner,s.stickySlot,s.stream,box("chat-composer",s.teamBar.root,s.slashPanel,s.input,box("chat-actions",s.modeToggle,box("chat-action-row",s.sendBtn,s.stopBtn,s.sendKeySelect))))
}

captureNearBottom(){const st=this.stream;this.nearBottom=st.scrollHeight-st.scrollTop-st.clientHeight<30}
scheduleScroll(){if(this.nearBottom&&!this.scrollRaf&&typeof requestAnimationFrame==="function")this.scrollRaf=requestAnimationFrame(()=>{this.scrollRaf=0;if(this.nearBottom)this.stream.scrollTop=this.stream.scrollHeight})}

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
syncSelected(){const s=this,t=s.task();if(!t){s.syncedTaskKey="";if(!s.providerId)s.providerId=s.app.providers.find(p=>p.enabled)?.id??"";return}if(s.syncedTaskKey===t.id)return;s.syncedTaskKey=t.id;s.cwdCustom=false;s.providerId=t.providerId||s.providerId;s.mode=t.mode;s.cwd=t.cwd||s.cwd;s.model=t.model||"";s.effort=t.reasoningEffort??"";s.context=t.contextWindow??"";s.loadModels()}
syncSessions(){const s=this,t=s.task(),title=t?t.title:"新对话";if(s.currentTitle.textContent!==title)s.currentTitle.textContent=title;s.currentTitle.title=t?`${t.title} · ${t.providerName||t.providerId}`:title;s.currentTitle.dataset.taskId=t?.id??""}
syncCli(){const s=this,en=s.app.providers.filter(p=>p.enabled),h=s.snap.health;if(!en.some(p=>p.id===s.providerId))s.providerId=en[0]?.id??"";sync(s.providerSelect,en.map(p=>[p.id,`${p.name||p.id}${h[p.id]?.retestPending?" · 待复测":""}`]),s.providerId,!en.length);sync(s.modeSelect,[["read","只读"],["edit","可写"]],s.mode);s.providerHint.hidden=en.length>0}
syncCwd(){
const s=this,seen=new Set<string>(),roots:string[]=[]
const push=(r?:string)=>{const v=(r??"").trim();if(!v)return;const k=v.toLowerCase();if(!seen.has(k)){seen.add(k);roots.push(v)}}
for(const r of s.app.chatResources?.workspaceRoots??[])push(r)
for(const r of s.snap.workspaceRoots??[])push(r)
if(!roots.length){for(let i=s.snap.tasks.length-1;i>=0;i--)push(s.snap.tasks[i].cwd)}
if(!s.cwd&&!s.cwdTouched&&roots.length)s.cwd=roots[0]
const custom=s.cwdCustom||!roots.includes(s.cwd);sync(s.cwdSelect,[["","自定义…"],...roots.map(r=>[r,r] as Opt)],custom?"":s.cwd);s.cwdInput.hidden=!custom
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
syncDraft(){if(this.app.chatState)this.app.chatState.draftText=this.input.value}
closeMore(){const s=this;if(!s.moreOpen&&s.morePanel.hidden)return;s.moreOpen=false;s.morePanel.hidden=true;s.moreBtn.classList.remove("is-active");s.moreBtn.setAttribute("aria-expanded","false")}
closeLocalPopovers(){this.closeMore();this.closeSlash();this.teamBar?.closePopovers()}
exclusivePopovers(){this.app.closeActivePopover?.();this.closeLocalPopovers()}
openMore(){const s=this;s.exclusivePopovers();s.moreOpen=true;s.morePanel.hidden=false;s.moreBtn.classList.add("is-active");s.moreBtn.setAttribute("aria-expanded","true");s.requestResources()}
resetNewChat(){this.skillIds.clear();this.cwdCustom=false;this.switchChatSession(null)}

updateSlash(){
const s=this,det=detectSlashToken(s.input.value,s.input.selectionStart??s.input.value.length),items=det?filterSlashItems(det.query,slashSkillItems(s.app.chatResources?.skills??[])):[]
if(!det||!items.length){s.closeSlash();return}
const prev=s.slashItems[s.slashActive]?.id,i=prev?items.findIndex(x=>x.id===prev):-1
if(!s.slashOpen)s.exclusivePopovers()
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
if(it.group==="skill"&&it.skillId){s.input.value=a+b;s.syncDraft();s.skillIds.has(it.skillId)?s.skillIds.delete(it.skillId):s.skillIds.add(it.skillId);s.resourcesSig="";s.syncParams();s.syncResources();s.input.focus();return}
if(it.group==="console"){const m:Record<string,()=>void>={new:()=>s.resetNewChat(),stop:()=>void s.stop(s.stopBtn),clear:()=>{s.input.value="";s.syncDraft()}};if(m[it.id]){m[it.id]();s.input.focus();return}}
const ins=it.insertText||"";s.input.value=a+ins+b;s.syncDraft();s.input.focus()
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
const vd=buildDeliveryVerdictBadge(t);if(vd)s.banner.append(vd)
if(s.snap.health[t.providerId]?.retestPending){const rp=span("retest-pending-pill","待复测");rp.dataset.retestPending=t.providerId;rp.title="该 CLI 健康信息待复测，仍可正常选择使用";s.banner.append(rp)}
if(ho)s.banner.append(buildHostIsolationBanner())
if(hasCrashRecoveryEvent(t)||t.status==="cancelled"||isRateLimitTask(t)||t.status==="failed"&&s.snap.features?.taskWatchdog)s.banner.append(buildTaskRecoveryBar(s.app,t))
}
syncApprovals(){
const s=this,it=collectStickyApprovalItems(s.scoped()),wd=s.scoped().filter(t=>t.watchdogPrompt),key=it.map(i=>i.id).join()+wd.map(t=>t.id).join()
if(key===s.approvalKey)return;s.approvalKey=key;s.stickySlot.replaceChildren()
if(it.length)s.stickySlot.append(buildStickyApprovalBar(s.app as unknown as App,it))
for(const t of wd){const b=buildWatchdogPromptBar(s.app as unknown as App,t);if(b)s.stickySlot.append(b)}
}
syncPulse(){
const s=this,t=s.task(),active=Boolean(t&&isTaskActive(t))
s.root.dataset.pulse=active?"running":"idle"
const ev=t?.events??[],retry=lastEventOf(ev,"startup_arg_retry","param_degraded"),hot=lastEventOf(ev,"acp_hot_reused")
const degraded=Boolean(t?.degradedParams?.length||retry)
const staticKey=t?`${t.id}|${degraded?1:0}|${retry?.seq??0}|${t.degradedParams?.length??0}`:""
if(staticKey!==s.pulseStaticKey){s.pulseStaticKey=staticKey;s.pulseStatic.hidden=!degraded;if(degraded){const kind=retry?eventKind(retry):"",isAgyNoServer=retry?.data?.retryKind==="agy_empty_exit1";s.pulseStatic.dataset.pulseCapsule=kind==="startup_arg_retry"?"startup_arg_retry":"degradedParams";s.pulseStatic.textContent=isAgyNoServer?"已附加 --no-server 重试":kind==="startup_arg_retry"?"启动参数已降级":"可选参数已降级"}}
const hotKey=t&&hot?`${t.id}:${hot.seq}`:""
if(hotKey&&hotKey!==s.pulseFlashKey){s.pulseFlashKey=hotKey;clearTimeout(s.pulseFlashTimer);s.pulseFlash.hidden=false;s.pulseFlash.textContent="ACP 热会话已复用";s.pulseFlashTimer=setTimeout(()=>{s.pulseFlash.hidden=true},HOT_CAPSULE_MS) as unknown as number}
else if(!hotKey&&s.pulseFlashKey){s.pulseFlashKey="";clearTimeout(s.pulseFlashTimer);s.pulseFlash.hidden=true}
}
syncCheckpoint(){
const s=this,t=s.task()
if(!t){s.checkpointBanner.hidden=true;return}
let dueSeq=0;for(const e of t.events)if(eventKind(e)==="thread_checkpoint_due"&&e.seq>dueSeq)dueSeq=e.seq
const ack=s.checkpointAck.get(t.id),sameAttempt=Boolean(ack&&ack.attempt===(t.attempt??1))
const due=dueSeq>0?!sameAttempt||dueSeq>(ack?.seq??0):Boolean(t.checkpointDue)&&!sameAttempt
s.checkpointBanner.hidden=!due
}
async runCheckpoint(){
const s=this,t=s.task();if(!t||s.checkpointBusy)return
const send=s.app.sendChatTurn
if(!send){s.app.notify("不支持检查点摘要","warn");return}
s.checkpointBusy=true;s.checkpointBtn.disabled=true
try{await send.call(s.app,t.id,CHECKPOINT_PROMPT);let dueSeq=0;for(const e of t.events)if(eventKind(e)==="thread_checkpoint_due")dueSeq=Math.max(dueSeq,e.seq);s.checkpointAck.set(t.id,{attempt:t.attempt??1,seq:Math.max(dueSeq,t.events.at(-1)?.seq??0)});s.checkpointBanner.hidden=true}catch(e){s.app.notify(`摘要失败：${e instanceof Error?e.message:e}`,"error")}finally{s.checkpointBusy=false;s.checkpointBtn.disabled=false}
}
emptyNode(title:string):HE{
const s=this,w=box("chat-empty",el("p","chat-empty-title",title)),row=box("chat-empty-samples")
for(const p of CHAT_SAMPLES){const b=btn("chat-sample-chip",p,()=>{s.input.value=p;s.syncDraft();s.closeSlash();s.input.focus()});b.dataset.chatPromptSample=p;row.append(b)}
w.append(row);return w
}
syncStream(){
const s=this,t=s.task()
if(!t){if(s.streamHeadKey==="empty")return;s.streamTaskId=null;s.streamHeadKey="empty";s.blocksTaskId="";s.blocksSig="";s.streamRows=[];s.streamSigs=[];s.streamKeys=[];s.streamEmpty=null;s.stream.replaceChildren(s.emptyNode("选择会话，或直接输入开始对话"));return}
if(s.streamTaskId!==t.id){s.streamTaskId=t.id;s.streamHeadKey="";s.blocksTaskId="";s.blocksSig="";s.streamRows=[];s.streamSigs=[];s.streamKeys=[];s.streamEmpty=null;s.stream.replaceChildren(this.row(t,t.prompt,"user","用户",t.createdAt))}
const last=t.events.at(-1),sig=`${t.id}|${t.events.length}|${last?.seq??0}|${last?.type??""}|${last?.text?.length??0}|${t.status}|${t.result?.length??0}|${t.error??""}`
if(s.blocksTaskId===t.id&&s.blocksSig===sig)return
s.blocksTaskId=t.id;s.blocksSig=sig;s.blocks=buildChatBlocks(t)
const blocks=s.blocks,sigs=blocks.map(b=>b.sig),keys=blocks.map(b=>b.key),plan=planStreamUpdate(s.streamSigs,sigs)
const tailIdx=sigs.length-1,inPlace=tailIdx>=0&&plan.keep===tailIdx&&s.streamSigs.length===sigs.length&&s.streamRows.length===sigs.length&&s.streamKeys[tailIdx]===keys[tailIdx]&&s.updateBlockRow(s.streamRows[tailIdx],blocks[tailIdx])
let ch=plan.drop>0||plan.append>0
if(inPlace){s.streamSigs[tailIdx]=sigs[tailIdx];s.streamKeys[tailIdx]=keys[tailIdx];ch=true}else{
for(let k=0;k<plan.drop;k++){s.streamRows.pop()?.remove();s.streamSigs.pop();s.streamKeys.pop()}
for(let k=plan.keep;k<sigs.length;k++){const r=s.blockRow(t,blocks[k]);s.stream.append(r);s.streamRows.push(r);s.streamSigs.push(sigs[k]);s.streamKeys.push(keys[k])}
}
if(!blocks.length){if(!s.streamEmpty){s.stream.append(s.streamEmpty=s.emptyNode("等待响应，或试试以下指令"));ch=true}}else if(s.streamEmpty){s.streamEmpty.remove();s.streamEmpty=null;ch=true}
if(ch)s.scheduleScroll()
}
row(task:TeamTask,text:string,tone:"user"|"assistant",roleText:string,at?:string){
const r=el("article",`chat-msg is-${tone}`),h=box("chat-msg-head",icon(tone==="assistant"?"terminal":"user",13),span("chat-msg-role",roleText))
if(tone==="assistant"&&task.executionReceipt){
const rc=task.executionReceipt,parts=[rc.effectiveModel||"默认",rc.transport.toUpperCase(),rc.resumeMode]
if(rc.sessionDrifted)parts.push("ID漂移")
else if(rc.fallbackReason)parts.push("已回退")
const b=el("span",`chat-receipt-badge${rc.sessionDrifted||rc.fallbackReason?" is-warn":""}`,parts.join(" · "))
b.dataset.executionReceipt="";b.title=rc.fallbackReason||rc.degradedReasons?.join("；")||"服务端权威执行回执"
h.append(b)
}
if(tone==="assistant"){if(!isTaskActive(task))r.classList.add("is-settled");const body=el("div","chat-msg-text");body.append(renderSafeMarkdown(text,(m,t)=>this.app.notify(m,t)));r.append(h,body)}
else r.append(h,el("p","chat-msg-text",text))
return r
}
blockRow(task:TeamTask,b:ChatBlock):HE{
if(b.kind==="user"||b.kind==="assistant"){const r=this.row(task,b.text,b.kind,b.kind==="user"?"用户":(task.providerName||task.providerId||"CLI"));if(b.isResult)r.classList.add("is-result");return r}
if(b.kind==="divider"){const d=el("div","turn-divider");d.setAttribute("role","separator");d.dataset.turnDivider="";d.textContent=b.text;return d}
if(b.kind==="live")return box("chat-live-status",span("chat-live-dot",""),span("",b.text))
if(b.kind==="tool-group"){
const d=el("details","chat-capsule chat-tool-group");d.dataset.toolGroupKey=b.groupKey;d.open=this.openToolGroups.has(b.groupKey)
d.addEventListener("toggle",()=>{if(d.open)this.openToolGroups.add(b.groupKey);else this.openToolGroups.delete(b.groupKey)})
d.append(el("summary","chat-capsule-summary",toolSummary(b)),toolList(b));return d
}
if(b.kind==="status-capsule")return det("chat-capsule is-meta",`执行记录（${b.lines.length} 条）`,b.lines.join("\n"))
if(b.kind!=="error")return el("div")
const r=this.row(task,evText(b.event),"user","错误");r.className="chat-msg is-error";const n=cliErrorNote(b.event.cliError,"chat-error-note");if(n)r.append(n);return r
}
updateBlockRow(row:HE,b:ChatBlock):boolean{
if(b.kind==="assistant"){const body=row.querySelector<HE>(".chat-msg-text");if(!body)return false;body.replaceChildren(renderSafeMarkdown(b.text,(m,t)=>this.app.notify(m,t)));return true}
if(b.kind==="tool-group"){const summary=row.querySelector<HE>("summary"),body=row.querySelector<HE>(".chat-tool-list");if(!summary||!body)return false;summary.textContent=toolSummary(b);body.replaceWith(toolList(b));return true}
if(b.kind==="live"){const t=row.lastElementChild;if(!t)return false;t.textContent=b.text;return true}
if(b.kind==="status-capsule"){const summary=row.querySelector<HE>("summary"),body=row.querySelector<HE>(".chat-capsule-body");if(!summary||!body)return false;summary.textContent=`执行记录（${b.lines.length} 条）`;body.textContent=b.lines.join("\n");return true}
return false
}

setChatMode(mode:"solo"|"team"){
const s=this;if(s.teamMode===mode)return;s.teamMode=mode;s.root.dataset.chatMode=mode;if(s.app.chatState)s.app.chatState.teamMode=mode
for(const k of ["solo","team"] as const){const b=s.modeBtns[k];if(!b)continue;b.classList.toggle("is-active",k===mode);b.classList.toggle("is-overridden",k===mode);b.setAttribute("aria-pressed",String(k===mode))}
s.input.placeholder=mode==="team"?"输入团队会议议题…":"输入消息"
s.syncTeamBar();s.syncComposer()
}
syncTeamBar(){const s=this;if(!s.teamBar)return;s.teamBar.root.hidden=s.teamMode!=="team";if(s.teamMode==="team")s.teamBar.sync(s.snap,s.app.providerModels??{})}

syncComposer(){
const s=this,t=s.task(),busy=Boolean(t&&isTaskActive(t)),exp=s.app.sessionExpired===true,ro=s.snap.scheduler?.readOnlyMode===true,ho=isHostOwnedInStandalone(s.app,t),lock=exp||ro||ho
const team=s.teamMode==="team";s.paramBar.hidden=team;s.teamBar.root.hidden=!team;if(team)s.teamBar.sync(s.snap,s.app.providerModels??{})
s.input.disabled=exp||ho;s.sendBtn.disabled=lock||busy||s.submitting||!s.providerId||(team&&!s.teamBar.selectedWorkerIds().length);s.sendBtn.textContent=s.submitting?(team?"发起中":"发送中"):(team&&!lock&&!busy?"发起会议":"发送")
s.stopBtn.hidden=!busy;s.stopBtn.disabled=lock;s.closeBtn.disabled=lock||!t;s.newChatBtn.disabled=exp||ro
const msg=exp?"会话已过期":ho?"原宿主管理":ro?`只读：${s.snap.scheduler?.readOnlyReason?.trim()||"禁用"}`:""
s.readOnlyBar.hidden=!msg;s.readOnlyBar.textContent=msg;s.sendKeySelect.value=s.sendKeyMode()
}
async closeSession(){const s=this,t=s.task();if(!t||!s.app.closeChatSession)return;try{await s.app.closeChatSession(t.id);s.switchChatSession(null)}catch(e){s.app.notify(String(e),"warn")}}
async stop(b:HB){const t=this.task();if(t)await this.app.confirmCancelTask(t,b)}

async submit(){
const s=this;if(s.submitting||s.app.sessionExpired)return;s.closeSlash();let p=s.input.value.trim();if(!p)return
const t=s.task();if(isHostOwnedInStandalone(s.app,t))return
if(s.teamMode==="team"){
if(!s.app.startTeamMeeting){s.app.notify("不支持团队会议","warn");return}
const workers=s.teamBar.selectedWorkerIds();if(!workers.length){s.app.notify("请至少勾选 1 个参会 CLI","warn");return}
const cwd=(s.cwd||t?.cwd||"").trim()||undefined
s.submitting=true;s.syncComposer()
const workerOverrides=s.teamBar.getWorkerOverrides(),conductor=s.teamBar.getConductorId()||s.snap.config.conductorProviderId||s.providerId||workers[0]
try{const ok=await s.app.startTeamMeeting({topic:p,conductorProviderId:conductor,workerProviderIds:workers,mode:s.teamBar.getMode(),cwd,...(Object.keys(workerOverrides).length>0?{workerOverrides}:{})});if(ok){s.input.value="";s.syncDraft()}}catch(e){s.app.notify(`会议失败：${e instanceof Error?e.message:e}`,"error")}finally{s.submitting=false;s.syncComposer()}
return
}
const mc=/^\/model\s+(\S+)(?:\s+([\s\S]*))?$/.exec(p)
if(mc){s.model=mc[1];s.syncParams();p=(mc[2]||"").trim();if(!p){s.input.value="";s.syncDraft();return}}
const cwd=s.cwd.trim(),nw=Boolean(t&&t.cwd&&cwd&&cwd!==t.cwd),switching=Boolean(t&&s.providerId&&s.providerId!==t.providerId)
const ov={model:s.model||undefined,reasoningEffort:s.effort||undefined,contextWindow:s.context||undefined,skillIds:[...s.skillIds]}
s.submitting=true;s.syncComposer()
try{
if(t&&!nw){if(!s.app.sendChatTurn)throw Error("sendChatTurn 未接线");await s.app.sendChatTurn(t.id,p,{...ov,...(switching?{providerId:s.providerId,model:s.model||""}:{model:t.model&&!s.model?"":ov.model}),mode:s.mode})}
else{if(!s.app.startChatTurn||!s.providerId)throw Error("请先启用 CLI");if(nw&&t)await s.app.closeChatSession?.(t.id).catch(()=>undefined);await s.app.startChatTurn({providerId:s.providerId,cwd:cwd||t?.cwd||"",mode:s.mode,...ov,prompt:p})}
s.input.value="";s.syncDraft()
}catch(e){s.app.notify(`发送失败:${e instanceof Error?e.message:e}`,"error")}
finally{s.submitting=false;s.syncComposer()}
}
}

export function renderChat(app:ChatHost,snapshot:TeamSnapshot,container:HTMLElement):ChatViewController{return new ChatViewController(app,snapshot,container)}
