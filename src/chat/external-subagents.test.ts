import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ExternalSubagentDetail, ExternalSubagentRow } from "../ui/ExternalSubagent";
import { createChatState, reduceChat } from "./reducer";
import { externalCommandId, restoreExternal } from "./external-subagents";
import { shellTaskName } from "./shell-tasks";
import { groupChatItems, processParts } from "./turn-groups";
import type { ChatState } from "./types";
import type { ExternalSubagentUpdate } from "../bridge/types";

const shell = (command: string, id = "tool-1") => ({
  kind: "cli" as const,
  value: { type: "assistant", message: { id, content: [{ type: "tool_use", name: "Bash", id, input: { command } }] } },
});
const result = (id = "tool-1") => ({
  kind: "cli" as const,
  value: { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "hidden result" }] } },
});
const runner = (run: string) => `node "/example/agy-runner.mjs" run --run-id ${run} --name analysis --prompt-stdin <<'TASK'\ninspect\nTASK`;
const start: ExternalSubagentUpdate = {
  version: 1, harness: "antigravity", runId: "one", name: "Review", model: "Gemini", effort: "high",
  timestampMs: 1200, status: "started", conversationId: "conversation",
};
function report(chat: ChatState, patch: Partial<ExternalSubagentUpdate>) {
  return reduceChat(chat, { kind: "external_subagent", update: { ...start, ...patch } }, 5000);
}

it("identifies direct prompts without guessing from a nested script, admin command or quoted mention", () => {
  for (const cmd of [
    "agy --model example -p 'task'", "/example/bin/agy --prompt=task",
    "agy --input-format stream-json --output-format stream-json", "/bin/zsh -lc 'agy --print task'",
  ]) expect(externalCommandId(cmd, "t")).toBe("direct:agy:t");
  for (const cmd of ["agy models", "agy login", "agy help --print", "echo agy -p hi", "node custom.mjs", "rg 'agy -p'"]) {
    expect(externalCommandId(cmd, "t")).toBeUndefined();
  }
  expect(externalCommandId('node "$RUNNER" resume --run-id demo-2 --conversation-id abc', "t")).toBe("external:agy:demo-2");
});

it("keeps direct calls opaque even after a tool result and shows only status and elapsed time", () => {
  const chat = reduceChat(reduceChat(createChatState(), shell('agy -p "hidden prompt"'), 1000), result(), 5200);
  const record = chat.subagents!["direct:agy:tool-1"];
  expect(record).toMatchObject({ name: "Antigravity", inspectable: false, status: "completed" });
  expect(JSON.stringify(record)).not.toContain("hidden");
  const html = renderToStaticMarkup(createElement(ExternalSubagentRow, { record, inspect: () => {} }));
  expect(html).toContain("4s");
  expect(html).not.toContain("button");
  const turn = groupChatItems(chat.items, false)[0];
  expect(turn.kind === "assistant_turn" && processParts(turn.processSteps)).toMatchObject([{ kind: "subagent_group" }]);
});

it("tracks direct background work past tool return without echoing the command or completion log", () => {
  let chat = reduceChat(createChatState(), shell("agy -p secret"), 1000);
  chat = reduceChat(chat, { kind: "cli", value: { type: "system", subtype: "task_started", task_type: "local_bash",
    task_id: "bg", tool_use_id: "tool-1", is_backgrounded: true } }, 1200);
  chat = reduceChat(chat, result(), 1500);
  expect(shellTaskName(chat.shellTasks[0])).toBe("Antigravity");
  expect(chat.subagents!["direct:agy:tool-1"].status).toBe("running");
  chat = reduceChat(chat, { kind: "cli", value: { type: "system", subtype: "task_notification", task_id: "bg", status: "failed" } }, 2500);
  expect(chat.subagents!["direct:agy:tool-1"].status).toBe("failed");
  expect(chat.items.some(item => item.kind === "notice")).toBe(false);
});

