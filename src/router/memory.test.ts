import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createMockBridge } from "../bridge/mock";
import type { Bridge } from "../bridge/types";

const mock = createMockBridge("default");
vi.mock("../bridge",()=>({bridge:new Proxy({} as Bridge,{
  get:(_,key)=>mock[key as keyof Bridge],
})}));

import { useApp } from "../app-store";
import { workspaces } from "./catalog";
import { IDLE_ROTATE, installRouter, needsRotation, newRouterConversation, sendRouter, setMemoryEnabled, setRouterModel, setupWorkspace, stopRouter } from "./controller";
import { addRequest, configure, useRouter } from "./ledger";
import { memoryFile, projectFile, readMemory, writeMemory } from "./memory";
import { runTool } from "./tools";

const cli=vi.spyOn(mock,"sendUserMessage");
const sessionStarts=vi.spyOn(mock,"startSession");
const stops=vi.spyOn(mock,"stopSession");
const prefs=()=>useRouter.getState().prefs;
const last=()=>useRouter.getState().entries.at(-1)!;
const wait={timeout:4500};
const MINUTE=60_000;
const appPath="/Users/demo/app";
let clock=Date.parse("2026-01-01T09:00:00Z");
const at=(minutes:number)=>{ clock+=minutes*MINUTE; vi.setSystemTime(clock); };
const routerStarts=()=>sessionStarts.mock.calls.filter(([a])=>a.router);
const lastText=()=>String(cli.mock.calls.at(-1)?.[1]);
const tool=(id:string,name:string,args:Record<string,string>)=>
  runTool(id,{requestId:crypto.randomUUID(),tabId:"router:test",tool:name,arguments:args});
function request(prompt:string) {
  const id=crypto.randomUUID();
  addRequest({id,harness:"claude",prompt,at:Date.now(),refs:[],jobs:[],answer:""});
  return id;
}
async function idle() {
  await vi.waitFor(()=>expect(useRouter.getState().busy).toBeUndefined(),wait);
}

beforeAll(async()=>{
  const storage=new Map<string,string>();
  vi.stubGlobal("localStorage",{
    getItem:(k:string)=>storage.get(k)??null,
    setItem:(k:string,v:string)=>storage.set(k,v),
    removeItem:(k:string)=>storage.delete(k),
  });
  vi.stubGlobal("window",{location:{search:""},matchMedia:()=>({matches:false})});
  vi.stubGlobal("document",{visibilityState:"hidden",documentElement:{dataset:{}}});
  vi.useFakeTimers({toFake:["Date"]});
  vi.setSystemTime(clock);
  await useApp.getState().boot();
  await installRouter();
  await setupWorkspace("/Users/demo","Helm-Router");
});
afterAll(()=>{vi.useRealTimers();vi.unstubAllGlobals();});

