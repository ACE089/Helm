import { describe, expect, it } from "vitest";
import { collectPromptHistory, stepPromptHistory } from "./input-history";
import type { Item } from "./types";

describe("collectPromptHistory", () => {
  it("collects non-empty trimmed user prompts oldest-to-newest and skips consecutive duplicates", () => {
    const items: Item[] = [
      { kind: "user", id: "u1", text: "  first prompt  ", images: [] },
      { kind: "assistant", id: "a1", messageId: "m1", blocks: [{ kind: "text", text: "ok" }], streamed: false },
      { kind: "user", id: "u2", text: "first prompt", images: [] },
      { kind: "user", id: "u3", text: "   ", images: [] },
      { kind: "user", id: "u4", text: "second prompt", images: [] },
      { kind: "user", id: "u5", text: "first prompt", images: [] },
    ];
    expect(collectPromptHistory(items)).toEqual([
      "first prompt",
      "second prompt",
      "first prompt",
    ]);
  });

  it("returns empty array when there are no user prompts", () => {
    expect(collectPromptHistory([])).toEqual([]);
  });
});

describe("stepPromptHistory", () => {
  const history = ["one", "two", "three"];

  it("returns null on empty history or invalid initial down", () => {
    expect(stepPromptHistory([], -1, "", "", "up")).toBeNull();
    expect(stepPromptHistory(history, -1, "draft", "", "down")).toBeNull();
  });

  it("steps up from -1 while saving currentDraft, then steps older until index 0", () => {
    const s1 = stepPromptHistory(history, -1, "unsent", "", "up");
    expect(s1).toEqual({ index: 2, text: "three", savedDraft: "unsent" });

    const s2 = stepPromptHistory(history, s1!.index, s1!.text, s1!.savedDraft, "up");
    expect(s2).toEqual({ index: 1, text: "two", savedDraft: "unsent" });

    const s3 = stepPromptHistory(history, s2!.index, s2!.text, s2!.savedDraft, "up");
    expect(s3).toEqual({ index: 0, text: "one", savedDraft: "unsent" });

    const s4 = stepPromptHistory(history, s3!.index, s3!.text, s3!.savedDraft, "up");
    expect(s4).toBeNull();
  });

  it("steps down through newer history and restores savedDraft past the end", () => {
    const d1 = stepPromptHistory(history, 0, "one", "my draft", "down");
    expect(d1).toEqual({ index: 1, text: "two", savedDraft: "my draft" });

    const d2 = stepPromptHistory(history, d1!.index, d1!.text, d1!.savedDraft, "down");
    expect(d2).toEqual({ index: 2, text: "three", savedDraft: "my draft" });

    const d3 = stepPromptHistory(history, d2!.index, d2!.text, d2!.savedDraft, "down");
    expect(d3).toEqual({ index: -1, text: "my draft", savedDraft: "" });
  });
});
