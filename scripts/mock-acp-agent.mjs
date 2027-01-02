#!/usr/bin/env node
import readline from "node:readline";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { agyPolicy, connectRouter } from "./mock-router-tool.mjs";

if (process.argv.includes("--version")) {
  process.stdout.write("mock agy 1.5.21\n");
  process.exit(0);
}
if (process.argv[2] === "conversations" && process.argv[3] === "clean") {
  const ids = process.argv.slice(4).filter((arg) => !arg.startsWith("-"));
  if (process.env.MOCK_ACP_DELETE_FILE) {
    appendFileSync(process.env.MOCK_ACP_DELETE_FILE, `${ids.join(",")}\n`);
  }
  if (process.env.MOCK_ACP_DELETE_NOT_FOUND === "1") {
    process.stderr.write(`Error: conversation "${ids[0] ?? ""}" not found\n`);
    process.exit(1);
  }
  if (process.env.MOCK_ACP_DELETE_FAIL === "1") {
    process.stderr.write("Error: mock delete failed\n");
    process.exit(1);
  }
  if (process.env.MOCK_ACP_DELETE_SKIP_ONCE_FILE && !existsSync(process.env.MOCK_ACP_DELETE_SKIP_ONCE_FILE)) {
    writeFileSync(process.env.MOCK_ACP_DELETE_SKIP_ONCE_FILE, `${ids.join(",")}\n`);
    process.stdout.write("No conversations matched.\nSkipped 1 conversation(s) modified before deletion.\n");
    process.exit(0);
  }
  if (process.env.MOCK_ACP_DELETE_SKIP_ACTIVE === "1") {
    const recovered = Boolean(process.env.MOCK_ACP_LOAD_FILE && existsSync(process.env.MOCK_ACP_LOAD_FILE));
    if (!recovered) {
      process.stdout.write(
        `No conversations matched.\nSkipped ${ids.length} conversation(s) locked or marked active in summaries.\n`,
      );
      process.exit(0);
    }
  }
  const count = process.env.MOCK_ACP_DELETE_ZERO === "1" ? 0 : ids.length;
  process.stdout.write(`Deleted ${count} conversation(s)\n`);
  process.exit(0);
}
process.stderr.write(`env:${Object.keys(process.env).sort().join(",")}\n`);
if (process.env.MOCK_ACP_DELAY_TERM === "1") {
  process.on("SIGTERM", () => setTimeout(() => process.exit(0), 300));
} else if (process.env.MOCK_ACP_TERM_FILE) {
  let recorded = false;
  const recordGraceful = () => {
    if (recorded) return;
    recorded = true;
    appendFileSync(process.env.MOCK_ACP_TERM_FILE, "graceful\n");
    process.exit(0);
  };
  process.on("SIGTERM", recordGraceful);
  process.stdin.on("end", recordGraceful);
}
const router = process.argv.includes("--agent");
let routerServer, routerClient;
if (router) {
  assert(process.argv.includes("helm-router"));
  assert(process.argv.includes("--include-default-customizations=false"));
  assert(!process.argv.includes("--dangerously-skip-permissions"));
  assert.match(readFileSync(".agents/agents/helm-router.md", "utf8"), /tools: \[\]/);
}
const plugin = Boolean(process.env.HELM_HARNESS_PLUGIN_ID);
const legacy = process.env.MOCK_ACP_LEGACY === "1";
const startDelay = Number(process.env.MOCK_ACP_START_DELAY_MS || 0);
const write = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const result = (id, value) => write({ id, result: value });
const error = (id, code, message, data) => write({ id, error: { code, message, ...(data === undefined ? {} : { data }) } });
let sessionId = process.env.MOCK_ACP_SESSION_ID || (router ? "a67d3854-f15a-46be-880e-3c040e44a512" : "mock-session");
let forkSource = null;
let slowPrompt = null;
let supportsForms = false;
const waiting = new Map();
const kimi = process.env.MOCK_ACP_AGENT_NAME === "Kimi Code CLI";
const configs = [
  { id: "model", name: "模型", category: "model", type: "select", currentValue: "mock-fast", options: [{ value: "mock-fast", name: "Mock Fast" }, { value: "mock-deep", name: "Mock Deep" }] },
  { id: kimi ? "thinking" : "thought_level", name: "思考程度", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
  { id: "mode", name: "模式", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }, { value: "accept-edits", name: "Accept Edits" }, { value: "plan", name: "Plan" }] },
];
const config = (id) => configs.find((option) => option.id === id);
if (kimi) {
  config("mode").options.push({ value: "yolo", name: "Ask When Needed" }, { value: "auto", name: "Never Ask" });
  config("mode").currentValue = process.env.MOCK_ACP_DEFAULT_MODE || "default";
} else if (process.env.MOCK_ACP_DEFAULT_MODE) {
  config("mode").currentValue = process.env.MOCK_ACP_DEFAULT_MODE;
}
const sessionShape = () => ({
  sessionId,
  models: { currentModelId: config("model").currentValue, availableModels: config("model").options.map((o) => ({ modelId: o.value, name: o.name })) },
  modes: { currentModeId: config("mode").currentValue, availableModes: config("mode").options.map((o) => ({ id: o.value, name: o.name })) },
  ...(legacy ? {} : { configOptions: plugin ? [null, { id: "invalid" }, ...configs] : configs }),
  _meta: {},
});
const update = (payload) => write({ method: "session/update", params: { sessionId, update: payload } });
const chunk = (kind, text, messageId) => update({ sessionUpdate: kind, content: { type: "text", text }, ...(messageId ? { messageId } : {}) });
const usage = { inputTokens: 10, outputTokens: 8, cachedReadTokens: 2, cachedWriteTokens: 0, thoughtTokens: 1, totalTokens: 18 };
const finish = (id, stopReason = "end_turn") => result(id, { stopReason, usage });