it("isolates simultaneous runner tasks, coalesces steps, and ignores the shell's early exit", () => {
  let chat = reduceChat(createChatState(), shell(runner("one")), 1010);
  chat = reduceChat(chat, shell(runner("two"), "tool-2"), 1020);
  chat = report(chat, { runId: "two", name: "Tests" });
  chat = report(chat, {});
  chat = report(chat, { status: "running", activity: "tool", toolName: "read_file", stepIndex: 0, stepStatus: "running" });
  chat = report(chat, { status: "running", activity: "tool", stepIndex: 0, stepStatus: "completed" });
  chat = reduceChat(chat, result(), 1800);
  expect(chat.subagents!["external:agy:one"].status).toBe("running");
  chat = report(chat, { status: "completed", timestampMs: 2800, summary: "Verified" });
  const one = chat.subagents!["external:agy:one"];
  expect(one.steps).toEqual([{ index: 0, tool: "read_file", status: "completed" }]);
  expect(chat.subagents!["external:agy:two"].status).toBe("running");
  const html = renderToStaticMarkup(createElement(ExternalSubagentDetail, { record: one }));
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain("读取 1");
  expect(html).not.toContain("<ol");
  expect(html).toContain("Verified");
  expect(report(chat, {})).toBe(chat);
  expect(Object.keys(chat.subagents!)).toHaveLength(2);
  const turn = groupChatItems(chat.items, true)[0];
  expect(turn.kind === "assistant_turn" && processParts(turn.processSteps)).toHaveLength(2);
});

it("supports Codex shell updates and merges history without overwriting live runs", () => {
  const command = { toolCallId: "a", kind: "execute", sessionUpdate: "tool_call", status: "in_progress", rawInput: { command: runner("one") } };
  let chat = reduceChat(createChatState({ harness: "codex" }), { kind: "acp_update", update: command }, 1000);
  chat = reduceChat(chat, { kind: "acp_update", update: { toolCallId: "a", sessionUpdate: "tool_call_update", status: "completed" } }, 1800);
  const events: ExternalSubagentUpdate[] = [start, { ...start, timestampMs: 2000, status: "failed" }];
  const restored = restoreExternal(chat, events);
  expect(restored.subagents!["external:agy:one"]).toMatchObject({ status: "failed", source: "runner", model: "Gemini" });
  expect(restored.items).toHaveLength(1);
  expect(restoreExternal(restored, events)).toBe(restored);
  expect(restoreExternal(chat, [start]).subagents!["external:agy:one"].status).toBe("interrupted");
  const live = report(chat, {});
  expect(restoreExternal(live, events)).toBe(live);
});

it("rejects events from a previous tab owner and keeps follow-ups separate in the same conversation", () => {
  const chat = createChatState({ sessionId: "current" });
  expect(report(chat, { parentSessionId: "previous" })).toBe(chat);
  const reviewed = report(report(chat, {}), { status: "completed", summary: "First review" });
  const revised = report(reviewed, { runId: "follow-up", model: undefined, effort: undefined });
  expect(revised.subagents!["external:agy:follow-up"]).toMatchObject({
    sessionId: "conversation", status: "running", model: "Gemini", effort: "high",
  });
  expect(revised.subagents!["external:agy:one"].summary).toBe("First review");
  expect(revised.subagents!["external:agy:follow-up"].summary).toBeUndefined();
});

it("replays the delegated message only for its run, and renders the reply once as Markdown", () => {
  const prompt = "Review the changes.\nKeep the scope small.";
  const summary = "### **Review** [sample_file.ts](file:///path/to/workspace/sample_file.ts#L4)\n\n- Passed\n\n![diagram](https://example.com/image.png)";
  const events: ExternalSubagentUpdate[] = [
    { ...start, taskMessage: prompt },
    { ...start, status: "running", text: summary, stepIndex: 1 },
    { ...start, status: "completed", summary },
    { ...start, runId: "next", status: "completed", summary: "Follow-up" },
  ];
  const records = restoreExternal(createChatState(), events).subagents!;
  const record = records["external:agy:one"];
  expect(record.prompt).toBe(prompt);
  expect(records["external:agy:next"].prompt).toBeUndefined();
  const html = renderToStaticMarkup(createElement(ExternalSubagentDetail, { record, parent: "codex" }));
  expect(html).toContain("Codex 委派");
  expect(html).toContain(prompt);
  expect(html).toContain("<h3><strong>Review</strong>");
  expect(html).toContain("chat-file-link");
  expect(html).toContain("<li>Passed</li>");
  expect(html).not.toContain("执行过程");
  expect(html).not.toContain("<img");
  const preview = renderToStaticMarkup(createElement(ExternalSubagentRow, { record, inspect: () => {} }));
  expect(preview).toContain("Review sample_file.ts");
  expect(preview).not.toContain("file://");
  expect(preview).not.toContain(prompt);
});

