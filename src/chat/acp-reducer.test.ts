import { describe, expect, it } from "vitest";
import { replayAcpUpdates } from "./acp-reducer";
import { createChatState, reduceChat, type ChatEvent } from "./reducer";
import type { ChatState, Item } from "./types";

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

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
  it.each(["mode", "permission"])("tracks current mode updates for the %s option", (id) => {
    const state = reduce(createChatState({ harness: "antigravity" }), {
      ...ready, configOptions: [{ id, ...(id === "permission" ? { category: "mode" } : {}), name: "Mode", currentValue: "default", options: [] }],
    });
    const changed = reduce(state, update({ sessionUpdate: "current_mode_update", currentModeId: "plan" }));
    expect(changed.acp?.configOptions[0].currentValue).toBe("plan");
    expect(state.acp?.configOptions[0].currentValue).toBe("default");
  });

  it("shows only the current Antigravity preview while replay is pending", () => {
    const initial = createChatState({ harness: "antigravity", sessionId: "s", status: "starting" });
    const waiting = reduce(initial, { kind: "local_acp_replay" });
    const preview = { kind: "acp_preview", sessionId: "s", messages: [{ role: "user", text: "preview" }] } satisfies ChatEvent;
    expect(reduce(waiting, { ...preview, sessionId: "other" })).toBe(waiting);
    const shown = reduce(waiting, preview);
    expect(shown.acp?.replay?.preview).toEqual(preview.messages);
    expect(shown.items).toEqual([]);
    expect(shown.status).toBe("starting");
    const replay = reduce(shown, chunk("user_message_chunk", "original"));
    expect(replay.acp?.replay?.preview).toEqual(preview.messages);
    const loaded = reduce(replay, ready);
    expect(loaded.items).toMatchObject([{ kind: "user", text: "original" }]);
    expect(loaded.acp?.replay).toBeUndefined();
    expect(reduce(loaded, preview)).toBe(loaded);
    expect(reduce(shown, { kind: "exit", code: 0 }).acp?.replay).toBeUndefined();
    expect(reduce(shown, { kind: "acp_error", during: "start", code: null, message: "failed", authRequired: false }).acp?.replay).toBeUndefined();
  });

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
    expect(state.finishedShellTasks).toMatchObject([
      { id: "fail", outcome: "failed", startedAt: 1200, endedAt: 2300 },
      { id: "ok", outcome: "completed", startedAt: 1300, endedAt: 4200 },
    ]);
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
    expect(state.finishedShellTasks).toMatchObject([{ id: "cancel", outcome: "stopped" }]);
    expect(state.items.at(-1)).toMatchObject({ kind: "turn_end", interrupted: true });

    state = reduce(state, update(daemon("new", "sleep 30")));
    const exited = reduce(state, { kind: "exit", code: 0 });
    expect(exited.shellTasks).toEqual([]);
    expect(exited.finishedShellTasks).toMatchObject([
      { id: "cancel", outcome: "stopped" },
      { id: "new", outcome: "stopped" },
    ]);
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

  it("captures autoCompactOverride from acp_ready and optional autoCompactTokens from usage_update", () => {
    let state = createChatState({ harness: "antigravity" });
    state = reduce(state, {
      ...ready,
      autoCompactOverride: { kind: "percent", value: 80 },
    });
    expect(state.acp?.autoCompactOverride).toEqual({ kind: "percent", value: 80 });
    state = reduce(
      state,
      update({
        sessionUpdate: "usage_update",
        used: 120_000,
        size: 1_000_000,
        _meta: { antigravity: { autoCompactTokens: 750_000 } },
      }),
    );
    expect(state.contextUsage).toMatchObject({
      inputTokens: 120_000,
      contextWindow: 1_000_000,
      autoCompactWindow: 750_000,
    });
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

  it("keeps Kimi replay free of injected date reminders and preserves ordinary user text", () => {
    let state = reduce(createChatState({ harness: "kimi" }), { kind: "local_acp_replay" });
    state = reduce(state, chunk("user_message_chunk", "hello"));
    state = reduce(state, chunk("user_message_chunk", "<system-reminder>\nToday's date is 2026-01-01.\n</system-reminder>"));
    state = reduce(state, chunk("user_message_chunk", " world"));
    state = reduce(state, ready);
    expect(state.items).toMatchObject([{ kind: "user", text: "hello world" }]);
    const auth = reduce(state, { kind: "acp_error", during: "start", code: -32000, message: "Authentication required", authRequired: true });
    expect(auth.items.at(-1)).toMatchObject({ text: expect.stringContaining("kimi login") });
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

  it("restores mixed text and multiple user images without mutating earlier replay snapshots", () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aAmkAAAAASUVORK5CYII=";
    let state = reduce(createChatState({ harness: "kimi" }), { kind: "local_acp_replay" });
    state = reduce(state, chunk("user_message_chunk", "Compare "));
    const before = deepFreeze(state);
    const image = update({ sessionUpdate: "user_message_chunk", content: { type: "image", mimeType: "image/png", data: png } });
    state = reduce(before, image);
    expect(before.acp?.replay?.items).toMatchObject([{ text: "Compare ", images: [] }]);
    state = reduce(state, image);
    state = reduce(state, chunk("user_message_chunk", "these images"));
    state = reduce(state, ready);
    expect(state.items).toHaveLength(1);
    expect(state.items[0]).toMatchObject({ kind: "user", text: "Compare these images", images: [
      { mediaType: "image/png", data: png }, { mediaType: "image/png", data: png },
    ] });
    const user = state.items[0] as Extract<Item, { kind: "user" }>;
    expect(new Set(user.images.map((image) => image.id)).size).toBe(2);
  });

  it("restores image-only turns and ignores invalid images and live user echoes", () => {
    const image = update({ sessionUpdate: "user_message_chunk", content: { type: "image", mimeType: "image/png", data: "aW1hZ2U=" } });
    let state = reduce(createChatState({ harness: "kimi" }), { kind: "local_acp_replay" });
    for (const content of [
      { type: "image", mimeType: "text/html", data: "aW1hZ2U=" },
      { type: "image", mimeType: "image/png", data: "" },
      { type: "image", mimeType: "image/png", data: 1 },
    ]) state = reduce(state, update({ sessionUpdate: "user_message_chunk", content }));
    expect(state.acp?.replay?.items).toEqual([]);
    state = reduce(state, image);
    state = reduce(state, chunk("agent_message_chunk", "First reply"));
    state = reduce(state, image);
    state = reduce(state, ready);
    const users = state.items.filter((item) => item.kind === "user");
    expect(users).toHaveLength(2);
    expect(users.map((user) => user.images.length)).toEqual([1, 1]);
    expect(users[0].images[0].id).not.toBe(users[1].images[0].id);
    const live = reduce(createChatState({ harness: "kimi" }), { kind: "local_user", text: "New message", images: [
      { id: "local-image", mediaType: "image/png", data: "aW1hZ2U=" },
    ] });
    expect(reduce(live, image).items).toBe(live.items);
  });

  it.each(["end_turn", "cancelled", "error"])("settles unfinished Kimi tools on %s while preserving finished and background tools", (outcome) => {
    let state = reduce(createChatState({ harness: "kimi" }), { kind: "local_user", text: "Run tools", images: [] });
    state = reduce(state, update({ ...tool, toolCallId: "unfinished" }));
    state = reduce(state, update({ ...tool, toolCallId: "finished", status: "completed", rawOutput: "Done" }));
    state = reduce(state, update(daemon("background", "sleep 30")));
    const before = deepFreeze(state);
    state = outcome === "error"
      ? reduce(before, { kind: "acp_error", during: "prompt", code: -1, message: "Prompt failed", authRequired: false })
      : reduce(before, { kind: "acp_turn_end", stopReason: outcome, usage: null });
    expect(state.status).toBe("idle");
    const tools = state.items.flatMap((item) => item.kind === "assistant" ? item.blocks.filter((block) => block.kind === "tool") : []);
    expect(tools.find((tool) => tool.id === "unfinished")?.status).toBe(outcome === "cancelled" ? "interrupted" : "error");
    expect(tools.find((tool) => tool.id === "finished")?.status).toBe("done");
    expect(tools.find((tool) => tool.id === "background")?.status).toBe("running");
    expect(state.shellTasks).toMatchObject([{ id: "background", backgrounded: true }]);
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

  it("matches replayAcpUpdates and incremental local_acp_replay across inline replies, tools, plans, and subagents", () => {
    const updates: Record<string, unknown>[] = [
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "第一轮" } },
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "任务" } },
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "先思考" }, messageId: "m-1" },
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "一下" } },
      { sessionUpdate: "plan", entries: [{ content: "检查代码", status: "in_progress" }], explanation: "步骤" },
      { sessionUpdate: "tool_call", toolCallId: "t-1", name: "run_command", kind: "execute", status: "in_progress", rawInput: { CommandLine: "echo one" } },
      { sessionUpdate: "agent_message_chunk", itemId: "msg-1", content: { type: "text", text: "先确认" } },
      { sessionUpdate: "user_message_chunk", inlineReply: true, content: { type: "text", text: "补充说明" } },
      { sessionUpdate: "tool_call_update", toolCallId: "t-1", status: "completed", rawOutput: { exit_code: 0, output: "one" } },
      { sessionUpdate: "subagent_update", eventId: "ev-1", subagentId: "worker-1", action: "started", name: "Worker", inspectable: false },
      { sessionUpdate: "subagent_session_update", subagentId: "worker-1", innerUpdate: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "child think" } } },
      { sessionUpdate: "subagent_session_update", subagentId: "worker-1", innerUpdate: { sessionUpdate: "agent_message_chunk", itemId: "cm-1", content: { type: "text", text: "child " } } },
      { sessionUpdate: "subagent_session_update", subagentId: "worker-1", innerUpdate: { sessionUpdate: "agent_message_chunk", itemId: "cm-1", content: { type: "text", text: "reply" } } },
      { sessionUpdate: "subagent_update", eventId: "ev-1", subagentId: "worker-1", action: "started", name: "Worker", detail: "updated detail" },
      { sessionUpdate: "subagent_update", subagentId: "worker-1", action: "metadata", inspectable: false },
      { sessionUpdate: "subagent_session_update", subagentId: "worker-1", innerUpdate: { sessionUpdate: "unknown_noop" } },
      { sessionUpdate: "agent_message_chunk", itemId: "msg-2", content: { type: "text", text: "第一段" } },
      { sessionUpdate: "agent_message_chunk", itemId: "msg-3", content: { type: "text", text: "第二段" } },
      { sessionUpdate: "agent_message_done", itemId: "msg-2" },
      { sessionUpdate: "agent_message_chunk", itemId: "msg-2", content: { type: "text", text: "补字" } },
      { sessionUpdate: "codex_turn", turnId: "turn-1", canRevert: true },
      { sessionUpdate: "user_message_chunk", inlineReply: false, content: { type: "text", text: "第二轮" } },
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "思考完成" }, done: true },
      { sessionUpdate: "tool_call", toolCallId: "t-2", name: "run_command", kind: "execute", status: "in_progress", rawInput: { CommandLine: "sleep 10" } },
      { sessionUpdate: "agent_message_chunk", itemId: "msg-4", content: { type: "text", text: "进行中" } },
    ];
    deepFreeze(updates);

    const batchSettled = replayAcpUpdates("codex", updates, { settleRunning: true, now: 2000 });
    const batchLive = replayAcpUpdates("codex", updates, { settleRunning: false, now: 2000 });

    let incremental = deepFreeze(reduce(createChatState({ harness: "codex" }), { kind: "local_acp_replay" }, 2000));
    for (const entry of updates) {
      incremental = deepFreeze(reduce(incremental, update(entry), 2000));
    }
    incremental = deepFreeze(reduce(incremental, {
      kind: "acp_ready",
      sessionId: "s-codex",
      loaded: true,
      agentName: null,
      agentVersion: null,
      configOptions: [],
      supportsImages: true,
    }, 2000));

    expect(batchSettled.items).toEqual(incremental.items);
    expect(batchSettled.subagents).toEqual(incremental.subagents);

    expect(batchSettled.items[0]).toMatchObject({ kind: "user", text: "第一轮任务", codexRevertId: "turn-1" });
    // Existing step messageId is preserved; assistant after inlineReply receives codex_turn turnId.
    expect(batchSettled.items[1]).toMatchObject({ kind: "assistant", acpMessageId: "m-1" });
    expect(batchSettled.items[2]).toMatchObject({ kind: "user", text: "补充说明", inlineReply: true });
    expect(batchSettled.items[3]).toMatchObject({ kind: "assistant", acpMessageId: "turn-1" });
    const postInline = batchSettled.items[3];
    if (postInline.kind !== "assistant") throw new Error("expected assistant");
    expect(postInline.blocks).toMatchObject([
      { kind: "subagent", id: "ev-1", detail: "updated detail" },
      { kind: "text", itemId: "msg-2", text: "第一段补字", done: true },
      { kind: "text", itemId: "msg-3", text: "第二段", done: true },
    ]);
    // A no-op subagent_session_update must not flip inspectable back to true.
    expect(batchSettled.subagents?.["worker-1"]?.inspectable).toBe(false);
    expect(batchSettled.subagents?.["worker-1"]?.status).toBe("interrupted");
    expect(batchSettled.subagents?.["worker-1"]?.liveItems?.[0]).toMatchObject({
      kind: "assistant",
      blocks: [
        { kind: "thinking", text: "child think", done: true },
        { kind: "text", itemId: "cm-1", text: "child reply" },
      ],
    });

    const lastSettled = batchSettled.items.at(-1);
    const lastLive = batchLive.items.at(-1);
    expect(lastSettled).toMatchObject({
      kind: "assistant",
      blocks: [
        { kind: "thinking", text: "思考完成", done: true },
        { kind: "tool", id: "t-2", status: "interrupted" },
        { kind: "text", itemId: "msg-4", text: "进行中", done: true },
      ],
    });
    expect(lastLive).toMatchObject({
      kind: "assistant",
      blocks: [
        { kind: "thinking", text: "思考完成", done: true },
        { kind: "tool", id: "t-2", status: "running" },
        { kind: "text", itemId: "msg-4", text: "进行中" },
      ],
    });
    if (lastLive?.kind === "assistant") {
      expect(lastLive.blocks[2]).not.toHaveProperty("done");
    }
  });

  it("preserves strict immutability and untouched historical item identity across live and replayed events", () => {
    let state = deepFreeze(createChatState({ harness: "codex" }));
    state = deepFreeze(reduce(state, { kind: "local_acp_replay" }, 100));
    state = deepFreeze(reduce(state, chunk("user_message_chunk", "old q"), 110));
    state = deepFreeze(reduce(state, chunk("agent_thought_chunk", "old think"), 120));
    state = deepFreeze(reduce(state, update(tool), 130));
    state = deepFreeze(reduce(state, update({ ...tool, sessionUpdate: "tool_call_update", status: "completed" }), 140));
    state = deepFreeze(reduce(state, chunk("agent_message_chunk", "old ans"), 150));
    const replaySnapshot = state.acp?.replay?.items;
    state = deepFreeze(reduce(state, ready, 200));
    expect(replaySnapshot?.[1]).toMatchObject({ blocks: [{}, {}, { kind: "text", text: "old ans" }] });
    if (replaySnapshot?.[1]?.kind === "assistant") {
      expect(replaySnapshot[1].blocks[2]).not.toHaveProperty("done");
    }
    const settledHistoricalAssistant = state.items[1];

    state = deepFreeze(reduce(state, { kind: "local_user", text: "new q", images: [], timestamp: 300 }, 300));
    state = deepFreeze(reduce(state, chunk("agent_thought_chunk", "new think"), 310));
    state = deepFreeze(reduce(state, update({ sessionUpdate: "plan", entries: [{ content: "step 1", status: "in_progress" }] }), 320));
    state = deepFreeze(reduce(state, update({ sessionUpdate: "agent_message_chunk", itemId: "m1", content: { type: "text", text: "part1" } }), 350));
    state = deepFreeze(reduce(state, update({ sessionUpdate: "subagent_update", eventId: "s1", subagentId: "sub-1", action: "started", name: "Helper" }), 360));
    state = deepFreeze(reduce(state, update({ sessionUpdate: "subagent_session_update", subagentId: "sub-1", innerUpdate: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } } }), 370));
    state = deepFreeze(reduce(state, update({ sessionUpdate: "agent_message_chunk", itemId: "m1", content: { type: "text", text: " part2" } }), 380));
    state = deepFreeze(reduce(state, update({ sessionUpdate: "codex_question", requestId: "q1", blocking: true, questions: [{ id: "f1", question: "继续？", options: [] }] }), 390));
    state = deepFreeze(reduce(state, update({ sessionUpdate: "codex_question_resolved", requestId: "q1", text: "继续", followUp: false }), 400));
    state = deepFreeze(reduce(state, update({ sessionUpdate: "agent_message_done", itemId: "m1" }), 410));
    state = deepFreeze(reduce(state, update({ sessionUpdate: "codex_turn", turnId: "t-live", canRevert: true }), 420));
    state = deepFreeze(reduce(state, { kind: "acp_permission", requestId: "perm-1", toolCall: { toolCallId: "live-t", kind: "execute", title: "Run", rawInput: { CommandLine: "echo ok" } }, options: [{ optionId: "a", name: "Allow", kind: "allow_once" }] }, 430));
    state = deepFreeze(reduce(state, { kind: "acp_turn_end", stopReason: "cancelled", usage: { inputTokens: 1, outputTokens: 2 } }, 500));

    // Historical completed assistant item stays referentially intact through live streaming and settle.
    expect(state.items[1]).toBe(settledHistoricalAssistant);
    const liveAssistant = state.items[3];
    expect(liveAssistant).toMatchObject({
      kind: "assistant",
      acpMessageId: "t-live",
      blocks: [
        { kind: "plan" },
        { kind: "thinking", text: "new think", done: true, durationMs: 40 },
        { kind: "subagent", id: "s1", subagentId: "sub-1" },
        { kind: "text", itemId: "m1", text: "part1 part2", done: true },
      ],
    });
    expect(state.items[5]).toMatchObject({
      kind: "assistant",
      blocks: [{ kind: "tool", id: "live-t", status: "interrupted" }],
    });
  });

  it("closes multiple open streaming text blocks, inline replies, and unclosed prior turns accurately", () => {
    // 1) Multiple open text itemIds in one assistant: closing one keeps the other tracked and closeable.
    let state = reduce(createChatState({ harness: "codex" }), { kind: "local_user", text: "multi", images: [] }, 100);
    state = reduce(state, update({ sessionUpdate: "agent_message_chunk", itemId: "m1", content: { type: "text", text: "first" } }), 110);
    state = reduce(state, update({ sessionUpdate: "agent_message_chunk", itemId: "m2", content: { type: "text", text: "second" } }), 120);
    state = reduce(state, update({ sessionUpdate: "agent_message_done", itemId: "m1" }), 130);
    expect(state.items[1]).toMatchObject({
      blocks: [
        { kind: "text", itemId: "m1", done: true },
        { kind: "text", itemId: "m2" },
      ],
    });
    if (state.items[1].kind === "assistant") {
      expect(state.items[1].blocks[1]).not.toHaveProperty("done");
    }
    // Thought chunk triggers unscoped closeStreamingText -> must still close m2.
    state = reduce(state, chunk("agent_thought_chunk", "next thought"), 140);
    expect(state.items[1]).toMatchObject({
      blocks: [
        { kind: "text", itemId: "m1", done: true },
        { kind: "text", itemId: "m2", done: true },
        { kind: "thinking", text: "next thought", done: false },
      ],
    });

    // 2) Inline reply keeps previous assistant within the same turn for scoped done & unscoped close.
    state = reduce(state, update({ sessionUpdate: "codex_question_resolved", requestId: "q-inline", text: "inline", followUp: false }), 150);
    // Message chunk after inlineReply closes thinking from BEFORE the inlineReply with live durationMs.
    state = reduce(state, update({ sessionUpdate: "agent_message_chunk", itemId: "m3", content: { type: "text", text: "after" } }), 200);
    expect(state.items[1]).toMatchObject({
      blocks: [{}, {}, { kind: "thinking", done: true, durationMs: 60 }],
    });
    expect(state.items[3]).toMatchObject({
      kind: "assistant",
      blocks: [{ kind: "text", itemId: "m3", text: "after" }],
    });

    // 3) Unclosed prior turn (externally constructed or local_user without turn_end):
    // scoped agent_message_done(itemId) stops at realUser, while unscoped closeThinking/closeStreamingText still close prior turns.
    const external: ChatState = deepFreeze(createChatState({
      harness: "codex",
      items: [
        { kind: "user", id: "u1", text: "turn 1", images: [] },
        {
          kind: "assistant",
          id: "a1",
          messageId: "a1",
          streamed: true,
          blocks: [
            { kind: "thinking", text: "stale think", done: false, startedAt: 50 },
            { kind: "text", itemId: "old-id", text: "stale text" },
          ],
        },
        { kind: "user", id: "u2", text: "turn 2", images: [] },
      ],
    }));

    const scoped = reduce(external, update({ sessionUpdate: "agent_message_done", itemId: "old-id" }), 300);
    expect(scoped.items).toBe(external.items);
    if (scoped.items[1].kind === "assistant") {
      expect(scoped.items[1].blocks[1]).not.toHaveProperty("done");
    }

    const closedText = reduce(external, chunk("agent_thought_chunk", "t2 think"), 300);
    expect(closedText.items[1]).toMatchObject({
      blocks: [
        { kind: "thinking", text: "stale think", done: false },
        { kind: "text", itemId: "old-id", done: true },
      ],
    });

    const closedBoth = reduce(closedText, chunk("agent_message_chunk", "t2 reply"), 400);
    expect(closedBoth.items[1]).toMatchObject({
      blocks: [
        { kind: "thinking", text: "stale think", done: true, durationMs: 350 },
        { kind: "text", itemId: "old-id", done: true },
      ],
    });
    expect(closedBoth.items[3]).toMatchObject({
      blocks: [
        { kind: "thinking", text: "t2 think", done: true, durationMs: 100 },
        { kind: "text", text: "t2 reply" },
      ],
    });
  });

  it("settles long histories identically in batched and incremental replay", () => {
    const turns = 400;
    const updates: Record<string, unknown>[] = [];
    for (let t = 0; t < turns; t++) {
      updates.push({ sessionUpdate: "user_message_chunk", content: { type: "text", text: `turn ${t}` } });
      for (let c = 0; c < 6; c++) {
        updates.push({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "t" } });
      }
      updates.push({
        sessionUpdate: "tool_call",
        toolCallId: `tool-${t}`,
        name: "run_command",
        kind: "execute",
        status: "in_progress",
        rawInput: { CommandLine: `echo ${t}` },
      });
      if (t < turns - 1) {
        updates.push({
          sessionUpdate: "tool_call_update",
          toolCallId: `tool-${t}`,
          status: "completed",
          rawOutput: { exit_code: 0, output: `${t}` },
        });
      }
      for (let c = 0; c < 6; c++) {
        updates.push({ sessionUpdate: "agent_message_chunk", itemId: `msg-${t}`, content: { type: "text", text: "r" } });
      }
      if (t % 50 === 0) {
        updates.push({
          sessionUpdate: "subagent_update",
          eventId: `ev-${t}`,
          subagentId: `sub-${t}`,
          action: "completed",
          status: "completed",
          name: `Worker ${t}`,
        });
      }
    }

    const batch = replayAcpUpdates("codex", updates, { now: 1000 });

    let inc = reduce(createChatState({ harness: "codex" }), { kind: "local_acp_replay" }, 1000);
    for (const entry of updates) {
      inc = reduce(inc, update(entry), 1000);
    }
    inc = reduce(inc, {
      kind: "acp_ready",
      sessionId: "long-s",
      loaded: true,
      agentName: null,
      agentVersion: null,
      configOptions: [],
      supportsImages: true,
    }, 1000);

    expect(batch.items).toHaveLength(turns * 2);
    expect(batch.items).toEqual(inc.items);
    expect(batch.subagents).toEqual(inc.subagents);
    expect(Object.keys(batch.subagents ?? {})).toHaveLength(turns / 50);

    for (let t = 0; t < turns; t++) {
      const assistant = batch.items[t * 2 + 1];
      if (assistant.kind !== "assistant") throw new Error("expected assistant");
      expect(assistant.blocks[0]).toMatchObject({ kind: "thinking", text: "tttttt", done: true });
      expect(assistant.blocks[0]).not.toHaveProperty("durationMs");
      expect(assistant.blocks[1]).toMatchObject({
        kind: "tool",
        id: `tool-${t}`,
        status: t < turns - 1 ? "done" : "interrupted",
      });
      expect(assistant.blocks[2]).toMatchObject({ kind: "text", itemId: `msg-${t}`, text: "rrrrrr", done: true });
    }

  });

  it("strips synthetic image anchors on ACP replay while keeping user literal image references intact", () => {
    const imgChunk = (data: string) =>
      update({ sessionUpdate: "user_message_chunk", content: { type: "image", mimeType: "image/png", data } });

    let state = reduce(createChatState({ harness: "antigravity" }), { kind: "local_acp_replay" });
    // Turn 1: text + 2 anchored images
    state = reduce(state, chunk("user_message_chunk", "参考 [图片 1] 和 [图片 2]"));
    state = reduce(state, chunk("user_message_chunk", "[图片 1]"));
    state = reduce(state, imgChunk("AAA"));
    state = reduce(state, chunk("user_message_chunk", "[图片 2: assets/b.png]"));
    state = reduce(state, imgChunk("BBB"));
    state = reduce(state, chunk("agent_message_chunk", "ok1"));

    // Turn 2: image-only 2 anchored images
    state = reduce(state, chunk("user_message_chunk", "[图片 1]"));
    state = reduce(state, imgChunk("CCC"));
    state = reduce(state, chunk("user_message_chunk", "[图片 2]"));
    state = reduce(state, imgChunk("DDD"));
    state = reduce(state, chunk("agent_message_chunk", "ok2"));

    // Turn 3: user literally typed "[图片 1]" with a single pathless image -> must keep "[图片 1]"
    state = reduce(state, chunk("user_message_chunk", "[图片 1]"));
    state = reduce(state, imgChunk("EEE"));
    state = reduce(state, chunk("agent_message_chunk", "ok3"));

    // Turn 4: user literally typed "[图片 1]" with 2 anchored images -> keep user's "[图片 1]", strip anchors
    state = reduce(state, chunk("user_message_chunk", "[图片 1]"));
    state = reduce(state, chunk("user_message_chunk", "[图片 1]"));
    state = reduce(state, imgChunk("FFF"));
    state = reduce(state, chunk("user_message_chunk", "[图片 2]"));
    state = reduce(state, imgChunk("GGG"));
    state = reduce(state, chunk("agent_message_chunk", "ok4"));

    // Turn 5: single disk image with path anchor -> strip anchor
    state = reduce(state, chunk("user_message_chunk", "[图片 1: assets/only.png]"));
    state = reduce(state, imgChunk("HHH"));

    state = reduce(state, ready);
    const users = state.items.filter((item): item is Extract<Item, { kind: "user" }> => item.kind === "user");
    expect(users.map((u) => ({ text: u.text, images: u.images.map((i) => i.data) }))).toEqual([
      { text: "参考 [图片 1] 和 [图片 2]", images: ["AAA", "BBB"] },
      { text: "", images: ["CCC", "DDD"] },
      { text: "[图片 1]", images: ["EEE"] },
      { text: "[图片 1]", images: ["FFF", "GGG"] },
      { text: "", images: ["HHH"] },
    ]);
  });

});
