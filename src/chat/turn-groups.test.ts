import { describe, expect, it } from "vitest";
import { acpForkItemId, groupChatItems, processParts, type ProcessStep } from "./turn-groups";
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
  it("shows background task notices without splitting the assistant turn", () => {
    const tool = makeAssistant("a1", [makeTool("task-tool", "Bash")]);
    const reply = makeAssistant("a2", [{ kind: "text", text: "Done." }]);
    const notice: Item = { kind: "notice", id: "status", level: "info", text: "后台任务已完成", taskNotification: true };
    const end = makeTurnEnd("te1");
    expect(groupChatItems([tool, notice], true)).toMatchObject([
      { kind: "notice", item: notice },
      { kind: "assistant_turn", assistants: [tool], isLive: true },
    ]);
    expect(groupChatItems([tool, notice, reply, end], false)).toMatchObject([
      { kind: "notice", item: notice },
      { kind: "assistant_turn", assistants: [tool, reply], turnEnd: end },
    ]);
  });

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

  it("returns identical references when called twice with the same arguments", () => {
    const items: Item[] = [
      { kind: "user", id: "u1", text: "Hi", images: [] },
      makeAssistant("a1", [{ kind: "text", text: "Reply" }]),
      makeTurnEnd("te1"),
      { kind: "notice", id: "n1", level: "info", text: "上下文已压缩", divider: true },
    ];

    const first = groupChatItems(items, false);
    const second = groupChatItems(items, false);
    expect(second).toEqual(first);
    expect(second[0]).toBe(first[0]);
    expect(second[1]).toBe(first[1]);
    expect(second[2]).toBe(first[2]);
  });

  it("reuses users, notices and finished turns when a new live turn is appended", () => {
    const u1: Item = { kind: "user", id: "u1", text: "First", images: [] };
    const a1 = makeAssistant("a1", [{ kind: "text", text: "Reply" }]);
    const te1 = makeTurnEnd("te1");
    const notice: Item = { kind: "notice", id: "n1", level: "info", text: "上下文已压缩", divider: true };
    const u2: Item = { kind: "user", id: "u2", text: "Second", images: [] };
    const a2 = makeAssistant("a2", [{ kind: "text", text: "streaming…" }], true);

    const settled = groupChatItems([u1, a1, te1, notice, u2], false);
    const streaming = groupChatItems([u1, a1, te1, notice, u2, a2], true);

    expect(streaming).toHaveLength(5);
    expect(streaming[0]).toBe(settled[0]);
    expect(streaming[1]).toBe(settled[1]);
    expect(streaming[2]).toBe(settled[2]);
    expect(streaming[3]).toBe(settled[3]);
    expect(streaming[4]).toMatchObject({ kind: "assistant_turn", isLive: true });
    if (streaming[4].kind !== "assistant_turn") throw new Error("expected assistant_turn");
    expect(streaming[4].finalTextBlocks[0].isStreamLive).toBe(true);
  });

  it("rebuilds only the affected group when the live turn completes", () => {
    const u1: Item = { kind: "user", id: "u1", text: "First", images: [] };
    const a1 = makeAssistant("a1", [{ kind: "text", text: "Reply" }]);
    const te1 = makeTurnEnd("te1");
    const u2: Item = { kind: "user", id: "u2", text: "Second", images: [] };
    const a2 = makeAssistant("a2", [{ kind: "text", text: "Streaming" }], true);

    const live = groupChatItems([u1, a1, te1, u2, a2], true);
    const done = groupChatItems([u1, a1, te1, u2, a2, makeTurnEnd("te2")], false);

    expect(done[0]).toBe(live[0]);
    expect(done[1]).toBe(live[1]);
    expect(done[2]).toBe(live[2]);
    expect(done[3]).not.toBe(live[3]);
    expect(live[3]).toMatchObject({ isLive: true });
    expect(done[3]).toMatchObject({ isLive: false });
    if (done[3].kind !== "assistant_turn") throw new Error("expected assistant_turn");
    expect(done[3].finalTextBlocks[0].isStreamLive).toBe(false);
  });

  it("rebuilds a group when a middle assistant item is replaced between calls", () => {
    const u1: Item = { kind: "user", id: "u1", text: "Run", images: [] };
    const first = makeAssistant("a1", [makeTool("t1", "Bash")]);
    const middle = makeAssistant("a2", [makeTool("t2", "Read")]);
    const last = makeAssistant("a3", [{ kind: "text", text: "Done" }]);
    const te1 = makeTurnEnd("te1");

    const before = groupChatItems([u1, first, middle, last, te1], false);
    const updatedMiddle: Item = {
      ...middle,
      blocks: middle.blocks.map((block): Block =>
        block.kind === "tool" && block.id === "t2" ? { ...block, status: "error" } : block,
      ),
    };
    const after = groupChatItems([u1, first, updatedMiddle, last, te1], false);

    expect(after[0]).toBe(before[0]);
    expect(after[1]).not.toBe(before[1]);
    if (after[1].kind !== "assistant_turn") throw new Error("expected assistant_turn");
    const updatedStep = after[1].processSteps.find(
      (step) => step.block.kind === "tool" && step.block.id === "t2",
    );
    if (!updatedStep || updatedStep.block.kind !== "tool") throw new Error("expected tool step");
    expect(updatedStep.block.status).toBe("error");
  });

  it("keeps interrupted collapse output stable across repeated calls", () => {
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

    const first = groupChatItems(items, false);
    const second = groupChatItems(items, false);
    expect(second).toEqual(first);
    expect(second[0]).toBe(first[0]);
    expect(second[1]).toBe(first[1]);
  });
});

