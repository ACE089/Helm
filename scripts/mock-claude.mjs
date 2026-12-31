#!/usr/bin/env node
// Stand-in for `claude` speaking the stream-json + control protocol. Prompt keywords pick a scenario:
// edit | ask | plan | auth | long | error | (default).
import readline from "node:readline";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { callRouter } from "./mock-router-tool.mjs";

const argv = process.argv.slice(2);
const hasFlag = (name) => argv.includes(name);
if (hasFlag("--version")) {
  process.stdout.write("2.1.337 (Claude Code Mock)\n");
  process.exit(0);
}
const flag = (name) => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};
let permissionMode = flag("--permission-mode") ?? "default";
const model = flag("--model") ?? "mock-model";
const toolsFlag = flag("--tools");
const sessionId = hasFlag("--fork-session") ? crypto.randomUUID() : (flag("--resume") ?? flag("--session-id") ?? crypto.randomUUID());
const router = flag("--mcp-config") !== undefined;
const commandsOnly = process.env.MOCK_CLAUDE_COMMANDS_ONLY === "1";
if (commandsOnly) {
  assert(hasFlag("--no-session-persistence"));
  assert(!hasFlag("--disable-slash-commands"));
  assert.equal(JSON.parse(flag("--settings")).disableAllHooks, true);
}
if (router) {
  assert.equal(toolsFlag, "");
  assert.equal(permissionMode, "default");
  assert(hasFlag("--strict-mcp-config"));
  assert(hasFlag("--disable-slash-commands"));
  assert(!hasFlag("--dangerously-skip-permissions"));
}

const MODELS = [
  { value: "default", displayName: "Default (recommended)", description: "Mock default", supportedEffortLevels: ["low", "medium", "high"], supportsFastMode: true },
  { value: "sonnet", displayName: "Sonnet", description: "Mock sonnet", supportedEffortLevels: ["low", "medium", "high", "max"] },
  { value: "haiku", displayName: "Haiku", description: "Mock haiku" },
];
const COMMANDS = [
  { name: "clear", description: "Clear conversation history", argumentHint: "" },
  { name: "compact", description: "Compact the conversation", argumentHint: "[instructions]" },
];
const USAGE = { input_tokens: 120, output_tokens: 45 };

const pendingPermissions = new Map();
const stdinQueue = [];
let permissionCounter = 0;
let messageCounter = 0;
let turnRunning = false;
let closing = false;
let systemInitSent = false;
let interruptRequested = false;

const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

function handleControl(message) {
  const request = message.request ?? {};
  const id = message.request_id;
  switch (request.subtype) {
    case "initialize":
      write({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: id,
          response: {
            commands: COMMANDS,
            models: MODELS,
            account: { tokenSource: "mock", apiProvider: "mock" },
            current_permission_mode: permissionMode,
          },
        },
      });
      return;
    case "set_permission_mode":
      if (request.mode === "bypassPermissions") {
        write({ type: "control_response", response: { subtype: "error", request_id: id, error: "bypassPermissions is not available in this session" } });
        return;
      }
      permissionMode = request.mode;
      write({ type: "control_response", response: { subtype: "success", request_id: id, response: { mode: request.mode } } });
      write({ type: "system", subtype: "status", permissionMode, session_id: sessionId });
      return;
    case "set_model":
      write({ type: "control_response", response: { subtype: "success", request_id: id, response: {} } });
      return;
    case "apply_flag_settings":
      if (process.env.MOCK_CLAUDE_REJECT_FLAG_SETTINGS === "1") {
        write({ type: "control_response", response: { subtype: "error", request_id: id, error: "Unsupported control request subtype: apply_flag_settings" } });
        return;
      }
      write({ type: "control_response", response: { subtype: "success", request_id: id, response: { settings: request.settings ?? {} } } });
      if (typeof request.settings?.fastMode === "boolean") {
        write({ type: "system", subtype: "status", fast_mode_state: request.settings.fastMode ? "on" : "off", session_id: sessionId });
      }
      return;
    case "get_task_output":
    case "stop_task":
      write({ type: "control_response", response: { subtype: "success", request_id: id,
        response: request.subtype === "stop_task" ? { stopped: request.task_id } : { output: request.task_id } } });
      return;
    case "interrupt":
      interruptRequested = true;
      stdinQueue.length = 0;
      for (const [permId, resolve] of pendingPermissions.entries()) {
        pendingPermissions.delete(permId);
        write({ type: "control_cancel_request", request_id: permId });
        resolve({ behavior: "deny", message: "[Request interrupted by user for tool use]", interrupt: true });
      }
      write({ type: "control_response", response: { subtype: "success", request_id: id, response: { still_queued: [] } } });
      return;
    default:
      write({
        type: "control_response",
        response: { subtype: "error", request_id: id, error: `Unsupported control request subtype: ${request.subtype}` },
      });
  }
}

