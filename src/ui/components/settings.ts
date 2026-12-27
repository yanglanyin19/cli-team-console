import type { AntigravityPermissionProfile, ProviderConfig, ProviderInstallJob, TeamSnapshot } from "../../shared/types.js"
import { CONTEXT_WINDOW_LABELS, resolveProviderCapabilities } from "../../shared/capabilities.js"
import { PROVIDER_CATALOG, providerCatalogEntry } from "../../shared/providers.js"
import { buildGlobalRulesSnippet, builtinDenyRules, validateExtraAllowCommands } from "../../shared/antigravity-policy.js"
import type { App } from "../app.js"
import { BUILTIN_AVATAR_CHOICES, BUILTIN_AVATAR_LIBRARY, providerColor } from "../assets.js"
import { errorText, unwrapStructured } from "../bridge.js"
import { copyButton, providerAvatar } from "./shared.js"
import { icon, isRecord } from "../dom.js"
import { confirmAction } from "./confirm.js"
import { healthFromToolResult, UI_USER_SWITCHES } from "../model.js"

type Obj=Record<string,unknown>;type Kid=Node|string|false|null|undefined|Obj;type Opt=readonly[string,string]
const P="btn btn-primary btn-small"
function h(tag:string,cls:string,...xs:Kid[]):any{const n=document.createElement(tag);if(cls)n.className=cls;for(const x of xs){if(x==null||x===false)continue;if(typeof x==="object"&&!(x instanceof Node)){for(const k in x){const v=x[k];if(v==null||v===false)continue;if(k==="ds")Object.assign(n.dataset,v);else if(k.startsWith("on"))(n as any)[k]=v;else n.setAttribute(k,String(v))}}else n.append(x)}return n}
const sa=(n:Element,k:string,v:unknown)=>n.setAttribute(k,String(v))
const btn=(label:string,onclick?:()=>void,cls="btn btn-quiet btn-small")=>h("button",cls,{type:"button",onclick},label)
const qp=(app:App,v:Obj,label="已保存")=>app.queueConfigPatch(v,label)
const pv=(id:string,v:Obj)=>({providers:{[id]:v}})
const stLine=(text="",tone="info")=>{const p=h("p",`settings-status tone-${tone}`,{role:"status"},text);p.hidden=!text;return p}
const setSt=(p:any,text:string,tone="info")=>{p.hidden=false;p.className="settings-status tone-"+tone;p.textContent=text}
const blk=(alias:string,...nodes:Kid[])=>h("div","settings-block",{ds:{searchAlias:alias}},...nodes)
const sb=(alias:string,title:string,...nodes:Kid[])=>blk(alias,h("div","settings-section-head",h("h2","settings-section-title",title)),...nodes)
const fold=(label:string,...body:Kid[])=>h("details","settings-fold",h("summary","settings-fold-summary",label),...body)
const pill=(app:App)=>{const s=app.getAutoSaveStatus();return h("span","autosave-pill",{ds:{autosaveScope:"global",autosaveState:s.state},role:"status"},s.text)}
let fid=0
const field=(label:string,node:any)=>{const id="sf"+(++fid);node.id=id;return h("div","field",h("label","field-label",{for:id},label),node)}
const sel=(opts:ReadonlyArray<Opt>,val:string,onChange:(v:string)=>void)=>{const s=h("select","input input-compact",{onchange:()=>onChange(s.value)});for(const[v,t]of opts)s.append(new Option(t,v));s.value=val;return s}
const num=(label:string,val:number,min:number,max:number,onChange:(v:number)=>void)=>{const i=h("input","input input-compact",{type:"number",min,max,step:1,onchange:()=>{const n=+i.value,v=Number.isFinite(n)?Math.min(max,Math.max(min,Math.round(n))):val;i.value=String(v);onChange(v)}});i.value=String(val);return field(label,i)}
const sw=(label:string,checked:boolean,onChange:(v:boolean)=>void)=>{const i=h("input","",{type:"checkbox",onchange:()=>onChange(i.checked)});i.checked=checked;return h("label","settings-switch",i,label)}
const linesOf=(s:string)=>s.split(/\r?\n/).map(x=>x.trim()).filter(Boolean)
const argvStr=(a:string[])=>a.map(x=>/^[A-Za-z0-9_./:@=+,-]+$/.test(x)?x:JSON.stringify(x)).join(" ")
const instTxt=(j?:ProviderInstallJob,hl?:any)=>{const k=j?.kind==="install"?"安装":"更新";return j?.status==="running"?k+"中":j?.status==="failed"?k+"失败":hl?.installState==="broken"||hl?.repairable?"损坏":hl?.installed?(hl.version?"v"+hl.version:"已安装"):hl?"未安装":"未测"}

