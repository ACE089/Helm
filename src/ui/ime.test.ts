import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isImeComposing, useImeGuard } from "./ime";

afterEach(() => {
  vi.useRealTimers();
});

describe("isImeComposing", () => {
  it("recognizes native and React composition flags and legacy key codes", () => {
    expect(isImeComposing({ isComposing: true })).toBe(true);
    expect(isImeComposing({ nativeEvent: { isComposing: true } })).toBe(true);
    expect(isImeComposing({ keyCode: 229 })).toBe(true);
    expect(isImeComposing({ nativeEvent: { keyCode: 229 } })).toBe(true);
    expect(isImeComposing({ isComposing: false, keyCode: 13, nativeEvent: { isComposing: false } })).toBe(false);
  });
});

describe("useImeGuard", () => {
  it("blocks composition, WebKit 229, Process, and post-composition Enter within 150ms", () => {
    vi.useFakeTimers();
    let guard!: ReturnType<typeof useImeGuard>;
    function Harness() {
      guard = useImeGuard();
      return null;
    }
    renderToStaticMarkup(createElement(Harness));

    const plainEnter = { key: "Enter", keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } };
    expect(guard.isImeEvent(plainEnter)).toBe(false);

    // WebKit keyCode 229 and Process key.
    expect(
      guard.isImeEvent({ key: "Enter", keyCode: 229, nativeEvent: { isComposing: false, keyCode: 229 } }),
    ).toBe(true);
    expect(
      guard.isImeEvent({ key: "Process", keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } }),
    ).toBe(true);

    // Active composition.
    guard.onCompositionStart();
    expect(guard.isImeEvent(plainEnter)).toBe(true);

    // Post-composition Enter inside 150ms window is blocked.
    guard.onCompositionEnd();
    vi.advanceTimersByTime(50);
    expect(guard.isImeEvent(plainEnter)).toBe(true);
    expect(
      guard.isImeEvent({ key: "a", keyCode: 65, nativeEvent: { isComposing: false, keyCode: 65 } }),
    ).toBe(false);

    // Normal Enter after the window passes through.
    vi.advanceTimersByTime(150);
    expect(guard.isImeEvent(plainEnter)).toBe(false);
  });
});
