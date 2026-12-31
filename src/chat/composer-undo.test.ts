import { beforeEach, describe, expect, it } from "vitest";
import { textToSegments, type AttachmentItem, type DraftSegment } from "./composer-model";
import {
  clearHydratedAttachmentCacheForTest,
  createComposerUndoHistory,
  createSideChatUndoHistory,
  mainComposerUndoRegistry,
  mergeHydratedAttachments,
  rememberHydratedAttachments,
  sideChatUndoKey,
  sideChatUndoRegistry,
  type ComposerUndoSnapshot,
  type SideChatUndoSnapshot,
} from "./composer-undo";

function makeTextSnap(text: string, caretOffset = text.length): ComposerUndoSnapshot {
  const segments: DraftSegment[] = text ? textToSegments(text) : [];
  return {
    segments,
    attachments: [],
    caret: text
      ? { kind: "text", segmentIndex: 0, charOffset: caretOffset }
      : { kind: "end" },
  };
}

function makeSideSnap(text: string, caretOffset = text.length): SideChatUndoSnapshot {
  return {
    draft: text,
    attachments: [],
    quotes: [],
    selectionStart: caretOffset,
    selectionEnd: caretOffset,
  };
}

describe("SmartUndoHistory", () => {
  beforeEach(() => {
    mainComposerUndoRegistry.clearForTest();
    sideChatUndoRegistry.clearForTest();
    clearHydratedAttachmentCacheForTest();
  });

  it("coalesces rapid English typing into word/clause steps and attaches trailing punctuation and spaces", () => {
    const history = createComposerUndoHistory(makeTextSnap(""));
    const phrase = "fix the login bug, please";
    let built = "";
    let now = 100;
    for (const ch of phrase) {
      built += ch;
      now += 40;
      history.record(makeTextSnap(built), { source: "input", now });
    }

    // Undo steps back word/clause by word/clause with zero wasted 1-space or 1-comma steps
    expect(history.undo()?.segments).toEqual([{ type: "text", text: "fix the login bug, " }]);
    expect(history.undo()?.segments).toEqual([{ type: "text", text: "fix the login " }]);
    expect(history.undo()?.segments).toEqual([{ type: "text", text: "fix the " }]);
    expect(history.undo()?.segments).toEqual([{ type: "text", text: "fix " }]);
    expect(history.undo()?.segments).toEqual([]);
    expect(history.canUndo()).toBe(false);

    // ArrowDown right after Cmd+Z steps forward through every undone checkpoint
    expect(history.canRedoOnArrowDown()).toBe(true);
    expect(history.redoFromArrowDown()?.segments).toEqual([{ type: "text", text: "fix " }]);
    expect(history.redoFromArrowDown()?.segments).toEqual([{ type: "text", text: "fix the " }]);
    expect(history.redoFromArrowDown()?.segments).toEqual([{ type: "text", text: "fix the login " }]);
    expect(history.redoFromArrowDown()?.segments).toEqual([{ type: "text", text: "fix the login bug, " }]);
    expect(history.redoFromArrowDown()?.segments).toEqual([
      { type: "text", text: "fix the login bug, please" },
    ]);
    expect(history.canRedoOnArrowDown()).toBe(false);
    expect(history.redoFromArrowDown()).toBeNull();
  });

  it("separates Chinese IME phrases into smart clause checkpoints, attaches trailing comma/period, and keeps Shift+Enter newline separate", () => {
    const history = createComposerUndoHistory(makeTextSnap(""));

    history.record(makeTextSnap("帮我看看"), { source: "ime", now: 100 });
    history.record(makeTextSnap("帮我看看，"), { source: "ime", now: 220 });
    history.record(makeTextSnap("帮我看看，这个输入框"), { source: "ime", now: 400 });
    history.record(makeTextSnap("帮我看看，这个输入框。"), { source: "ime", now: 520 });
    history.record(makeTextSnap("帮我看看，这个输入框。\n"), { source: "input", now: 650 });
    history.record(makeTextSnap("帮我看看，这个输入框。\n顺便优化撤销"), { source: "ime", now: 900 });

    // Undo second line phrase -> undo Shift+Enter newline -> undo second clause -> undo first clause
    expect(history.undo()?.segments).toEqual([{ type: "text", text: "帮我看看，这个输入框。\n" }]);
    expect(history.undo()?.segments).toEqual([{ type: "text", text: "帮我看看，这个输入框。" }]);
    expect(history.undo()?.segments).toEqual([{ type: "text", text: "帮我看看，" }]);
    expect(history.undo()?.segments).toEqual([]);

    // ArrowDown redoes step by step
    expect(history.redoFromArrowDown()?.segments).toEqual([{ type: "text", text: "帮我看看，" }]);
    expect(history.redoFromArrowDown()?.segments).toEqual([{ type: "text", text: "帮我看看，这个输入框。" }]);
  });

  it("splits consecutive character deletions across word boundaries while merging leading trailing-space deletion", () => {
    const history = createSideChatUndoHistory(makeSideSnap("hello world "));
    let text = "hello world ";
    let now = 100;
    while (text.length > 0) {
      text = text.slice(0, -1);
      now += 35;
      history.record(makeSideSnap(text), { source: "input", now });
    }

    // First undo restores "hello", second undo restores "hello world "
    expect(history.undo()?.draft).toBe("hello");
    expect(history.undo()?.draft).toBe("hello world ");
    expect(history.redoFromArrowDown()?.draft).toBe("hello");
    expect(history.redoFromArrowDown()?.draft).toBe("");
  });

  it("disarms ArrowDown-redo on manual cursor movement or new edits while keeping Cmd+Shift+Z redo until branched", () => {
    const history = createSideChatUndoHistory(makeSideSnap(""));
    history.record(makeSideSnap("第一句，"), { source: "ime", now: 100 });
    history.record(makeSideSnap("第一句，第二句"), { source: "ime", now: 300 });

    expect(history.undo()?.draft).toBe("第一句，");
    expect(history.canRedoOnArrowDown()).toBe(true);

    // Manual cursor movement (e.g. ArrowLeft / ArrowUp / mouse click) disarms ArrowDown-redo,
    // while explicit Cmd+Shift+Z redo remains available.
    history.disarmArrowDownRedo();
    expect(history.canRedoOnArrowDown()).toBe(false);
    expect(history.redoFromArrowDown()).toBeNull();
    expect(history.canRedo()).toBe(true);
    expect(history.redo()?.draft).toBe("第一句，第二句");

    // Branching with a new edit after Cmd+Z clears both ArrowDown-redo and standard redo.
    expect(history.undo()?.draft).toBe("第一句，");
    expect(history.canRedoOnArrowDown()).toBe(true);
    history.record(makeSideSnap("第一句，改写"), { source: "ime", now: 600 });
    expect(history.canRedoOnArrowDown()).toBe(false);
    expect(history.canRedo()).toBe(false);
    expect(history.undo()?.draft).toBe("第一句，");
  });

  it("preserves a half-typed draft's multi-step undo stack across Up/Down prompt history browsing and guards edited history drafts", () => {
    const tabId = "tab-undo-hist";
    const stack = mainComposerUndoRegistry.get(tabId, makeTextSnap(""));
    stack.record(makeTextSnap("我打了一半，"), { source: "ime", now: 100 });
    stack.record(makeTextSnap("我打了一半，还没发出去"), { source: "ime", now: 300 });

    // Enter history (Up -> latest prompt -> older prompt)
    const h1 = mainComposerUndoRegistry.onHistoryStep(tabId, makeTextSnap("上一条提问"), true, false);
    expect(h1.canUndo()).toBe(false);
    const h2 = mainComposerUndoRegistry.onHistoryStep(tabId, makeTextSnap("更早的提问"), true, true);
    expect(h2.canUndo()).toBe(false);

    // Return to unsent half-typed draft via Down: full multi-step undo stack is intact!
    const restored = mainComposerUndoRegistry.onHistoryStep(
      tabId,
      makeTextSnap("我打了一半，还没发出去"),
      false,
      true,
    );
    expect(restored.canUndo()).toBe(true);
    expect(restored.undo()?.segments).toEqual([{ type: "text", text: "我打了一半，" }]);
    expect(restored.redoFromArrowDown()?.segments).toEqual([
      { type: "text", text: "我打了一半，还没发出去" },
    ]);

    // If user steps Up into history, edits that history entry (making it the new live draft),
    // and then steps Up & Down again, the new edited draft's undo stack is preserved instead of the stale old one.
    const hEdit = mainComposerUndoRegistry.onHistoryStep(tabId, makeTextSnap("上一条提问"), true, false);
    hEdit.record(makeTextSnap("上一条提问（补充条件）"), { source: "ime", now: 500 });
    mainComposerUndoRegistry.onHistoryStep(tabId, makeTextSnap("更早的提问"), true, false);
    const afterEditedRoundTrip = mainComposerUndoRegistry.onHistoryStep(
      tabId,
      makeTextSnap("上一条提问（补充条件）"),
      false,
      true,
    );
    expect(afterEditedRoundTrip.undo()?.segments).toEqual([{ type: "text", text: "上一条提问" }]);

    // Side-chat registry cleanup by tab prefix
    sideChatUndoRegistry.get(sideChatUndoKey(tabId, "th-1"), makeSideSnap("side"));
    sideChatUndoRegistry.deleteByPrefix(`${tabId}::`);
    expect(
      sideChatUndoRegistry.get(sideChatUndoKey(tabId, "th-1"), makeSideSnap("")).current()?.draft,
    ).toBe("");
  });

  it("retains hydrated attachment image bytes and metadata when undoing and redoing attachment removal", () => {
    const unhydrated: AttachmentItem = {
      id: "img-1",
      kind: "image",
      index: 1,
      name: "diagram.png",
      path: "/path/to/workspace/diagram.png",
    };
    const hydrated: AttachmentItem = {
      ...unhydrated,
      size: 4096,
      mediaType: "image/png",
      data: "HYDRATED_PNG_BASE64",
    };

    const history = createComposerUndoHistory(makeTextSnap(""));
    history.record(
      {
        segments: [
          { type: "mention", attachmentId: "img-1", label: "diagram.png", path: unhydrated.path, kind: "image" },
          { type: "text", text: " 分析架构" },
        ],
        attachments: [unhydrated],
        caret: { kind: "text", segmentIndex: 1, charOffset: 5 },
      },
      { source: "structural", forceBreak: true, now: 100 },
    );

    // Async hydration finishes while attachment is active, then user removes the attachment
    rememberHydratedAttachments([hydrated]);
    history.record(
      {
        segments: [{ type: "text", text: " 分析架构" }],
        attachments: [],
        caret: { kind: "text", segmentIndex: 0, charOffset: 5 },
      },
      { source: "structural", forceBreak: true, now: 300 },
    );

    // Cmd+Z restores mention + attachment, and mergeHydratedAttachments reattaches hydrated bytes
    const undone = history.undo()!;
    const merged = mergeHydratedAttachments(undone.attachments, []);
    expect(merged.attachments).toEqual([hydrated]);
    expect(merged.images).toEqual([
      { id: "img-1", mediaType: "image/png", data: "HYDRATED_PNG_BASE64" },
    ]);
  });

  it("re-indexes restored attachments per kind instead of globally across mixed kinds", () => {
    const merged = mergeHydratedAttachments(
      [
        { id: "doc-1", kind: "doc", index: 1, name: "notes.md", path: "/path/to/notes.md" },
        { id: "img-1", kind: "image", index: 2, name: "shot.png", mediaType: "image/png", data: "AAA" },
      ],
      [],
    );
    expect(merged.attachments.map((a) => `${a.kind}:${a.index}`)).toEqual(["doc:1", "image:1"]);
  });
});
