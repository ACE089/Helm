import { canRunWorker, dispatchWorker, prepareWorker, rejectsImages, useApp } from "../app-store";
import type { RouterCall } from "../bridge";
import { parseMarkdownQuotesToSegments } from "../chat/composer-model";
import { HARNESSES, hasCapability, type HarnessId } from "../harness";
import { msg } from "../locale";
import { dateInput, localTime, nextOccurrence, timeInput, WEEKDAYS, type ScheduleRule } from "../schedule";
import { catalog, explicitlyNames, findTab, openReference, resolveWorkerSelection, sameTarget, searchSessions, taskDetails, workerModelsFor, workspaces } from "./catalog";
import { memoryTools, runMemoryTool } from "./memory";
import { configure, updateRequest, useRouter, type DispatchProposal, type Reference } from "./ledger";

// Ignore quoted reply blocks when checking dispatch/query intent on the user's new instruction.
export function userInstructionText(prompt: string): string {
  const segments = parseMarkdownQuotesToSegments(prompt);
  if (!segments.some(s => s.type === "quote")) return prompt;
  const body = segments
    .filter(s => s.type !== "quote")
    .map(s => (s.type === "text" || s.type === "paste" ? s.text : ""))
    .join("")
    .trim();
  return body || prompt;
}

export function describeError(error:unknown) {
  return String((error as {message?:string})?.message || error);
}

function findRequest(id:string) {
  const entry = useRouter.getState().entries.find(e=>e.id===id);
  if (!entry) throw new Error("这条请求已失效");
  return entry;
}

function remember(id:string, refs:Reference[]) {
  updateRequest(id,e=>({...e,refs:[...e.refs.filter(r=>!refs.some(next=>next.id===r.id)),...refs]}));
}

function sameDispatch(proposal: DispatchProposal, target: Reference, message: string) {
  return proposal.message === message && (proposal.create
    ? target.cwd === proposal.target.cwd && target.harness === proposal.target.harness
    : sameTarget(target, proposal.target));
}

function scheduleRule(args: Record<string, string | undefined>): ScheduleRule {
  const { frequency, date, time = "", weekdays, day } = args;
  let rule: ScheduleRule | undefined;
  if (frequency === "once" && date && !weekdays && !day) {
    rule = { frequency, at: localTime(date, time) };
  } else if (frequency === "daily" && !date && !weekdays && !day) {
    rule = { frequency, time };
  } else if (frequency === "weekly" && !date && !day && weekdays && /^[1-7](?:\s*,\s*[1-7])*$/.test(weekdays)) {
    const days = weekdays.split(",").map(n => Number(n) % 7);
    rule = { frequency, time, weekdays: WEEKDAYS.filter(d => days.includes(d)) };
  } else if (frequency === "monthly" && !date && !weekdays && day && /^\d{1,2}$/.test(day)) {
    rule = { frequency, time, day: Number(day) };
  }
  if (!rule || nextOccurrence(rule, Date.now()) === null) throw new Error("请指定有效的本地发送时间，单次发送必须在未来");
  return rule;
}

// A scheduled proposal can only be saved through the user-facing schedule editor.
// It must never enter the immediate Worker queue, even after restoring a conversation.
function deliver(id: string, proposal: DispatchProposal) {
  if (proposal.schedule) throw new Error(msg("定时消息配置无效"));
  const { target, create } = proposal;
  const message = proposal.message.trim();
  if (!message || message.startsWith("/")) throw new Error(msg("只能派发普通文本消息"));
  const row = findRequest(id);
  // A pending proposal can outlive the active model source.
  const selection = create ? resolveWorkerSelection(useApp.getState(), target.harness, proposal.model, proposal.effort) : undefined;
  if (row.images?.length && !hasCapability(target.harness, "chat.images"))
    throw new Error(msg("此运行环境不支持图片"));
  const tab = prepareWorker(target, selection?.model, selection?.effort);
  if (row.images?.length && rejectsImages(tab)) throw new Error(msg("此运行环境不支持图片"));
  const operation = id + "/" + crypto.randomUUID();
  const ref: Reference = { ...target, tabId: tab.id, nativeId: tab.chat.sessionId, turnIndex: undefined };
  updateRequest(id, e => {
    const remaining = e.proposals?.filter(p => p.target.id !== target.id);
    return { ...e, proposals: remaining?.length ? remaining : undefined, jobs: [...e.jobs, { ...ref, operation, status: "queued", message, imageCount: row.images?.length }] };
  });
  const result = dispatchWorker(tab.id, message, operation, row.images);
  configure({ bound: row.jobs.length === 0 && (row.proposals?.length ?? 0) <= 1 ? ref : undefined });
  return { ...result, sessionId: ref.id, title: ref.title, harness: ref.harness };
}

