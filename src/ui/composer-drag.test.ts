import { describe, expect, it, vi } from "vitest";
import type { DraftSegment } from "../chat/composer-model";
import {
  insertMentionAtSegmentCursor,
  moveMentionToSegmentCursor,
  moveQuoteToSegmentCursor,
  startComposerPointerDrag,
} from "./composer-drag";

const img1: Extract<DraftSegment, { type: "mention" }> = {
  type: "mention",
  attachmentId: "img1",
  label: "图片 1",
  kind: "image",
};

const img2: Extract<DraftSegment, { type: "mention" }> = {
  type: "mention",
  attachmentId: "img2",
  label: "图片 2",
  kind: "image",
};

describe("composer-drag pure segment operations", () => {
  it("inserts a dragged attachment mention into empty, mid-text, and end positions", () => {
    expect(insertMentionAtSegmentCursor([], { segmentIndex: 0, charOffset: 0 }, img1)).toEqual({
      segments: [img1, { type: "text", text: " " }],
      insertedSegmentIndex: 0,
    });

    expect(
      insertMentionAtSegmentCursor(
        [{ type: "text", text: "请对比这两张图" }],
        { segmentIndex: 0, charOffset: 3 },
        img1,
      ),
    ).toEqual({
      segments: [
        { type: "text", text: "请对比" },
        img1,
        { type: "text", text: " 这两张图" },
      ],
      insertedSegmentIndex: 1,
    });

    // Does not double-add space when target is already followed by a space
    expect(
      insertMentionAtSegmentCursor(
        [{ type: "text", text: "compare  here" }],
        { segmentIndex: 0, charOffset: 8 },
        img1,
      ),
    ).toEqual({
      segments: [
        { type: "text", text: "compare " },
        img1,
        { type: "text", text: " here" },
      ],
      insertedSegmentIndex: 1,
    });
  });

  it("moves an existing mention chip forward, backward, and returns null on no-op", () => {
    const start: DraftSegment[] = [img1, { type: "text", text: " 看看这张图" }];
    // Move from front to end
    const toEnd = moveMentionToSegmentCursor(start, 0, { segmentIndex: 1, charOffset: 6 });
    expect(toEnd).toEqual({
      segments: [{ type: "text", text: "看看这张图" }, img1, { type: "text", text: " " }],
      insertedSegmentIndex: 1,
    });

    // Move back from end to very start without accumulating stray spaces
    const backToStart = moveMentionToSegmentCursor(toEnd!.segments, 1, {
      segmentIndex: 0,
      charOffset: 0,
    });
    expect(backToStart).toEqual({
      segments: [img1, { type: "text", text: " 看看这张图" }],
      insertedSegmentIndex: 0,
    });

    // Dropping right onto its own spot is a no-op
    expect(moveMentionToSegmentCursor(start, 0, { segmentIndex: 0, charOffset: 0 })).toBeNull();
    expect(moveMentionToSegmentCursor(start, 0, { segmentIndex: 1, charOffset: 0 })).toBeNull();

    // Swapping two mentions cleanly
    const two: DraftSegment[] = [img1, { type: "text", text: " 和 " }, img2, { type: "text", text: " " }];
    const swapped = moveMentionToSegmentCursor(two, 2, { segmentIndex: 0, charOffset: 0 });
    expect(swapped?.segments).toEqual([
      img2,
      { type: "text", text: " " },
      img1,
      { type: "text", text: " 和 " },
    ]);
  });

  it("moves inline quote chips to any character or chip position cleanly", () => {
    const q1: DraftSegment = { type: "quote", id: "q1", text: "方案一建议" };
    const q2: DraftSegment = { type: "quote", id: "q2", text: "方案二建议" };

    // Move inline quote from start into the middle of a sentence
    const start: DraftSegment[] = [q1, { type: "text", text: " 请按这个改" }];
    const midSentence = moveQuoteToSegmentCursor(start, "q1", {
      segmentIndex: 1,
      charOffset: 3,
    });
    expect(midSentence).toEqual({
      segments: [
        { type: "text", text: "请按" },
        q1,
        { type: "text", text: " 这个改" },
      ],
      insertedSegmentIndex: 1,
    });

    // Reorder q2 before q1 in a multi-quote sentence
    const twoQuotes: DraftSegment[] = [
      q1,
      { type: "text", text: " 和 " },
      q2,
      { type: "text", text: " " },
    ];
    const reordered = moveQuoteToSegmentCursor(twoQuotes, "q2", {
      segmentIndex: 0,
      charOffset: 0,
    });
    expect(reordered).toEqual({
      segments: [
        q2,
        { type: "text", text: " " },
        q1,
        { type: "text", text: " 和 " },
      ],
      insertedSegmentIndex: 0,
    });

    // Dropping right onto its current position is a no-op
    expect(moveQuoteToSegmentCursor(start, "q1", { segmentIndex: 0, charOffset: 0 })).toBeNull();
    expect(moveQuoteToSegmentCursor(start, "q1", { segmentIndex: 1, charOffset: 0 })).toBeNull();
  });
});

function createFakeDragGlobals() {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const fakeWindow = {
    addEventListener(type: string, fn: (event: unknown) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (event: unknown) => void) {
      listeners.get(type)?.delete(fn);
    },
    getSelection() {
      return { removeAllRanges: vi.fn() };
    },
    dispatch(type: string, event: unknown) {
      for (const fn of Array.from(listeners.get(type) ?? [])) {
        fn(event);
      }
    },
  };
  const fakeDocument = {
    body: {
      style: { cursor: "", userSelect: "" },
      dataset: {} as Record<string, string | undefined>,
    },
  };
  return { fakeWindow, fakeDocument };
}

