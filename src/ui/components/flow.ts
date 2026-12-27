import type {TeamSnapshot,TeamTask} from "../../shared/types.js"
import {selectFlowProjection} from "../../shared/flow-projection.js"
import {CYCLIC_LANE,IMPLICIT_ROOT_LANE} from "../../shared/task-dag.js"
import {
FLOW_CANVAS_DEFAULT_NODE_HEIGHT as DH,FLOW_CANVAS_NODE_WIDTH as DW,defaultViewport,fitViewport,flowCanvasEdgePath,
layoutFlowCanvas,normalizeViewport,panViewport,viewportTransform,zoomViewportAt as zoomAt,type FlowCanvasLayout,
} from "../../shared/flow-canvas.js"
import type {App} from "../app.js"
import {icon} from "../dom.js"
import {isTaskActive,sessionScope,taskForProvider} from "../model.js"
import {PHASE_STEPS,STATUS_META,phaseIndex} from "../status.js"
import {cliErrorNote,emptyState,isHostOwnedInStandalone,isRateLimitTask,latestCliError,modelLabel,modeLabel,providerAvatar,statusPill} from "./shared.js"
import {approvalRiskBadge,renderTaskApproval,buildWatchdogPromptBar} from "./task-session.js"

type F=(...a:any[])=>any
const NS="http://www.w3.org/2000/svg",BT="btn btn-quiet btn-small",BD="btn btn-danger-quiet btn-small",BP="btn btn-primary btn-small"
const FIN=new Set(["succeeded","failed","cancelled","interrupted"]),SM:any=STATUS_META

const ds:F=(n,o)=>Object.assign(n.dataset,o)
const h:F=(tag,o={},...kids)=>{
 const n=document.createElement(tag)
 for(const k in o) {
  const v=o[k]; if(v == null || v === false) continue
  if(k === "class") n.className=v
  else if(k === "ds") ds(n,v)
  else if(k === "css") for(const sk in v) n.style.setProperty(sk,v[sk])
  else if(k[0] === "o" && k[1] === "n" && typeof v === "function") n.addEventListener(k.slice(2).toLowerCase(),v)
  else if(k.indexOf("-") < 0 && k in n) (n as any)[k]=v
  else n.setAttribute(k,v)
}
 for(const k of kids.flat(9)) if(k != null && k !== false) n.append(k)
 return n
}
const dv:F=(c,...k)=>h("div",c ? {class:c} :{},...k),sp:F=(c,...k)=>h("span",c ? {class:c} :{},...k)
const btn:F=(cls,onClick,o={},...k)=>h("button",{type:"button",class:cls,onClick,...o},...k)
const stop:F=(f)=>(e:any)=>{e.stopPropagation(); f(e)}
const chip:F=(t,m="",x?:string,i?:any,d?:any)=>h("span",{class:m ? "flow-chip "+m :"flow-chip",title:x,ds:d},i ? icon(i,10) :null,t)
const isRO:F=(a)=>a.snapshot?.scheduler?.readOnlyMode === true,maxPar:F=(s)=>Math.max(1,Math.min(32,s.scheduler?.maxParallel ?? s.config.maxParallel ?? 1))
const prune:F=(m,seen)=>{for(const [k,v] of m) if(!seen.has(k)) {v.remove(); m.delete(k)}}

