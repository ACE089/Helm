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
import { SubagentActivityCard } from "../ui/SubagentActivityCard";
import { SubagentsPane } from "../ui/SubagentsPane";
import { ProcessTimeline } from "../ui/MessageList";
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
    expect(html.match(/Helper 开始工作/g)).toHaveLength(1);
    expect(html.match(/已向 Helper 发送消息/g)).toHaveLength(1);
    expect(html.match(/Helper 已完成/g)).toHaveLength(1);
    expect(html.indexOf("Helper 已完成")).toBeGreaterThan(html.indexOf("check the result"));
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
    expect(cardHtml).toContain("Backend 开始工作");
    expect(cardHtml).toContain("已向 Backend 发送消息");
    expect(cardHtml).toContain("Backend 已完成");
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
});
