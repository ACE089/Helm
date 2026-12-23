import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { groupChatItems } from "../chat/turn-groups";
import { MessageWindow, messageWindow, rowAt } from "./MessageWindow";

describe("long conversation rendering", () => {
  it("renders small histories intact and overscans both edges of a tall viewport", () => {
    expect(messageWindow(70, 23, 36)).toEqual({ start: 0, end: 70 });
    expect(messageWindow(600, 0, 3)).toEqual({ start: 0, end: 14 });
    expect(messageWindow(600, 60, 90)).toEqual({ start: 50, end: 101 });
    expect(messageWindow(600, 597, 599)).toEqual({ start: 587, end: 600 });
  });

  it("preserves all navigation anchors and mounts offscreen search hits and the live tail", () => {
    const entries = groupChatItems(Array.from({length: 600}, (_, i) => ({
      kind: "user", text: "question", images: [], id: "q" + i,
    })), false);
    const render = (full: boolean, initialRow?: number) => renderToStaticMarkup(createElement(MessageWindow, {
      entries, target: 40, full, initialRow,
      renderEntry: i => createElement("div", { key: "q" + i, className: "chat-question" }, "mounted:" + i),
    }));
    const html = render(false);
    expect(html.match(/chat-question/g)).toHaveLength(600);
    expect(html.match(/mounted:/g)?.length).toBeLessThan(35);
    expect(html).toContain("mounted:40<");
    expect(html).toContain("mounted:599<");
    expect(html).toContain('data-chat-turn-index="135"');
    expect(render(false, 135)).toContain("mounted:135<");
    expect(render(true).match(/mounted:/g)).toHaveLength(600);
  });

  it("anchors inside long answers and clamps beyond the last row", () => {
    const rows = [70, 1700, 1820].map(bottom => ({ getBoundingClientRect: () => ({ bottom }) })) as unknown as HTMLCollection;
    expect(rowAt(rows, -1)).toBe(0);
    expect(rowAt(rows, 1320)).toBe(1);
    expect(rowAt(rows, 1900)).toBe(2);
  });

  it("initializes the window cleanly when async replay arrives or live turns cross the threshold", () => {
    const makeEntries = (n: number) => groupChatItems(Array.from({ length: n }, (_, i) => ({
      kind: "user", text: "q" + i, images: [], id: "q" + i,
    })), false);
    const noop = () => null;

    // Async replay: mounted empty (0 entries), then 600 entries arrive with a restored anchor.
    const emptyState = { start: 0, end: 0, count: 0 };
    const replayed = MessageWindow.getDerivedStateFromProps(
      { entries: makeEntries(600), full: false, initialRow: 135, target: -1, renderEntry: noop },
      emptyState,
    );
    expect(replayed).toEqual({ start: 125, end: 154, count: 600 });

    // Live growth crossing WINDOW_THRESHOLD (100 -> 101): keeps visible tail mounted.
    const atThreshold = { start: 0, end: 100, count: 100 };
    const crossed = MessageWindow.getDerivedStateFromProps(
      { entries: makeEntries(101), full: false, target: -1, renderEntry: noop },
      atThreshold,
    );
    expect(crossed).toEqual({ start: 73, end: 101, count: 101 });

    // Shrinking back below threshold restores full unvirtualized range.
    const shrunk = MessageWindow.getDerivedStateFromProps(
      { entries: makeEntries(50), full: false, target: -1, renderEntry: noop },
      crossed!,
    );
    expect(shrunk).toEqual({ start: 0, end: 50, count: 50 });
  });
});