const taskPercent:F=(t)=>FIN.has(t.status) || t.status === "blocked_by_upstream" ? 100 :t.status === "queued" ? 0 :Math.max(4,Math.round((phaseIndex(t)+1) / PHASE_STEPS.length * 100))
const elapsed:F=(t)=>{
 const st=t.startedAt ? Date.parse(t.startedAt) :NaN; if(!isFinite(st)) return "未启动"
 const s=Math.floor(Math.max(0,(t.finishedAt ? Date.parse(t.finishedAt) :Date.now()) - st) / 1000),hh=Math.floor(s / 3600),m=Math.floor((s % 3600) / 60),p:F=(v)=>("0"+v).slice(-2)
 return !s ? "0s" :hh ? `${hh}h${p(m)}m` :m ? `${m}m${p(s % 60)}s` :`${s % 60}s`
}
const buildExecIndicator:F=(s,tasks:TeamTask[])=>{
 const sc=s.scheduler,max=maxPar(s),r=sc?.runningCount ?? tasks.filter((t)=>t.status === "running" || t.status === "waiting_approval").length,qn=sc?.queuedCount ?? tasks.filter((t)=>t.status === "queued").length,q=qn ? ` · ${qn} 排队` :""
 const [txt,tone]=!r && !qn ? [`空闲 · 上限 ${max}`,"idle"] :max <= 1 ? [`串行 · 上限 1${q}`,"serial"] :!r ? [`等待执行${q}`,"waiting"] :[`并行 ${r}/${max}${q}`,"parallel"]
 return h("div",{class:`flow-exec-mode is-${tone}`,ds:{execMode:tone}},h("i",{class:"flow-exec-dot"}),sp("flow-exec-text is-tabular",txt),
  sc?.readOnlyMode ? h("span",{class:"flow-chip is-readonly",ds:{readonlyMode:"true"},role:"alert"},"只读模式") :null)
}
const executionBadge:F=(s,t)=>t.status === "running" || t.status === "waiting_approval" ? {text:"执行中",tone:"parallel"} :t.status === "queued" ? {text:"排队",tone:"waiting"} :null
const buildLanes:F=(tasks:TeamTask[],proj)=>{
 const byId=new Map(tasks.map((t)=>[t.id,t])),ls=new Map<string,any>()
 for(const it of proj.nodes) {
  const t=byId.get(it.taskId); if(!t) continue
  let l=ls.get(it.lane)
  if(!l) {
   const id=it.lane,n=+id.replace("layer:",""),root=id === IMPLICIT_ROOT_LANE,cyc=id === CYCLIC_LANE
   l={id,rank:root ? -1 :cyc ? 1e15 :isFinite(n) ? n :0,label:root ? "无显式依赖" :cyc ? "依赖成环" :`第 ${(isFinite(n) ? n :0)+1} 层`,hint:root ? "无依赖" :cyc ? "成环" :"同层无依赖",tasks:[]}
   ls.set(id,l)
 }
  l.tasks.push(t)
}
 return [...ls.values()].sort((a,b)=>a.rank - b.rank)
}
const buildRoot:F=(run,a,w)=>{
 const st=w ? ["is-waiting","等待授权"] :a ? ["is-running","派发中"] :["","已结束"],pn=new Set(run.tasks.map((t:any)=>t.providerId)).size
 return h("article",{class:`flow-root${a ? " is-live" :""}`},
  h("span",{class:"flow-root-mark"},icon("sparkle",18)),
  dv("flow-root-copy",sp("eyebrow","主控 AGENT"),h("h2",{title:run.title},run.title),h("p",{class:"is-tabular"},`${pn} CLI · ${run.tasks.length} 任务`)),
  sp(st[0] ? `flow-root-state ${st[0]}` :"flow-root-state",st[1]))
}

