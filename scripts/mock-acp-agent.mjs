#!/usr/bin/env node
import readline from "node:readline";
import { writeFileSync } from "node:fs";

if (process.argv.includes("--version")) {
  process.stdout.write("mock agy 1.5.21\n");
  process.exit(0);
}
process.stderr.write(`env:${Object.keys(process.env).sort().join(",")}\n`);
if (process.env.MOCK_ACP_DELAY_TERM === "1") {
  process.on("SIGTERM", () => setTimeout(() => process.exit(0), 300));
}
const legacy = process.env.MOCK_ACP_LEGACY === "1";
const startDelay = Number(process.env.MOCK_ACP_START_DELAY_MS || 0);
const write = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const result = (id, value) => write({ id, result: value });
const error = (id, code, message, data) => write({ id, error: { code, message, ...(data === undefined ? {} : { data }) } });
let sessionId = "mock-session";
let forkSource = null;
let slowPrompt = null;
const waiting = new Map();
const configs = [
  { id: "model", name: "模型", category: "model", type: "select", currentValue: "mock-fast", options: [{ value: "mock-fast", name: "Mock Fast" }, { value: "mock-deep", name: "Mock Deep" }] },
  { id: "thought_level", name: "思考程度", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
  { id: "mode", name: "模式", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }, { value: "accept-edits", name: "Accept Edits" }, { value: "plan", name: "Plan" }] },
];
const config = (id) => configs.find((option) => option.id === id);
const sessionShape = () => ({
  sessionId,
  models: { currentModelId: config("model").currentValue, availableModels: config("model").options.map((o) => ({ modelId: o.value, name: o.name })) },
  modes: { currentModeId: config("mode").currentValue, availableModes: config("mode").options.map((o) => ({ id: o.value, name: o.name })) },
  ...(legacy ? {} : { configOptions: configs }),
  _meta: {},
});
const update = (payload) => write({ method: "session/update", params: { sessionId, update: payload } });
const chunk = (kind, text) => update({ sessionUpdate: kind, content: { type: "text", text } });
const usage = { inputTokens: 10, outputTokens: 8, cachedReadTokens: 2, cachedWriteTokens: 0, thoughtTokens: 1, totalTokens: 18 };
const finish = (id, stopReason = "end_turn") => result(id, { stopReason, usage });

function prompt(id, params) {
  const text = (params.prompt || []).filter((part) => part.type === "text").map((part) => part.text).join("\n");
  if (forkSource) {
    chunk("agent_message_chunk", `fork-of:${forkSource}`);
    finish(id);
  } else if (text.includes("fail")) {
    error(id, -32603, "Internal error", "mock failure");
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
  if (method === "initialize") {
    if (process.env.MOCK_ACP_AUTH === "required") error(id, -32000, "Authentication required");
    else if (params.protocolVersion !== 1 || params.clientCapabilities?.terminal !== false ||
      params.clientCapabilities?.fs?.readTextFile !== false || params.clientCapabilities?.fs?.writeTextFile !== false ||
      params.clientInfo?.name !== "helm" || params.clientInfo?.title !== "Helm" || !params.clientInfo?.version) {
      error(id, -32602, "Invalid client capabilities or identity");
    }
    else result(id, { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } }, agentInfo: { name: "mock-acy", version: "1.5.21" }, authMethods: [] });
  } else if (method === "session/fork") {
    if (process.env.MOCK_ACP_PID_FILE) writeFileSync(process.env.MOCK_ACP_PID_FILE, String(process.pid));
    const payload = `${Date.now()}-${Math.random()}::${params.sessionId}`;
    sessionId = `fork-${BigInt(`0x${Buffer.from(payload).toString("hex")}`)}`;
    result(id, sessionShape());
  } else if (method === "session/close") {
    if (process.env.MOCK_ACP_CLOSE_NO_RESPONSE !== "1") result(id, {});
  } else if (method === "session/new" || method === "session/load" || method === "session/resume") {
    if (method === "session/resume") {
      sessionId = params.sessionId;
      if (sessionId.startsWith("fork-")) {
        const hex = BigInt(sessionId.slice(5)).toString(16);
        forkSource = Buffer.from(hex.length % 2 ? `0${hex}` : hex, "hex").toString().split("::").slice(1).join("::");
      }
    }
    if (method === "session/load") {
      sessionId = params.sessionId;
      chunk("user_message_chunk", "Earlier question");
      chunk("agent_thought_chunk", "Earlier thought");
      chunk("agent_message_chunk", "Earlier answer");
      update({ sessionUpdate: "tool_call", toolCallId: "old-tool", kind: "execute", status: "completed", title: "Run" });
    }
    const respond = () => {
      result(id, sessionShape());
      if (process.env.MOCK_ACP_REPORT_PID === "1") update({ sessionUpdate: "mock_pid", pid: process.pid });
      if (method === "session/load") {
        update({ sessionUpdate: "usage_update", used: 10, size: 100 });
        update({ sessionUpdate: "session_info_update", title: "Earlier session" });
      }
    };
    if (startDelay > 0) setTimeout(respond, startDelay); else respond();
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
    if (method === "session/set_config_option") {
      update({ sessionUpdate: "config_option_update", configOptions: configs });
      result(id, { configOptions: configs });
    } else result(id, {});
  } else if (method === "session/list") {
    const first = [
      { sessionId: "s1", cwd: "/one", title: "First", updatedAt: "2026-01-01" },
      { sessionId: "s2", cwd: "/two", title: "Second", updatedAt: "2026-01-02" },
    ];
    result(id, params.cursor ? { sessions: [{ sessionId: "s3", cwd: "/three", title: "Third", updatedAt: null }] } : { sessions: first, nextCursor: "page-2" });
  } else if (id !== undefined) error(id, -32601, "Method not found");
});
