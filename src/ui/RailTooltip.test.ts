import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeRailTooltipPosition,
  RAIL_TOOLTIP_ENTER_DELAY_MS,
  RailTooltip,
  resetRailTooltipWarmState,
  resolveRailTooltipDelay,
} from "./RailTooltip";

afterEach(() => {
  resetRailTooltipWarmState();
});

describe("RailTooltip", () => {
  it("starts with the full hover dwell delay when no rail tooltip is warm", () => {
    expect(resolveRailTooltipDelay(10_000)).toBe(RAIL_TOOLTIP_ENTER_DELAY_MS);
  });

  it("places tooltips to the right of the anchor and clamps vertically inside the viewport", () => {
    expect(computeRailTooltipPosition({ right: 50, top: 100, height: 36 }, 800)).toEqual({
      left: 60,
      top: 118,
    });
    expect(computeRailTooltipPosition({ right: 50, top: 2, height: 10 }, 800)).toEqual({
      left: 60,
      top: 20,
    });
    expect(computeRailTooltipPosition({ right: 50, top: 790, height: 36 }, 800)).toEqual({
      left: 60,
      top: 780,
    });
  });

  it("renders trigger children cleanly without showing a tooltip on initial SSR render", () => {
    const html = renderToStaticMarkup(
      createElement(RailTooltip, {
        label: "定时消息",
        shortcut: "⌘K",
        children: createElement("button", { type: "button", "aria-label": "定时消息" }, "icon"),
      }),
    );
    expect(html).toContain('aria-label="定时消息"');
    expect(html).not.toContain('role="tooltip"');
  });
});