const buildNode:F=(app,t,p,sel)=>{
 const pct=taskPercent(t),ex=executionBadge(app.snapshot,t),ml=modelLabel(t,p)
 const open=()=>app.openTaskSession(t.id),st=stop(open),head=dv("flow-node-head",dv("flow-node-identity",h("strong",{},p?.name || t.providerName || t.providerId),sp("mono",t.providerId)),
  statusPill(t),ex ? sp(`flow-node-exec is-${ex.tone}`,ex.text) :null)
 const foot=dv("flow-node-footer",dv("flow-node-actions",
  btn(BT,st,{"aria-haspopup":"dialog"},icon("arrowUpRight",11),"打开会话"),
  isRateLimitTask(t) && app.providers.some((x:any)=>x.enabled && x.id !== t.providerId) ? btn(BT,st,{ds:{ratelimitSwitch:t.id},disabled:isHostOwnedInStandalone(app,t) || isRO(app)},"换个 CLI") :null,
  isTaskActive(t) ? btn(BD,stop((e:any)=>app.confirmCancelTask(t,e.currentTarget)),{},icon("stop",10),"停止") :null))
 return h("article",{class:`flow-node tone-${SM[t.status].tone}${sel ? " is-selected" :""}`,ds:{taskId:t.id,providerId:t.providerId,focusKey:`flow-task-${t.id}`},css:p ? {"--flow-accent":p.color} :0,onClick:(e:any)=>{if(!e.target.closest("button,textarea,.inline-approval")) open()}},
  sp("flow-node-avatar",providerAvatar(app,p,42)),head,
  dv("flow-node-meta",
   chip(ml,"",ml,"cpu"),chip(modeLabel(t)),chip(elapsed(t),"is-tabular",undefined,"clock",{flowElapsed:"true"}),
   chip(`第 ${t.attempt} 次尝试`,"is-tabular")),
  h("h3",{class:"flow-node-title",title:t.title,tabIndex:0,onClick:st,onKeydown:(e:any)=>{if(e.key === "Enter") {e.preventDefault(); open()}}},t.title),
  dv("flow-progress",dv("flow-progress-track",h("i",{css:{width:pct+"%"}})),h("strong",{class:"is-tabular"},pct+"%")),
  cliErrorNote(latestCliError(t),"flow-node-reason"),
  t.blockedByUpstream?.length ? h("p",{class:"flow-node-blocked",role:"alert"},`前置未完成：${t.blockedByUpstream.length}`) :null,
  renderTaskApproval(app,t),foot)
}

export interface FlowCanvasController {
 root:HTMLElement; viewport:HTMLElement; stage:HTMLElement; edges:SVGSVGElement; laneLayer:HTMLElement; nodeLayer:HTMLElement; scaleLabel:HTMLElement
 nodes:Map<string,HTMLElement>; paths:Map<string,SVGPathElement>; laneLabels:Map<string,HTMLElement>
 layout:FlowCanvasLayout | null; nodeSizes:Map<string,{signature:string; width:number; height:number}>; lastLayoutKey:string
}

const createFlowCanvas:F=(app)=>{
 const scaleLabel=h("span",{class:"flow-canvas-scale is-tabular",ds:{canvasScale:"true"}})
 const toolbar=h("div",{class:"flow-canvas-toolbar",role:"toolbar"},
  ...[["放大","zoom-in"],["缩小","zoom-out"],["适配视图","fit"],["重置","reset"]].map(([t,a])=>btn(BT,0,{ds:{canvasAction:a}},t)),scaleLabel)
 const edges=document.createElementNS(NS,"svg"); edges.setAttribute("class","flow-canvas-edges"); edges.setAttribute("aria-hidden","true")
 const laneLayer=dv("flow-canvas-lanes"),nodeLayer=dv("flow-canvas-nodes"),stage=dv("flow-canvas-stage",edges,laneLayer,nodeLayer)
 const viewport=h("div",{class:"flow-canvas",tabIndex:0,ds:{focusKey:"flow-canvas"},role:"group"},stage)
 const root=dv("flow-canvas-wrap",toolbar,viewport),c={root,viewport,stage,edges,laneLayer,nodeLayer,scaleLabel,nodes:new Map(),paths:new Map(),laneLabels:new Map(),layout:null,nodeSizes:new Map(),lastLayoutKey:""}
 attachCanvasEvents(app,c)
 return c
}
export function ensureFlowCanvas(app:App):FlowCanvasController {
 return (app.flowCanvas ??= createFlowCanvas(app)) as FlowCanvasController
}

