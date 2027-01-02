import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { createMockBridge } from "../bridge/mock";
import type { Bridge } from "../bridge/types";

const mock = createMockBridge("default");
vi.mock("../bridge",()=>({bridge:new Proxy({} as Bridge,{
  get:(_,key)=>mock[key as keyof Bridge],
})}));

import { useApp } from "../app-store";
import { resolveWorkerSelection, searchSessions, taskDetails, workerModelsFor, workspaces } from "./catalog";
import { checkRouterConfig, installRouter, sendRouter, setupWorkspace, setRouterEffort, setRouterModel, stopRouter } from "./controller";
import { addRequest, configure, forgetSession, useRouter } from "./ledger";
import { decideProposal, runTool } from "./tools";
import { loadSettings } from "../settings";

const last=()=>useRouter.getState().entries.at(-1)!;
const tab=(id:string)=>useApp.getState().tabs[id];
const workerCalls=vi.spyOn(mock,"acpPrompt");
const starts=vi.spyOn(mock,"acpStart");
const sessionStarts=vi.spyOn(mock,"startSession");
const cli=vi.spyOn(mock,"sendUserMessage");
const wait={timeout:4500};
const path="/Users/demo/app";
beforeAll(async()=>{
  const storage=new Map<string,string>();
  vi.stubGlobal("localStorage",{
    getItem:(k:string)=>storage.get(k)??null,
    setItem:(k:string,v:string)=>storage.set(k,v),
    removeItem:(k:string)=>storage.delete(k),
  });
  vi.stubGlobal("window",{location:{search:""},matchMedia:()=>({matches:false})});
  vi.stubGlobal("document",{visibilityState:"hidden",documentElement:{dataset:{}}});
  await useApp.getState().boot();
  await installRouter();
  useApp.setState({tasksOpen:true});
});
afterAll(()=>{setRouterEffort("antigravity","");setRouterEffort("claude","");setRouterModel("claude");vi.unstubAllGlobals();});