const TABS=[["teams","CLI 团队","cpu","teams cli 团队"],["appearance","外观","sparkle","theme 主题"],["safety","安全诊断","shield","safety doctor 安全 看门狗"]]as const
type TabKey=typeof TABS[number][0]
const THEMES=[["system","跟随系统",["#141517","#1e2023","#5fd6ae"]],["graphite","石墨黑",["#141517","#1e2023","#5fd6ae"]],["paper","暖白",["#f6f1e7","#fffdf8","#2f8f6b"]],["mist","晨雾",["#eaf0f2","#f7fafb","#3d7f96"]]]as const
const EFF_LABELS:Record<string,string>={none:"无思考",minimal:"极低",low:"低",medium:"中",high:"高",xhigh:"极高",max:"最大"}
const openAvatarPopovers=new Set<string>()
const withSaved=(opts:ReadonlyArray<Opt>,cur:string,label?:string):Opt[]=>cur&&!opts.some(([v])=>v===cur)?[opts[0],[cur,label??cur],...opts.slice(1)]:[...opts]

function providerDefaultsBlock(app:App,p:ProviderConfig,hl:any,disabled:boolean):any{
 const pid=p.id,caps=resolveProviderCapabilities(pid,hl?.version),models=app.providerModels[pid]?.models??[]
 const modelOpts=withSaved([["","跟随 CLI 默认"],...models.map(m=>[m.id,m.name||m.id]as Opt)],p.model)
 const mSel=sel(modelOpts,p.model,v=>qp(app,pv(pid,{model:v}),`${p.name} 默认模型已保存`));mSel.dataset.providerModel=pid;mSel.disabled=disabled;sa(mSel,"aria-label",`${p.name} 默认模型`)
 const mRef=btn("刷新",()=>{mRef.disabled=true;mRef.textContent="刷新中…";void app.loadProviderModels(pid,{force:true}).finally(()=>{if(mRef.isConnected){mRef.disabled=disabled;mRef.textContent="刷新"}})},"btn btn-quiet btn-small provider-model-refresh")
 mRef.dataset.providerModelsRefresh=pid;mRef.disabled=disabled;mRef.title="重新读取本机模型列表"
 const wrap=h("div","provider-defaults",h("div","provider-model-row",mSel,mRef))
 const hasEff=caps.reasoningEfforts.length>0||Boolean(p.reasoningEffort),hasCtx=caps.contextWindows.length>0||Boolean(p.contextWindow)
 if(hasEff||hasCtx){
  const pRow=h("div","provider-param-row")
  if(hasEff){const eOpts=withSaved([["","默认强度"],...caps.reasoningEfforts.map(v=>[v,EFF_LABELS[v]??v]as Opt)],p.reasoningEffort??"",EFF_LABELS[p.reasoningEffort??""]??p.reasoningEffort);const eSel=sel(eOpts,p.reasoningEffort??"",v=>qp(app,pv(pid,{reasoningEffort:v}),`${p.name} 思考强度已保存`));eSel.dataset.providerEffort=pid;eSel.disabled=disabled;sa(eSel,"aria-label",`${p.name} 默认思考强度`);pRow.append(eSel)}
  if(hasCtx){const cOpts=withSaved([["","默认上下文"],...caps.contextWindows.map(v=>[v,CONTEXT_WINDOW_LABELS[v]??v]as Opt)],p.contextWindow??"",CONTEXT_WINDOW_LABELS[p.contextWindow??""]??p.contextWindow);const cSel=sel(cOpts,p.contextWindow??"",v=>qp(app,pv(pid,{contextWindow:v}),`${p.name} 上下文已保存`));cSel.dataset.providerContext=pid;cSel.disabled=disabled;sa(cSel,"aria-label",`${p.name} 默认上下文`);pRow.append(cSel)}
  wrap.append(pRow)
 }
 return wrap
}

