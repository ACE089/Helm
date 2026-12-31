import { describe, expect, it } from "vitest";
import defaultTurn from "../fixtures/mock-claude/default.ndjson?raw";
import askTurn from "../fixtures/mock-claude/ask.ndjson?raw";
import authTurn from "../fixtures/mock-claude/auth.ndjson?raw";
import editTurn from "../fixtures/mock-claude/edit.ndjson?raw";
import planTurn from "../fixtures/mock-claude/plan.ndjson?raw";
import titledHistory from "../../src-tauri/tests/fixtures/history/projects/-Users-demo-app/titled.jsonl?raw";
import untitledHistory from "../../src-tauri/tests/fixtures/history/projects/-Users-demo-app/untitled.jsonl?raw";
import type { SessionEvent } from "../bridge/types";
import { createChatState, parseRateLimitEvent, reduceChat, toUiMode, type ChatEvent } from "./reducer";
import { toolSummary } from "./tool-summary";
import type { ChatState, Item } from "./types";
import { findShellCommand } from "./shell-tasks";

type Message = Record<string, any>;

function parse(raw: string): Message[] {
  return raw
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Message);
}

// Same mapping the Rust session router applies to CLI stdout.
function toEvents(messages: Message[]): ChatEvent[] {
  return messages.map((message): ChatEvent => {
    if (message.type === "control_response" && message.response.request_id === "init-1") {
      return { kind: "init", response: message.response.response };
    }
    if (message.type === "control_request" && message.request.subtype === "can_use_tool") {
      return {
        kind: "permission_request",
        requestId: message.request_id,
        toolName: message.request.tool_name,
        input: message.request.input,
        toolUseId: message.request.tool_use_id,
        description: message.request.description ?? null,
      };
    }
    return { kind: "cli", value: message };
  });
}

// Replays a recorded turn, answering each permission request the way the UI would.
function replayTurn(raw: string, now = 1_000): ChatState {
  let state = createChatState({ cwd: "/Users/demo/app" });
  for (const event of toEvents(parse(raw))) {
    state = reduceChat(state, event, now);
    if (event.kind === "permission_request") {
      state = reduceChat(state, { kind: "local_resolve", requestId: event.requestId }, now);
    }
  }
  return state;
}

function toolBlocks(items: Item[]) {
  return items.flatMap((item) => (item.kind === "assistant" ? item.blocks : [])).filter((block) => block.kind === "tool");
}

describe("thinking blocks between tool calls", () => {
  const stream = (event: Record<string, unknown>): ChatEvent =>
    ({ kind: "cli", value: { type: "stream_event", parent_tool_use_id: null, event } });
  const streamTurn = (model: string) => [
    stream({ type: "message_start", message: { id: "m1", model } }),
    stream({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }),
    stream({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Found `a`." } }),
    stream({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: " Next: b." } }),
    stream({ type: "content_block_stop", index: 0 }),
    stream({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } }),
    stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "进度汇报" } }),
    stream({ type: "content_block_stop", index: 1 }),
  ].reduce((state, event) => reduceChat(state, event, 1), createChatState());
  const history = (model: string) => reduceChat(createChatState(), { kind: "cli", value: {
    type: "assistant", message: { id: "h1", model, content: [
      { type: "thinking", thinking: "Found `a`. Next: b." }, { type: "text", text: "进度汇报" },
    ] },
  } }, 1);
  const blocks = (state: ChatState) => state.items[0].kind === "assistant" ? state.items[0].blocks : [];

  it.each(["claude-opus-5-5", "claude-fable-5-2", "claude-opus-4-6"])("keeps thinking as thinking and text as text for %s", (model) => {
    for (const state of [streamTurn(model), history(model)]) {
      expect(blocks(state)).toMatchObject([
        { kind: "thinking", text: "Found `a`. Next: b.", done: true },
        { kind: "text", text: "进度汇报" },
      ]);
    }
  });

  it("keeps subagent thinking out of the text log", () => {
    const state = [
      { type: "assistant", message: { id: "p", content: [{ type: "tool_use", id: "agent", name: "Agent", input: {} }] } },
      { type: "assistant", parent_tool_use_id: "agent", message: { id: "c", model: "claude-opus-5-5", content: [
        { type: "thinking", thinking: "Checking" }, { type: "text", text: "完成" },
      ] } },
    ].reduce((acc, value) => reduceChat(acc, { kind: "cli", value }, 1), createChatState());
    expect(toolBlocks(state.items)[0]).toMatchObject({ subagentLog: [{ kind: "text", text: "完成" }] });
  });
});

describe("recorded mock turns", () => {
  it("builds thinking, text, tool and final text from the default scenario", () => {
    const state = replayTurn(defaultTurn);
    const assistant = state.items.filter((item) => item.kind === "assistant");
    const kinds = assistant.flatMap((item) => (item.kind === "assistant" ? item.blocks.map((block) => block.kind) : []));
    expect(kinds).toEqual(["thinking", "text", "tool", "text"]);
    const thinking = assistant[0].kind === "assistant" ? assistant[0].blocks[0] : null;
    expect(thinking).toMatchObject({ kind: "thinking", done: true, text: "Let me check the shell. A quick echo will do." });
    expect(state.init?.models?.length).toBeGreaterThan(0);
  });

  it("attaches the tool result to its tool block and ends the turn idle", () => {
    const state = replayTurn(defaultTurn);
    const [tool] = toolBlocks(state.items);
    expect(tool).toMatchObject({
      kind: "tool",
      name: "Bash",
      input: { command: "echo probe-ok", description: "Echo probe" },
      status: "done",
      result: { text: "probe-ok\n", isError: false },
    });
    expect(state.status).toBe("idle");
    expect(state.pending).toEqual([]);
    const turnEnd = state.items[state.items.length - 1];
    expect(turnEnd).toMatchObject({ kind: "turn_end", isError: false, inputTokens: 120, outputTokens: 45 });
  });

  it("collects the Edit input from the streamed JSON and marks it done", () => {
    const [tool] = toolBlocks(replayTurn(editTurn).items);
    expect(tool).toMatchObject({
      name: "Edit",
      input: { file_path: "src/a.ts", old_string: "const a = 1", new_string: "const a = 2" },
      status: "done",
    });
  });

  it("keeps AskUserQuestion answers in the tool result", () => {
    const [tool] = toolBlocks(replayTurn(askTurn).items);
    expect(tool.name).toBe("AskUserQuestion");
    expect(tool.status).toBe("done");
    expect(tool.result?.text).toContain("Postgres");
  });

  it("tracks the plan approval as a mode change in the status line", () => {
    const state = replayTurn(planTurn);
    expect(state.cliMode).toBe("acceptEdits");
    expect(toolBlocks(state.items)[0]).toMatchObject({ name: "ExitPlanMode", status: "done" });
  });

  it("flags authentication failure without rendering the login message as a reply", () => {
    const state = replayTurn(authTurn);
    expect(state.authRequired).toBe(true);
    expect(state.items.some((item) => item.kind === "assistant")).toBe(false);
    expect(state.items[state.items.length - 1]).toMatchObject({ kind: "turn_end", isError: true });
  });
});

describe("routing rules", () => {
  it("ignores stream events that belong to a sub-agent", () => {
    const start = reduceChat(createChatState(), { kind: "cli", value: { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "m1" } } } }, 0);
    const child = reduceChat(start, { kind: "cli", value: { type: "stream_event", parent_tool_use_id: "toolu_1", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "child" } } } }, 0);
    expect(child).toBe(start);
  });

  it("counts sub-agent assistant messages on the parent tool block", () => {
    let state = reduceChat(createChatState(), { kind: "cli", value: { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "toolu_task", name: "Task", input: { description: "scan" } }] } } }, 0);
    state = reduceChat(state, { kind: "cli", value: { type: "assistant", parent_tool_use_id: "toolu_task", message: { id: "sub1", content: [{ type: "text", text: "x" }] } } }, 0);
    state = reduceChat(state, { kind: "cli", value: { type: "assistant", parent_tool_use_id: "toolu_task", message: { id: "sub2", content: [{ type: "text", text: "y" }] } } }, 0);
    expect(toolBlocks(state.items)[0]).toMatchObject({ name: "Task", childCount: 2 });
  });

  it("marks running tools as errors when a non-interrupted turn ends, and as interrupted when interrupted", () => {
    let normalEnd = reduceChat(createChatState(), { kind: "cli", value: { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "sleep 99" } }] } } }, 0);
    normalEnd = reduceChat(normalEnd, { kind: "cli", value: { type: "result", is_error: false, duration_ms: 10, total_cost_usd: 0, usage: {}, terminal_reason: "completed" } }, 0);
    expect(toolBlocks(normalEnd.items)[0]).toMatchObject({ status: "error" });

    let interruptedEnd = reduceChat(createChatState(), { kind: "cli", value: { type: "assistant", message: { id: "m2", content: [{ type: "tool_use", id: "toolu_2", name: "Bash", input: { command: "sleep 99" } }] } } }, 0);
    interruptedEnd = reduceChat(interruptedEnd, { kind: "cli", value: { type: "result", is_error: false, duration_ms: 10, total_cost_usd: 0, usage: {}, terminal_reason: "interrupted" } }, 0);
    expect(toolBlocks(interruptedEnd.items)[0]).toMatchObject({ status: "interrupted" });
    expect(interruptedEnd.items.at(-1)).toMatchObject({ kind: "turn_end", isError: false, interrupted: true });
  });

  it("removes a permission request once the CLI cancels it", () => {
    const request: SessionEvent = {
      kind: "permission_request",
      requestId: "perm-9",
      toolName: "Bash",
      input: { command: "ls" },
      toolUseId: "toolu_9",
    };
    let state = reduceChat(createChatState(), request, 0);
    expect(state.pending.map((p) => p.requestId)).toEqual(["perm-9"]);
    state = reduceChat(state, { kind: "permission_cancelled", requestId: "perm-9" }, 0);
    expect(state.pending).toEqual([]);
  });

  it("reports an unexpected exit once and not after a deliberate stop", () => {
    const running = createChatState({ status: "running" });
    const unexpected = reduceChat(running, { kind: "exit", code: 1 }, 0);
    expect(unexpected.items.at(-1)).toMatchObject({ kind: "notice", level: "warn" });
    const deliberate = reduceChat(reduceChat(running, { kind: "local_status", status: "exited" }, 0), { kind: "exit", code: 0 }, 0);
    expect(deliberate.items).toEqual([]);
  });
});

