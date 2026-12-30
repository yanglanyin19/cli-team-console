import type { ChatSendKey, ProviderHealth, ProviderModels, TeamConfig, TeamSnapshot, TeamTask, ThemePreset } from "../shared/types.js"
import { normalizeViewport } from "../shared/flow-canvas.js"
import { HostBridge, configFailureLabel, errorIsTimeout, errorText, extractCallToolError, unwrapStructured, type ConnectionState, type HostContext } from "./bridge.js"
import { copyText as copyToClipboard, el, fmtTime, icon, iconButton, isRecord, asString, type IconName } from "./dom.js"
import { DEFAULT_UI_FEATURES, DataError, applySnapshotDelta, normalizeSnapshot, isTaskActive, providerList, providerModelsFromToolResult, sessionScope, snapshotFromToolResult, summaryCounts, taskDetailFromToolResult } from "./model.js"
import { renderFlow, createFlowDrawer, type FlowCanvasController, type FlowDrawerController } from "./components/flow.js"
import { renderChat, type ChatHost, type ChatMcpItem, type ChatResources, type ChatSkillItem, type ChatViewController } from "./components/chat.js"
import { renderSettings } from "./components/settings.js"
import { buildWatchdogPromptBar, renderTaskSession, type TakeoverPreviewData } from "./components/task-session.js"
import { confirmAction } from "./components/confirm.js"
import { bindCommandPaletteShortcut, type CommandItem } from "./components/command-palette.js"
import { applyTheme, isLightTheme, THEME_OPTIONS } from "./theme.js"
import { startOpticalGuard, stopOpticalGuard, lockManualMaterial, getEffectiveMaterialOverride, type OpticalGuardState } from "./optical-guard.js"

type Tone="success"|"warn"|"error"|"info";type AppView="flow"|"chat";type AS="idle"|"dirty"|"saving"|"saved"|"error";type WO=Record<string,{model?:string;reasoningEffort?:string;contextWindow?:string}>
type Obj=Record<string,unknown>;type Snap=TeamSnapshot;type Task=TeamTask;type SN=string|null;type NN=number|null;type TK="pTm"|"evTm"|"aTm"|"anTm";type Kid=Node|string|number|false|null|undefined|Obj
type MOpts={model?:string;reasoningEffort?:string;contextWindow?:string;skillIds?:string[];mode?:"read"|"edit";providerId?:string}
type TurnIn={providerId:string;cwd:string;mode:"read"|"edit";model?:string;reasoningEffort?:string;contextWindow?:string;skillIds:string[];prompt:string}
type BatchIn={items:Array<{taskId:string;approvalId:string;command?:string}>;decision:"allow"|"deny";batchDigest:string;note?:string}
const PR=new Set(["checked","disabled","hidden","tabIndex","rows","value"])
function h<K extends keyof HTMLElementTagNameMap>(tag:K,cls:string,...xs:Kid[]):HTMLElementTagNameMap[K]{const n=document.createElement(tag);if(cls)n.className=cls;for(const x of xs){if(x===null||x===undefined||x===false)continue;if(typeof x==="object"&&!(x instanceof Node)){for(const k in x){const v=(x as Obj)[k];if(v===undefined||v===null||v===false)continue;if(k.startsWith("on")||PR.has(k))(n as unknown as Obj)[k]=v;else n.setAttribute(k,String(v))}}else n.append(typeof x==="number"?String(x):x as Node|string)}return n}
const btn=(cls:string,label:string,onclick?:()=>void)=>h("button",cls,{type:"button",onclick},label)
function placeNodes(parent:HTMLElement,nodes:Node[]){const keep=new Set<Node>(nodes);for(const c of Array.from(parent.childNodes))if(!keep.has(c))c.remove();let cur=parent.firstChild;for(const n of nodes){if(n!==cur)parent.insertBefore(n,cur);else cur=cur.nextSibling}}
const sa=(n:Element,k:string,v:unknown)=>n.setAttribute(k,String(v))
const opt=(k:string,v:unknown,c:unknown=true):Obj=>(c?{[k]:v}:{})
const edit=(n:Element|null)=>n instanceof HTMLInputElement||n instanceof HTMLTextAreaElement||n instanceof HTMLSelectElement||(n instanceof HTMLElement&&n.isContentEditable)
const safeDetail=(r:unknown,f?:Task):Task|null=>{try{return taskDetailFromToolResult(r,f)}catch{return null}}
const PA=1000,PI=4000,EPA=5000,EPI=15000
const CL:Record<ConnectionState,string>={connecting:"连接中",connected:"已连接",degraded:"同步异常",disconnected:"未连接"}
function mergePatch(base:Obj|null,inc:Obj):Obj{const n:Obj={...(base??{})};for(const[k,v]of Object.entries(inc)){if(k==="providers"&&isRecord(v)){const ep:Obj=isRecord(n.providers)?{...n.providers}:{};for(const[id,pv]of Object.entries(v))ep[id]=isRecord(pv)&&isRecord(ep[id])?{...(ep[id]as Obj),...pv}:pv;n.providers=ep}else n[k]=k==="appearance"&&isRecord(v)?{...(isRecord(n.appearance)?n.appearance:{}),...v}:v}return n}
const APP_KEYS=["theme","material","palette","accentPreset","customAccentHex","glassBlur","prismIntensity","accentColor","backgroundColor","surfaceColor"] as const
function rawAppearanceFrom(r:any):Partial<TeamConfig["appearance"]>|null{const c=(r?.structuredContent??r),a=(c?.config??r?.config)?.appearance;if(!isRecord(a))return null;const o:Obj={};for(const k of APP_KEYS)if(a[k]!==undefined)o[k]=a[k];return Object.keys(o).length?o as Partial<TeamConfig["appearance"]>:null}
function withAppearance(snap:Snap,extra:Partial<TeamConfig["appearance"]>|null):Snap{if(extra)snap.config.appearance={...snap.config.appearance,...extra}as TeamConfig["appearance"];return snap}

function brandSvg(light:boolean):SVGSVGElement{
 const ns="http://www.w3.org/2000/svg",s=document.createElementNS(ns,"svg");s.setAttribute("viewBox","0 0 24 24");s.setAttribute("width","26");s.setAttribute("height","26");s.setAttribute("aria-hidden","true")
 const mk=(t:string,a:Record<string,string>)=>{const e=document.createElementNS(ns,t);for(const[k,v]of Object.entries(a))e.setAttribute(k,v);return e}
 const bg=light?"#f7f6f2":"#1c1d20",bd=light?"#cfcbc2":"#3b3d43",g=light?"#0f7a58":"#5fd6ae",c=light?"#34322d":"#d8d6d0"
 s.append(mk("rect",{x:"2.5",y:"4",width:"19",height:"16.5",rx:"5",fill:bg,stroke:bd,"stroke-width":"1.2"}),mk("path",{d:"M7.2 5.1 6.2 1.8l5 2.4M16.8 5.1l1-3.3-5 2.4",fill:bg,stroke:bd,"stroke-width":"1.2","stroke-linejoin":"round"}),mk("path",{d:"m7.6 10.7 2.9 2.7-2.9 2.7",fill:"none",stroke:g,"stroke-width":"1.8","stroke-linecap":"round","stroke-linejoin":"round"}),mk("path",{d:"M12.8 16.1h3.8",fill:"none",stroke:c,"stroke-width":"1.8","stroke-linecap":"round"}))
 return s
}
const syncBrandIcon=(el:SVGSVGElement,light:boolean)=>{const m=light?"light":"dark";if(el.dataset.tone===m)return;el.dataset.tone=m;const p=el.children,bg=light?"#f7f6f2":"#1c1d20",bd=light?"#cfcbc2":"#3b3d43";for(const i of[0,1]){p[i].setAttribute("fill",bg);p[i].setAttribute("stroke",bd)}p[2].setAttribute("stroke",light?"#0f7a58":"#5fd6ae");p[3].setAttribute("stroke",light?"#34322d":"#d8d6d0")}

const safeRun=(label:string,fn:()=>void,fb?:(err:unknown)=>void):void=>{try{fn()}catch(err){console.error(`[ui-guard:${label}]`,err);try{fb?.(err)}catch(e){console.error(`[ui-guard:${label}:fb]`,e)}}}
const DEGRADED_LABELS:Record<string,string>={skills:"技能目录",assets:"静态资源",avatars:"头像"}
type RailFilter="all"|"waiting_approval"|"running"|"failed"
const RAIL_FILTERS:Array<[RailFilter,string]>=[["all","全部"],["waiting_approval","待审"],["running","运行"],["failed","失败"]]