function providerCard(app:App,p:ProviderConfig,snap:TeamSnapshot):any{
 const hl=snap.health[p.id],job=snap.installJobs.find(i=>i.providerId===p.id),exp=app.expandedProviders.has(p.id),busy=app.configBusy,ro=snap.scheduler?.readOnlyMode===true,dis=busy||ro,status=stLine(),pid=p.id,runJob=job?.status==="running",showInlineDefaults=p.enabled&&hl?.installed!==false
 const card=h("article","provider-card"+(exp?" is-expanded":""),{ds:{providerId:pid,installStatus:runJob?"installing":hl?.installState==="broken"?"broken":hl?.installed?"installed":hl?"missing":"unknown"}})
 card.style.setProperty("--provider-color",providerColor(pid,p.color))
 const avOpen=openAvatarPopovers.has(pid)
 const avPop=h("div","provider-avatar-popover",{ds:{avatarPopover:pid}});avPop.hidden=!avOpen
 const avBtn=h("button","provider-avatar-trigger",{type:"button",title:"点击更换头像","aria-label":`更换 ${p.name} 头像`,"aria-expanded":avOpen,disabled:dis,ds:{avatarTrigger:pid}},providerAvatar(app,p,30))
 const setAvOpen=(open:boolean)=>{open?openAvatarPopovers.add(pid):openAvatarPopovers.delete(pid);avPop.hidden=!open;sa(avBtn,"aria-expanded",open)}
 avBtn.onclick=(e:Event)=>{e.stopPropagation();setAvOpen(avPop.hidden)}
 const tb=h("button","provider-head-toggle",{type:"button"}),body=h("div","provider-body");body.hidden=!exp
 sa(tb,"aria-expanded",exp);tb.append(h("span","provider-identity",`${p.name} · ${pid}`),h("span","mini-badge",instTxt(job,hl)))
 const en=sw("启用",p.enabled,on=>qp(app,pv(pid,{enabled:on}),`已${on?"启用":"停用"} ${p.name}`)),ein=en.querySelector("input")!;ein.disabled=dis;sa(ein,"aria-label",`启用 ${p.name}`)
 tb.onclick=()=>{const n=!app.expandedProviders.has(pid);n?app.expandedProviders.add(pid):app.expandedProviders.delete(pid);body.hidden=!n;sa(tb,"aria-expanded",n);card.classList.toggle("is-expanded",n)}

 const av=h("div","avatar-library"),actB=p.avatar?.source==="builtin"?p.avatar.builtinId:undefined
 const avTask=(pr:Promise<unknown>,msg:string)=>void pr.then(()=>{setAvOpen(false);setSt(status,msg,"success");return app.refreshNow(true)}).catch(e=>setSt(status,errorText(e),"error"))
 for(const id of BUILTIN_AVATAR_CHOICES)av.append(h("button",`avatar-choice${actB===id?" is-active":""}`,{type:"button","aria-label":id,disabled:dis,onclick:()=>avTask(app.tool("team_avatar_select",{providerId:pid,builtinId:id},"write"),"已切换")},h("img","",{src:BUILTIN_AVATAR_LIBRARY[id],width:24,height:24})))
 const rst=btn("恢复默认",()=>void confirmAction({title:"恢复默认头像？",message:p.name,confirmLabel:"恢复",danger:true}).then(ok=>{if(ok)avTask(app.tool("team_avatar_select",{providerId:pid},"write"),"已恢复默认")}));rst.disabled=dis
 const avClose=btn("关闭",()=>setAvOpen(false))
 avPop.append(h("div","provider-avatar-popover-head",h("span","field-label","选择头像"),h("div","provider-avatar-popover-actions",rst,avClose)),av)

 const defaults=providerDefaultsBlock(app,p,hl,dis)
 const customModel=h("input","input input-compact",{type:"text",placeholder:"自定义模型 ID（留空则使用下拉/默认）",disabled:dis,ds:{providerModelInput:pid},onchange:()=>qp(app,pv(pid,{model:customModel.value.trim()}),`${p.name} 默认模型已保存`)});customModel.value=p.model??"";customModel.spellcheck=false
 card.append(h("div","provider-head",h("div","provider-head-main",avBtn,tb),en),avPop,...(showInlineDefaults?[defaults]:[]),body,status)
 if(!showInlineDefaults)body.append(defaults)
 body.append(field("手动模型 ID",customModel))

 const act=(label:string,fn:()=>Promise<unknown>,d=false)=>{const b=btn(label);b.disabled=d;b.onclick=async()=>{b.disabled=true;setSt(status,label+"中…");try{await fn();await app.refreshNow(true);setSt(status,"完成","success")}catch(e){setSt(status,errorText(e),"error")}finally{b.disabled=false}};return b}
 const iCmd=argvStr(p.commands.install??[]),uCmd=argvStr(p.commands.update),probe=(checkUpdate:boolean)=>app.tool("team_provider_probe",{providerId:pid,checkUpdate},"read").then(r=>{const n=healthFromToolResult(r,pid);if(n)app.setHealth(pid,n)})
 const acts=h("div","provider-actions",act("探测",()=>probe(false)),act("检查更新",()=>probe(true)))
 if(iCmd||hl?.installState==="broken"||hl?.repairable)acts.append(act("安装",()=>app.tool("team_provider_install",{providerId:pid},"write"),!iCmd||runJob||dis),copyButton("复制",iCmd,app,"icon-btn tiny"))
 if(uCmd)acts.append(act("更新",()=>app.tool("team_provider_update",{providerId:pid},"write"),runJob||dis))
 if(providerCatalogEntry(pid)?.group==="optional"||p.custom){const rb=btn("移除",()=>void confirmAction({title:`移除 ${p.name}？`,message:"仅从配置移除。",confirmLabel:"移除",danger:true}).then(ok=>{if(ok)void app.removeOptionalProvider(pid,p.name)}));rb.disabled=dis;acts.append(rb)}
 body.append(acts)
 return card
}

