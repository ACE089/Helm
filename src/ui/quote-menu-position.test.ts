import { describe, expect, it } from "vitest";
import { clampPopoverPosition, computeSelectionToolbarPosition } from "./quote-menu-position";

describe("quote-menu-position", () => {
  it("centers a wide selection toolbar and clamps it inside viewport bounds", () => {
    const centered = computeSelectionToolbarPosition({
      anchor: { centerX: 500, minTop: 220, maxBottom: 244, rootTop: 60, rootBottom: 700 },
      width: 260,
      height: 36,
      viewportWidth: 1000,
      viewportHeight: 800,
    });
    expect(centered).toEqual({ left: 370, top: 176 });

    const rightClamped = computeSelectionToolbarPosition({
      anchor: { centerX: 940, minTop: 220, maxBottom: 244, rootTop: 60, rootBottom: 700 },
      width: 260,
      height: 36,
      viewportWidth: 1000,
      viewportHeight: 800,
    });
    expect(rightClamped).toEqual({ left: 732, top: 176 });

    const leftClamped = computeSelectionToolbarPosition({
      anchor: { centerX: 40, minTop: 220, maxBottom: 244, rootTop: 60, rootBottom: 700 },
      width: 260,
      height: 36,
      viewportWidth: 1000,
      viewportHeight: 800,
    });
    expect(leftClamped).toEqual({ left: 8, top: 176 });
  });

  it("flips below the selection when there is not enough room above", () => {
    const below = computeSelectionToolbarPosition({
      anchor: { centerX: 300, minTop: 72, maxBottom: 96, rootTop: 60, rootBottom: 700 },
      width: 248,
      height: 36,
      viewportWidth: 900,
      viewportHeight: 800,
    });
    expect(below).toEqual({ left: 176, top: 104 });
  });

  it("clamps context and dropdown popovers cleanly near screen edges", () => {
    expect(
      clampPopoverPosition({
        x: 780,
        y: 580,
        width: 200,
        height: 160,
        viewportWidth: 800,
        viewportHeight: 600,
      }),
    ).toEqual({ left: 592, top: 432 });
  });
});