export class App implements ChatHost {
 readonly root:HTMLElement;readonly bridge:HostBridge;snapshot:Snap|null=null;settingsOpen=false;view:AppView="chat";vUser=false
 chatResources:ChatResources|null=null;activeChatTaskId:SN=null;chatController:ChatViewController|null=null;crBusy=false
 selectedTaskId:SN=null;fullTaskId:SN=null;readonly flowViewport=normalizeViewport(null);flowFocusTaskId:SN=null
 flowCanvasInteracting=false;flowCanvas:FlowCanvasController|null=null;dSig="";settingsFocusProviderId:SN=null;settingsFocusFeatureSwitch:SN=null;settingsFocusSection:SN=null
 activeSettingsSection="providers";settingsOpenAgySnippet=false;settingsSearch=""
 flowDrawer!:FlowDrawerController;drawerBtn!:HTMLButtonElement;degradeEl!:HTMLElement;opticalOverride:"solid"|null=null;opticalStop:(()=>void)|null=null;appearancePreview:Partial<TeamConfig["appearance"]>|null=null
 get isStandalone(){return this.bridge.isStandalone}get sessionExpired(){return this.bridge.sessionExpired}
 get features(){return this.snapshot?.features??DEFAULT_UI_FEATURES}
 get providers(){return this.snapshot?providerList(this.snapshot.config):[]}
 get tasks(){return this.snapshot?.tasks??[]}get scopedTasks(){return sessionScope(this.snapshot).tasks}get configBusy(){return this.cB}
 get skillNames(){return new Map((this.snapshot?.skillCatalog??[]).map(e=>[e.id,e.name]))}
 providerModels:Record<string,ProviderModels>={};expandedProviders=new Set<string>()
 mainEl:HTMLElement;cEl:HTMLElement;ctEl:HTMLElement;nEl:HTMLElement;wEl:HTMLElement;vtEl:HTMLElement;stageBody:HTMLElement
 sessionRail:HTMLElement;srBackdrop:HTMLElement;srNewBtn:HTMLButtonElement;srFilter:HTMLInputElement;srDelegate:HTMLInputElement;srChips:HTMLElement;srList:HTMLElement;sessionRailToggle:HTMLButtonElement;srArchived:HTMLDetailsElement;srArchivedSummary:HTMLElement;srArchivedList:HTMLElement
 railFilter:RailFilter="all"
 collapsedGroups=new Set<string>();railRowCache=new Map<string,HTMLElement>();archivedRows:Obj[]=[];archivedCount:NN=null;archBusy=false
 rBtn:HTMLButtonElement;sBtn:HTMLButtonElement;bIcon:SVGSVGElement;toEl:HTMLElement;liveEl:HTMLElement;mq:MediaQueryList|null
 chatState={teamMode:"solo" as "solo"|"team",teamMeetingMode:"parallel" as "parallel"|"roundtable",selectedWorkerIds:[] as string[],workerOverrides:{} as WO,draftText:"",showDelegateTasks:false,sessionFilter:""}
 popoverClosers=new Set<()=>void>()
 sessionRailOpen=(typeof window!=="undefined"?window.innerWidth:1200)>=1100;pollText="空闲 4s 轮询 · 隐藏时暂停"
 onVis=()=>this.handleVisibility();onKey=(e:KeyboardEvent)=>{if(e.key==="Escape"&&this.fullTaskId)this.closeFullTaskSession()};onTh=()=>{if(!this.hTheme)this.applyTheme()}
 pTm:NN=null;pFly=false;boot=false;bOk=false;init=false;dead=false;load=true;rIng=false;sErr="";conn:ConnectionState="connecting"
 cdet="";syncAt:Date|null=null;hTheme:"light"|"dark"|null=null;expS=false;cB=false;avCache=new Map<string,{hash:string;src:string}>();avFail=new Set<string>();avLoad=new Set<string>()
 asMap=new Map<string,{state:AS;text:string}>();pPatch:Obj|null=null;pLabel="已自动保存";pScope="global"
 aTm:NN=null;aPr:Promise<boolean>|null=null;mLoad=new Set<string>();tdLoad=new Set<string>()
 uBusy=false;polling=false;tTimers=new Set<number>();aSet=new Set<string>();rSet=new Set<string>();sMap=new Map<string,{top:number;atBottom:boolean}>()
 lastFp="";anTm:NN=null;evTm:NN=null;evFirst=0;evQ=false;recon=false;cpU:(()=>void)|null=null

 constructor(root:HTMLElement){
  this.root=root;root.replaceChildren();this.bIcon=brandSvg(false)
  this.cEl=h("div","connection-pill",{role:"status"},h("span","connection-dot"),this.ctEl=h("span","connection-text","连接中"))
  this.rBtn=iconButton("刷新快照","refresh","icon-btn refresh-btn");this.rBtn.onclick=()=>void this.manualRefresh()
  this.sBtn=iconButton("团队设置","settings","icon-btn settings-btn");sa(this.sBtn,"aria-pressed","false");this.sBtn.onclick=()=>this.settingsOpen?this.closeSettings():this.openSettings()
  this.drawerBtn=iconButton("任务流程抽屉","branch","icon-btn flow-drawer-toggle");this.drawerBtn.dataset.flowDrawerToggle="";sa(this.drawerBtn,"aria-controls","flow-drawer");sa(this.drawerBtn,"aria-expanded","false");this.drawerBtn.onclick=()=>this.toggleFlowDrawer()
  this.vtEl=h("div","view-tabs",{role:"tablist","aria-label":"主视图切换"})
  this.nEl=h("div","sync-notice",{role:"alert",hidden:true});this.wEl=h("div","watchdog-strip",{role:"region","aria-label":"其他会话的看门狗提示",hidden:true})
  this.mainEl=h("main","main-view",{id:"view-panel",role:"main",tabIndex:-1})
  this.sessionRailToggle=iconButton("切换会话栏","list","icon-btn session-rail-toggle");this.sessionRailToggle.dataset.sessionRailToggle="";this.sessionRailToggle.onclick=()=>{this.sessionRailOpen=!this.sessionRailOpen;this.renderSessionRail();this.renderHeader()}
  this.srNewBtn=h("button","btn btn-quiet btn-small session-rail-new",{type:"button",onclick:()=>{this.activeChatTaskId=null;this.vUser=true;this.settingsOpen=false;if(window.innerWidth<760)this.sessionRailOpen=false;this.switchView("chat")}},"+ 新对话")
  this.srFilter=h("input","input input-compact session-rail-filter",{type:"search",placeholder:"筛选会话","aria-label":"筛选会话",oninput:()=>{this.chatState.sessionFilter=this.srFilter.value;this.renderSessionList(true)}})
  this.srDelegate=h("input","",{type:"checkbox",onchange:()=>{this.chatState.showDelegateTasks=this.srDelegate.checked;this.renderSessionList(true)}})
  this.srChips=h("div","session-rail-chips",{role:"group","aria-label":"会话状态筛选"})
  this.srList=h("div","session-rail-list",{tabIndex:0,onkeydown:(e:KeyboardEvent)=>{
   const items=Array.from(this.srList.querySelectorAll<HTMLButtonElement>("button.session-rail-item"));if(!items.length)return
   const idx=items.indexOf(document.activeElement as HTMLButtonElement)
   if(e.key==="ArrowDown"){e.preventDefault();items[(idx+1)%items.length].focus()}
   else if(e.key==="ArrowUp"){e.preventDefault();items[(idx<=0?items.length:idx)-1].focus()}
   else if(e.key==="Enter"&&idx>=0){e.preventDefault();items[idx].click()}
  }})
  this.srArchivedSummary=h("summary","session-rail-archived-summary","已归档（0）")
  this.srArchivedList=h("div","session-rail-archived-list")
  this.srArchived=h("details","session-rail-archived",this.srArchivedSummary,this.srArchivedList)
  this.srArchived.ontoggle=()=>{if(this.srArchived.open)void this.loadArchived()}
  this.sessionRail=h("aside","session-rail",{"aria-label":"会话列表"},this.srNewBtn,this.srFilter,this.srChips,h("label","session-rail-check",this.srDelegate,"显示派发任务"),this.srList,this.srArchived)
  this.srBackdrop=h("div","session-rail-backdrop",{onclick:()=>{this.sessionRailOpen=false;this.renderSessionRail();this.renderHeader()}})
  this.toEl=h("div","toast-stack",{"aria-label":"操作通知"});this.liveEl=h("div","sr-only",{role:"status","aria-live":"polite","aria-atomic":"true"})
  this.degradeEl=h("div","chat-cwd-banner optical-degrade-banner",{role:"status","data-optical-degrade":"",hidden:true})
  this.flowDrawer=createFlowDrawer(this)
  this.stageBody=h("div","stage-body",this.srBackdrop,this.sessionRail,this.mainEl,this.flowDrawer.root)
  const shell=h("div","app-shell",h("div","aurora-backdrop",{"aria-hidden":"true"}),h("header","topbar",h("div","topbar-left",this.sessionRailToggle,h("div","brand",h("div","brand-mark",this.bIcon),h("h1","brand-title","CLI 团队控制台"))),h("div","topbar-right",this.vtEl,this.cEl,this.drawerBtn,this.rBtn,this.sBtn)),this.nEl,this.wEl,this.stageBody,this.toEl,this.liveEl,this.degradeEl)
  root.append(shell)
  this.mq=window.matchMedia?window.matchMedia("(prefers-color-scheme: light)"):null;this.mq?.addEventListener?.("change",this.onTh)
  document.addEventListener("visibilitychange",this.onVis);document.addEventListener("keydown",this.onKey)
  this.bridge=new HostBridge({onConnection:(s,d)=>{if(this.dead)return;this.conn=s;this.cdet=d??"";this.renderHeader()},onHostContext:c=>this.handleHostContext(c),onToolResult:p=>this.handleToolResult(p),onToolCancelled:()=>this.handleToolCancelled(),onTeamChanged:()=>this.handleTeamChanged(),onTeardown:()=>this.teardown(),onSessionExpired:d=>this.handleSessionExpired(d)})
  this.guard("theme",()=>this.applyTheme(),()=>{document.documentElement.dataset.theme="dark";document.documentElement.dataset.material="solid"})
  this.guard("header",()=>this.renderHeader());this.guard("notice",()=>this.renderNotice());this.guard("rail",()=>this.renderSessionRail())
  this.cpU=bindCommandPaletteShortcut(()=>this.commandItems())
 }
 private guard(label:string,fn:()=>void,fb?:(err:unknown)=>void):void{safeRun(label,fn,err=>{if(fb)fb(err);else this.renderFallback(label,err)})}
 private renderFallback(label:string,err:unknown):void{
  const retry=btn("btn btn-primary","重试",()=>{retry.disabled=true;this.guard("retry",()=>this.render(),()=>{retry.disabled=false})})
  this.mainEl.replaceChildren(h("div","state-panel fatal-panel",{role:"alert"},h("div","fatal-mark",icon("alert",22)),h("h2","","界面渲染失败"),h("p","",`${label}：${errorText(err)}`),h("div","state-actions",retry)))
 }