describe("Router in Task Center",()=>{
  it("does not prompt on boot, setup or model changes, and protects projects",async()=>{
    expect(loadSettings().maxLiveProcesses).toBe(4);
    await expect(setupWorkspace(path,"Helm-Router")).rejects.toThrow();
    expect(useRouter.getState().prefs.path).toBe("");
    await setupWorkspace("/Users/demo","Helm-Router");
    setRouterModel("claude","sonnet");
    setRouterEffort("claude","high");
    expect(workspaces().every(w=>w.cwd!==useRouter.getState().prefs.path)).toBe(true);
    expect(cli).not.toHaveBeenCalled();
    expect(workerCalls).not.toHaveBeenCalled();
    expect(starts).not.toHaveBeenCalled();
  });

  it("checks Router upgrades without prompting and rechecks on explicit update", async () => {
    const { prefs: previous, entries } = useRouter.getState();
    const prefs = { ...previous, path: "/path/to/router" };
    useRouter.setState({ prefs });
    const preview = createMockBridge("router-update");
    const validate = vi.spyOn(mock, "routerWorkspaceValidate").mockImplementation(preview.routerWorkspaceValidate);
    try {
      const expected = { path: prefs.path, updates: [".agents/skills/helm-router/SKILL.md"] };
      expect(await checkRouterConfig(false)).toEqual(expected);
      expect(validate).toHaveBeenCalledWith(prefs.path, expect.arrayContaining([path]), false);
      useRouter.setState({ busy: "turn" });
      await expect(checkRouterConfig(true)).rejects.toThrow();
      expect(validate).toHaveBeenCalledTimes(1);
      useRouter.setState({ busy: undefined });
      expect(await checkRouterConfig(true)).toEqual(expected);
      expect((await checkRouterConfig(false)).updates).toEqual([]);
      expect(useRouter.getState().prefs).toBe(prefs);
      expect(useRouter.getState().entries).toBe(entries);
      expect(cli).not.toHaveBeenCalled();
      expect(workerCalls).not.toHaveBeenCalled();
    } finally {
      useRouter.setState({ busy: undefined, prefs: previous });
      validate.mockRestore();
    }
  });

  it("sends one ordinary prompt, keeps the task page open, and summarizes only on click",async()=>{
    const prompt="请在 app 新建会话检查登录";
    const validate = vi.spyOn(mock, "routerWorkspaceValidate");
    await sendRouter(prompt);
    expect(validate).toHaveBeenCalledWith(useRouter.getState().prefs.path, expect.any(Array), true);
    validate.mockRestore();
    expect(sessionStarts.mock.calls.some(([args])=>args.router && args.model==="sonnet" && args.effort==="high" && args.pinEffort===true)).toBe(true);
    expect(last().answer).toContain("[[session:");
    expect(last().jobs).toHaveLength(1);
    const id=last().jobs[0].tabId!;
    expect(useApp.getState().tasksOpen).toBe(true);
    expect(useApp.getState().activeTabId).not.toBe(id);
    await vi.waitFor(()=>expect(last().jobs[0].status).toBe("done"),wait);
    expect(starts.mock.calls[0][0].router).toBeUndefined();
    expect(starts.mock.calls[0][0].cwd).toBe(path);
    expect(workerCalls).toHaveBeenCalledExactlyOnceWith(id,prompt,[]);
    expect(cli).toHaveBeenCalledTimes(1);
    const row=last();
    const job=row.jobs[0];
    expect(job.turnIndex).toBe(0);
    expect(job.nativeId).toBeTruthy();
    expect(useRouter.getState().prefs.bound?.nativeId).toBe(job.nativeId);
    expect(taskDetails(job).lastSuccess?.summary).toBe(job.result);
    expect(tab(id).unread).toBe(true);
    expect((await searchSessions("登录")).rows[0].ref.nativeId).toBe(job.nativeId);
    expect(tab(id).unread).toBe(true);
    await sendRouter("帮我总结",row);
    expect(last().summaryOf).toBe(row.id);
    expect(last().answer).toContain(job.result);
    expect(cli.mock.calls.at(-1)?.[3]).toBe("summary");
    expect(workerCalls).toHaveBeenCalledTimes(1);
  });

  it("keeps repeated bound messages in separate turns and ignores manual follow-ups",async()=>{
    const first=useRouter.getState().entries.length;
    await sendRouter("继续检查");
    const id=last().jobs[0].tabId!;
    await sendRouter("继续检查");
    expect(last().jobs[0].tabId).toBe(id);
    expect(tab(id).queuedPrompts).toEqual(["继续检查"]);
    const jobs=()=>useRouter.getState().entries.slice(first).map(e=>e.jobs[0]);
    await vi.waitFor(()=>expect(jobs().map(j=>j.status)).toEqual(["done","done"]),wait);
    expect(jobs().map(j=>j.turnIndex)).toEqual([1,2]);
    const before=jobs();
    useApp.getState().enqueuePrompt("手动补充",id);
    await useApp.getState().continueQueue(id);
    await vi.waitFor(()=>expect(tab(id).task?.completed?.at(-1)?.turnIndex).toBe(3),wait);
    expect(jobs()).toEqual(before);
  });

  it("requires a user choice when the workspace is ambiguous",async()=>{
    await sendRouter("新建任务，检查支付");
    expect(last().proposals?.[0].create).toBe(true);
    expect(last().jobs).toEqual([]);
    decideProposal(last().id,false);
    expect(last().proposals).toBeUndefined();
    expect(last().jobs).toEqual([]);
  });

  it("reserves only one main slot while a separate Antigravity Router remains available",async()=>{
    useApp.getState().updateSettings({maxLiveProcesses:1});
    expect(loadSettings().maxLiveProcesses).toBe(1);
    setRouterModel("antigravity","gemini-carbon");
    setRouterEffort("antigravity","xhigh");
    await sendRouter("在 app 新建任务检查文档");
    const a=last().id;
    await sendRouter("在 app 新建任务检查测试");
    const b=last().id;
    const jobs=()=>useRouter.getState().entries.filter(e=>[a,b].includes(e.id)).map(e=>e.jobs[0]);
    expect(jobs()[1].status).toBe("waiting");
    const routerStart=starts.mock.calls.find(([args])=>args.router && args.harness==="antigravity" && args.cwd==="/Users/demo/Helm-Router")?.[0];
    expect(routerStart).toBeDefined();
    expect(routerStart?.initialConfig).toEqual([{configId:"model",value:"gemini-carbon"},{configId:"thought_level",value:"high"}]);
    await vi.waitFor(()=>expect(jobs().map(j=>j.status)).toEqual(["done","done"]),wait);
    expect(Object.values(useApp.getState().tabs).filter(t=>t.live)).toHaveLength(1);
    expect(Object.keys(useApp.getState().tabs).every(id=>!id.startsWith("router:"))).toBe(true);
    expect(workerCalls.mock.calls.filter(([id])=>id.startsWith("router:"))).toHaveLength(2);
  });

  it("reads archived snippets, masks secrets, and never treats a search hit as send authorization",async()=>{
    const session={id:"archived-test",cwd:path,title:"旧任务",harness:"claude" as const,path:"test.jsonl",projectName:"app",modifiedAtMs:1};
    useApp.setState(s=>({sessions:[...s.sessions,session],workspace:{...s.workspace,archivedIds:[...s.workspace.archivedIds,session.id]}}));
    vi.spyOn(mock,"routerSearchHistory").mockImplementationOnce(async(_q,targets)=>{
      const target=targets.find(t=>t.nativeId===session.id)!;
      return {covered:[target.sessionId],unavailable:[],matches:[{sessionId:target.sessionId,role:"user",snippet:"远古关键词 secret=abcdef",turnIndex:4}]};
    });
    configure({bound:undefined});
    const id=crypto.randomUUID();
    addRequest({id,harness:"antigravity",prompt:"继续那个任务",at:Date.now(),refs:[],jobs:[],answer:""});
    const tool=(name:string,args:Record<string,string>)=>runTool(id,{requestId:crypto.randomUUID(),tabId:"router:test",tool:name,arguments:args});
    const result=await tool("search_sessions",{query:"远古关键词"});
    expect(JSON.stringify(result)).toContain("已隐藏");
    expect(JSON.stringify(result)).not.toContain("abcdef");
    expect(last().refs[0].turnIndex).toBe(4);
    await tool("send_message",{sessionId:last().refs[0].id,message:"继续"});
    expect(last().proposals).toBeDefined();
    expect(last().jobs).toHaveLength(0);
    const target=last().refs[0];
    forgetSession("claude",undefined,session.id);
    expect(last().refs).toEqual([]);
    expect(last().proposals).toBeUndefined();
    stopRouter();
    await expect(tool("send_message",{sessionId:target.id,message:"继续"})).rejects.toThrow();
  });

  it("blocks status checks and explicit negatives even for a previously bound recipient",async()=>{
    const job=useRouter.getState().entries[0].jobs[0];
    configure({bound:job});
    for (const prompt of ["登录修到哪了","查询进度，不要发给它","不要新建会话","帮我总结结果"]) {
      const id=crypto.randomUUID();
      addRequest({id,harness:"claude",prompt,at:Date.now(),refs:[],jobs:[],answer:""});
      await expect(runTool(id,{tool:"send_message",tabId:"router:test",requestId:"a",arguments:{message:"继续",sessionId:job.id}})).rejects.toThrow("请勿派发");
      expect(last().jobs).toEqual([]);
      stopRouter();
    }
  });



  it("restores the Router operation when sending a queued Worker message fails",async()=>{
    useApp.getState().updateSettings({maxLiveProcesses:4});
    configure({bound:undefined});
    const id=crypto.randomUUID();
    addRequest({id,harness:"claude",prompt:"在 app 新建一个任务",at:Date.now(),refs:[],jobs:[],answer:""});
    const workspaceId=workspaces().find(w=>w.cwd===path)!.workspaceId;
    workerCalls.mockImplementationOnce(async()=>{throw {message:"mock send failure"};});
    await runTool(id,{tool:"create_worker",tabId:"router:test",requestId:crypto.randomUUID(),arguments:{message:"失败时保留归属",workspaceId,harness:"codex"}});
    const job=last().jobs[0];
    await vi.waitFor(()=>expect(tab(job.tabId!).queuedPrompts).toEqual(["失败时保留归属"]),wait);
    expect(tab(job.tabId!).task?.routerQueue?.[0]).toBe(job.operation);
    await useApp.getState().continueQueue(job.tabId!);
    await vi.waitFor(()=>expect(last().jobs[0].status).toBe("done"),wait);
    stopRouter();
  });

  it("keeps two Workers together, deduplicates a repeated call and respects queued cancellation",async()=>{
    useApp.getState().updateSettings({maxLiveProcesses:1});
    configure({bound:undefined});
    const id=crypto.randomUUID();
    addRequest({id,harness:"claude",prompt:"在 app 新建两个任务",at:Date.now(),refs:[],jobs:[],answer:""});
    const workspaceId=workspaces().find(w=>w.cwd===path)!.workspaceId;
    const send=(message:string)=>runTool(id,{tool:"create_worker",tabId:"router:test",requestId:crypto.randomUUID(),arguments:{message,workspaceId,harness:"codex"}});
    await send("检查表单");
    await send("检查表单");
    await send("检查样式");
    expect(last().jobs).toHaveLength(2);
    expect(last().jobs[1].status).toBe("waiting");
    expect(useRouter.getState().prefs.bound).toBeUndefined();
    useApp.getState().removeQueuedPrompt(0,last().jobs[1].tabId!);
    stopRouter();
    await vi.waitFor(()=>expect(last().jobs.map(j=>j.status)).toEqual(["done","cancelled"]),wait);
  });

  it("stages three Workers in one confirmation and dispatches them together only after approval", async () => {
    useApp.getState().updateSettings({ maxLiveProcesses: 4 });
    const request = () => {
      const id = crypto.randomUUID();
      addRequest({ id, harness: "codex", prompt: "拆分为三个会话并行开发", at: Date.now(), refs: [], jobs: [], answer: "" });
      return id;
    };
    const workspaceId = workspaces().find(w => w.cwd === path)!.workspaceId;
    const messages = ["检查导航", "检查输入框", "检查设置"];
    const stage = (id: string, message: string) => runTool(id, {
      tool: "create_worker", tabId: "router:test", requestId: crypto.randomUUID(),
      arguments: { message, title: message, workspaceId, harness: "antigravity" },
    });

    const cancelled = request();
    for (const message of messages) await stage(cancelled, message);
    useRouter.setState({ busy: undefined });
    decideProposal(cancelled, false);
    expect(last().proposals).toBeUndefined();
    expect(last().jobs).toEqual([]);

    const id = request();
    const calls = workerCalls.mock.calls.length;
    const results = await Promise.all(messages.map(message => stage(id, message)));
    expect(results).toEqual([1, 2, 3].map(count => expect.objectContaining({
      sent: false, status: "awaiting_confirmation", count,
    })));
    await expect(stage(id, messages[0])).resolves.toMatchObject({ count: 3 });
    decideProposal(id, true);
    expect(last().proposals?.map(proposal => proposal.message)).toEqual(messages);
    expect(last().jobs).toEqual([]);
    expect(workerCalls.mock.calls).toHaveLength(calls);

    useRouter.setState({ busy: undefined });
    decideProposal(id, true);
    decideProposal(id, true);
    expect(last().proposals).toBeUndefined();
    expect(last().jobs.map(job => job.message)).toEqual(messages);
    expect(new Set(last().jobs.map(job => job.tabId)).size).toBe(3);
    expect(useRouter.getState().prefs.bound).toBeUndefined();
    await vi.waitFor(() => expect(last().jobs.map(job => job.status)).toEqual(["done", "done", "done"]), wait);
    expect(workerCalls.mock.calls.slice(calls).map(([, message]) => message)).toEqual(messages);
  });

  it("keeps only the failed Worker pending when a batch can be partially dispatched", async () => {
    const { harnessCatalog } = useApp.getState();
    const id = crypto.randomUUID();
    const workspaceId = workspaces().find(w => w.cwd === path)!.workspaceId;
    addRequest({ id, harness: "codex", prompt: "新建两个会话", at: Date.now(), refs: [], jobs: [], answer: "" });
    const stage = (message: string, model?: string) => runTool(id, {
      tool: "create_worker", tabId: "router:test", requestId: crypto.randomUUID(),
      arguments: { message, title: message, workspaceId, harness: "codex", model },
    });
    await stage("指定模型", "gpt-test");
    await stage("默认模型");
    useRouter.setState({ busy: undefined });

    try {
      useApp.setState({ harnessCatalog: { ...harnessCatalog, codex: undefined } });
      decideProposal(id, true);
      expect(last().jobs.map(job => job.message)).toEqual(["默认模型"]);
      expect(last().proposals?.map(proposal => proposal.message)).toEqual(["指定模型"]);
      expect(useRouter.getState().issue).toContain("指定模型");
    } finally {
      useApp.setState({ harnessCatalog });
    }

    decideProposal(id, true);
    expect(last().jobs.map(job => job.message)).toEqual(["默认模型", "指定模型"]);
    expect(last().proposals).toBeUndefined();
    expect(useRouter.getState().issue).toBeUndefined();
    await vi.waitFor(() => expect(last().jobs.map(job => job.status)).toEqual(["done", "done"]), wait);
  });

  it("resolves active provider aliases before CLI initialization without exposing profile settings",async()=>{
    const provider=await mock.providerState();
    const profile={...provider.profiles[0],model:"glm-5.4",opusModel:"glm-5.4",sonnetModel:"glm-flash",
      haikuModel:"glm-flash",effortLevel:"max",modelCapabilities:"effort,max_effort"};
    const state={...useApp.getState(),lastInit:null,initModelCache:{},
      provider:{...provider,activeProfileId:profile.id,profiles:[profile]}};
    const models=workerModelsFor(state,"claude");
    expect(models[0]).toEqual({value:"default",displayName:"Default (recommended)",resolvedModel:"glm-5.4",
      supportedEffortLevels:["low","medium","high","max"]});
    expect(JSON.stringify(models)).not.toMatch(/keyTail|baseUrl|modelCapabilities/);
    expect(resolveWorkerSelection(state,"claude","glm-5.4 low")).toEqual({model:"opus",effort:"low"});
    expect(resolveWorkerSelection(state,"claude","haiku","low")).toEqual({model:"haiku",effort:"low"});
    expect(resolveWorkerSelection(state,"claude",undefined,"low")).toEqual({model:undefined,effort:"low"});
    expect(()=>resolveWorkerSelection(state,"claude","glm-5.4 ultra")).toThrow("强度");
    expect(()=>resolveWorkerSelection(state,"claude","deepseek-reasoner")).toThrow("模型");
  });

  it("lists the real Claude models and pins the requested Worker effort independently of defaults",async()=>{
    const {provider,initModelCache,lastInit,settings}=useApp.getState();
    const levels=["low","medium","high","max"];
    const models=[
      {value:"default",displayName:"Default (recommended)",resolvedModel:"glm-5.4[1m]",supportedEffortLevels:levels},
      {value:"opus",displayName:"GLM",resolvedModel:"glm-5.4",supportedEffortLevels:levels},
      {value:"haiku",displayName:"glm-flash",supportedEffortLevels:[]},
    ];
    useApp.setState({provider:null,initModelCache:{},lastInit:{models},settings:{...settings,defaultEffort:"max"}});
    const id=crypto.randomUUID();
    addRequest({id,harness:"claude",prompt:"在 app 工作区调用一个 Claude 会话，用 glm-5.4 low 检查改动",at:Date.now(),refs:[],jobs:[],answer:""});
    const workspaceId=workspaces().find(w=>w.cwd===path)!.workspaceId;
    const call=(tool:string,args:Record<string,string>)=>runTool(id,{tool,tabId:"router:test",requestId:crypto.randomUUID(),arguments:args});
    const create=(model:string,effort:string)=>call("create_worker",{workspaceId,harness:"claude",model,effort,message:"检查改动"});
    try {
      const list=await call("list_workspaces",{});
      expect(list).toMatchObject({agents:expect.arrayContaining([expect.objectContaining({
        id:"claude",models:expect.arrayContaining([expect.objectContaining(models[1])]),
      })])});
      await expect(create("glm-unknown","low")).rejects.toThrow("模型");
      await expect(create("glm-flash","low")).rejects.toThrow("强度");
      await expect(create("opus","ultra")).rejects.toThrow("强度");
      expect(last().jobs).toEqual([]);
      await create("GLM-5.4","low");
      const tabId=last().jobs[0].tabId!;
      expect(tab(tabId)).toMatchObject({model:"opus",effort:"low"});
      await vi.waitFor(()=>expect(sessionStarts).toHaveBeenCalledWith(expect.objectContaining({
        tabId,cwd:path,model:"opus",effort:"low",pinEffort:true,
      })),wait);
      expect(useApp.getState().settings.defaultEffort).toBe("max");
      await vi.waitFor(()=>expect(last().jobs[0].status).toBe("pending"),wait);
      await useApp.getState().respond(tab(tabId).chat.pending[0].requestId,{behavior:"allow"},false,tabId);
      await vi.waitFor(()=>expect(last().jobs[0].status).toBe("done"),wait);
    } finally {
      stopRouter();
      useApp.setState({provider,initModelCache,lastInit,settings});
    }
  });

  it("keeps the requested low effort when a queued or confirmed Claude Worker starts later",async()=>{
    const {provider,initModelCache,lastInit,settings}=useApp.getState();
    const levels=["low","medium","high","max"];
    const models=[
      {value:"default",displayName:"Default (recommended)",resolvedModel:"glm-5.4[1m]",supportedEffortLevels:levels},
      {value:"opus",displayName:"GLM",resolvedModel:"glm-5.4",supportedEffortLevels:levels},
    ];
    useApp.setState({provider:null,initModelCache:{},lastInit:{models},settings:{...settings,defaultEffort:"max",maxLiveProcesses:1}});
    configure({bound:undefined});
    const id=crypto.randomUUID();
    addRequest({id,harness:"claude",prompt:"在 app 新建两个 Claude 任务",at:Date.now(),refs:[],jobs:[],answer:""});
    const workspaceId=workspaces().find(w=>w.cwd===path)!.workspaceId;
    const create=(message:string,extra:Record<string,string>={})=>runTool(id,{tool:"create_worker",tabId:"router:test",requestId:crypto.randomUUID(),
      arguments:{message,workspaceId,harness:"claude",...extra}});
    try {
      await create("检查表单",{harness:"codex"});
      await create("检查改动",{model:"glm-5.4",effort:"low"});
      const [first,queued]=last().jobs;
      expect(first.status).not.toBe("waiting");
      expect(queued.status).toBe("waiting");
      expect(tab(queued.tabId!)).toMatchObject({model:"opus",effort:"low",effortTouched:true});
      stopRouter();
      await vi.waitFor(()=>expect(sessionStarts).toHaveBeenCalledWith(expect.objectContaining({
        tabId:queued.tabId,model:"opus",effort:"low",pinEffort:true,
      })),wait);
      await vi.waitFor(()=>expect(last().jobs[1].status).toBe("pending"),wait);
      await useApp.getState().respond(tab(queued.tabId!).chat.pending[0].requestId,{behavior:"allow"},false,queued.tabId!);
      await vi.waitFor(()=>expect(last().jobs.map(j=>j.status)).toEqual(["done","done"]),wait);
      expect(useApp.getState().settings.defaultEffort).toBe("max");
    } finally {
      useApp.setState({provider,initModelCache,lastInit,settings});
    }
  });

  it("keeps the requested low effort when the user confirms a Claude Worker",async()=>{
    const {provider,initModelCache,lastInit,settings}=useApp.getState();
    const levels=["low","medium","high","max"];
    const models=[
      {value:"default",displayName:"Default (recommended)",resolvedModel:"glm-5.4[1m]",supportedEffortLevels:levels},
      {value:"opus",displayName:"GLM",resolvedModel:"glm-5.4",supportedEffortLevels:levels},
    ];
    useApp.setState({provider:null,initModelCache:{},lastInit:{models},settings:{...settings,defaultEffort:"max",maxLiveProcesses:4}});
    configure({bound:undefined});
    const id=crypto.randomUUID();
    addRequest({id,harness:"claude",prompt:"新建一个 Claude 会话",at:Date.now(),refs:[],jobs:[],answer:""});
    const workspaceId=workspaces().find(w=>w.cwd===path)!.workspaceId;
    try {
      await runTool(id,{tool:"create_worker",tabId:"router:test",requestId:crypto.randomUUID(),
        arguments:{workspaceId,harness:"claude",model:"glm-5.4",effort:"low",message:"检查改动"}});
      expect(last().jobs).toEqual([]);
      expect(last().proposals?.[0]).toMatchObject({model:"glm-5.4",effort:"low"});
      useRouter.setState({busy:undefined});
      decideProposal(id,true);
      const tabId=last().jobs[0].tabId!;
      expect(tab(tabId)).toMatchObject({model:"opus",effort:"low",effortTouched:true});
      await vi.waitFor(()=>expect(sessionStarts).toHaveBeenCalledWith(expect.objectContaining({
        tabId,model:"opus",effort:"low",pinEffort:true,
      })),wait);
      await vi.waitFor(()=>expect(last().jobs[0].status).toBe("pending"),wait);
      await useApp.getState().respond(tab(tabId).chat.pending[0].requestId,{behavior:"allow"},false,tabId);
      await vi.waitFor(()=>expect(last().jobs[0].status).toBe("done"),wait);
    } finally {
      useApp.setState({provider,initModelCache,lastInit,settings});
    }
  });

  it("rotates a pre-scheduling Codex Router thread and previews a timed Antigravity message", async () => {
    setRouterModel("codex");
    configure({ bound: undefined, threads: { codex: "old-router" }, codexToolsVersion: undefined });
    const before = starts.mock.calls.length;
    await sendRouter("每个工作日 09:00 在 app 项目让 Antigravity 发送「检查昨天的提交」");
    await vi.waitFor(() => expect(last().finished).toBe(true), wait);
    expect(starts.mock.calls.slice(before).map(([args]) => args)).toEqual([
      expect.objectContaining({ harness: "codex", router: true, resumeSessionId: null }),
    ]);
    expect(last().jobs).toEqual([]);
    expect(last().proposals?.[0]).toMatchObject({
      message: "检查昨天的提交", target: { harness: "antigravity", cwd: path },
      schedule: { frequency: "weekly", weekdays: [1, 2, 3, 4, 5], time: "09:00" },
    });
    const thread = useRouter.getState().prefs.threads.codex;
    expect(thread).toBeTruthy();
    setRouterModel("codex");
    await sendRouter("查找昨天的提交");
    await vi.waitFor(() => expect(last().finished).toBe(true), wait);
    expect(starts.mock.calls.at(-1)?.[0].resumeSessionId).toBe(thread);
  });

  it("keeps a pasted image and a file local through clarification and attaches them only to the schedule draft", async () => {
    const image = { id: "pasted", name: "clipboard.png", index: 1, kind: "image" as const,
      mediaType: "image/png", data: "c2NyZWVuc2hvdA==" };
    const file = { id: "spec", name: "spec.md", index: 1, kind: "doc" as const, path: "/example/spec.md" };
    const items = [image, file];
    const before = workerCalls.mock.calls.length;
    useRouter.setState({ draftAttachments: items });
    await sendRouter("请在 app 新建任务，检查截图和文件");
    await vi.waitFor(() => expect(last().finished).toBe(true), wait);
    expect(last().jobs).toEqual([]);
    expect(last().proposals).toBeUndefined();
    expect(useRouter.getState().draftAttachments).toEqual(items);
    await sendRouter("每天 09:00 让 Antigravity 在 app 发送「检查截图和文件」");
    await vi.waitFor(() => expect(last().finished).toBe(true), wait);
    expect(last().jobs).toEqual([]);
    expect(last().proposals?.[0]).toMatchObject({ attachments: items, message: "检查截图和文件",
      schedule: { frequency: "daily", time: "09:00" } });
    expect(useRouter.getState().draftAttachments).toEqual([]);
    expect(useRouter.getState().turnAttachments).toBeUndefined();
    const calls = workerCalls.mock.calls.slice(before);
    expect(calls).toHaveLength(2);
    for (const [, text, images] of calls) {
      expect(images).toEqual([]);
      expect(text).toContain("schedule_message");
      for (const privateValue of [file.name, file.path, image.name, image.data]) expect(text).not.toContain(privateValue);
    }
    decideProposal(last().id, false);
    expect(last().proposals).toBeUndefined();
  });

  it("retains the requested model and effort across confirmation for an ACP Worker",async()=>{
    const id=crypto.randomUUID();
    addRequest({id,harness:"claude",prompt:"新建一个 Codex 会话",at:Date.now(),refs:[],jobs:[],answer:""});
    const workspaceId=workspaces().find(w=>w.cwd===path)!.workspaceId;
    await runTool(id,{tool:"create_worker",tabId:"router:test",requestId:crypto.randomUUID(),
      arguments:{workspaceId,harness:"codex",model:"gpt-test",effort:"low",message:"检查改动"}});
    expect(last().jobs).toEqual([]);
    expect(last().proposals?.[0]).toMatchObject({model:"gpt-test",effort:"low"});
    useRouter.setState({busy:undefined});
    decideProposal(id,true);
    const tabId=last().jobs[0].tabId!;
    await vi.waitFor(()=>expect(starts).toHaveBeenCalledWith(expect.objectContaining({
      tabId,initialConfig:expect.arrayContaining([{configId:"model",value:"gpt-test"},{configId:"thought_level",value:"low"}]),
    })),wait);
    await vi.waitFor(()=>expect(last().jobs[0].status).toBe("done"),wait);
  });

  const screenshot = { id: "screen", name: "private.png", path: "/example/private.png", index: 1,
    kind: "image" as const, mediaType: "image/png", data: "c2NyZWVu" };

  it("sends ordered images to Router and waits for approval before forwarding to a named workspace", async () => {
    setRouterModel("codex");
    const items = [screenshot, { ...screenshot, id: "detail", index: 2, data: "ZGV0YWls" }];
    const prompt = "请在 app 新建任务，检查两张截图";
    useRouter.setState({ draftAttachments: items });
    await sendRouter(prompt);
    const payload = items.map(({ mediaType, data, index }) => ({ mediaType, data, label: "[图片 " + index + "]" }));
    expect(workerCalls.mock.calls.at(-1)).toEqual([expect.stringMatching(/^router:/), expect.stringContaining(prompt), payload, "dispatch"]);
    expect(last().imageDelivery).toBe("sent");
    expect(JSON.stringify(last().images)).not.toContain(screenshot.name);
    expect(useRouter.getState().draftAttachments).toEqual([]);
    expect(last().jobs).toEqual([]);
    expect(last().proposals).toHaveLength(1);
    decideProposal(last().id, true);
    const job = last().jobs[0];
    expect(job.imageCount).toBe(2);
    await vi.waitFor(() => expect(last().jobs[0].status).toBe("done"), wait);
    expect(workerCalls).toHaveBeenCalledWith(job.tabId, prompt, payload);
    await sendRouter("继续检查");
    await vi.waitFor(() => expect(last().jobs[0].status).toBe("done"), wait);
    expect(workerCalls).toHaveBeenCalledWith(job.tabId, "继续检查", []);
  });

  it("restores failed images without marking delivery and supports image-only Claude turns", async () => {
    setRouterModel("claude");
    useRouter.setState({ draftAttachments: [screenshot] });
    const before = cli.mock.calls.length;
    const pending = sendRouter("");
    stopRouter();
    await pending;
    expect(last().imageDelivery).toBeUndefined();
    expect(cli.mock.calls).toHaveLength(before);
    expect(useRouter.getState().draftAttachments[0].data).toBe(screenshot.data);
    cli.mockRejectedValueOnce(new Error("offline"));
    await sendRouter("");
    expect(last().error).toBe("offline");
    expect(last().imageDelivery).toBe("sending");
    expect(useRouter.getState().draftAttachments[0].data).toBe(screenshot.data);
    await sendRouter("");
    expect(last().imageDelivery).toBe("sent");
    expect(last().answer).toContain("已收到 1 张图片");
    expect(cli.mock.calls.at(-1)?.[2]).toEqual([{ mediaType: screenshot.mediaType, data: screenshot.data }]);
    expect(useRouter.getState().draftAttachments).toEqual([]);
  });

  it("keeps image-only schedules local across clarification", async () => {
    useRouter.setState({ draftAttachments: [screenshot] });
    await sendRouter("帮我定时发送");
    expect(last().scheduledAttachmentCount).toBe(1);
    expect(last().images).toBeUndefined();
    expect(cli.mock.calls.at(-1)?.[2]).toEqual([]);
    await sendRouter("请在 app 新建任务检查这个问题");
    expect(cli.mock.calls.at(-1)?.[2]).toEqual([]);
    expect(last().jobs).toEqual([]);
    await sendRouter("每天 09:00 让 Codex 在 app 发送「检查截图」");
    expect(last().proposals?.[0].attachments).toEqual([screenshot]);
    expect(cli.mock.calls.at(-1)?.[2]).toEqual([]);
    decideProposal(last().id, false);
  });
});