function customForm(app:App):any{
 const ins:Obj={},g=h("div","form-grid two")
 for(const[k,l,ph]of[["id","ID","my-cli"],["name","名称","My CLI"],["executable","路径","mycli"]]){const i=h("input","input",{placeholder:ph});g.append(field(l,i));ins[k]=i}
 const err=stLine(),sub=btn("添加 CLI",undefined,P),form=h("form","custom-form",{onsubmit:(e:Event)=>{e.preventDefault();const v=(k:string)=>(ins[k]as HTMLInputElement).value.trim(),id=v("id"),name=v("name"),ex=v("executable")
  if(!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/.test(id)||app.providers.some(p=>p.id===id)){setSt(err,"ID 无效或重复","error");return}
  if(!name||!ex){setSt(err,"名称与路径必填","error");return}
  sub.disabled=true;const base={id,name,executable:ex};void app.saveConfig(pv(id,{...base,enabled:true,model:"",color:"#8a8479",custom:{...base,color:"#8a8479",modelFlag:"--model",args:[],promptMode:"arg",outputFormat:"text"}}),`已添加 ${name}`).then(ok=>{if(!ok)sub.disabled=false})}},g,err,sub)
 sub.type="submit"
 return form
}

function buildTeams(app:App,snap:TeamSnapshot):any{
 const active=app.providers.filter(p=>p.enabled&&snap.health[p.id]?.installed!==false),inactive=app.providers.filter(p=>!active.includes(p))
 const g1=h("div","provider-grid",{ds:{cliGroup:"host"}}),g2=h("div","provider-grid")
 for(const p of active)g1.append(providerCard(app,p,snap));for(const p of inactive)g2.append(providerCard(app,p,snap))
 const extra=h("div","provider-add-row",btn("检查全部更新",()=>void app.checkAllUpdates(false))),avail=PROVIDER_CATALOG.filter(e=>e.group==="optional"&&!app.providers.some(p=>p.id===e.id))
 if(avail.length){const pick=sel(avail.map(e=>[e.id,e.name]as Opt),avail[0].id,()=>{}),add=btn("添加",()=>{add.disabled=true;void app.addOptionalProvider(pick.value,pick.value).then(ok=>{if(!ok)add.disabled=false})});extra.append(pick,add)}
 return h("div","settings-panel-stack",
  sb("providers cli",`已启用 CLI（${active.length}）`,g1),
  blk("providers 可选",fold(`可选 / 未启用（${inactive.length}）`,g2)),
  blk("custom 自定义",fold("添加自定义 CLI",customForm(app))),blk("optional 添加",extra),
  sb("concurrency 并发","并发",h("div","form-grid two",
   num("全局并发",snap.config.maxParallel,1,32,v=>qp(app,{maxParallel:v})),
   num("单 CLI 并发",snap.config.maxParallelPerProvider??2,1,16,v=>qp(app,{maxParallelPerProvider:v})),
   field("派发模式",sel([["auto","自动路由"],["manual","手动选择"]],snap.config.selectionMode,v=>qp(app,{selectionMode:v}))))))
}

