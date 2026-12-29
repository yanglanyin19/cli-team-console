import type*as T from"../shared/types.js"
import type{TaskUsageSummary}from"../shared/usage.js"
import{extractCallToolError,unwrapStructured}from"./bridge.js"
import{BUILTIN_PROVIDER_ORDER}from"./assets.js"
import{migrateThemePreset}from"./theme.js"
import{normalizeCliInvocationError}from"../shared/cli-error.js"
type R=Record<string,any>
const st=(v:unknown,f=""):string=>(typeof v==="string"?v:f)
const opt=(v:unknown):string|undefined=>st(v)||undefined
const nb=(v:unknown,f=0):number=>(typeof v==="number"&&Number.isFinite(v)?v:f)
const ar=(v:unknown):any[]=>(Array.isArray(v)?v:[])
const ir=(v:unknown):v is R=>typeof v==="object"&&v!==null&&!Array.isArray(v)
const rc=(v:unknown):R=>(ir(v)?v:{})
const strs=(v:unknown):string[]=>ar(v).filter((x):x is string=>typeof x==="string")
const ne=<X>(a:X[]):X[]|undefined=>(a.length?a:undefined)
const one=<const X extends string>(v:unknown,list:readonly X[]):X|undefined=>(list.includes(v as X)?v as X:undefined)
const pick=<const X extends string>(v:unknown,list:readonly X[],d:X):X=>one(v,list)??d
const nn=(v:unknown,f=0):number=>Math.max(0,nb(v,f))
const clamp=(lo:number,hi:number,v:number):number=>Math.min(hi,Math.max(lo,v))
const comp=<X>(v:unknown,fn:(x:any,i:number)=>X|null|undefined):X[]=>ar(v).map((x,i)=>fn(x,i)).filter((x):x is X=>x!=null)
const put=<X extends object>(o:X,kv:R):X=>{for(const k in kv)if(kv[k]!==undefined)(o as R)[k]=kv[k];return o}
const mRec=(v:unknown,fn:(x:unknown,k:string)=>unknown,skip=false):R|undefined=>{
const o:R={}
for(const[k,x]of Object.entries(rc(v))){const r=fn(x,k);if(r!=null)o[k]=r}
return skip&&!Object.keys(o).length?undefined:o
}
const EN:Record<string,readonly string[]>={
ts:["queued","running","waiting_approval","succeeded","failed","cancelled","interrupted","blocked_by_upstream"],
ev:["status","message","tool","result","error","raw"],ph:["queued","starting","working","reviewing","finishing","done"],
rm:["native","context","none"],ex:["serial","parallel","standalone"],rl:["read","edit"],
ds:["env_cli_team","env_qoder","qoder_home","xdg"],sp:["strict","scoped","unrestricted"],
iu:["yes","conditional","no"],au:["logged_in","logged_out","unsupported"],hs:["installed","missing","broken"],
sr:["host","live","cache","stale-cache"],pd:["aligned","drift","unverified"],
dl:["allow","deny"],rl2:["low_risk","high_risk"],
ac:["host","user"],df:["completed","failed","cancelled"],pf:["assistant","user","system","tool"],
og:["vendor","user","configured","custom"],bl:["free","paid","unknown"],cs:["user","config","unknown"],sk:["trusted","host","cli"],
usg:["verified","partial","unreported"],dp:["reasoningEffort","contextWindow"],
}
function N(v:R,spec:string,defs:R={},fb?:R):any{
const o:R={}
for(const tok of spec.split(" ")){
const[k,t="",a]=tok.split(":"),val=v[k],fv=fb?.[k],d=defs[k]??""
switch(t){
case"":o[k]=st(val,d);break
case"?":o[k]=st(val,d)||undefined;break
case"~":o[k]=st(val,st(fv,d));break
case"?~":o[k]=st(val,st(fv,d))||undefined;break
case"[]":o[k]=strs(val);break
case"[]?":o[k]=Array.isArray(val)?strs(val):undefined;break
case"b":o[k]=val===true;break
case"B":o[k]=val===true?true:undefined;break
case"b~":o[k]=val===true?true:fv;break
case"=":o[k]=typeof val==="number"?val:undefined;break
case"C":o[k]=Number.isFinite(val)?val:undefined;break
case"I":o[k]=Number.isInteger(val)?val:undefined;break
case"p":o[k]=Number.isInteger(val)&&val>0?val:undefined;break
case"e":o[k]=one(val,EN[a]);break
case"E":o[k]=one(val,EN[a])??d;break
case"o":o[k]=FN[a](val);break
case"O":o[k]=FN[a](val)??fv;break
case"A":o[k]=Array.isArray(val)?comp(val,FN[a]):fv;break
}
}
return o
}
export const DEFAULT_UI_FEATURES:T.FeatureFlags={antigravityAcpTransport:false,doubaoAcpTransport:false,opencodeAcpTransport:false,taskWatchdog:true}
export const UI_USER_SWITCHES:ReadonlyArray<{name:keyof T.FeatureFlags;label:string;description:string;defaultEnabled:boolean}>=[
{name:"antigravityAcpTransport",label:"Antigravity ACP 通道",description:"开启实时审批与单会话热复用。",defaultEnabled:false},
{name:"doubaoAcpTransport",label:"豆包 ACP 通道",description:"开启单会话热复用，不支持时回退。",defaultEnabled:false},
{name:"taskWatchdog",label:"任务看门狗与恢复",description:"静默只提示不自动杀，保留现场供重试或接盘。",defaultEnabled:true},
{name:"opencodeAcpTransport",label:"OpenCode ACP 通道",description:"开启 opencode acp stdio 热复用，失败显式回退。",defaultEnabled:false},
]
export class DataError extends Error{constructor(m:string){super(m);this.name="DataError"}}
export const MAX_GLOBAL_PARALLEL=32
export const MAX_PER_PROVIDER_PARALLEL=16
export const DEFAULT_PER_PROVIDER_PARALLEL=2
type UiConfig=T.TeamConfig&{maxParallelPerProvider?:number}
type UiScheduler=T.TeamSnapshot["scheduler"]&{maxParallelPerProvider:number;activeByProvider?:Record<string,number>;readOnlyMode?:boolean;readOnlyReason?:string}
type UiTask=T.TeamTask&{instanceNumber?:number;scopePaths?:string[];modifiedFiles?:string[];crossModifiedFiles?:string[];origin?:"delegate"|"chat";acpWarmActive?:boolean}
function nUiFeatures(v:unknown):T.FeatureFlags{
const out={...DEFAULT_UI_FEATURES},r=rc(v)
for(const k of Object.keys(DEFAULT_UI_FEATURES)as Array<keyof T.FeatureFlags>)if(typeof r[k]==="boolean")out[k]=r[k]
return out
}
function nUsage(v:unknown):TaskUsageSummary|undefined{
if(!ir(v)||!one(v.status,EN.usg)||!st(v.providerId))return
const cnt=(x:unknown)=>(typeof x==="number"&&Number.isFinite(x)&&x>=0?x:undefined)
const a=cnt(v.input),b=cnt(v.cacheRead),c=cnt(v.cacheCreation),e=cnt(v.output)
if(a===undefined||b===undefined||c===undefined||e===undefined)return
const hr=v.cacheHitRate,den=a+b+c
return put({status:v.status,providerId:st(v.providerId),input:a,cacheRead:b,cacheCreation:c,output:e,cacheHitRate:typeof hr==="number"&&Number.isFinite(hr)?hr:hr===null?null:den>0?b/den:null,updatedAt:typeof v.updatedAt==="string"?v.updatedAt:new Date().toISOString()},{reasoning:cnt(v.reasoning)})
}
const memberFields=(v:R,pid:string)=>({...N(v,"capabilities:[] promptProfile defaultSkillIds:[] avatarConfig:o:av"),memberId:st(v.memberId),providerId:pid,displayName:st(v.displayName,pid),role:st(v.role,"通用成员"),contextScope:v.contextScope==="current_session"||v.contextScope==="upstream_summary"?v.contextScope:"none"})
const FN:Record<string,(x:unknown)=>any>={
cli:normalizeCliInvocationError,av:nAvatar,cmd:nCmd,cu:nCustom,pp:nPerm,us:nUsage,
ap:normalizeApproval,dp:nDegr,pd:nPd,ms:nMs,
}
function nCmd(v:unknown):T.ProviderCommands{
const r=rc(v),o=N(r,"version:[] auth:[] update:[]")
for(const k of["install","checkUpdate","quota","models"])if(Array.isArray(r[k]))o[k]=strs(r[k])
return o as unknown as T.ProviderCommands
}
function nCustom(v:unknown):T.CustomProviderConfig|undefined{
if(!ir(v))return
return{...N(v,"id name executable args:[] modelFlag:? resumeFlag:? color installUrl:? homepageUrl:? updateUrl:?"),promptMode:v.promptMode==="stdin"?"stdin":"arg",outputFormat:v.outputFormat==="ndjson"?"ndjson":"text",keepStdinOpen:v.keepStdinOpen===true?true:undefined}as T.CustomProviderConfig
}
function nAvatar(v:unknown):T.AvatarConfig|undefined{
if(!ir(v))return
return put({source:v.source==="custom"?"custom":"builtin"}as T.AvatarConfig,{...N(v,"builtinId:? customFile:? contentHash:? updatedAt:C")})
}
function nPerm(v:unknown):T.ProviderConfig["permissionPolicy"]{
return ir(v)?{...v as NonNullable<T.ProviderConfig["permissionPolicy"]>,profile:pick(v.profile,EN.sp,"scoped") as T.AntigravityPermissionProfile}:undefined
}
function nPd(v:unknown):T.PermissionDenial[]|undefined{
if(!Array.isArray(v))return
return ne(v.filter(i=>ir(i)&&st(i.action)))as T.PermissionDenial[]|undefined
}
function nProvider(id:string,v:unknown):T.ProviderConfig{
const r=rc(v),cm=strs(r.customModels).filter(s=>s.trim()&&!s.trim().startsWith("-")).slice(0,64)
return put({...N(r,"name executable model reasoningEffort:? contextWindow:? color avatarAsset:? installUrl homepageUrl updateUrl individualUseNotice:? updateCheckNote:? avatar:o:av custom:o:cu permissionPolicy:o:pp commands:o:cmd"),id,name:st(r.name,id),enabled:r.enabled!==false,individualUse:one(r.individualUse,EN.iu)},{customModels:ne(cm)})as T.ProviderConfig
}
function nMs(v:unknown):T.MemberSnapshot|undefined{
return ir(v)&&st(v.memberId)&&st(v.providerId)?Object.freeze({...memberFields(v,st(v.providerId)),frozenAt:st(v.frozenAt)}):undefined
}
function nMember(memberId:string,v:unknown,pids:readonly string[]):T.TeamMember|null{
if(!ir(v)||!pids.includes(st(v.providerId)))return null
const b=memberFields(v,st(v.providerId))
return{...b,memberId,displayName:b.displayName||b.providerId,role:b.role||"通用成员"}
}
function normalizeConfig(v:unknown):UiConfig{
if(!ir(v))throw new DataError("快照缺少 config")
if(!ir(v.providers)||Object.keys(v.providers).length===0)throw new DataError("快照 config.providers 为空")
const providers=mRec(v.providers,(p,id)=>nProvider(id,p))as Record<string,T.ProviderConfig>
const members=mRec(v.members,(m,id)=>nMember(id,m,Object.keys(providers)))as Record<string,T.TeamMember>
const ap=rc(v.appearance),catAssets=mRec(ap.catAssets,x=>typeof x==="string"?x:undefined)as Record<string,string>
const color=(x:unknown)=>(/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(st(x))?st(x):"")
return{...N(v,"trustedSkillDirectories:[] avatar:o:av"),version:1,selectionMode:v.selectionMode==="manual"?"manual":"auto",maxParallel:clamp(1,MAX_GLOBAL_PARALLEL,Math.round(nb(v.maxParallel,3))),maxParallelPerProvider:clamp(1,MAX_PER_PROVIDER_PARALLEL,Math.round(nb(v.maxParallelPerProvider,DEFAULT_PER_PROVIDER_PARALLEL))),defaultView:v.defaultView==="flow"?"flow":"chat",dialogLayout:v.dialogLayout==="right"?"right":"bottom",chatSendKey:v.chatSendKey==="mod-enter"?"mod-enter":"enter",appearance:{catAssets,theme:migrateThemePreset(ap.theme),accentColor:color(ap.accentColor),backgroundColor:color(ap.backgroundColor),surfaceColor:color(ap.surfaceColor)},providers,members}as UiConfig
}
function nEvent(v:unknown,index:number):T.TaskEvent|null{
return ir(v)?{...N(v,"at role:e:pf text cliError:o:cli"),seq:nb(v.seq,index+1),type:pick(v.type,EN.ev,"raw"),data:ir(v.data)?v.data:undefined}as T.TaskEvent:null
}
export function normalizeApproval(v:unknown):T.TaskApproval|undefined{
if(!ir(v)||typeof v.id!=="string"||typeof v.question!=="string")return
const base={...N(v,"id question command:? requestedAt resolvedAt:?"),status:v.status==="approved"||v.status==="denied"?v.status:"pending",decision:one(v.decision,EN.dl)}
return put(base,{riskLevel:one(v.riskLevel,EN.rl2),riskReasons:ne(strs(v.riskReasons).filter(Boolean)),hostAssessment:opt(v.hostAssessment),actor:one(v.actor,EN.ac),escalatedToUser:v.escalatedToUser===true?true:undefined,batchDigest:opt(v.batchDigest)})as T.TaskApproval
}
function nDegr(v:unknown):T.TeamTask["degradedParams"]{
if(!Array.isArray(v))return
return ne(v.filter(i=>ir(i)&&one(i.field,EN.dp)&&st(i.from)))as T.TeamTask["degradedParams"]
}
function nReceipt(v:unknown):T.ExecutionReceipt|undefined{
if(!ir(v))return
const tr=one(v.transport,["headless","acp"]as const),rm=one(v.resumeMode,EN.rm)
if(!tr||!rm)return
return put({transport:tr,resumeMode:rm,updatedAt:st(v.updatedAt,new Date().toISOString())},{requestedModel:opt(v.requestedModel),effectiveModel:opt(v.effectiveModel),sessionDrifted:typeof v.sessionDrifted==="boolean"?v.sessionDrifted:undefined,expectedSessionId:opt(v.expectedSessionId),actualSessionId:opt(v.actualSessionId),fallbackReason:opt(v.fallbackReason),degradedReasons:ne(strs(v.degradedReasons))})as T.ExecutionReceipt
}
function nTask(value:unknown,fallback?:T.TeamTask):UiTask|null{
if(!ir(value))return null
const v=value,fb=rc(fallback),pg=rc(v.progress),pfb=rc(fb.progress)
const evs=comp(v.events,nEvent)
if(!st(v.id,st(fb.id)))return null
const defs={mode:st(fb.mode,"read"),status:st(fb.status,"queued"),resumeMode:st(fb.resumeMode,"none"),executionMode:"standalone",title:"未命名任务"}
const wp=v.watchdogPrompt,wd=ir(wp)&&typeof wp.id==="string"?wp:wp==null?undefined:fb.watchdogPrompt||undefined
const o={...N(v,"id:~ runId:~ providerId:~ providerName:~ prompt:~ model:~ createdAt:~ cwd:~ title:~ sessionId:?~ reasoningEffort:?~ contextWindow:?~ startedAt:? finishedAt:? worktreePath:? branch:? providerSessionId:? driftedSessionId:? result:? error:? skillIds:[] injectedSkills:[] dependsOn:[] mode:E:rl status:E:ts resumeMode:E:rm executionMode:E:ex order:I instanceNumber:p approval:O:ap pendingApprovals:A:ap degradedParams:O:dp exitCode:= blockedByUpstream:[]? permissionDenials:O:pd memberSnapshot:O:ms usage:O:us promptTruncated:b~ resultTruncated:b~ watchdogTerminated:B hostIsolated:B",defs,fb),
events:evs.length>0?evs.sort((a,b)=>a.seq-b.seq):Array.isArray(fb.events)?fb.events:[],
attempt:Number.isInteger(v.attempt)&&v.attempt>=1?v.attempt:1,
progress:{phase:pick(pg.phase,EN.ph,pick(pfb.phase,EN.ph,"queued")),label:st(pg.label,st(pfb.label))},
}
for(const k of["scopePaths","modifiedFiles","crossModifiedFiles"]){const a=strs(v[k]);if(a.length)o[k]=a}
return put(o,{
origin:v.origin==="chat"||v.origin==="delegate"?v.origin:opt(fb.origin),
acpWarmActive:typeof v.acpWarmActive==="boolean"?v.acpWarmActive:fb.acpWarmActive,
watchdogPrompt:wd,
modelSnapshot:ir(v.modelSnapshot)&&typeof v.modelSnapshot.model==="string"?v.modelSnapshot:fb.modelSnapshot,
executionReceipt:nReceipt(v.executionReceipt)??fb.executionReceipt,
})as UiTask
}
function nRun(v:unknown):T.TeamRun|null{
return ir(v)&&st(v.id)?{...N(v,"id title createdAt taskIds:[] status:E:df executionMode:E:ex",{title:"未命名批次",status:"running",executionMode:"standalone"}),}:null as T.TeamRun|null
}
function nHealth(value:unknown,providerId:string):T.ProviderHealth{
const r=rc(value)
return put({...N(r,"executablePath:? version:? installState:e:hs packagePath:? repairable:b detectionNote:? authDetail:? checkedAt:?"),providerId,installed:r.installed===true,auth:pick(r.auth,EN.au,"unknown"),quota:ir(r.quota)?r.quota:undefined,update:ir(r.update)?r.update:undefined,capabilities:ir(r.capabilities)?r.capabilities:undefined},{source:one(r.source,EN.sr),cachedAt:opt(r.cachedAt),protocolDrift:ir(r.protocolDrift)&&one(r.protocolDrift.status,EN.pd)?r.protocolDrift:undefined})as T.ProviderHealth
}
function nJob(v:unknown):T.ProviderInstallJob|null{
if(!ir(v)||!st(v.providerId)||(v.kind!=="update"&&v.kind!=="install"))return null
const pid=st(v.providerId),lines=comp(v.lines,(l,i)=>ir(l)?{...N(l,"at text"),seq:nb(l.seq,i+1),stream:l.stream==="stderr"?"stderr":l.stream==="system"?"system":"stdout"}:null)
return{...N(v,"command finishedAt:? error:?"),id:st(v.id,`job_${pid}`), providerId: pid, kind: v.kind, status: v.status === "succeeded" || v.status === "failed" ? v.status : "running", lines, startedAt: st(v.startedAt), exitCode: typeof v.exitCode === "number" ? v.exitCode : v.exitCode === null ? null : undefined, health: ir(v.health) ? nHealth(v.health, pid) : undefined} as T.ProviderInstallJob
}
function nServerId(v: unknown): T.ServerIdentity | undefined {
  return ir(v) && typeof v.pid === "number" && Number.isFinite(v.pid) && st(v.dataDir) && st(v.pluginRoot) && EN.ds.includes(st(v.dataDirSource)) ? {...N(v, "pid:= pidStartTime startedAt pluginRoot dataDir sessionId:?"), dataDirSource: v.dataDirSource} as T.ServerIdentity : undefined
}
function nScheduler(v: unknown, fbMax: number): UiScheduler {
  const r = rc(v)
  return put({maxParallel: clamp(1, MAX_GLOBAL_PARALLEL, nb(r.maxParallel, fbMax || 1)), runningCount: nn(r.runningCount), queuedCount: nn(r.queuedCount), activeCwds: strs(r.activeCwds), cwdBlockedQueued: nn(r.cwdBlockedQueued), maxParallelPerProvider: clamp(1, MAX_PER_PROVIDER_PARALLEL, Math.round(nb(r.maxParallelPerProvider, DEFAULT_PER_PROVIDER_PARALLEL)))}, {activeByProvider: mRec(r.activeByProvider, x => { const n = typeof x === "number" ? x : Number(x); return Number.isFinite(n) ? Math.max(0, Math.round(n)) : undefined }, true), readOnlyMode: r.readOnlyMode === true ? true : undefined, readOnlyReason: st(r.readOnlyReason) || undefined}) as UiScheduler
}
function nDelta(v: unknown): T.TeamSnapshot["delta"] {
  if (!ir(v) || v.incremental !== true || !Array.isArray(v.order)) return
  const b = Math.trunc(nb(v.baseRevision, -1)), r = Math.trunc(nb(v.revision, -1))
  return b < 0 || r < 0 ? undefined : {incremental: true, baseRevision: b, revision: r, order: strs(v.order), changedTaskIds: strs(v.changedTaskIds), full: v.full === true}
}
export function normalizeSnapshot(value: unknown): T.TeamSnapshot {
  if (!ir(value)) throw new DataError("team_snapshot 返回了非对象数据")
  const config = normalizeConfig(value.config), assets = rc(value.assets), pf = rc(value._perf)
  const skillCatalog = comp(value.skillCatalog, (e): T.SkillCatalogEntry | null => ir(e) && typeof e.id === "string" ? {...N(e, "id description"), name: st(e.name, st(e.id)), source: pick(e.source, EN.sk, "builtin"), originLabel: opt(e.originLabel), providerId: opt(e.providerId)} : null)
  const wr = strs(value.workspaceRoots)
  return {
    ...(value as T.TeamSnapshot),
    revision: Math.max(0, Math.trunc(nb(value.revision))), config, runs: comp(value.runs, nRun), tasks: comp(value.tasks, t => nTask(t)), health: mRec(value.health, (h, id) => nHealth(h, id)) as Record<string, T.ProviderHealth>,
    installJobs: comp(value.installJobs, nJob), scheduler: nScheduler(value.scheduler, config.maxParallel),
    _perf: Number.isFinite(nb(pf.totalMs, NaN)) ? {refreshMs: nb(pf.refreshMs), snapshotMs: nb(pf.snapshotMs), totalMs: nb(pf.totalMs), taskCount: nb(pf.taskCount)} : undefined,
    skillCatalog, degradedModules: ne(strs(value.degradedModules).slice(0, 4)), assets: {office: opt(assets.office), cats: mRec(assets.cats, x => typeof x === "string" ? x : undefined) as Record<string, string>, avatars: mRec(assets.avatars, x => nAvatar(x)) as Record<string, T.AvatarConfig>}, features: nUiFeatures(value.features), serverIdentity: nServerId(value.serverIdentity),
    workspaceRoots: wr.length ? wr : undefined, delta: nDelta(value.delta),
  } as T.TeamSnapshot
}
export function applySnapshotDelta(previous: T.TeamSnapshot | null, incoming: T.TeamSnapshot): T.TeamSnapshot | null {
  const d = incoming.delta
  if (!previous || !d || !d.incremental || d.full || previous.cached || (incoming.epoch && previous.epoch && incoming.epoch !== previous.epoch) || d.baseRevision !== previous.revision) return null
  const byId = new Map(previous.tasks.map(t => [t.id, t] as const))
  for (const t of incoming.tasks) byId.set(t.id, t)
  const ord = new Set(d.order)
  if (incoming.tasks.some(t => !ord.has(t.id))) return null
  return {...incoming, tasks: d.order.map(id => byId.get(id)).filter((t): t is T.TeamTask => !!t), delta: undefined}
}
function unwrapTool(result: unknown): R {
  const err = extractCallToolError(result)
  if (err) throw new DataError(err)
  return rc(unwrapStructured(result))
}
export function snapshotFromToolResult(result: unknown): T.TeamSnapshot | null {
  const s = unwrapTool(result)
  for (const c of [s, s.snapshot, s.data, s.result]) if (ir(c) && "config" in c && "tasks" in c) return normalizeSnapshot(c)
  return null
}
export function taskDetailFromToolResult(result: unknown, fallback?: T.TeamTask): T.TeamTask | null {
  const s = unwrapTool(result)
  return nTask(ir(s.task) ? s.task : ir(s.detail) ? s.detail : s, fallback)
}
export function healthFromToolResult(result: unknown, providerId: string): T.ProviderHealth | null {
  const s = unwrapTool(result), c = ir(s.health) ? s.health : ir(s.provider) ? s.provider : s
  return ["installed", "auth", "update", "version"].some(k => k in c) ? nHealth(c, providerId) : null
}
export function providerModelsFromToolResult(result: unknown): Record<string, T.ProviderModels> {
  const s = unwrapTool(result), out: Record<string, T.ProviderModels> = {}
  const norm = (pid: string, v: unknown) => {
    if (!ir(v)) return
    const models = comp(v.models, (e): T.ProviderModelOption | null => ir(e) && st(e.id) ? {...N(e, "id source origin:e:og isDefault:b billing:e:bl contextMax:C"), name: opt(e.name), source: st(e.source, "配置文件"), billingSource: opt(e.billingSource), contextSource: one(e.contextSource, EN.cs)} : null)
    out[pid] = {providerId: pid, configuredModel: opt(v.configuredModel), models, detail: opt(v.detail)}
  }
  for (const [id, v] of Object.entries(rc(s.providers))) norm(id, v)
  if (ir(s.provider)) norm(st(s.provider.providerId), s.provider)
  return out
}
export function providerList(config: T.TeamConfig): T.ProviderConfig[] {
  const known = new Map<string, number>(BUILTIN_PROVIDER_ORDER.map((id, i) => [id, i]))
  return Object.values(config.providers).sort((a, b) => { const ai = known.get(a.id), bi = known.get(b.id); return ai !== undefined || bi !== undefined ? ai === undefined ? 1 : bi === undefined ? -1 : ai - bi : a.name.localeCompare(b.name, "zh-CN") })
}
export function taskForProvider(tasks: T.TeamTask[], providerId: string): T.TeamTask | undefined {
  const rank = (s: T.TaskStatus) => s === "running" ? 0 : s === "waiting_approval" ? 1 : s === "queued" ? 2 : 3
  const time = (t: T.TeamTask) => { const n = new Date(t.createdAt).getTime(); return Number.isNaN(n) ? 0 : n }
  return tasks.filter(t => t.providerId === providerId).sort((a, b) => rank(a.status) - rank(b.status) || time(b) - time(a))[0]
}
export function tasksForProvider(tasks: T.TeamTask[], providerId: string): T.TeamTask[] { return tasks.filter(t => t.providerId === providerId) }
export function isTaskActive(task: T.TeamTask): boolean { return task.status === "queued" || task.status === "running" || task.status === "waiting_approval" }
export function activeTaskCount(tasks: T.TeamTask[]): number { return tasks.filter(isTaskActive).length }
export function summaryCounts(tasks: T.TeamTask[]): {running: number; done: number; failed: number; queued: number} {
  const c = {running: 0, done: 0, failed: 0, queued: 0}, map: R = {running: "running", waiting_approval: "running", succeeded: "done", failed: "failed", queued: "queued"}
  for (const t of tasks) { const k = map[t.status]; if (k) c[k as keyof typeof c]++ }
  return c
}
export function invokedProviders(tasks: T.TeamTask[]): string[] { return [...new Set(tasks.map(t => t.providerId))] }
export interface SessionScope { sessionId?: string; tasks: T.TeamTask[]; latestRunTasks: T.TeamTask[]; fallback: boolean }
export function sessionScope(snapshot: T.TeamSnapshot | null): SessionScope {
  if (!snapshot) return {tasks: [], latestRunTasks: [], fallback: false}
  const byNew = (a: T.TeamTask, b: T.TeamTask) => b.createdAt.localeCompare(a.createdAt), newest = [...snapshot.tasks].sort(byNew)[0]
  let sessionId = snapshot.currentSessionId, tasks = sessionId ? snapshot.tasks.filter(t => t.sessionId === sessionId) : [], fallback = false
  if (!tasks.length) { sessionId = newest?.sessionId; tasks = sessionId ? snapshot.tasks.filter(t => t.sessionId === sessionId) : snapshot.tasks; fallback = Boolean(snapshot.currentSessionId && snapshot.currentSessionId !== sessionId) }
  const rid = [...tasks].sort(byNew)[0]?.runId
  return {sessionId, tasks, latestRunTasks: rid ? tasks.filter(t => t.runId === rid) : [], fallback}
}
