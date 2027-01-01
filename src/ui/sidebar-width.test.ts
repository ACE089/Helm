import { expect, it } from "vitest";
import { GROUPED_RAIL_WIDTH, maxGroupedRailContentWidth, maxSidebarWidth } from "./sidebar-width";

it("reserves up to 420px for the main pane while respecting the 480px limit", () => {
  expect(maxSidebarWidth(1440)).toBe(480);
  expect(maxSidebarWidth(900)).toBe(480);
  expect(maxSidebarWidth(860)).toBe(440);
  expect(maxSidebarWidth(600)).toBe(180);
  expect(maxSidebarWidth(400)).toBe(0);
});

it("accounts for the left icon rail width when computing grouped rail content width", () => {
  expect(maxGroupedRailContentWidth(1440)).toBe(480);
  expect(maxGroupedRailContentWidth(860)).toBe(440 - GROUPED_RAIL_WIDTH);
  expect(maxGroupedRailContentWidth(600)).toBe(180 - GROUPED_RAIL_WIDTH);
  expect(maxGroupedRailContentWidth(400)).toBe(0);
});
