import { describe, expect, it } from "vitest";
import { MAX_RENDERED, showNewer, showOlder, tailWindow, visibleRange } from "./window";

const ids = Array.from({ length: 100 }, (_, n) => "r" + n);

describe("Router transcript window", () => {
  it("starts with the newest ten rounds and a blank new topic", () => {
    expect(visibleRange(ids, tailWindow)).toEqual({ from: 90, to: 100 });
    expect(visibleRange(ids, tailWindow, 100)).toEqual({ from: 100, to: 100 });
    expect(visibleRange(ids, tailWindow, 95)).toEqual({ from: 95, to: 100 });
  });

  it("pages earlier rounds ten at a time and never renders more than the cap", () => {
    let w = tailWindow;
    const seen: number[] = [];
    for (let i = 0; i < 6; i++) {
      w = showOlder(ids, w);
      const { from, to } = visibleRange(ids, w);
      seen.push(to - from);
      expect(to - from).toBeLessThanOrEqual(MAX_RENDERED);
    }
    expect(seen).toEqual([20, 30, 30, 30, 30, 30]);
    expect(visibleRange(ids, w)).toEqual({ from: 30, to: 60 });
    expect(visibleRange(ids, showOlder(ids, showOlder(ids, showOlder(ids, showOlder(ids, showOlder(ids, w))))))).toEqual({ from: 0, to: 30 });
  });

  it("scrolls back down and returns to following the tail", () => {
    let w = tailWindow;
    for (let i = 0; i < 5; i++) w = showOlder(ids, w);
    for (let i = 0; i < 5; i++) w = showNewer(ids, w);
    expect(w.last).toBeNull();
    expect(visibleRange(ids, w).to).toBe(100);
  });

  it("keeps a reading position when new rows are appended", () => {
    const w = showOlder(ids, tailWindow);
    const more = [...ids, "r100", "r101"];
    expect(visibleRange(more, w).from).toBe(80);
    expect(visibleRange(more, w).to).toBe(102);
  });
});
