import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RouterMarkdown } from "../router/RouterMarkdown";
import { CodeBlock, hasNonCollapsedSelection, Markdown } from "./Markdown";

async function readStylesCss(): Promise<string> {
  const fsModule = "node:fs";
  const fs = (await import(/* @vite-ignore */ fsModule)) as {
    readFileSync: (path: URL, encoding: "utf8") => string;
  };
  return fs.readFileSync(new URL("../styles.css", import.meta.url), "utf8");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Markdown & CodeBlock rendering safeguards", () => {
  it("renders CodeBlock with overflow-hidden, min-w-0, and zero extra pre margin", () => {
    const html = renderToStaticMarkup(
      createElement(CodeBlock, null, createElement("code", null, "const x = 'very_long_line';")),
    );
    expect(html).toContain("min-w-0 max-w-full overflow-hidden");
    expect(html).toContain("!my-0 overflow-x-auto");
    expect(html).toContain("bg-code-block/90");
  });

  it("renders GFM tables inside md-table-wrap with horizontal scroll container", () => {
    const md = [
      "| 列一 | 列二 | 列三 |",
      "| --- | --- | --- |",
      "| 值1 | 值2 | 值3 |",
    ].join("\n");
    const html = renderToStaticMarkup(createElement(Markdown, { text: md }));
    expect(html).toContain("md-table-wrap");
    expect(html).toContain("md-table-scroll overflow-x-auto");
    expect(html).toContain("bg-surface/85");
  });

  it("detects non-collapsed text selections to avoid hijacking link clicks during drag-select", () => {
    expect(hasNonCollapsedSelection()).toBe(false);

    vi.stubGlobal("window", {
      getSelection: () => ({ isCollapsed: true, toString: () => "" }),
    });
    expect(hasNonCollapsedSelection()).toBe(false);

    vi.stubGlobal("window", {
      getSelection: () => ({ isCollapsed: false, toString: () => "   " }),
    });
    expect(hasNonCollapsedSelection()).toBe(false);

    vi.stubGlobal("window", {
      getSelection: () => ({ isCollapsed: false, toString: () => "selected text" }),
    });
    expect(hasNonCollapsedSelection()).toBe(true);
  });

  it("renders expected DOM shapes for streaming carets and defines valid non-nested CSS fallback rules (H4)", async () => {
    const stylesCss = await readStylesCss();
    // Verify Markdown DOM structures match the selector targets in src/styles.css
    const headingHtml = renderToStaticMarkup(createElement(Markdown, { text: "#### H4\n\n##### H5\n\n###### H6" }));
    expect(headingHtml).toContain("<h6>H6</h6>");

    const codeHtml = renderToStaticMarkup(createElement(Markdown, { text: "```ts\nconst a = 1;\n```" }));
    expect(codeHtml).toMatch(/<div class="group\/code[^>]*>[\s\S]*<pre[^>]*><code[^>]*>/);

    const looseListHtml = renderToStaticMarkup(createElement(Markdown, { text: "- item 1\n\n- item 2" }));
    expect(looseListHtml).toMatch(/<li>\s*<p>item 2<\/p>\s*<\/li>/);

    const nestedListHtml = renderToStaticMarkup(createElement(Markdown, { text: "- parent\n  - child\n    - leaf" }));
    expect(nestedListHtml).toMatch(/<ul>[\s\S]*<li>parent[\s\S]*<ul>[\s\S]*<li>child[\s\S]*<ul>[\s\S]*<li>leaf<\/li>/);

    const hrHtml = renderToStaticMarkup(createElement(Markdown, { text: "above\n\n---" }));
    expect(hrHtml).toContain("<hr/>");

    expect(stylesCss.length).toBeGreaterThan(0);

    // Must not blindly hide the outer caret for every .prose-chat
    expect(stylesCss).not.toContain(".streaming-caret:has(.prose-chat)::after");
    // Must never nest :has() inside :has() (invalid in CSS Selectors Level 4)
    expect(stylesCss).not.toMatch(/:has\([^)]*:has\(/);
    // Must not wrap :has() arguments in :where(), which triggers a WebKit full-DOM
    // scan on every CharacterData mutation across the entire document.
    expect(stylesCss).not.toMatch(/:has\(\s*:where\(/);

    // Inline targets must cover h4-h6, code blocks, tight vs loose lists, and nested lists
    expect(stylesCss).toContain(":is(p, h1, h2, h3, h4, h5, h6):last-child::after");
    expect(stylesCss).toContain("div.group\\/code:last-child > pre:last-child > code:last-child::after");
    expect(stylesCss).toContain("li:last-child:not(:has(> :is(p, ul, ol, blockquote, div.group\\/code, div.md-table-wrap, pre, hr)))::after");
    expect(stylesCss).toContain("li:last-child > :is(p, h1, h2, h3, h4, h5, h6):last-child::after");
    // Uncovered trailing blocks inside lists restore outer fallback caret
    expect(stylesCss).toContain("div.md-table-wrap, hr, blockquote, pre):last-child");
    expect(stylesCss).toContain("display: inline-block;");
  });

  it("keeps two full lines crisp in .router-result-preview before fading out (L1)", async () => {
    const stylesCss = await readStylesCss();
    const block = stylesCss.match(/\.router-result-preview\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(block).toContain("max-height: 3.6em;");
    expect(block).toContain("-webkit-mask-image: linear-gradient(to bottom, black 0, black 3.1em, transparent 3.6em);");
    expect(block).toContain("mask-image: linear-gradient(to bottom, black 0, black 3.1em, transparent 3.6em);");
  });

  it.each([
    ["[Main.java](src/Main.java#L42)", ":42"],
    ["[`Main.java`](file:///path/to/workspace/src/Main.java#L42-L48)", ":42-48"],
    ["[解析逻辑](Main.java:42:3)", ":42"],
    ["[解析逻辑](src/Main.java:42-48)", ":42-48"],
  ])("shows the destination line in %s", (text, suffix) => {
    const html = renderToStaticMarkup(createElement(Markdown, { text }));
    expect(html).toContain('class="chat-file-link"');
    expect(html).toContain(`<span class="whitespace-nowrap tabular-nums">${suffix}</span>`);
  });

  it.each([
    ["[设计方案](file:///path/to/workspace/docs/Plan%20V4.md#L12-L20)", "/path/to/workspace/docs/Plan V4.md"],
    ["[技术说明](docs/notes.md)", "docs/notes.md"],
    ["`src/Main.java:42`", "src/Main.java"],
    ["src/main.ts:42", "src/main.ts"],
    ["![截图](docs/preview.png)", "docs/preview.png"],
  ])("exposes the copyable file path for %s", (text, path) => {
    const html = renderToStaticMarkup(createElement(Markdown, { text }));
    expect(html).toContain(`data-markdown-file-path="${path}"`);
  });

  it("does not expose a file path for a web link", () => {
    const html = renderToStaticMarkup(createElement(Markdown, { text: "[设计方案](https://example.com/plan.md)" }));
    expect(html).not.toContain("data-markdown-file-path");
  });

  it.each([
    "[Main.java:42](src/Main.java#L42)",
    "[`Main.java#L42-L48`](src/Main.java:42-48)",
    "[Main.java (line 42)](src/Main.java:42)",
    "`src/Main.java:42`",
    "src/Main.java:42",
    "[Main.java](src/Main.java)",
    "[Main.java](https://example.com/src/Main.java#L42)",
  ])("leaves the visible label of %s as written", (text) => {
    const html = renderToStaticMarkup(createElement(Markdown, { text }));
    expect(html).not.toContain('class="whitespace-nowrap tabular-nums"');
  });

  it("renders Antigravity collapsible details blocks with clickable file links and subtle styles", async () => {
    const md = [
      "分析结果。",
      "",
      "---",
      "",
      "<details> <summary>相关代码位置</summary>",
      "- 核心逻辑：[engine.rs](file:///path/to/workspace/src/engine.rs#L12-L30)、[Tracker](file:///path/to/workspace/src/engine.rs#L40)",
      "- 前端展示：[Markdown.tsx](file:///path/to/workspace/src/ui/Markdown.tsx)",
      "</details>",
    ].join("\n");

    const html = renderToStaticMarkup(createElement(Markdown, { text: md }));
    expect(html).toContain('<details class="md-details">');
    expect(html).not.toContain('<details class="md-details" open=""');
    expect(html).toContain("相关代码位置");
    expect(html).not.toContain("&lt;details&gt;");
    expect(html).not.toContain("&lt;summary&gt;");
    expect(html).not.toContain("&lt;/details&gt;");
    expect(html).toContain('class="chat-file-link"');
    expect(html).toContain("engine.rs");
    expect(html).toContain("Tracker");
    expect(html).toContain("Markdown.tsx");

    const openHtml = renderToStaticMarkup(
      createElement(Markdown, { text: "<details open>\n<summary>展开项</summary>\n\n内容\n</details>" }),
    );
    expect(openHtml).toContain('<details class="md-details" open=""');

    const fallbackHtml = renderToStaticMarkup(
      createElement(Markdown, { text: "<details>\n无标题内容\n</details>" }),
    );
    expect(fallbackHtml).toContain("详情");
    expect(fallbackHtml).toContain("无标题内容");

    // Arbitrary raw HTML stays safely escaped inside and outside details
    const unsafeHtml = renderToStaticMarkup(
      createElement(Markdown, {
        text: '<details onclick="alert(1)"><summary>安全测试</summary>\n\n<script>alert(1)</script>\n</details>',
      }),
    );
    expect(unsafeHtml).not.toContain("onclick=");
    expect(unsafeHtml).not.toContain("<script>");
    expect(unsafeHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");

    // Code blocks discussing `<details>` stay literal code
    const codeExampleHtml = renderToStaticMarkup(
      createElement(Markdown, { text: "```html\n<details><summary>示例</summary></details>\n```" }),
    );
    expect(codeExampleHtml).not.toContain('class="md-details"');

    // RouterMarkdown supports collapsible details blocks too
    const routerHtml = renderToStaticMarkup(
      createElement(RouterMarkdown, {
        text: "总结\n\n<details>\n<summary>参考会话</summary>\n\n内容\n</details>",
      }),
    );
    expect(routerHtml).toContain('<details class="md-details">');
    expect(routerHtml).toContain("参考会话");

    const stylesCss = await readStylesCss();
    expect(stylesCss).toContain(".prose-chat hr {");
    expect(stylesCss).toContain(".prose-chat .md-details-summary {");
    expect(stylesCss).toContain(".prose-chat .md-details-body {");
  });
});