const paintVp:F=(app,c)=>{
 const v=app.flowViewport,d=c.viewport.dataset
 c.stage.style.transform=viewportTransform(v); d.scale=String(Math.round(v.scale * 1000) / 1000); d.viewportX=String(Math.round(v.x)); d.viewportY=String(Math.round(v.y)); d.userAdjusted=String(v.userAdjusted)
 c.scaleLabel.textContent=Math.round(v.scale * 100)+"%"
}
const applyVp:F=(app,c,next)=>{const v=normalizeViewport(next); Object.assign(app.flowViewport,v); paintVp(app,c)}
const viewSize:F=(c)=>{const r=c.viewport.getBoundingClientRect(); return [r.width || c.viewport.clientWidth,r.height || c.viewport.clientHeight]}
const fitCanvas:F=(app,c,ua)=>{
 const l=c.layout; if(!l) return
 const [w,hh]=viewSize(c); if(!w || !hh) return paintVp(app,c)
 applyVp(app,c,{...fitViewport(l.width,l.height,w,hh),userAdjusted:ua})
}
const zoomCenter:F=(app,c,f)=>{const [w,hh]=viewSize(c); applyVp(app,c,zoomAt(app.flowViewport,f,w / 2,hh / 2))}

const attachCanvasEvents:F=(app,c)=>{
 const vp=c.viewport,fv=app.flowViewport,av:F=(x)=>applyVp(app,c,x)
 let drag:number[] | null=null,sup=false
 const on:F=(k,f,o)=>vp.addEventListener(k,f as EventListener,o)
 on("wheel",(e:any)=>{
  e.preventDefault(); const r=vp.getBoundingClientRect(),u=e.deltaMode ? 16 :1,dx=e.deltaX * u,dy=e.deltaY * u
    av(zoomAt(fv,Math.exp(-dy * (e.ctrlKey ? 0.01 :0.0015)),e.clientX - r.left,e.clientY - r.top))
},{passive:false})
 on("pointerdown",(e:any)=>{
  if(e.button !== 0 || e.target?.closest?.("button,textarea,input,select,a,.inline-approval")) return
  sup=false; drag=[e.pointerId,e.clientX,e.clientY,fv.x,fv.y,0]
  try {vp.setPointerCapture(e.pointerId)} catch {}
  app.flowCanvasInteracting=true; vp.classList.add("is-panning")
})
 on("pointermove",(e:any)=>{
  if(!drag || drag[0] !== e.pointerId) return
  const dx=e.clientX - drag[1],dy=e.clientY - drag[2]; if(!drag[5] && Math.hypot(dx,dy) < 4) return
  drag[5]=1; av({x:drag[3]+dx,y:drag[4]+dy,scale:fv.scale,userAdjusted:true})
})
 const endP:F=(e)=>{
  if(drag && drag[0] === e.pointerId) {if(drag[5]) sup=true; drag=null; vp.classList.remove("is-panning")}
  app.flowCanvasInteracting=false
}
 on("pointerup",endP); on("pointercancel",endP)
 on("click",(e:any)=>{if(sup) {sup=false; e.stopPropagation(); e.preventDefault()}},true)
 c.root.addEventListener("click",(e:any)=>{
  const a=e.target?.closest?.("[data-canvas-action]")?.dataset.canvasAction
  if(a === "zoom-in") zoomCenter(app,c,1.2); else if(a === "zoom-out") zoomCenter(app,c,1 / 1.2)
  else if(a === "fit") fitCanvas(app,c,true); else if(a === "reset") av(defaultViewport())
})
}