function withFakeDragGlobals(run: (env: ReturnType<typeof createFakeDragGlobals>) => void) {
  const env = createFakeDragGlobals();
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  vi.useFakeTimers();
  Object.defineProperty(globalThis, "window", { value: env.fakeWindow, configurable: true });
  Object.defineProperty(globalThis, "document", { value: env.fakeDocument, configurable: true });
  try {
    run(env);
    vi.runAllTimers();
  } finally {
    vi.useRealTimers();
    Object.defineProperty(globalThis, "window", { value: prevWindow, configurable: true });
    Object.defineProperty(globalThis, "document", { value: prevDocument, configurable: true });
  }
}

describe("startComposerPointerDrag active dragging cursor lifecycle", () => {
  it("never sets helmDragging on clicks below threshold", () => {
    withFakeDragGlobals(({ fakeWindow, fakeDocument }) => {
      const onDragStart = vi.fn();
      const onPointerMove = vi.fn();
      const onCommit = vi.fn();
      const onCancel = vi.fn();
      const onClickWithoutDrag = vi.fn();

      startComposerPointerDrag(
        { clientX: 100, clientY: 100, button: 0 },
        { onDragStart, onPointerMove, onCommit, onCancel, onClickWithoutDrag },
      );

      // Small jitter (< 5px threshold)
      fakeWindow.dispatch("mousemove", { clientX: 102, clientY: 102 });
      expect(fakeDocument.body.dataset.helmDragging).toBeUndefined();
      expect(fakeDocument.body.style.cursor).toBe("");
      expect(onDragStart).not.toHaveBeenCalled();

      fakeWindow.dispatch("mouseup", { clientX: 102, clientY: 102 });
      expect(fakeDocument.body.dataset.helmDragging).toBeUndefined();
      expect(onClickWithoutDrag).toHaveBeenCalledTimes(1);
      expect(onCommit).not.toHaveBeenCalled();
    });
  });

  it("sets body.dataset.helmDragging only after threshold and deletes it on commit", () => {
    withFakeDragGlobals(({ fakeWindow, fakeDocument }) => {
      fakeDocument.body.style.cursor = "auto";
      fakeDocument.body.style.userSelect = "text";
      const onDragStart = vi.fn();
      const onPointerMove = vi.fn();
      const onCommit = vi.fn();
      const onCancel = vi.fn();

      startComposerPointerDrag(
        { clientX: 50, clientY: 50, button: 0 },
        { onDragStart, onPointerMove, onCommit, onCancel },
      );

      fakeWindow.dispatch("mousemove", { clientX: 58, clientY: 50 });
      expect(fakeDocument.body.dataset.helmDragging).toBe("true");
      expect(fakeDocument.body.style.cursor).toBe("grabbing");
      expect(fakeDocument.body.style.userSelect).toBe("none");
      expect(onDragStart).toHaveBeenCalledWith({ x: 58, y: 50 });

      fakeWindow.dispatch("mouseup", { clientX: 70, clientY: 60 });
      expect("helmDragging" in fakeDocument.body.dataset).toBe(false);
      expect(fakeDocument.body.style.cursor).toBe("auto");
      expect(fakeDocument.body.style.userSelect).toBe("text");
      expect(onCommit).toHaveBeenCalledWith({ x: 70, y: 60 });
      expect(onCancel).not.toHaveBeenCalled();
    });
  });

  it("clears body.dataset.helmDragging on Escape, window blur, and manual cancel", () => {
    withFakeDragGlobals(({ fakeWindow, fakeDocument }) => {
      // 1. Escape
      const onCancelEsc = vi.fn();
      startComposerPointerDrag(
        { clientX: 10, clientY: 10, button: 0 },
        { onDragStart: vi.fn(), onPointerMove: vi.fn(), onCommit: vi.fn(), onCancel: onCancelEsc },
      );
      fakeWindow.dispatch("mousemove", { clientX: 20, clientY: 10 });
      expect(fakeDocument.body.dataset.helmDragging).toBe("true");
      fakeWindow.dispatch("keydown", { key: "Escape", preventDefault: vi.fn() });
      expect("helmDragging" in fakeDocument.body.dataset).toBe(false);
      expect(fakeDocument.body.style.cursor).toBe("");
      expect(onCancelEsc).toHaveBeenCalledTimes(1);

      // 2. Window blur
      const onCancelBlur = vi.fn();
      startComposerPointerDrag(
        { clientX: 10, clientY: 10, button: 0 },
        { onDragStart: vi.fn(), onPointerMove: vi.fn(), onCommit: vi.fn(), onCancel: onCancelBlur },
      );
      fakeWindow.dispatch("mousemove", { clientX: 20, clientY: 10 });
      expect(fakeDocument.body.dataset.helmDragging).toBe("true");
      fakeWindow.dispatch("blur", {});
      expect("helmDragging" in fakeDocument.body.dataset).toBe(false);
      expect(onCancelBlur).toHaveBeenCalledTimes(1);

      // 3. Returned cancel handle (e.g. tab switch / unmount)
      const onCancelHandle = vi.fn();
      const cancel = startComposerPointerDrag(
        { clientX: 10, clientY: 10, button: 0 },
        { onDragStart: vi.fn(), onPointerMove: vi.fn(), onCommit: vi.fn(), onCancel: onCancelHandle },
      );
      fakeWindow.dispatch("mousemove", { clientX: 20, clientY: 10 });
      expect(fakeDocument.body.dataset.helmDragging).toBe("true");
      cancel();
      expect("helmDragging" in fakeDocument.body.dataset).toBe(false);
      expect(onCancelHandle).toHaveBeenCalledTimes(1);
    });
  });
});
