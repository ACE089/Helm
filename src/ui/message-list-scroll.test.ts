import { describe, expect, it } from "vitest";
import type { Item } from "../chat/types";
import messageListSrc from "./MessageList.tsx?raw";
import scrollHelperSrc from "./message-list-scroll.ts?raw";
import {
  computeChatTailSignature,
  distanceFromBottom,
  hasScrollableAncestorWithUpwardRoom,
  PIN_REATTACH_THRESHOLD_PX,
  resolveScrollFollowOnScroll,
  type ScrollableElementLike,
} from "./message-list-scroll";

describe("message-list-scroll", () => {
  it("computes clamped distance from bottom", () => {
    expect(distanceFromBottom(1200, 600, 600)).toBe(0);
    expect(distanceFromBottom(1200, 500, 600)).toBe(100);
    expect(distanceFromBottom(500, 100, 600)).toBe(0);
    expect(distanceFromBottom(Number.NaN, 0, 600)).toBe(0);
  });

  it("stays pinned when streaming increases scrollHeight without upward scroll", () => {
    const res = resolveScrollFollowOnScroll({
      currentlyPinned: true,
      jumpingToBottom: false,
      scrollTop: 600,
      prevScrollTop: 600,
      scrollHeight: 1450, // grew by 250px before auto-follow ran
      clientHeight: 600,
    });
    expect(res).toEqual({
      pinned: true,
      jumpingToBottom: false,
      showScrollButton: false,
    });
  });

  it("immediately detaches when the user scrolls upward while pinned", () => {
    // Small upward scroll (40px) while streaming must NOT snap back to bottom
    const res = resolveScrollFollowOnScroll({
      currentlyPinned: true,
      jumpingToBottom: false,
      scrollTop: 560,
      prevScrollTop: 600,
      scrollHeight: 1200,
      clientHeight: 600,
    });
    expect(res).toEqual({
      pinned: false,
      jumpingToBottom: false,
      showScrollButton: true,
    });
  });

  it("re-attaches once the user scrolls back within the bottom threshold", () => {
    const mid = resolveScrollFollowOnScroll({
      currentlyPinned: false,
      jumpingToBottom: false,
      scrollTop: 520,
      prevScrollTop: 480,
      scrollHeight: 1200,
      clientHeight: 600,
    });
    expect(mid).toEqual({
      pinned: false,
      jumpingToBottom: false,
      showScrollButton: true,
    });

    const bottom = resolveScrollFollowOnScroll({
      currentlyPinned: false,
      jumpingToBottom: false,
      scrollTop: 580,
      prevScrollTop: 520,
      scrollHeight: 1200,
      clientHeight: 600,
    });
    expect(bottom).toEqual({
      pinned: true,
      jumpingToBottom: false,
      showScrollButton: false,
    });
  });

  it("suppresses jump button flicker during smooth jump-to-bottom and settles on arrival", () => {
    const midFlight = resolveScrollFollowOnScroll({
      currentlyPinned: true,
      jumpingToBottom: true,
      scrollTop: 300,
      prevScrollTop: 200,
      scrollHeight: 1200,
      clientHeight: 600,
    });
    expect(midFlight).toEqual({
      pinned: true,
      jumpingToBottom: true,
      showScrollButton: false,
    });

    const arrived = resolveScrollFollowOnScroll({
      currentlyPinned: true,
      jumpingToBottom: true,
      scrollTop: 590,
      prevScrollTop: 500,
      scrollHeight: 1200,
      clientHeight: 600,
    });
    expect(arrived).toEqual({
      pinned: true,
      jumpingToBottom: false,
      showScrollButton: false,
    });
  });

  it("stays pinned without jump button when content fits in viewport", () => {
    const res = resolveScrollFollowOnScroll({
      currentlyPinned: false,
      jumpingToBottom: false,
      scrollTop: 0,
      prevScrollTop: 10,
      scrollHeight: 500,
      clientHeight: 600,
    });
    expect(res).toEqual({
      pinned: true,
      jumpingToBottom: false,
      showScrollButton: false,
    });
  });

  it("tracks streaming deltas and tool updates in tail signature", () => {
    const base: Item[] = [
      {
        kind: "assistant",
        id: "a1",
        messageId: "m1",
        streamed: true,
        blocks: [{ kind: "text", text: "Hello" }],
      },
    ];
    const sig1 = computeChatTailSignature(base, 0, null);
    const sig2 = computeChatTailSignature(
      [
        {
          kind: "assistant",
          id: "a1",
          messageId: "m1",
          streamed: true,
          blocks: [{ kind: "text", text: "Hello world" }],
        },
      ],
      0,
      null,
    );
    expect(sig1).not.toBe(sig2);

    const toolSig1 = computeChatTailSignature(
      [
        {
          kind: "assistant",
          id: "a2",
          messageId: "m2",
          streamed: true,
          blocks: [
            {
              kind: "tool",
              id: "t1",
              name: "Bash",
              input: { command: "ls" },
              inputJson: '{"command":"ls"}',
              status: "running",
              childCount: 0,
            },
          ],
        },
      ],
      0,
      null,
    );
    const toolSig2 = computeChatTailSignature(
      [
        {
          kind: "assistant",
          id: "a2",
          messageId: "m2",
          streamed: true,
          blocks: [
            {
              kind: "tool",
              id: "t1",
              name: "Bash",
              input: { command: "ls" },
              inputJson: '{"command":"ls"}',
              status: "done",
              childCount: 0,
              result: { text: "ok", isError: false },
            },
          ],
        },
      ],
      0,
      null,
    );
    expect(toolSig1).not.toBe(toolSig2);
  });

  it("detects nested scrollable ancestors with upward room while excluding boundary (H3)", () => {
    const boundary: ScrollableElementLike = {
      parentElement: null,
      scrollHeight: 2000,
      clientHeight: 600,
      scrollTop: 1400,
    };
    const makeEl = (
      parentElement: ScrollableElementLike | null,
      scrollHeight: number,
      clientHeight: number,
      scrollTop: number,
      overflowY: string,
    ): ScrollableElementLike & { overflowY: string } => ({
      parentElement,
      scrollHeight,
      clientHeight,
      scrollTop,
      overflowY,
    });

    const getOverflow = (el: ScrollableElementLike) =>
      (el as ScrollableElementLike & { overflowY?: string }).overflowY ?? "visible";

    // Target is boundary itself -> never blocks main list
    expect(
      hasScrollableAncestorWithUpwardRoom(boundary as unknown as EventTarget, boundary, getOverflow),
    ).toBe(false);

    for (const overflow of ["auto", "scroll", "overlay"]) {
      const inner = makeEl(boundary, 400, 150, 40, overflow);
      const deepChild = makeEl(inner, 20, 20, 0, "visible");
      const textNode: ScrollableElementLike = {
        nodeType: 3,
        parentElement: inner,
        scrollHeight: 0,
        clientHeight: 0,
        scrollTop: 0,
      };
      expect(
        hasScrollableAncestorWithUpwardRoom(deepChild as unknown as EventTarget, boundary, getOverflow),
      ).toBe(true);
      expect(
        hasScrollableAncestorWithUpwardRoom(textNode as unknown as EventTarget, boundary, getOverflow),
      ).toBe(true);
    }

    // At scrollTop === 0 -> no upward room, allow scroll chaining to main list
    const innerAtTop = makeEl(boundary, 400, 150, 0, "auto");
    expect(
      hasScrollableAncestorWithUpwardRoom(innerAtTop as unknown as EventTarget, boundary, getOverflow),
    ).toBe(false);

    // Non-scrollable height (<= clientHeight + 1) -> false
    const innerFits = makeEl(boundary, 151, 150, 10, "auto");
    expect(
      hasScrollableAncestorWithUpwardRoom(innerFits as unknown as EventTarget, boundary, getOverflow),
    ).toBe(false);

    // Non-scrolling overflow -> false
    const innerHidden = makeEl(boundary, 400, 150, 40, "hidden");
    expect(
      hasScrollableAncestorWithUpwardRoom(innerHidden as unknown as EventTarget, boundary, getOverflow),
    ).toBe(false);
  });

  it("uses a single consistent threshold for reattach and jump button visibility (M5)", () => {
    const justInside = resolveScrollFollowOnScroll({
      currentlyPinned: false,
      jumpingToBottom: false,
      scrollTop: 1200 - 600 - PIN_REATTACH_THRESHOLD_PX,
      prevScrollTop: 500,
      scrollHeight: 1200,
      clientHeight: 600,
    });
    expect(justInside).toEqual({
      pinned: true,
      jumpingToBottom: false,
      showScrollButton: false,
    });

    const justOutside = resolveScrollFollowOnScroll({
      currentlyPinned: false,
      jumpingToBottom: false,
      scrollTop: 1200 - 600 - (PIN_REATTACH_THRESHOLD_PX + 1),
      prevScrollTop: 500,
      scrollHeight: 1200,
      clientHeight: 600,
    });
    expect(justOutside).toEqual({
      pinned: false,
      jumpingToBottom: false,
      showScrollButton: true,
    });

    const smallUpward = resolveScrollFollowOnScroll({
      currentlyPinned: true,
      jumpingToBottom: false,
      scrollTop: 580,
      prevScrollTop: 600,
      scrollHeight: 1200,
      clientHeight: 600,
    });
    expect(smallUpward).toEqual({
      pinned: false,
      jumpingToBottom: false,
      showScrollButton: false,
    });

    expect(scrollHelperSrc).not.toContain("BOTTOM_BUTTON_THRESHOLD_PX");
    expect(messageListSrc).toContain("hasScrollableAncestorWithUpwardRoom(event.target, el)");
    expect(messageListSrc).toContain("now >= programmaticScrollUntilRef.current");
    expect(messageListSrc).not.toMatch(/onWheel=\{\(event\) => \{[\s\S]{0,400}setShowJumpButton\(true\);\s*\}\s*\}\s*\}\s*onPointerDown/);
  });
});