export function decideProposal(id: string, accept: boolean) {
  const { proposals } = findRequest(id);
  if (!proposals?.length || useRouter.getState().busy) return;
  if (!accept) return updateRequest(id, e => ({ ...e, proposals: undefined }));
  if (proposals.some(p => p.schedule)) return;

  useRouter.setState({ issue: undefined });
  const spaces = workspaces();
  const errors: string[] = [];
  for (const proposal of proposals) {
    try {
      if (proposal.create && !spaces.some(w => w.cwd === proposal.target.cwd))
        throw new Error(msg("工作区已失效，请重新选择"));
      deliver(id, proposal);
    } catch (error) {
      errors.push(proposals.length > 1 ? proposal.target.title + " · " + describeError(error) : describeError(error));
    }
  }
  if (errors.length) useRouter.setState({ issue: errors.join("\n") });
}

export function currentBinding() {
  const bound = useRouter.getState().prefs.bound;
  if (!bound) return;
  const tab = findTab(bound);
  if (tab) {
    const alias = useApp.getState().workspace.sessionAliases[tab.chat.sessionId ?? tab.id];
    return {...bound, nativeId:tab.chat.sessionId, title:alias || tab.title || bound.title};
  }
  const target = catalog().find(({ref})=>sameTarget(ref,bound));
  if (target) return {...target.ref,id:bound.id};
  configure({bound:undefined});
}

export const activity:Record<string,string> = {
  get list_workspaces() { return msg("正在查找工作区"); },
  get search_sessions() { return msg("正在检索会话"); },
  get get_task() { return msg("正在读取进度"); },
  get create_worker() { return msg("正在创建会话"); },
  get send_message() { return msg("正在转交消息"); },
  get schedule_message() { return msg("正在准备定时消息"); },
  get open_session() { return msg("正在定位会话"); },
  get search_memory() { return msg("正在读取记忆"); },
  get save_memory() { return msg("正在保存记忆"); },
  get update_memory() { return msg("正在更新记忆"); },
  get forget_memory() { return msg("正在删除记忆"); },
  get search_router_history() { return msg("正在检索历史对话"); },
};

// A mistaken immediate tool call must not turn an obvious scheduling request
// into an early send. Mentioning the feature in a development task is common.
export function requestsSchedule(prompt: string) {
  const text = userInstructionText(prompt);
  return /(?:定时(?:发送|发给|让|派)|预约发送)(?!功能|按钮|界面|问题|失败)|(?:创建|新建|安排|设置|添加)(?:一[个条])?定时(?:消息|任务)(?!功能)/.test(text) ||
    /(?:每天|每日|每周|每月|每个?工作日|明天|后天|今晚|明早|今天|\d{4}-\d{2}-\d{2}).{0,16}\d{1,2}\s*(?:[:：]\d{2}|点|时)(?!的|发生)|\d+\s*(?:分钟|小时|天)后.{0,12}(?:发|派|让)/.test(text) ||
    /\b(?:schedule (?:a |an )?(?:message|task|send)|every (?:day|weekday|week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday) at|tomorrow at)\b/i.test(text);
}

