import { expect, it } from "vitest";
import { maxSidebarWidth } from "./sidebar-width";

it("reserves up to 420px for the main pane while respecting the 480px limit", () => {
  expect(maxSidebarWidth(1440)).toBe(480);
  expect(maxSidebarWidth(900)).toBe(480);
  expect(maxSidebarWidth(860)).toBe(440);
  expect(maxSidebarWidth(600)).toBe(180);
  expect(maxSidebarWidth(400)).toBe(0);
});