function sendEvent(event) {
  write({ type: "stream_event", event, session_id: sessionId, parent_tool_use_id: null, uuid: crypto.randomUUID() });
}

function messageStart(id) {
  sendEvent({
    type: "message_start",
    message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, usage: USAGE },
  });
}

function messageStop(stopReason) {
  sendEvent({ type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: USAGE });
  sendEvent({ type: "message_stop" });
}

function assistantBlock(id, block) {
  write({
    type: "assistant",
    message: { id, type: "message", role: "assistant", model, content: [block], stop_reason: null, usage: USAGE },
    parent_tool_use_id: null,
    session_id: sessionId,
    uuid: crypto.randomUUID(),
  });
}

function toolResult(toolUseId, content, isError = false) {
  write({
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content, is_error: isError }] },
    parent_tool_use_id: null,
    session_id: sessionId,
    uuid: crypto.randomUUID(),
  });
}

async function streamBlock(index, block, deltas) {
  sendEvent({ type: "content_block_start", index, content_block: block });
  for (const delta of deltas) {
    sendEvent({ type: "content_block_delta", index, delta });
  }
  sendEvent({ type: "content_block_stop", index });
}

async function streamText(index, text) {
  await streamBlock(index, { type: "text", text: "" }, [{ type: "text_delta", text }]);
  assistantBlock(currentMessageId, { type: "text", text });
}

async function streamToolUse(index, name, input) {
  const id = `toolu_mock_${crypto.randomUUID().slice(0, 8)}`;
  const json = JSON.stringify(input);
  const cut = Math.ceil(json.length / 2);
  await streamBlock(index, { type: "tool_use", id, name, input: {} }, [
    { type: "input_json_delta", partial_json: json.slice(0, cut) },
    { type: "input_json_delta", partial_json: json.slice(cut) },
  ]);
  assistantBlock(currentMessageId, { type: "tool_use", id, name, input });
  return id;
}

async function askPermission(toolName, input, toolUseId, description, extra = {}) {
  permissionCounter += 1;
  const requestId = `perm-${permissionCounter}`;
  write({
    type: "control_request",
    request_id: requestId,
    request: { subtype: "can_use_tool", tool_name: toolName, input, tool_use_id: toolUseId, description, ...extra },
  });
  return new Promise((resolve) => pendingPermissions.set(requestId, resolve));
}

let currentMessageId = "";

function consumeMidTurnStdin() {
  if (stdinQueue.length === 0) return null;
  const injected = stdinQueue.shift();
  write({
    type: "user",
    isReplay: true,
    message: injected.message,
    session_id: sessionId,
    parent_tool_use_id: null,
    uuid: crypto.randomUUID(),
  });
  return promptText(injected);
}