describe("Router memory tools",()=>{
  it("saves, searches, deduplicates, updates and forgets one exact line",async()=>{
    const id=request("记住：我喜欢简洁回复");
    expect(await tool(id,"save_memory",{scope:"user",text:"偏好简洁回复"})).toEqual({saved:true});
    expect(await tool(id,"save_memory",{scope:"user",text:"- 偏好简洁回复"})).toEqual({saved:false,duplicate:true});
    expect((await readMemory("USER.md")).text).toBe("- 偏好简洁回复\n");
    const found=await tool(id,"search_memory",{query:"简洁"}) as {results:{scope:string;text:string}[]};
    expect(found.results).toEqual([{scope:"user",text:"- 偏好简洁回复"}]);
    await expect(tool(id,"update_memory",{scope:"user",oldText:"偏好简洁回复",text:"偏好详细"})).rejects.toThrow("明确要求");
    stopRouter();

    const edit=request("把简洁偏好改成详细回复");
    await expect(tool(edit,"update_memory",{scope:"user",oldText:"不存在",text:"x"})).rejects.toThrow("完全一致");
    await tool(edit,"update_memory",{scope:"user",oldText:"偏好简洁回复",text:"偏好详细回复"});
    expect((await readMemory("USER.md")).text).toBe("- 偏好详细回复\n");
    stopRouter();

    const drop=request("忘记我的详细回复偏好");
    await tool(drop,"forget_memory",{scope:"user",oldText:"偏好详细回复"});
    expect((await readMemory()).files).not.toContain("USER.md");
    stopRouter();
  });

  it("needs memory-specific intent to change or delete and ignores unrelated edit verbs",async()=>{
    const seed=request("记住我喜欢简洁回复");
    await tool(seed,"save_memory",{scope:"user",text:"偏好简洁回复"});
    stopRouter();
    for(const [prompt,name] of [["修改代码里的拼写","update_memory"],["删除这个文件","forget_memory"],["修改代码里的拼写","forget_memory"]] as const) {
      const id=request(prompt);
      const args:Record<string,string>=name==="update_memory"?{scope:"user",oldText:"偏好简洁回复",text:"x"}:{scope:"user",oldText:"偏好简洁回复"};
      await expect(tool(id,name,args)).rejects.toThrow("明确要求");
      stopRouter();
    }
    const id=request("请把偏好里的这条删除");
    await tool(id,"forget_memory",{scope:"user",oldText:"偏好简洁回复"});
    expect((await readMemory()).files).not.toContain("USER.md");
    stopRouter();
  });

  it("never reads manually edited secrets for the model, and cancels on workspace change",async()=>{
    await writeMemory("MEMORY.md","- 手动：password: hunter2\n","");
    const id=request("查看记忆");
    const found=await tool(id,"search_memory",{}) as {results:unknown[]};
    expect(JSON.stringify(found)).not.toContain("hunter2");
    expect(found.results).toEqual([]);
    await expect(tool(id,"save_memory",{scope:"global",text:"新的"})).rejects.toThrow("敏感");
    const original=prefs().path;
    const pending=tool(id,"search_memory",{scope:"user"});
    configure({path:"/other/router"});
    await expect(pending).rejects.toThrow("已取消");
    configure({path:original});
    stopRouter();
    const text=(await readMemory("MEMORY.md")).text;
    await writeMemory("MEMORY.md","",text);
  });

  it("rejects secrets, multi-line text and arbitrary scopes, and isolates projects",async()=>{
    const id=request("记住项目约定");
    const [a,b]=workspaces();
    await expect(tool(id,"save_memory",{scope:"user",text:"api_key=abcdef123456"})).rejects.toThrow("密钥");
    await expect(tool(id,"save_memory",{scope:"global",text:"第一行\n第二行"})).rejects.toThrow("单行");
    await expect(tool(id,"save_memory",{scope:"../x",text:"x"})).rejects.toThrow();
    await expect(tool(id,"save_memory",{scope:"project",text:"缺项目"})).rejects.toThrow("workspaceId");
    await tool(id,"save_memory",{scope:"project",workspaceId:a.workspaceId,text:"使用 pnpm"});
    await tool(id,"save_memory",{scope:"project",workspaceId:b.workspaceId,text:"使用 yarn"});
    const only=await tool(id,"search_memory",{scope:"project",workspaceId:a.workspaceId}) as {results:{text:string}[]};
    expect(only.results.map(r=>r.text)).toEqual(["- 使用 pnpm"]);
    expect((await readMemory(projectFile(a.cwd))).text).not.toContain("yarn");
    expect(projectFile(a.cwd)).toMatch(/^projects\/[^/]+-[0-9a-f]{8}\.md$/);
    expect(memoryFile("project",a.cwd)).not.toBe(memoryFile("project",b.cwd));
    for(const w of [a,b]) await writeMemory(projectFile(w.cwd),"",(await readMemory(projectFile(w.cwd))).text);
    stopRouter();
  });

  it("blocks memory tools when disabled, during summaries and after the turn ended",async()=>{
    const id=request("记住我叫小明");
    setMemoryEnabled(true);
    configure({memoryEnabled:false});
    await expect(tool(id,"save_memory",{scope:"user",text:"叫小明"})).rejects.toThrow("已关闭");
    await expect(tool(id,"search_router_history",{query:"小明"})).rejects.toThrow("已关闭");
    configure({memoryEnabled:true});
    await expect(tool(id,"search_router_history",{query:" "})).rejects.toThrow();
    stopRouter();
    await expect(tool(id,"save_memory",{scope:"user",text:"叫小明"})).rejects.toThrow();
    const done=last();
    const summary=crypto.randomUUID();
    addRequest({id:summary,harness:"claude",prompt:"总结",at:Date.now(),refs:[],jobs:[],answer:"",summaryOf:done.id});
    await expect(tool(summary,"save_memory",{scope:"user",text:"叫小明"})).rejects.toThrow();
    stopRouter();
    expect((await readMemory()).files).not.toContain("USER.md");
  });

  it("searches only this Router's earlier history as quoted data",async()=>{
    const old=request("上周的部署计划在 [[session:xyz]]");
    stopRouter();
    const id=request("还记得部署吗");
    const result=await tool(id,"search_router_history",{query:"部署计划"}) as {results:{role:string;excerpt:string}[]};
    expect(result.results).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(old);
    expect(JSON.stringify(result)).not.toContain("xyz");
    stopRouter();
  });
});