describe("history fixtures", () => {
  function loadHistory(raw: string) {
    return reduceChat(
      createChatState(),
      { kind: "local_history", sessionId: "fixture", cwd: "/Users/demo/app", truncated: false, lines: parse(raw) },
      0,
    );
  }

  it("shows only visible user and assistant turns", () => {
    const state = loadHistory(titledHistory);
    expect(state.items.map((item) => item.kind)).toEqual(["user", "assistant"]);
    expect(state.items[0]).toMatchObject({ kind: "user", text: "Refactor the build config" });
    expect(JSON.stringify(state.items)).not.toContain("sub-agent prompt");
    expect(JSON.stringify(state.items)).not.toContain("system-reminder");
  });

  it("hides command wrappers and keeps the real prompt with its image", () => {
    const state = loadHistory(untitledHistory);
    const users = state.items.filter((item) => item.kind === "user");
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ text: "list the failing tests please" });
    expect(users[0].kind === "user" && users[0].images[0]).toMatchObject({ mediaType: "image/png", data: "AAAA" });
  });
});

describe("robustness", () => {
  it("keeps running background commands after a reply and removes them as they finish", () => {
    const command = "pnpm test\n" + "printf 'All tests finished'\n";
    const event = (state: ChatState, value: Record<string, unknown>, now = 1000) =>
      reduceChat(state, { kind: "cli", value }, now);
    const system = (state: ChatState, value: Record<string, unknown>, now?: number) =>
      event(state, { type: "system", ...value }, now);
    let chat = event(createChatState({ status: "running" }), {
      type: "assistant", message: { id: "shell-turn", content: [
        { type: "tool_use", id: "test-call", name: "Bash", input: { command } },
        { type: "tool_use", id: "build-call", name: "Bash", input: { command: "pnpm build" } },
      ] },
    });
    for (const shell of [
      { task_id: "test", tool_use_id: "test-call", is_backgrounded: true },
      { task_id: "build", tool_use_id: "build-call", is_backgrounded: false },
    ]) {
      chat = system(chat, { subtype: "task_started", task_type: "local_bash", ...shell });
    }
    expect(chat.shellTasks.filter((task) => task.backgrounded)).toMatchObject([
      { id: "test", command, startedAt: 1000 },
    ]);
    chat = system(chat, {
      subtype: "task_updated", task_id: "build", patch: { is_backgrounded: true },
    }, 5000);
    expect(chat.shellTasks.filter((task) => task.backgrounded)).toMatchObject([
      { id: "test", command, startedAt: 1000 },
      { id: "build", command: "pnpm build", startedAt: 1000 },
    ]);
    chat = event(chat, { type: "result", subtype: "success" }, 6000);
    expect(chat.status).toBe("idle");
    expect(chat.shellTasks).toHaveLength(2);
    chat = system(chat, { subtype: "task_notification", task_id: "test", status: "completed" });
    expect(chat.shellTasks.map((task) => task.id)).toEqual(["build"]);
    chat = event(chat, {
      type: "user", origin: { kind: "task-notification" },
      message: { content: "<task-notification><task-id>build</task-id><status>failed</status></task-notification>" },
    });
    expect(chat.shellTasks).toEqual([]);
    expect(chat.items.at(-1)).toMatchObject({ kind: "notice", text: "后台任务执行失败", task: { id: "build", name: "pnpm build" } });
    expect(chat.finishedShellTasks).toMatchObject([
      { id: "test", outcome: "completed", startedAt: 1000 },
      { id: "build", outcome: "failed", startedAt: 1000 },
    ]);
  });

  it("keeps a finished background command whose outcome and log arrive later", () => {
    const system = (state: ChatState, value: Record<string, unknown>, now: number) =>
      reduceChat(state, { kind: "cli", value: { type: "system", ...value } }, now);
    const started = { subtype: "task_started", task_type: "local_bash", task_id: "dev", description: "Start dev server", is_backgrounded: true };
    const running = system(createChatState(), started, 1000);
    let chat = system(running, { subtype: "background_tasks_changed", tasks: [] }, 4000);
    expect(chat.finishedShellTasks).toMatchObject([{ id: "dev", outcome: "ended", endedAt: 4000 }]);
    chat = system(chat, { subtype: "task_notification", task_id: "dev", status: "failed", output_file: "/tmp/claude-1/p/s/tasks/dev.output" }, 4100);
    expect(chat.finishedShellTasks).toMatchObject([
      { id: "dev", outcome: "failed", endedAt: 4000, outputFile: "/tmp/claude-1/p/s/tasks/dev.output" },
    ]);
    expect(chat.items.at(-1)).toMatchObject({ task: { id: "dev", name: "Start dev server" } });
    expect(reduceChat(running, { kind: "exit", code: 0 }, 5000).finishedShellTasks).toMatchObject([{ id: "dev", outcome: "stopped" }]);
  });

  it("restores finished commands from saved history but leaves subagent notifications alone", () => {
    const note = (id: string, tool: string) => ({ type: "user", origin: { kind: "task-notification" }, message: { content:
      `<task-notification><task-id>${id}</task-id><tool-use-id>${tool}</tool-use-id><output-file>/tmp/claude-1/p/s/tasks/${id}.output</output-file><status>completed</status></task-notification>` } });
    const chat = reduceChat(createChatState(), { kind: "local_history", sessionId: "h", cwd: "/", truncated: false, lines: [
      { type: "assistant", message: { id: "m", content: [{ type: "tool_use", id: "call", name: "Bash", input: { command: "pnpm build" } }] } },
      note("b1", "call"), note("a1", "agent-call"),
    ] }, 9000);
    expect(chat.shellTasks).toEqual([]);
    expect(chat.finishedShellTasks).toMatchObject([{ id: "b1", command: "pnpm build", outcome: "completed" }]);
    expect(chat.finishedShellTasks?.[0].endedAt).toBeUndefined();
    const notices = chat.items.filter((item) => item.kind === "notice");
    expect(notices.map((item) => item.task?.id)).toEqual(["b1", undefined]);
  });

  it("uses the live background snapshot, retains command links, and clears running tasks on exit or history load", () => {
    const start = { type: "system", subtype: "task_started", task_id: "shell", task_type: "local_bash",
      tool_use_id: "nested-shell", is_backgrounded: false };
    const snapshot = { type: "system", subtype: "background_tasks_changed", tasks: [
      { task_id: "shell", task_type: "local_bash", description: "Watch build", start_time: 1200 },
      { task_id: "agent", task_type: "local_agent", description: "Review" },
    ] };
    const lines = [
      { type: "assistant", message: { id: "agent-message", content: [
        { type: "tool_use", id: "agent-tool", name: "Agent", input: {} },
      ] } },
      { type: "assistant", parent_tool_use_id: "agent-tool", message: { id: "agent-child", content: [
        { type: "tool_use", id: "nested-shell", name: "Bash", input: { command: "pnpm dev\nwait" } },
      ] } },
      start, snapshot, snapshot,
    ];
    const live = lines.reduce((state, value) =>
      reduceChat(state, { kind: "cli", value }, 2000), createChatState());
    expect(live.shellTasks).toMatchObject([
      { id: "shell", toolUseId: "nested-shell", command: "pnpm dev\nwait", description: "Watch build", startedAt: 1200, backgrounded: true },
    ]);
    expect(findShellCommand(live.items, "nested-shell")).toBe("pnpm dev\nwait");
    expect(reduceChat(live, { kind: "cli", value: { ...snapshot, tasks: [] } }, 2100).shellTasks).toEqual([]);
    expect(reduceChat(live, { kind: "exit", code: 1 }, 2200).shellTasks).toEqual([]);
    expect(reduceChat(live, { kind: "local_status", status: "exited" }, 2300).shellTasks).toEqual([]);
    const replayed = reduceChat(live, { kind: "local_history", sessionId: "h", cwd: "/", truncated: false, lines }, 2400);
    expect(replayed.shellTasks).toEqual([]);
  });

  it("shows a resumed background task notification once without marking the chat running", () => {
    const summary = "Background shell command didn't finish before the previous session ended";
    const content = `<task-notification>\n<task-id>task-1</task-id>\n<status>stopped</status>\n<summary>${summary}</summary>\n</task-notification>`;
    const notification = {
      type: "user", uuid: "notification-1", origin: { kind: "task-notification" },
      message: { role: "user", content },
    };
    const system = { type: "system", subtype: "task_notification", task_id: "task-1", status: "stopped" };
    const idle = createChatState({ status: "idle" });
    const live = reduceChat(
      reduceChat(idle, { kind: "cli", value: system }, 0),
      { kind: "cli", value: { ...notification, isReplay: true, isSynthetic: true } },
      1,
    );
    const history = reduceChat(idle, {
      kind: "local_history", sessionId: "h", cwd: "/", truncated: false, lines: [notification],
    }, 0);
    expect(live.status).toBe("idle");
    expect(live.items).toEqual(history.items);
    expect(live.items).toMatchObject([{ kind: "notice", text: "上次会话结束时，后台任务未确认完成" }]);

    const pasted = reduceChat(live, { kind: "cli", value: { type: "user", message: { content } } }, 2);
    expect(pasted.items[1]).toMatchObject({ kind: "user", text: content });
  });

  it("hides injected skill instructions in live and saved conversations while keeping the tool and user messages", () => {
    const text = "Base directory for this skill: /skills/browser-demo\n\nSkill instructions";
    const skill = {
      type: "user", uuid: "skill", message: { role: "user", content: [{ type: "text", text }] },
    };
    const call = {
      type: "assistant", message: { id: "assistant-1", content: [{ type: "tool_use", id: "skill-tool", name: "Skill", input: { skill: "browser-demo" } }] },
    };
    const result = {
      type: "user", message: { content: [{ type: "tool_result", tool_use_id: "skill-tool", content: "Launching skill" }] },
    };
    const pasted = { ...skill, uuid: "pasted" };
    const initial = createChatState();
    const events = [call, result, { ...skill, isReplay: true, isSynthetic: true }, pasted];
    const live = events.reduce((state, value) => reduceChat(state, { kind: "cli", value }, 0), initial);
    const history = reduceChat(initial, {
      kind: "local_history", sessionId: "h", cwd: "/", truncated: false,
      lines: [call, result, { ...skill, isMeta: true }, pasted],
    }, 0);
    expect(live.items).toEqual(history.items);
    expect(live.items).toMatchObject([{ kind: "assistant" }, { kind: "user", uuid: "pasted", text }]);
    expect(toolBlocks(live.items)).toMatchObject([{ name: "Skill", status: "done" }]);
  });

  describe("Claude stream recovery", () => {
    const text = "Your response above was cut off mid-stream. Resume directly from where it stops — no apology, no recap. If none of it survived, answer the request from the start.";
    const block = { type: "text", text };
    const recovery = { type: "user", isSynthetic: true, isReplay: true, uuid: "retry", message: { role: "user", content: text } };

    it("shows a recovery after partial output without inserting a synthetic user message", () => {
      const pending = reduceChat(createChatState(), { kind: "local_user", text: "hello", images: [] }, 1);
      const partial = reduceChat(pending, { kind: "cli", value: { type: "assistant", message: {
        id: "partial", content: [{ type: "text", text: "part" }],
      } } }, 2);
      const next = reduceChat(partial, { kind: "cli", value: recovery }, 3);
      expect(next.retry?.reason).toBe("connection");
      expect(next.items).toBe(partial.items);
    });

    it("ignores the synthetic prompt before matching a local echo and keeps a manual copy", () => {
      const pending = reduceChat(createChatState(), { kind: "local_user", text, images: [] }, 1);
      expect(reduceChat(pending, { kind: "cli", value: recovery }, 2)).toBe(pending);
      const manual = { type: "user", uuid: "manual", message: recovery.message };
      const live = reduceChat(pending, { kind: "cli", value: { ...manual, isReplay: true } }, 3);
      expect(live.items).toMatchObject([{ kind: "user", uuid: "manual", text }]);
      const history = reduceChat(createChatState(), {
        kind: "local_history", sessionId: "h", cwd: "/", truncated: false,
        lines: [manual, { type: "user", isMeta: true, turnCompanion: true, ownNote: true, message: recovery.message }],
      }, 4);
      expect(history.items).toMatchObject([{ kind: "user", uuid: "manual", text }]);
    });

    it("only hides the exact standalone synthetic text", () => {
      const initial = createChatState();
      const receive = (content: unknown, extra = {}) => reduceChat(initial, {
        kind: "cli", value: { ...recovery, message: { role: "user", content }, ...extra },
      }, 1);
      expect(receive([block])).toBe(initial);
      expect(receive(text, { origin: { kind: "auto-continuation" }, isSynthetic: undefined })).toBe(initial);
      expect(receive(text, { origin: { kind: "unclassified" } })).toBe(initial);
      expect(receive(text, { isSynthetic: undefined }).items).toMatchObject([{ kind: "user", text }]);
      expect(receive(text, { origin: { kind: "human" } }).items).toMatchObject([{ kind: "user", text }]);
      expect(receive(text, { client_composed: true }).items).toMatchObject([{ kind: "user", text }]);
      expect(receive(text, { tool_use_result: "ok" }).items).toMatchObject([{ kind: "user", text }]);
      expect(receive(text + " Why?").items).toMatchObject([{ kind: "user", text: text + " Why?" }]);
      const image = { type: "image", source: { media_type: "image/png", data: "AA==" } };
      expect(receive([block, image]).items).toMatchObject([{ kind: "user", text, images: [{ data: "AA==" }] }]);
    });

    it("processes tool results even when the same text is present", () => {
      const call = { type: "tool_use", id: "tool", name: "Read", input: {} };
      const running = reduceChat(createChatState(), {
        kind: "cli", value: { type: "assistant", message: { id: "a", content: [call] } },
      }, 1);
      const result = { type: "tool_result", tool_use_id: "tool", content: "ok" };
      const next = reduceChat(running, { kind: "cli", value: {
        type: "user", isSynthetic: true, message: { role: "user", content: [block, result] },
      } }, 2);
      expect(toolBlocks(next.items)).toMatchObject([{ id: "tool", status: "done" }]);
    });
  });

  it("keeps block indices dense when the CLI streams an unknown block type", () => {
    const events: ChatEvent[] = [
      { kind: "cli", value: { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "m9" } } } },
      { kind: "cli", value: { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "redacted_thinking", data: "x" } } } },
      { kind: "cli", value: { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } } },
      { kind: "cli", value: { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "hi" } } } },
      { kind: "cli", value: { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_r", name: "Bash", input: {} } } } },
      { kind: "cli", value: { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{\"command\":\"ls\"}" } } } },
      { kind: "cli", value: { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: 2 } } },
      { kind: "cli", value: { type: "assistant", message: { id: "m9", content: [{ type: "tool_use", id: "toolu_r", name: "Bash", input: { command: "ls -la" } }] } } },
    ];
    const state = events.reduce((acc, event) => reduceChat(acc, event, 0), createChatState());
    const assistant = state.items[0];
    expect(assistant.kind === "assistant" && assistant.blocks.map((block) => block.kind)).toEqual(["other", "text", "tool"]);
    expect(toolBlocks(state.items)[0]).toMatchObject({ id: "toolu_r", input: { command: "ls -la" } });
  });

  it("keeps the same item references for items a result does not change", () => {
    const before = replayTurn(defaultTurn);
    const first = before.items[0];
    const after = reduceChat(before, { kind: "cli", value: { type: "result", is_error: false, duration_ms: 1, total_cost_usd: 0, usage: {} } }, 0);
    expect(after.items[0]).toBe(first);
  });

  it("settles unfinished tools from history as interrupted, not as errors", () => {
    const lines = [
      { type: "assistant", message: { id: "h1", content: [{ type: "tool_use", id: "toolu_h", name: "Bash", input: { command: "sleep 9" } }] } },
    ];
    const state = reduceChat(createChatState(), { kind: "local_history", sessionId: "h", cwd: "/", truncated: false, lines }, 0);
    expect(toolBlocks(state.items)[0]).toMatchObject({ status: "interrupted" });
  });

  it("does not invent a thinking duration for history", () => {
    const lines = [{ type: "assistant", message: { id: "h2", content: [{ type: "thinking", thinking: "hmm" }] } }];
    const state = reduceChat(createChatState(), { kind: "local_history", sessionId: "h", cwd: "/", truncated: false, lines }, 0);
    const block = state.items[0].kind === "assistant" ? state.items[0].blocks[0] : null;
    expect(block).toMatchObject({ kind: "thinking", done: true });
    expect(block && "durationMs" in block ? block.durationMs : undefined).toBeUndefined();
  });

  it("attaches uuid from isReplay onto unmatched local_user, ignores duplicate uuid, and appends new stdin-injected isReplay user messages", () => {
    let state = reduceChat(createChatState(), { kind: "local_user", text: "first", images: [] }, 100);
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "user",
          isReplay: true,
          uuid: "u-replay-1",
          timestamp: "2026-12-01T10:00:05Z",
          message: { role: "user", content: "first" },
        },
      },
      200,
    );
    expect(state.items).toHaveLength(1);
    expect(state.items[0]).toMatchObject({ kind: "user", text: "first", uuid: "u-replay-1" });

    // Replaying the exact same uuid does not duplicate
    const dup = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "user",
          isReplay: true,
          uuid: "u-replay-1",
          message: { role: "user", content: "first" },
        },
      },
      250,
    );
    expect(dup.items).toHaveLength(1);
    expect(dup.items[0]).toMatchObject({ uuid: "u-replay-1" });

    // A new isReplay message with a distinct uuid and no unmatched local_user (stdin-injected) appends cleanly
    const injected = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "user",
          isReplay: true,
          uuid: "u-replay-injected",
          message: { role: "user", content: "injected guidance" },
        },
      },
      300,
    );
    expect(injected.items).toHaveLength(2);
    expect(injected.items[1]).toMatchObject({
      kind: "user",
      text: "injected guidance",
      uuid: "u-replay-injected",
      timestamp: 300,
    });
    expect(injected.status).toBe("running");
  });

  it("captures uuid and timestamp on streamed and non-streamed assistant items", () => {
    let state = reduceChat(
      createChatState(),
      { kind: "cli", value: { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "m_stream" } } } },
      10,
    );
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "assistant",
          uuid: "a-stream-1",
          timestamp: "2026-12-01T10:00:10Z",
          message: { id: "m_stream", content: [{ type: "text", text: "ok" }] },
        },
      },
      20,
    );
    expect(state.items[0]).toMatchObject({
      kind: "assistant",
      uuid: "a-stream-1",
      timestamp: Date.parse("2026-12-01T10:00:10Z"),
    });

    const hist = reduceChat(
      createChatState(),
      {
        kind: "local_history",
        sessionId: "s1",
        cwd: "/app",
        truncated: false,
        lines: parse(titledHistory),
      },
      0,
    );
    expect(hist.items[0]).toMatchObject({ kind: "user", uuid: "u1", timestamp: Date.parse("2026-12-01T10:00:01Z") });
    expect(hist.items[1]).toMatchObject({ kind: "assistant", uuid: "a1", timestamp: Date.parse("2026-12-01T10:00:03Z") });
  });

  it("handles local_rewind by removing the target item and everything after it and updating sessionId", () => {
    let state = createChatState({ sessionId: "sess-1" });
    state = reduceChat(state, { kind: "local_user", text: "turn 1", images: [] }, 10);
    state = reduceChat(
      state,
      { kind: "cli", value: { type: "assistant", uuid: "a1", message: { id: "m1", content: [{ type: "text", text: "reply 1" }] } } },
      20,
    );
    state = reduceChat(state, { kind: "local_user", text: "turn 2", images: [] }, 30);
    state = reduceChat(
      state,
      {
        kind: "permission_request",
        requestId: "req-1",
        toolName: "Bash",
        input: { command: "ls" },
        toolUseId: "tu-1",
      },
      40,
    );

    const turn2Item = state.items[2];
    const rewound = reduceChat(state, { kind: "local_rewind", beforeItemId: turn2Item.id, sessionId: "rewound-1" }, 50);
    expect(rewound.items).toHaveLength(2);
    expect(rewound.items.map((i) => i.kind)).toEqual(["user", "assistant"]);
    expect(rewound.pending).toEqual([]);
    expect(rewound.status).toBe("idle");
    expect(rewound.sessionId).toBe("rewound-1");

    const turn1Item = rewound.items[0];
    const rewoundToStart = reduceChat(rewound, { kind: "local_rewind", beforeItemId: turn1Item.id, sessionId: undefined }, 60);
    expect(rewoundToStart.items).toEqual([]);
    expect(rewoundToStart.sessionId).toBeUndefined();
  });

  it("tracks contextUsage from assistant and result modelUsage and accumulates sessionUsage", () => {
    let state = createChatState();
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "assistant",
          message: {
            id: "m1",
            model: "claude-sonnet-4-5",
            usage: {
              input_tokens: 12000,
              cache_read_input_tokens: 26800,
              cache_creation_input_tokens: 1500,
              output_tokens: 450,
            },
            content: [{ type: "text", text: "hi" }],
          },
        },
      },
      10,
    );
    expect(state.contextUsage).toEqual({
      inputTokens: 12000,
      cacheReadTokens: 26800,
      cacheCreationTokens: 1500,
      outputTokens: 450,
      contextWindow: 200_000,
      model: "claude-sonnet-4-5",
    });

    state = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "result",
          is_error: false,
          duration_ms: 800,
          total_cost_usd: 0.025,
          usage: {
            input_tokens: 12000,
            cache_read_input_tokens: 26800,
            cache_creation_input_tokens: 1500,
            output_tokens: 450,
          },
          modelUsage: {
            "claude-opus-4-6[1m]": { contextWindow: 1_000_000 },
          },
        },
      },
      20,
    );
    expect(state.contextUsage?.contextWindow).toBe(1_000_000);
    expect(state.sessionUsage).toEqual({
      totalCostUsd: 0.025,
      inputTokens: 12000,
      cacheTokens: 28300,
      outputTokens: 450,
      turns: 1,
    });
  });

  it("parses rate_limit_info and rate_limits into RateLimitWindow entries", () => {
    const single = parseRateLimitEvent(
      {
        type: "rate_limit_event",
        rate_limit_info: {
          rateLimitType: "five_hour",
          utilization: 0.33,
          resetsAt: 1796512000,
          status: "allowed",
        },
      },
      1000,
    );
    expect(single).toEqual([
      {
        key: "five_hour",
        label: "5 小时额度",
        group: "Claude 订阅额度",
        usedPercent: 33,
        resetsAtMs: 1796512000 * 1000,
        status: "allowed",
        updatedAtMs: 1000,
      },
    ]);

    const multi = parseRateLimitEvent(
      {
        type: "rate_limit_event",
        rate_limits: {
          five_hour: { used_percentage: 23.5, resets_at: 1796512000 },
          seven_day: { used_percentage: 41.2, resets_at: 1796857600 },
        },
      },
      2000,
    );
    expect(multi).toHaveLength(2);
    expect(multi[0]).toMatchObject({ key: "five_hour", usedPercent: 23.5 });
    expect(multi[1]).toMatchObject({ key: "seven_day", label: "每周额度", usedPercent: 41.2 });
  });
});