async function runTurn(prompt) {
  if (router && prompt.includes("router-check")) {
    const denied = await askPermission("Bash", {command:"pwd"}, "unapproved-bash", "Do not run");
    assert.equal(denied.behavior, "deny");
    const config = JSON.parse(readFileSync(flag("--mcp-config"), "utf8"));
    const result = await callRouter(config, "list_workspaces");
    finishResult(JSON.stringify(result));
    return;
  }
  if (prompt.includes("crash")) process.exit(3);
  if (prompt.includes("echo-flags")) {
    currentMessageId = `msg_mock_${(messageCounter += 1)}`;
    messageStart(currentMessageId);
    const reply = JSON.stringify({ argv, permissionMode });
    await streamText(0, reply);
    messageStop("end_turn");
    finishResult(reply);
    return;
  }
  if (prompt.includes("perm-suggest")) {
    currentMessageId = `msg_mock_${(messageCounter += 1)}`;
    messageStart(currentMessageId);
    const input = { command: "git status" };
    const toolId = await streamToolUse(0, "Bash", input);
    messageStop("tool_use");
    const suggestions = [{ type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName: "Bash", ruleContent: "git status" }] }];
    const decision = await askPermission("Bash", input, toolId, "Check git status", {
      decision_reason: { type: "rule", reason: "Requires approval" },
      permission_suggestions: suggestions,
      agent_id: "agent-sub-1",
    });
    const out = JSON.stringify({ behavior: decision.behavior, updatedPermissions: decision.updatedPermissions ?? null });
    toolResult(toolId, out, decision.behavior !== "allow");
    messageStart(`msg_mock_${(messageCounter += 1)}`);
    currentMessageId = `msg_mock_${messageCounter}`;
    await streamText(0, "done");
    messageStop("end_turn");
    finishResult(out);
    return;
  }
  const scenario = ["edit", "ask", "plan", "auth", "long", "error"].find((word) => prompt.includes(word)) ?? "default";
  currentMessageId = `msg_mock_${(messageCounter += 1)}`;

  if (scenario === "auth") {
    const id = currentMessageId;
    write({
      type: "assistant",
      message: { id, type: "message", role: "assistant", model, content: [{ type: "text", text: "Not logged in · Please run /login" }], stop_reason: "stop_sequence", usage: USAGE },
      parent_tool_use_id: null,
      session_id: sessionId,
      error: "authentication_failed",
      is_api_error_message: true,
      uuid: crypto.randomUUID(),
    });
    write({ type: "result", subtype: "success", is_error: true, duration_ms: 3, total_cost_usd: 0, usage: USAGE, num_turns: 1, result: "Not logged in · Please run /login", session_id: sessionId, terminal_reason: "error" });
    return;
  }

  messageStart(currentMessageId);
  if (toolsFlag === "" || (toolsFlag === "AskUserQuestion" && scenario !== "ask")) {
    const reply = `Side-chat answer: ${prompt}`;
    await streamText(0, reply);
    messageStop("end_turn");
    finishResult(reply);
    return;
  }
  if (scenario === "default") {
    await streamBlock(0, { type: "thinking", thinking: "", signature: "" }, [
      { type: "thinking_delta", thinking: "Let me check the shell. " },
      { type: "thinking_delta", thinking: "A quick echo will do." },
    ]);
    assistantBlock(currentMessageId, { type: "thinking", thinking: "Let me check the shell. A quick echo will do.", signature: "" });
    await streamText(1, "I'll run a quick command. ");
    const toolId = await streamToolUse(2, "Bash", { command: "echo probe-ok", description: "Echo probe" });
    messageStop("tool_use");
    const decision = await askPermission("Bash", { command: "echo probe-ok", description: "Echo probe" }, toolId, "Echo probe");
    toolResult(toolId, decision.behavior === "allow" ? "probe-ok\n" : decision.message, decision.behavior !== "allow");
    if (decision.behavior === "deny" && decision.interrupt) {
      write({
        type: "user",
        interruptedByCancel: true,
        message: { role: "user", content: "[Request interrupted by user]" },
        parent_tool_use_id: null,
        session_id: sessionId,
        uuid: crypto.randomUUID(),
      });
      write({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        duration_ms: 400,
        total_cost_usd: 0,
        usage: USAGE,
        num_turns: 1,
        result: "",
        session_id: sessionId,
        terminal_reason: "aborted_tools",
      });
      return;
    }
    const injectedPrompt = consumeMidTurnStdin();
    const reply = injectedPrompt ? `Mid-turn acknowledged: ${injectedPrompt}` : "done";
    messageStart(`msg_mock_${(messageCounter += 1)}`);
    currentMessageId = `msg_mock_${messageCounter}`;
    await streamText(0, reply);
    messageStop("end_turn");
    finishResult(reply);
    return;
  }

  if (scenario === "edit") {
    const input = { file_path: "src/a.ts", old_string: "const a = 1", new_string: "const a = 2" };
    const toolId = await streamToolUse(0, "Edit", input);
    messageStop("tool_use");
    if (permissionMode === "acceptEdits") {
      toolResult(toolId, "The file src/a.ts has been updated.");
    } else {
      const decision = await askPermission("Edit", input, toolId, "Edit src/a.ts");
      toolResult(toolId, decision.behavior === "allow" ? "The file src/a.ts has been updated." : decision.message, decision.behavior !== "allow");
    }
    const injectedPrompt = consumeMidTurnStdin();
    const reply = injectedPrompt ? `Mid-turn acknowledged: ${injectedPrompt}` : "Updated.";
    messageStart(`msg_mock_${(messageCounter += 1)}`);
    currentMessageId = `msg_mock_${messageCounter}`;
    await streamText(0, reply);
    messageStop("end_turn");
    finishResult(reply);
    return;
  }

  if (scenario === "ask") {
    const input = {
      questions: [
        { question: "Which database?", header: "DB", multiSelect: false, options: [{ label: "Postgres", description: "Server" }, { label: "SQLite", description: "File" }] },
        { question: "Which features?", header: "Features", multiSelect: true, options: [{ label: "Auth" }, { label: "Billing" }] },
      ],
    };
    const toolId = await streamToolUse(0, "AskUserQuestion", input);
    messageStop("tool_use");
    const decision = await askPermission("AskUserQuestion", input, toolId, undefined);
    const answers = decision.updatedInput?.answers ?? {};
    toolResult(toolId, decision.behavior === "allow" ? JSON.stringify(answers) : decision.message, decision.behavior !== "allow");
    messageStart(`msg_mock_${(messageCounter += 1)}`);
    currentMessageId = `msg_mock_${messageCounter}`;
    await streamText(0, "Thanks for the answers.");
    messageStop("end_turn");
    finishResult("Thanks for the answers.");
    return;
  }

  if (scenario === "plan") {
    const input = { plan: "## Plan\n1. Read the config\n2. Update the build" };
    const toolId = await streamToolUse(0, "ExitPlanMode", input);
    messageStop("tool_use");
    const decision = await askPermission("ExitPlanMode", input, toolId, undefined);
    if (decision.behavior === "allow") {
      permissionMode = "acceptEdits";
      write({ type: "system", subtype: "status", permissionMode, session_id: sessionId });
      toolResult(toolId, "User approved the plan.");
    } else {
      toolResult(toolId, decision.message, true);
    }
    messageStart(`msg_mock_${(messageCounter += 1)}`);
    currentMessageId = `msg_mock_${messageCounter}`;
    await streamText(0, "Plan handled.");
    messageStop("end_turn");
    finishResult("Plan handled.");
    return;
  }

  if (scenario === "long") {
    interruptRequested = false;
    sendEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    let streamed = "";
    for (let i = 0; i < 40 && !interruptRequested; i += 1) {
      const chunk = `chunk${i} `;
      streamed += chunk;
      sendEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: chunk } });
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    sendEvent({ type: "content_block_stop", index: 0 });
    assistantBlock(currentMessageId, { type: "text", text: streamed });
    messageStop("end_turn");
    write({ type: "result", subtype: "success", is_error: false, duration_ms: 1200, total_cost_usd: 0, usage: USAGE, num_turns: 1, result: streamed, session_id: sessionId, terminal_reason: interruptRequested ? "interrupted" : "completed" });
    return;
  }

  // error
  await streamText(0, "Something went wrong.");
  messageStop("end_turn");
  write({ type: "result", subtype: "success", is_error: true, duration_ms: 5, total_cost_usd: 0, usage: USAGE, num_turns: 1, result: "API Error: overloaded (mock)", session_id: sessionId, terminal_reason: "error" });
}

