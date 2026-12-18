import type { RouterCall, RouterMode, SessionEvent } from "./types";

// The browser preview goes through the same tool handlers as the desktop app.
export function createMockRouter(emit:(tab:string,event:SessionEvent)=>void) {
  let handler:((call:RouterCall)=>void)|undefined;
  const requests=new Map<string,(reply:unknown)=>void>();
  async function prompt(tabId:string,text:string,acp:boolean,mode:RouterMode) {
    const call = (tool:string,args:Record<string,unknown>)=>new Promise<unknown>(resolve=>{
      const requestId=crypto.randomUUID();
      requests.set(requestId,resolve);
      handler?.({tabId,requestId,tool,arguments:args});
    });
    const [message,binding]=text.split("\n\n[Helm 当前");
    const bound=binding?.match(/"sessionId":"([^"]+)"/)?.[1];
    let result="";
    if (mode === "summary" && text.startsWith("为最近会话拟定")) {
      const { sessions } = JSON.parse(text.slice(text.indexOf("{"))) as { sessions: { id: number; context: string[] }[] };
      result = JSON.stringify(sessions.map(({ id, context }) => ({
        id, title: (context.find(line => line.startsWith("用户 ")) ?? context[0]).slice(3).replace(/^请|帮我/g, "").slice(0, 18),
      })));
    } else if(mode==="summary") {
      const parsed = JSON.parse(text.slice(text.indexOf("{"))) as {results:{title:string;status:string;result:string}[]};
      result=parsed.results.map(r=>r.title+" · "+r.status+"\n"+r.result).join("\n");
    } else if(/创建|新建|安排|开个|派给/.test(message)|| (bound && /继续|追加/.test(message))) {
      const {workspaces}=await call("list_workspaces",{}) as {workspaces:{workspaceId:string;name:string}[]};
      const project=workspaces.find(w=>message.includes(w.name))??workspaces[0];
      const response=await (bound && /继续|追加/.test(message)
        ?call("send_message",{sessionId:bound,message})
        :call("create_worker",{workspaceId:project?.workspaceId,message,harness:"codex"})) as {error?:string;sessionId?:string};
      result=response.error || (response.sessionId?"已提交给 [[session:"+response.sessionId+"]]。":"请先确认本次派发的目标和内容。");
    } else {
      const {results=[]}=await call("search_sessions",{query:message.replace(/^查找|^搜索/,"").trim()}) as {results:{sessionId:string}[]};
      result=results.length?"找到以下会话\n"+results.map(r=>"[[session:"+r.sessionId+"]]").join("\n"):"未找到匹配的会话，请试试其他关键词。";
    }
    if(acp) {
      emit(tabId,{kind:"acp_update",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:result}}});
      emit(tabId,{kind:"acp_turn_end",stopReason:"end_turn",usage:null});
    } else {
      emit(tabId,{kind:"cli",value:{type:"system",subtype:"init",session_id:"mock-"+tabId.slice(7)}});
      emit(tabId,{kind:"cli",value:{type:"result",result,num_turns:1,duration_ms:100,is_error:false}});
    }
  }
  return {
    prompt,
    onRouterCall:async (fn:(call:RouterCall)=>void)=>{handler=fn;return ()=>{handler=undefined;};},
    routerReply:async (_tab:string,id:string,result:unknown)=>{requests.get(id)?.(result);requests.delete(id);},
  };
}
