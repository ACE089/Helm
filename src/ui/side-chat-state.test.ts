import { describe, expect, it } from "vitest";
import { createChatState } from "../chat/reducer";
import type { ChatState, Item } from "../chat/types";
import {
  hasVisibleAssistantOutput,
  resolveSideChatLiveStatus,
  turnHasAssistantBefore,
  turnHasAssistantTextBefore,
  turnHasDeniedToolBefore,
} from "./side-chat-state";

function makeChat(overrides: Partial<ChatState> = {}): ChatState {
  return {
    ...createChatState({ harness: "antigravity", cwd: "/path/to/workspace" }),
    ...overrides,
  };
}

describe("side-chat-state", () => {
  it("treats tool and plan blocks as visible assistant output", () => {
    const toolItem: Extract<Item, { kind: "assistant" }> = {
      kind: "assistant",
      id: "a1",
      messageId: "a1",
      streamed: true,
      blocks: [
        {
          kind: "tool",
          id: "t1",
          name: "WebSearch",
          input: { query: "test" },
          inputJson: "{}",
          status: "running",
          childCount: 0,
        },
      ],
    };
    expect(hasVisibleAssistantOutput(toolItem)).toBe(true);
  });

  it("keeps a live thinking status after thinking closes while waiting for tools or text", () => {
    const chat = makeChat({
      status: "running",
      items: [
        { kind: "user", id: "u1", text: "question", images: [] },
        {
          kind: "assistant",
          id: "a1",
          messageId: "a1",
          streamed: true,
          blocks: [
            { kind: "thinking", text: "Some reasoning", done: true, startedAt: 1000, durationMs: 2000 },
          ],
        },
      ],
    });
    expect(resolveSideChatLiveStatus(chat)).toEqual({ label: "正在思考", waiting: false });
  });

  it("hides duplicate bottom status while thinking, text, or a tool is actively streaming", () => {
    const streamingThinking = makeChat({
      status: "running",
      items: [
        { kind: "user", id: "u1", text: "question", images: [] },
        {
          kind: "assistant",
          id: "a1",
          messageId: "a1",
          streamed: true,
          blocks: [{ kind: "thinking", text: "Thinking...", done: false, startedAt: 1000 }],
        },
      ],
    });
    expect(resolveSideChatLiveStatus(streamingThinking)).toBeNull();

    const runningTool = makeChat({
      status: "running",
      items: [
        { kind: "user", id: "u1", text: "question", images: [] },
        {
          kind: "assistant",
          id: "a1",
          messageId: "a1",
          streamed: true,
          blocks: [
            { kind: "thinking", text: "Done", done: true, startedAt: 1000 },
            {
              kind: "tool",
              id: "t1",
              name: "Bash",
              input: { command: "ls" },
              inputJson: "{}",
              status: "running",
              childCount: 0,
            },
          ],
        },
      ],
    });
    expect(resolveSideChatLiveStatus(runningTool)).toBeNull();
  });

  it("surfaces waiting-for-approval status when a permission request is pending", () => {
    const chat = makeChat({
      status: "running",
      pending: [
        {
          requestId: "req-1",
          toolName: "Bash",
          input: { command: "rg foo" },
          toolUseId: "t1",
          acpOptions: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      ],
    });
    expect(resolveSideChatLiveStatus(chat)).toEqual({
      label: "等待确认 · Bash",
      waiting: true,
    });
  });

  it("detects turns that ended with only thinking/denied tools and no text reply", () => {
    const items: Item[] = [
      { kind: "user", id: "u1", text: "q", images: [] },
      {
        kind: "assistant",
        id: "a1",
        messageId: "a1",
        streamed: true,
        blocks: [
          { kind: "thinking", text: "Reasoning", done: true, startedAt: 1000 },
          {
            kind: "tool",
            id: "t1",
            name: "Bash",
            input: {},
            inputJson: "{}",
            status: "denied",
            childCount: 0,
          },
        ],
      },
      {
        kind: "turn_end",
        id: "e1",
        durationMs: 21_000,
        costUsd: 0,
        inputTokens: 0,
        cacheTokens: 0,
        outputTokens: 0,
        isError: false,
      },
    ];
    expect(turnHasAssistantBefore(items, 2)).toBe(true);
    expect(turnHasAssistantTextBefore(items, 2)).toBe(false);
    expect(turnHasDeniedToolBefore(items, 2)).toBe(true);
  });

  it("treats mid-turn inlineReply user messages as part of the current turn", () => {
    const items: Item[] = [
      { kind: "user", id: "u1", text: "first question", images: [] },
      {
        kind: "assistant",
        id: "a1",
        messageId: "a1",
        streamed: true,
        blocks: [{ kind: "text", text: "Initial reply", done: true }],
      },
      { kind: "user", id: "i1", text: "focus on tests", images: [], inlineReply: true },
      {
        kind: "turn_end",
        id: "e1",
        durationMs: 3_000,
        costUsd: 0,
        inputTokens: 0,
        cacheTokens: 0,
        outputTokens: 0,
        isError: false,
      },
    ];
    expect(turnHasAssistantBefore(items, 3)).toBe(true);
    expect(turnHasAssistantTextBefore(items, 3)).toBe(true);
  });

  it("shows thinking status when Claude has injected prompts waiting on an idle side chat", () => {
    const chat = makeChat({ status: "idle" });
    expect(resolveSideChatLiveStatus(chat, false)).toBeNull();
    expect(resolveSideChatLiveStatus(chat, true)).toEqual({ label: "正在思考", waiting: false });
  });
});
