import type { RouterCall, RouterMode, SessionEvent } from "./types";
import { dateInput } from "../schedule";

// Preview examples accept a local clock time and a quoted task body.
function previewSchedule(message: string) {
  const clock = message.match(/(\d{1,2})\s*(?:[:：](\d{2})|点)/);
  if (!clock) return;
  const time = clock[1].padStart(2, "0") + ":" + (clock[2] ?? "00");
  const monthly = message.match(/每月\s*(\d{1,2})\s*[号日]/);
  const weekly = message.match(/每周([一二三四五六日天])/);
  if (monthly) return { frequency: "monthly", time, day: monthly[1] };
  if (weekly) return { frequency: "weekly", time, weekdays: String("一二三四五六日".indexOf(weekly[1]) + 1 || 7) };
  if (message.includes("工作日")) return { frequency: "weekly", time, weekdays: "1,2,3,4,5" };
  if (/每天|每日/.test(message)) return { frequency: "daily", time };
  const date = message.match(/\d{4}-\d{2}-\d{2}/)?.[0];
  if (date) return { frequency: "once", time, date };
  if (/今天|明天/.test(message)) {
    const day = new Date();
    if (message.includes("明天")) day.setDate(day.getDate() + 1);
    return { frequency: "once", time, date: dateInput(day) };
  }
}

type ActiveRouterTurn = {
  mode: RouterMode;
  steered: Array<{ text: string; imageCount: number }>;
};

// The browser preview goes through the same tool handlers as the desktop app.
export function createMockRouter(emit:(tab:string,event:SessionEvent)=>void) {
  let handler:((call:RouterCall)=>void)|undefined;
  const requests=new Map<string,(reply:unknown)=>void>();
  const activeTurns = new Map<string, ActiveRouterTurn>();

  async function evaluateMessage(
    call: (tool: string, args: Record<string, unknown>) => Promise<unknown>,
    text: string,
    mode: RouterMode,
    imageCount: number,
  ): Promise<string> {
    const [message,binding]=text.split("\n\n[Helm 当前");
    const bound=binding?.match(/"sessionId":"([^"]+)"/)?.[1];
    const schedule = previewSchedule(message);
    if (mode === "summary" && text.startsWith("为最近会话拟定")) {
      const { sessions } = JSON.parse(text.slice(text.indexOf("{"))) as { sessions: { id: number; context: string[] }[] };
      return JSON.stringify(sessions.map(({ id, context }) => ({
        id, title: (context.find(line => line.startsWith("用户 ")) ?? context[0]).slice(3).replace(/^请|帮我/g, "").slice(0, 18),
      })));
    }
    if (mode === "summary") {
      const parsed = JSON.parse(text.slice(text.indexOf("{"))) as {results:{title:string;status:string;result:string}[]};
      return parsed.results.map(r=>r.title+" · "+r.status+"\n"+r.result).join("\n");
    }
    if (schedule || /创建|新建|安排|开个|派给/.test(message) || (bound && /继续|追加/.test(message))) {
      const {workspaces,agents}=await call("list_workspaces",{}) as {workspaces:{workspaceId:string;name:string}[];agents:{id:string}[]};
      const project=workspaces.find(w=>message.includes(w.name))??workspaces[0];
      const words = new Set(message.toLowerCase().match(/[a-z0-9_.-]+/g));
      const harness=agents.find(agent=>words.has(agent.id))?.id ?? "codex";
      const response=await (schedule
        ?call("schedule_message",{workspaceId:project?.workspaceId,harness,...schedule,
          message:message.match(/[「“"]([^」”"]+)[」”"]/)?.[1] ?? message.split(/发送|发给.+?[：:]/).at(-1)?.trim()})
        :bound && /继续|追加/.test(message)
        ?call("send_message",{sessionId:bound,message})
        :call("create_worker",{workspaceId:project?.workspaceId,message,harness})) as {error?:string;sessionId?:string};
      return response.error || (schedule ? "请核对定时消息并保存。" : response.sessionId?"已提交给 [[session:"+response.sessionId+"]]。":"请先确认本次派发的目标和内容。");
    }
    if (imageCount && !message.trim()) {
      return "已收到 " + imageCount + " 张图片。请说明要处理的任务。";
    }
    const {results=[]}=await call("search_sessions",{query:message.replace(/^查找|^搜索/,"").trim()}) as {results:{sessionId:string}[]};
    return results.length?"找到以下会话\n"+results.map(r=>"[[session:"+r.sessionId+"]]").join("\n"):"未找到匹配的会话，请试试其他关键词。";
  }

  async function prompt(tabId:string,text:string,acp:boolean,mode:RouterMode,imageCount:number) {
    const call = (tool:string,args:Record<string,unknown>)=>new Promise<unknown>(resolve=>{
      const requestId=crypto.randomUUID();
      requests.set(requestId,resolve);
      handler?.({tabId,requestId,tool,arguments:args});
    });
    const turn: ActiveRouterTurn = { mode, steered: [] };
    activeTurns.set(tabId, turn);
    try {
      if (!acp) {
        emit(tabId,{kind:"cli",value:{type:"system",subtype:"init",session_id:"mock-"+tabId.slice(7)}});
      }
      let result = await evaluateMessage(call, text, mode, imageCount);
      while (turn.steered.length > 0) {
        const next = turn.steered.shift()!;
        if (!acp) {
          const [rawUser] = next.text.split("\n\n[Helm 当前");
          emit(tabId, {
            kind: "cli",
            value: {
              type: "user",
              isReplay: true,
              message: { role: "user", content: rawUser },
              session_id: "mock-" + tabId.slice(7),
              parent_tool_use_id: null,
              uuid: crypto.randomUUID(),
            },
          });
        }
        result = await evaluateMessage(call, next.text, "dispatch", next.imageCount);
      }
      if(acp) {
        emit(tabId,{kind:"acp_update",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:result}}});
        emit(tabId,{kind:"acp_turn_end",stopReason:"end_turn",usage:null});
      } else {
        emit(tabId,{kind:"cli",value:{type:"result",result,num_turns:1,duration_ms:100,is_error:false}});
      }
    } finally {
      if (activeTurns.get(tabId) === turn) activeTurns.delete(tabId);
    }
  }

  async function steer(tabId: string, text: string, _acp: boolean, imageCount: number) {
    const turn = activeTurns.get(tabId);
    if (!turn) throw { code: "guard_rejected", message: "当前没有进行中的轮次" };
    if (turn.mode === "summary") {
      throw { code: "guard_rejected", message: "当前正在生成总结，消息将在本轮结束后发送" };
    }
    turn.steered.push({ text, imageCount });
  }

  return {
    prompt,
    steer,
    onRouterCall:async (fn:(call:RouterCall)=>void)=>{handler=fn;return ()=>{handler=undefined;};},
    routerReply:async (_tab:string,id:string,result:unknown)=>{requests.get(id)?.(result);requests.delete(id);},
  };
}
