import { describe, expect, it } from "vitest";
import { boundedPopover } from "./use-bounded-popover";

describe("boundedPopover", () => {
  const bounds = { left: 100, right: 700, top: 100, bottom: 500 };

  it("opens below when bottom placement has ample space and clamps left alignment inside bounds", () => {
    const anchor = { left: 120, right: 380, top: 130, bottom: 166 };
    const layout = boundedPopover(bounds, anchor, 320, "left", "bottom");
    expect(layout.width).toBe(320);
    expect(layout.left).toBe(0);
    expect(layout.top).toBe("calc(100% + 6px)");
    expect(layout.bottom).toBe("auto");
    expect(layout.maxHeight).toBe(320);
  });

  it("flips upward when bottom placement lacks room and there is more space above", () => {
    const anchor = { left: 120, right: 380, top: 430, bottom: 466 };
    const layout = boundedPopover(bounds, anchor, 320, "left", "bottom");
    expect(layout.top).toBe("auto");
    expect(layout.bottom).toBe("calc(100% + 6px)");
    expect(layout.maxHeight).toBe(316);
  });

  it("flips downward when top placement lacks room and there is more space below", () => {
    const anchor = { left: 120, right: 240, top: 150, bottom: 178 };
    const layout = boundedPopover(bounds, anchor, 236, "left", "top");
    expect(layout.top).toBe("calc(100% + 6px)");
    expect(layout.bottom).toBe("auto");
    expect(layout.maxHeight).toBe(308);
  });

  it("shifts right-aligned and left-aligned panels horizontally so neither clips past container edges", () => {
    const nearLeft = { left: 112, right: 180, top: 440, bottom: 468 };
    const rightAligned = boundedPopover(bounds, nearLeft, 304, "right", "top");
    expect(nearLeft.left + rightAligned.left).toBe(108);
    expect(rightAligned.width).toBe(304);

    const nearRight = { left: 600, right: 688, top: 440, bottom: 468 };
    const leftAligned = boundedPopover(bounds, nearRight, 316, "left", "top");
    expect(nearRight.left + leftAligned.left + leftAligned.width).toBe(692);
  });

  it("clamps width and maxHeight cleanly in narrow or tiny containers without negative values", () => {
    const narrow = { left: 10, right: 250, top: 20, bottom: 180 };
    const anchor = { left: 20, right: 120, top: 30, bottom: 58 };
    const layout = boundedPopover(narrow, anchor, 320, "left", "bottom");
    expect(layout.width).toBe(224);
    expect(layout.maxHeight).toBe(108);

    const tiny = { left: 0, right: 10, top: 0, bottom: 10 };
    const deg = boundedPopover(tiny, { left: 2, right: 8, top: 2, bottom: 8 }, 300, "left", "bottom");
    expect(deg.width).toBe(0);
    expect(deg.maxHeight).toBe(0);
  });
});
