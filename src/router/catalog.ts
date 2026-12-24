import { defaultNewChatModelAndEffort, useApp, type AppState, type TabState } from "../app-store";
import { bridge, type HistoryTarget, type ModelInfo } from "../bridge";
import { HARNESSES, type HarnessId } from "../harness";
import { msg } from "../locale";
import { activeProviderProfile, profileModelAliases, resolveCatalogModels } from "../provider/model-catalog";
import { groupOf, groups, recentSteps, taskTitle } from "../tasks";
import { acpRouterConfigKeys, effortOptionsFor } from "./effort";
import { routerPath, type Reference } from "./ledger";

export function modelsFor(state:AppState, agent:HarnessId) {
  if (agent==="claude") return resolveCatalogModels(state).map(m=>({value:m.value,label:m.displayName}));
  const catalog = state.harnessCatalog[agent];
  const options = catalog?.configOptions.find(o=>(o.category??o.id)==="model")?.options;
  return catalog?.modelCapabilities?.map(m=>({value:m.id,label:m.name})) ??
    options?.map(m=>({value:m.value,label:m.name})) ?? [];
}

// Only expose model metadata. The CLI may resolve a tier differently from the
// profile (e.g. a context suffix on "default"), so prefer its exact result.
export function workerModelsFor(state: AppState, harness: HarnessId): ModelInfo[] {
  if (harness === "claude") {
    const profile = activeProviderProfile(state.provider);
    const aliases = profile && profileModelAliases(profile);
    return resolveCatalogModels(state).map(({ value, displayName, resolvedModel, supportedEffortLevels }) => ({
      value, displayName, resolvedModel: resolvedModel ?? aliases?.[value],
      supportedEffortLevels: supportedEffortLevels ?? [],
    }));
  }
  return modelsFor(state, harness).map(({ value, label }) => ({
    value, displayName: label,
    supportedEffortLevels: effortOptionsFor(state, harness, value).map(option => option.value),
  }));
}

function matchWorkerModel(models: ModelInfo[], name: string): ModelInfo | undefined {
  const requested = name.trim().toLowerCase();
  const matches = (text?: string) => text?.trim().toLowerCase() === requested;
  const exact = models.find(m => matches(m.value));
  if (exact) return exact;
  const resolved = models.filter(m => matches(m.resolvedModel));
  const candidates = resolved.length ? resolved : models.filter(m => matches(m.displayName));
  if (new Set(candidates.map(m => m.resolvedModel ?? m.value)).size > 1)
    throw new Error("多个模型的显示名称相同，请明确指定模型标识");
  // Prefer an explicit tier over a mutable default for the same model.
  return candidates.find(m => m.value !== "default") ?? candidates[0];
}

export function resolveWorkerSelection(state: AppState, harness: HarnessId, model?: string, effort?: string) {
  let selected: ModelInfo | undefined;
  if (model) {
    const models = workerModelsFor(state, harness);
    selected = matchWorkerModel(models, model);
    // Older tool callers may send both settings in the model field. First
    // try the full name, since display names themselves may contain spaces.
    const pair = !selected && !effort && model.trim().match(/^(.+)\s+(\S+)$/);
    if (pair) {
      selected = matchWorkerModel(models, pair[1]);
      effort = pair[2];
    }
    if (!selected) throw new Error("所选模型不可用，请用 list_workspaces 查看当前模型");
  }
  if (!effort) return { model: selected?.value };
  const requested = effort.trim().toLowerCase();
  let supported = selected?.supportedEffortLevels ?? [];
  if (!selected) {
    const current = harness === "claude"
      ? defaultNewChatModelAndEffort(state).model ?? "default"
      : state.acpDefaults[harness]?.[acpRouterConfigKeys(state, harness).modelKey] ?? "";
    supported = effortOptionsFor(state, harness, current).map(option => option.value);
  }
  const level = supported.find(v => v.toLowerCase() === requested);
  if (!level) throw new Error(`所选模型不支持该推理强度。可选强度为 ${supported.join(", ") || "无"}`);
  return { model: selected?.value, effort: level };
}

export function protectedPaths(state=useApp.getState()) {
  return [...new Set([...state.recentProjects, ...state.workspace.managedProjects, state.welcomeTab.cwd,
    ...state.workspace.worktreeSpaces.flatMap(w=>[w.parentCwd,w.path]),
    ...state.sessions.map(s=>s.cwd), ...Object.values(state.tabs).map(t=>t.cwd)
  ].filter(p=>p && !routerPath(p)))];
}

