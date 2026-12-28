import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./Markdown";
import { isMermaidBlock, renderDiagram } from "./mermaid";

const flow = [
  "flowchart TD",
  '  A["准备<br/>连接服务"] --> B{"就绪？"}',
  '  B -- "是" --> C["发送"]',
  '  B -- "否" --> D["等待"]',
  '  D -. "再次检查" .-> B',
  "  style D fill:#fff3cd,stroke:#d97706,stroke-width:2px",
].join("\n");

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

  it("leaves unrelated code blocks alone", () => {
    expect(isMermaidBlock(flow, "hljs language-ts")).toBe(false);
    expect(isMermaidBlock("graph = {}")).toBe(false);
    expect(isMermaidBlock("sequenceDiagram\nA->>B: Hello")).toBe(true);
  });

  it("renders a standalone styled SVG with CJK labels and line breaks", async () => {
    const { image, width } = await renderDiagram(flow);
    const svg = new TextDecoder().decode(Uint8Array.from(atob(image.data!), c => c.charCodeAt(0)));
    expect(width).toBeGreaterThan(0);
    expect(svg).toContain("准备</tspan>");
    expect(svg).toContain("连接服务");
    expect(svg).toContain("再次检查");
    expect(svg).toContain("#fff3cd");
    expect(svg).toContain("#d97706");
    expect(svg).not.toContain("<foreignObject");
    expect(svg).toMatch(/<svg[^>]* width="\d+" height="\d+"/);
  });

  it("rejects invalid or oversized input for the code fallback", async () => {
    await expect(renderDiagram("flowchart TD\n A --> [")).rejects.toThrow();
    await expect(renderDiagram("flowchart LR\n A[" + "x".repeat(50_000) + "]")).rejects.toThrow();
  });
});