const approvalKey:F=(t)=>t.status === "waiting_approval" && t.approval?.status === "pending" ? `${t.approval.id}:${t.approval.command || ""}:${t.approval.question}` :""
const nodeSig:F=(app,t,p)=>[t.status,modelLabel(t,p),t.attempt,(t.blockedByUpstream || []).length,executionBadge(app.snapshot,t)?.text,latestCliError(t)?.rawSummary,t.error,t.result,approvalKey(t),isTaskActive(t)].join("|")
const createCanvasNode:F=(app,t,p,sel)=>{
 const n=buildNode(app,t,p,sel); n.classList.add("flow-canvas-node"); n.tabIndex=0; n.style.width=DW+"px"
 ds(n,{flowNode:"true",signature:nodeSig(app,t,p),approvalKey:approvalKey(t)})
 n.onfocusin=()=>{app.flowFocusTaskId=t.id}
 return n
}
const syncLaneLabels:F=(c,l)=>{
 const seen=new Set<string>()
 for(const ln of l.lanes) {
  seen.add(ln.lane)
  let n:any=c.laneLabels.get(ln.lane)
  if(!n) {n=dv("flow-canvas-lane",h("strong"),h("span")); n.dataset.lane=ln.lane; c.laneLayer.append(n); c.laneLabels.set(ln.lane,n)}
  n.firstElementChild.textContent=ln.label; n.lastElementChild.textContent=ln.hint
  n.style.left=ln.x+"px"; n.style.top=ln.y+"px"; n.classList.toggle("is-implicit",ln.lane === IMPLICIT_ROOT_LANE)
}
 prune(c.laneLabels,seen)
}
const syncEdges:F=(c,proj,l,byId)=>{
 const seen=new Set<string>(),tones:any={failed:" is-failed",succeeded:" is-done"}
 for(const e of proj.edges) {
  const f=l.placements.find((p:any)=>p.taskId === e.from),t=l.placements.find((p:any)=>p.taskId === e.to); if(!f || !t) continue
  const k=`${e.from}->${e.to}`; seen.add(k)
  let p:any=c.paths.get(k)
  if(!p) {p=document.createElementNS(NS,"path"); p.dataset.edge=k; c.edges.append(p); c.paths.set(k,p)}
  p.setAttribute("d",flowCanvasEdgePath(f,t))
  p.setAttribute("class","flow-canvas-edge"+((byId.get(e.to)?.blockedByUpstream ?? []).includes(e.from) ? " is-blocked" :tones[byId.get(e.from)?.status || ""] || ""))
}
 prune(c.paths,seen)
}
const syncCanvas:F=(app,c,run,proj,selId)=>{
 const seen=new Set<string>(),sz=c.nodeSizes as Map<string,any>
 for(const t of run.tasks as TeamTask[]) {
  seen.add(t.id)
  const p=app.providers.find((x:any)=>x.id === t.providerId),sel=t.id === selId,old=c.nodes.get(t.id)
  let n=old
  if(old) patchCanvasNode(app,old,t,p,sel); else {n=createCanvasNode(app,t,p,sel); c.nodes.set(t.id,n); c.nodeLayer.append(n)}
  const sg=n.dataset.signature || "",ca=sz.get(t.id)
  if(!ca || ca.signature !== sg) sz.set(t.id,{signature:sg,width:n.offsetWidth || DW,height:n.offsetHeight || DH})
}
 for(const [id,n] of [...c.nodes]) if(!seen.has(id)) {n.remove(); c.nodes.delete(id); c.nodeSizes.delete(id)}
 const lanes=run.lanes.map((l:any)=>({lane:l.id,label:l.label,hint:l.hint,taskIds:l.tasks.map((t:TeamTask)=>t.id)}))
 const key=lanes.map((l:any)=>l.lane+"["+l.taskIds.map((id:string)=>{const s=sz.get(id); return `${id}:${s?.width || 0}x${s?.height || 0}`}).join(",")+"]").join("|")
 let lay=c.layout
 if(!lay || c.lastLayoutKey !== key) {
  lay=layoutFlowCanvas(lanes,sz); c.layout=lay; c.lastLayoutKey=key
  for(const p of lay.placements) {const n=c.nodes.get(p.taskId); if(n) {n.style.left=p.x+"px"; n.style.top=p.y+"px"; n.style.width=p.width+"px"; ds(n,{lane:p.lane,canvasIndex:String(p.index)})}}
  syncLaneLabels(c,lay)
}
 syncEdges(c,proj,lay,new Map((run.tasks as TeamTask[]).map((t)=>[t.id,t])))
 c.stage.style.width=lay.width+"px"; c.stage.style.height=lay.height+"px"
 c.edges.setAttribute("width",String(lay.width)); c.edges.setAttribute("height",String(lay.height))
 ds(c.viewport,{nodeCount:String(c.nodes.size),canvasReady:"true"})
 if(app.flowViewport.userAdjusted) paintVp(app,c); else fitCanvas(app,c,false)
}
const patchCanvasNode:F=(app,n,t,p,sel)=>{
 n.className=`flow-node flow-canvas-node tone-${SM[t.status].tone}${sel ? " is-selected" :""}`
 if(p) n.style.setProperty("--flow-accent",p.color)
 const pct=taskPercent(t),q:F=(s)=>n.querySelector(s),f=q(".flow-progress-track i"),lb=q(".flow-progress strong"),et=q("[data-flow-elapsed]")?.lastChild
 if(f) f.style.width=pct+"%"
 if(lb) lb.textContent=pct+"%"
 if(et?.nodeType === 3) et.textContent=elapsed(t)
 const sig=nodeSig(app,t,p); if(n.dataset.signature === sig) return
 const ak=approvalKey(t),ae=document.activeElement
 if(ae && n.contains(ae) && /^(TEXTAREA|INPUT|SELECT)$/.test(ae.tagName) && n.dataset.approvalKey === ak) return
 n.replaceChildren(...Array.from(buildNode(app,t,p,sel).childNodes) as Node[])
 ds(n,{signature:sig,approvalKey:ak})
}

