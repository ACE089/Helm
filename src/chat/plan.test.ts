import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { replayAcpUpdates } from "./acp-reducer";
import { createChatState, reduceChat } from "./reducer";
import { groupChatItems } from "./turn-groups";
import type { Block, Item } from "./types";
import { TurnPlanCard } from "../ui/TurnPlanCard";

const group = (items: Item[]) => {
  const entry = groupChatItems(items, true).at(-1);
  if (entry?.kind !== "assistant_turn") throw new Error("Expected a turn");
  return entry;
};
const plan = (status: string) => ({ sessionUpdate: "plan", entries: [{ content: "Build", status }] });
const tool = (name: string, rawInput: object, toolCallId = "tool") => ({
  toolCallId, sessionUpdate: "tool_call", name, title: "Run " + name, rawInput, status: "completed",
});
const chunk = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

describe("turn plans", () => {
  it("renders an expanded, connected task timeline with localized progress", () => {
    const markup = renderToStaticMarkup(createElement(TurnPlanCard, {
      live: false,
      plan: {
        description: "## Verification\nKeep the release path clear.",
        steps: [
          { title: "Inspect the workspace layout", status: "completed" },
          { title: "Review the full member transcript", status: "in_progress" },
          { title: "Confirm edge cases", status: "pending" },
        ],
      },
    }));
    expect(markup).toContain('aria-expanded="true"');
    expect(markup).toMatch(/执行计划|Plan/);
    expect(markup).toMatch(/1\/3 (?:步|steps)/);
    expect(markup).toMatch(/已完成|Completed/);
    expect(markup).toMatch(/未完成|Unfinished/);
    expect(markup).toContain("Verification");
    expect(markup).toContain("bg-surface-2/40");
    expect(markup).toContain("absolute bottom-[-7px]");
    expect(markup).toContain("<details");
  });

  it("renders a zero-step plan title once and leaves its description expanded", () => {
    const markup = renderToStaticMarkup(createElement(TurnPlanCard, {
      live: false,
      plan: { description: "A plan without steps.", steps: [] },
    }));
    expect(markup.match(/执行计划|Plan/g)).toHaveLength(1);
    expect(markup).toContain("A plan without steps.");
    expect(markup).not.toContain("<details");
  });

  it("presents the latest agy steps and separate Markdown plan without duplicate tool rows", () => {
    const { items } = replayAcpUpdates("antigravity", [
      tool("exit_plan_mode", { plan: "## Scope" }, "exit"),
      tool("update_steps", { steps: [{ title: "Build", status: "pending" }] }, "start"),
      tool("update_steps", { steps: [{ title: "Build", status: "done" }, { title: "Test", status: "in_progress" }] }),
      chunk("Answer"),
    ]);
    const turn = group(items);
    expect(turn.plan).toEqual({ description: "## Scope", steps: [
      { title: "Build", status: "completed" }, { title: "Test", status: "in_progress" },
    ] });
    expect(turn.processSteps).toEqual([]);
    expect(turn.finalTextBlocks[0].block.text).toBe("Answer");
  });

  it("preserves failed or invalid tools and never treats plugin tool names as plan events", () => {
    const valid = tool("todowrite", { todos: [{ content: "Test", status: "pending" }] });
    const bad = tool("update_steps", { steps: [{}] }, "bad");
    const { items } = replayAcpUpdates("opencode", [{ ...valid, status: "failed" }, bad]);
    expect(group(items).plan).toBeUndefined();
    expect(group(items).processSteps).toHaveLength(2);
    expect(group(replayAcpUpdates("plugin.echo", [valid]).items).plan).toBeUndefined();
    expect(group(replayAcpUpdates("opencode", [valid]).items).plan?.steps[0].title).toBe("Test");
  });

  it("handles title-only ACP tool updates and rolls back a failed snapshot", () => {
    const initial = tool("update_plan", { plan: [{ step: "Start", status: "completed" }] });
    const next = { sessionUpdate: "tool_call", toolCallId: "list", title: "todowrite",
      status: "in_progress", rawInput: { todos: [{ content: "Build", status: "pending" }] } };
    const calls = [initial, next];
    const replay = () => group(replayAcpUpdates("opencode", calls, { settleRunning: false }).items);
    expect(replay().plan?.steps[0].title).toBe("Build");
    const failed = { sessionUpdate: "tool_call_update", toolCallId: "list", status: "failed" };
    const result = group(replayAcpUpdates("opencode", [...calls, failed]).items);
    expect(result.plan?.steps[0].title).toBe("Start");
    expect(result.processSteps[0].block).toMatchObject({ status: "error" });
  });

  it("does not split streamed Markdown and isolates snapshots by turn and child session", () => {
    let state = createChatState({ harness: "plugin.echo" });
    const send = (update: object) => {
      state = reduceChat(state, { kind: "acp_update", update }, 100);
    };
    send(chunk("**hi"));
    send(plan("pending"));
    send(plan("in_progress"));
    send(plan("invalid"));
    send(chunk("**"));
    send({ sessionUpdate: "subagent_session_update", subagentId: "s", innerUpdate: plan("completed") });
    expect(group(state.subagents!.s.liveItems!).plan?.steps[0].status).toBe("completed");
    const turn = group(state.items);
    expect(turn.plan?.steps[0].status).toBe("in_progress");
    expect(turn.finalTextBlocks).toHaveLength(1);
    expect(turn.finalTextBlocks[0].block.text).toBe("**hi**");
    state = reduceChat(state, { kind: "acp_turn_end", stopReason: "cancelled", usage: null }, 200);
    state = reduceChat(state, { kind: "local_user", text: "again", images: [] }, 300);
    send(chunk("next"));
    expect(group(state.items).plan).toBeUndefined();
    send(plan("pending"));
    send({ sessionUpdate: "plan", entries: [] });
    expect(group(state.items).plan).toBeUndefined();
    expect(groupChatItems(state.items, true)[0]).toMatchObject({ plan: turn.plan, isInterrupted: true });
  });

  it("tracks Claude tasks by returned id and supports TodoWrite", () => {
    const call = (name: string, input: Record<string, unknown>, text = ""): Block => ({
      kind: "tool", id: name, status: "done", childCount: 0, name, input, inputJson: "", result: { text, isError: false },
    });
    const turn = (...blocks: Block[]) => group([{ kind: "assistant", id: "1", messageId: "1", streamed: false, blocks }]);
    const create = call("TaskCreate", { subject: "Review" }, "Task #42 created successfully: Review");
    expect(turn(create, call("TaskUpdate", { taskId: "42", status: "completed" })).plan?.steps)
      .toEqual([{ title: "Review", status: "completed" }]);
    expect(turn(create, call("TaskUpdate", { taskId: "42", status: "deleted" })).plan).toBeUndefined();
    expect(turn(call("TodoWrite", { todos: [{ content: "Deploy", status: "in_progress" }] })).plan?.steps)
      .toEqual([{ title: "Deploy", status: "in_progress" }]);
  });
});