 customAvatarSource(pid:string){const a=this.snapshot?.config.providers[pid]?.avatar??this.snapshot?.assets?.avatars?.[pid];if(!a||a.source!=="custom"||!a.customFile){this.avCache.delete(pid);return null}if(this.bridge.isStandalone)return `/avatars/${encodeURIComponent(a.customFile)}${a.contentHash?`?v=${a.contentHash}`:""}`;const hash=a.contentHash,c=this.avCache.get(pid);if(!hash){this.avCache.delete(pid);return null}if(c?.hash===hash)return c.src;if(!this.avFail.has(`${pid}:${hash}`))void this.loadAvatar(pid,hash);return null}
 async loadAvatar(pid:string,hash:string){const key=`${pid}:${hash}`;if(this.avLoad.has(key))return;this.avLoad.add(key);try{const d=unwrapStructured(await this.tool("team_avatar_read",{providerId:pid},"read")),src=`data:${asString(isRecord(d)?d.mime:undefined)};base64,${asString(isRecord(d)?d.dataBase64:undefined)}`;if(!/^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(src))throw new Error("bad avatar");if(!this.dead){this.avCache.set(pid,{hash,src});this.render()}}catch{this.avFail.add(key)}finally{this.avLoad.delete(key)}}
 async start(){if(this.dead||this.boot)return;this.boot=true;this.load=true;this.sErr="";if(!this.opticalStop)this.opticalStop=startOpticalGuard(s=>this.handleOpticalGuard(s));this.render();try{if(!this.bOk){this.conn="connecting";this.cdet="正在与宿主建立连接";this.renderHeader();await this.bridge.initialize();if(this.dead)return;this.bOk=true}const ok=await this.fetchSnapshot("initial",true);if(this.dead)return;this.load=false;if(ok){this.init=true;this.startPolling()}this.render()}catch(e){if(!this.dead){this.load=false;this.sErr=errorText(e);this.render()}}finally{this.boot=false;this.renderHeader()}}
 async fetchSnapshot(reason:"initial"|"poll"|"manual"|"action",force=false){
  if(this.dead||this.pFly||this.bridge.sessionExpired)return false;this.pFly=true;try{
   const args:Obj={eventLimit:20},s=this.snapshot;if(this.bridge.sessionId)args.sessionId=this.bridge.sessionId
   if(reason==="poll"&&s&&!s.cached){args.sinceRevision=s.revision;if(s.epoch)args.sinceEpoch=s.epoch;args.incremental=true}
   const r=unwrapStructured(await this.tool("team_snapshot",args,"read"));if(this.dead)return false
   if(isRecord(r)&&r.unchanged===true&&s){if(typeof r.revision==="number")s.revision=r.revision;s.cached=undefined;s.cachedAt=undefined;this.syncAt=new Date();this.sErr="";this.load=false;this.renderNotice();this.renderHeader();this.bridge.markConnected("快照无变化");return true}
   let snap=snapshotFromToolResult(r);if(!snap)throw new DataError("team_snapshot 无快照");const rawAp=rawAppearanceFrom(r);withAppearance(snap,rawAp);if(snap.delta){const m=applySnapshotDelta(s,snap);if(m){snap=m;withAppearance(snap,rawAp)}else{this.recon=true;this.sErr="";this.load=false;return true}}
   this.applySnap(snap,s,force,reason==="poll"&&this.deferDom());if(this.fullTaskId)void this.loadTaskDetail(this.fullTaskId);this.bridge.markConnected("快照已同步");return true
  }catch(e){if(this.dead||this.bridge.sessionExpired)return false;this.sErr=errorText(e);this.load=false;this.bridge.markDegraded(errorText(e));if(!this.snapshot)this.render();else{this.renderNotice();this.renderHeader()}return false}
  finally{this.pFly=false;if(this.polling&&!this.dead&&!document.hidden){const d=this.recon||this.evQ?0:undefined,r=this.recon?"action":"poll";this.recon=this.evQ=false;this.scheduleNextPoll(d,r)}}}
 deferDom(){const a=document.activeElement;return a instanceof HTMLElement&&this.mainEl.contains(a)&&edit(a)}
 applySnap(snap:Snap,prev:Snap|null,force:boolean,defer:boolean){if((!prev||prev.cached)&&!this.vUser)this.view=snap.config.defaultView==="flow"?"flow":"chat";const fp=snap.tasks.map(t=>`${t.id}:${t.status}:${t.events.at(-1)?.seq??0}:${t.approval?.status??""}:${t.pendingApprovals?.length??0}`).join("|"),ch=!prev||prev.revision!==snap.revision||fp!==this.lastFp||force;this.snapshot=snap;this.lastFp=fp;this.syncAt=new Date();this.sErr="";this.load=false;if(this.view==="chat"&&!this.settingsOpen&&this.chatController?.root.isConnected){if(ch){this.guard("patch",()=>this.chatController?.patch(snap));this.guard("drawer",()=>this.flowDrawer?.sync(snap,this.view,this.settingsOpen));this.guard("rail",()=>this.renderSessionRail())}this.renderHeader()}else if(!ch)this.renderHeader();else if(defer)this.renderHeader();else this.render();if(this.view==="chat"&&!this.settingsOpen&&(!this.chatResources||!prev)){void this.loadChatResources();if(!prev)void this.loadProviderModels()}}
 eventDriven(){return this.bridge.isStandalone&&this.bridge.connectionState==="connected"&&this.bridge.eventStreamHealthy}
 pollMs(){const s=this.snapshot;if(!s)return PA;const ed=this.eventDriven(),act=s.tasks.some(t=>t.status==="queued"||t.status==="running"||t.status==="waiting_approval")||s.installJobs.some(j=>j.status==="running");return act?(ed?EPA:PA):(ed?EPI:PI)}
 clearT(k:TK){if(this[k]!==null){window.clearTimeout(this[k]!);this[k]=null}}
 scheduleNextPoll(ms?:number,reason:"poll"|"action"="poll"){this.clearT("pTm");if(!this.polling||this.dead||document.hidden||this.bridge.sessionExpired)return;const iv=ms??this.pollMs();this.pollText=this.eventDriven()?"事件驱动兜底":iv<=PA?"1s 轮询":"4s 轮询";this.pTm=window.setTimeout(()=>{this.pTm=null;if(!this.polling||this.dead||document.hidden)return;if(this.pFly){this.evQ=true;this.scheduleNextPoll();return}void this.fetchSnapshot(reason,false)},iv)}
 handleTeamChanged(){if(this.dead||!this.init||document.hidden||this.bridge.sessionExpired)return;const now=Date.now();if(!this.evFirst)this.evFirst=now;this.clearT("evTm");this.evTm=window.setTimeout(()=>{this.evTm=null;this.evFirst=0;if(this.dead||document.hidden)return;if(this.pFly){this.evQ=true;return}if(!this.polling)this.startPolling();void this.fetchSnapshot("poll",false)},Math.min(60,Math.max(0,500-(now-this.evFirst))))}
 startPolling(){if(!this.bridge.sessionExpired){this.polling=true;this.scheduleNextPoll()}}
 stopPolling(){this.polling=false;this.clearT("pTm")}
 handleSessionExpired(detail?:string){if(this.dead||this.expS)return;this.expS=true;this.stopPolling();this.clearT("evTm");this.pollText="会话已过期";this.root.append(h("div","session-expired-backdrop",{"data-session-expired":""},h("section","session-expired-dialog",{role:"alertdialog","aria-modal":"true"},h("div","session-expired-head",icon("alert",20),h("h2","","会话已过期")),h("p","session-expired-body",detail||"会话已过期"),h("p","session-expired-hint","请从终端重新打开链接。"))))}
 handleVisibility(){if(this.dead)return;if(document.hidden)this.stopPolling();else if(this.bOk&&this.init){void this.fetchSnapshot("poll",false);this.startPolling()}}
 async manualRefresh(){if(this.dead||this.rIng)return;if(!this.bOk){await this.start();return}this.rIng=true;this.renderHeader();const ok=await this.fetchSnapshot("manual",false);this.rIng=false;this.renderHeader();if(ok){this.notify("快照已同步","success");if(this.snapshot)this.startPolling();this.init=true}else this.notify(`刷新失败：${this.sErr}`,"warn")}
 async refreshNow(force=true){return this.fetchSnapshot("action",force)}
 async checkAllUpdates(silent = false) {
    if (this.dead || this.uBusy) return
    this.uBusy = true
    try { await this.tool("team_provider_probe", { checkUpdate: true, allProviders: true }, "read"); await this.refreshNow(true); if (!silent) this.notify("更新检查完成", "success")
    } catch (e) { if (!silent) this.notify(`更新检查失败：${errorText(e)}`, "warn")
    } finally { this.uBusy = false }
  }