export interface StickyApprovalItem {
 task:TeamTask; id:string; question:string; command?:string; requestedAt?:string; riskLevel?:string; hostAssessment?:string; batchDigest?:string
}
const rStr:F=(o,k)=>(typeof o[k] === "string" && o[k] ? o[k] :undefined)

export function collectStickyApprovalItems(tasks:TeamTask[]):StickyApprovalItem[] {
 const out:StickyApprovalItem[]=[]
 for(const t of tasks) {
  if(t.status !== "waiting_approval") continue
  const raw=(t as any).pendingApprovals,q:any[]=Array.isArray(raw) ? raw :t.approval ? [t.approval] :[]
  for(const a of q) {
   if(a?.status !== "pending") continue
   out.push({task:t,id:rStr(a,"id") || `${t.id}-${out.length+1}`,question:rStr(a,"question") || "CLI 请求授权",command:rStr(a,"command"),requestedAt:rStr(a,"requestedAt"),riskLevel:rStr(a,"riskLevel"),hostAssessment:rStr(a,"hostAssessment"),batchDigest:rStr(a,"batchDigest")})
 }
}
 return out
}
const callResp:F=(app,i,d,op)=>app.respondApproval(i.task,d,op,undefined,i.id)

export function buildStickyApprovalBar(app:App,items:StickyApprovalItem[]):HTMLElement {
 const ro=isRO(app),high=items.some((i)=>(i.riskLevel || "").toLowerCase() !== "low_risk")
 const sa:F=(s)=>`sticky-approval-${s}`,ab:F=(cls,label,f,o={})=>{o.disabled=ro; return btn(cls,f,o,label)}
 let batch:any=null
 if(items.length >= 2) {
  const dig=items.map((i)=>i.batchDigest).filter(Boolean).pop() || ""; let busy=false
  const rb:F=(d)=>{
   if(busy || ro) return
   void(async()=>{
    busy=true; aa.disabled=da.disabled=true
    try {
     const bf=(app as any).respondApprovalBatch
     if(typeof bf === "function") await bf.call(app,{items:items.map((i)=>({taskId:i.task.id,approvalId:i.id,command:i.command})),decision:d,batchDigest:dig})
     else for(const i of items) {try {await callResp(app,i,d)} catch {}}
   } finally {busy=false; aa.disabled=da.disabled=false}
  })
 }
  const aa=ab(BP,"批量允许全部",()=>rb("allow"),{ds:{batchDecision:"allow"}}),da=ab(BD,"批量拒绝全部",()=>rb("deny"),{ds:{batchDecision:"deny"}})
  batch=dv(sa("batch"),h("span",{class:sa("digest")+" is-tabular",ds:{batchDigest:dig}},dig || "待刷新摘要"),aa,da)
}
 return h("section",{class:sa("bar"),ds:{stickyApproval:""}},
  dv(sa("head"),sp(sa("mark"),icon("shield",14)),h("strong",{class:sa("title")+" is-tabular"},`待审批 ${items.length} 项`),approvalRiskBadge(high ? "high_risk" :"low_risk"),sp(sa("hint"),high ? "含高危" :"低危")),
  h("ul",{class:sa("list")},...items.map((it)=>{
   let busy=false
   const rp:F=(d,e)=>{const b=e.currentTarget as HTMLButtonElement; if(busy || ro) return; busy=true; b.disabled=true; void callResp(app,it,d,b).finally(()=>{busy=false; if(b.isConnected) b.disabled=false})}
   return h("li",{class:sa("item")},
    dv(sa("text"),h("span",{class:sa("target")},it.task.title),
     h("span",{class:sa("assessment"),ds:{hostAssessment:it.hostAssessment ? "" :"absent"}},it.hostAssessment || "未研判按高危处理"),
     h("code",{class:sa("command"),title:it.question},it.command || it.question)),
    dv(sa("actions"),ab(BP,"允许",(e:any)=>rp("allow",e)),ab(BD,"拒绝",(e:any)=>rp("deny",e))))
 })),batch,
  ro ? h("p",{class:sa("readonly"),ds:{readonlyApproval:""}},"只读模式：审批已禁用。") :null)
}

