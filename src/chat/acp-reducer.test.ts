import { describe, expect, it } from "vitest";
import { createChatState, reduceChat, type ChatEvent } from "./reducer";
import type { ChatState } from "./types";

const reduce = (state: ChatState, event: ChatEvent, now = 1000) => reduceChat(state, event, now);
const update = (value: Record<string, unknown>): ChatEvent => ({ kind: "acp_update", update: value });
const chunk = (kind: string, text: string): ChatEvent => update({ sessionUpdate: kind, content: { type: "text", text } });
const ready: ChatEvent = { kind: "acp_ready", sessionId: "s", loaded: true, agentName: "agy", agentVersion: "1.5.21", configOptions: [], supportsImages: true };
const tool = { sessionUpdate: "tool_call", toolCallId: "call_1", name: "write_file", status: "in_progress", kind: "edit", title: "File hello.txt", locations: [{ path: "/tmp/p/hello.txt" }], rawInput: { Content: "hi", Overwrite: true, Path: "/tmp/p/hello.txt" } };

describe("ACP reducer", () => {
  it("builds a live turn and accounts usage", () => {
    let state = createChatState({ harness: "antigravity" });
    state = reduce(state, { kind: "local_user", text: "hello", images: [], timestamp: 900 });
    const output = "Created At: 2026-12-08T16:29:59+08:00\nCompleted At: 2026-12-08T16:29:59+08:00\nCommand exited with code 0.\n\nCommand output:\nhi";
    for (const event of [
      chunk("agent_thought_chunk", "think"), chunk("agent_message_chunk", "hello"), chunk("agent_message_chunk", " world"),
      update(tool),
      update({ sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed", kind: "edit", title: "File hello.txt", locations: [{ path: "/tmp/p/hello.txt" }], rawInput: { Content: "hi", Overwrite: true, Path: "/tmp/p/hello.txt" }, rawOutput: {}, content: [{ type: "diff", path: "/tmp/p/hello.txt", newText: "hi" }] }),
      update({ sessionUpdate: "tool_call", toolCallId: "call_2", name: "run_command", status: "in_progress", kind: "execute", title: "cat hello.txt", rawInput: { CommandLine: "cat hello.txt", WaitMsBeforeAsync: 5000, toolSummary: "Read hello.txt contents" } }),
      update({ sessionUpdate: "tool_call_update", toolCallId: "call_2", status: "completed", kind: "execute", title: "cat hello.txt", rawInput: { CommandLine: "cat hello.txt", WaitMsBeforeAsync: 5000, toolSummary: "Read hello.txt contents" }, rawOutput: { output, exit_code: 0 }, content: [{ type: "content", content: { type: "text", text: output } }] }),
      update({ sessionUpdate: "usage_update", used: 20, size: 1000 }),
      { kind: "acp_turn_end", stopReason: "end_turn", usage: { inputTokens: 10, cachedReadTokens: 2, outputTokens: 5 } } as ChatEvent,
    ]) state = reduce(state, event);
    expect(state.items[1]).toMatchObject({ kind: "assistant", blocks: [{ kind: "thinking", done: true, text: "think" }, { kind: "text", text: "hello world" }, { kind: "tool", name: "Write", status: "done" }, { kind: "tool", name: "Bash", status: "done" }] });
    expect(state.items[1]).toMatchObject({ blocks: [{}, {}, {}, { input: { command: "cat hello.txt", description: "Read hello.txt contents" }, result: { text: "hi" } }] });
    expect(state.items.at(-1)).toMatchObject({ kind: "turn_end", durationMs: 100, inputTokens: 10, cacheTokens: 2, outputTokens: 5 });
    expect(state).toMatchObject({ status: "idle", contextUsage: { inputTokens: 20, contextWindow: 1000 }, sessionUsage: { turns: 1, inputTokens: 10, cacheTokens: 2, outputTokens: 5 } });
  });

  it("adds permission options and mapped diff, then clears cancellation", () => {
    let state = createChatState({ harness: "antigravity" });
    state = reduce(state, { kind: "acp_permission", requestId: "p", toolCall: { ...tool, content: [{ type: "diff", path: "/tmp/p/hello.txt", newText: "hi" }] }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] });
    expect(state.pending[0]).toMatchObject({ toolName: "Write", input: { content: "hi" }, acpOptions: [{ optionId: "allow", kind: "allow_once" }] });
    expect(state.items[0]).toMatchObject({ blocks: [{ kind: "tool", name: "Write", input: { content: "hi" } }] });
    expect(reduce(state, { kind: "permission_cancelled", requestId: "p" }).pending).toEqual([]);
  });

  it("preserves previously streamed input in partial permission requests", () => {
    let state = createChatState({ harness: "antigravity" });
    state = reduce(state, update({ sessionUpdate: "tool_call", toolCallId: "run", kind: "execute", status: "in_progress", rawInput: { CommandLine: "cat hello.txt" } }));
    state = reduce(state, { kind: "acp_permission", requestId: "p", toolCall: { toolCallId: "run", title: "Run" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] });
    expect(state.pending[0]).toMatchObject({ toolName: "Bash", input: { command: "cat hello.txt" } });
  });

  it("keeps one assistant item when a notice interrupts streaming", () => {
    let state = createChatState({ harness: "antigravity" });
    state = reduce(state, { kind: "local_user", text: "hello", images: [] });
    state = reduce(state, chunk("agent_message_chunk", "first"));
    state = reduce(state, { kind: "local_notice", level: "warn", text: "notice" });
    state = reduce(state, chunk("agent_message_chunk", " second"));
    expect(state.items.filter((item) => item.kind === "assistant")).toMatchObject([{ blocks: [{ text: "first second" }] }]);
  });

  it("replaces old replay and preserves a user message typed during loading", () => {
    let state = createChatState({ harness: "antigravity" });
    state = reduce(state, { kind: "local_user", text: "old", images: [] });
    state = reduce(state, { kind: "local_acp_replay" });
    state = reduce(state, chunk("user_message_chunk", "/plan"));
    state = reduce(state, chunk("user_message_chunk", " Create a file"));
    state = reduce(state, chunk("agent_thought_chunk", "thinking"));
    state = reduce(state, chunk("agent_message_chunk", "ok"));
    state = reduce(state, { kind: "local_user", text: "new", images: [] });
    state = reduce(state, ready);
    expect(state.items.map((item) => item.kind === "user" ? item.text : item.kind)).toEqual(["/plan Create a file", "assistant", "new"]);
    expect(state.items[0]).not.toHaveProperty("timestamp");
    expect(state.items[1]).not.toHaveProperty("timestamp");
    const assistant = state.items[1];
    if (assistant.kind !== "assistant") throw new Error("expected assistant");
    expect(assistant.blocks[0]).toMatchObject({ kind: "thinking", done: true });
    expect(assistant.blocks[0]).not.toHaveProperty("durationMs");
    expect(state.acp?.replay).toBeUndefined();
  });

  it("settles a trailing replay thought without inventing a duration", () => {
    let state = reduce(createChatState({ harness: "antigravity" }), { kind: "local_acp_replay" });
    state = reduce(state, chunk("agent_thought_chunk", "thinking"));
    state = reduce(state, ready, 5000);
    const assistant = state.items[0];
    if (assistant.kind !== "assistant") throw new Error("expected assistant");
    expect(assistant.blocks[0]).toMatchObject({ kind: "thinking", done: true });
    expect(assistant.blocks[0]).not.toHaveProperty("durationMs");
  });

  it("suppresses only clean ACP exits outside a running turn", () => {
    const base = createChatState({ harness: "antigravity" });
    for (const code of [null, 0]) {
      const state = reduce({ ...base, status: "starting" }, { kind: "exit", code });
      expect(state.status).toBe("exited");
      expect(state.items).toEqual([]);
      expect(reduce({ ...base, status: "running" }, { kind: "exit", code }).items.at(-1)).toMatchObject({ kind: "notice" });
    }
    const startError = reduce({ ...base, status: "starting" }, { kind: "acp_error", during: "start", code: -32000, message: "Authentication required", authRequired: true });
    const stopped = reduce(startError, { kind: "exit", code: null });
    expect(stopped.status).toBe("exited");
    expect(stopped.items).toHaveLength(1);
    expect(stopped.items[0]).toMatchObject({ kind: "notice", level: "error" });
    const idleWithTool = reduce(base, update(tool));
    const settled = reduce(idleWithTool, { kind: "exit", code: 0 });
    expect(settled.items).toMatchObject([{ blocks: [{ kind: "tool", status: "interrupted" }] }]);
    expect(reduce({ ...base, status: "idle" }, { kind: "exit", code: 1 }).items.at(-1)).toMatchObject({ kind: "notice" });
    expect(reduce(createChatState(), { kind: "exit", code: null }).items.at(-1)).toMatchObject({ kind: "notice", text: "Claude 进程已退出（退出码 未知）" });
  });

  it("settles cancelled and failed turns and reports authentication", () => {
    let state = createChatState({ harness: "antigravity" });
    state = reduce(state, { kind: "local_user", text: "hello", images: [] });
    state = reduce(state, update(tool));
    const cancelled = reduce(state, { kind: "acp_turn_end", stopReason: "cancelled", usage: null });
    expect(cancelled.items[1]).toMatchObject({ blocks: [{ status: "interrupted" }] });
    expect(cancelled.items.at(-1)).toMatchObject({ kind: "turn_end", interrupted: true });
    const failed = reduce(state, { kind: "acp_error", during: "prompt", code: -1, message: "bad", authRequired: false });
    expect(failed.items.at(-1)).toMatchObject({ kind: "turn_end", isError: true, text: "bad" });
    const auth = reduce(state, { kind: "acp_error", during: "start", code: -32000, message: "Authentication required", authRequired: true });
    expect(auth.items.at(-1)).toMatchObject({ kind: "notice", text: "Antigravity 尚未登录。请在终端运行 agy 完成登录后重新发送。" });
  });
});
