import { describe, expect, it } from "vitest";
import { groupChatItems, type UserItem, type AssistantItem } from "../chat/turn-groups";
import { locateMessage } from "./message-target";

function user(id: string): UserItem {
  return { kind: "user", id, uuid: "turn-" + id, text: "search", images: [] };
}
function answer(id: string, text: string): AssistantItem {
  return { kind: "assistant", id, messageId: id, streamed: false, blocks: [{ kind: "text", text }] };
}

describe("session search navigation", () => {
  const entries = groupChatItems([
    user("1"), answer("a", "Search results"), user("2"),
    answer("b", "Search results"), answer("c", "Another search result"),
  ], false);
  const hit = { role: "assistant" as const, query: "search", snippet: "Search results" };

  it("prefers message identity and timestamps to repeated text and stale turn offsets", () => {
    expect(locateMessage(entries, { ...hit, itemId: "b", turnIndex: 0 })).toMatchObject({ index: 3, itemId: "b" });
    expect(locateMessage(entries, { ...hit, turnId: "turn-2" }, true)).toMatchObject({ index: 3 });
    expect(locateMessage(entries, { ...hit, turnIndex: 1 })).toMatchObject({ index: 3 });
    expect(locateMessage(entries, { ...hit, snippet: "…other search…" })).toMatchObject({ index: 3, itemId: "c" });
    const dated = groupChatItems([user("1"), { ...answer("a", "search"), timestamp: 1000 },
      user("2"), { ...answer("b", "search"), timestamp: 2000 }], false);
    expect(locateMessage(dated, { ...hit, timestamp: new Date(2000).toISOString() })).toMatchObject({ index: 3 });
  });

  it("never jumps by ordinal alone after history truncation or when text has changed", () => {
    expect(locateMessage(entries, { ...hit, snippet: "lost search", turnIndex: 0 }, true)).toBeUndefined();
    expect(locateMessage(entries, { ...hit, query: "missing", snippet: "missing", turnIndex: 1 })).toBeUndefined();
  });

  it("opens the process for text preceding a tool and keeps final text separate", () => {
    const pre = answer("pre", "search before");
    pre.blocks.push({ kind: "tool", id: "t", name: "Read", input: {}, status: "done", inputJson: "", childCount: 0 });
    const rows = groupChatItems([user("1"), pre, answer("final", "search after")], false);
    expect(locateMessage(rows, { ...hit, itemId: "pre" })).toMatchObject({ index: 1, process: true });
    expect(locateMessage(rows, { ...hit, itemId: "final" })).toMatchObject({ index: 1, process: false });
  });
});