export function matchesRef(t:TabState, ref:Reference) {
  return t.cwd === ref.cwd && t.harness===ref.harness &&
    (ref.nativeId ? t.chat.sessionId === ref.nativeId : t.id === ref.tabId);
}

export function findTab(ref:Reference,state=useApp.getState()) {
  return Object.values(state.tabs).find(t=>matchesRef(t,ref));
}

export function findSummary(ref:Reference,state=useApp.getState()) {
  return state.sessions.find(s=>s.id===ref.nativeId && s.cwd===ref.cwd && s.harness===ref.harness);
}

export async function openReference(ref:Reference, review?:string) {
  const state = useApp.getState();
  const summary = findSummary(ref,state);
  let tab = findTab(ref,state);
  if (tab) state.selectTab(tab.id);
  else if (summary) {
    await state.openSession(summary);
    tab = findTab(ref);
  }
  if (!tab) return state.showToast(msg("暂时找不到原会话，可能已被移除"),"warn");
  const id = tab.id;
  if (review) return state.openReviewInWorkbench({tabId:id,turnKey:review,source:"turn",scopeHint:"turn"});
  if (ref.turnIndex===undefined) return;
  const until = Date.now()+60000;
  while (Date.now()<until) {
    const live = useApp.getState();
    const t = live.tabs[id];
    if (live.activeTabId!==id || live.tasksOpen || !t) return;
    if (t.chat.status!=="starting" && !t.chat.acp?.replay && !t.task?.restored) {
      if (t.chat.truncatedHistory || t.chat.items.filter(i=>i.kind==="user" && !i.inlineReply).length<=ref.turnIndex)
        return state.showToast(msg("已打开会话，无法定位原轮次"),"info");
      await state.jumpToChatTurn({tabId:id,sessionKey:t.chat.sessionId||id,turnIndex:ref.turnIndex});
      return;
    }
    await new Promise(resolve=>setTimeout(resolve,80));
  }
  state.showToast(msg("原会话仍在加载，暂时无法定位轮次"),"warn");
}

const ids = new Map<string,string>();
function token(key:string) {
  let id = ids.get(key);
  if(!id) { id = crypto.randomUUID(); ids.set(key,id); }
  return id;
}
export function workspaces(state=useApp.getState()) {
  return protectedPaths(state).map(cwd=>{
    const w = state.workspace.worktreeSpaces.find(x=>x.path===cwd);
    return {workspaceId:token("workspace:"+cwd),cwd, name:w?.name ?? cwd.split("/").at(-1)!,parent:w?.parentCwd};
  });
}

type Candidate = { ref:Reference; path?:string; updated:number; tab?:TabState };
export function catalog(state=useApp.getState()) {
  const rows = new Map<string,Candidate>();
  const add = (harness:HarnessId,cwd:string,title:string,time:number,nativeId?:string,tab?:TabState,path?:string) => {
    if (!cwd || routerPath(cwd) || !HARNESSES.some(h => h.id === harness)) return;
    const key = harness+":"+(nativeId||tab?.id);
    const prev = rows.get(key);
    const alias = state.workspace.sessionAliases[nativeId||tab?.id||""];
    const id = token(key);
    rows.set(key, {updated: Math.max(time,prev?.updated??0),path:path||prev?.path,tab,
      ref:{id,harness,cwd,title:alias||tab?.title||prev?.ref.title||title,nativeId,tabId:tab?.id}});
  };
  for (const s of state.sessions) add(s.harness,s.cwd,s.title,s.modifiedAtMs,s.id,undefined,s.path);
  for (const t of Object.values(state.tabs)) add(t.harness,t.cwd,taskTitle(t),t.lastActiveAt,t.chat.sessionId,t);
  return [...rows.values()].sort((a,b)=>b.updated-a.updated);
}

export function explicitlyNames(prompt:string, name:string) {
  if(!name.trim()) return false;
  const pos=prompt.toLowerCase().indexOf(name.toLowerCase());
  if(pos<0) return false;
  const word=(letter?:string)=>/[A-Za-z0-9_]/.test(letter||"");
  return !(word(name[0])&&word(prompt[pos-1])) && !(word(name.at(-1))&&word(prompt[pos+name.length]));
}

export function sameTarget(a:Reference,b:Reference) {
  return a.harness===b.harness && a.cwd===b.cwd && (a.nativeId && b.nativeId
    ? a.nativeId===b.nativeId : !!a.tabId && a.tabId===b.tabId);
}

