import { describe, expect, it } from "vitest";
import { createChatState, reduceChat, type ChatEvent } from "./reducer";
import type { ChatState, Item } from "./types";

const reduce = (state: ChatState, event: ChatEvent, now = 1000) => reduceChat(state, event, now);
const update = (value: Record<string, unknown>): ChatEvent => ({ kind: "acp_update", update: value });
const chunk = (kind: string, text: string): ChatEvent => update({ sessionUpdate: kind, content: { type: "text", text } });
const ready: ChatEvent = { kind: "acp_ready", sessionId: "s", loaded: true, agentName: "agy", agentVersion: "1.5.21", configOptions: [], supportsImages: true };
const tool = { sessionUpdate: "tool_call", toolCallId: "call_1", name: "write_file", status: "in_progress", kind: "edit", title: "File hello.txt", locations: [{ path: "/tmp/p/hello.txt" }], rawInput: { Content: "hi", Overwrite: true, Path: "/tmp/p/hello.txt" } };
const daemon = (id: string, command: string) => ({
  sessionUpdate: "tool_call", toolCallId: id, name: "run_command", kind: "execute", status: "in_progress",
  rawInput: { CommandLine: command, IsDaemon: true, WaitMsBeforeAsync: 1000 },
});

describe("ACP reducer", () => {
  it("separates consecutive Codex messages", () => {
    let state = createChatState({ harness: "codex" });
    for (const [itemId, text] of [["a", "先"], ["a", "看看"], ["b", "找到了"]]) {
      state = reduce(state, update({ sessionUpdate: "agent_message_chunk", itemId, content: { type: "text", text } }));
    }
    expect(state.items.at(-1)).toMatchObject({ blocks: [{ kind: "text", text: "先看看" }, { kind: "text", text: "找到了" }] });
  });

  it("counts concurrent daemon commands across replies and correlates nonzero and successful exits", () => {
    const first = daemon("fail", "printf 'start'\n/bin/sh ./fail.sh");
    const second = daemon("ok", "/bin/sh ./ok.sh");
    let state = reduce(createChatState({ harness: "antigravity" }), { kind: "local_user", text: "run both", images: [] });
    state = reduce(state, update(first), 1100);
    state = reduce(state, update({ ...first, sessionUpdate: "tool_call_update", status: "pending" }), 1101);
    expect(state.shellTasks.filter((task) => task.backgrounded)).toEqual([]);
    state = reduce(state, update({ sessionUpdate: "tool_call_update", toolCallId: "fail", status: "in_progress" }), 1200);
    state = reduce(state, update(second), 1300);
    state = reduce(state, update({ ...second, sessionUpdate: "tool_call_update" }), 1400);
    state = reduce(state, update({ ...daemon("ordinary", "sleep 1"), rawInput: { CommandLine: "sleep 1", WaitMsBeforeAsync: 1000 } }));
    expect(state.shellTasks).toMatchObject([
      { id: "fail", command: first.rawInput.CommandLine, startedAt: 1200, backgrounded: true },
      { id: "ok", command: second.rawInput.CommandLine, startedAt: 1300, backgrounded: true },
    ]);
    state = reduce(state, { kind: "acp_turn_end", stopReason: "end_turn", usage: null }, 2000);
    expect(state.shellTasks).toHaveLength(2);
    state = reduce(state, { kind: "local_user", text: "next reply", images: [] });
    state = reduce(state, chunk("agent_thought_chunk", "thinking"));
    state = reduce(state, update({
      ...first, sessionUpdate: "tool_call_update", status: "completed",
      rawOutput: { exit_code: 7, output: "Command exited with code 7." },
    }), 2300);
    expect(state.shellTasks.map((task) => task.id)).toEqual(["ok"]);
    expect(state.items[1]).toMatchObject({ blocks: [{ id: "fail", status: "error", result: { isError: true } }, {}, {}] });
    expect(state.items.at(-1)).toMatchObject({ blocks: [{ kind: "thinking", done: false }] });
    state = reduce(state, update({
      sessionUpdate: "tool_call_update", toolCallId: "ok", status: "completed", rawOutput: { exit_code: 0 },
    }), 4200);
    expect(state.items[1]).toMatchObject({ blocks: [{}, { id: "ok", status: "done" }, {}] });
    expect(state.shellTasks).toEqual([]);
  });

  it("removes a cancelled daemon on the terminal tool update and clears tasks on process exit", () => {
    const call = daemon("cancel", "/bin/sh ./cancel.sh");
    let state = reduce(createChatState({ harness: "antigravity", status: "running" }), update(call));
    expect(state.shellTasks).toHaveLength(1);
    state = reduce(state, { kind: "local_interrupt" });
    expect(state.shellTasks).toHaveLength(1);
    state = reduce(state, update({
      ...call, sessionUpdate: "tool_call_update", status: "failed",
      rawOutput: { exit_code: -1, output: "Command was terminated by signal or canceled." },
    }));
    state = reduce(state, { kind: "acp_turn_end", stopReason: "cancelled", usage: null });
    expect(state.shellTasks).toEqual([]);
    expect(state.items.at(-1)).toMatchObject({ kind: "turn_end", interrupted: true });

    state = reduce(state, update(daemon("new", "sleep 30")));
    expect(reduce(state, { kind: "exit", code: 0 }).shellTasks).toEqual([]);
  });

  it("excludes historical daemon calls and commands awaiting or denied permission", () => {
    const call = daemon("guarded", "sleep 20");
    let state = reduce(createChatState({ harness: "antigravity" }), { kind: "local_acp_replay" });
    state = reduce(state, update(call));
    state = reduce(state, ready);
    expect(state.shellTasks).toEqual([]);
    state = reduce(state, update(call));
    state = reduce(state, { kind: "acp_permission", requestId: "p", toolCall: { toolCallId: "guarded" }, options: [] });
    expect(state.shellTasks.filter((task) => task.backgrounded)).toEqual([]);
    state = reduce(state, { kind: "local_denied", toolUseId: "guarded" });
    expect(state.shellTasks).toEqual([]);
  });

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

  it("tracks Codex blocking and optional questions independently through resolution and cleanup", () => {
    const question = (id: string, blocking: boolean, asyncMessage = false): ChatEvent => update({
      sessionUpdate: "codex_question", requestId: id, blocking, asyncMessage,
      questions: [{ id: `${id}-q`, question: "接入范围？", options: [] }],
    });
    const resolved = (id: string, text: string | null): ChatEvent => update({
      sessionUpdate: "codex_question_resolved", requestId: id, text, followUp: false,
    });
    let state = reduce(createChatState({ harness: "codex" }), { kind: "local_user", text: "go", images: [] });
    state = reduce(state, question("blocking", true));
    state = reduce(state, question("optional", false, true));
    expect(state.pending.map((request) => request.requestId)).toEqual(["blocking"]);
    expect(state.acp?.optionalQuestions?.map((request) => request.requestId)).toEqual(["optional"]);
    state = reduce(state, question("optional", false, true));
    expect(state.acp?.optionalQuestions).toHaveLength(1);

    state = reduce(state, resolved("blocking", "问：接入范围？\n答：完整接入"));
    expect(state.pending).toEqual([]);
    expect(state.acp?.optionalQuestions).toHaveLength(1);
    expect(state.items.at(-1)).toMatchObject({ kind: "user", id: "codex-answer-blocking", text: "问：接入范围？\n答：完整接入" });
    state = reduce(state, { kind: "acp_turn_end", stopReason: "end_turn", usage: null }, 2000);
    expect(state.acp?.optionalQuestions?.map((request) => request.requestId)).toEqual(["optional"]);
    expect(state.status).toBe("idle");

    state = reduce(state, resolved("optional", "问：补充说明？\n答：稍后"));
    expect(state.status).toBe("idle");
    expect(state.items.at(-2)).toMatchObject({ kind: "user", id: "codex-answer-optional" });
    expect(state.items.at(-1)).toMatchObject({ kind: "turn_end" });
    const count = state.items.length;
    state = reduce(state, resolved("optional", "问：补充说明？\n答：重复"));
    expect(state.items).toHaveLength(count);

    state = reduce(state, question("skip", false, true));
    state = reduce(state, resolved("skip", null));
    expect(state.items.some((item) => item.id === "codex-answer-skip")).toBe(false);
    state = reduce(state, question("cancelled", false, true));
    state = reduce(state, { kind: "permission_cancelled", requestId: "cancelled" });
    expect(state.acp?.optionalQuestions).toEqual([]);
  });


  it("orders trusted Codex answers around turn end and marks only non-follow-ups inline", () => {
    const question = (id: string, blocking: boolean, asyncMessage: boolean): ChatEvent => update({
      sessionUpdate: "codex_question", requestId: id, blocking, asyncMessage,
      questions: [{ id: `${id}-q`, question: "问题？", options: [] }],
    });
    const resolved = (id: string, followUp: boolean): ChatEvent => update({
      sessionUpdate: "codex_question_resolved", requestId: id, text: "问：问题？\n答：答案", followUp,
    });

    let blocking = reduce(createChatState({ harness: "codex" }), { kind: "local_user", text: "go", images: [] });
    blocking = reduce(blocking, question("late-blocking", true, false));
    blocking = reduce(blocking, { kind: "acp_turn_end", stopReason: "end_turn", usage: null });
    blocking = reduce(blocking, resolved("late-blocking", false));
    expect(blocking.items.filter((item) => item.id === "codex-answer-late-blocking")).toHaveLength(1);
    expect(blocking.items.at(-2)).toMatchObject({ kind: "user", id: "codex-answer-late-blocking", inlineReply: true });
    expect(blocking.items.at(-1)).toMatchObject({ kind: "turn_end" });
    expect(blocking.status).toBe("idle");

    let followUp = reduce(createChatState({ harness: "codex" }), { kind: "local_user", text: "go", images: [] });
    followUp = reduce(followUp, question("late-async", false, true));
    followUp = reduce(followUp, { kind: "acp_turn_end", stopReason: "end_turn", usage: null });
    followUp = reduce(followUp, { kind: "local_status", status: "running" });
    followUp = reduce(followUp, resolved("late-async", true));
    expect(followUp.items.at(-2)).toMatchObject({ kind: "turn_end" });
    expect(followUp.items.at(-1)).toMatchObject({ kind: "user", id: "codex-answer-late-async" });
    expect((followUp.items.at(-1) as Extract<Item, { kind: "user" }>).inlineReply).toBeUndefined();
  });

  it("suppresses Codex questions on replay and clears them on interrupt or exit without affecting other harnesses", () => {
    const question = update({
      sessionUpdate: "codex_question", requestId: "q", blocking: false, asyncMessage: true,
      questions: [{ id: "q1", question: "补充说明？", options: [] }],
    });
    let replaying = reduce(createChatState({ harness: "codex" }), { kind: "local_acp_replay" });
    replaying = reduce(replaying, question);
    expect(replaying.pending).toEqual([]);
    expect(replaying.acp?.optionalQuestions).toEqual([]);

    const other = reduce(createChatState({ harness: "antigravity" }), question);
    expect(other.pending).toEqual([]);
    expect(other.acp?.optionalQuestions ?? []).toEqual([]);

    let live = reduce(createChatState({ harness: "codex" }), question);
    expect(live.acp?.optionalQuestions).toHaveLength(1);
    const interrupted = reduce(live, { kind: "acp_turn_end", stopReason: "cancelled", usage: null });
    expect(interrupted.acp?.optionalQuestions).toEqual([]);
    live = reduce(createChatState({ harness: "codex", status: "running" }), question);
    expect(reduce(live, { kind: "exit", code: 0 }).acp?.optionalQuestions).toEqual([]);
    expect(reduce(live, { kind: "local_status", status: "exited" }).acp?.optionalQuestions).toEqual([]);
  });

  it("captures and updates step-keyed acpMessageId per turn for live and replayed updates", () => {
    let live = reduce(createChatState({ harness: "antigravity" }), { kind: "local_user", text: "first", images: [] });
    live = reduce(live, update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "t1" }, messageId: "step-1" }));
    live = reduce(live, update(tool));
    live = reduce(live, update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "a1" }, messageId: "step-5" }));
    live = reduce(live, update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "!" } }));
    live = reduce(live, { kind: "acp_turn_end", stopReason: "end_turn", usage: null });
    live = reduce(live, { kind: "local_user", text: "second", images: [] });
    live = reduce(live, update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "a2" }, messageId: "step-9" }));
    live = reduce(live, { kind: "acp_turn_end", stopReason: "end_turn", usage: null });

    const assistants = live.items.filter((item) => item.kind === "assistant");
    expect(assistants).toMatchObject([{ acpMessageId: "step-5" }, { acpMessageId: "step-9" }]);

    let replayed = reduce(createChatState({ harness: "antigravity" }), { kind: "local_acp_replay" });
    replayed = reduce(replayed, chunk("user_message_chunk", "q1"));
    replayed = reduce(replayed, update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "t1" }, messageId: "step-2" }));
    replayed = reduce(replayed, update(tool));
    replayed = reduce(replayed, chunk("user_message_chunk", "q2"));
    replayed = reduce(replayed, update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "a2" }, messageId: "step-7" }));
    replayed = reduce(replayed, ready);

    const replayedAssistants = replayed.items.filter((item) => item.kind === "assistant");
    expect(replayedAssistants).toMatchObject([{ acpMessageId: "step-2" }, { acpMessageId: "step-7" }]);
  });

  it("correlates successful Antigravity swarm additions without inventing failed or cross-harness members", () => {
    const childId = "22222222-2222-4222-8222-222222222222";
    const add = {
      sessionUpdate: "tool_call",
      toolCallId: "swarm-add-1",
      name: "swarm",
      status: "in_progress",
      rawInput: { action: "add", name: "tester" },
    };
    let state = reduce(
      createChatState({ harness: "antigravity" }),
      { kind: "local_user", text: "start checks", images: [] },
    );
    state = reduce(state, update(add));
    state = reduce(state, update({
      ...add,
      sessionUpdate: "tool_call_update",
      status: "completed",
      rawOutput: { conversation_id: childId },
    }));
    expect(state.subagents).toMatchObject({
      [childId]: {
        id: childId,
        sessionId: childId,
        toolUseId: "swarm-add-1",
        name: "tester",
        role: "worker",
        status: "running",
        inspectable: true,
      },
    });

    let replayed = reduce(
      createChatState({ harness: "antigravity" }),
      { kind: "local_acp_replay" },
    );
    replayed = reduce(replayed, update(add));
    replayed = reduce(replayed, update({
      ...add,
      sessionUpdate: "tool_call_update",
      status: "completed",
      rawOutput: { conversation_id: childId },
    }));
    expect(replayed.subagents).toBeUndefined();
    expect(replayed.acp?.replay?.subagents).toMatchObject({
      [childId]: { id: childId, sessionId: childId, status: "running" },
    });

    const existing = {
      id: childId,
      sessionId: childId,
      name: "tester",
      status: "waiting" as const,
      inspectable: true,
    };
    let discovered = reduce(
      createChatState({ harness: "antigravity" }),
      { kind: "local_subagents_sync", summaries: [existing] },
    );
    discovered = reduce(discovered, update({ ...add, toolCallId: "swarm-add-2" }));
    discovered = reduce(discovered, update({
      ...add,
      toolCallId: "swarm-add-2",
      sessionUpdate: "tool_call_update",
      status: "completed",
      content: [{
        type: "content",
        content: {
          type: "text",
          text: `Created At: now\nCompleted At: now\n{"conversation_id":"${childId}"}`,
        },
      }],
    }));
    expect(Object.keys(discovered.subagents ?? {})).toEqual([childId]);
    expect(discovered.subagents?.[childId]).toMatchObject({
      status: "waiting",
      toolUseId: "swarm-add-2",
    });

    const failed = reduce(
      reduce(createChatState({ harness: "antigravity" }), update(add)),
      update({
        ...add,
        sessionUpdate: "tool_call_update",
        status: "failed",
        rawOutput: { conversation_id: childId },
      }),
    );
    expect(failed.subagents).toBeUndefined();

    const otherHarness = reduce(
      reduce(createChatState({ harness: "codex" }), update(add)),
      update({
        ...add,
        sessionUpdate: "tool_call_update",
        status: "completed",
        rawOutput: { conversation_id: childId },
      }),
    );
    expect(otherHarness.subagents).toBeUndefined();
  });

  it("keeps same-turn active thinking unbroken when an earlier tool completes in place", () => {
    let state = reduce(createChatState({ harness: "antigravity" }), { kind: "local_user", text: "check", images: [] });
    state = reduce(state, update({
      sessionUpdate: "tool_call",
      toolCallId: "sub-call",
      name: "invoke_subagent",
      status: "in_progress",
      rawInput: { Role: "Researcher", TypeName: "research", Prompt: "inspect" },
    }), 1100);
    state = reduce(state, chunk("agent_thought_chunk", "先看"), 1200);
    state = reduce(state, update({
      sessionUpdate: "tool_call_update",
      toolCallId: "sub-call",
      status: "completed",
      rawOutput: { output: "done" },
    }), 1300);
    state = reduce(state, chunk("agent_thought_chunk", "结果"), 1400);

    const assistant = state.items.at(-1);
    expect(assistant?.kind).toBe("assistant");
    if (assistant?.kind === "assistant") {
      expect(assistant.blocks).toMatchObject([
        { kind: "tool", id: "sub-call", status: "done" },
        { kind: "thinking", text: "先看结果", done: false },
      ]);
    }
  });

});