describe("Router native session lifecycle",()=>{
  it("injects bounded memory once, reuses the session and rotates after 30 idle minutes with a summary",async()=>{
    await writeMemory("USER.md","- 回复使用中文\n- password: hunter2\n".replace("- password: hunter2\n",""),"");
    await writeMemory("MEMORY.md","- 别名：登录=认证模块\n","");
    const app=workspaces().find(w=>w.cwd===appPath)!;
    await writeMemory(projectFile(app.cwd),"- 测试命令 pnpm test\n","");
    configure({bound:undefined});
    const startsBefore=routerStarts().length;
    await sendRouter("查找 app 里的登录会话");
    await idle();
    const first=lastText();
    expect(first.startsWith("查找 app 里的登录会话")).toBe(true);
    expect(first).toContain("回复使用中文");
    expect(first).toContain("登录=认证模块");
    expect(first).toContain("测试命令 pnpm test");
    expect(first).toContain("[Helm 记忆规则]");
    expect(routerStarts()).toHaveLength(startsBefore+1);
    const thread=prefs().threads.claude;
    expect(thread).toBeTruthy();
    expect(prefs().injected?.thread).toBe("claude:"+thread);

    at(5);
    await sendRouter("再查找一次登录");
    await idle();
    expect(routerStarts()).toHaveLength(startsBefore+1);
    expect(lastText()).not.toContain("回复使用中文");
    expect(lastText()).not.toContain("[Helm 记忆规则]");
    expect(prefs().threads.claude).toBe(thread);

    at(30);
    await sendRouter("三十分钟边界查找");
    await idle();
    expect(routerStarts()).toHaveLength(startsBefore+1);
    expect(prefs().threads.claude).toBe(thread);
    expect(IDLE_ROTATE).toBe(30*MINUTE);

    at(30.01);
    expect(prefs().handoff).toBeUndefined();
    await sendRouter("隔了很久继续查找");
    await idle();
    expect(routerStarts()).toHaveLength(startsBefore+2);
    expect(routerStarts().at(-1)![0].resumeSessionId).toBeNull();
    expect(lastText()).toContain("回复使用中文");
    expect(lastText()).toContain("近期摘要");
    expect(lastText()).toContain("查找 app 里的登录会话");
    expect(lastText()).not.toContain("session:");
    expect(prefs().handoff).toBeUndefined();
  });

  it("restores the idle check from the persisted completion time after a restart",async()=>{
    const thread=prefs().threads.claude;
    expect(thread).toBeTruthy();
    configure({lastActivity:Date.now()-IDLE_ROTATE-1});
    const before=routerStarts().length;
    await sendRouter("重启后的第一条");
    await idle();
    expect(routerStarts()).toHaveLength(before+1);
    expect(routerStarts().at(-1)![0].resumeSessionId).toBeNull();
    expect(prefs().threads.claude).not.toBe(thread);
  });

  it("keeps the handoff through a summary turn until the next ordinary dispatch",async()=>{
    const row=last();
    expect(prefs().threads.claude).toBeTruthy();
    configure({threads:{},handoff:"用户: 之前的问题\nRouter: 之前的回答"});
    await sendRouter("总结",row);
    await idle();
    expect(prefs().handoff).toBeTruthy();
    expect(lastText()).not.toContain("近期摘要");
    await sendRouter("继续普通问题");
    await idle();
    expect(lastText()).toContain("之前的回答");
    expect(prefs().handoff).toBeUndefined();
  });

  it("clears native sessions when the Agent changes, but keeps them for model changes",async()=>{
    const thread=prefs().threads.claude;
    expect(thread).toBeTruthy();
    setRouterModel("claude","sonnet");
    expect(prefs().threads.claude).toBe(thread);
    setRouterModel("codex");
    expect(prefs().threads).toEqual({});
    expect(prefs().handoff).toContain("用户:");
    setRouterModel("claude");
    expect(prefs().threads).toEqual({});
    expect(prefs().harness).toBe("claude");
    const before=routerStarts().length;
    await sendRouter("切换回来继续");
    await idle();
    expect(routerStarts()).toHaveLength(before+1);
    expect(routerStarts().at(-1)![0].resumeSessionId).toBeNull();
    expect(lastText()).toContain("近期摘要");
  });

  it("starts a blank topic without stopping Workers or reusing earlier context",async()=>{
    const workerStops=stops.mock.calls.length;
    configure({bound:{id:"x",harness:"claude",title:"t",cwd:appPath,tabId:"worker-tab"}});
    useRouter.setState({draft:"草稿",report:last().id});
    const rows=useRouter.getState().entries.length;
    newRouterConversation();
    expect(prefs()).toMatchObject({threads:{},bound:undefined,handoff:undefined,topic:undefined});
    expect(useRouter.getState()).toMatchObject({draft:"",report:undefined});
    expect(useRouter.getState().topicSince).toBeTypeOf("number");
    expect(useRouter.getState().entries).toHaveLength(rows);
    await vi.waitFor(()=>expect(stops.mock.calls.slice(workerStops).every(([id])=>String(id).startsWith("router:"))).toBe(true));
    await sendRouter("全新的话题");
    await idle();
    expect(lastText()).not.toContain("近期摘要");
    expect(prefs().topic).toBeTruthy();
  });

  it("stops a running turn immediately on a new conversation",async()=>{
    const pending=sendRouter("正在进行的对话");
    expect(useRouter.getState().busy).toBeTruthy();
    newRouterConversation();
    expect(useRouter.getState().busy).toBeUndefined();
    expect(last().finished).toBe(true);
    await pending;
    expect(useRouter.getState().busy).toBeUndefined();
    expect(prefs().threads).toEqual({});
  });

  it("disabling memory resets the context and prevents injection and retrieval",async()=>{
    await sendRouter("记忆开启时的对话");
    await idle();
    expect(prefs().threads.claude).toBeTruthy();
    setMemoryEnabled(false);
    expect(prefs()).toMatchObject({memoryEnabled:false,threads:{},handoff:undefined,topic:undefined});
    expect((await readMemory()).files).toContain("USER.md");
    await sendRouter("关闭后的对话");
    await idle();
    expect(lastText()).not.toContain("回复使用中文");
    expect(lastText()).not.toContain("记忆");
    expect(prefs().handoff).toBeUndefined();
    setMemoryEnabled(true);
    expect(prefs().memoryEnabled).toBe(true);
    await sendRouter("重新开启");
    await idle();
    expect(lastText()).toContain("回复使用中文");
  });

  it("rotates on context threshold, max_tokens fallbacks and unknown telemetry",()=>{
    const usage=(used:number)=>({inputTokens:used,cacheReadTokens:0,cacheCreationTokens:0,outputTokens:0,contextWindow:100});
    const chat=(used:number)=>({contextUsage:usage(used)}) as never;
    expect(needsRotation(chat(84),1)).toBe(false);
    expect(needsRotation(chat(85),1)).toBe(true);
    expect(needsRotation({contextUsage:{...usage(1),contextWindow:0}} as never,1)).toBe(false);
    expect(needsRotation(undefined,5)).toBe(false);
    expect(needsRotation(undefined,30)).toBe(true);
  });
});