describe("P0 & P1 upgrades", () => {
  it("does not overwrite single-step contextUsage with summed result.usage in multi-tool turns", () => {
    let state = createChatState();
    // Step 1
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "assistant",
          message: {
            id: "m1",
            model: "claude-sonnet-4-5",
            usage: { input_tokens: 10_000, cache_read_input_tokens: 5_000, cache_creation_input_tokens: 500, output_tokens: 200 },
            content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } }],
          },
        },
      },
      10,
    );
    // Step 2 (higher single-step context)
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "assistant",
          message: {
            id: "m2",
            model: "claude-sonnet-4-5",
            usage: { input_tokens: 12_000, cache_read_input_tokens: 8_000, cache_creation_input_tokens: 0, output_tokens: 300 },
            content: [{ type: "text", text: "done" }],
          },
        },
      },
      20,
    );
    // Result has summed usage across both steps
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "result",
          is_error: false,
          duration_ms: 1200,
          total_cost_usd: 0.05,
          usage: { input_tokens: 22_000, cache_read_input_tokens: 13_000, cache_creation_input_tokens: 500, output_tokens: 500 },
          modelUsage: { "claude-opus-4-6[1m]": { contextWindow: 1_000_000 } },
        },
      },
      30,
    );

    expect(state.contextUsage).toEqual({
      inputTokens: 12_000,
      cacheReadTokens: 8_000,
      cacheCreationTokens: 0,
      outputTokens: 300,
      contextWindow: 1_000_000,
      model: "claude-opus-4-6[1m]",
    });
    expect(state.sessionUsage).toEqual({
      totalCostUsd: 0.05,
      inputTokens: 22_000,
      cacheTokens: 13_500,
      outputTokens: 500,
      turns: 1,
    });
  });

  it("falls back to result.usage for contextUsage only when no single-step usage was captured", () => {
    const state = reduceChat(
      createChatState(),
      {
        kind: "cli",
        value: {
          type: "result",
          is_error: false,
          duration_ms: 400,
          total_cost_usd: 0.01,
          usage: { input_tokens: 3_000, cache_read_input_tokens: 1_000, cache_creation_input_tokens: 200, output_tokens: 150 },
          modelUsage: { "claude-sonnet-4-5": { contextWindow: 200_000 } },
        },
      },
      10,
    );
    expect(state.contextUsage).toEqual({
      inputTokens: 3_000,
      cacheReadTokens: 1_000,
      cacheCreationTokens: 200,
      outputTokens: 150,
      contextWindow: 200_000,
      model: "claude-sonnet-4-5",
    });
  });

  it("preserves message_start input tokens when message_delta only reports output_tokens", () => {
    let state = reduceChat(
      createChatState(),
      {
        kind: "cli",
        value: {
          type: "stream_event",
          parent_tool_use_id: null,
          event: {
            type: "message_start",
            message: {
              id: "m_delta",
              model: "claude-sonnet-4-5",
              usage: { input_tokens: 4_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 100, output_tokens: 1 },
            },
          },
        },
      },
      10,
    );
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "stream_event",
          parent_tool_use_id: null,
          event: {
            type: "message_delta",
            usage: { output_tokens: 420 },
          },
        },
      },
      20,
    );
    expect(state.contextUsage).toMatchObject({
      inputTokens: 4_000,
      cacheReadTokens: 9_000,
      cacheCreationTokens: 100,
      outputTokens: 420,
    });
  });

  it("buffers last 12 stderr lines, clears on starting, and attaches detail only on non-zero exit", () => {
    let state = createChatState({ status: "running" });
    state = reduceChat(state, { kind: "stderr", line: "   " }, 1);
    for (let i = 1; i <= 15; i += 1) {
      state = reduceChat(state, { kind: "stderr", line: `  err-${i}  ` }, i);
    }
    expect(state.stderrTail).toHaveLength(12);
    expect(state.stderrTail[0]).toBe("err-4");
    expect(state.stderrTail[11]).toBe("err-15");

    const crashed = reduceChat(state, { kind: "exit", code: 2 }, 20);
    expect(crashed.items.at(-1)).toMatchObject({
      kind: "notice",
      level: "warn",
      detail: state.stderrTail.join("\n"),
    });

    const cleanExit = reduceChat(state, { kind: "exit", code: 0 }, 20);
    const cleanNotice = cleanExit.items.at(-1);
    expect(cleanNotice && cleanNotice.kind === "notice" ? cleanNotice.detail : "missing").toBeUndefined();

    const restarted = reduceChat(state, { kind: "local_status", status: "starting" }, 30);
    expect(restarted.stderrTail).toEqual([]);
  });

  it("maps auto permission mode and preserves permission request metadata", () => {
    expect(toUiMode("auto")).toBe("auto");
    expect(toUiMode("acceptEdits")).toBe("acceptEdits");
    expect(toUiMode("plan")).toBe("plan");
    expect(toUiMode("manual")).toBe("default");
    expect(toUiMode("default")).toBe("default");
    expect(toUiMode("other")).toBe("default");

    let state = reduceChat(createChatState(), { kind: "init", response: { current_permission_mode: "auto" } }, 0);
    expect(state.cliMode).toBe("auto");

    const suggestions = [{ type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName: "Bash" }] }];
    state = reduceChat(
      state,
      {
        kind: "permission_request",
        requestId: "p-meta",
        toolName: "Bash",
        input: { command: "rm -rf build" },
        toolUseId: "tu-meta",
        description: "Clean build",
        decisionReason: { reason: "destructive command" },
        permissionSuggestions: suggestions,
        agentId: "agent-7",
      },
      10,
    );
    expect(state.pending[0]).toMatchObject({
      requestId: "p-meta",
      decisionReason: { reason: "destructive command" },
      permissionSuggestions: suggestions,
      agentId: "agent-7",
    });
  });

  it("routes subagent stream events and assistant messages into parent tool subagentLog with deduplication and cap", () => {
    let state = reduceChat(
      createChatState(),
      {
        kind: "cli",
        value: {
          type: "assistant",
          message: {
            id: "m_parent",
            content: [{ type: "tool_use", id: "toolu_agent", name: "Agent", input: { description: "inspect repo", subagent_type: "Explore" } }],
          },
        },
      },
      0,
    );

    // Stream thinking, tool, and text deltas
    const streamEvents: ChatEvent[] = [
      { kind: "cli", value: { type: "stream_event", parent_tool_use_id: "toolu_agent", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Plan " } } } },
      { kind: "cli", value: { type: "stream_event", parent_tool_use_id: "toolu_agent", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "search" } } } },
      { kind: "cli", value: { type: "stream_event", parent_tool_use_id: "toolu_agent", event: { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "sub_t1", name: "Grep", input: {} } } } },
      { kind: "cli", value: { type: "stream_event", parent_tool_use_id: "toolu_agent", event: { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Found " } } } },
      { kind: "cli", value: { type: "stream_event", parent_tool_use_id: "toolu_agent", event: { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "matches" } } } },
    ];
    for (const ev of streamEvents) state = reduceChat(state, ev, 10);

    // Final assistant message for the same step enriches Grep and does not duplicate streamed text
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "assistant",
          parent_tool_use_id: "toolu_agent",
          message: {
            id: "sub_m1",
            content: [
              { type: "tool_use", id: "sub_t1", name: "Grep", input: { pattern: "reduceChat" } },
              { type: "text", text: "Found matches" },
            ],
          },
        },
      },
      20,
    );

    // Non-streamed second assistant step adds its tool and text
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "assistant",
          parent_tool_use_id: "toolu_agent",
          message: {
            id: "sub_m2",
            content: [
              { type: "tool_use", id: "sub_t2", name: "Read", input: { file_path: "src/chat/reducer.ts" } },
              { type: "text", text: "Verified reducer" },
            ],
          },
        },
      },
      30,
    );

    const [agentTool] = toolBlocks(state.items);
    expect(agentTool.childCount).toBe(2);
    expect(agentTool.subagentLog).toEqual([
      { kind: "thinking", text: "Plan search" },
      { kind: "tool", text: "Grep · reduceChat", toolName: "Grep" },
      { kind: "text", text: "Found matches" },
      { kind: "tool", text: "Read · src/chat/reducer.ts", toolName: "Read" },
      { kind: "text", text: "Verified reducer" },
    ]);

    // Cap at 40 entries
    for (let i = 0; i < 45; i += 1) {
      state = reduceChat(
        state,
        {
          kind: "cli",
          value: {
            type: "stream_event",
            parent_tool_use_id: "toolu_agent",
            event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `cap_${i}`, name: `Tool${i}` } },
          },
        },
        40 + i,
      );
    }
    const [cappedTool] = toolBlocks(state.items);
    expect(cappedTool.subagentLog).toHaveLength(40);
    expect(cappedTool.subagentLog?.at(-1)).toEqual({ kind: "tool", text: "Tool44", toolName: "Tool44" });
  });

  it("handles prompt_suggestion and clears it on local_user", () => {
    let state = reduceChat(
      createChatState(),
      { kind: "cli", value: { type: "prompt_suggestion", suggestion: "  Run unit tests  " } },
      10,
    );
    expect(state.promptSuggestion).toBe("Run unit tests");

    state = reduceChat(
      state,
      { kind: "cli", value: { type: "prompt_suggestion", prompt: "Inspect build" } },
      20,
    );
    expect(state.promptSuggestion).toBe("Inspect build");

    state = reduceChat(state, { kind: "local_user", text: "Inspect build", images: [] }, 30);
    expect(state.promptSuggestion).toBeNull();
  });

  it("handles compact_boundary system event by adding a divider notice and resetting contextUsage", () => {
    let state = createChatState({
      contextUsage: {
        inputTokens: 150_000,
        cacheReadTokens: 20_000,
        cacheCreationTokens: 0,
        outputTokens: 1_000,
        contextWindow: 200_000,
      },
    });
    state = reduceChat(
      state,
      { kind: "cli", value: { type: "system", subtype: "compact_boundary" } },
      10,
    );
    expect(state.contextUsage).toBeUndefined();
    expect(state.items.at(-1)).toMatchObject({
      kind: "notice",
      level: "info",
      text: "上下文已压缩",
      divider: true,
    });
  });

  it("ignores Claude compact summary user messages in both live streams and history", () => {
    const summaryText =
      "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\n<system-reminder>\n<tools-used-before-summary>Read</tools-used-before-summary>\n</system-reminder>\nSummary:\n1. Task";

    let live = createChatState();
    live = reduceChat(live, { kind: "local_user", text: "继续修复", images: [] }, 10);
    live = reduceChat(live, { kind: "cli", value: { type: "system", subtype: "compact_boundary" } }, 20);
    live = reduceChat(
      live,
      {
        kind: "cli",
        value: {
          type: "user",
          uuid: "cs-live-1",
          isCompactSummary: true,
          isVisibleInTranscriptOnly: true,
          message: { role: "user", content: summaryText },
        },
      },
      25,
    );
    live = reduceChat(
      live,
      {
        kind: "cli",
        value: {
          type: "user",
          uuid: "cs-live-2",
          isReplay: true,
          isSynthetic: true,
          message: { role: "user", content: summaryText },
        },
      },
      26,
    );
    live = reduceChat(
      live,
      {
        kind: "cli",
        value: {
          type: "user",
          uuid: "cs-live-3",
          isReplay: true,
          message: { role: "user", content: summaryText },
        },
      },
      27,
    );
    expect(live.items.filter((item) => item.kind === "user")).toHaveLength(1);
    expect(live.items.at(-1)).toMatchObject({ kind: "notice", text: "上下文已压缩", divider: true });

    const history = reduceChat(
      createChatState(),
      {
        kind: "local_history",
        sessionId: "s-compact",
        cwd: "/tmp/project",
        truncated: false,
        lines: [
          { type: "user", uuid: "u1", message: { role: "user", content: "先查一下问题" } },
          { type: "system", subtype: "compact_boundary" },
          {
            type: "user",
            uuid: "cs-hist-1",
            isCompactSummary: true,
            isVisibleInTranscriptOnly: true,
            message: { role: "user", content: summaryText },
          },
          {
            type: "user",
            uuid: "cs-hist-2",
            message: { role: "user", content: [{ type: "text", text: summaryText }] },
          },
          { type: "user", uuid: "u2", message: { role: "user", content: "好的继续" } },
        ],
      },
      30,
    );
    expect(history.items.map((item) => item.kind)).toEqual(["user", "notice", "user"]);
    expect(history.items.filter((item) => item.kind === "user").map((item) => item.text)).toEqual([
      "先查一下问题",
      "好的继续",
    ]);
    expect(history.items[1]).toMatchObject({ kind: "notice", text: "上下文已压缩", divider: true });
  });

  it("summarizes both Agent and Task tool blocks with childCount", () => {
    const agentByDesc = toolSummary(
      { kind: "tool", id: "a1", name: "Agent", input: { description: "搜索代码", subagent_type: "Explore" }, inputJson: "", status: "done", childCount: 3 },
      "/app",
    );
    expect(agentByDesc).toBe("搜索代码 · 3 步");

    const agentByType = toolSummary(
      { kind: "tool", id: "a2", name: "Agent", input: { subagent_type: "Plan" }, inputJson: "", status: "running", childCount: 0 },
      "/app",
    );
    expect(agentByType).toBe("Plan");

    const taskByDesc = toolSummary(
      { kind: "tool", id: "t1", name: "Task", input: { description: "分析日志" }, inputJson: "", status: "done", childCount: 2 },
      "/app",
    );
    expect(taskByDesc).toBe("分析日志 · 2 步");
  });
});

