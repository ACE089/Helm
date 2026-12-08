import { describe, expect, it } from "vitest";
import { groupChatItems } from "./turn-groups";
import type { Block, Item } from "./types";

function makeTool(id: string, name = "Read"): Extract<Block, { kind: "tool" }> {
  return {
    kind: "tool",
    id,
    name,
    input: { file_path: "/tmp/a.ts" },
    inputJson: "",
    status: "done",
    childCount: 0,
  };
}

function makeThinking(text: string, durationMs?: number): Extract<Block, { kind: "thinking" }> {
  return {
    kind: "thinking",
    text,
    done: true,
    startedAt: 1000,
    durationMs,
  };
}

function makeAssistant(id: string, blocks: Block[], streamed = false): Extract<Item, { kind: "assistant" }> {
  return {
    kind: "assistant",
    id,
    messageId: `msg-${id}`,
    blocks,
    streamed,
    timestamp: 2000,
  };
}

function makeTurnEnd(id: string, isError = false): Extract<Item, { kind: "turn_end" }> {
  return {
    kind: "turn_end",
    id,
    durationMs: 12500,
    costUsd: 0.01,
    inputTokens: 100,
    cacheTokens: 200,
    outputTokens: 50,
    isError,
    text: isError ? "boom" : undefined,
  };
}

