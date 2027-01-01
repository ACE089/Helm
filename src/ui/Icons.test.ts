import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { IconAppearance, IconAutomation, IconCompose, IconGlass, IconKeyboard, IconTarget, IconTasks, IconUsage } from "./Icons";

describe("navigation and settings icons", () => {
  for (const Icon of [IconCompose, IconTasks, IconUsage, IconAutomation, IconAppearance, IconKeyboard, IconGlass]) {
    it(`${Icon.name} scales, inherits colour and leaves the button in charge of its name`, () => {
      const svg = renderToStaticMarkup(createElement(Icon, { size: 18, className: "shrink-0 text-muted" }));
      expect(svg).toContain('width="18" height="18" viewBox="0 0 24 24"');
      expect(svg).toContain('class="shrink-0 text-muted"');
      expect(svg).toContain('stroke="currentColor"');
      expect(svg).toContain('stroke-width="1.5"');
      expect(svg).toContain('stroke-linejoin="round"');
      expect(svg).toContain('aria-hidden="true"');
      expect(svg).toMatch(/<(path|rect|circle|ellipse|polygon|polyline|line)\b/);
    });
  }
  it("fills the target only while active", () => {
    expect(renderToStaticMarkup(createElement(IconTarget, { active: false }))).not.toContain('fill="currentColor"');
    expect(renderToStaticMarkup(createElement(IconTarget, { active: true }))).toContain('fill="currentColor"');
  });
});