function buildAppearance(app:App,snap:TeamSnapshot):any{
 const cfg=snap.config.appearance,grid=h("div","theme-grid",{role:"radiogroup","aria-label":"主题"}),cards:Array<[string,any]>=[]
 let cur=cfg.theme
 function sync(){for(const[id,n]of cards){const on=id===cur;n.classList.toggle("is-active",on);sa(n,"aria-checked",on)}}
 const setTheme=(id:string)=>{cur=id as typeof cur;sync();qp(app,{appearance:{theme:id}},"主题已保存")}
 for(const[id,label,[bg,sf,ac]]of THEMES){const c=btn("",()=>setTheme(id),"theme-card");c.dataset.themeCard=id;sa(c,"role","radio");const s=h("span","theme-swatch");s.style.setProperty("--sw-bg",bg);s.style.setProperty("--sw-surface",sf);s.style.setProperty("--sw-accent",ac);c.append(s,h("span","theme-label",label));cards.push([id,c]);grid.append(c)}
 sync()
 return h("div","settings-panel-stack",sb("appearance theme 主题","主题色板",grid))
}

function agyPolicy(app:App):any{
 const pol=app.snapshot?.config.providers.antigravity?.permissionPolicy
 let profile:AntigravityPermissionProfile=pol?.profile??"scoped",confirmedAt=pol?.unrestrictedConfirmedAt
 const seg=h("div","agy-profile-segmented",{ds:{agyProfile:""},role:"radiogroup"}),warn=h("p","settings-status tone-error",{ds:{agyHighPermission:""},role:"alert"},"跳过权限检查，仅限隔离任务"),ops:any[]=[];warn.hidden=true
 const sync=()=>{for(const b of ops)sa(b,"aria-checked",b.dataset.agyProfileOption===profile);warn.hidden=profile!=="unrestricted"}
 for(const v of["strict","scoped","unrestricted"]as AntigravityPermissionProfile[]){const b=btn(v,()=>{if(v==="unrestricted"){void confirmAction({title:"开启高权限？",message:warn.textContent||"",confirmLabel:"开启",danger:true}).then(ok=>{profile=ok?v:"scoped";confirmedAt=ok?new Date().toISOString():undefined;sync()});return}profile=v;confirmedAt=undefined;sync()},"agy-profile-option"+(v==="unrestricted"?" is-danger":""));sa(b,"role","radio");b.dataset.agyProfileOption=v;ops.push(b);seg.append(b)}
 sync()
 const extra=h("textarea","input textarea",{rows:3,ds:{agyExtraCommands:""}});extra.value=(pol?.extraAllowCommands??[]).join("\n");extra.spellcheck=false
 const rej=h("ul","agy-rejected",{ds:{agyRejected:""}}),deny=builtinDenyRules("win32",{homeDir:"~",taskCwd:"."}),st=stLine()
 const save=h("button",P,{type:"button",ds:{agySave:""},disabled:app.configBusy||app.snapshot?.scheduler.readOnlyMode===true,onclick:()=>{const ck=validateExtraAllowCommands(linesOf(extra.value));rej.textContent=ck.rejected.map(r=>r.reason).join(";");save.disabled=true;void app.saveConfig({providers:{antigravity:{permissionPolicy:{profile,extraAllowCommands:ck.accepted,unrestrictedConfirmedAt:confirmedAt}}}},"策略已保存").then(ok=>{save.disabled=false;setSt(st,ok?"已保存":"失败",ok?"success":"error")})}},"保存策略")
 const snip=buildGlobalRulesSnippet("win32","probe"),sSt=stLine(),cp=h("button","btn btn-quiet btn-small",{type:"button",ds:{agyCopySnippet:""},onclick:()=>{void app.copyText(snip.json,"规则片段");setSt(sSt,"已复制，请手动合并配置。","success")}},"复制片段")
 const sBox=h("details","agy-acp-snippet",{ds:{agyAcpSnippet:""}},h("summary","","ACP 只读规则片段"),h("pre","agy-acp-snippet-json",{ds:{agyAcpSnippetJson:""}},snip.json),cp,sSt)
 if(app.settingsOpenAgySnippet)sBox.open=true;app.settingsOpenAgySnippet=false
 const adv=fold("高级权限与 ACP",h("div","agy-advanced-body",field("额外放行",extra),rej,h("pre","agy-builtin-deny-rules",{ds:{agyBuiltinDeny:""}},deny.join("\n")),sBox));adv.dataset.agyAdvanced=""
 return h("div","provider-permission-editor",seg,warn,save,st,adv)
}

