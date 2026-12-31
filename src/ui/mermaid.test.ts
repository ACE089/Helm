import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { Markdown } from "./Markdown";
import {
  INLINE_MAX_ZOOM,
  INLINE_MIN_ZOOM,
  clampInlineZoom,
  computeInlineFitZoom,
  computeInlineZoomScroll,
} from "./MermaidBlock";
import {
  clearDiagramCacheForTests,
  getDiagramSurfaceColor,
  isMermaidBlock,
  renderDiagram,
} from "./mermaid";

const flow = [
  "flowchart TD",
  '  A["准备<br/>连接服务"] --> B{"就绪？"}',
  '  B -- "是" --> C["发送"]',
  '  B -- "否" --> D["等待"]',
  '  subgraph S["批检"]',
  '    C --> E["完成"]',
  "  end",
  '  D -. "再次检查" .-> B',
  "  style D fill:#fff3cd,stroke:#d97706,stroke-width:2px",
].join("\n");

afterEach(() => {
  clearDiagramCacheForTests();
});

describe("chat Mermaid diagrams", () => {
  it.each(["mermaid", "", "text"])("recognizes %j fences and keeps a source fallback", language => {
    const text = "```" + language + "\n" + flow + "\n```";
    const render = (props: { streaming?: boolean; hideImages?: boolean }) =>
      renderToStaticMarkup(createElement(Markdown, { text, ...props }));
    expect(render({})).toContain("复制源码");
    expect(render({})).toContain("flowchart TD");
    expect(render({ streaming: true })).not.toContain("复制源码");
    expect(render({ hideImages: true })).not.toContain("复制源码");
  });

  it("leaves unrelated code blocks alone and detects standard Mermaid diagram types", () => {
    expect(isMermaidBlock(flow, "hljs language-ts")).toBe(false);
    expect(isMermaidBlock("graph = {}")).toBe(false);
    expect(isMermaidBlock("sequenceDiagram\nA->>B: Hello")).toBe(true);
    expect(isMermaidBlock("stateDiagram-v2\n[*] --> Ready")).toBe(true);
    expect(isMermaidBlock("erDiagram\nUSER ||--o{ ORDER : places")).toBe(true);
    expect(isMermaidBlock("classDiagram\nclass Foo")).toBe(true);
    expect(isMermaidBlock("---\ntitle: Demo\n---\nflowchart LR\nA --> B")).toBe(true);
  });

  it("renders standalone styled SVGs for light and dark themes with rounded boxes and CJK labels", async () => {
    const light = await renderDiagram(flow, "light");
    const lightSvg = new TextDecoder().decode(Uint8Array.from(atob(light.image.data!), c => c.charCodeAt(0)));
    expect(light.width).toBeGreaterThan(0);
    expect(light.height).toBeGreaterThan(0);
    expect(light.theme).toBe("light");
    expect(lightSvg).toContain("准备</tspan>");
    expect(lightSvg).toContain("连接服务");
    expect(lightSvg).toContain("再次检查");
    expect(lightSvg).toContain("#fff3cd");
    expect(lightSvg).toContain("#d97706");
    expect(lightSvg).toContain(`fill="${getDiagramSurfaceColor("light")}"`);
    expect(lightSvg).toContain('rx="8" ry="8"');
    expect(lightSvg).toContain('rx="12" ry="12"');
    expect(lightSvg).not.toContain("<foreignObject");
    expect(lightSvg).toMatch(/<svg[^>]* width="\d+" height="\d+"/);

    const dark = await renderDiagram(flow, "dark");
    const darkSvg = new TextDecoder().decode(Uint8Array.from(atob(dark.image.data!), c => c.charCodeAt(0)));
    expect(dark.theme).toBe("dark");
    expect(darkSvg).toContain(`fill="${getDiagramSurfaceColor("dark")}"`);
    expect(darkSvg).not.toContain("<foreignObject");

    // Repeated render for same text & theme returns cached result.
    expect(await renderDiagram(flow, "dark")).toBe(dark);
  });

  it("rejects invalid or oversized input for the code fallback", async () => {
    await expect(renderDiagram("flowchart TD\n A --> [")).rejects.toThrow();
    await expect(renderDiagram("flowchart LR\n A[" + "x".repeat(50_000) + "]")).rejects.toThrow();
  });

  it("clamps inline zoom, computes fit scale, and keeps focal point anchored when zooming", () => {
    expect(clampInlineZoom(0.05)).toBe(INLINE_MIN_ZOOM);
    expect(clampInlineZoom(10)).toBe(INLINE_MAX_ZOOM);
    expect(clampInlineZoom(Number.NaN)).toBe(1);

    // Wide horizontal diagram fits proportionally without upscaling small diagrams.
    expect(computeInlineFitZoom(1400, 300, 732, 500, 16)).toBeCloseTo(0.5);
    expect(computeInlineFitZoom(300, 200, 732, 500, 16)).toBe(1);

    // Centered diagram zooming in around center stays centered in both axes.
    const centered = computeInlineZoomScroll({
      diagramWidth: 400,
      diagramHeight: 300,
      prevZoom: 1,
      nextZoom: 2,
      scrollLeft: 0,
      scrollTop: 0,
      clientWidth: 700,
      clientHeight: 500,
      anchorX: 350,
      anchorY: 250,
      padding: 16,
    });
    expect(centered.scrollLeft).toBeCloseTo((832 - 700) / 2);
    expect(centered.scrollTop).toBeCloseTo((632 - 500) / 2);

    // Overflowing diagram zooming in around an off-center cursor keeps that point fixed.
    const focal = computeInlineZoomScroll({
      diagramWidth: 1000,
      diagramHeight: 800,
      prevZoom: 1,
      nextZoom: 2,
      scrollLeft: 100,
      scrollTop: 50,
      clientWidth: 600,
      clientHeight: 400,
      anchorX: 200,
      anchorY: 150,
      padding: 16,
    });
    // u = 100 + 200 - 16 = 284 -> next scrollLeft = 16 + 284 * 2 - 200 = 384
    // v = 50 + 150 - 16 = 184 -> next scrollTop = 16 + 184 * 2 - 150 = 234
    expect(focal.scrollLeft).toBeCloseTo(384);
    expect(focal.scrollTop).toBeCloseTo(234);
  });
});