export async function runTool(id:string, call:RouterCall) {
  const {tool}=call;
  const args=call.arguments as Record<string,string|undefined>;
  const row=findRequest(id);
  const {prefs,busy,turnAttachments}=useRouter.getState();
  if (id!==busy || row.finished || row.summaryOf) throw new Error("当前轮次不允许此操作");
  useRouter.setState({activity:activity[tool]});
  const state=useApp.getState();
  const spaces=workspaces(state);
  const workspace=spaces.find(w=>w.workspaceId===args.workspaceId);
  if (args.workspaceId && !workspace) throw new Error("工作区已失效，请重新查找");
  const agents=HARNESSES.filter(h=>canRunWorker(state, h.id));
  if ((memoryTools as readonly string[]).includes(tool) || tool==="search_router_history") {
    const result=await runMemoryTool(tool,args,row);
    if (useRouter.getState().busy!==id) throw new Error("查询已取消");
    return result;
  }
  if (tool==="list_workspaces") {
    const now = new Date();
    return {workspaces:spaces,agents:agents.map(h=>({
      id:h.id,models:workerModelsFor(state,h.id)
    })),defaultHarness:state.settings.defaultHarness==="recent"?state.welcomeTab.harness:state.settings.defaultHarness,
      localNow: dateInput(now) + " " + timeInput(now)};
  }
  if (tool==="search_sessions") {
    const result=await searchSessions(args.query??"",workspace?.cwd,args.harness,args.before,args.after);
    if (useRouter.getState().busy!==id) throw new Error("查询已取消");
    remember(id,result.rows.map(r=>r.ref));
    if(result.partial) updateRequest(id,e=>({...e,incompleteHistory:Math.max(result.partial,e.incompleteHistory??0)}));
    return {count:result.count,partial:result.partial,results:result.rows.map(({ref,updated,snippet})=>({
      sessionId:ref.id,title:ref.title,workspace:ref.cwd,harness:ref.harness,updated,snippet,
      archived:state.workspace.archivedIds.includes(ref.nativeId||ref.tabId||""),
    }))};
  }
  const bound = prefs.bound;
  const ref = [...row.refs,...row.jobs,...(bound?[bound]:[])].find(r=>r.id===args.sessionId);
  const latestPrompt = userInstructionText(row.followUps?.at(-1)?.prompt || row.prompt);
  const allPrompts = [row.prompt, ...(row.followUps?.map(f => f.prompt) ?? [])]
    .map(userInstructionText)
    .filter(Boolean)
    .join("\n");
  if(tool==="get_task" || tool==="open_session") {
    if (!ref) throw new Error("先检索目标会话");
    const data=taskDetails(ref);
    remember(id,[{id:ref.id,tabId:ref.tabId,nativeId:ref.nativeId,title:ref.title,cwd:ref.cwd,harness:ref.harness,turnIndex:ref.turnIndex}]);
    if (tool==="get_task") return data;
    if (!/打开|带我去|跳转|切到|切换到|进入|\b(open|jump|navigate)\b/i.test(latestPrompt))
      return {opened:false,reason:"只提供可点击的会话引用"};
    if (row.refs.length>1 && !explicitlyNames(allPrompts,ref.title) && !sameTarget(ref,bound??{...ref,cwd:""}))
      throw new Error("有多个候选会话，请用户先选择");
    await openReference(ref);
    return {opened:true};
  }
  const scheduling = tool === "schedule_message";
  if(tool!=="send_message" && tool!=="create_worker" && !scheduling) throw new Error("未知调度工具");
  // A remembered target selects a recipient. It does not turn a lookup into an instruction.
  const directRe = /发给|转发|请发|派给|安排|新建|创建|让.{0,20}(?:继续|检查|修复)|\b(send|dispatch|create)\b/i;
  const noDispatch=/(?:不要|别|禁止|不用|不需要|无需)(?:再|给.{0,15})?(?:发|派|转发|新建|创建|执行|调用|定时|预约)|\b(?:do not|don't|never) (?:send|dispatch|create|schedule)\b/i.test(latestPrompt);
  const onlyQuery = /只(?:查|看|问)|\bjust (?:check|look|query)\b/i.test(latestPrompt);
  const query=/只(?:查|看|问)|查(?:找|询)|在哪个会话|总结|进度|到哪了|修好了吗|\b(status|progress|locate|find|summarize)\b/i.test(latestPrompt);
  const direct = directRe.test(latestPrompt) || (!onlyQuery && directRe.test(allPrompts));
  const declined = /^(?:先?不用了?|先?不要了?|不需要了?|算了|先不做|以后再说|no(?: thanks)?|not now)[。！.! ]*$/i.test(latestPrompt.trim());
  const recommendation = /(?:是否|要不要|值不值得|适不适合|建议|有哪些|哪个会话|能不能推荐|should I|would you recommend)/i.test(latestPrompt);
  const timed = !!turnAttachments?.length || requestsSchedule(latestPrompt);
  const create=tool==="create_worker" || scheduling;
  const pending=row.proposals ?? [];
  if (noDispatch || declined || (row.followUps?.length && onlyQuery && !directRe.test(latestPrompt)))
    throw new Error("本轮是查询，请勿派发任务");
  if (!scheduling && (timed || pending.some(p => p.schedule)))
    throw new Error("定时任务请用 schedule_message，不要立即派发");
  if ((query || recommendation) && !direct && !timed)
    throw new Error("本轮是查询，请勿派发任务");
  if (scheduling && (row.jobs.length || pending.some(p => !p.schedule)))
    throw new Error("本轮已有即时派发，请单独创建定时消息");
  if (pending.length && (!create || pending.some(proposal => !proposal.create)))
    throw new Error("等待用户选择，不可重复派发");
  const message=args.message?.trim();
  if(!message || message.startsWith("/")) throw new Error("只能派发普通文本消息");
  let target:Reference;
  let clear=false;
  if (create) {
    if(!workspace) throw new Error("请先明确工作区");
    if (scheduling && !args.harness) throw new Error("请先明确接收定时消息的 Agent");
    const harness=(args.harness || (state.settings.defaultHarness==="recent" ? state.welcomeTab.harness : state.settings.defaultHarness)) as HarnessId;
    if(!agents.some(h=>h.id===harness)) throw new Error("指定的 Agent 不可用，请检查其运行环境");
    const title=args.title?.trim() || message.slice(0,52);
    target={id:crypto.randomUUID(),cwd:workspace.cwd,title,harness};
    if (scheduling) {
      const schedule = scheduleRule(args);
      const selection = resolveWorkerSelection(state, harness, args.model, args.effort);
      const duplicate = pending.some(p => sameDispatch(p, target, message) &&
        p.model === selection.model && p.effort === selection.effort && JSON.stringify(p.schedule) === JSON.stringify(schedule));
      if (!duplicate) updateRequest(id, e => ({ ...e, proposals: [...pending, { target, message, create, schedule, ...selection }] }));
      return { sent: false, status: "awaiting_confirmation",
        reason: "已生成定时消息草稿。请用户在卡片中核对并保存。尚未创建计划或发送消息，不要重复派发。" };
    }
    clear=explicitlyNames(allPrompts,workspace.cwd) ||
      (explicitlyNames(allPrompts,workspace.name) && spaces.filter(w=>w.name===workspace.name).length===1);
  } else {
    if (!ref) throw new Error("请先检索或绑定目标会话");
    target=ref;
    const sessions=catalog();
    const matches=sessions.filter(c=>c.ref.title===ref.title);
    const named=sessions.filter(c=>explicitlyNames(allPrompts,c.ref.title));
    const conflict=named.some(c=>!sameTarget(c.ref,ref));
    clear=!!(bound && sameTarget(bound,ref) && !conflict) || (explicitlyNames(allPrompts,ref.title) && matches.length===1);
  }
  if (row.images?.length && !hasCapability(target.harness, "chat.images"))
    throw new Error(msg("此运行环境不支持图片"));
  const proposal={target,message,create,model:args.model,effort:args.effort};
  const existing = row.jobs.find(job => sameDispatch(proposal, job, job.message));
  if (existing) return { sessionId: existing.id, operation: existing.operation, status: existing.status };
  // Sharing images with another agent always requires reviewing the recipient.
  if (row.images?.length || !clear || pending.length) {
    if (create) resolveWorkerSelection(state,target.harness,args.model,args.effort);
    const duplicate = pending.some(p => sameDispatch(proposal, p.target, p.message));
    const proposals = duplicate ? pending : [...pending, proposal];
    if (!duplicate) updateRequest(id, e => ({ ...e, proposals }));
    return {
      sent: false,
      status: "awaiting_confirmation",
      count: proposals.length,
      reason: row.images?.length
        ? "图片随本轮消息一并派发，等待用户确认接收方和内容。请勿重复派发。"
        : create
        ? "已加入本轮确认卡片。若用户请求了多项新建任务，继续为其余任务逐项调用 create_worker，同一张卡片会一次确认。全部提交后再报告待确认状态。"
        : "目标未明确，已展示待发内容，等待用户在界面确认。请勿继续派发。",
    };
  }
  return deliver(id,proposal);
}
