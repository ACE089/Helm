import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { IconHarnessAntigravity, IconHarnessClaude, IconSubagent, SubagentAvatar } from "./Icons";

describe("IconHarnessClaude", () => {
  it("renders the terracotta coral brand starburst without inheriting currentColor", () => {
    const html = renderToStaticMarkup(createElement(IconHarnessClaude));

    expect(html).toContain('width="16"');
    expect(html).toContain('height="16"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('class="shrink-0"');
    expect(html).toContain('fill="#D97757"');
    expect(html).not.toContain("currentColor");
  });

  it("scales cleanly with custom size and preserves shrink-0 alongside caller className", () => {
    for (const size of [11, 13.5, 14, 16]) {
      const html = renderToStaticMarkup(
        createElement(IconHarnessClaude, { size, className: "shrink-0 text-subtle" }),
      );
      expect(html).toContain(`width="${size}"`);
      expect(html).toContain(`height="${size}"`);
      expect(html).toContain('class="shrink-0 text-subtle"');
      expect(html).toContain('fill="#D97757"');
    }
  });
});

describe("IconHarnessAntigravity", () => {
  it("renders a borderless rainbow arch without a white rounded-square background box", () => {
    const html = renderToStaticMarkup(createElement(IconHarnessAntigravity));

    expect(html).toContain('width="16"');
    expect(html).toContain('height="16"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('class="shrink-0"');
    expect(html).not.toContain('fill="#FFFFFF"');
    expect(html).not.toContain('stroke="#111827"');
    expect(html).toContain("<defs>");
    expect(html).toContain("<clipPath");
    expect(html).toContain("<linearGradient");
    expect(html).toContain("<radialGradient");
    expect(html).toContain("#4B92F7");
    expect(html).toContain("#A4DC5D");
    expect(html).toContain("#F8614B");
    expect(html).toContain("#FFC74E");
    expect(html).not.toContain("currentColor");
  });

  it("scales cleanly with custom size and preserves shrink-0 alongside caller className", () => {
    for (const size of [11, 13.5, 14, 16]) {
      const html = renderToStaticMarkup(
        createElement(IconHarnessAntigravity, { size, className: "text-muted" }),
      );
      expect(html).toContain(`width="${size}"`);
      expect(html).toContain(`height="${size}"`);
      expect(html).toContain('class="shrink-0 text-muted"');
    }
  });

  it("assigns unique SVG defs IDs across multiple instances via useId", () => {
    const html = renderToStaticMarkup(
      createElement(
        Fragment,
        null,
        createElement(IconHarnessAntigravity, { size: 11 }),
        createElement(IconHarnessAntigravity, { size: 14 }),
        createElement(IconHarnessAntigravity, { size: 16 }),
      ),
    );

    const ids = Array.from(html.matchAll(/\sid="([^"]+)"/g), (match) => match[1]);
    expect(ids.length).toBe(15);
    expect(new Set(ids).size).toBe(ids.length);

    const clipIds = ids.filter((id) => id.startsWith("agy-arch-"));
    expect(clipIds).toHaveLength(3);
    for (const clipId of clipIds) {
      expect(html).toContain(`clip-path="url(#${clipId})"`);
    }
  });
});

describe("IconSubagent & SubagentAvatar", () => {
  it("renders monochrome cute robot icon with currentColor", () => {
    const html = renderToStaticMarkup(createElement(IconSubagent, { size: 15, className: "text-muted" }));
    expect(html).toContain('width="15"');
    expect(html).toContain('height="15"');
    expect(html).toContain('stroke="currentColor"');
    expect(html).toContain('class="shrink-0 text-muted"');
  });

  it("renders colorful deterministic robot avatars with unique gradient IDs", () => {
    const html = renderToStaticMarkup(
      createElement(
        Fragment,
        null,
        createElement(SubagentAvatar, { seed: "agent-a", size: 20, active: true }),
        createElement(SubagentAvatar, { seed: "agent-b", size: 22 }),
        createElement(SubagentAvatar, { seed: "agent-c", size: 18 }),
      ),
    );
    const ids = Array.from(html.matchAll(/\sid="([^"]+)"/g), (match) => match[1]);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    expect(html).toContain("<linearGradient");
    expect(html).not.toContain("currentColor");
  });
});