function finishResult(text) {
  write({ type: "result", subtype: "success", is_error: false, duration_ms: 1400, total_cost_usd: 0.0123, usage: USAGE, num_turns: 2, result: text, session_id: sessionId, terminal_reason: "completed" });
}

function promptText(message) {
  const content = message.message?.content;
  if (typeof content === "string") return content;
  return (content ?? []).filter((block) => block.type === "text").map((block) => block.text).join("\n");
}

async function drainUserQueue() {
  if (turnRunning) return;
  turnRunning = true;
  try {
    while (stdinQueue.length > 0) {
      const message = stdinQueue.shift();
      interruptRequested = false;
      if (!systemInitSent) {
        systemInitSent = true;
        write({
          type: "system",
          subtype: "init",
          cwd: process.cwd(),
          session_id: sessionId,
          model,
          permissionMode,
          tools: router ? ["mcp__helm-router__list_workspaces"] : (toolsFlag === "" ? [] : ["Bash", "Edit", "Write", "Read", "AskUserQuestion", "ExitPlanMode"]),
          ...(router ? {mcp_servers:[{name:"helm-router",status:"connected"}]} : {}),
          slash_commands: COMMANDS.map((command) => command.name),
          apiKeySource: "none",
        });
      }
      write({ type: "user", isReplay: true, message: message.message, session_id: sessionId, parent_tool_use_id: null, uuid: crypto.randomUUID() });
      await runTurn(promptText(message));
      if (interruptRequested) break;
    }
  } finally {
    turnRunning = false;
    if (closing) process.exit(0);
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (commandsOnly) {
    assert.equal(message.type, "control_request");
    assert.equal(message.request.subtype, "initialize");
  }
  if (message.type === "control_request") handleControl(message);
  else if (message.type === "control_response") {
    const resolve = pendingPermissions.get(message.response?.request_id);
    if (resolve) {
      pendingPermissions.delete(message.response.request_id);
      resolve(message.response.response ?? {});
    }
  } else if (message.type === "user") {
    stdinQueue.push(message);
    void drainUserQueue();
  }
});
rl.on("close", () => {
  closing = true;
  if (!turnRunning) process.exit(0);
});