describe("processParts", () => {
  const step = (block: Block, id = "a1"): ProcessStep => ({ itemId: id, block, isStreamLive: false });
  const text = (value: string): Block => ({ kind: "text", text: value });

  it("groups tools and thinking between visible text boundaries in order", () => {
    const steps = [
      step(makeThinking("lead")),
      step(makeTool("t1")),
      step(text("阶段一")),
      step(makeTool("t2")),
      step(makeTool("t3")),
      step(text("   ")),
      step(makeThinking("more")),
      step(text("阶段二")),
      step(makeTool("t4")),
    ];
    const parts = processParts(steps);
    expect(parts.map((part) => part.kind)).toEqual(["details", "text", "details", "text", "details"]);
    expect(parts[0]).toMatchObject({ start: 0, tools: 1, thoughts: 1 });
    expect(parts[2]).toMatchObject({ start: 3, tools: 2, thoughts: 1 });
    expect(parts[4]).toMatchObject({ start: 8, tools: 1, thoughts: 0 });
    const flattened = parts.flatMap((part) => (part.kind === "text" ? [part.step] : part.steps));
    expect(flattened).toEqual(steps.filter((s) => s.block.kind !== "text" || s.block.text.trim()));
  });

  it("skips thinking without visible content", () => {
    const parts = processParts([step(makeThinking("")), step(makeTool("t1")), step(makeThinking("")), step(makeTool("t2"))]);
    expect(parts).toMatchObject([{ kind: "details", tools: 2, thoughts: 0 }]);
  });

  it("handles leading text, trailing text, other blocks and empty input", () => {
    expect(processParts([])).toEqual([]);
    const parts = processParts([
      step(text("先说")),
      step({ kind: "other" } as Block),
      step(makeTool("t1")),
      step(text("后说")),
    ]);
    expect(parts.map((part) => part.kind)).toEqual(["text", "details", "text"]);
  });
});

describe("acpForkItemId", () => {
  it("returns the latest assistant item id carrying acpMessageId or null", () => {
    const [withId] = groupChatItems([
      { ...makeAssistant("a1", [{ kind: "text", text: "first" }]), acpMessageId: "step-1" },
      { ...makeAssistant("a2", [{ kind: "text", text: "second" }]), acpMessageId: "step-4" },
      makeAssistant("a3", [{ kind: "text", text: "tail" }]),
    ], false);
    if (withId.kind !== "assistant_turn") throw new Error("expected assistant_turn");
    expect(acpForkItemId(withId)).toBe("a2");

    const [withoutId] = groupChatItems([makeAssistant("a1", [{ kind: "text", text: "plain" }])], false);
    if (withoutId.kind !== "assistant_turn") throw new Error("expected assistant_turn");
    expect(acpForkItemId(withoutId)).toBeNull();
  });
});