function buildSafety(app:App,snap:TeamSnapshot):any{
 const sws=h("div","settings-switch-list")
 for(const d of UI_USER_SWITCHES){const r=sw("",app.features[d.name],on=>qp(app,{featureOverrides:{[d.name]:on}},`${d.label}已${on?"开启":"关闭"}`)),inp=r.querySelector("input")!;inp.dataset.featureSwitch=d.name;r.append(h("span","settings-switch-text",`${d.label} — ${d.description}`));sws.append(r)}
 const wc=snap.config.watchdog??{},idle=Math.round((wc.idleTimeoutMs??120000)/1000),wPatch=(k:string,v:unknown)=>qp(app,{watchdog:{[k]:v}})
 const wSel=(l:string,opts:Opt[],val:string,k:string)=>field(l,sel(opts,val,v=>wPatch(k,v)))
 const dRun=btn("运行诊断"),dCp=btn("复制摘要"),dOut=h("pre","doctor-output",{ds:{doctorOutput:""}},"点击运行诊断。")
 dRun.dataset.doctorRun="";dCp.dataset.doctorCopy="";dCp.hidden=true;let sum=""
 dRun.onclick=()=>{dRun.disabled=true;void app.tool("team_doctor",{},"read").then(res=>{const sc=unwrapStructured(res),r=isRecord(sc)?sc:({}as Obj);sum=typeof r.sanitizedTextSummary==="string"?r.sanitizedTextSummary:JSON.stringify(r);dOut.textContent=sum;dCp.hidden=!sum}).catch(e=>{dOut.textContent=`失败：${errorText(e)}`}).finally(()=>{dRun.disabled=false})}
 dCp.onclick=()=>{if(sum)void app.copyText(sum,"诊断摘要")}
 return h("div","settings-panel-stack",
  sb("switches","运行开关",sws),
  sb("watchdog 看门狗","看门狗",h("div","form-grid two",
   wSel("模式",[["notify","只提示"],["auto","自动终止"]],wc.mode??"notify","mode"),
   num("提示阈值（秒）",idle,10,3600,v=>wPatch("idleTimeoutMs",v*1000)),
   num("硬上限（秒）",Math.round((wc.autoKillAfterMs??0)/1000),0,7200,v=>{if(v!==0&&v<=idle){app.notify("硬上限须大于提示阈值","warn");return}wPatch("autoKillAfterMs",v*1000)}),
   wSel("多信号判活",[["off","关闭"],["shadow","影子"],["enforce","强制"]],wc.multiSignalMode??"shadow","multiSignalMode"))),
  sb("antigravity 权限","权限策略",agyPolicy(app)),
  blk("doctor 诊断",h("section","settings-section",{ds:{doctorSection:""}},h("h2","settings-section-title","Doctor"),h("div","settings-actions",dRun,dCp),dOut)))
}