describe("interrupted / cancelled turns", () => {
  it("converts live synthetic [Request interrupted by user] + error result into a single clean interrupted turn_end without a user bubble", () => {
    let state = reduceChat(createChatState(), { kind: "local_user", text: "你帮我来做吧", images: [] }, 100);
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "user",
          interruptedByCancel: true,
          rowSource: "harness",
          uuid: "cancel-1",
          message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
        },
      },
      150,
    );
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          duration_ms: 420,
          total_cost_usd: 0,
          usage: {},
          result: "",
        },
      },
      200,
    );

    expect(state.status).toBe("idle");
    expect(state.items.map((item) => item.kind)).toEqual(["user", "turn_end"]);
    expect(state.items[0]).toMatchObject({ kind: "user", text: "你帮我来做吧" });
    expect(state.items[1]).toMatchObject({
      kind: "turn_end",
      isError: false,
      interrupted: true,
      durationMs: 420,
      text: undefined,
    });
  });

  it("handles interrupted turns after partial assistant text, thinking, and in-flight tools", () => {
    let state = reduceChat(createChatState(), { kind: "local_user", text: "运行测试", images: [] }, 100);
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "m_part" } } },
      },
      110,
    );
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "先看看" } } },
      },
      115,
    );
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 1, content_block: { type: "text", text: "我来运行测试" } } },
      },
      120,
    );
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "assistant",
          message: {
            id: "m_part",
            content: [{ type: "tool_use", id: "tu_bash", name: "Bash", input: { command: "pnpm test" } }],
          },
        },
      },
      125,
    );
    // CLI emits interrupted tool_result + synthetic text marker + error result
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "tu_bash",
                content: "[Request interrupted by user for tool use]",
                is_error: true,
              },
              { type: "text", text: "[Request interrupted by user for tool use]" },
            ],
          },
        },
      },
      140,
    );
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "result",
          is_error: true,
          duration_ms: 850,
          total_cost_usd: 0.002,
          usage: { input_tokens: 50, output_tokens: 10 },
          result: "",
          terminal_reason: "aborted_tools",
        },
      },
      150,
    );

    expect(state.items.map((item) => item.kind)).toEqual(["user", "assistant", "turn_end"]);
    const assistant = state.items[1];
    expect(assistant.kind === "assistant" && assistant.blocks[0]).toMatchObject({ kind: "thinking", done: true });
    expect(assistant.kind === "assistant" && assistant.blocks[1]).toMatchObject({ kind: "text", text: "我来运行测试" });
    expect(toolBlocks(state.items)[0]).toMatchObject({
      id: "tu_bash",
      status: "interrupted",
      result: { text: "[Request interrupted by user for tool use]", isError: false },
    });
    expect(state.items[2]).toMatchObject({
      kind: "turn_end",
      isError: false,
      interrupted: true,
      durationMs: 850,
    });
  });

  it("handles local_interrupt when result lacks terminal_reason and synthetic user message, without misclassifying completed races", () => {
    // Interrupt takes effect -> is_error: true with empty result becomes interrupted
    let state = reduceChat(createChatState(), { kind: "local_user", text: "hi", images: [] }, 10);
    state = reduceChat(state, { kind: "local_interrupt", active: true }, 20);
    state = reduceChat(
      state,
      { kind: "cli", value: { type: "result", is_error: true, duration_ms: 300, total_cost_usd: 0, usage: {}, result: "" } },
      30,
    );
    expect(state.interruptRequested).toBe(false);
    expect(state.items.at(-1)).toMatchObject({ kind: "turn_end", isError: false, interrupted: true });

    // Next turn with a genuine error still reports isError: true
    state = reduceChat(state, { kind: "local_user", text: "next", images: [] }, 40);
    state = reduceChat(
      state,
      { kind: "cli", value: { type: "result", is_error: true, duration_ms: 50, total_cost_usd: 0, usage: {}, result: "API Error: overloaded" } },
      50,
    );
    expect(state.items.at(-1)).toMatchObject({ kind: "turn_end", isError: true, text: "API Error: overloaded" });
    expect((state.items.at(-1) as Extract<Item, { kind: "turn_end" }>).interrupted).toBeUndefined();

    // Race: local_interrupt sent right as turn already completed normally
    let raced = reduceChat(createChatState(), { kind: "local_user", text: "fast", images: [] }, 60);
    raced = reduceChat(raced, { kind: "local_interrupt", active: true }, 65);
    raced = reduceChat(
      raced,
      { kind: "cli", value: { type: "result", is_error: false, duration_ms: 100, total_cost_usd: 0, usage: {}, terminal_reason: "completed", result: "ok" } },
      70,
    );
    expect(raced.interruptRequested).toBe(false);
    expect(raced.items.at(-1)).toMatchObject({ kind: "turn_end", isError: false });
    expect((raced.items.at(-1) as Extract<Item, { kind: "turn_end" }>).interrupted).toBeUndefined();
  });

  it("upgrades an error turn_end if the synthetic [Request interrupted by user] arrives after result", () => {
    let state = reduceChat(createChatState(), { kind: "local_user", text: "hello", images: [] }, 10);
    state = reduceChat(
      state,
      { kind: "cli", value: { type: "result", is_error: true, duration_ms: 120, total_cost_usd: 0, usage: {}, result: "" } },
      20,
    );
    expect(state.items.at(-1)).toMatchObject({ kind: "turn_end", isError: true });

    state = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "user",
          interruptedByCancel: true,
          message: { role: "user", content: "[Request interrupted by user]" },
        },
      },
      25,
    );
    expect(state.items.map((i) => i.kind)).toEqual(["user", "turn_end"]);
    expect(state.items[1]).toMatchObject({ kind: "turn_end", isError: false, interrupted: true, text: undefined });
  });

  it("does not let a replayed synthetic interrupt marker steal the real user message uuid", () => {
    let state = reduceChat(createChatState(), { kind: "local_user", text: "real prompt", images: [] }, 10);
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "user",
          isReplay: true,
          uuid: "cancel-uuid",
          message: { role: "user", content: "[Request interrupted by user]" },
        },
      },
      20,
    );
    expect(state.items[0]).toMatchObject({ kind: "user", text: "real prompt" });
    expect(state.items[0].kind === "user" ? state.items[0].uuid : undefined).toBeUndefined();
    expect(state.items[1]).toMatchObject({ kind: "turn_end", isError: false, interrupted: true });
  });

  it("loads interrupted sessions from JSONL history without user bubbles and preserves subsequent steered/follow-up turns", () => {
    const lines = [
      { type: "user", uuid: "u1", message: { role: "user", content: "你帮我来做吧" } },
      {
        type: "user",
        uuid: "c1",
        interruptedByCancel: true,
        rowSource: "harness",
        message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
      },
      // Duplicate marker should not produce a second notice
      {
        type: "user",
        uuid: "c2",
        message: { role: "user", content: "[Request interrupted by user]" },
      },
      { type: "user", uuid: "u2", message: { role: "user", content: "改用方案 B" } },
      {
        type: "assistant",
        uuid: "a2",
        message: { id: "msg_2", content: [{ type: "text", text: "好的，按方案 B 处理。" }] },
      },
    ];
    const state = reduceChat(
      createChatState(),
      { kind: "local_history", sessionId: "hist-int", cwd: "/app", truncated: false, lines },
      0,
    );

    expect(state.items.map((item) => item.kind)).toEqual(["user", "turn_end", "user", "assistant"]);
    expect(state.items[0]).toMatchObject({ kind: "user", text: "你帮我来做吧", uuid: "u1" });
    expect(state.items[1]).toMatchObject({ kind: "turn_end", isError: false, interrupted: true });
    expect(state.items[2]).toMatchObject({ kind: "user", text: "改用方案 B", uuid: "u2" });
    expect(state.items[3]).toMatchObject({ kind: "assistant", uuid: "a2" });
  });

  it("keeps real user prompts that merely mention [Request interrupted by user] in a sentence", () => {
    const lines = [
      {
        type: "user",
        uuid: "u-real",
        message: { role: "user", content: "为什么界面会显示 [Request interrupted by user] 气泡？" },
      },
    ];
    const state = reduceChat(
      createChatState(),
      { kind: "local_history", sessionId: "hist-mention", cwd: "/app", truncated: false, lines },
      0,
    );
    expect(state.items).toHaveLength(1);
    expect(state.items[0]).toMatchObject({
      kind: "user",
      text: "为什么界面会显示 [Request interrupted by user] 气泡？",
    });
  });

  it("still marks genuine empty-text errors as isError when not interrupted", () => {
    let state = reduceChat(createChatState(), { kind: "local_user", text: "fail", images: [] }, 10);
    state = reduceChat(
      state,
      { kind: "cli", value: { type: "result", is_error: true, duration_ms: 50, total_cost_usd: 0, usage: {}, result: "", terminal_reason: "error" } },
      20,
    );
    expect(state.items.at(-1)).toMatchObject({ kind: "turn_end", isError: true, text: "" });
    expect((state.items.at(-1) as Extract<Item, { kind: "turn_end" }>).interrupted).toBeUndefined();
  });

  it("handles manual cancel cleanly in both event orders and settles open thinking duration", () => {
    // Order 1: synthetic [Request interrupted by user] arrives BEFORE result
    let state = reduceChat(createChatState(), { kind: "local_user", text: "思考一下", images: [] }, 1_000);
    state = reduceChat(
      state,
      { kind: "cli", value: { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "m_cancel_1" } } } },
      1_100,
    );
    state = reduceChat(
      state,
      { kind: "cli", value: { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } } },
      1_200,
    );
    state = reduceChat(state, { kind: "local_interrupt", active: true }, 5_000);
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "user",
          interruptedByCancel: true,
          message: { role: "user", content: "[Request interrupted by user]" },
        },
      },
      5_200,
    );
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          duration_ms: 4_200,
          total_cost_usd: 0,
          usage: {},
          result: "",
          terminal_reason: "aborted_streaming",
        },
      },
      5_300,
    );

    expect(state.status).toBe("idle");
    expect(state.interruptRequested).toBe(false);
    const assistant = state.items[1];
    expect(assistant.kind === "assistant" && assistant.blocks[0]).toMatchObject({
      kind: "thinking",
      done: true,
      durationMs: 4_000,
    });
    expect(state.items[2]).toMatchObject({
      kind: "turn_end",
      isError: false,
      interrupted: true,
    });

    // Order 2: result arrives BEFORE synthetic [Request interrupted by user]
    let order2 = reduceChat(createChatState(), { kind: "local_user", text: "继续分析", images: [] }, 1_000);
    order2 = reduceChat(order2, { kind: "local_interrupt", active: true }, 2_000);
    order2 = reduceChat(
      order2,
      {
        kind: "cli",
        value: {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          duration_ms: 1_000,
          total_cost_usd: 0,
          usage: {},
          result: "",
          terminal_reason: "aborted_streaming",
        },
      },
      2_100,
    );
    order2 = reduceChat(
      order2,
      {
        kind: "cli",
        value: {
          type: "user",
          interruptedByCancel: true,
          message: { role: "user", content: "[Request interrupted by user]" },
        },
      },
      2_150,
    );
    expect(order2.items.map((item) => item.kind)).toEqual(["user", "turn_end"]);
    expect(order2.items[1]).toMatchObject({
      kind: "turn_end",
      isError: false,
      interrupted: true,
    });
  });

  it("absorbs a delayed [Request interrupted by user] arriving after a follow-up local_user without corrupting the live turn", () => {
    let state = reduceChat(createChatState(), { kind: "local_user", text: "第一问", images: [] }, 100);
    state = reduceChat(state, { kind: "local_interrupt", active: true }, 200);
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          duration_ms: 150,
          total_cost_usd: 0,
          usage: {},
          result: "",
          terminal_reason: "aborted_streaming",
        },
      },
      250,
    );

    // Follow-up Turn 2 starts immediately (status = "running", no uuid replay yet)
    state = reduceChat(
      state,
      { kind: "local_user", text: "如果思考的差不多就直接动手吧", images: [], timestamp: 300 },
      300,
    );
    expect(state.status).toBe("running");

    // Delayed cancel marker from Turn 1 arrives AFTER Turn 2's local_user
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "user",
          interruptedByCancel: true,
          message: { role: "user", content: "[Request interrupted by user]" },
        },
      },
      320,
    );

    // Must remain running with Turn 2 user at the tail and NO synthetic turn_end appended after it
    expect(state.status).toBe("running");
    expect(state.syntheticInterruptedTurnEndId).toBeNull();
    expect(state.items.map((item) => item.kind)).toEqual(["user", "turn_end", "user"]);
    expect(state.items[1]).toMatchObject({ kind: "turn_end", interrupted: true });
    expect(state.items[2]).toMatchObject({ kind: "user", text: "如果思考的差不多就直接动手吧" });

    // Turn 2 proceeds and finishes cleanly
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "user",
          isReplay: true,
          uuid: "u2-replay",
          message: { role: "user", content: "如果思考的差不多就直接动手吧" },
        },
      },
      340,
    );
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "assistant",
          uuid: "a2",
          message: { id: "m2", content: [{ type: "text", text: "好的，直接动手。" }] },
        },
      },
      400,
    );
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "result",
          is_error: false,
          duration_ms: 120,
          total_cost_usd: 0.01,
          usage: { input_tokens: 100, output_tokens: 20 },
          terminal_reason: "completed",
        },
      },
      450,
    );
    expect(state.status).toBe("idle");
    expect(state.items.map((item) => item.kind)).toEqual(["user", "turn_end", "user", "assistant", "turn_end"]);
    expect(state.items[4]).toMatchObject({ kind: "turn_end", isError: false });
    expect((state.items[4] as Extract<Item, { kind: "turn_end" }>).interrupted).toBeUndefined();
  });

  it("still records consecutive cancelled turns in history and live manual cancel of a new turn", () => {
    const historyLines = [
      { type: "user", uuid: "u1", message: { role: "user", content: "first" } },
      { type: "user", uuid: "c1", interruptedByCancel: true, message: { role: "user", content: "[Request interrupted by user]" } },
      { type: "user", uuid: "u2", message: { role: "user", content: "second" } },
      { type: "user", uuid: "c2", interruptedByCancel: true, message: { role: "user", content: "[Request interrupted by user]" } },
    ];
    const hist = reduceChat(
      createChatState(),
      { kind: "local_history", sessionId: "h-double", cwd: "/app", truncated: false, lines: historyLines },
      0,
    );
    expect(hist.items.map((item) => item.kind)).toEqual(["user", "turn_end", "user", "turn_end"]);

    // Live manual Stop on Turn 2 right after Turn 1 was interrupted
    let live = reduceChat(createChatState(), { kind: "local_user", text: "first", images: [] }, 10);
    live = reduceChat(live, { kind: "local_interrupt", active: true }, 20);
    live = reduceChat(
      live,
      { kind: "cli", value: { type: "result", is_error: true, duration_ms: 50, total_cost_usd: 0, usage: {}, result: "", terminal_reason: "interrupted" } },
      30,
    );
    live = reduceChat(live, { kind: "local_user", text: "second", images: [] }, 40);
    live = reduceChat(live, { kind: "local_interrupt", active: true }, 50);
    live = reduceChat(
      live,
      { kind: "cli", value: { type: "user", interruptedByCancel: true, message: { role: "user", content: "[Request interrupted by user]" } } },
      60,
    );
    expect(live.items.map((item) => item.kind)).toEqual(["user", "turn_end", "user", "turn_end"]);
    expect(live.items[3]).toMatchObject({ kind: "turn_end", interrupted: true });
  });

  it("places mid-turn stdin-injected isReplay user messages at exact tool boundaries and post-result turns without interrupting", () => {
    // 1) Mid-turn tool-boundary injection
    let mid = reduceChat(createChatState(), { kind: "local_user", text: "运行探测脚本", images: [] }, 100);
    mid = reduceChat(
      mid,
      { kind: "cli", value: { type: "user", isReplay: true, uuid: "u1", message: { role: "user", content: "运行探测脚本" } } },
      110,
    );
    mid = reduceChat(
      mid,
      {
        kind: "cli",
        value: {
          type: "assistant",
          uuid: "a1",
          message: { id: "m1", content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "echo ok" } }] },
        },
      },
      120,
    );
    mid = reduceChat(
      mid,
      {
        kind: "cli",
        value: {
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: "ok\n", is_error: false }] },
        },
      },
      130,
    );
    // CLI consumes stdin-injected message right at tool boundary (no prior local_user)
    mid = reduceChat(
      mid,
      {
        kind: "cli",
        value: {
          type: "user",
          isReplay: true,
          uuid: "u2-injected",
          message: { role: "user", content: "顺便只输出一行摘要" },
        },
      },
      140,
    );
    expect(mid.status).toBe("running");
    expect(mid.items.map((i) => i.kind)).toEqual(["user", "assistant", "user"]);
    expect(mid.items[2]).toMatchObject({ kind: "user", text: "顺便只输出一行摘要", uuid: "u2-injected", timestamp: 140 });
    expect(toolBlocks(mid.items)[0]).toMatchObject({ id: "tu1", status: "done" });

    mid = reduceChat(
      mid,
      {
        kind: "cli",
        value: {
          type: "assistant",
          uuid: "a2",
          message: { id: "m2", content: [{ type: "text", text: "摘要：探测通过。" }] },
        },
      },
      150,
    );
    mid = reduceChat(
      mid,
      {
        kind: "cli",
        value: { type: "result", is_error: false, duration_ms: 500, total_cost_usd: 0.01, usage: {}, terminal_reason: "completed" },
      },
      160,
    );
    expect(mid.status).toBe("idle");
    expect(mid.items.map((i) => i.kind)).toEqual(["user", "assistant", "user", "assistant", "turn_end"]);
    expect(mid.items[4]).toMatchObject({ kind: "turn_end", isError: false });
    expect((mid.items[4] as Extract<Item, { kind: "turn_end" }>).interrupted).toBeUndefined();

    // 2) Post-result native stdin queue (no-tool Turn 1 -> result1 -> replayed Turn 2 -> result2)
    let post = reduceChat(createChatState(), { kind: "local_user", text: "第一轮分析", images: [] }, 100);
    post = reduceChat(
      post,
      { kind: "cli", value: { type: "user", isReplay: true, uuid: "p1", message: { role: "user", content: "第一轮分析" } } },
      110,
    );
    post = reduceChat(
      post,
      { kind: "cli", value: { type: "assistant", uuid: "pa1", message: { id: "pm1", content: [{ type: "text", text: "分析完成" }] } } },
      200,
    );
    post = reduceChat(
      post,
      { kind: "cli", value: { type: "result", is_error: false, duration_ms: 900, total_cost_usd: 0.01, usage: {}, terminal_reason: "completed" } },
      210,
    );
    expect(post.status).toBe("idle");

    // CLI pulls buffered stdin message and emits isReplay for Turn 2
    post = reduceChat(
      post,
      { kind: "cli", value: { type: "user", isReplay: true, uuid: "p2-stdin", message: { role: "user", content: "继续执行修复" } } },
      220,
    );
    expect(post.status).toBe("running");
    expect(post.items.at(-1)).toMatchObject({ kind: "user", text: "继续执行修复", uuid: "p2-stdin" });

    post = reduceChat(
      post,
      { kind: "cli", value: { type: "assistant", uuid: "pa2", message: { id: "pm2", content: [{ type: "text", text: "已修复" }] } } },
      300,
    );
    post = reduceChat(
      post,
      { kind: "cli", value: { type: "result", is_error: false, duration_ms: 300, total_cost_usd: 0.01, usage: {}, terminal_reason: "completed" } },
      310,
    );
    expect(post.status).toBe("idle");
    expect(post.items.map((i) => i.kind)).toEqual(["user", "assistant", "turn_end", "user", "assistant", "turn_end"]);
  });

  it("does not allow late stream_events to mutate an assistant from a previous turn across user or turn_end boundaries", () => {
    let state = reduceChat(createChatState(), { kind: "local_user", text: "Turn 1", images: [] }, 10);
    state = reduceChat(
      state,
      { kind: "cli", value: { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "m1" } } } },
      20,
    );
    state = reduceChat(
      state,
      { kind: "cli", value: { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "hello" } } } },
      25,
    );
    state = reduceChat(
      state,
      { kind: "cli", value: { type: "result", is_error: false, duration_ms: 50, total_cost_usd: 0, usage: {}, terminal_reason: "interrupted" } },
      30,
    );
    state = reduceChat(state, { kind: "local_user", text: "Turn 2", images: [] }, 40);

    // Late delta from Turn 1 arrives after Turn 2 started
    const afterLate = reduceChat(
      state,
      { kind: "cli", value: { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: " STALE" } } } },
      45,
    );
    const turn1Assistant = afterLate.items[1];
    expect(turn1Assistant.kind === "assistant" && turn1Assistant.blocks[0]).toEqual({ kind: "text", text: "hello" });
  });

  it("ignores a premature empty 0.0s result arriving before any assistant output while still running", () => {
    let state = reduceChat(createChatState(), { kind: "local_user", text: "Quick question", images: [] }, 10);
    expect(state.status).toBe("running");

    // Premature empty result during cold-start / fork handshake
    const afterPremature = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "result",
          subtype: "success",
          is_error: false,
          duration_ms: 0,
          total_cost_usd: 0,
          num_turns: 0,
          usage: { input_tokens: 0, output_tokens: 0 },
          result: "",
        },
      },
      12,
    );
    expect(afterPremature).toBe(state);
    expect(afterPremature.status).toBe("running");
    expect(afterPremature.items.some((item) => item.kind === "turn_end")).toBe(false);
    expect(afterPremature.sessionUsage.turns).toBe(0);

    // Real assistant reply and real result arrive next and settle cleanly
    state = reduceChat(
      afterPremature,
      {
        kind: "cli",
        value: {
          type: "assistant",
          uuid: "a1",
          message: { id: "m1", content: [{ type: "text", text: "Here is the answer." }] },
        },
      },
      100,
    );
    state = reduceChat(
      state,
      {
        kind: "cli",
        value: {
          type: "result",
          subtype: "success",
          is_error: false,
          duration_ms: 820,
          total_cost_usd: 0.002,
          num_turns: 1,
          usage: { input_tokens: 50, output_tokens: 12 },
          result: "Here is the answer.",
        },
      },
      120,
    );
    expect(state.status).toBe("idle");
    expect(state.items.map((item) => item.kind)).toEqual(["user", "assistant", "turn_end"]);
    expect(state.items[2]).toMatchObject({ kind: "turn_end", durationMs: 820, isError: false });
    expect(state.sessionUsage.turns).toBe(1);
  });

  it("still completes real empty turns, error results, and interrupted turns when no assistant output arrived", () => {
    // 1. Real empty turn (num_turns: 1, duration_ms > 0)
    const realEmptyStart = reduceChat(createChatState(), { kind: "local_user", text: "ping", images: [] }, 10);
    const realEmptyEnd = reduceChat(
      realEmptyStart,
      {
        kind: "cli",
        value: {
          type: "result",
          is_error: false,
          duration_ms: 420,
          total_cost_usd: 0,
          num_turns: 1,
          usage: { input_tokens: 10, output_tokens: 0 },
          result: "",
        },
      },
      430,
    );
    expect(realEmptyEnd.status).toBe("idle");
    expect(realEmptyEnd.items.at(-1)).toMatchObject({ kind: "turn_end", durationMs: 420, isError: false });

    // 2. Immediate error result (duration_ms: 0, num_turns: 0, is_error: true)
    const errorStart = reduceChat(createChatState(), { kind: "local_user", text: "ping", images: [] }, 10);
    const errorEnd = reduceChat(
      errorStart,
      {
        kind: "cli",
        value: {
          type: "result",
          is_error: true,
          duration_ms: 0,
          total_cost_usd: 0,
          num_turns: 0,
          usage: {},
          result: "Session error",
        },
      },
      15,
    );
    expect(errorEnd.status).toBe("idle");
    expect(errorEnd.items.at(-1)).toMatchObject({ kind: "turn_end", isError: true, text: "Session error" });

    // 3. Immediately interrupted turn (duration_ms: 0, num_turns: 0, interruptRequested: true)
    let interruptedState = reduceChat(createChatState(), { kind: "local_user", text: "ping", images: [] }, 10);
    interruptedState = reduceChat(interruptedState, { kind: "local_interrupt", active: true }, 12);
    const interruptedEnd = reduceChat(
      interruptedState,
      {
        kind: "cli",
        value: {
          type: "result",
          is_error: false,
          duration_ms: 0,
          total_cost_usd: 0,
          num_turns: 0,
          usage: {},
          result: "",
        },
      },
      15,
    );
    expect(interruptedEnd.status).toBe("idle");
    expect(interruptedEnd.items.at(-1)).toMatchObject({ kind: "turn_end", interrupted: true, isError: false });
  });

  it("accumulates token_speed samples accurately, ignores invalid samples, and resets on rewind", () => {
    let state = reduceChat(createChatState(), { kind: "local_user", text: "hi", images: [] }, 10);
    const firstUserId = state.items[0].id;
    state = reduceChat(state, { kind: "token_speed", outputTokens: 0, durationMs: 1000 }, 20);
    state = reduceChat(state, { kind: "token_speed", outputTokens: 100, durationMs: 0 }, 21);
    expect(state.tokenSpeed).toBeUndefined();

    state = reduceChat(state, { kind: "token_speed", outputTokens: 200, durationMs: 2500 }, 30);
    expect(state.tokenSpeed).toEqual({
      lastTps: 80,
      lastOutputTokens: 200,
      lastDurationMs: 2500,
      totalOutputTokens: 200,
      totalDurationMs: 2500,
      samples: 1,
    });

    state = reduceChat(state, { kind: "token_speed", outputTokens: 300, durationMs: 2500 }, 40);
    expect(state.tokenSpeed).toEqual({
      lastTps: 120,
      lastOutputTokens: 300,
      lastDurationMs: 2500,
      totalOutputTokens: 500,
      totalDurationMs: 5000,
      samples: 2,
    });

    state = reduceChat(state, { kind: "local_rewind", beforeItemId: firstUserId }, 50);
    expect(state.tokenSpeed).toBeUndefined();
  });

  it("strips synthetic image anchor blocks when reloading Claude history while preserving real user text", () => {
    const history = reduceChat(
      createChatState(),
      {
        kind: "local_history",
        sessionId: "sess-img-anchors",
        cwd: "/path/to/workspace",
        truncated: false,
        lines: [
          {
            type: "user",
            uuid: "u-multi",
            message: {
              role: "user",
              content: [
                { type: "text", text: "参考 [图片 1] 和 [图片 2]" },
                { type: "text", text: "[图片 1]" },
                { type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } },
                { type: "text", text: "[图片 2: assets/b.png]" },
                { type: "image", source: { type: "base64", media_type: "image/png", data: "BBB" } },
              ],
            },
          },
          {
            type: "user",
            uuid: "u-img-only",
            message: {
              role: "user",
              content: [
                { type: "text", text: "[图片 1]" },
                { type: "image", source: { type: "base64", media_type: "image/png", data: "CCC" } },
                { type: "text", text: "[图片 2]" },
                { type: "image", source: { type: "base64", media_type: "image/png", data: "DDD" } },
              ],
            },
          },
          {
            type: "user",
            uuid: "u-single-literal",
            message: {
              role: "user",
              content: [
                { type: "text", text: "[图片 1]" },
                { type: "image", source: { type: "base64", media_type: "image/png", data: "EEE" } },
              ],
            },
          },
        ],
      },
      100,
    );

    expect(history.items).toHaveLength(3);
    expect(history.items[0]).toMatchObject({
      kind: "user",
      uuid: "u-multi",
      text: "参考 [图片 1] 和 [图片 2]",
      images: [
        { mediaType: "image/png", data: "AAA" },
        { mediaType: "image/png", data: "BBB" },
      ],
    });
    expect(history.items[1]).toMatchObject({
      kind: "user",
      uuid: "u-img-only",
      text: "",
      images: [
        { mediaType: "image/png", data: "CCC" },
        { mediaType: "image/png", data: "DDD" },
      ],
    });
    expect(history.items[2]).toMatchObject({
      kind: "user",
      uuid: "u-single-literal",
      text: "[图片 1]",
      images: [{ mediaType: "image/png", data: "EEE" }],
    });
  });
});