export function renderFlow(app:App,snapshot:TeamSnapshot,container:HTMLElement):void {
 const sc=sessionScope(snapshot),runId=sc.latestRunTasks[0]?.runId,run=snapshot.runs.find((r)=>r.id === runId)
 const pr=selectFlowProjection(sc.latestRunTasks,run?.taskIds,true),byId=new Map<string,TeamTask>(sc.latestRunTasks.map((t)=>[t.id,t]))
 const rt:TeamTask[]=pr.order.flatMap((id:string)=>byId.get(id) ?? []),act=rt.filter((t)=>t.status === "running").length,wt=rt.filter((t)=>t.status === "waiting_approval").length
 const out:any[]=[dv("flow-head",dv("",sp("eyebrow","TASK FLOW"),h("h1",{},"任务流程"),h("p",{class:"is-tabular"},sc.fallback ? "当前会话暂无任务。" :`${act} 执行中 · ${wt} 待授权`)),dv("flow-head-tools",buildExecIndicator(snapshot,rt)))]
 const pd=collectStickyApprovalItems(sc.tasks)
 if(pd.length) out.push(buildStickyApprovalBar(app,pd))
 for(const t of sc.tasks) if(t.watchdogPrompt) {const b=buildWatchdogPromptBar(app,t); if(b) out.push(b)}
 if(!sc.tasks.length) {
  out.push(emptyState({icon:"branch",title:"当前会话还没有任务",body:"派发任务后显示流程与授权。"}))
} else if(rt.length) {
  const sel=app.selectedTaskId && rt.some((t)=>t.id === app.selectedTaskId) ? app.selectedTaskId :undefined,fr={title:run?.title || rt[0].providerName || "最近任务",tasks:rt,lanes:buildLanes(rt,pr)}
  const c=ensureFlowCanvas(app)
  out.push(dv("flow-board",h("section",{class:"flow-run is-canvas"},buildRoot(fr,act,wt),h("div",{class:"flow-connector","aria-hidden":"true"},h("i"),h("i")),c.root)))
  syncCanvas(app,c,fr,pr,sel)
}
 container.append(...out)
}