 openTaskSession(taskId:string){if(this.dead)return;this.selectedTaskId=taskId;this.fullTaskId=taskId;this.settingsOpen=false;this.view="flow";this.render();void this.loadTaskDetail(taskId)}
 async loadTaskDetail(taskId:string){if(this.dead||this.tdLoad.has(taskId))return;this.tdLoad.add(taskId);try{const d=taskDetailFromToolResult(await this.tool("team_task_detail",{taskId,eventLimit:400},"read"),this.snapshot?.tasks.find(i=>i.id===taskId));if(this.dead||!d)return;this.mergeTaskIntoSnapshot(d);if(this.fullTaskId===taskId)this.renderFullTaskDialog()}catch{}finally{this.tdLoad.delete(taskId)}}
 closeFullTaskSession(){if(!this.fullTaskId)return;this.fullTaskId=null;this.dSig="";this.render()}
 switchView(view:AppView){if(this.dead)return;this.vUser=true;this.view=view;this.settingsOpen=false;if(view!=="chat")this.chatController=null;this.render();if(view==="chat"){void this.loadProviderModels();void this.loadChatResources()}}
 setActiveChatTask(taskId:SN){this.activeChatTaskId=taskId}
 registerPopoverClose(fn:()=>void){this.popoverClosers.add(fn);return()=>{this.popoverClosers.delete(fn)}}
 closeActivePopover(){for(const fn of [...this.popoverClosers])try{fn()}catch{}}
 async loadChatResources(providerId?:string){if(this.dead||this.crBusy)return;this.crBusy=true;try{const s=unwrapStructured(await this.tool("team_chat_resources",providerId?{providerId}:{},"read"));if(!isRecord(s))return;const list=(v:unknown,k:string)=>Array.isArray(v)?v.filter((i):i is Obj=>isRecord(i)&&typeof i[k]==="string"):[];this.chatResources={skills:list(s.skills,"id").map(i=>({id:asString(i.id),name:asString(i.name,asString(i.id)),description:asString(i.description),source:asString(i.source,"builtin"),originLabel:asString(i.originLabel)||undefined,providerId:asString(i.providerId)||undefined})),mcpServers:list(s.mcpServers,"name").map(i=>({name:asString(i.name),transport:asString(i.transport,"unknown"),source:asString(i.source),snippet:asString(i.snippet)})),workspaceRoots:Array.isArray(s.workspaceRoots)?s.workspaceRoots.filter((i):i is string=>typeof i==="string"&&i.trim().length>0):[]};if(this.view==="chat"&&!this.settingsOpen&&this.chatController&&this.snapshot)this.chatController.patch(this.snapshot)}catch{}finally{this.crBusy=false}}

 async tool<T=unknown>(name:string,args:Obj,mode:"read"|"write"="read"):Promise<T>{const r=await this.bridge.callTool<T>(name,args,mode),e=extractCallToolError(r);if(e)throw new Error(e);return r}
 w(n:string,a:Obj){return this.tool(n,a,"write")}
 async exec(name:string,args:Obj,ok?:string,fail="操作失败"){try{const r=await this.w(name,args);if(ok)this.notify(ok,"success");await this.refreshNow(true);return isRecord(r)?r:{}}catch(e){this.notify(`${fail}：${errorText(e)}`,"warn");return null}}
 async setConductorProvider(pid:string){if(this.dead||!pid)return;await this.exec("team_config_set",{patch:{conductorProviderId:pid}},`已切换主控 CLI：${this.snapshot?.config.providers[pid]?.name??pid}`,"切换主控失败")}
 async startTeamMeeting(input:{topic:string;conductorProviderId:string;workerProviderIds:string[];mode:"parallel"|"roundtable";cwd?:string;workerOverrides?:WO}){if(this.dead)return false;try{const raw=await this.w("team_conductor_meeting",{...input,readOnly:true}),sc=unwrapStructured(raw),list=isRecord(sc)&&Array.isArray(sc.tasks)?sc.tasks as Array<{id:string}>:[];this.notify(`会议已拉起（${list.length||input.workerProviderIds.length} 任务）`,"success");if(list.length)this.activeChatTaskId=list[list.length-1].id;await this.refreshNow(true);return true}catch(e){this.notify(`会议失败：${errorText(e)}`,"error");return false}}
 async startChatTurn(input:TurnIn){if(this.dead)return;const title=input.prompt.replace(/\s+/g," ").trim().slice(0,60)||"CLI 对话",task:Obj={providerId:input.providerId,title,prompt:input.prompt,mode:input.mode,cwd:input.cwd||undefined,skillIds:input.skillIds,origin:"chat"};for(const k of["model","reasoningEffort","contextWindow"]as const)if(input[k])task[k]=input[k];const s=unwrapStructured(await this.w("team_delegate",{title,executionMode:"standalone",tasks:[task]})),arr=isRecord(s)&&Array.isArray(s.tasks)?s.tasks:[],f=arr[0]??(isRecord(s)?s.task:undefined);if(isRecord(f)&&typeof f.id==="string")this.activeChatTaskId=f.id;await this.refreshNow(true)}
 async sendChatTurn(taskId:string,prompt:string,o:MOpts={}){if(this.dead)return;const body:Obj={taskId,prompt};for(const k of["providerId","reasoningEffort","contextWindow","skillIds","mode"]as const)if(o[k])body[k]=o[k];if(o.model!==undefined)body.model=o.model;const u=safeDetail(await this.w("team_send",body),this.snapshot?.tasks.find(i=>i.id===taskId));if(u)this.mergeTaskIntoSnapshot(u);await this.refreshNow(true)}
 async closeChatSession(taskId:string){if(this.dead)return;const r=await this.exec("team_chat_close",{taskId},"已关闭热会话","关闭失败");if(r){const u=safeDetail(r,this.snapshot?.tasks.find(i=>i.id===taskId));if(u)this.mergeTaskIntoSnapshot(u)}}