it("opens the selected delegation in chronological conversation history without merging same-name retries", () => {
  const events: ExternalSubagentUpdate[] = [
    { ...start, runId: "retry", conversationId: "separate", status: "interrupted", summary: "Separate retry" },
    { ...start, runId: "second", timestampMs: 5000, taskMessage: "Check again" },
    { ...start, runId: "second", timestampMs: 7000, status: "completed", summary: "Second result" },
    { ...start, taskMessage: "Initial request" },
    { ...start, timestampMs: 4200, status: "completed", summary: "First result" },
  ];
  const chat = report(restoreExternal(createChatState(), events), {
    runId: "third", timestampMs: 8000, taskMessage: "Final check", status: "running", toolName: "read_file",
  });
  const records = chat.subagents!;
  const render = (id: string) => renderToStaticMarkup(createElement(ExternalSubagentDetail, {
    record: records[`external:agy:${id}`], records, parent: "codex",
  }));
  const html = render("second");
  expect(html.match(/Codex 委派/g)).toHaveLength(3);
  expect(html).toMatch(/Initial request.*3s.*First result.*aria-current="step".*第 2 轮.*Check again.*2s.*Second result.*Final check.*读取文件/s);
  expect(html).not.toContain("Separate retry");
  expect(render("retry")).toContain("Separate retry");
  expect(render("retry")).not.toMatch(/第 1 轮|First result/);
});

it("keeps runs without a conversation ID separate even if their titles match", () => {
  const records = restoreExternal(createChatState(), ["one", "two"].map(runId => ({
    ...start, runId, conversationId: undefined, status: "failed", summary: `Failure ${runId}`,
  }))).subagents!;
  const html = renderToStaticMarkup(createElement(ExternalSubagentDetail, { record: records["external:agy:one"], records }));
  expect(html).toContain("Failure one");
  expect(html).not.toContain("Failure two");
});

it("groups adjacent successful calls but preserves failures, progress and interrupted runs", () => {
  const record = {
    ...report(createChatState(), {}).subagents!["external:agy:one"],
    status: "interrupted" as const,
    steps: [
      { tool: "read_file", status: "completed" },
      { tool: "read_file", status: "completed" },
      { tool: "read_file", status: "failed" },
      { text: "**Checking**", status: "completed" },
      { tool: "read_file", status: "completed" },
      { tool: "custom_tool", status: "running" },
    ],
  };
  const html = renderToStaticMarkup(createElement(ExternalSubagentDetail, { record }));
  expect(html).toContain("共 6 步");
  expect(html).toContain("1 步失败");
  expect(html).toContain("×2");
  expect(html.match(/title="read_file"/g)).toHaveLength(3);
  expect(html).toContain("<strong>Checking</strong>");
  expect(html).toContain("custom_tool");
  expect(html).not.toContain("pulse-dot");
});

it("does not split active streaming text when an unwrapped external subagent starts mid-stream", () => {
  // Codex / ACP stream: subagent block inserts before active text so trailing chunks stay joined.
  let codex = reduceChat(createChatState({ harness: "codex", status: "running" }), {
    kind: "acp_update",
    update: { sessionUpdate: "agent_message_chunk", itemId: "m1", content: { type: "text", text: "保留历史不" } },
  }, 1000);
  codex = report(codex, { runId: "mid-codex" });
  codex = reduceChat(codex, {
    kind: "acp_update",
    update: { sessionUpdate: "agent_message_chunk", itemId: "m1", content: { type: "text", text: "动。" } },
  }, 1300);
  const codexTurn = groupChatItems(codex.items, true)[0];
  expect(codexTurn.kind).toBe("assistant_turn");
  if (codexTurn.kind === "assistant_turn") {
    expect(codexTurn.finalTextBlocks.map((s) => s.block.text)).toEqual(["保留历史不动。"]);
    expect(processParts(codexTurn.processSteps).map((p) => p.kind)).toEqual(["subagent_group"]);
  }

  // Claude stream: preserves indexed content_block_delta while placing the external card before it.
  let claude = createChatState({ harness: "claude", status: "running" });
  claude = reduceChat(claude, { kind: "cli", value: { type: "stream_event", event: { type: "message_start", message: { id: "msg-1" } } } }, 1000);
  claude = reduceChat(claude, { kind: "cli", value: { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } } }, 1010);
  claude = reduceChat(claude, { kind: "cli", value: { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "前半" } } } }, 1020);
  claude = report(claude, { runId: "mid-claude" });
  claude = reduceChat(claude, { kind: "cli", value: { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "后半" } } } }, 1030);
  const claudeTurn = groupChatItems(claude.items, true)[0];
  expect(claudeTurn.kind).toBe("assistant_turn");
  if (claudeTurn.kind === "assistant_turn") {
    expect(claudeTurn.finalTextBlocks.map((s) => s.block.text)).toEqual(["前半后半"]);
    expect(processParts(claudeTurn.processSteps).map((p) => p.kind)).toEqual(["subagent_group"]);
  }
});
