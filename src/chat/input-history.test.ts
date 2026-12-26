import { describe, expect, it } from "vitest";
import {
  collectPromptHistory,
  hasComposerDraftContent,
  preserveDisplacedDraftOnRecall,
  stepComposerHistory,
  stepPromptHistory,
  stepSideChatHistory,
  type ComposerDraftSnapshot,
  type SideChatDraftSnapshot,
} from "./input-history";
import type { AttachmentItem, DraftSegment } from "./composer-model";
import type { Item, UserImage } from "./types";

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

  it("skips synthetic interrupted user markers so ArrowUp never recalls [Request interrupted by user]", () => {
    const items: Item[] = [
      { kind: "user", id: "u1", text: "帮我检查构建", images: [] },
      { kind: "user", id: "u-int", text: "[Request interrupted by user]", images: [] },
      { kind: "user", id: "u2", text: "继续排查", images: [] },
    ];
    expect(collectPromptHistory(items)).toEqual(["帮我检查构建", "继续排查"]);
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

function makeRichDraft(): ComposerDraftSnapshot {
  const fileAtt: AttachmentItem = {
    id: "att-file",
    kind: "code",
    index: 1,
    name: "App.tsx",
    path: "/path/to/workspace/src/App.tsx",
  };
  const imgAtt: AttachmentItem = {
    id: "att-img",
    kind: "image",
    index: 1,
    name: "shot.png",
    mediaType: "image/png",
    data: "BASE64DATA",
  };
  const img: UserImage = { id: "att-img", mediaType: "image/png", data: "BASE64DATA" };
  const segments: DraftSegment[] = [
    { type: "text", text: "check " },
    { type: "mention", attachmentId: "att-file", label: "App.tsx", path: fileAtt.path, kind: "code" },
    { type: "text", text: "  " },
  ];
  return {
    draft: "check @App.tsx  ",
    segments,
    attachments: [fileAtt, imgAtt],
    images: [img],
  };
}

describe("stepComposerHistory", () => {
  const history = ["first sent", "second sent"];

  it("enters history from a rich partial draft, clears active attachments while browsing, and restores exact draft on down", () => {
    const unsent = makeRichDraft();
    const s1 = stepComposerHistory(history, null, unsent, "up");
    expect(s1).not.toBeNull();
    expect(s1!.draft).toEqual({
      draft: "second sent",
      segments: [{ type: "text", text: "second sent" }],
      attachments: [],
      images: [],
    });
    expect(s1!.history?.index).toBe(1);

    const s2 = stepComposerHistory(history, s1!.history, s1!.draft, "up");
    expect(s2!.draft.draft).toBe("first sent");
    expect(s2!.draft.attachments).toEqual([]);
    expect(s2!.history?.index).toBe(0);
    expect(stepComposerHistory(history, s2!.history, s2!.draft, "up")).toBeNull();

    const d1 = stepComposerHistory(history, s2!.history, s2!.draft, "down");
    expect(d1!.draft.draft).toBe("second sent");
    expect(d1!.draft.attachments).toEqual([]);
    expect(d1!.history?.index).toBe(1);

    const d2 = stepComposerHistory(history, d1!.history, d1!.draft, "down");
    expect(d2).toEqual({ draft: unsent, history: null });
    // Returned snapshot is cloned so mutating it never mutates saved state.
    expect(d2!.draft.attachments).not.toBe(unsent.attachments);
  });

  it("preserves and restores an attachment-only draft with empty text", () => {
    const imgOnly: ComposerDraftSnapshot = {
      draft: "",
      segments: [],
      attachments: [{ id: "img-1", kind: "image", index: 1, name: "a.png", mediaType: "image/png", data: "AAA" }],
      images: [{ id: "img-1", mediaType: "image/png", data: "AAA" }],
    };
    const up = stepComposerHistory(history, null, imgOnly, "up");
    expect(up!.draft.attachments).toEqual([]);
    expect(up!.draft.images).toEqual([]);
    const down = stepComposerHistory(history, up!.history, up!.draft, "down");
    expect(down).toEqual({ draft: imgOnly, history: null });
  });
});

describe("preserveDisplacedDraftOnRecall", () => {
  const recalled: ComposerDraftSnapshot = {
    draft: "recalled prompt",
    segments: [{ type: "text", text: "recalled prompt" }],
    attachments: [{ id: "rec-1", kind: "doc", index: 1, name: "spec.md", path: "/path/to/workspace/spec.md" }],
    images: [],
  };

  it("keeps displaced draft recoverable via Down even when first message is removed (empty remaining history)", () => {
    const displaced = makeRichDraft();
    const state = preserveDisplacedDraftOnRecall([], null, displaced, recalled);
    expect(state).not.toBeNull();
    expect(state!.index).toBe(0);

    expect(stepComposerHistory([], state, recalled, "up")).toBeNull();

    const restored = stepComposerHistory([], state, recalled, "down");
    expect(restored).toEqual({ draft: displaced, history: null });
  });

  it("reaches prior prompts on Up and steps back through recalled prompt to displaced draft on Down", () => {
    const displaced = makeRichDraft();
    const remaining = ["prompt 1", "prompt 2"];
    const state = preserveDisplacedDraftOnRecall(remaining, null, displaced, recalled);
    expect(state!.index).toBe(2);

    // Immediate Down recovers displaced draft right away.
    expect(stepComposerHistory(remaining, state, recalled, "down")).toEqual({
      draft: displaced,
      history: null,
    });

    // Up reaches prior prompts without carrying displaced or recalled attachments.
    const u1 = stepComposerHistory(remaining, state, recalled, "up");
    expect(u1!.draft).toEqual({
      draft: "prompt 2",
      segments: [{ type: "text", text: "prompt 2" }],
      attachments: [],
      images: [],
    });
    expect(u1!.history!.index).toBe(1);

    const u2 = stepComposerHistory(remaining, u1!.history, u1!.draft, "up");
    expect(u2!.draft.draft).toBe("prompt 1");
    expect(u2!.history!.index).toBe(0);
    expect(stepComposerHistory(remaining, u2!.history, u2!.draft, "up")).toBeNull();

    // Down steps back: prompt 2 -> recalled prompt -> displaced draft.
    const d1 = stepComposerHistory(remaining, u2!.history, u2!.draft, "down");
    expect(d1!.draft.draft).toBe("prompt 2");

    const d2 = stepComposerHistory(remaining, d1!.history, d1!.draft, "down");
    expect(d2!.draft).toEqual(recalled);
    expect(d2!.history!.index).toBe(2);

    const d3 = stepComposerHistory(remaining, d2!.history, d2!.draft, "down");
    expect(d3).toEqual({ draft: displaced, history: null });
  });

  it("ignores empty or whitespace-only drafts and preserves original displaced draft on chained recalls", () => {
    const emptyDraft: ComposerDraftSnapshot = {
      draft: "   \n",
      segments: [{ type: "text", text: "   \n" }],
      attachments: [],
      images: [],
    };
    expect(hasComposerDraftContent(emptyDraft)).toBe(false);
    expect(preserveDisplacedDraftOnRecall(["p1"], null, emptyDraft, recalled)).toBeNull();

    const original = makeRichDraft();
    const afterFirstRecall = preserveDisplacedDraftOnRecall(["p1", "p2"], null, original, recalled);
    const earlierRecalled: ComposerDraftSnapshot = {
      draft: "p2",
      segments: [{ type: "text", text: "p2" }],
      attachments: [],
      images: [],
    };
    const afterSecondRecall = preserveDisplacedDraftOnRecall(
      ["p1"],
      afterFirstRecall,
      recalled,
      earlierRecalled,
    );
    expect(afterSecondRecall!.savedDraft).toEqual(original);
    expect(afterSecondRecall!.recalledDraft).toEqual(earlierRecalled);
    expect(afterSecondRecall!.index).toBe(1);
  });
});

describe("stepSideChatHistory", () => {
  const history = ["side prompt 1", "side prompt 2"];

  it("switches Up/Down even when a half-typed sentence with quotes and attachments is in Side Chat, and restores it cleanly", () => {
    const partialDraft: SideChatDraftSnapshot = {
      draft: "我打了一半的句子",
      attachments: [
        {
          id: "side-att-1",
          kind: "code",
          index: 1,
          name: "util.ts",
          path: "/path/to/workspace/src/util.ts",
        },
      ],
      quotes: [{ id: "sq-1", text: "引用的上下文" }],
    };

    const u1 = stepSideChatHistory(history, null, partialDraft, "up");
    expect(u1).not.toBeNull();
    expect(u1!.draft).toEqual({
      draft: "side prompt 2",
      attachments: [],
      quotes: [],
    });
    expect(u1!.history?.index).toBe(1);

    const u2 = stepSideChatHistory(history, u1!.history, u1!.draft, "up");
    expect(u2!.draft.draft).toBe("side prompt 1");
    expect(u2!.history?.index).toBe(0);
    expect(stepSideChatHistory(history, u2!.history, u2!.draft, "up")).toBeNull();

    const d1 = stepSideChatHistory(history, u2!.history, u2!.draft, "down");
    expect(d1!.draft.draft).toBe("side prompt 2");
    expect(d1!.draft.attachments).toEqual([]);
    expect(d1!.draft.quotes).toEqual([]);

    const d2 = stepSideChatHistory(history, d1!.history, d1!.draft, "down");
    expect(d2).toEqual({ draft: partialDraft, history: null });
    expect(d2!.draft.attachments).not.toBe(partialDraft.attachments);
    expect(d2!.draft.quotes).not.toBe(partialDraft.quotes);
  });
});