 getSessionScroll(taskId:string){return this.sMap.get(taskId)}
 setSessionScroll(taskId:string,state:{top:number;atBottom:boolean}){this.sMap.set(taskId,state)}
 openSettings(){if(this.dead)return;this.settingsOpen=true;this.chatController=null;this.render();void this.loadProviderModels()}
 openProviderSettings(pid:string){if(this.dead)return;this.expandedProviders.add(pid);this.activeSettingsSection="teams";this.settingsOpen=true;this.render();void this.loadProviderModels()}
 openAntigravityAcpSnippet(){if(this.dead)return;this.fullTaskId=null;this.settingsOpenAgySnippet=true;this.openProviderSettings("antigravity")}
 async loadProviderModels(providerId?:string,options:{force?:boolean}={}){if(this.dead)return;const key=providerId||"*";if(this.mLoad.has(key))return;this.mLoad.add(key);const run=async(args:Obj)=>{try{const r=await this.tool("team_provider_models",args,"read");if(!this.dead){this.providerModels={...this.providerModels,...providerModelsFromToolResult(r)};if(this.settingsOpen&&!this.deferDom())this.render();else if(this.view==="chat"&&!this.settingsOpen)this.chatController?.syncParams()}return r}catch(e){if(!this.dead)this.notify("模型读取失败："+errorText(e),"warn");return undefined}};try{if(providerId||options.force){await run(providerId?(options.force?{providerId,force:true}:{providerId}):{force:true});return}const s=unwrapStructured(await run({cachedOnly:true})),stale=isRecord(s)&&Array.isArray(s.staleProviderIds)?s.staleProviderIds.filter((id):id is string=>typeof id==="string"):[];for(const id of stale){if(this.dead)break;await run({providerId:id})}}finally{this.mLoad.delete(key)}}
 closeSettings(){if(this.dead)return;if(this.pPatch)void this.flushPendingConfig();this.settingsOpen=false;this.render()}

 runTaskOp(task:Task,toolName:string,extra:Obj,ok:string,fail:string,opener?:HTMLButtonElement,set:"rSet"|"aSet"="rSet"){const id=task.id;if(this.dead||this[set].has(id))return Promise.resolve(false);this[set].add(id);if(opener)opener.disabled=true;return this.exec(toolName,{taskId:id,...extra},ok,fail).then(r=>{if(!r)return false;const u=safeDetail(r,task);if(u)this.mergeTaskIntoSnapshot(u);return true}).finally(()=>{this[set].delete(id);if(opener?.isConnected)opener.disabled=false})}
 async confirmCancelTask(task:Task,opener?:HTMLButtonElement){if(this.dead||this.rSet.has(task.id))return false;if(!await confirmAction({title:"停止任务？",message:`终止 ${task.providerName||task.providerId} 进程树，worktree 保留。`,confirmLabel:"取消任务",danger:true})||this.dead)return false;return this.runTaskOp(task,"team_cancel",{reason:"控制台用户取消"},"取消请求已发送","取消失败",opener)}
 async decideWatchdog(taskId:string,action:"continue"|"extend"|"terminate",extendMs?:number){return(await this.exec("team_watchdog_decision",{taskId,action,...opt("extendMs",extendMs,extendMs!==undefined)},action==="terminate"?"已终止":action==="extend"?"已延长":"继续等待","看门狗失败"))!==null}
 retryTask(task:Task,opener?:HTMLButtonElement){return this.runTaskOp(task,"team_task_retry",{reason:"控制台用户原地重试"},"已重新排队","重试失败",opener)}
 async previewTakeover(taskId:string,providerId:string){const s=unwrapStructured(await this.tool("team_task_detail",{taskId,takeoverPreview:true,takeoverProviderId:providerId},"read")),rec=isRecord(s)?s:{},d=isRecord(rec.takeoverRelay)?rec.takeoverRelay:rec,c=isRecord(rec.takeoverCheck)?rec.takeoverCheck:undefined,text=asString(d.text),contextDigest=asString(d.contextDigest);if(!contextDigest)throw new Error("缺少 contextDigest");return{text,contextDigest,includedTaskIds:Array.isArray(d.includedTaskIds)?d.includedTaskIds as string[]:undefined,redactionCount:Number(d.redactionCount)||0,truncated:d.truncated===true,charCount:Number(d.charCount)||text.length,...(c?{canTakeover:c.canTakeover!==false,reason:asString(c.reason)||undefined}:{})}}
 takeoverTask(task:Task,providerId:string,opener?:HTMLButtonElement,contextDigest?:string){return providerId?this.runTaskOp(task,"team_task_takeover",{providerId,...opt("contextDigest",contextDigest,contextDigest)},`已由 ${providerId} 接盘`,"接盘失败",opener):Promise.resolve(false)}
 respondApproval(task:Task,decision:"allow"|"deny",opener?:HTMLButtonElement,command?:string,approvalId?:string){return this.runTaskOp(task,"team_approve",{...opt("approvalId",approvalId,approvalId),decision,...opt("command",command?.trim(),decision==="allow"&&Boolean(command?.trim()))},decision==="allow"?"已允许":"已拒绝","授权失败",opener,"aSet")}
 async respondApprovalBatch(input:BatchIn){if(this.dead||!input.items.length||input.items.some(i=>this.aSet.has(i.taskId))||!input.batchDigest)return false;input.items.forEach(i=>this.aSet.add(i.taskId));try{return(await this.exec("team_approve_batch",{decision:input.decision,batchDigest:input.batchDigest,items:input.items,...opt("note",input.note,input.note)},`已批量处理 ${input.items.length} 项`,"批量审批失败"))!==null}finally{input.items.forEach(i=>this.aSet.delete(i.taskId))}}

 async providerOp(toolName:string,past:string,pid:string,label:string){if(this.dead||this.cB)return false;this.cB=true;try{await this.w(toolName,{providerId:pid});if(toolName==="team_provider_remove")this.expandedProviders.delete(pid);this.notify(`${past} ${label}`,"success");await this.refreshNow(true);return true}catch(e){this.notify(`${label}失败：${errorText(e)}`,"error");return false}finally{this.cB=false;this.render()}}
 addOptionalProvider(pid:string,label:string){return this.providerOp("team_provider_add","已添加",pid,label)}
 removeOptionalProvider(pid:string,label:string){return this.providerOp("team_provider_remove","已移除",pid,label)}

 get chatSendKey(){return this.snapshot?.config.chatSendKey==="mod-enter"?"mod-enter":"enter"}
 setChatSendKey(mode:ChatSendKey){this.queueConfigPatch({chatSendKey:mode},mode==="enter"?"Enter 发送已保存":"Ctrl/Cmd+Enter 发送已保存")}
 getAutoSaveStatus(scope="global"){return this.asMap.get(scope)??{state:"idle" as AS,text:"自动保存已就绪"}}
 setAS(state:AS,text:string,scope="global"){this.asMap.set(scope,{state,text});this.root.querySelectorAll<HTMLElement>(".autosave-pill").forEach(p=>{if((p.dataset.autosaveScope||"global")===scope){p.dataset.autosaveState=state;p.textContent=text}})}
 queueConfigPatch(patch:Obj,label="已自动保存",scope="global"){if(this.dead)return;const ap=patch?.appearance;if(isRecord(ap))this.previewAppearance(ap as Partial<TeamConfig["appearance"]>);this.pScope=scope;this.pPatch=mergePatch(this.pPatch,patch);this.pLabel=label;this.setAS("dirty","待保存…",scope);this.clearT("aTm");this.aTm=window.setTimeout(()=>{this.aTm=null;void this.flushPendingConfig()},450)}
 flushPendingConfig(){this.clearT("aTm");if(this.aPr)return this.aPr;this.aPr=(async()=>{let ok=true;while(this.pPatch&&!this.dead){if(this.cB){await new Promise(r=>window.setTimeout(r,60));continue}const patch=this.pPatch,label=this.pLabel,scope=this.pScope;this.pPatch=null;this.setAS("saving","保存中…",scope);this.cB=true;try{this.applyCfg(await this.w("team_config_set",{patch}));this.cB=false;if(!this.pPatch)this.setAS("saved",label,scope);if(!this.deferDom())this.render()}catch(e){this.cB=false;ok=false;const msg=`${configFailureLabel(label)}：${errorText(e)}`;this.setAS("error",msg,scope);this.notify(msg,errorIsTimeout(e)?"warn":"error");break}}if(ok&&!this.dead)await this.refreshNow(false);return ok})().finally(()=>{this.aPr=null});return this.aPr}
 async saveConfig(patch:Obj,label:string){if(this.dead)return false;this.pPatch=mergePatch(this.pPatch,patch);this.pLabel=label;return this.flushPendingConfig()}
 setHealth(pid:string,health:ProviderHealth){if(this.snapshot)this.snapshot.health[pid]=health}
 mergeTaskIntoSnapshot(task:Task){if(!this.snapshot)return;const i=this.snapshot.tasks.findIndex(e=>e.id===task.id);if(i>=0)this.snapshot.tasks[i]={...this.snapshot.tasks[i],...task};else this.snapshot.tasks.push(task)}
 applyCfg(result:unknown){if(!this.snapshot||!isRecord(result)||!isRecord(result.structuredContent)||!isRecord(result.structuredContent.config))return;try{const raw=rawAppearanceFrom(result);this.snapshot=withAppearance(normalizeSnapshot({...this.snapshot,config:result.structuredContent.config}),raw);this.appearancePreview=null}catch{}}
 async copyText(text:string,label:string){const ok=await copyToClipboard(text);this.notify(ok?`${label}已复制`:`${label}复制失败`,ok?"success":"error")}
 async openExternal(url:string,label:string){if(!url)return;let u:URL;try{u=new URL(url)}catch{this.notify("链接无效","error");return}if(u.protocol!=="https:"&&u.protocol!=="http:")return;if(this.bridge.hasCapability("openLinks"))try{if(await this.bridge.openLink(url))return}catch{}await this.copyText(url,`${label}链接`)}
 notify(message:string,tone:Tone="info"){if(this.dead)return;let t:HTMLElement;const timer=window.setTimeout(()=>{this.tTimers.delete(timer);t.remove()},tone==="warn"||tone==="error"?8000:4000),close=iconButton("关闭","close","toast-close");close.onclick=()=>{window.clearTimeout(timer);this.tTimers.delete(timer);t.remove()};t=h("div",`toast toast-${tone}`,icon(({success:"check",warn:"alert",error:"alert",info:"terminal"}as const)[tone],13),h("span","toast-text",message),close);this.toEl.append(t);while(this.toEl.childElementCount>3)this.toEl.firstElementChild?.remove();this.tTimers.add(timer)}

