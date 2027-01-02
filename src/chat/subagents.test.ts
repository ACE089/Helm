import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { createChatState, reduceChat } from "./reducer";
import { replayAcpUpdates } from "./acp-reducer";
import {
  computeSubagentDurationMs,
  extractChildSessionId,
  formatSubagentDuration,
  formatSubagentModelEffort,
  mergeDiscoveredSubagents,
  normalizeSubagentStatus,
  settleRunningSubagents,
  subagentStatusLabel,
  upsertSubagent,
} from "./subagents";
import { groupChatItems, processParts, type ProcessStep } from "./turn-groups";
import type { Block } from "./types";
import {
  coalesceTimelineParts,
  SubagentActivityCard,
  SubagentParallelCluster,
} from "../ui/SubagentActivityCard";
import { SubagentsPane } from "../ui/SubagentsPane";
import { MessageList, ProcessTimeline } from "../ui/MessageList";
import type { TabState } from "../app-store";

describe("subagents helpers", () => {
  it("extracts child session IDs across Antigravity, OpenCode, and Claude", () => {
    expect(
      extractChildSessionId("invoke_subagent", {}, { conversationId: "conv-agy-123" }),
    ).toBe("conv-agy-123");
    expect(
      extractChildSessionId("invoke_subagent", {}, "Spawned conversationId: conv-agy-456"),
    ).toBe("conv-agy-456");

    expect(
      extractChildSessionId("task", {}, JSON.stringify({ task_id: "ses_opencode_1" })),
    ).toBe("ses_opencode_1");
    expect(
      extractChildSessionId("task", {}, "task_id: ses_opencode_2\nDone"),
    ).toBe("ses_opencode_2");

    expect(
      extractChildSessionId("Agent", {}, "Completed.\nagentId: agent-abc123"),
    ).toBe("abc123");
  });

  it("formats model + effort and durations cleanly", () => {
    expect(formatSubagentModelEffort("gpt-6.2-sol", "high")).toBe("GPT-6.2 Sol · 高");
    expect(formatSubagentModelEffort("claude-sonnet-4-6", "medium")).toBe("claude-sonnet-4-6 · 中");
    expect(formatSubagentDuration(45_000)).toBe("45s");
    expect(formatSubagentDuration(1_233_000)).toBe("20m 33s");
    expect(formatSubagentDuration(3_720_000)).toBe("1h 2m");
  });

  it("preserves rich nicknames when generic path-leaf updates arrive later", () => {
    let map = upsertSubagent(undefined, {
      id: "th-1",
      sessionId: "th-1",
      name: "Backend",
      path: "/root/backend",
      status: "running",
    });
    map = upsertSubagent(map, {
      id: "th-1",
      name: "backend",
      path: "/root/backend",
      status: "completed",
    });
    expect(map["th-1"].name).toBe("Backend");
    expect(map["th-1"].status).toBe("completed");
  });

  it("merges discovered Claude summaries into existing toolUseId entries without duplicating", () => {
    const initial = upsertSubagent(undefined, {
      id: "toolu_1",
      toolUseId: "toolu_1",
      name: "Agent toolu_1",
      status: "running",
      liveItems: [{ kind: "user", id: "u0", text: "inspect auth", images: [] }],
    });
    const merged = mergeDiscoveredSubagents(initial, [
      {
        id: "abc999",
        sessionId: "abc999",
        toolUseId: "toolu_1",
        name: "AuthInspector",
        role: "Explore",
        model: "claude-sonnet-4-6",
        status: "completed",
        createdAtMs: 1000,
        updatedAtMs: 5000,
        inspectable: true,
      },
    ]);
    expect(Object.keys(merged)).toEqual(["toolu_1"]);
    expect(merged["toolu_1"]).toMatchObject({
      sessionId: "abc999",
      name: "AuthInspector",
      status: "completed",
      inspectable: true,
    });
    expect(merged["toolu_1"].liveItems).toHaveLength(1);
  });

  it("protects newer or terminal subagent statuses from stale background discovery snapshots", () => {
    const completed = upsertSubagent(undefined, {
      id: "abc",
      sessionId: "abc",
      name: "子智能体",
      status: "completed",
      updatedAtMs: 1234,
    });

    // Older running snapshot must not revert completed status, while still backfilling metadata.
    const mergedOlder = mergeDiscoveredSubagents(completed, [
      {
        id: "abc",
        sessionId: "abc",
        name: "Worker A",
        role: "research",
        status: "running",
        updatedAtMs: 800,
        inspectable: true,
      },
    ]);
    expect(mergedOlder.abc).toMatchObject({
      name: "Worker A",
      role: "research",
      status: "completed",
      updatedAtMs: 1234,
      inspectable: true,
    });

    // Untimestamped running snapshot must not overwrite an already-terminal status.
    const mergedUntimestamped = mergeDiscoveredSubagents(completed, [
      {
        id: "abc",
        sessionId: "abc",
        name: "Worker A",
        status: "running",
        inspectable: true,
      },
    ]);
    expect(mergedUntimestamped.abc.status).toBe("completed");

    // Strictly newer running snapshot (e.g. subagent resumed later) is allowed to transition back.
    const mergedNewer = mergeDiscoveredSubagents(completed, [
      {
        id: "abc",
        sessionId: "abc",
        name: "Worker A",
        status: "running",
        updatedAtMs: 2500,
        inspectable: true,
      },
    ]);
    expect(mergedNewer.abc.status).toBe("running");
    expect(mergedNewer.abc.updatedAtMs).toBe(2500);

    // Older completed snapshot must not clobber a freshly resumed running subagent.
    const mergedStaleCompleted = mergeDiscoveredSubagents(mergedNewer, [
      {
        id: "abc",
        sessionId: "abc",
        name: "Worker A",
        status: "completed",
        updatedAtMs: 1234,
        inspectable: true,
      },
    ]);
    expect(mergedStaleCompleted.abc.status).toBe("running");
  });

  it("keeps waiting members nonterminal and trusts local Antigravity status over replay state", () => {
    expect(normalizeSubagentStatus("waiting")).toBe("waiting");
    expect(normalizeSubagentStatus("parked")).toBe("waiting");
    expect(subagentStatusLabel("waiting")).toBe("等待消息");
    const waiting = upsertSubagent(undefined, {
      id: "child",
      sessionId: "child",
      name: "tester",
      status: "waiting",
    });
    expect(settleRunningSubagents(waiting)).toEqual(waiting);

    const replayState = upsertSubagent(undefined, {
      id: "child",
      sessionId: "child",
      name: "tester",
      status: "interrupted",
      updatedAtMs: 5000,
    });
    const summary = {
      id: "child",
      sessionId: "child",
      name: "tester",
      status: "waiting" as const,
      inspectable: true,
    };
    const antigravity = reduceChat(
      createChatState({ harness: "antigravity", subagents: replayState }),
      { kind: "local_subagents_sync", summaries: [summary] },
      6000,
    );
    expect(antigravity.subagents?.child.status).toBe("waiting");

    const codex = reduceChat(
      createChatState({ harness: "codex", subagents: replayState }),
      { kind: "local_subagents_sync", summaries: [summary] },
      6000,
    );
    expect(codex.subagents?.child.status).toBe("interrupted");
  });
});

