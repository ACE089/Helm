import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { Markdown } from "./Markdown";
import { getDiagramSurfaceColor } from "./mermaid";
import {
  charDisplayWidth,
  clearTextDiagramCacheForTests,
  isSvgDiagramBlock,
  isTextBoxDiagram,
  renderSvgDiagram,
  renderTextBoxDiagram,
} from "./text-diagram";

const archNested = [
  "┌────────────────────────────────────────────────────────┐",
  "│                     Helm Frontend                      │",
  "│  ┌──────────────────┐        ┌──────────────────┐      │",
  "│  │    Chat Stream   │ ─────▶ │  Diagram Viewer  │      │",
  "│  └────────┬─────────┘        └────────┬─────────┘      │",
  "└───────────┼───────────────────────────┼────────────────┘",
  "            │                           │",
  "            ▼                           ▼",
  "┌───────────────────────────┐  ┌─────────────────────────┐",
  "│     Local Session Store   │  │     Media Lightbox      │",
  "│     (Zustand / SQLite)    │  │   (Focal Zoom & Pan)    │",
  "└───────────────────────────┘  └─────────────────────────┘",
].join("\n");

const cjkWithInlinePillAndDrift = [
  "┌── 后端服务层 ──────────────────────────────────────────────┐",
  "│  ┌───────────────────────┐               ┌───────────────┐ │",
  "│  │  第一行：校验权限     │ ── 鉴权通过 ──▶ │  查询缓存    │ │",
  "│  │  第二行：解析 SQL      │               │  (Redis)      │ │",
  "│  └───────────────────────┘               └───────────────┘ │",
  "└────────────────────────────────────────────────────────────┘",
].join("\n");

const asciiFlow = [
  "+--------------------+       +--------------------+",
  "|   Client Request   | ----> |    API Gateway     |",
  "+--------------------+       +--------------------+",
  "                                       |",
  "                                       v",
  "+--------------------+       +--------------------+",
  "|   Response Cache   | <---- |   Worker Service   |",
  "+--------------------+       +--------------------+",
].join("\n");

const dividedLayered = [
  "┌────────────────────────────────────────┐",
  "│              API 接入层                │",
  "├─────────────┬────────────┬─────────────┤",
  "│    鉴权     │    路由    │    限流     │",
  "└─────────────┴────────────┴─────────────┘",
  "                    ▼",
  "┌────────────────────────────────────────┐",
  "│             核心执行引擎               │",
  "│  - 异步任务调度                        │",
  "│  - 流式事件分发                        │",
  "└────────────────────────────────────────┘",
].join("\n");

const dirTree = [
  "src/",
  "├── ui/",
  "│   ├── Markdown.tsx",
  "│   └── MermaidBlock.tsx",
  "└── app-store.ts",
].join("\n");

const cliTable = [
  "┌──────────┬──────────┬──────────┐",
  "│ 名称     │ 状态     │ 耗时     │",
  "├──────────┼──────────┼──────────┤",
  "│ build    │ passed   │ 1.2s     │",
  "│ test     │ passed   │ 3.4s     │",
  "└──────────┴──────────┴──────────┘",
].join("\n");

const singleCallout = [
  "┌────────────────────────┐",
  "│  这是一段普通提示文本  │",
  "└────────────────────────┘",
].join("\n");

function decodeSvg(data?: string): string {
  return new TextDecoder().decode(Uint8Array.from(atob(data!), (c) => c.charCodeAt(0)));
}

afterEach(() => {
  clearTextDiagramCacheForTests();
});