 private effectiveConfig():TeamConfig|null{const s=this.snapshot;if(!s)return null;return this.appearancePreview?{...s.config,appearance:{...s.config.appearance,...this.appearancePreview}}:s.config}
 previewAppearance(patch:Partial<TeamConfig["appearance"]>):void{if(this.dead||!isRecord(patch))return;if(typeof patch.material==="string"&&patch.material!=="solid"){lockManualMaterial();this.opticalOverride=getEffectiveMaterialOverride()}this.appearancePreview={...(this.appearancePreview??{}),...patch};this.applyTheme()}
 handleOpticalGuard(state:OpticalGuardState):void{this.opticalOverride=state.effectiveMaterialOverride;const cfg=this.effectiveConfig(),material=cfg?.appearance?.material??"obsidian-prism",degraded=state.effectiveMaterialOverride==="solid"&&Boolean(state.degradedReason)&&material!=="solid";this.degradeEl.hidden=!degraded;if(degraded){this.degradeEl.textContent="已降级为实色模式（仅本次会话）";this.degradeEl.dataset.opticalReason=state.degradedReason??""}this.applyTheme();if(this.root.isConnected)this.renderHeader()}
 toggleFlowDrawer(open?:boolean):void{if(this.dead||!this.snapshot)return;const want=open??!this.flowDrawer.isOpen();if(want&&(this.view!=="chat"||this.settingsOpen)){this.vUser=true;this.view="chat";this.settingsOpen=false;this.render()}this.flowDrawer.toggle(want);this.flowDrawer.sync(this.snapshot,this.view,this.settingsOpen);this.renderHeader()}
 render(){
  if(this.dead)return
  this.guard("theme",()=>this.applyTheme(),()=>{document.documentElement.dataset.theme="dark";document.documentElement.dataset.material="solid"})
  this.guard("header",()=>this.renderHeader())
  this.guard("notice",()=>this.renderNotice())
  this.guard("watchdog",()=>this.renderWatchdogStrip())
  this.guard("view-tabs",()=>this.renderViewTabs())
  this.guard("rail",()=>this.renderSessionRail())
  const s=this.snapshot,m=this.mainEl
  if(this.view==="chat"&&!this.settingsOpen&&s&&this.chatController?.root.isConnected){this.guard("patch",()=>this.chatController?.patch(s));this.guard("dialog",()=>this.renderFullTaskDialog());this.guard("drawer",()=>this.flowDrawer?.sync(s,this.view,this.settingsOpen));return}
  if(this.settingsOpen&&s&&m.querySelector(".settings-hub")&&this.deferDom()){this.guard("dialog",()=>this.renderFullTaskDialog());this.guard("drawer",()=>this.flowDrawer?.sync(s,this.view,this.settingsOpen));return}
  this.popoverClosers.clear();const st=m.scrollTop,fk=(document.activeElement as HTMLElement|null)?.closest?.("[data-focus-key]")?.getAttribute("data-focus-key")
  sa(m,"aria-label",this.settingsOpen?"团队设置":!s?(this.load?"正在连接":"连接错误"):this.view==="chat"?"CLI 对话":"任务流程")
  const off=document.createElement("div");let ctrl:ChatViewController|null=null,built=false
  safeRun("view",()=>{
   if(this.settingsOpen&&s)renderSettings(this,s,off)
   else if(!s)off.append(this.load?this.renderLoading():this.renderFatal())
   else if(this.view==="chat")ctrl=renderChat(this,s,off)
   else renderFlow(this,s,off)
   if(!off.childNodes.length)throw new Error("视图内容为空")
   built=true
  },err=>this.renderFallback("view",err))
  if(!built)return
  safeRun("swap",()=>{m.replaceChildren(...Array.from(off.childNodes));this.chatController=ctrl},err=>this.renderFallback("swap",err))
  m.scrollTop=st;this.guard("dialog",()=>this.renderFullTaskDialog());this.guard("drawer",()=>this.flowDrawer?.sync(s,this.view,this.settingsOpen))
  const t=(fk?m.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(fk)}"]`):null)||(!this.settingsOpen&&!this.fullTaskId&&this.flowFocusTaskId?m.querySelector<HTMLElement>(`.flow-canvas [data-task-id="${CSS.escape(this.flowFocusTaskId)}"]`):null);t?.focus({preventScroll:true})
 }
 renderFullTaskDialog(){const t=this.fullTaskId?this.snapshot?.tasks.find(i=>i.id===this.fullTaskId):undefined;if(!t){this.fullTaskId=null;this.root.querySelectorAll(".task-dialog-backdrop").forEach(n=>n.remove());this.dSig="";return}const sig=`${t.id}|${t.status}|${t.events.length}`,ex=this.root.querySelector<HTMLElement>(".task-dialog-backdrop");if(ex&&this.dSig===sig)return;ex?.remove();const close=iconButton("关闭完整会话","close","icon-btn");close.onclick=()=>this.closeFullTaskSession();const bd=h("div","task-dialog-backdrop",{},h("section","task-dialog",{role:"dialog","aria-modal":"true"},h("div","task-dialog-head",h("div","task-dialog-title",h("span","eyebrow",`完整会话 · ${t.providerName||t.providerId}`),h("h2","",t.title)),close),renderTaskSession(this,t,this.providers.find(i=>i.id===t.providerId))));bd.onclick=(e:MouseEvent)=>{if(e.target===bd)this.closeFullTaskSession()};this.root.append(bd);this.dSig=sig}
 renderViewTabs(){const s=this.snapshot,c=s?summaryCounts(this.scopedTasks):null,cnt=s?this.scopedTasks.filter(t=>t.events.length>0).length:0,items:Array<[AppView,string,IconName,string]>=[["chat","对话","dialogs",String(cnt)],["flow","流程","branch",String((c?.running??0)+(c?.queued??0))]];this.vtEl.replaceChildren(...items.map(([key,label,ic,badge])=>{const act=!this.settingsOpen&&this.view===key;return h("button",`view-tab${act?" is-active":""}`,{type:"button","data-view-tab":key,role:"tab","aria-selected":String(act),disabled:!s,onclick:()=>this.switchView(key)},icon(ic,13),h("span","view-tab-label",label),h("span","stat-badge is-tabular",badge))}))}
 renderLoading(){const items=[["监听",true,false],["连接",this.bOk,!this.bOk],["快照",this.snapshot!==null,this.bOk&&!this.snapshot]]as const;return h("div","state-panel loading-panel",icon("terminal",24),h("h2","","正在连接"),h("p","",{role:"status"},this.cdet||"…"),h("div","loading-track",{"aria-hidden":"true"},h("span","")),h("ol","boot-steps",...items.map(([t,d,a])=>h("li",d?"is-done":a?"is-active":"",h("span","boot-mark",icon(d?"check":a?"clock":"terminal",10)),t))))}
 renderFatal(){const msg=this.sErr||this.cdet||"桥接未就绪",br=this.bOk,retry=btn("btn btn-primary",br?"重试":"重连",()=>{retry.disabled=true;if(br)void this.refreshNow(true).then(()=>{retry.disabled=false});else void this.start()});return h("div","state-panel fatal-panel",{role:"alert"},h("div","fatal-mark",icon("alert",22)),h("h2","",br?"读取失败":"未连接宿主"),h("p","",msg),h("div","state-actions",retry,btn("btn btn-quiet","设置",()=>this.openSettings())))}
 private renderHeader(): void {this.guard("header",()=>this.paintHeader())}
 private paintHeader(): void {
    this.cEl.dataset.state = this.conn
    this.drawerBtn.disabled = !this.snapshot; sa(this.drawerBtn, "aria-expanded", String(this.flowDrawer?.isOpen() ?? false)); this.drawerBtn.classList.toggle("is-active", this.flowDrawer?.isOpen() ?? false)
    const pulseActive = this.snapshot?.tasks.some((t) => t.status === "running" || t.status === "queued" || t.status === "waiting_approval") ?? false
    this.cEl.dataset.pulse = pulseActive ? "running" : "idle"; this.root.dataset.pulse = pulseActive ? "running" : "idle"
    const s = this.snapshot, diag = [s ? `#${s.revision}` : "", this.syncAt ? fmtTime(this.syncAt.toISOString()) : "", this.eventDriven() ? "事件驱动" : "轮询", this.pollText].filter(Boolean).join(" · ")
    this.ctEl.textContent = CL[this.conn]; this.cEl.title = [this.cdet || CL[this.conn], diag].filter(Boolean).join(" · "); sa(this.cEl, "aria-label", `${CL[this.conn]}${diag ? ` · ${diag}` : ""}`)
    this.rBtn.disabled = !this.bOk || this.rIng || this.boot; this.rBtn.classList.toggle("is-spinning", this.rIng)
    this.sBtn.disabled = !this.snapshot; sa(this.sBtn, "aria-pressed", this.settingsOpen); this.sBtn.classList.toggle("is-active", this.settingsOpen)
    const theme = document.documentElement.dataset.theme as ThemePreset | undefined
    syncBrandIcon(this.bIcon, Boolean(theme && isLightTheme(theme)))
  }
 renderSessionRail(){const open=this.sessionRailOpen&&!this.settingsOpen;this.stageBody.dataset.railOpen=String(open);this.sessionRail.hidden=!open;this.srBackdrop.hidden=!open;sa(this.sessionRailToggle,"aria-expanded",String(open));if(this.srFilter.value!==this.chatState.sessionFilter)this.srFilter.value=this.chatState.sessionFilter;this.srDelegate.checked=this.chatState.showDelegateTasks;this.renderSessionList()}
 async loadArchived(){
  if(this.dead||this.archBusy)return;this.archBusy=true
  try{const r=unwrapStructured(await this.tool("team_snapshot",{includeArchived:true,archivedLimit:30},"read"));if(isRecord(r)){this.archivedRows=Array.isArray(r.archivedSessions)?r.archivedSessions.filter(isRecord):[];const n=Number(r.archivedCount);this.archivedCount=Number.isFinite(n)?n:this.archivedRows.length}}
  catch(e){this.notify("读取已归档失败："+errorText(e),"warn")}finally{this.archBusy=false;this.renderSessionList(true)}
 }
 async sessionManage(action:"archive"|"unarchive",taskId:string){
  if(this.dead)return
  try{await this.w("team_session_manage",{action,taskId});this.notify(action==="archive"?"已归档会话":"已恢复会话","success");if(action==="archive"&&this.activeChatTaskId===taskId)this.activeChatTaskId=null;await this.refreshNow(true);if(this.srArchived.open)await this.loadArchived();else this.renderSessionList(true)}
  catch(e){this.notify((action==="archive"?"归档":"恢复")+"失败："+errorText(e),"warn");this.renderSessionList(true)}
 }
 renderSessionList(force=false){
  const f=this.chatState.sessionFilter.trim().toLowerCase(),all=this.scopedTasks.filter(t=>t.events.length>0||t.id===this.activeChatTaskId)
  const vis=this.chatState.showDelegateTasks?all:all.filter(t=>t.origin==="chat"||t.id===this.activeChatTaskId)
  const cnt=(rf:RailFilter)=>rf==="all"?vis.length:vis.filter(t=>t.status===rf).length
  const cSig=RAIL_FILTERS.map(([k])=>k+":"+cnt(k)).join(",")+"|"+this.railFilter
  if(this.srChips.dataset.sig!==cSig){
   this.srChips.dataset.sig=cSig
   this.srChips.replaceChildren(...RAIL_FILTERS.map(([k,label])=>{const n=cnt(k),b=btn("session-rail-chip"+(this.railFilter===k?" is-active":""),label+(n?" "+n:""),()=>{this.railFilter=k;this.renderSessionList(true)});b.dataset.railFilter=k;return b}))
  }
  const ts=vis.filter(t=>(this.railFilter==="all"||t.status===this.railFilter)&&(!f||t.title.toLowerCase().includes(f)||t.providerId.toLowerCase().includes(f)))
  const rawCount=Number((this.snapshot as unknown as Obj)?.archivedCount??0),archTotal=Number.isFinite(this.archivedCount)?this.archivedCount!:(Number.isFinite(rawCount)?rawCount:0),summaryText="已归档（"+archTotal+"）"
  if(this.srArchivedSummary.textContent!==summaryText)this.srArchivedSummary.textContent=summaryText
  const groups=new Map<string,Task[]>()
  for(const t of ts){const k=t.cwd||"",g=groups.get(k);if(g)g.push(t);else groups.set(k,[t])}
  const gState=[...groups.keys()].map(k=>this.collapsedGroups.has(k)?"1":"0").join("")
  const sig=this.activeChatTaskId+"|"+this.railFilter+"|"+this.chatState.sessionFilter+"|"+this.chatState.showDelegateTasks+"|"+gState+"|"+archTotal+"|"+this.archivedRows.map(t=>t.id+":"+t.title+":"+t.status).join(",")+"|"+ts.map(t=>t.id+":"+t.providerId+":"+t.title+":"+t.status+":"+t.cwd).join(",")
  if(!force&&this.srList.dataset.sig===sig)return;this.srList.dataset.sig=sig
  const items=new Map<string,HTMLButtonElement>(),heads=new Map<string,HTMLButtonElement>(),rows=new Map<string,HTMLElement>()
  for(const el of Array.from(this.srList.children)){
   if(!(el instanceof HTMLElement))continue
   if(el.dataset.railGroup!==undefined)heads.set(el.dataset.railGroup,el as HTMLButtonElement)
   else if(el.dataset.rowId){rows.set(el.dataset.rowId,el);const b=el.querySelector<HTMLButtonElement>("button.session-rail-item");if(b&&b.dataset.sessionId)items.set(b.dataset.sessionId,b)}
  }
  const desired:HTMLElement[]=[]
  for(const[cwd,list]of groups){
   let head=heads.get(cwd)
   if(!head)head=h("button","session-rail-group-head",{type:"button","data-rail-group":cwd},h("span",""),h("span","session-rail-title"),h("span",""))
   head.dataset.railGroup=cwd;head.onclick=()=>{if(this.collapsedGroups.has(cwd))this.collapsedGroups.delete(cwd);else this.collapsedGroups.add(cwd);this.renderSessionList(true)};sa(head,"aria-expanded",String(!this.collapsedGroups.has(cwd)));head.title=cwd||"未设置目录"
   const kids=head.children,short=cwd?cwd.replace(/[\\/]+$/,"").split(/[\\/]/).pop()||cwd:"未设置目录",collapsed=this.collapsedGroups.has(cwd)
   kids[0].textContent=collapsed?"▸":"▾";kids[1].textContent=short;kids[2].textContent=String(list.length)
   desired.push(head)
   if(collapsed)continue
   for(const t of list){
     let row=rows.get(t.id)??this.railRowCache.get(t.id)
     let node=items.get(t.id)??row?.querySelector<HTMLButtonElement>("button.session-rail-item")
    if(!node)node=h("button","session-rail-item",{type:"button","data-session-id":t.id,onclick:()=>{this.activeChatTaskId=t.id;this.vUser=true;this.settingsOpen=false;if(window.innerWidth<760)this.sessionRailOpen=false;this.switchView("chat")}},h("span","session-rail-dot"),h("span","session-rail-title"),h("span","session-rail-tag"))
    node.classList.toggle("is-active",t.id===this.activeChatTaskId);node.title=t.title
    const dot=node.children[0] as HTMLElement|undefined,ti=node.children[1] as HTMLElement|undefined,tg=node.children[2] as HTMLElement|undefined
    if(dot&&dot.dataset.status!==t.status)dot.dataset.status=t.status
    if(ti&&ti.textContent!==t.title)ti.textContent=t.title
    if(tg&&tg.textContent!==t.providerId)tg.textContent=t.providerId
    if(!row){const ab=h("button","session-rail-archive",{type:"button",title:"归档","aria-label":"归档会话"},"归档");row=h("div","session-rail-row",node,ab)}
    const ab=row.lastElementChild as HTMLButtonElement;ab.disabled=isTaskActive(t);ab.onclick=()=>void this.sessionManage("archive",t.id)
    row.dataset.rowId=t.id;if(node.parentElement!==row)row.replaceChildren(node,ab);if(this.railRowCache.size<400)this.railRowCache.set(t.id,row)
    desired.push(row)
   }
  }
  if(!groups.size){let p=this.srList.querySelector<HTMLElement>("[data-rail-empty]");if(!p)p=h("p","session-rail-empty",{"data-rail-empty":""});p.textContent=f||this.railFilter!=="all"?"无匹配会话":"暂无会话";desired.push(p)}
  placeNodes(this.srList,desired)
  this.renderArchivedList()
 }
 renderArchivedList(){
  const nodes:HTMLElement[]=[],old=new Map<string,HTMLElement>()
  for(const el of Array.from(this.srArchivedList.children))if(el instanceof HTMLElement&&el.dataset.rowId)old.set(el.dataset.rowId,el)
  for(const r of this.archivedRows){
   const id=String(r.id??"");if(!id)continue
   const title=String(r.title??id),pid=String(r.providerId??"")
   let row=old.get(id)
   if(!row)row=h("div","session-rail-row is-archived",h("div","session-rail-item",h("span","session-rail-dot"),h("span","session-rail-title",title),h("span","session-rail-tag",pid)),h("button","session-rail-archive session-rail-restore",{type:"button",title:"恢复","aria-label":"恢复会话"},"恢复"))
   const ab=row.lastElementChild as HTMLButtonElement;ab.onclick=()=>void this.sessionManage("unarchive",id);row.dataset.rowId=id;nodes.push(row)
  }
  if(!nodes.length)nodes.push(h("p","session-rail-empty",this.archBusy?"正在读取…":"暂无已归档会话"))
  placeNodes(this.srArchivedList,nodes)
 }
 renderWatchdogStrip(){const s=this.snapshot,ids=new Set(sessionScope(s).tasks.map(t=>t.id)),others=s?s.tasks.filter(t=>t.watchdogPrompt&&!ids.has(t.id)):[],w=this.wEl;if(!others.length){w.hidden=true;w.replaceChildren();w.dataset.key="";return}const key=others.map(t=>`${t.id}:${t.watchdogPrompt?.id}`).join("|");if(w.dataset.key===key)return;w.dataset.key=key;w.hidden=false;w.replaceChildren(el("p","watchdog-strip-head",`其他会话 ${others.length} 个看门狗提示`));for(const t of others){const b=buildWatchdogPromptBar(this,t);if(b)w.append(b)}}
 renderNotice(){
  const n=this.nEl,deg=this.snapshot?.degradedModules,hasSync=Boolean(this.sErr&&this.snapshot)
  if(!hasSync&&!deg?.length){n.hidden=true;n.replaceChildren();return}
  n.hidden=false
  const labels=(deg??[]).map(k=>DEGRADED_LABELS[k]||k).join(" / ")
  if(hasSync){
   const desc=deg?.length?`${this.sErr} · 已降级：${labels}`:this.sErr
   n.replaceChildren(icon("alert",14),h("div","sync-notice-text",h("strong","","快照同步失败"),h("p","",desc)),btn("btn btn-quiet btn-small","重试",()=>void this.manualRefresh()))
   return
  }
  n.replaceChildren(icon("alert",14),h("div","sync-notice-text",h("strong","","外围模块降级"),h("p","",`已跳过：${labels}（核心对话正常）`)))
 }
 handleHostContext(c:HostContext){if(!this.dead&&(c.theme==="light"||c.theme==="dark")){this.hTheme=c.theme;this.applyTheme()}}
 private applyTheme(): void {
    const cfg = this.effectiveConfig()
    applyTheme(cfg, this.hTheme, this.mq?.matches ?? false, this.opticalOverride === "solid" ? "solid" : undefined)
    const theme = document.documentElement.dataset.theme as ThemePreset | undefined
    syncBrandIcon(this.bIcon, Boolean(theme && isLightTheme(theme)))
  }
 commandItems():CommandItem[]{
  const base:Array<[string,string,string,()=>void]>=[["view-flow","流程","flow",()=>this.switchView("flow")],["view-chat","对话","chat",()=>this.switchView("chat")],["view-settings","设置","settings",()=>this.openSettings()],["refresh","刷新","refresh",()=>void this.manualRefresh()]],out=base.map<CommandItem>(([id,title,keywords,run])=>({id,title,category:id==="refresh"?"操作":"视图",keywords:[keywords],run}))
  // 扩充命令面板：跳转待审批任务（仅跳转焦点，严禁直接批审批）、取消运行中任务、快切会话
  for(const t of this.scopedTasks.slice(-20).reverse()){
   if(t.status==="waiting_approval")out.push({id:"apr-"+t.id,title:`去审批：${t.title}`,category:"操作",keywords:["approval","审批",t.providerId],run:()=>{this.openTaskSession(t.id)}})
   else if(t.status==="running")out.push({id:"can-"+t.id,title:`取消运行：${t.title}`,category:"操作",keywords:["cancel","取消",t.providerId],run:()=>{void this.confirmCancelTask(t)}})
   out.push({id:"chat-"+t.id,title:`切换会话：${t.title}`,category:"CLI",keywords:[t.providerId,"session"],run:()=>{this.activeChatTaskId=t.id;this.switchView("chat")}})
  }
  for(const o of THEME_OPTIONS)out.push({id:"theme-"+o.id,title:o.label,category:"主题",keywords:["theme"],run:()=>this.queueConfigPatch({appearance:{theme:o.id}},"主题已保存")})
  for(const k of["teams","appearance","safety"])out.push({id:"sec-"+k,title:"设置："+k,category:"设置",keywords:["settings"],run:()=>{this.settingsFocusSection=k;this.openSettings()}})
  return out
 }
 handleToolResult(params:unknown){if(this.dead)return;const p0=params,isRec=isRecord(p0);for(const c of[p0,isRec?p0.result:0,isRec?p0.toolResult:0])try{const raw=snapshotFromToolResult(c);if(!raw)continue;const rawAp=rawAppearanceFrom(c);withAppearance(raw,rawAp);const snap=raw.delta?.incremental?applySnapshotDelta(this.snapshot,raw):raw;if(snap)withAppearance(snap,rawAp);if(!snap){void this.refreshNow(true);return}const p=this.snapshot,ch=!p||p.revision!==snap.revision;if(p&&snap.epoch&&p.epoch&&snap.epoch!==p.epoch?false:!!p&&snap.revision<p.revision)return;this.init=true;this.applySnap(snap,p,ch,ch&&!this.deferDom());this.startPolling();return}catch{}this.bridge.markConnected("工具结果已同步")}
 handleToolCancelled(){if(!this.dead){this.notify("工具调用已取消","warn");void this.refreshNow(false)}}
 teardown(){if(this.dead)return;this.dead=true;this.stopPolling();this.opticalStop?.();this.opticalStop=null;stopOpticalGuard();for(const k of["evTm","aTm","anTm"]as TK[])this.clearT(k);document.removeEventListener("visibilitychange",this.onVis);document.removeEventListener("keydown",this.onKey);this.mq?.removeEventListener?.("change",this.onTh);this.cpU?.();this.tTimers.forEach(t=>window.clearTimeout(t));document.querySelectorAll<HTMLDialogElement>("dialog.confirm-dialog").forEach(d=>d.close("teardown"));this.root.querySelectorAll(".task-dialog-backdrop").forEach(n=>n.remove());this.bridge.dispose();this.root.replaceChildren(h("div","teardown-panel",icon("terminal",20),h("h2","","控制台已关闭")))}
}