describe("ACP and Codex subagent reducers", () => {
  it("tracks Codex subagent lifecycle, metadata-only updates, and deduplicates eventId", () => {
    let state = createChatState({ harness: "codex" });
    state = reduceChat(state, { kind: "local_user", text: "build router", images: [] }, 100);
    state = reduceChat(state, {
      kind: "acp_update",
      update: {
        sessionUpdate: "subagent_update",
        eventId: "ev-start",
        subagentId: "sub-1",
        sessionId: "sub-1",
        action: "started",
        status: "running",
        name: "backend",
        path: "/root/backend",
        model: "gpt-6.2-sol",
        effort: "high",
        timestampMs: 200,
        inspectable: true,
      },
    }, 200);
    // Metadata update (thread/started) upgrades generic leaf name to nickname without adding a noisy block
    state = reduceChat(state, {
      kind: "acp_update",
      update: {
        sessionUpdate: "subagent_update",
        subagentId: "sub-1",
        sessionId: "sub-1",
        action: "metadata",
        status: "running",
        name: "Backend",
        path: "/root/backend",
        inspectable: true,
      },
    }, 250);
    // Duplicate eventId updates cleanly without duplicating timeline rows
    state = reduceChat(state, {
      kind: "acp_update",
      update: {
        sessionUpdate: "subagent_update",
        eventId: "ev-msg",
        subagentId: "sub-1",
        action: "interacted",
        status: "running",
        detail: "check schema",
        timestampMs: 300,
      },
    }, 300);
    state = reduceChat(state, {
      kind: "acp_update",
      update: {
        sessionUpdate: "subagent_update",
        eventId: "ev-msg",
        subagentId: "sub-1",
        action: "interacted",
        status: "running",
        detail: "check schema",
        timestampMs: 300,
      },
    }, 301);
    state = reduceChat(state, {
      kind: "acp_update",
      update: {
        sessionUpdate: "subagent_update",
        eventId: "ev-done",
        subagentId: "sub-1",
        action: "completed",
        status: "completed",
        timestampMs: 500,
      },
    }, 500);

    const sub = state.subagents?.["sub-1"];
    expect(sub).toMatchObject({ name: "Backend", status: "completed", model: "gpt-6.2-sol", effort: "high" });
    expect(sub?.events.map((e) => e.kind)).toEqual(["started", "interacted", "completed"]);

    const assistant = state.items.find((i) => i.kind === "assistant");
    expect(assistant?.kind).toBe("assistant");
    if (assistant?.kind === "assistant") {
      const subBlocks = assistant.blocks.filter((b) => b.kind === "subagent");
      expect(subBlocks).toHaveLength(3);
    }
  });

  it("feeds plugin subagent_session_update into liveItems", () => {
    let state = createChatState({ harness: "plugin.demo" as ChatStateHarness });
    state = reduceChat(state, {
      kind: "acp_update",
      update: {
        sessionUpdate: "subagent_update",
        eventId: "e1",
        subagentId: "worker-1",
        action: "started",
        status: "running",
        name: "Worker",
        inspectable: true,
      },
    }, 100);
    state = reduceChat(state, {
      kind: "acp_update",
      update: {
        sessionUpdate: "subagent_session_update",
        subagentId: "worker-1",
        innerUpdate: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working..." } },
      },
    }, 150);
    expect(state.subagents?.["worker-1"].liveItems).toMatchObject([
      { kind: "assistant", blocks: [{ kind: "text", text: "Working..." }] },
    ]);
  });

  it("correlates Antigravity invoke_subagent + send_message and OpenCode task tools", () => {
    let agy = createChatState({ harness: "antigravity" });
    agy = reduceChat(agy, {
      kind: "acp_update",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "agy-sub-1",
        name: "invoke_subagent",
        status: "in_progress",
        rawInput: { TypeName: "research", Role: "Repo Researcher", Prompt: "Scan files" },
      },
    }, 100);
    agy = reduceChat(agy, {
      kind: "acp_update",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "agy-sub-1",
        status: "completed",
        rawOutput: { conversationId: "child-conv-99", summary: "All good" },
      },
    }, 200);
    agy = reduceChat(agy, {
      kind: "acp_update",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "agy-msg-1",
        name: "send_message",
        status: "completed",
        rawInput: { Recipient: "child-conv-99", Message: "Follow up details" },
      },
    }, 300);

    expect(agy.subagents?.["agy-sub-1"]).toMatchObject({
      sessionId: "child-conv-99",
      name: "Repo Researcher",
      status: "completed",
      inspectable: true,
    });
    expect(agy.subagents?.["agy-sub-1"].events.map((e) => e.kind)).toEqual([
      "started",
      "completed",
      "interacted",
    ]);

    let oc = createChatState({ harness: "opencode" });
    oc = reduceChat(oc, {
      kind: "acp_update",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "oc-1",
        name: "task",
        status: "completed",
        rawInput: { description: "Audit tests", subagent_type: "general", prompt: "Check tests" },
        rawOutput: "task_id: ses_child_77\nCompleted",
      },
    }, 400);
    expect(oc.subagents?.["oc-1"]).toMatchObject({
      sessionId: "ses_child_77",
      name: "Audit tests",
      status: "completed",
      inspectable: true,
    });
  });

  it("replays ACP updates with settleRunning=false keeping active tools running", () => {
    const updates = [
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "check api" } },
      { sessionUpdate: "tool_call", toolCallId: "cmd-1", kind: "execute", status: "in_progress", rawInput: { CommandLine: "cargo test" } },
    ];
    const live = replayAcpUpdates("codex", updates, { settleRunning: false, now: 1000 });
    expect(live.items[1]).toMatchObject({
      kind: "assistant",
      blocks: [{ kind: "tool", status: "running" }],
    });
    const settled = replayAcpUpdates("codex", updates, { settleRunning: true, now: 1000 });
    expect(settled.items[1]).toMatchObject({
      kind: "assistant",
      blocks: [{ kind: "tool", status: "interrupted" }],
    });
  });

  it("closes running subagents on action=completed even when status is omitted and preserves sequential events without eventId", () => {
    let state = createChatState({ harness: "plugin.example" as ChatStateHarness });
    for (const [action, detail] of [
      ["started", "boot"],
      ["metadata", undefined],
      ["interacted", "first check"],
      ["interacted", "second check"],
      ["completed", "done"],
    ] as const) {
      state = reduceChat(
        state,
        {
          kind: "acp_update",
          update: {
            sessionUpdate: "subagent_update",
            subagentId: "abc",
            action,
            ...(detail ? { detail } : {}),
            ...(action === "metadata" ? { name: "Verifier" } : {}),
          },
        },
        1234,
      );
    }

    const sub = state.subagents?.abc;
    expect(sub?.name).toBe("Verifier");
    expect(sub?.status).toBe("completed");
    expect(sub?.events.map((e) => [e.kind, e.detail])).toEqual([
      ["started", "boot"],
      ["interacted", "first check"],
      ["interacted", "second check"],
      ["completed", "done"],
    ]);

    const assistant = state.items.find((i) => i.kind === "assistant");
    expect(assistant?.kind).toBe("assistant");
    if (assistant?.kind === "assistant") {
      expect(assistant.blocks.filter((b) => b.kind === "subagent")).toHaveLength(4);
    }
  });

  it("keeps ordinary plugin task tools out of subagent records and subagent turn groups", () => {
    const state = reduceChat(
      createChatState({ harness: "plugin.basic" as ChatStateHarness }),
      {
        kind: "acp_update",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "work",
          name: "task",
          rawInput: { description: "regular task" },
          status: "completed",
        },
      },
      10,
    );
    expect(Object.keys(state.subagents ?? {})).toEqual([]);

    const [entry] = groupChatItems(state.items, false);
    expect(entry.kind).toBe("assistant_turn");
    if (entry.kind !== "assistant_turn") return;
    expect(entry.subagentIds).toEqual([]);
    const parts = processParts(entry.processSteps as ProcessStep[]);
    expect(parts.map((p) => p.kind)).toEqual(["details"]);
  });

  it("keeps streaming text intact when a concurrent subagent_update arrives mid-sentence", () => {
    let state = createChatState({ harness: "codex" });
    state = reduceChat(state, { kind: "local_user", text: "clean up", images: [] }, 100);
    state = reduceChat(state, {
      kind: "acp_update",
      update: { sessionUpdate: "agent_message_chunk", itemId: "msg-1", content: { type: "text", text: "保留历史不" } },
    }, 150);
    state = reduceChat(state, {
      kind: "acp_update",
      update: {
        sessionUpdate: "subagent_update",
        eventId: "ev-done",
        subagentId: "sub-1",
        action: "completed",
        status: "completed",
        name: "Worker",
        timestampMs: 200,
      },
    }, 200);
    state = reduceChat(state, {
      kind: "acp_update",
      update: { sessionUpdate: "agent_message_chunk", itemId: "msg-1", content: { type: "text", text: "动。" } },
    }, 220);
    state = reduceChat(state, {
      kind: "acp_update",
      update: { sessionUpdate: "agent_message_done", itemId: "msg-1" },
    }, 240);

    const assistant = state.items.find((i) => i.kind === "assistant");
    expect(assistant?.kind).toBe("assistant");
    if (assistant?.kind === "assistant") {
      expect(assistant.blocks).toMatchObject([
        { kind: "subagent", subagentId: "sub-1", action: "completed", name: "Worker" },
        { kind: "text", text: "保留历史不动。", itemId: "msg-1", done: true },
      ]);
    }
    const turns = groupChatItems(state.items, true).filter((e) => e.kind === "assistant_turn");
    expect(turns).toHaveLength(1);
    expect(turns[0].finalTextBlocks.map((s) => s.block.text)).toEqual(["保留历史不动。"]);
    expect(processParts(turns[0].processSteps).map((p) => p.kind)).toEqual(["subagent_group"]);
  });

  it("preserves chronological order when a message finishes before a subagent event", () => {
    let state = createChatState({ harness: "codex" });
    state = reduceChat(state, { kind: "local_user", text: "audit", images: [] }, 100);
    state = reduceChat(state, {
      kind: "acp_update",
      update: { sessionUpdate: "agent_message_chunk", itemId: "msg-1", content: { type: "text", text: "先派助手排查。" } },
    }, 120);
    state = reduceChat(state, {
      kind: "acp_update",
      update: { sessionUpdate: "agent_message_done", itemId: "msg-1" },
    }, 130);
    state = reduceChat(state, {
      kind: "acp_update",
      update: {
        sessionUpdate: "subagent_update",
        eventId: "ev-start",
        subagentId: "sub-1",
        action: "started",
        status: "running",
        name: "Worker",
        timestampMs: 140,
      },
    }, 140);
    state = reduceChat(state, {
      kind: "acp_update",
      update: { sessionUpdate: "agent_message_chunk", itemId: "msg-2", content: { type: "text", text: "排查完成。" } },
    }, 200);

    const assistant = state.items.find((i) => i.kind === "assistant");
    expect(assistant?.kind).toBe("assistant");
    if (assistant?.kind === "assistant") {
      expect(assistant.blocks).toMatchObject([
        { kind: "text", text: "先派助手排查。", itemId: "msg-1", done: true },
        { kind: "subagent", subagentId: "sub-1", action: "started", name: "Worker" },
        { kind: "text", text: "排查完成。", itemId: "msg-2" },
      ]);
    }
  });

  it("keeps replay order and does not split active thinking on concurrent subagent_update", () => {
    let live = createChatState({ harness: "plugin.demo" as ChatStateHarness });
    live = reduceChat(live, { kind: "local_user", text: "check", images: [] }, 100);
    live = reduceChat(live, {
      kind: "acp_update",
      update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "先分析" } },
    }, 110);
    live = reduceChat(live, {
      kind: "acp_update",
      update: {
        sessionUpdate: "subagent_update",
        eventId: "ev-1",
        subagentId: "worker-1",
        action: "completed",
        status: "completed",
        name: "Worker",
      },
    }, 120);
    live = reduceChat(live, {
      kind: "acp_update",
      update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "再修改" } },
    }, 130);
    const liveAssistant = live.items.find((i) => i.kind === "assistant");
    expect(liveAssistant?.kind).toBe("assistant");
    if (liveAssistant?.kind === "assistant") {
      expect(liveAssistant.blocks).toMatchObject([
        { kind: "subagent", subagentId: "worker-1", action: "completed" },
        { kind: "thinking", text: "先分析再修改", done: false },
      ]);
    }

    // Replayed history preserves the exact emitted order (text before subagent).
    let replayed = reduceChat(createChatState({ harness: "codex" }), { kind: "local_acp_replay" }, 100);
    replayed = reduceChat(replayed, {
      kind: "acp_update",
      update: { sessionUpdate: "agent_message_chunk", itemId: "m1", content: { type: "text", text: "intro" } },
    }, 110);
    replayed = reduceChat(replayed, {
      kind: "acp_update",
      update: { sessionUpdate: "subagent_update", eventId: "e1", subagentId: "sub-1", action: "started", name: "Worker" },
    }, 120);
    replayed = reduceChat(replayed, {
      kind: "acp_update",
      update: { sessionUpdate: "agent_message_chunk", itemId: "m2", content: { type: "text", text: "done" } },
    }, 130);
    replayed = reduceChat(replayed, {
      kind: "acp_ready",
      sessionId: "s1",
      loaded: true,
      agentName: null,
      agentVersion: null,
      configOptions: [],
      supportsImages: true,
    }, 140);
    const repAssistant = replayed.items.find((i) => i.kind === "assistant");
    expect(repAssistant?.kind).toBe("assistant");
    if (repAssistant?.kind === "assistant") {
      expect(repAssistant.blocks).toMatchObject([
        { kind: "text", text: "intro", done: true },
        { kind: "subagent", subagentId: "sub-1", action: "started" },
        { kind: "text", text: "done", done: true },
      ]);
    }
  });

  it("merges late chunks with the same itemId back into their original text block", () => {
    let state = createChatState({ harness: "codex" });
    state = reduceChat(state, { kind: "local_user", text: "run", images: [] }, 100);
    state = reduceChat(state, {
      kind: "acp_update",
      update: { sessionUpdate: "agent_message_chunk", itemId: "msg-1", content: { type: "text", text: "前半" } },
    }, 110);
    state = reduceChat(state, {
      kind: "acp_update",
      update: { sessionUpdate: "tool_call", toolCallId: "t1", name: "Bash", status: "in_progress", rawInput: { command: "ls" } },
    }, 120);
    state = reduceChat(state, {
      kind: "acp_update",
      update: { sessionUpdate: "agent_message_chunk", itemId: "msg-1", content: { type: "text", text: "后半" } },
    }, 130);

    const assistant = state.items.find((i) => i.kind === "assistant");
    expect(assistant?.kind).toBe("assistant");
    if (assistant?.kind === "assistant") {
      expect(assistant.blocks).toMatchObject([
        { kind: "text", text: "前半后半", itemId: "msg-1" },
        { kind: "tool", id: "t1" },
      ]);
    }
  });
});