describe("text-based box-drawing diagrams", () => {
  it("computes monospace display widths accurately for ASCII, box drawing, and CJK", () => {
    expect(charDisplayWidth("a")).toBe(1);
    expect(charDisplayWidth("─")).toBe(1);
    expect(charDisplayWidth("▶")).toBe(1);
    expect(charDisplayWidth("中")).toBe(2);
    expect(charDisplayWidth("（")).toBe(2);
  });

  it("detects Unicode, CJK-drifted, nested, divided, and pure-ASCII box diagrams only in text fences", () => {
    for (const sample of [archNested, cjkWithInlinePillAndDrift, asciiFlow, dividedLayered]) {
      expect(isTextBoxDiagram(sample, "")).toBe(true);
      expect(isTextBoxDiagram(sample, "language-text")).toBe(true);
      expect(isTextBoxDiagram(sample, "language-plaintext")).toBe(true);
      expect(isTextBoxDiagram(sample, "language-ascii")).toBe(true);
      expect(isTextBoxDiagram(sample, "hljs language-ts")).toBe(false);
      expect(isTextBoxDiagram(sample, "hljs language-rust")).toBe(false);
    }
  });

  it("excludes directory trees, standalone CLI tables, single callout frames, and plain text", () => {
    expect(isTextBoxDiagram(dirTree)).toBe(false);
    expect(isTextBoxDiagram(cliTable)).toBe(false);
    expect(isTextBoxDiagram(singleCallout)).toBe(false);
    expect(isTextBoxDiagram("self-hosted -> v1.0\na > b | c")).toBe(false);
  });

  it("renders nested containers, CJK labels, inline pills, dividers, and light/dark themes cleanly", () => {
    const light = renderTextBoxDiagram(cjkWithInlinePillAndDrift, "light");
    expect(light).not.toBeNull();
    const lightSvg = decodeSvg(light!.image.data);
    expect(light!.width).toBeGreaterThan(100);
    expect(light!.height).toBeGreaterThan(80);
    expect(lightSvg).toContain(`fill="${getDiagramSurfaceColor("light")}"`);
    expect(lightSvg).toContain("后端服务层");
    expect(lightSvg).toContain("第一行：校验权限");
    expect(lightSvg).toContain("第二行：解析 SQL");
    expect(lightSvg).toContain("查询缓存");
    expect(lightSvg).toContain("(Redis)");
    expect(lightSvg).toContain("鉴权通过");
    expect(lightSvg).toContain('class="text-diagram-edge-label"');
    expect(lightSvg).toContain('class="text-diagram-container"');
    expect(lightSvg).not.toContain("<foreignObject");
    // No stray border character leaked into the drifted right box's text.
    expect(lightSvg).not.toContain("查询缓存 │");

    const dark = renderTextBoxDiagram(archNested, "dark");
    expect(dark).not.toBeNull();
    const darkSvg = decodeSvg(dark!.image.data);
    expect(darkSvg).toContain(`fill="${getDiagramSurfaceColor("dark")}"`);
    expect(darkSvg).toContain("Helm Frontend");
    expect(darkSvg).toContain("Chat Stream");
    expect(darkSvg).toContain("Media Lightbox");

    // Repeated call returns cached diagram instance.
    expect(renderTextBoxDiagram(archNested, "dark")).toBe(dark);

    const layered = renderTextBoxDiagram(dividedLayered, "light");
    expect(layered).not.toBeNull();
    const layeredSvg = decodeSvg(layered!.image.data);
    expect(layeredSvg).toContain("API 接入层");
    expect(layeredSvg).toContain("鉴权");
    expect(layeredSvg).toContain("路由");
    expect(layeredSvg).toContain("限流");
    expect(layeredSvg).toContain("核心执行引擎");
  });

  it("integrates with Markdown preview while keeping streaming, hideImages, and non-diagrams untouched", () => {
    const md = "```text\n" + asciiFlow + "\n```";
    const normalHtml = renderToStaticMarkup(createElement(Markdown, { text: md }));
    expect(normalHtml).toContain("data:image/svg+xml;base64,");
    expect(normalHtml).toContain("查看源码");
    expect(normalHtml).toContain("复制源码");

    // Streaming and hideImages keep raw code block without diagram chrome.
    const streamingHtml = renderToStaticMarkup(createElement(Markdown, { text: md, streaming: true }));
    expect(streamingHtml).not.toContain("data:image/svg+xml;base64,");
    expect(streamingHtml).toContain("Client Request");

    const hiddenHtml = renderToStaticMarkup(createElement(Markdown, { text: md, hideImages: true }));
    expect(hiddenHtml).not.toContain("data:image/svg+xml;base64,");

    // Directory trees and CLI tables stay normal code blocks.
    const treeHtml = renderToStaticMarkup(createElement(Markdown, { text: "```text\n" + dirTree + "\n```" }));
    expect(treeHtml).not.toContain("data:image/svg+xml;base64,");
    expect(treeHtml).toContain("Markdown.tsx");

    const tableHtml = renderToStaticMarkup(createElement(Markdown, { text: "```text\n" + cliTable + "\n```" }));
    expect(tableHtml).not.toContain("data:image/svg+xml;base64,");
    expect(tableHtml).toContain("build");
  });

  it("sanitizes standalone svg code blocks and ignores unsized snippets", () => {
    const rawSvg = [
      '<svg viewBox="0 0 120 60" onclick="alert(1)">',
      "<script>alert(1)</script>",
      "<foreignObject><div>bad</div></foreignObject>",
      '<a href="https://example.com"><rect x="4" y="4" width="112" height="52" rx="8" fill="#eef4ff"/></a>',
      '<text x="60" y="34" text-anchor="middle">OK</text>',
      "</svg>",
    ].join("");

    expect(isSvgDiagramBlock(rawSvg, "language-svg")).toBe(true);
    expect(isSvgDiagramBlock(rawSvg, "language-xml")).toBe(false);
    expect(isSvgDiagramBlock("<svg><circle cx='5' cy='5' r='3'/></svg>", "language-svg")).toBe(false);

    const rendered = renderSvgDiagram(rawSvg, "light");
    expect(rendered).not.toBeNull();
    expect(rendered!.width).toBe(120);
    expect(rendered!.height).toBe(60);
    const svg = decodeSvg(rendered!.image.data);
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toContain(">OK</text>");
    expect(svg).not.toContain("<script");
    expect(svg).not.toContain("<foreignObject");
    expect(svg).not.toContain("onclick");
    expect(svg).not.toContain("https://example.com");

    const mdHtml = renderToStaticMarkup(createElement(Markdown, { text: "```svg\n" + rawSvg + "\n```" }));
    expect(mdHtml).toContain("data:image/svg+xml;base64,");
    expect(mdHtml).toContain("查看源码");
  });
});