describe("groupChatItems", () => {
  it("merges multi-step assistant turn into one group with processSteps and finalTextBlocks", () => {
    const items: Item[] = [
      { kind: "user", id: "u1", text: "Check skills", images: [] },
      makeAssistant("a1", [
        makeThinking("first thought", 1200),
        { kind: "text", text: "我先看看这些文件..." },
        makeTool("t1", "Bash"),
        makeTool("t2", "Read"),
        makeTool("t3", "Grep"),
      ]),
      makeAssistant("a2", [
        makeThinking("second thought", 2400),
        { kind: "text", text: "再来检查配置..." },
        makeTool("t4", "Read"),
        makeTool("t5", "Glob"),
      ]),
      makeAssistant("a3", [{ kind: "text", text: "最终结论如下。" }]),
      makeTurnEnd("te1"),
    ];

    const grouped = groupChatItems(items, false);
    expect(grouped).toHaveLength(2);
    expect(grouped[0].kind).toBe("user");

    const turn = grouped[1];
    expect(turn.kind).toBe("assistant_turn");
    if (turn.kind !== "assistant_turn") return;

    expect(turn.id).toBe("a1");
    expect(turn.assistants.map((a) => a.id)).toEqual(["a1", "a2", "a3"]);
    expect(turn.turnEnd?.id).toBe("te1");
    expect(turn.toolCount).toBe(5);
    expect(turn.thinkingDurationMs).toBe(3600);
    expect(turn.isLive).toBe(false);
    expect(turn.lastAssistant?.id).toBe("a3");
    expect(turn.processSteps).toHaveLength(9);
    expect(turn.finalTextBlocks).toHaveLength(1);
    expect(turn.finalTextBlocks[0].block.text).toBe("最终结论如下。");
  });

  it("places pure text assistant reply solely in finalTextBlocks", () => {
    const items: Item[] = [
      { kind: "user", id: "u1", text: "Hello", images: [] },
      makeAssistant("a1", [{ kind: "text", text: "你好！" }]),
      makeTurnEnd("te1"),
    ];

    const grouped = groupChatItems(items, false);
    expect(grouped).toHaveLength(2);
    const turn = grouped[1];
    expect(turn.kind).toBe("assistant_turn");
    if (turn.kind !== "assistant_turn") return;

    expect(turn.processSteps).toEqual([]);
    expect(turn.finalTextBlocks).toHaveLength(1);
    expect(turn.finalTextBlocks[0].block.text).toBe("你好！");
    expect(turn.toolCount).toBe(0);
  });

  it("places tool-only turn completely in processSteps with empty finalTextBlocks", () => {
    const items: Item[] = [
      { kind: "user", id: "u1", text: "Run script", images: [] },
      makeAssistant("a1", [{ kind: "text", text: "执行中" }, makeTool("t1", "Bash")]),
      makeTurnEnd("te1"),
    ];

    const grouped = groupChatItems(items, false);
    const turn = grouped[1];
    expect(turn.kind).toBe("assistant_turn");
    if (turn.kind !== "assistant_turn") return;

    expect(turn.processSteps).toHaveLength(2);
    expect(turn.finalTextBlocks).toEqual([]);
    expect(turn.toolCount).toBe(1);
  });

  it("separates multiple user turns and breaks assistant groups on notices", () => {
    const items: Item[] = [
      { kind: "user", id: "u1", text: "Turn 1", images: [] },
      makeAssistant("a1", [{ kind: "text", text: "Reply 1" }]),
      makeTurnEnd("te1"),
      { kind: "notice", id: "n1", level: "info", text: "上下文已压缩", divider: true },
      { kind: "user", id: "u2", text: "Turn 2", images: [] },
      makeAssistant("a2", [{ kind: "text", text: "Reply 2" }]),
    ];

    const grouped = groupChatItems(items, false);
    expect(grouped.map((g) => g.kind)).toEqual([
      "user",
      "assistant_turn",
      "notice",
      "user",
      "assistant_turn",
    ]);
  });

  it("sets isLive only on the trailing open turn when liveRunning is true", () => {
    const items: Item[] = [
      { kind: "user", id: "u1", text: "First", images: [] },
      makeAssistant("a1", [{ kind: "text", text: "Done" }]),
      makeTurnEnd("te1"),
      { kind: "user", id: "u2", text: "Second", images: [] },
      makeAssistant("a2", [makeThinking("thinking..."), { kind: "text", text: "streaming..." }], true),
    ];

    const grouped = groupChatItems(items, true);
    expect(grouped).toHaveLength(4);
    const firstTurn = grouped[1];
    const secondTurn = grouped[3];
    if (firstTurn.kind !== "assistant_turn" || secondTurn.kind !== "assistant_turn") {
      throw new Error("expected assistant_turn");
    }
    expect(firstTurn.isLive).toBe(false);
    expect(secondTurn.isLive).toBe(true);
    expect(secondTurn.finalTextBlocks[0].isStreamLive).toBe(true);

    // When last turn already has turnEnd, liveRunning does not mark it live
    const withEnd = groupChatItems([...items, makeTurnEnd("te2")], true);
    const endedTurn = withEnd[3];
    if (endedTurn.kind !== "assistant_turn") throw new Error("expected assistant_turn");
    expect(endedTurn.isLive).toBe(false);
    expect(endedTurn.finalTextBlocks[0].isStreamLive).toBe(false);
  });

  it("handles an error turn_end with no preceding assistant", () => {
    const items: Item[] = [
      { kind: "user", id: "u1", text: "Fail", images: [] },
      makeTurnEnd("te1", true),
    ];

    const grouped = groupChatItems(items, false);
    expect(grouped).toHaveLength(2);
    const turn = grouped[1];
    if (turn.kind !== "assistant_turn") throw new Error("expected assistant_turn");
    expect(turn.id).toBe("te1");
    expect(turn.lastAssistant).toBeNull();
    expect(turn.turnEnd?.isError).toBe(true);
    expect(turn.isInterrupted).toBe(false);
    expect(turn.processSteps).toEqual([]);
    expect(turn.finalTextBlocks).toEqual([]);
  });

  it("groups an interrupted turn with no assistant output into a clean interrupted assistant_turn", () => {
    const items: Item[] = [
      { kind: "user", id: "u1", text: "你好", images: [] },
      {
        kind: "turn_end",
        id: "te-int",
        durationMs: 300,
        costUsd: 0,
        inputTokens: 0,
        cacheTokens: 0,
        outputTokens: 0,
        isError: false,
        interrupted: true,
      },
    ];

    const grouped = groupChatItems(items, false);
    expect(grouped).toHaveLength(2);
    expect(grouped[0]).toMatchObject({ kind: "user", item: { text: "你好" } });
    const turn = grouped[1];
    if (turn.kind !== "assistant_turn") throw new Error("expected assistant_turn");
    expect(turn.isInterrupted).toBe(true);
    expect(turn.lastAssistant).toBeNull();
    expect(turn.turnEnd?.isError).toBe(false);
    expect(turn.processSteps).toEqual([]);
    expect(turn.finalTextBlocks).toEqual([]);
  });

  it("keeps partial assistant content attached to an interrupted turn and separates a following steered turn", () => {
    const items: Item[] = [
      { kind: "user", id: "u1", text: "第一步", images: [] },
      makeAssistant("a1", [makeTool("t1", "Bash"), { kind: "text", text: "部分输出" }]),
      {
        kind: "turn_end",
        id: "te-int",
        durationMs: 500,
        costUsd: 0,
        inputTokens: 10,
        cacheTokens: 0,
        outputTokens: 5,
        isError: false,
        interrupted: true,
      },
      { kind: "user", id: "u2", text: "转向新指令", images: [] },
      makeAssistant("a2", [{ kind: "text", text: "收到，已切换方向。" }]),
      makeTurnEnd("te2"),
    ];

    const grouped = groupChatItems(items, false);
    expect(grouped.map((g) => g.kind)).toEqual(["user", "assistant_turn", "user", "assistant_turn"]);
    const firstTurn = grouped[1];
    const secondTurn = grouped[3];
    if (firstTurn.kind !== "assistant_turn" || secondTurn.kind !== "assistant_turn") {
      throw new Error("expected assistant_turn");
    }
    expect(firstTurn.isInterrupted).toBe(true);
    expect(firstTurn.toolCount).toBe(1);
    expect(firstTurn.finalTextBlocks[0].block.text).toBe("部分输出");
    expect(secondTurn.isInterrupted).toBe(false);
    expect(secondTurn.finalTextBlocks[0].block.text).toBe("收到，已切换方向。");
  });

  it("defensively collapses any raw synthetic [Request interrupted by user] user item and trailing empty error turn_end", () => {
    const items: Item[] = [
      { kind: "user", id: "u1", text: "你帮我来做吧", images: [] },
      { kind: "user", id: "u-cancel", text: "[Request interrupted by user]", images: [] },
      {
        kind: "turn_end",
        id: "te-err",
        durationMs: 250,
        costUsd: 0,
        inputTokens: 0,
        cacheTokens: 0,
        outputTokens: 0,
        isError: true,
        text: "",
      },
    ];

    const grouped = groupChatItems(items, false);
    expect(grouped.map((g) => g.kind)).toEqual(["user", "assistant_turn"]);
    const turn = grouped[1];
    if (turn.kind !== "assistant_turn") throw new Error("expected assistant_turn");
    expect(turn.isInterrupted).toBe(true);
    expect(turn.turnEnd?.isError).toBe(false);
    expect(turn.turnEnd?.interrupted).toBe(true);
    expect(turn.turnEnd?.text).toBeUndefined();
  });

  it("splits mid-turn tool-boundary stdin injection into a settled pre-injection group and a live post-injection group", () => {
    const beforeReply: Item[] = [
      { kind: "user", id: "u1", text: "先跑一下检查", images: [], timestamp: 1_000 },
      makeAssistant("a1", [makeThinking("先调用工具", 1_200), makeTool("t1", "Bash")], true),
      { kind: "user", id: "u2", text: "检查完直接输出结论", images: [], timestamp: 2_500 },
    ];

    const waitingReply = groupChatItems(beforeReply, true);
    expect(waitingReply.map((g) => g.kind)).toEqual(["user", "assistant_turn", "user"]);
    const group1 = waitingReply[1];
    if (group1.kind !== "assistant_turn") throw new Error("expected assistant_turn");
    expect(group1.isLive).toBe(false);
    expect(group1.turnEnd).toBeNull();
    expect(group1.isInterrupted).toBe(false);
    expect(group1.toolCount).toBe(1);
    expect(group1.thinkingDurationMs).toBe(1_200);
    expect(waitingReply[2]).toMatchObject({ kind: "user", item: { text: "检查完直接输出结论" } });

    const withStreamingReply: Item[] = [
      ...beforeReply,
      makeAssistant("a2", [{ kind: "text", text: "结论如下…" }], true),
    ];
    const liveGroups = groupChatItems(withStreamingReply, true);
    expect(liveGroups.map((g) => g.kind)).toEqual(["user", "assistant_turn", "user", "assistant_turn"]);
    const firstTurn = liveGroups[1];
    const secondTurn = liveGroups[3];
    if (firstTurn.kind !== "assistant_turn" || secondTurn.kind !== "assistant_turn") {
      throw new Error("expected assistant_turn");
    }
    expect(firstTurn.isLive).toBe(false);
    expect(firstTurn.isInterrupted).toBe(false);
    expect(secondTurn.isLive).toBe(true);
    expect(secondTurn.finalTextBlocks[0].isStreamLive).toBe(true);
  });

  it("flags single-thinking-block turns cleanly across cancelled and completed post-result turns", () => {
    const cancelledThinking: Item[] = [
      { kind: "user", id: "u1", text: "深度安全分析", images: [], timestamp: 1_000 },
      makeAssistant("a1", [makeThinking("思考 226 秒", 226_000)], true),
      {
        kind: "turn_end",
        id: "te-cancel",
        durationMs: 226_000,
        costUsd: 0,
        inputTokens: 0,
        cacheTokens: 0,
        outputTokens: 0,
        isError: false,
        interrupted: true,
      },
      { kind: "user", id: "u2", text: "直接动手吧", images: [], timestamp: 227_000 },
    ];

    const grouped = groupChatItems(cancelledThinking, true);
    expect(grouped.map((g) => g.kind)).toEqual(["user", "assistant_turn", "user"]);

    const cancelledTurn = grouped[1];
    if (cancelledTurn.kind !== "assistant_turn") throw new Error("expected assistant_turn");
    expect(cancelledTurn.isSingleThinking).toBe(true);
    expect(cancelledTurn.isInterrupted).toBe(true);
    expect(cancelledTurn.isLive).toBe(false);
    expect(cancelledTurn.toolCount).toBe(0);
    expect(cancelledTurn.finalTextBlocks).toEqual([]);
    expect(cancelledTurn.thinkingDurationMs).toBe(226_000);
    expect(grouped[2]).toMatchObject({ kind: "user", item: { text: "直接动手吧" } });

    // Post-result native stdin queue: Turn 1 completes normally, then Turn 2 follows cleanly
    const postResult: Item[] = [
      { kind: "user", id: "u1", text: "深度分析", images: [], timestamp: 1_000 },
      makeAssistant("a1", [makeThinking("分析要点", 5_000), { kind: "text", text: "分析结果如下" }]),
      makeTurnEnd("te1"),
      { kind: "user", id: "u2", text: "继续修复", images: [], timestamp: 7_000 },
      makeAssistant("a2", [{ kind: "text", text: "已修复完成" }]),
      makeTurnEnd("te2"),
    ];
    const postGrouped = groupChatItems(postResult, false);
    expect(postGrouped.map((g) => g.kind)).toEqual(["user", "assistant_turn", "user", "assistant_turn"]);
    const postTurn1 = postGrouped[1];
    const postTurn2 = postGrouped[3];
    if (postTurn1.kind !== "assistant_turn" || postTurn2.kind !== "assistant_turn") {
      throw new Error("expected assistant_turn");
    }
    expect(postTurn1.isSingleThinking).toBe(true);
    expect(postTurn1.isInterrupted).toBe(false);
    expect(postTurn2.isInterrupted).toBe(false);
    expect(postTurn2.finalTextBlocks[0].block.text).toBe("已修复完成");
  });

  it("marks isSingleThinking true for thinking+reply turns and false when tools or multiple steps are present", () => {
    const thinkingAndReply: Item[] = [
      { kind: "user", id: "u1", text: "Hi", images: [] },
      makeAssistant("a1", [makeThinking("brief thought", 3_000), { kind: "text", text: "Hello!" }]),
      makeTurnEnd("te1"),
    ];
    const singleGroup = groupChatItems(thinkingAndReply, false)[1];
    if (singleGroup.kind !== "assistant_turn") throw new Error("expected assistant_turn");
    expect(singleGroup.isSingleThinking).toBe(true);
    expect(singleGroup.finalTextBlocks).toHaveLength(1);

    const thinkingAndTool: Item[] = [
      { kind: "user", id: "u1", text: "Check", images: [] },
      makeAssistant("a1", [makeThinking("checking", 1_500), makeTool("t1", "Read")]),
      makeTurnEnd("te1"),
    ];
    const multiGroup = groupChatItems(thinkingAndTool, false)[1];
    if (multiGroup.kind !== "assistant_turn") throw new Error("expected assistant_turn");
    expect(multiGroup.isSingleThinking).toBe(false);
  });
});