type ChatStateHarness = Parameters<typeof createChatState>[0] extends { harness?: infer H } | undefined ? NonNullable<H> : never;

describe("Claude live subagent reducer", () => {
  it("populates subagents[id].liveItems for child stream, assistant, and tool_result while preserving subagentLog", () => {
    let state = createChatState({ harness: "claude" });
    state = reduceChat(state, { kind: "local_user", text: "analyze", images: [] }, 100);
    state = reduceChat(state, {
      kind: "cli",
      value: {
        type: "assistant",
        message: {
          id: "m1",
          content: [{
            type: "tool_use",
            id: "toolu_agent",
            name: "Agent",
            input: { name: "Explorer", subagent_type: "Explore", prompt: "Read README" },
          }],
        },
      },
    }, 150);

    expect(state.subagents?.["toolu_agent"]?.liveItems).toMatchObject([
      { kind: "user", text: "Read README" },
    ]);

    state = reduceChat(state, {
      kind: "cli",
      value: {
        type: "assistant",
        parent_tool_use_id: "toolu_agent",
        message: {
          id: "sub_m1",
          content: [{ type: "tool_use", id: "sub_t1", name: "Read", input: { file_path: "README.md" } }],
        },
      },
    }, 200);

    state = reduceChat(state, {
      kind: "cli",
      value: {
        type: "user",
        parent_tool_use_id: "toolu_agent",
        isSidechain: true,
        message: {
          content: [{ type: "tool_result", tool_use_id: "sub_t1", content: "README body", is_error: false }],
        },
      },
    }, 250);

    state = reduceChat(state, {
      kind: "cli",
      value: {
        type: "user",
        toolUseResult: { agentId: "agent-xyz99", status: "completed" },
        message: {
          content: [{ type: "tool_result", tool_use_id: "toolu_agent", content: "Summary from explorer", is_error: false }],
        },
      },
    }, 300);

    const parentTool = state.items[1]?.kind === "assistant" ? state.items[1].blocks[0] : null;
    expect(parentTool).toMatchObject({ kind: "tool", childCount: 1 });

    const sub = state.subagents?.["toolu_agent"];
    expect(sub).toMatchObject({
      sessionId: "xyz99",
      status: "completed",
      summary: "Summary from explorer",
      inspectable: true,
    });
    expect(sub?.liveItems?.[1]).toMatchObject({
      kind: "assistant",
      blocks: [{ kind: "tool", name: "Read", status: "done", result: { text: "README body" } }],
    });
  });
});