export function renderSettings(app:App,snap:TeamSnapshot,container?:any):any{
 const root:HTMLElement=h("div","settings-view settings-hub"),back=btn("返回",()=>app.closeSettings());back.prepend(icon("chevronLeft",12))
 root.append(h("div","settings-header",back,h("div","settings-title",h("h1","","团队设置")),h("div","settings-autosave",pill(app))))
 if(snap.scheduler?.readOnlyMode)root.append(h("div","settings-readonly-bar",{role:"alert",ds:{settingsReadonly:""}},`只读：${snap.scheduler.readOnlyReason||"写入已禁用"}`))
 const search=h("input","input input-compact settings-search",{type:"search",placeholder:"搜索设置…","aria-label":"搜索设置",ds:{settingsSearch:""}});search.value=app.settingsSearch
 const empty=h("p","muted-note settings-empty",{ds:{settingsEmpty:""}},"无匹配项");empty.hidden=true
 root.append(h("div","settings-hub-toolbar",search),empty)
 const nav=h("div","settings-hub-nav",{role:"tablist","aria-orientation":"vertical"}),panels=h("div","settings-hub-panels")
 const tabs=new Map<TabKey,HTMLButtonElement>(),pMap=new Map<TabKey,HTMLElement>()
 const build:Record<TabKey,()=>any>={teams:()=>buildTeams(app,snap),appearance:()=>buildAppearance(app,snap),safety:()=>buildSafety(app,snap)}
 const req=app.settingsFocusSection;app.settingsFocusSection=null
 const okTab=(k:unknown):k is TabKey=>TABS.some(t=>t[0]===k)
 const init=okTab(req)?req:okTab(app.activeSettingsSection)?app.activeSettingsSection:"teams"
 const activate=(key:TabKey,focus=false)=>{app.activeSettingsSection=key;for(const t of tabs.values()){const on=t.dataset.settingsNav===key;sa(t,"aria-selected",on);t.tabIndex=on?0:-1;if(on&&focus)t.focus()}for(const[k,p]of pMap)p.hidden=k!==key}
 for(const[key,label,ic,alias]of TABS){
  const b:HTMLButtonElement=h("button","settings-hub-nav-item",{type:"button",id:`settings-tab-${key}`,role:"tab","aria-controls":`settings-panel-${key}`,ds:{settingsNav:key,searchAlias:alias},onclick:()=>activate(key)})
  b.append(icon(ic,14),label)
  b.onkeydown=(e:KeyboardEvent)=>{const ord=TABS.filter(t=>!tabs.get(t[0])?.hidden).map(t=>t[0]) as TabKey[],i=ord.indexOf(key),nxt=e.key==="ArrowDown"||e.key==="ArrowRight"?ord[(i+1)%ord.length]:e.key==="ArrowUp"||e.key==="ArrowLeft"?ord[(i-1+ord.length)%ord.length]:e.key==="Home"?ord[0]:e.key==="End"?ord[ord.length-1]:undefined;if(nxt){e.preventDefault();activate(nxt,true)}}
  const p:HTMLElement=h("section","settings-hub-panel",{id:`settings-panel-${key}`,role:"tabpanel","aria-labelledby":b.id,ds:{settingsPanel:key}},build[key]());tabs.set(key,b);pMap.set(key,p);nav.append(b);panels.append(p)
 }
 root.append(nav,panels)
 const filter=()=>{const q=search.value.trim().toLowerCase();app.settingsSearch=q;let any=false
  for(const[key,,,alias]of TABS){let hp=false;pMap.get(key)!.querySelectorAll<HTMLElement>("[data-search-alias]").forEach(n=>{const hit=!q||(n.dataset.searchAlias+" "+n.textContent).toLowerCase().includes(q)||alias.includes(q);n.hidden=!hit;if(hit)hp=true})
   tabs.get(key)!.hidden=!!q&&!hp;if(hp)any=true}
  empty.hidden=any;const cur=tabs.get(app.activeSettingsSection as TabKey);activate(cur&&!cur.hidden?app.activeSettingsSection as TabKey:TABS.find(t=>!tabs.get(t[0])?.hidden)?.[0]??"teams")}
 search.oninput=filter;if(app.settingsSearch)filter();else activate(init)
 container?.append(root);return root
}
