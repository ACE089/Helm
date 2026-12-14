import { describe, expect, it } from "vitest";
import { groupChatItems, type UserItem } from "./turn-groups";
import { navigationTurns, readingTurn } from "./turn-navigation";
import type { Item } from "./types";

function question(id: string, text = id): UserItem {
  return { kind: "user", id, text, images: [] };
}

const firstThree = [question("1"), question("2"), question("3")];

describe("navigationTurns", () => {
  it("starts at four visible questions and ignores interruptions and notices", () => {
    const items: Item[] = [
      ...firstThree,
      question("cancel", "[Request interrupted by user]"),
      { kind: "notice", id: "n", level: "info", text: "提示" },
    ];
    expect(navigationTurns(groupChatItems(items, false))).toEqual([]);
    const turns = navigationTurns(groupChatItems([...items, question("4")], true));
    expect(turns.map((turn) => turn.id)).toEqual(["1", "2", "3", "4"]);
  });

  it("pairs the final response with its own question, skipping process text", () => {
    const items: Item[] = [
      ...firstThree,
      {
        kind: "assistant", id: "a", messageId: "m", streamed: false,
        blocks: [
          { kind: "text", text: "准备检查" },
          { kind: "thinking", text: "过程", done: true, startedAt: 0 },
          { kind: "text", text: "回复开头" },
        ],
      },
      question("4"),
    ];
    const turns = navigationTurns(groupChatItems(items, true));
    expect(turns.map((turn) => turn.answer)).toEqual(["", "", "回复开头", ""]);
  });

  it("previews the displayed mentions and attachment-only prompts", () => {
    const turns = navigationTurns(groupChatItems([
      ...firstThree,
      { ...question("4"), segments: [{ type: "mention", label: "test.ts", attachmentId: "a", kind: "code" }] },
      { ...question("5", ""), attachments: [{ id: "b", name: "readme.md", kind: "doc", index: 1 }] },
      { ...question("6", ""), images: [{ id: "img", mediaType: "image/png", data: "abc" }] },
    ], false));
    expect(turns.slice(3).map((turn) => turn.question)).toEqual(["@test.ts", "readme.md", "图片 × 1"]);
  });
});

it("keeps long answers active until the next question reaches the reading line", () => {
  const tops = [24, 220, 1900, 2250];
  const at = (line: number) => readingTurn(tops.length, (i) => tops[i], line);
  expect([0, 24, 220, 1899, 1900, 3200].map(at)).toEqual([0, 0, 1, 1, 2, 3]);
});