export function safeText(str:string) {
  return str
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,"[已隐藏]")
    .replace(/\b(sk-[\w-]{12,}|gh[pousr]_\w{12,}|github_pat_\w{12,}|xox[abpr]-[\w-]{8,}|AKIA[0-9A-Z]{16}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}|Bearer\s+\S+)|(password|passwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|credential|token|密码|密钥|口令)\s*[:=：]\s*["']?[^\s,;"'，；]+/gi,"[已隐藏]");
}
function snippet(text:string, query:string) {
  const i = text.toLowerCase().indexOf(query);
  if (i<0) return;
  return safeText(text.slice(Math.max(0,i-70),i+query.length+110));
}
function matchBody(tab:TabState, q:string) {
  let turnIndex = -1;
  let last;
  for(const item of tab.chat.items) {
    if (item.kind==="user" && !item.inlineReply) turnIndex++;
    if (item.kind!=="user" && item.kind!=="assistant") continue;
    const text = item.kind==="user" ? item.text :
      item.blocks.flatMap(b=>b.kind==="text"?[b.text]:[]).join(" ");
    const hit = snippet(text,q);
    if(hit) last = {snippet:hit,turnIndex:turnIndex>=0 ? turnIndex : undefined};
  }
  return last;
}

export function taskDetails(ref:Reference) {
  const state=useApp.getState();
  const tab = findTab(ref,state);
  if(!tab && !findSummary(ref,state)) throw new Error("原会话已失效");
  const group = tab && groupOf(tab);
  const latest = state.completedTasks[ref.harness+":"+(ref.nativeId||ref.tabId)]?.result;
  return {
    sessionId:ref.id,title:ref.title,workspace:ref.cwd,harness:ref.harness,
    status:group ? groups[group] : tab?.task?.paused ? "已暂停" : tab ? "空闲" : "历史会话",
    queued:tab?.queuedPrompts.length, lastActivity:tab?.task?.activity,
    current:group==="running" && tab ? safeText(recentSteps(tab.chat,tab.cwd).current.slice(0,200)) : undefined,
    error:tab?.task?.error && safeText(tab.task.error.slice(0,400)),
    lastSuccess:latest && {at:latest.at,summary:safeText(latest.summary)},
  };
}

export async function searchSessions(query:string, cwd?:string, harness?:string, before?:string,after?:string) {
  const state=useApp.getState();
  const q = query.trim().toLowerCase();
  const min=after ? Date.parse(after) : 0;
  const max=before ? Date.parse(before) : Infinity;
  if (Number.isNaN(min) || Number.isNaN(max)) throw new Error("时间范围无效，请用 ISO 日期");
  const rows=catalog(state).filter(({ref:r,updated})=>updated>=min && updated<=max && (!cwd||r.cwd===cwd) && (!harness||r.harness===harness));
  const hits=new Map<string,{snippet:string;turnIndex?:number}>();
  const targets:HistoryTarget[]=[];
  let partial=0;
  for(const {ref:r,tab,path} of rows) {
    const completed = state.completedTasks[r.harness+":"+(r.nativeId || r.tabId)]?.result;
    const body=q && tab ? matchBody(tab,q) : undefined;
    const last=completed && q && snippet([completed.prompt,completed.summary].join(" "),q);
    if(body) hits.set(r.id,body);
    else if(last) hits.set(r.id,{snippet:last,turnIndex:completed?.turnIndex});
    else if (!q||[r.title,r.cwd].some(v=>v.toLowerCase().includes(q))) hits.set(r.id,{snippet:""});
    if (!q || body || last) continue;
    if ((r.harness==="claude" || r.harness==="codex") && r.nativeId) targets.push({sessionId:r.id,harness:r.harness,nativeId:r.nativeId,path});
    else if (!tab || tab.task?.restored || tab.chat.truncatedHistory) partial++;
  }
  if(targets.length) {
    try {
      const result=await bridge.routerSearchHistory(query,targets);
      partial += targets.length - result.covered.length;
      for(const m of result.matches) hits.set(m.sessionId,{snippet:safeText(m.snippet),turnIndex:m.turnIndex});
    } catch { partial+=targets.length; }
  }
  const found=rows.filter(c=>hits.has(c.ref.id)).sort((a,b)=>Number(!!hits.get(b.ref.id)?.snippet)-Number(!!hits.get(a.ref.id)?.snippet));
  return {count:found.length,partial,rows:found.slice(0,12).map(({ref,updated})=>{
    const hit=hits.get(ref.id)!;
    return {ref:{...ref,turnIndex:hit.turnIndex},updated,snippet:hit.snippet};
  })};
}
