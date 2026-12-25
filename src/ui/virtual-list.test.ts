import { describe, expect, it } from "vitest";
import { computeScrollTopForIndex, computeVirtualRange } from "./virtual-list";

describe("virtual-list", () => {
  describe("computeVirtualRange", () => {
    it("handles empty lists cleanly", () => {
      expect(
        computeVirtualRange({
          scrollTop: 100,
          viewportHeight: 400,
          totalCount: 0,
          itemHeight: 20,
        }),
      ).toEqual({
        virtualized: false,
        startIndex: 0,
        endIndex: 0,
        topSpacerPx: 0,
        bottomSpacerPx: 0,
        totalHeightPx: 0,
      });

      expect(
        computeVirtualRange({
          scrollTop: 0,
          viewportHeight: 400,
          totalCount: -5,
          itemHeight: 20,
        }).totalHeightPx,
      ).toBe(0);
    });

    it("does not virtualize lists at or below threshold", () => {
      const atThreshold = computeVirtualRange({
        scrollTop: 200,
        viewportHeight: 400,
        totalCount: 200,
        itemHeight: 20,
      });
      expect(atThreshold).toEqual({
        virtualized: false,
        startIndex: 0,
        endIndex: 200,
        topSpacerPx: 0,
        bottomSpacerPx: 0,
        totalHeightPx: 4000,
      });
    });

    it("falls back to ssrCount when viewportHeight is 0 on large lists", () => {
      const range = computeVirtualRange({
        scrollTop: 0,
        viewportHeight: 0,
        totalCount: 1000,
        itemHeight: 20,
        ssrCount: 120,
      });
      expect(range).toEqual({
        virtualized: true,
        startIndex: 0,
        endIndex: 120,
        topSpacerPx: 0,
        bottomSpacerPx: 880 * 20,
        totalHeightPx: 1000 * 20,
      });
    });

    it("quantizes range to multiples of step so small scrolls return identical bounds", () => {
      // At scrollTop 2100..2220 (itemHeight 20): rawStart 65..71 -> 64, rawEnd 165..171 -> 176
      const a = computeVirtualRange({
        scrollTop: 2100,
        viewportHeight: 400,
        totalCount: 2000,
        itemHeight: 20,
        overscan: 40,
        step: 16,
      });
      const b = computeVirtualRange({
        scrollTop: 2220,
        viewportHeight: 400,
        totalCount: 2000,
        itemHeight: 20,
        overscan: 40,
        step: 16,
      });
      expect(a.virtualized).toBe(true);
      expect(a.startIndex % 16).toBe(0);
      expect(a.endIndex % 16).toBe(0);
      expect(b).toEqual(a);
    });

    it("preserves exact height and coverage invariants across scroll positions and overscroll", () => {
      const totalCount = 1537;
      const itemHeight = 22;
      const viewportHeight = 480;
      const overscan = 40;
      const step = 16;
      const totalHeightPx = totalCount * itemHeight;

      const scrollPositions = [
        -100,
        0,
        15,
        350,
        1024,
        12_345,
        totalHeightPx - viewportHeight,
        totalHeightPx + 5000,
      ];

      for (const scrollTop of scrollPositions) {
        const range = computeVirtualRange({
          scrollTop,
          viewportHeight,
          totalCount,
          itemHeight,
          overscan,
          step,
        });
        expect(range.virtualized).toBe(true);
        expect(range.startIndex).toBeGreaterThanOrEqual(0);
        expect(range.endIndex).toBeLessThanOrEqual(totalCount);
        expect(range.startIndex).toBeLessThan(range.endIndex);
        expect(range.totalHeightPx).toBe(totalHeightPx);
        expect(
          range.topSpacerPx +
            (range.endIndex - range.startIndex) * itemHeight +
            range.bottomSpacerPx,
        ).toBe(totalHeightPx);

        const clampedScroll = Math.min(Math.max(0, scrollTop), Math.max(0, totalHeightPx - viewportHeight));
        const rawStart = Math.max(0, Math.floor(clampedScroll / itemHeight) - overscan);
        const rawEnd = Math.min(
          totalCount,
          Math.ceil((clampedScroll + viewportHeight) / itemHeight) + overscan,
        );
        expect(range.startIndex).toBeLessThanOrEqual(rawStart);
        expect(range.endIndex).toBeGreaterThanOrEqual(rawEnd);
      }
    });
  });

  describe("computeScrollTopForIndex", () => {
    it("aligns center, start, and clamps to valid scroll bounds", () => {
      expect(
        computeScrollTopForIndex({
          index: 50,
          itemHeight: 20,
          viewportHeight: 200,
          totalCount: 500,
          align: "center",
        }),
      ).toBe(910);

      expect(
        computeScrollTopForIndex({
          index: 50,
          itemHeight: 20,
          viewportHeight: 200,
          totalCount: 500,
          align: "start",
          paddingTop: 12,
        }),
      ).toBe(1012);

      // Clamp near top
      expect(
        computeScrollTopForIndex({
          index: 0,
          itemHeight: 20,
          viewportHeight: 200,
          totalCount: 500,
          align: "center",
        }),
      ).toBe(0);

      // Clamp near bottom
      expect(
        computeScrollTopForIndex({
          index: 499,
          itemHeight: 20,
          viewportHeight: 200,
          totalCount: 500,
          align: "center",
        }),
      ).toBe(500 * 20 - 200);
    });

    it("keeps currentScrollTop unchanged for nearest when already visible, else scrolls minimally", () => {
      // Item 15: [300, 320], viewport [200, 400] -> already visible
      expect(
        computeScrollTopForIndex({
          index: 15,
          itemHeight: 20,
          viewportHeight: 200,
          totalCount: 100,
          align: "nearest",
          currentScrollTop: 200,
        }),
      ).toBe(200);

      // Item 5: [100, 120] is above [200, 400] -> scroll up to 100
      expect(
        computeScrollTopForIndex({
          index: 5,
          itemHeight: 20,
          viewportHeight: 200,
          totalCount: 100,
          align: "nearest",
          currentScrollTop: 200,
        }),
      ).toBe(100);

      // Item 25: [500, 520] is below [200, 400] -> scroll down to 320
      expect(
        computeScrollTopForIndex({
          index: 25,
          itemHeight: 20,
          viewportHeight: 200,
          totalCount: 100,
          align: "nearest",
          currentScrollTop: 200,
        }),
      ).toBe(320);
    });

    it("returns 0 for empty lists", () => {
      expect(
        computeScrollTopForIndex({
          index: 0,
          itemHeight: 20,
          viewportHeight: 200,
          totalCount: 0,
        }),
      ).toBe(0);
    });
  });
});
