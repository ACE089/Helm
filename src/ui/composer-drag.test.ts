import { describe, expect, it } from "vitest";
import type { DraftSegment } from "../chat/composer-model";
import {
  insertMentionAtSegmentCursor,
  moveMentionToSegmentCursor,
  moveQuoteToSegmentCursor,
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