export interface FlowDrawerController {
 root: HTMLElement
 isOpen(): boolean
 toggle(open?: boolean): boolean
 sync(snapshot: TeamSnapshot | null, view: string, settingsOpen: boolean): void
}

/**
 * Right-side on-demand flow drawer for the chat workbench.
 * Collapsed: 44px rail with active / pending-approval badge; expanded: 320px
 * with the full multi-task DAG and approval flow. The main `view=flow` route
 * still renders through `renderFlow` unchanged.
 */
export function createFlowDrawer(app:App):FlowDrawerController {
 const root=h("aside",{class:"flow-drawer",id:"flow-drawer",ds:{flowDrawer:""},"aria-label":"任务流程抽屉"})
 root.dataset.open="false"
 const badge=h("span",{class:"flow-chip flow-drawer-badge",ds:{flowDrawerBadge:""}})
 badge.hidden=true
 const rail=h("button",{type:"button",class:"btn btn-quiet btn-small flow-drawer-rail flow-drawer-toggle",ds:{flowDrawerRail:""},"aria-controls":"flow-drawer","aria-expanded":"false","aria-label":"展开任务流程"},icon("branch",16),h("span",{class:"flow-drawer-rail-label"},"流程"),badge)
 const body=h("div",{class:"flow-drawer-body"})
 body.hidden=true
 const close=h("button",{type:"button",class:"btn btn-quiet btn-small flow-drawer-close",onClick:()=>app.toggleFlowDrawer(false)},"收起")
 body.append(h("div",{class:"flow-drawer-head"},h("strong",{},"任务流程"),close))
 const content=h("div",{class:"flow-drawer-scroll",ds:{flowDrawerContent:""}})
 body.append(content)
 root.append(rail,body)

 let open=false,lastSnap:TeamSnapshot|null=null
 const syncChrome=():void=>{
  root.dataset.open=String(open);root.classList.toggle("is-open",open);root.classList.toggle("is-expanded",open)
  body.hidden=!open;rail.setAttribute("aria-expanded",String(open))
 }
 const renderBody=():void=>{
  if(!open||!lastSnap||root.hidden)return
  content.replaceChildren()
  renderFlow(app,lastSnap,content)
 }
 const sync=(snapshot:TeamSnapshot|null,view:string,settingsOpen:boolean):void=>{
  lastSnap=snapshot
  const visible=view==="chat"&&!settingsOpen&&Boolean(snapshot)
  root.hidden=!visible
  if(!visible){if(open){open=false;syncChrome()}content.replaceChildren();return}
  const sc=sessionScope(snapshot),tasks=sc.tasks
  const active=tasks.filter((t)=>t.status==="running"||t.status==="queued"||t.status==="waiting_approval").length
  const pending=collectStickyApprovalItems(tasks).length
  root.dataset.activeCount=String(active)
  root.dataset.pendingCount=String(pending)
  const tip=active||pending?`${active} 活跃${pending?` · ${pending} 待审`:""}`:""
  badge.hidden=!tip;badge.textContent=tip?pending?`${pending}!`:String(active):"";badge.title=tip
  rail.title=tip?`展开任务流程（${tip}）`:"展开任务流程"
  rail.dataset.badge=pending?"pending":"active"
  syncChrome()
  renderBody()
 }
 rail.addEventListener("click",()=>{if(app.toggleFlowDrawer)app.toggleFlowDrawer()})
 const toggle=(next?:boolean):boolean=>{
  const target=next??!open
  if(target&&!lastSnap)return false
  if(target===open){syncChrome();return open}
  open=target
  syncChrome()
  if(!open){content.replaceChildren()}
  else renderBody()
  return open
 }
 return {root,isOpen:()=>open,toggle,sync}
}