describe("turn-groups and UI SSR rendering", () => {
  it("separates consecutive subagent steps into subagent_group outside details", () => {
    const blocks: Block[] = [
      { kind: "tool", id: "r1", name: "Read", input: { file_path: "a.ts" }, inputJson: "", status: "done", childCount: 0 },
      { kind: "subagent", id: "e1", subagentId: "sub-1", action: "started", name: "Backend" },
      { kind: "subagent", id: "e2", subagentId: "sub-1", action: "completed", name: "Backend" },
      { kind: "tool", id: "r2", name: "Read", input: { file_path: "b.ts" }, inputJson: "", status: "done", childCount: 0 },
    ];
    const [entry] = groupChatItems([
      { kind: "assistant", id: "a1", messageId: "m1", blocks, streamed: false },
      { kind: "turn_end", id: "te1", durationMs: 2000, costUsd: 0, inputTokens: 0, cacheTokens: 0, outputTokens: 0, isError: false },
    ], false);
    expect(entry.kind).toBe("assistant_turn");
    if (entry.kind !== "assistant_turn") return;
    expect(entry.subagentIds).toEqual(["sub-1"]);

    const parts = processParts(entry.processSteps as ProcessStep[]);
    expect(parts.map((p) => p.kind)).toEqual(["details", "subagent_group", "details"]);
  });

  it("keeps peer messages in tool rows and lifecycle events in their own activity cards", () => {
    const childUpdate = { sessionUpdate: "subagent_update", subagentId: "helper", name: "Helper" };
    const peerMessage = {
      sessionUpdate: "tool_call_update",
      toolCallId: "message-1",
      name: "send_message",
      kind: "other",
      status: "completed",
      title: "向 reviewer 发送消息",
      rawInput: { agentPath: "/root/reviewer" },
    };
    const { items, subagents } = replayAcpUpdates("codex", [
      { ...childUpdate, eventId: "started", action: "started" },
      peerMessage,
      { ...childUpdate, eventId: "interacted", action: "interacted", detail: "check the result" },
      { ...childUpdate, action: "status", status: "completed" },
      { ...peerMessage, toolCallId: "message-2" },
    ]);
    expect(Object.keys(subagents ?? {})).toEqual(["helper"]);
    const [entry] = groupChatItems(items, true);
    if (entry?.kind !== "assistant_turn") throw new Error("Expected an assistant turn");
    expect(processParts(entry.processSteps).map(({ kind }) => kind)).toEqual([
      "subagent_group", "details", "subagent_group", "details",
    ]);

    const html = renderToStaticMarkup(createElement(ProcessTimeline, {
      steps: entry.processSteps,
      live: true,
      tabId: "tab-1",
      subagents,
    }));
    expect(html).toContain("向 reviewer 发送消息");
    expect(html).not.toContain("Helper 开始工作");
    expect(html).not.toContain("Helper 已完成");
    expect(html).toContain("追问 1 次");
    expect(html.match(/check the result/g)).toHaveLength(1);
  });

  it("renders SubagentActivityCard and SubagentsPane cleanly in SSR", () => {
    const cardHtml = renderToStaticMarkup(
      createElement(SubagentActivityCard, {
        subagentId: "sub-1",
        tabId: "tab-1",
        record: {
          id: "sub-1",
          sessionId: "sub-1",
          name: "Backend",
          status: "completed",
          summary: "Registry state synchronization verified.",
          inspectable: true,
          events: [
            { id: "e1", kind: "started" },
            { id: "e2", kind: "interacted", detail: "check registry" },
            { id: "e3", kind: "completed" },
          ],
        },
      }),
    );
    expect(cardHtml).toContain("Backend");
    expect(cardHtml).not.toContain("Backend 开始工作");
    expect(cardHtml).not.toContain("Backend 已完成");
    expect(cardHtml).toContain("追问 1 次");
    expect(cardHtml).toContain("check registry");
    expect(cardHtml).toContain("Registry state synchronization verified.");
    expect(cardHtml).toContain("查看会话");

    const waitingHtml = renderToStaticMarkup(
      createElement(SubagentActivityCard, {
        subagentId: "sub-waiting",
        tabId: "tab-1",
        record: {
          id: "sub-waiting",
          name: "Tester",
          status: "waiting",
          inspectable: false,
          events: [{ id: "e1", kind: "started" }],
        },
      }),
    );
    expect(waitingHtml).toContain("等待消息");
    expect(waitingHtml).not.toContain("Tester 已完成");

    const baseTab = {
      id: "tab-1",
      harness: "codex",
      acpConfig: {},
      cwd: "/example/repo",
      projectName: "repo",
      title: "Test",
      mode: "default",
      model: null,
      effort: null,
      queuedPrompts: [],
      injectedPrompts: [],
      startingPrompt: null,
      live: true,
      lastActiveAt: 1000,
      draft: "",
      segments: [],
      attachments: [],
      images: [],
      unread: false,
      lastError: false,
      chat: createChatState({ harness: "codex", sessionId: "main-1" }),
    } as unknown as TabState;

    const emptyListHtml = renderToStaticMarkup(
      createElement(SubagentsPane, {
        tab: baseTab,
        selectedSubagentId: null,
        onSelectSubagent: () => {},
      }),
    );
    expect(emptyListHtml).toContain("活跃 · 0");
    expect(emptyListHtml).toContain("没有已开启的子代理");

    const populatedTab = {
      ...baseTab,
      chat: {
        ...baseTab.chat,
        subagents: {
          "sub-1": {
            id: "sub-1",
            sessionId: "sub-1",
            name: "Backend",
            model: "gpt-6.2-sol",
            effort: "high",
            status: "completed" as const,
            inspectable: true,
            createdAtMs: 1000,
            updatedAtMs: 124_000,
            prompt: "Run checks",
            events: [{ id: "e1", kind: "started" as const }],
            liveItems: [
              { kind: "user" as const, id: "u1", text: "Run checks", images: [] },
              { kind: "assistant" as const, id: "a1", messageId: "m1", blocks: [{ kind: "text" as const, text: "All checks green." }], streamed: false },
            ],
          },
        },
      },
    } as unknown as TabState;

    const listHtml = renderToStaticMarkup(
      createElement(SubagentsPane, {
        tab: populatedTab,
        selectedSubagentId: null,
        onSelectSubagent: () => {},
      }),
    );
    expect(listHtml).toContain("已结束 · 1");
    expect(listHtml).toContain("Backend");

    const detailHtml = renderToStaticMarkup(
      createElement(SubagentsPane, {
        tab: populatedTab,
        selectedSubagentId: "sub-1",
        onSelectSubagent: () => {},
      }),
    );
    expect(detailHtml).toContain("返回子智能体列表");
    expect(detailHtml).toContain("Backend");
    expect(detailHtml).toContain("GPT-6.2 Sol · 高");
    expect(detailHtml).toContain("用时 2m 3s");
    expect(detailHtml).toContain("All checks green.");
  });

  it("computes live elapsed duration while running and preserves multi-turn accuracy", () => {
    // First turn running: advances live from createdAtMs even when updatedAtMs is <1s after createdAtMs.
    const singleRunning = computeSubagentDurationMs({
      isRunning: true,
      nowMs: 1_036_400,
      record: {
        createdAtMs: 1_000_000,
        updatedAtMs: 1_000_300,
        events: [{ id: "e1", kind: "started", timestampMs: 1_000_000 }],
      },
    });
    expect(singleRunning).toBe(36_400);
    expect(formatSubagentDuration(singleRunning)).toBe("36s");

    // Multi-turn running with activeStartedAtMs excludes idle wait time between turns.
    const multiRunning = computeSubagentDurationMs({
      isRunning: true,
      nowMs: 1_205_000,
      loadedDurationMs: 20_000,
      activeStartedAtMs: 1_200_000,
      record: {
        createdAtMs: 1_000_000,
        updatedAtMs: 1_020_000,
        events: [{ id: "e1", kind: "started", timestampMs: 1_000_000 }],
      },
    });
    expect(multiRunning).toBe(25_000);

    // Multi-turn running without activeStartedAtMs falls back to latest interacted event, not initial started.
    const multiInteracted = computeSubagentDurationMs({
      isRunning: true,
      nowMs: 1_208_000,
      loadedDurationMs: 20_000,
      record: {
        createdAtMs: 1_000_000,
        updatedAtMs: 1_200_000,
        events: [
          { id: "e1", kind: "started", timestampMs: 1_000_000 },
          { id: "e2", kind: "interacted", timestampMs: 1_200_000 },
        ],
      },
    });
    expect(multiInteracted).toBe(28_000);

    // When completed turns exist without activeStartedAtMs or interacted event, never double-count initial started.
    const multiNoActiveStart = computeSubagentDurationMs({
      isRunning: true,
      nowMs: 1_208_000,
      loadedDurationMs: 20_000,
      record: {
        createdAtMs: 1_000_000,
        updatedAtMs: 1_020_000,
        events: [{ id: "e1", kind: "started", timestampMs: 1_000_000 }],
      },
    });
    expect(multiNoActiveStart).toBe(20_000);

    // Waiting or completed subagents stay static and do not advance with nowMs.
    const waitingDuration = computeSubagentDurationMs({
      isRunning: false,
      nowMs: 1_500_000,
      loadedDurationMs: 20_000,
      activeStartedAtMs: 1_200_000,
      record: {
        createdAtMs: 1_000_000,
        updatedAtMs: 1_020_000,
        events: [{ id: "e1", kind: "started", timestampMs: 1_000_000 }],
      },
    });
    expect(waitingDuration).toBe(20_000);
  });

  it("keeps async Antigravity invoke_subagent running, renders latestActivity, and preserves identity on unchanged sync", () => {
    let state = createChatState({ harness: "antigravity" });
    state = reduceChat(state, {
      kind: "acp_update",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "agy-async-1",
        name: "invoke_subagent",
        status: "in_progress",
        rawInput: { TypeName: "self", Role: "Backend Engineer", Prompt: "Audit parser" },
      },
    }, 100);
    state = reduceChat(state, {
      kind: "acp_update",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "agy-async-1",
        status: "completed",
        rawOutput: "Created At: 2026-12-24T06:00:00Z\nCompleted At: 2026-12-24T06:00:01Z\nCreated the following subagent:\n{\n  \"conversationId\": \"child-uuid-1\"\n}",
      },
    }, 200);

    expect(state.subagents?.["agy-async-1"]).toMatchObject({
      sessionId: "child-uuid-1",
      name: "Backend Engineer",
      status: "running",
      inspectable: true,
    });
    expect(state.subagents?.["agy-async-1"].summary).toBeUndefined();
    expect(state.subagents?.["agy-async-1"].events.map((e) => e.kind)).toEqual(["started"]);

    const syncSummary = {
      id: "child-uuid-1",
      sessionId: "child-uuid-1",
      name: "Backend Engineer",
      role: "self",
      model: "gemini-4-neon-xhigh",
      status: "running" as const,
      createdAtMs: 100,
      updatedAtMs: 300,
      latestActivity: "读取 parser.rs",
      inspectable: true,
    };
    const synced = reduceChat(state, { kind: "local_subagents_sync", summaries: [syncSummary] }, 300);
    expect(synced.subagents?.["agy-async-1"]).toMatchObject({
      status: "running",
      model: "gemini-4-neon-xhigh",
      latestActivity: "读取 parser.rs",
    });

    // Identical sync returns the exact same ChatState and subagents reference (no redundant re-renders).
    const syncedAgain = reduceChat(synced, { kind: "local_subagents_sync", summaries: [syncSummary] }, 400);
    expect(syncedAgain).toBe(synced);
    expect(syncedAgain.subagents).toBe(synced.subagents);

    // Card displays the live latestActivity snippet and formatted model while running.
    const cardHtml = renderToStaticMarkup(
      createElement(SubagentActivityCard, {
        subagentId: "agy-async-1",
        record: synced.subagents?.["agy-async-1"],
        tabId: "tab-1",
      }),
    );
    expect(cardHtml).toContain("Backend Engineer");
    expect(cardHtml).toContain("Gemini 4 Neon · 超高");
    expect(cardHtml).toContain("读取 parser.rs");

    // Once backend reports completed, status settles cleanly.
    const finished = reduceChat(
      synced,
      { kind: "local_subagents_sync", summaries: [{ ...syncSummary, status: "completed", updatedAtMs: 500 }] },
      500,
    );
    expect(finished.subagents?.["agy-async-1"]?.status).toBe("completed");
  });

  it("deduplicates Antigravity invoke_subagent against early local discovery, replays async launches as completed, and renders model in list", () => {
    expect(formatSubagentModelEffort("gemini-4-neon-xhigh")).toBe("Gemini 4 Neon · 超高");
    expect(formatSubagentModelEffort("gemini-pro-orchestrator-neon")).toBe("Orchestrator (Neon)");
    expect(formatSubagentModelEffort("inherit")).toBe("");

    // Scenario A: local_subagents_sync discovers child UUID before invoke_subagent returns conversationId.
    let state = createChatState({ harness: "antigravity" });
    state = reduceChat(state, {
      kind: "acp_update",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call-1",
        name: "invoke_subagent",
        status: "in_progress",
        rawInput: { TypeName: "research", Role: "Preview & Files Auditor", Model: "inherit", Prompt: "Audit file preview security in full detail" },
      },
    }, 100);
    // Simulate early discovery before conversationId arrives on tool_call_update.
    state = reduceChat(state, {
      kind: "local_subagents_sync",
      summaries: [{
        id: "uuid-child-1",
        sessionId: "uuid-child-1",
        name: "Preview & Files Auditor",
        role: "research",
        model: "gemini-4-neon-xhigh",
        status: "running",
        prompt: "Audit file preview security in full detail",
        latestActivity: "读取 preview.rs",
        inspectable: true,
      }],
    }, 150);
    expect(Object.keys(state.subagents ?? {})).toEqual(["call-1"]);
    expect(state.subagents?.["call-1"]).toMatchObject({
      sessionId: "uuid-child-1",
      model: "gemini-4-neon-xhigh",
      status: "running",
    });

    // Even if an orphan entry keyed by child UUID already existed, tool_call_update collapses it.
    let dupState = createChatState({
      harness: "antigravity",
      subagents: {
        "uuid-child-2": {
          id: "uuid-child-2",
          sessionId: "uuid-child-2",
          name: "research",
          role: "research",
          model: "gemini-4-carbon-high",
          status: "running",
          inspectable: true,
          events: [],
        },
      },
    });
    dupState = reduceChat(dupState, {
      kind: "acp_update",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call-2",
        name: "invoke_subagent",
        status: "in_progress",
        rawInput: { TypeName: "research", Role: "Git History Auditor", Prompt: "Audit git history" },
      },
    }, 100);
    dupState = reduceChat(dupState, {
      kind: "acp_update",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-2",
        status: "completed",
        rawOutput: { output: "Created the following subagent:\n{\"conversationId\":  \"uuid-child-2\"}" },
      },
    }, 200);
    expect(Object.keys(dupState.subagents ?? {})).toEqual(["call-2"]);
    expect(dupState.subagents?.["call-2"]).toMatchObject({
      sessionId: "uuid-child-2",
      name: "Git History Auditor",
      model: "gemini-4-carbon-high",
      status: "running",
    });

    // Scenario B: replay of async invoke_subagent settles as completed (not interrupted) and deduplicates on acp_ready.
    let replaying = createChatState({
      harness: "antigravity",
      subagents: {
        "uuid-child-3": {
          id: "uuid-child-3",
          sessionId: "uuid-child-3",
          name: "Terminal Links Auditor",
          role: "research",
          model: "gemini-4-neon-xhigh",
          status: "completed",
          inspectable: true,
          events: [],
        },
      },
    });
    replaying = reduceChat(replaying, { kind: "local_acp_replay" }, 100);
    replaying = reduceChat(replaying, {
      kind: "acp_update",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call-3",
        name: "invoke_subagent",
        status: "in_progress",
        rawInput: { TypeName: "research", Role: "Terminal Links Auditor", Prompt: "Audit terminal links" },
      },
    }, 110);
    replaying = reduceChat(replaying, {
      kind: "acp_update",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-3",
        status: "completed",
        rawOutput: "Created the following subagent:\n{\"conversationId\":\"uuid-child-3\"}",
      },
    }, 120);
    replaying = reduceChat(replaying, {
      kind: "acp_ready",
      sessionId: "main-1",
      loaded: true,
      agentName: null,
      agentVersion: null,
      configOptions: [],
      supportsImages: true,
    }, 130);
    expect(Object.keys(replaying.subagents ?? {})).toEqual(["call-3"]);
    expect(replaying.subagents?.["call-3"]).toMatchObject({
      sessionId: "uuid-child-3",
      name: "Terminal Links Auditor",
      model: "gemini-4-neon-xhigh",
      status: "completed",
    });

    // SubagentsPane list view visibly renders formatted model for both active and finished subagents.
    const listTab = {
      id: "tab-agy",
      harness: "antigravity",
      acpConfig: {},
      cwd: "/example/repo",
      projectName: "repo",
      title: "Audit",
      mode: "default",
      model: null,
      effort: null,
      queuedPrompts: [],
      injectedPrompts: [],
      startingPrompt: null,
      live: true,
      lastActiveAt: 1000,
      draft: "",
      segments: [],
      attachments: [],
      images: [],
      unread: false,
      lastError: false,
      chat: {
        ...createChatState({ harness: "antigravity", sessionId: "main-1" }),
        subagents: {
          "call-1": state.subagents!["call-1"],
          "call-3": replaying.subagents!["call-3"],
        },
      },
    } as unknown as TabState;
    const listHtml = renderToStaticMarkup(
      createElement(SubagentsPane, {
        tab: listTab,
        selectedSubagentId: null,
        onSelectSubagent: () => {},
      }),
    );
    expect(listHtml).toContain("Gemini 4 Neon · 超高");
    expect(listHtml).toContain("Preview &amp; Files Auditor");
    expect(listHtml).toContain("Terminal Links Auditor");
  });

  it("keeps retrying Antigravity subagents in the active section and recovers from stale failed state", () => {
    const staleFailed = createChatState({
      harness: "antigravity",
      sessionId: "main-1",
      subagents: {
        "call-retry": {
          id: "call-retry",
          sessionId: "child-retry-1",
          toolUseId: "call-retry",
          name: "Rust Backend Engineer",
          model: "gemini-4-neon-xhigh",
          status: "failed",
          updatedAtMs: 1000,
          inspectable: true,
          events: [{ id: "call-retry:started", kind: "started", timestampMs: 500 }],
        },
      },
    });

    const recovered = reduceChat(
      staleFailed,
      {
        kind: "local_subagents_sync",
        summaries: [
          {
            id: "child-retry-1",
            sessionId: "child-retry-1",
            name: "Rust Backend Engineer",
            role: "self",
            model: "gemini-4-neon-xhigh",
            status: "running",
            updatedAtMs: 900,
            latestActivity: "重试中…",
            inspectable: true,
          },
        ],
      },
      1200,
    );

    expect(recovered.subagents?.["call-retry"]).toMatchObject({
      status: "running",
      latestActivity: "重试中…",
    });

    const tab = {
      id: "tab-retry",
      harness: "antigravity",
      acpConfig: {},
      cwd: "/example/repo",
      projectName: "repo",
      title: "Retry",
      mode: "default",
      model: null,
      effort: null,
      queuedPrompts: [],
      injectedPrompts: [],
      startingPrompt: null,
      live: true,
      lastActiveAt: 1200,
      draft: "",
      segments: [],
      attachments: [],
      images: [],
      unread: false,
      lastError: false,
      chat: recovered,
    } as unknown as TabState;

    const listHtml = renderToStaticMarkup(
      createElement(SubagentsPane, {
        tab,
        selectedSubagentId: null,
        onSelectSubagent: () => {},
      }),
    );
    expect(listHtml).toContain("活跃 · 1");
    expect(listHtml).not.toContain("已结束 ·");
    expect(listHtml).toContain("重试中…");

    const cardHtml = renderToStaticMarkup(
      createElement(SubagentActivityCard, {
        subagentId: "call-retry",
        record: recovered.subagents?.["call-retry"],
        tabId: "tab-retry",
      }),
    );
    expect(cardHtml).toContain("工作中…");
    expect(cardHtml).toContain("重试中…");
    expect(cardHtml).not.toContain("执行失败");
  });

  it("clusters parallel internal subagents with fork/merge rail, stops before prose, and leaves external subagents untouched", () => {
    const { items, subagents } = replayAcpUpdates("codex", [
      { sessionUpdate: "subagent_update", eventId: "s1", subagentId: "sched", name: "scheduler", action: "started", status: "running" },
      { sessionUpdate: "subagent_update", eventId: "s2", subagentId: "exec", name: "executor", action: "started", status: "running" },
      { sessionUpdate: "subagent_update", eventId: "i1", subagentId: "exec", name: "executor", action: "interacted", detail: "retry quota" },
      { sessionUpdate: "subagent_update", eventId: "i2", subagentId: "sched", name: "scheduler", action: "interacted", detail: "check queue" },
      { sessionUpdate: "subagent_update", eventId: "f2", subagentId: "exec", name: "executor", action: "failed", status: "failed", detail: "Usage limit hit" },
      { sessionUpdate: "subagent_update", eventId: "c1", subagentId: "sched", name: "scheduler", action: "completed", status: "completed", detail: "Queue verified" },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "阶段性汇报：调度器已验证完成。" } },
      { sessionUpdate: "subagent_update", eventId: "s3", subagentId: "menus", name: "gitmenus", action: "started", status: "running" },
    ]);

    const [entry] = groupChatItems(items, true);
    if (entry?.kind !== "assistant_turn") throw new Error("Expected assistant_turn");
    const coalesced = coalesceTimelineParts(processParts(entry.processSteps), subagents);
    expect(coalesced.map((p) => p.kind)).toEqual([
      "internal_subagent_cluster",
      "text",
      "internal_subagent_cluster",
    ]);
    if (coalesced[0].kind === "internal_subagent_cluster") {
      // Interleaved interactions for sched & exec stay folded into 2 ordered lanes rather than 6 cards.
      expect(coalesced[0].items.map((i) => i.subagentId)).toEqual(["sched", "exec"]);
    }
    if (coalesced[2].kind === "internal_subagent_cluster") {
      expect(coalesced[2].items.map((i) => i.subagentId)).toEqual(["menus"]);
    }

    // Verify external subagents are never absorbed into an internal parallel cluster.
    const mixedParts = coalesceTimelineParts(
      [
        { kind: "subagent_group", subagentId: "sched", start: 0, steps: [] },
        { kind: "subagent_group", subagentId: "external:agy:run-1", start: 1, steps: [] },
        { kind: "subagent_group", subagentId: "exec", start: 2, steps: [] },
      ],
      {
        ...subagents,
        "external:agy:run-1": {
          id: "external:agy:run-1",
          source: "runner",
          harness: "antigravity",
          name: "External AGY",
          status: "running",
          inspectable: true,
          events: [],
        },
      },
    );
    expect(mixedParts.map((p) => p.kind)).toEqual([
      "internal_subagent_cluster",
      "external_subagent",
      "internal_subagent_cluster",
    ]);

    const timelineHtml = renderToStaticMarkup(
      createElement(ProcessTimeline, {
        steps: entry.processSteps,
        live: true,
        tabId: "tab-1",
        subagents,
      }),
    );
    expect(timelineHtml.match(/subagent-cluster-rail/g)).toHaveLength(1);
    expect(timelineHtml).toContain("Usage limit hit");
    expect(timelineHtml).toContain("Queue verified");
    expect(timelineHtml).toContain("阶段性汇报：调度器已验证完成。");
  });

  it("renders Claude subagentLog file chips and recent steps cleanly", () => {
    const toolBlock: Extract<Block, { kind: "tool" }> = {
      kind: "tool",
      id: "task-1",
      name: "Task",
      input: { description: "检查样式与面板", subagent_type: "Explore" },
      inputJson: "",
      status: "running",
      childCount: 2,
      subagentLog: [
        { kind: "tool", toolName: "Grep", text: "Grep · AnimatedHeight" },
        { kind: "tool", toolName: "Read", text: "Read · src/ui/controls.css" },
      ],
    };
    const toolStep: ProcessStep = {
      itemId: "a1",
      isStreamLive: true,
      block: toolBlock,
    };
    const runningHtml = renderToStaticMarkup(
      createElement(SubagentParallelCluster, {
        tabId: "tab-claude",
        items: [
          { subagentId: "task-1", steps: [toolStep] },
          {
            subagentId: "task-2",
            steps: [
              {
                ...toolStep,
                block: {
                  ...toolBlock,
                  id: "task-2",
                  status: "done",
                  result: { text: "面板状态流检查完毕。", isError: false },
                },
              },
            ],
          },
        ],
      }),
    );
    expect(runningHtml).toContain("subagent-cluster-rail");
    expect(runningHtml).toContain("正在读取");
    expect(runningHtml).toContain("src/ui/controls.css");
    expect(runningHtml).toContain("最近动作");
    expect(runningHtml).toContain("面板状态流检查完毕。");
  });

  it("renders SubagentParallelCluster rail out of flow and preserves merge curve coordinates across collapsed and timeline views", () => {
    const completedChat = replayAcpUpdates("codex", [
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "run parallel checks" } },
      { sessionUpdate: "subagent_update", eventId: "s1", subagentId: "alpha", name: "Alpha", action: "started", status: "running" },
      { sessionUpdate: "subagent_update", eventId: "s2", subagentId: "beta", name: "Beta", action: "started", status: "running" },
      { sessionUpdate: "subagent_update", eventId: "c1", subagentId: "alpha", name: "Alpha", action: "completed", status: "completed", detail: "Alpha done" },
      { sessionUpdate: "subagent_update", eventId: "c2", subagentId: "beta", name: "Beta", action: "completed", status: "completed", detail: "Beta done" },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Final summary ready." } },
    ]);

    const assertOutOfFlowRail = (html: string, expectedViewBoxHeight: number, expectedLastMergeY: number) => {
      expect(html).toContain('class="relative min-h-0"');
      const svgMatch = html.match(/<svg[^>]*subagent-cluster-rail[^>]*>/);
      expect(svgMatch).not.toBeNull();
      const svgTag = svgMatch![0];
      expect(svgTag).toContain(`viewBox="0 0 32 ${expectedViewBoxHeight}"`);
      expect(svgTag).toContain('preserveAspectRatio="xMinYMin meet"');
      expect(svgTag).toContain("pointer-events-none absolute inset-0 h-full w-full overflow-visible");
      expect(svgTag).not.toContain('height="100%"');
      expect(svgTag).not.toMatch(/\bwidth="/);
      expect(html).toContain(`<circle cx="5" cy="${expectedLastMergeY}" r="2.3"`);
    };

    // Non-compact cluster: 2 cards -> fallback height 88, bottom lane yEnd=84, mergeY=86.5 (not clamped to 86).
    const expandedClusterHtml = renderToStaticMarkup(
      createElement(SubagentParallelCluster, {
        tabId: "tab-rail",
        subagents: completedChat.subagents,
        items: [
          { subagentId: "alpha", steps: [] },
          { subagentId: "beta", steps: [] },
        ],
      }),
    );
    assertOutOfFlowRail(expandedClusterHtml, 88, 86.5);

    // Compact cluster: 2 cards -> fallback height 76, bottom lane yEnd=72, mergeY=74.5 (not clamped to 74).
    const compactClusterHtml = renderToStaticMarkup(
      createElement(SubagentParallelCluster, {
        tabId: "tab-rail",
        compact: true,
        defaultOpen: false,
        subagents: completedChat.subagents,
        items: [
          { subagentId: "alpha", steps: [] },
          { subagentId: "beta", steps: [] },
        ],
      }),
    );
    assertOutOfFlowRail(compactClusterHtml, 76, 74.5);

    // ProcessTimeline renders the non-compact parallel cluster with the out-of-flow rail.
    const [turn] = groupChatItems(completedChat.items, false).filter((e) => e.kind === "assistant_turn");
    expect(turn).toBeDefined();
    const timelineHtml = renderToStaticMarkup(
      createElement(ProcessTimeline, {
        steps: turn.processSteps,
        live: false,
        tabId: "tab-rail",
        subagents: completedChat.subagents,
      }),
    );
    assertOutOfFlowRail(timelineHtml, 88, 86.5);

    // Collapsed AssistantTurnGroupView inside MessageList renders the compact parallel cluster with out-of-flow rail.
    const completedTab = {
      id: "tab-rail",
      harness: "codex",
      acpConfig: {},
      cwd: "/example/repo",
      projectName: "repo",
      title: "Parallel",
      mode: "default",
      model: null,
      effort: null,
      queuedPrompts: [],
      injectedPrompts: [],
      startingPrompt: null,
      live: true,
      lastActiveAt: 1000,
      draft: "",
      segments: [],
      attachments: [],
      images: [],
      unread: false,
      lastError: false,
      chat: {
        ...completedChat,
        status: "idle",
      },
    } as unknown as TabState;
    const messageListHtml = renderToStaticMarkup(
      createElement(MessageList, { tab: completedTab }),
    );
    assertOutOfFlowRail(messageListHtml, 76, 74.5);
    expect(messageListHtml).toContain("Alpha");
    expect(messageListHtml).toContain("Beta");
    expect(messageListHtml).toContain("Final summary ready.");
  });
});
