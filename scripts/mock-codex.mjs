#!/usr/bin/env node
import { createInterface } from "node:readline";
import assert from "node:assert/strict";

const send = value => process.stdout.write(JSON.stringify(value) + "\n");
let threadId, turnId;
let pendingModels;
let ready = false;
let activeTurn = false;
let router = false;
let steered = false;
let asyncCall = "";
const titleCase = process.env.MOCK_CODEX_TITLE;
let titleModel;
const tried = [];
let savedName;
const sidePermissionCase = process.env.MOCK_CODEX_SIDE_PERMISSIONS;
let permissionProbe;
let sidePermission;
let probeCount = 0;
const skillsOnly = process.env.MOCK_CODEX_SKILLS_ONLY === "1";
const hasSkills = skillsOnly || process.env.MOCK_CODEX_SKILLS === "1";
const fastCase = process.env.MOCK_CODEX_FAST === "1";
let recordedServiceTier;
const notify = (method, data) => send({ method, params: { threadId, turnId, ...data } });
const finish = status => {
  activeTurn = false;
  notify("turn/completed", { turn: { id: turnId, status } });
};
const asyncItem = call => ({
  type:"agentMessage", id:call, text:"选择？\n- A\n- B\n\n补充？", delivery:"async",
  questions:[{title:"选择？",options:["A","B"]},{title:"补充？",options:null}],
});
const questionIds = call => [0, 1].map(i => JSON.stringify(["request_user_input_async", call, i]));
const parseQuestionReply = text => {
  const prefix = "<send_user_message_question_reply>\n";
  const suffix = "\n</send_user_message_question_reply>";
  assert(text.startsWith(prefix));
  assert(text.endsWith(suffix));
  return JSON.parse(text.slice(prefix.length, -suffix.length));
};
const assertAsyncReply = (text, call) => {
  const rows = parseQuestionReply(text);
  assert.deepEqual(rows.map(row => row.questionItemId), questionIds(call));
  assert.deepEqual(rows.map(row => row.question), ["选择？", "补充？"]);
  assert.deepEqual(rows.map(row => row.answer), ["B", "自由答案"]);
};
for await (const line of createInterface({input: process.stdin})) {
  const {id, method, params: p, result} = JSON.parse(line);
  const reply = result => send({id, result});
  if (method === "initialize") {
    assert.equal(p.clientInfo.name, "helm");
    assert.deepEqual(p.capabilities, {experimentalApi:true});
    reply({});
  } else if (method === "initialized") {
    ready = true;
  } else {
    assert(ready);
    if (skillsOnly) assert.equal(method, "skills/list");
    switch (method) {
      case "config/read":
        reply({config:{mcp_servers:{unrelated:{enabled:true}}}});
        break;
      case "model/list": {
        const titles = titleCase && titleCase !== "none" ? [{model:"gpt-6-luna"}] : [];
        if (titles.length && titleCase !== "missing") titles.push({model:"gpt-5.6-luna"});
        const fastFields = fastCase
          ? { serviceTiers: [{ id: "fast", name: "Fast", description: "Faster responses" }], defaultServiceTier: null }
          : {};
        const extraFastModels = fastCase
          ? [{ model: "plain", displayName: "Plain", isDefault: false, inputModalities: ["text"], defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "medium" }], serviceTiers: [] }]
          : [];
        const models = () => reply({data:[{model:"demo",displayName:"Demo",isDefault:true,inputModalities:["text","image"],
          defaultReasoningEffort:"medium",supportedReasoningEfforts:[{reasoningEffort:"medium"},{reasoningEffort:"ultra"}], ...fastFields}, ...extraFastModels, ...titles]});
        if (process.env.MOCK_RESUME_BARRIER) pendingModels = models;
        else models();
        break;
      }
      case "skills/list":
        if (hasSkills) {
          assert.equal(p.cwds[0], process.env.MOCK_CODEX_SKILL_CWD);
          reply({data:[{cwd:p.cwds[0],skills:[
            {name:"test-skill",description:"Run the test skill",path:"/mock/skills/test-skill/SKILL.md",enabled:true},
            {name:"disabled-skill",description:"Disabled",path:"/mock/skills/disabled-skill/SKILL.md",enabled:false},
          ]}]});
        } else send({id,error:{code:-32601,message:"Method not found"}});
        break;
      case "account/rateLimits/read":
        reply({rateLimits:{limitId:"codex",primary:{usedPercent:34,windowDurationMins:300,resetsAt:2000000000}}});
        break;
      case "thread/list":
        if (p.attachedToThreadId) {
          assert.equal(p.attachedToThreadId, "019b7a2c-4f10-7b31-8000-000000000003");
          reply({data:[{id:"019b7a2c-4f10-7b31-8000-000000000031"}]});
          break;
        }
        assert.equal(p.currentAccountOnly, true);
        reply({data:[{id:"saved",name:"任务",updatedAt:123,cwd:"/tmp",source:"cli",privateField:"private"}]});
        break;
      case "thread/delete":
        if (process.env.MOCK_CODEX_DELETE === "unsupported") {
          send({id, error:{code:-32601, message:"Method not found"}});
          break;
        }
        if (p.threadId === "019b7a2c-4f10-7b31-8000-000000000002") {
          send({id, error:{code:-32600, message:`no rollout found for thread id ${p.threadId}`}});
          break;
        }
        if (p.threadId === "019b7a2c-4f10-7b31-8000-000000000003" && !p.savedSideChatIds) {
          send({id, error:{code:-32600, message:"cannot delete thread while attached thread 019b7a2c-4f10-7b31-8000-000000000031 (tui_side_chat) exists; delete the attached thread first"}});
          break;
        }
        if (p.threadId === "019b7a2c-4f10-7b31-8000-000000000003") {
          assert.deepEqual(p.savedSideChatIds, ["019b7a2c-4f10-7b31-8000-000000000031"]);
          reply({});
          break;
        }
        if (p.threadId === "019b7a2c-4f10-7b31-8000-000000000009") {
          send({id, error:{code:-32603, message:"failed to delete thread state: database is locked"}});
          break;
        }
        reply({});
        break;
      case "thread/unsubscribe":
        if (permissionProbe && p.threadId === permissionProbe.id) {
          permissionProbe.closed = true;
          reply({});
          break;
        }
        assert.equal(p.threadId, "temporary-" + titleModel);
        titleModel = undefined;
        reply({});
        if (titleCase === "failed" && tried.length === 2) finish("completed");
        break;
      case "thread/read":
        assert.equal(p.threadId, threadId);
        reply({thread:{id:threadId, name:titleCase === "renamed" ? "Manual" : null}});
        if (titleCase === "renamed") finish("completed");
        break;
      case "thread/name/set":
        assert.equal(p.threadId, threadId);
        assert.equal(p.name, "Login review");
        assert(!savedName && !titleModel && titleCase !== "renamed");
        savedName = p.name;
        reply({});
        notify("thread/name/updated", {threadName:savedName});
        finish("completed");
        break;
      case "thread/compact/start":
        assert.deepEqual(p, { threadId });
        turnId = "compacting";
        reply({});
        notify("turn/started", { turn: { id: turnId } });
        finish("completed");
        break;
      case "thread/revert":
        assert.equal(p.threadId, threadId);
        assert.equal(p.beforeTurnId, "history-turn");
        reply({thread:{id:threadId}});
        break;
      case "thread/start":
      case "thread/resume":
      case "thread/fork":
        if (sidePermissionCase && method === "thread/start" && threadId === "side" && p.ephemeral) {
          assert.equal(typeof p.cwd, "string");
          assert.equal(p.model, "demo");
          assert.equal(activeTurn, false);
          const mode = p.approvalPolicy === "never" ? "full" : p.approvalsReviewer === "auto_review" ? "review"
            : p.approvalsReviewer === "user" ? "ask" : "custom";
          permissionProbe = { id: `permission-probe-${++probeCount}`, mode, closed: false };
          const response = {
            thread: { id: permissionProbe.id, ephemeral: true },
            approvalPolicy: mode === "custom" ? "untrusted" : p.approvalPolicy,
            approvalsReviewer: mode === "custom" ? "user" : p.approvalsReviewer,
            sandbox: { type: mode === "full" ? "dangerFullAccess" : mode === "custom" ? "readOnly" : "workspaceWrite" },
            ...(mode === "custom" ? { activePermissionProfile: { id: "test-custom-profile" } } : {}),
          };
          if (sidePermissionCase === "invalid") response.approvalPolicy = "never";
          reply(response);
          break;
        }
        if (p.threadSource === "thread_title") {
          assert.equal(method, "thread/start");
          assert.equal(p.ephemeral, true);
          assert.equal(p.permissions, ":read-only");
          assert.equal(p.approvalPolicy, "never");
          assert.equal(p.allowProviderModelFallback, false);
          assert.equal(p.config.features.shell_tool, false);
          assert.equal(p.config.mcp_servers.unrelated.enabled, false);
          assert.equal(titleModel, undefined);
          assert.equal(p.model, titleCase === "missing" || tried.length ? "gpt-6-luna" : "gpt-5.6-luna");
          tried.push(p.model);
          titleModel = p.model;
          const substituted = titleCase === "substituted" && tried.length === 1;
          reply({thread:{id:"temporary-" + titleModel,ephemeral:true}, model:substituted ? "demo" : titleModel,
            approvalPolicy:"never",sandbox:{type:"readOnly",networkAccess:false}});
          break;
        }
        router = p.baseInstructions?.includes("Helm Router") ?? false;
        if (router) {
          assert.equal(p.permissions, "helm_router");
          assert.equal(p.config.permissions.helm_router.filesystem[":root"], "deny");
          assert.equal(p.approvalPolicy, "never");
          assert.equal(p.config.features.shell_tool, false);
          assert.equal(p.config.mcp_servers.unrelated.enabled, false);
          if (method === "thread/start") {
            assert.equal(p.dynamicTools.length, 12);
            assert(p.dynamicTools.some(tool => tool.name === "schedule_message"));
            assert(p.dynamicTools.every(tool => tool.type === "function"));
          } else {
            assert(!p.dynamicTools, "use saved tools on resume");
          }
          threadId = p.threadId ?? "c67d3854-f15a-46be-880e-3c040e44a512";
          reply({thread:{id:threadId,historyMode:"paginated"},model:"demo",reasoningEffort:"medium",approvalPolicy:"never",
            sandbox:{type:"readOnly",networkAccess:false},activePermissionProfile:{id:"helm_router"}});
          break;
        }
        if (p.lastTurnId) assert.equal(p.lastTurnId, "history-turn");
        threadId = p.lastTurnId ? "middle" : method === "thread/fork" ? (p.ephemeral ? "side" : "fork") : (p.threadId ?? "fresh");
        if (method === "thread/start") {
          assert.equal(p.model, "demo");
          assert.equal(p.sandbox, "workspace-write");
          assert.equal(p.approvalsReviewer, "auto_review");
          assert.equal(p.approvalPolicy, "on-request");
        }
        if (method === "thread/resume") {
          assert.equal(p.approvalsReviewer,"user");
          assert.equal(p.excludeTurns,true);
        }
        if (fastCase) recordedServiceTier = p.serviceTier ?? null;
        reply({thread:{id:threadId,historyMode:"paginated"},model:p.model ?? "demo",reasoningEffort:"medium",...(fastCase ? {serviceTier:recordedServiceTier} : {})});
        // Hold the model list until the resume request arrives, then reply out of order.
        if (method === "thread/resume") pendingModels?.();
        break;
      case "thread/settings/update":
        assert.equal(p.threadId, "side");
        assert.equal(threadId, "side");
        assert.equal(permissionProbe.closed, true);
        assert.equal(activeTurn, false);
        if (sidePermissionCase === "unsupported") {
          send({ id, error: { code: -32601, message: "unsupported method" } });
          break;
        }
        sidePermission = permissionProbe.mode;
        if (sidePermission === "custom") {
          assert.equal(p.permissions, "test-custom-profile");
          assert.equal(p.approvalPolicy, "untrusted");
          assert(!p.sandboxPolicy);
        } else {
          assert.equal(p.sandboxPolicy.type, sidePermission === "full" ? "dangerFullAccess" : "workspaceWrite");
          assert.equal(p.approvalsReviewer, sidePermission === "review" ? "auto_review" : "user");
        }
        reply({});
        break;
      case "thread/turns/list": {
        assert.equal(p.itemsView, "full");
        const answers = ["侧边聊天", "选中导入\n保留原记录"].map((answer, i) => ({
          questionItemId: JSON.stringify(["request_user_input_async", "call_mock", i]),
          question: ["接入范围？", "导入方式？"][i], answer,
        }));
        const text = ` <send_user_message_question_reply>\n${JSON.stringify(answers)}\n</send_user_message_question_reply>\n`;
        reply({data:[{id:"history-turn",items:p.cursor ? [
          {type:"agentMessage",id:"call_history",text:"历史回复",delivery:"async",questions:[{title:"历史问题？",options:["是"]}]},
          {type:"userMessage",content:[{type:"text",text}]},
        ] : [{type:"userMessage",content:[{type:"text",text:"历史输入"}]}]}],nextCursor:p.cursor ? null : "page2"});
        break;
      }
      case "turn/start": {
        const text = p.input[0].text;
        if (sidePermissionCase && text.startsWith("check-permission-")) {
          assert.equal(p.threadId, "side");
          assert.equal(threadId, "side");
          assert.equal(text, `check-permission-${sidePermission}`);
          reply({turn:{id:text}});
          turnId = text;
          finish("completed");
          break;
        }
        if (p.threadId.startsWith("temporary-")) {
          assert.equal(p.model, titleModel);
          assert.equal(p.effort, "low");
          assert.equal(p.outputSchema.properties.title.type, "string");
          assert(text.includes("Check login"));
          assert(titleCase !== "substituted" || tried.length === 2);
          const ids = { threadId:p.threadId, turnId:"title-turn" };
          const failed = titleCase === "failed" || (titleCase === "retry" && tried.length === 1);
          notify("item/agentMessage/delta", {...ids,delta:"hidden"});
          notify("item/completed", {...ids,item:{type:"agentMessage",text:JSON.stringify({title:"Login review"})}});
          notify("turn/completed", {...ids,turn:{id:ids.turnId,status:failed ? "failed" : "completed"}});
          reply({turn:{id:ids.turnId}});
          break;
        }
        if (hasSkills) {
          assert.equal(text, "$test-skill check the project");
          assert.deepEqual(p.input[1], {type:"skill",name:"test-skill",path:"/mock/skills/test-skill/SKILL.md"});
          reply({turn:{id:"skill-turn"}});
          turnId = "skill-turn";
          finish("completed");
          break;
        }
        if (fastCase && text.startsWith("check-tier-")) {
          const expected = text === "check-tier-fast" ? "fast" : text === "check-tier-default" ? null : undefined;
          assert.equal(p.serviceTier, expected);
          reply({turn:{id:text}});
          turnId = text;
          finish("completed");
          break;
        }
        const followUp = text.startsWith("<send_user_message_question_reply>");
        turnId = followUp ? "followup-turn" : text;
        activeTurn = true;
        steered = false;
        assert.equal(p.threadId,threadId);
        if (router) {
          reply({turn:{id:turnId}});
          if (turnId === "router-steerable") {
            notify("item/agentMessage/delta", { itemId: "router-ready", delta: "Ready to steer" });
            break;
          }
          send({method:"item/tool/call",id:99,params:{threadId,turnId,namespace:null,
            callId:"router-tool",tool:"list_workspaces",arguments:{}}});
          break;
        }
        assert.deepEqual(p.collaborationMode,{mode:text === "questions" ? "plan" : "default",
          settings:{model:"demo",reasoning_effort:"ultra",developer_instructions:null}});
        assert.equal(p.model,"demo");
        assert.equal(p.effort,"ultra");
        reply({turn:{id:turnId}});
        if (titleCase) {
          notify("item/completed", {item:{type:"userMessage",content:p.input}});
          if (text === "Follow up") {
            assert.equal(tried.length, {preferred:1, missing:1, retry:2, substituted:2, failed:2, renamed:1, none:0}[titleCase]);
            assert.equal(Boolean(savedName), !["failed","renamed","none"].includes(titleCase));
            finish("completed");
          } else if (titleCase === "none") finish("completed");
          break;
        }
        if (turnId === "stop") break;
        if (turnId === "reconnect") {
          const error = { message: "Reconnecting... 2/5", additionalDetails: "private diagnostic" };
          notify("error", { threadId: "other", willRetry: true, error });
          notify("error", { willRetry: false, error });
          notify("error", { willRetry: true, error });
          notify("item/agentMessage/delta", { itemId: "text", delta: "Recovered" });
          finish("completed");
          break;
        }
        if (turnId === "multi-file-edit") {
          notify("item/completed", {
            item: { type: "fileChange", id: "patch", status: "completed", changes: [
              { path: "/tmp/edited.ts", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-before\n+after\n" },
              { path: "/tmp/new.ts", kind: { type: "add" }, diff: "new file\n" },
            ] },
          });
          finish("completed");
          break;
        }
        if (router && turnId === "router-steerable") {
          reply({});
          send({method:"item/tool/call",id:99,params:{threadId,turnId,namespace:null,
            callId:"router-tool",tool:"list_workspaces",arguments:{}}});
          break;
        }
        if (turnId === "steerable") {
          notify("item/agentMessage/delta", { itemId: "steer-ready", delta: "Ready to steer" });
          break;
        }
        if (followUp) {
          assertAsyncReply(text, "call_idle");
          finish("completed");
          break;
        }
        if (turnId === "questions" || turnId === "questionsdefault") {
          send({method:"item/tool/requestUserInput",id:turnId === "questions" ? 71 : 75,params:{threadId,turnId,itemId:"tool",isBlocking:true,questions:[
            {id:"choice",header:"方向",question:"同样的问题？",isOther:false,isSecret:false,options:[{label:"A",description:"第一个"}]},
            {id:"secret",header:"密钥",question:"同样的问题？",isOther:true,isSecret:true,options:null},
          ]}});
          break;
        }
        if (turnId === "skipquestions") {
          send({method:"item/tool/requestUserInput",id:72,params:{threadId,turnId,itemId:"tool",isBlocking:false,questions:[
            {id:"skip-choice",header:"跳过",question:"可以跳过吗？",isOther:false,isSecret:false,options:[{label:"是",description:"跳过"}]},
          ]}});
          break;
        }
        if (turnId === "resolvequestions") {
          send({method:"item/tool/requestUserInput",id:73,params:{threadId,turnId,itemId:"tool",isBlocking:false,questions:[
            {id:"resolved-choice",header:"失效",question:"已经解决吗？",isOther:false,isSecret:false,options:null},
          ]}});
          notify("serverRequest/resolved",{requestId:73});
          finish("completed");
          break;
        }
        if (turnId === "cancelquestions") {
          send({method:"item/tool/requestUserInput",id:74,params:{threadId,turnId,itemId:"tool",isBlocking:true,questions:[
            {id:"cancel-choice",header:"取消",question:"会取消吗？",isOther:false,isSecret:false,options:null},
          ]}});
          break;
        }
        if (turnId === "after-plan") {
          finish("completed");
          break;
        }
        if (turnId === "asyncq" || turnId === "idleasync") {
          asyncCall = turnId === "asyncq" ? "call_async" : "call_idle";
          notify("item/completed",{item:asyncItem(asyncCall)});
          notify("item/completed",{item:asyncItem(asyncCall)});
          if (turnId === "idleasync") finish("completed");
          break;
        }
        assert.equal(p.input[1].url,"data:image/png;base64,YQ==");
        notify("item/agentMessage/delta",{threadId:"unrelated",itemId:"wrong",delta:"wrong"});
        notify("item/agentMessage/delta",{itemId:"text",delta:"你好"});
        notify("item/completed",{item:{type:"agentMessage",id:"text",text:"你好"}});
        notify("item/started",{item:{type:"commandExecution",id:"cmd",command:"pwd"}});
        send({method:"item/commandExecution/requestApproval",id:"approval",params:{threadId,turnId,itemId:"cmd",command:"pwd"}});
        break;
      }
      case "turn/steer":
        assert.equal(p.threadId,threadId);
        assert.equal(p.expectedTurnId,turnId);
        assert.equal(activeTurn,true);
        assert.equal(steered,false);
        steered = true;
        if (router && turnId === "router-steerable") {
          reply({});
          send({method:"item/tool/call",id:99,params:{threadId,turnId,namespace:null,
            callId:"router-tool",tool:"list_workspaces",arguments:{}}});
          break;
        }
        if (turnId === "steerable") {
          assert.deepEqual(p.input, [
            { type: "text", text: "focus on tests" },
            { type: "image", url: "data:image/png;base64,YQ==" },
          ]);
          notify("item/agentMessage/delta", { itemId: "steer-result", delta: "Steered" });
        } else {
          assertAsyncReply(p.input[0].text, asyncCall);
        }
        reply({});
        finish("completed");
        break;
      case "turn/interrupt":
        assert.equal(p.turnId,turnId);
        reply({});
        finish("interrupted");
        break;
      case undefined:
        if (router && id === 99) {
          assert.equal(result.success, !turnId.includes("summary"));
          notify("item/agentMessage/delta",{itemId:"router-message",delta:result.contentItems[0].text});
          finish("completed");
          break;
        }
        if (id === 71 || id === 75) {
          assert.deepEqual(result,{answers:{
            choice:{answers:["A"]},
            secret:{answers:["sensitive-value"]},
          }});
          notify("serverRequest/resolved",{requestId:id});
          finish("completed");
          break;
        }
        if (id === 72 || id === 74) {
          assert.deepEqual(result,{answers:{}});
          if (id === 72) finish("completed");
          break;
        }
        assert.equal(id,"approval");
        assert.equal(result.decision,"accept");
        notify("item/completed",{item:{type:"commandExecution",id:"cmd",command:"pwd",aggregatedOutput:"/tmp",exitCode:0}});
        notify("thread/tokenUsage/updated",{tokenUsage:{last:{totalTokens:25,inputTokens:20,outputTokens:5},modelContextWindow:200000}});
        finish("completed");
        break;
      default: throw new Error(method);
    }
  }
}