function prompt(id, params) {
  const text = (params.prompt || []).filter((part) => part.type === "text").map((part) => part.text).join("\n");
  if (text.startsWith("form-")) {
    if (text === "form-ok") assert.equal(supportsForms, true);
    const form = { sessionId, mode: "form", message: "Choose", requestedSchema: { type: "object", required: ["choice", "values", "flag", "count"], properties: {
      choice: { type: "string", oneOf: [{ const: "wire", title: "Visible label" }] },
      values: { type: "array", items: { anyOf: [{ const: "a,b", title: "Comma" }, { const: "c", title: "C" }] } },
      flag: { type: "boolean", default: false }, count: { type: "integer", default: 0 },
    } } };
    if (text === "form-wrong-session") form.sessionId = "wrong";
    if (text === "form-url") form.mode = "url";
    if (text === "form-cancel") slowPrompt = id;
    const wireId = 731;
    const onReply = reply => {
      if (text === "form-duplicate" && reply.error) {
        assert.equal(reply.error.code, -32602);
        waiting.set(wireId, onReply);
        chunk("agent_message_chunk", "duplicate rejected");
        return;
      }
      if (text === "form-ok" || text === "form-duplicate") assert.deepEqual(reply.result, { action: "accept", content: { choice: "wire", values: ["a,b", "c"], flag: false, count: 0 } });
      else if (text === "form-cancel" || text === "form-wire-cancel") assert.equal(reply.result?.action, "cancel");
      else assert.equal(reply.error?.code, -32602);
      if (text !== "form-cancel") finish(id);
    };
    waiting.set(wireId, onReply);
    write({ id: wireId, method: "elicitation/create", params: form });
    if (text === "form-duplicate") write({ id: wireId, method: "elicitation/create", params: form });
    if (text === "form-wire-cancel") write({ method: "$/cancel_request", params: { requestId: wireId } });
    if (text === "form-disabled") assert.equal(supportsForms, false);
  } else if (plugin && text === "usage") {
    result(id, { stopReason: "end_turn", usage: { ...usage, helmTurnTokens: 999 }, _meta: { helm: { turnUsage: { totalTokens: 42 } } } });
  } else if (plugin && text === "plan") {
    update({ sessionUpdate: "plan", entries: [{ content: "Build", status: "in_progress", priority: "medium" }] });
    finish(id);
  } else if (plugin && text === "malformed") {
    update({ sessionUpdate: "codex_turn", turnId: "spoofed", canRevert: true });
    update({ sessionUpdate: "config_option_update", configOptions: [null, ...configs] });
    write({ method: "session/update", params: {
      sessionId: "different-session",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "wrong tab" } },
    } });
    write({ method: "session/request_permission", id: "stale", params: { sessionId: "different", options: [] } });
    waiting.set("stale", reply => {
      assert.equal(reply.result?.outcome?.outcome, "cancelled");
      chunk("agent_message_chunk", "safe response");
      finish(id);
    });
  } else if (plugin && text === "crash") {
    const marker = process.env.MOCK_ACP_DESCENDANT_MARKER;
    assert(marker);
    const child = spawn(process.execPath, ["-e", 'setTimeout(() => require("node:fs").writeFileSync(process.argv[1], ""), 800)', marker], { stdio: "inherit" });
    child.on("spawn", () => process.exit(7));
  } else if (router && text.includes("router-steer-hold")) {
    assert(routerClient, "Router prompt arrived before MCP tools/list");
    slowPrompt = id;
    chunk("agent_message_chunk", "router-ready-to-steer");
  } else if (router && text.includes("router-steer-finish")) {
    assert.notEqual(slowPrompt, null);
    finish(slowPrompt);
    slowPrompt = null;
    routerClient.call("list_workspaces").then(res => {
      chunk("agent_message_chunk", JSON.stringify(res));
      finish(id);
    }).catch(e => error(id, -32603, e.message));
  } else if (router && text.includes("router-check")) {
    assert(routerClient, "Router prompt arrived before MCP tools/list");
    const permitted = {name:"mcp_helm-router_035d626f_list_workspaces",args:{}};
    waiting.set("router-permission", (reply) => {
      assert.equal(reply.result?.outcome?.optionId, "allow");
      const helper = routerServer.command;
      Promise.all([
        agyPolicy(helper, permitted, sessionId),
        agyPolicy(helper, permitted, sessionId, "non-router-root"),
        agyPolicy(helper, {name:"run_command",args:{ServerName:"helm-router",ToolName:"list_workspaces"}}, sessionId),
      ]).then(decisions => {
        assert.deepEqual(decisions, ["auto_approve", "deny", "deny"]);
        return routerClient.call("list_workspaces");
      }).then(result => {
        chunk("agent_message_chunk", JSON.stringify(result));
        finish(id);
      }).catch(e => error(id, -32603, e.message));
    });
    write({ id: "router-permission", method: "session/request_permission", params: {
      sessionId, toolCall: permitted,
      options: [{ optionId: "allow", kind: "allow_once" }],
    } });
  } else if (forkSource) {
    chunk("agent_message_chunk", `fork-of:${forkSource}`);
    finish(id);
  } else if (text.trim().toLowerCase() === "/usage") {
    const report = process.env.MOCK_ACP_USAGE_REPORT ?? [
      "- Context: 24000 / 200000 tokens (12%)",
      "- Total tokens: 48000 (input: 20000, cached read: 15000, output: 13000, incl. 5000 thinking)",
      "- **Antigravity Pro**: Shared quota",
      "  - Weekly Limit Remaining: 82% (resets 2026-12-20 08:00 CST)",
      "  - Five Hour Limit Remaining: 65% (resets 2026-12-16 15:30 CST)",
      "- **Antigravity Flash**: Fast models",
      "  - Five Hour Limit Remaining: 100% (resets 1970-01-01 08:00 CST)",
    ].join("\n");
    chunk("agent_message_chunk", report);
    result(id, { stopReason: "end_turn" });
  } else if (text.includes("fail")) {
    error(id, -32603, "Internal error", "mock failure");
  } else if (text === "steer-hold" || text === "steer-finish") {
    assert.notEqual(slowPrompt, null);
    finish(slowPrompt);
    slowPrompt = text === "steer-hold" ? id : null;
    chunk("agent_message_chunk", text);
    if (slowPrompt === null) {
      assert.deepEqual(params.prompt[1], { type: "image", mimeType: "image/png", data: "YQ==" });
      finish(id);
    }
  } else if (text === "commit-tools") {
    waiting.set("perm-exec", (execReply) => {
      assert.equal(execReply.result?.outcome?.outcome, "selected");
      assert.equal(execReply.result?.outcome?.optionId, "allow");
      waiting.set("perm-edit", (editReply) => {
        assert.equal(editReply.result?.outcome?.outcome, "selected");
        assert.equal(editReply.result?.outcome?.optionId, "deny");
        chunk("agent_thought_chunk", "Checking diff");
        chunk("agent_message_chunk", "Checked history.\n<commit_message>\n");
        chunk(
          "agent_message_chunk",
          `feat(acp): model=${config("model").currentValue} effort=${config("thought_level").currentValue} mode=${config("mode").currentValue}\n</commit_message>`,
        );
        finish(id);
      });
      write({
        id: "perm-edit",
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "t2", name: "edit", title: "Edit file", kind: "edit" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
      });
    });
    write({
      id: "perm-exec",
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId: "t1", name: "run_command", title: "git log", kind: "execute" },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      },
    });
  } else if (text === "commit-hang") {
    slowPrompt = id;
    if (process.env.MOCK_ACP_READY_FILE) writeFileSync(process.env.MOCK_ACP_READY_FILE, sessionId);
  } else if (text.includes("slow")) {
    chunk("agent_message_chunk", "waiting");
    slowPrompt = id;
  } else if (text.includes("fsread")) {
    waiting.set("fs-1", (reply) => {
      chunk("agent_message_chunk", reply.error ? `fs-error:${reply.error.code}` : "fs-ok");
      finish(id);
    });
    write({ id: "fs-1", method: "fs/read_text_file", params: { path: "/mock/file", sessionId } });
  } else if (text.includes("edit")) {
    update({ sessionUpdate: "tool_call", toolCallId: "tool-1", title: "Edit file", kind: "edit", status: "in_progress" });
    update({ sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "pending" });
    waiting.set("1", (reply) => {
      const outcome = reply.result?.outcome;
      if (outcome?.outcome === "cancelled") {
        finish(id, "cancelled");
      } else if (outcome?.optionId === "allow") {
        update({ sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed", content: [{ type: "diff", path: "/mock/file", oldText: "old", newText: "new" }] });
        chunk("agent_message_chunk", "Edit complete");
        finish(id);
      } else {
        update({ sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "failed" });
        finish(id);
      }
    });
    write({ id: "1", method: "session/request_permission", params: {
      sessionId, toolCall: { toolCallId: "tool-1", name: "edit", title: "Edit file", kind: "edit", rawInput: { path: "/mock/file" }, content: [{ type: "diff", path: "/mock/file", oldText: "old", newText: "new" }] },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
    } });
  } else {
    chunk("agent_thought_chunk", "Thinking");
    chunk("agent_message_chunk", "Hello");
    chunk("agent_message_chunk", " world");
    update({ sessionUpdate: "usage_update", used: 10, size: 100 });
    finish(id);
  }
}

const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (!message.method) {
    const callback = waiting.get(message.id);
    if (callback) { waiting.delete(message.id); callback(message); }
    return;
  }
  const { id, method, params = {} } = message;
  const commandsOnly = process.env.MOCK_ACP_COMMANDS_ONLY;
  if (commandsOnly) assert(["initialize", "session/new", "session/close"].includes(method));
  if (method === "initialize") {
    supportsForms = params.clientCapabilities?.elicitation?.form != null;
    if (process.env.MOCK_ACP_EXPECT_NO_FORMS === "1") assert.equal(supportsForms, false);
    if (plugin) {
      assert.equal(params._meta?.helm?.apiVersion, "1.7.0");
      assert(!process.argv.includes("--dangerously-skip-permissions"));
    }
    if (process.env.MOCK_ACP_ONLY_PROBE === "1") assert.equal(process.cwd(), process.env.HELM_PLUGIN_ROOT);
    if (process.env.MOCK_ACP_INIT_OVERSIZE === "1") {
      process.stdout.write("x".repeat(8 * 1024 * 1024 + 1));
      return;
    }
    if (process.env.MOCK_ACP_AUTH === "required") error(id, -32000, "Authentication required");
    else if (params.protocolVersion !== 1 || params.clientCapabilities?.terminal !== false ||
      params.clientCapabilities?.fs?.readTextFile !== false || params.clientCapabilities?.fs?.writeTextFile !== false ||
      params.clientInfo?.name !== "helm" || params.clientInfo?.title !== "Helm" || !params.clientInfo?.version) {
      error(id, -32602, "Invalid client capabilities or identity");
    }
    else result(id, {
      protocolVersion: process.env.MOCK_ACP_PROTOCOL ? Number(process.env.MOCK_ACP_PROTOCOL) : 1,
      _meta: { steering: { supported: process.env.MOCK_ACP_AGENT_NAME === "pi-acp" || process.env.MOCK_ACP_STEERING === "1" } },
      agentCapabilities: {
        loadSession: true,
        ...(process.env.MOCK_ACP_PLAN === "1" ? { _meta: { helm: { plan: true } } } : {}),
        ...(process.env.MOCK_ACP_USAGE === "1" ? { _meta: { helm: { turnUsage: true, usageHistory: true, quota: true } } } : {}),
        promptCapabilities: { image: true },
        ...(kimi ? { sessionCapabilities: { list: {}, fork: {}, resume: {}, close: {} } } : {}),
        ...(plugin ? { sessionCapabilities: { list: {}, fork: {} } } : {}),
      },
      agentInfo: {
        name: process.env.MOCK_ACP_AGENT_NAME || "Antigravity ACP Server",
        version: process.env.MOCK_ACP_AGENT_VERSION || (router ? "1.5.30" : "1.5.21"),
      },
      authMethods: [],
    });
  } else if (process.env.MOCK_ACP_ONLY_PROBE === "1") {
    error(id, -32603, "unexpected request in plugin probe");
  } else if (method === "session/fork") {
    if (process.env.MOCK_ACP_SAME_FORK === "1") {
      result(id, { sessionId: params.sessionId });
      return;
    }
    if (process.env.MOCK_ACP_PID_FILE) writeFileSync(process.env.MOCK_ACP_PID_FILE, String(process.pid));
    const forkMeta = plugin ? params._meta?.helm?.fork : params._meta?.jetbrains?.air?.fork;
    let suffix = "";
    if (forkMeta !== undefined) {
      if (!forkMeta || typeof forkMeta !== "object" || typeof forkMeta.messageId !== "string" || !forkMeta.messageId) {
        error(id, -32602, "Invalid fork point metadata");
        return;
      }
      if (forkMeta.messageId === "bad-message-id") {
        error(id, -32602, `fork point message "${forkMeta.messageId}" is not a message of this agent`);
        return;
      }
      suffix = `@${forkMeta.messageId}`;
    }
    const payload = `${Date.now()}-${Math.random()}::${params.sessionId}${suffix}`;
    sessionId = `fork-${BigInt(`0x${Buffer.from(payload).toString("hex")}`)}`;
    result(id, sessionShape());
  } else if (method === "session/close") {
    if (commandsOnly || kimi) assert.equal(params.sessionId, sessionId);
    if (process.env.MOCK_ACP_CLOSE_FILE) writeFileSync(process.env.MOCK_ACP_CLOSE_FILE, sessionId);
    if (process.env.MOCK_ACP_CLOSE_NO_RESPONSE !== "1") result(id, {});
  } else if (method === "session/new" || method === "session/load" || method === "session/resume") {
    if (process.env.MOCK_ACP_NEW_ERROR === "1") {
      error(id, -32603, "mock session failure");
      return;
    }
    if (router) {
      assert.equal(params.mcpServers.length, 1);
      [routerServer] = params.mcpServers;
      assert.equal(routerServer.name, "helm-router");
      assert.deepEqual(routerServer.args, ["--helm-router-acp-mcp"]);
      assert.deepEqual(routerServer.env, []);
      assert.deepEqual(params._meta.antigravity.eagerMcpServers, ["helm-router"]);
      // Return the session before the helper starts to exercise the readiness guard.
      setTimeout(async () => { routerClient = await connectRouter(routerServer); }, 120);
    } else {
      assert.deepEqual(params.mcpServers, []);
    }
    if (method === "session/resume") {
      sessionId = params.sessionId;
      if (sessionId.startsWith("fork-")) {
        const hex = BigInt(sessionId.slice(5)).toString(16);
        forkSource = Buffer.from(hex.length % 2 ? `0${hex}` : hex, "hex").toString().split("::").slice(1).join("::");
      }
    }
    if (method === "session/load") {
      sessionId = params.sessionId;
      if (process.env.MOCK_ACP_LOAD_FILE) {
        appendFileSync(process.env.MOCK_ACP_LOAD_FILE, `${sessionId}\n`);
      }
      chunk("user_message_chunk", "Earlier question");
      chunk("agent_thought_chunk", "Earlier thought");
      chunk("agent_message_chunk", "Earlier answer");
      update({ sessionUpdate: "tool_call", toolCallId: "old-tool", kind: "execute", status: "completed", title: "Run" });
    }
    const respond = () => {
      const commandUpdate = { sessionUpdate: "available_commands_update", availableCommands: [
        { name: "/test-skill", description: "Run the test skill", input: { hint: "what to check" } },
      ] };
      if (commandsOnly) write({ method: "session/update", params: {
        sessionId: "other-session", update: { ...commandUpdate, availableCommands: [] },
      } });
      if (commandsOnly === "before") update(commandUpdate);
      result(id, sessionShape());
      if (commandsOnly === "after") setTimeout(() => update(commandUpdate), 50);
      if (process.env.MOCK_ACP_ADVERTISE_USAGE === "1") {
        update({
          sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "usage", description: "Show session token usage and account quota" }],
        });
      }
      if (process.env.MOCK_ACP_REPORT_PID === "1") update({ sessionUpdate: "mock_pid", pid: process.pid });
      if (method === "session/load") {
        update({ sessionUpdate: "usage_update", used: 10, size: 100 });
        update({ sessionUpdate: "session_info_update", title: "Earlier session" });
      }
    };
    if (startDelay > 0) setTimeout(respond, startDelay); else respond();
  } else if (method === "_session/steering") {
    assert.equal(params._meta.steering.idleBehavior, "promptRequired");
    result(id, { outcome: slowPrompt === null ? "promptRequired" : "injected" });
  } else if (method === "session/prompt") {
    prompt(id, params);
  } else if (method === "session/cancel") {
    if (slowPrompt !== null) { const pending = slowPrompt; slowPrompt = null; finish(pending, "cancelled"); }
  } else if (method === "session/set_config_option" || method === "session/set_mode" || method === "session/set_model") {
    if (legacy && method === "session/set_config_option") { error(id, -32601, "Method not found"); return; }
    const configId = method === "session/set_mode" ? "mode" : method === "session/set_model" ? "model" : params.configId;
    const value = method === "session/set_mode" ? params.modeId : method === "session/set_model" ? params.modelId : params.value;
    const option = config(configId);
    if (!option || !option.options.some((o) => o.value === value)) { error(id, -32602, "Invalid option"); return; }
    option.currentValue = value;
    if (configId === "mode" && process.env.MOCK_ACP_MODE_RESETS_MODEL === "1") config("model").currentValue = "mock-fast";
    if (method === "session/set_config_option") {
      update({ sessionUpdate: "config_option_update", configOptions: configs });
      result(id, { configOptions: configs });
    } else result(id, {});
  } else if (method === "_helm/usage/history") {
    assert.deepEqual(Object.keys(params).sort(), ["bucketMs", "fromMs", "toMs"]);
    assert.equal(params.bucketMs, 900000);
    result(id, { rows: [{ at: params.fromMs, tokens: 42 }] });
  } else if (method === "_helm/usage/quota") {
    assert.deepEqual(params, {});
    result(id, { groups: [{ name: "Plan", buckets: [{ id: "daily", name: "Daily", remainingFraction: 0.4 }] }] });
  } else if (method === "session/list") {
    const first = [
      { sessionId: "s1", cwd: "/one", title: "First", updatedAt: "2026-01-01" },
      { sessionId: "s2", cwd: "/two", title: "Second", updatedAt: "2026-01-02" },
    ];
    result(id, params.cursor ? { sessions: [{ sessionId: "s3", cwd: "/three", title: "Third", updatedAt: null }] } : { sessions: first, nextCursor: "page-2" });
  } else if (id !== undefined) error(id, -32601, "Method not found");
});
