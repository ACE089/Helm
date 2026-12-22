import { describe, expect, it } from "vitest";
import {
  parseMarkdownDetails,
  sanitizeTruncatedDetailsTags,
  stripDetailsTagsForHeadline,
} from "./details-markdown";

describe("parseMarkdownDetails", () => {
  it("parses standard Antigravity details blocks with surrounding markdown", () => {
    const md = [
      "主回复说明。",
      "",
      "---",
      "",
      "<details>",
      "<summary>相关代码位置</summary>",
      "",
      "- 核心实现：[engine.rs](file:///path/to/workspace/engine.rs#L10-L20)",
      "- 前端渲染：[Markdown.tsx](file:///path/to/workspace/Markdown.tsx)",
      "",
      "</details>",
    ].join("\n");

    expect(parseMarkdownDetails(md)).toEqual([
      { kind: "markdown", text: "主回复说明。\n\n---" },
      {
        kind: "details",
        summary: "相关代码位置",
        defaultOpen: false,
        closed: true,
        children: [
          {
            kind: "markdown",
            text: [
              "- 核心实现：[engine.rs](file:///path/to/workspace/engine.rs#L10-L20)",
              "- 前端渲染：[Markdown.tsx](file:///path/to/workspace/Markdown.tsx)",
            ].join("\n"),
          },
        ],
      },
    ]);
  });

  it("handles compact details blocks without blank lines and single-line headers", () => {
    const compact = [
      "<details> <summary>相关代码位置</summary>",
      "- [app.ts](file:///path/to/workspace/app.ts)",
      "- [index.ts](file:///path/to/workspace/index.ts)",
      "</details>",
    ].join("\n");

    expect(parseMarkdownDetails(compact)).toEqual([
      {
        kind: "details",
        summary: "相关代码位置",
        defaultOpen: false,
        closed: true,
        children: [
          {
            kind: "markdown",
            text: "- [app.ts](file:///path/to/workspace/app.ts)\n- [index.ts](file:///path/to/workspace/index.ts)",
          },
        ],
      },
    ]);

    const inline = "<details><summary>A</summary>第一段</details><details open><summary>B</summary>第二段</details>";
    expect(parseMarkdownDetails(inline)).toEqual([
      {
        kind: "details",
        summary: "A",
        defaultOpen: false,
        closed: true,
        children: [{ kind: "markdown", text: "第一段" }],
      },
      {
        kind: "details",
        summary: "B",
        defaultOpen: true,
        closed: true,
        children: [{ kind: "markdown", text: "第二段" }],
      },
    ]);
  });

  it("respects open attribute semantics and ignores unsafe or unrelated attributes", () => {
    expect(parseMarkdownDetails('<details open><summary>A</summary>\nx\n</details>')[0]).toMatchObject({
      kind: "details",
      defaultOpen: true,
    });
    expect(parseMarkdownDetails('<details open="true"><summary>A</summary>\nx\n</details>')[0]).toMatchObject({
      kind: "details",
      defaultOpen: true,
    });
    expect(parseMarkdownDetails('<details open="false"><summary>A</summary>\nx\n</details>')[0]).toMatchObject({
      kind: "details",
      defaultOpen: false,
    });
    expect(
      parseMarkdownDetails('<details class="open-box" onclick="alert(1)"><summary>A</summary>\nx\n</details>')[0],
    ).toMatchObject({
      kind: "details",
      defaultOpen: false,
    });
  });

  it("supports missing summary and inline formatting tags inside summary", () => {
    const noSummary = "<details>\n- item 1\n</details>";
    expect(parseMarkdownDetails(noSummary)).toEqual([
      {
        kind: "details",
        summary: null,
        defaultOpen: false,
        closed: true,
        children: [{ kind: "markdown", text: "- item 1" }],
      },
    ]);

    const formattedSummary =
      "<details>\n<summary><b><code>app.ts</code> 相关位置</b></summary>\n\n内容\n</details>";
    expect(parseMarkdownDetails(formattedSummary)).toEqual([
      {
        kind: "details",
        summary: "**`app.ts` 相关位置**",
        defaultOpen: false,
        closed: true,
        children: [{ kind: "markdown", text: "内容" }],
      },
    ]);
  });

  it("supports nested details blocks", () => {
    const nested = [
      "<details>",
      "<summary>外层</summary>",
      "",
      "外层说明",
      "",
      "<details>",
      "<summary>内层</summary>",
      "",
      "- [nested.ts](file:///path/to/workspace/nested.ts)",
      "</details>",
      "</details>",
    ].join("\n");

    expect(parseMarkdownDetails(nested)).toEqual([
      {
        kind: "details",
        summary: "外层",
        defaultOpen: false,
        closed: true,
        children: [
          { kind: "markdown", text: "外层说明" },
          {
            kind: "details",
            summary: "内层",
            defaultOpen: false,
            closed: true,
            children: [
              { kind: "markdown", text: "- [nested.ts](file:///path/to/workspace/nested.ts)" },
            ],
          },
        ],
      },
    ]);
  });

  it("never parses details tags inside fenced code blocks, indented code, inline code, or plain prose", () => {
    const fenced = [
      "```html",
      "<details>",
      "<summary>示例</summary>",
      "正文",
      "</details>",
      "```",
    ].join("\n");
    expect(parseMarkdownDetails(fenced)).toEqual([{ kind: "markdown", text: fenced }]);

    const tildeFenced = [
      "~~~html",
      "<details>",
      "<summary>示例</summary>",
      "</details>",
      "~~~",
    ].join("\n");
    expect(parseMarkdownDetails(tildeFenced)).toEqual([{ kind: "markdown", text: tildeFenced }]);

    const indented = "    <details>\n    <summary>示例</summary>\n    </details>";
    expect(parseMarkdownDetails(indented)).toEqual([{ kind: "markdown", text: indented }]);

    const inlineProse = "可以使用 `<details>` 或 <details> 来折叠内容。";
    expect(parseMarkdownDetails(inlineProse)).toEqual([{ kind: "markdown", text: inlineProse }]);

    const lineStartProse = "<details> 是 HTML 里的原生折叠元素。";
    expect(parseMarkdownDetails(lineStartProse)).toEqual([
      { kind: "markdown", text: lineStartProse },
    ]);
  });

  it("ignores closing tags inside inline code or code fences within a details body", () => {
    const md = [
      "<details>",
      "<summary>注意事项</summary>",
      "",
      "不要漏写 `</details>` 标签。",
      "",
      "```html",
      "</details>",
      "```",
      "",
      "最后一行。",
      "</details>",
    ].join("\n");

    expect(parseMarkdownDetails(md)).toEqual([
      {
        kind: "details",
        summary: "注意事项",
        defaultOpen: false,
        closed: true,
        children: [
          {
            kind: "markdown",
            text: "不要漏写 `</details>` 标签。\n\n```html\n</details>\n```\n\n最后一行。",
          },
        ],
      },
    ]);
  });

  it("handles incremental streaming prefixes cleanly without flashing raw tags", () => {
    // Partial opening `<det` hidden only while streaming
    expect(parseMarkdownDetails("正文\n\n<det", { streaming: true })).toEqual([
      { kind: "markdown", text: "正文\n" },
    ]);
    expect(parseMarkdownDetails("正文\n\n<det", { streaming: false })).toEqual([
      { kind: "markdown", text: "正文\n\n<det" },
    ]);

    // Partial `<summary` inside opened `<details>`
    expect(parseMarkdownDetails("正文\n\n<details>\n<sum", { streaming: true })).toEqual([
      { kind: "markdown", text: "正文" },
      { kind: "details", summary: null, defaultOpen: false, closed: false, children: [] },
    ]);

    // Unclosed `<summary>相关代`
    expect(parseMarkdownDetails("<details>\n<summary>相关代", { streaming: true })).toEqual([
      { kind: "details", summary: "相关代", defaultOpen: false, closed: false, children: [] },
    ]);

    // Partial `</summary`
    expect(
      parseMarkdownDetails("<details>\n<summary>相关代码位置</sum", { streaming: true }),
    ).toEqual([
      { kind: "details", summary: "相关代码位置", defaultOpen: false, closed: false, children: [] },
    ]);

    // Partial `</details` at end of unclosed details body
    expect(
      parseMarkdownDetails("<details>\n<summary>相关代码位置</summary>\n\n- item\n</det", {
        streaming: true,
      }),
    ).toEqual([
      {
        kind: "details",
        summary: "相关代码位置",
        defaultOpen: false,
        closed: false,
        children: [{ kind: "markdown", text: "- item" }],
      },
    ]);

    // Do NOT strip `</det` inside an unclosed code fence within `<details>`
    expect(
      parseMarkdownDetails("<details>\n<summary>代码</summary>\n\n```html\n</det", {
        streaming: true,
      }),
    ).toEqual([
      {
        kind: "details",
        summary: "代码",
        defaultOpen: false,
        closed: false,
        children: [{ kind: "markdown", text: "```html\n</det" }],
      },
    ]);
  });

  it("keeps indented code inside its disclosure and accepts closing tag whitespace", () => {
    const text = [
      "<details>",
      "<summary>示例</summary >",
      "",
      "说明",
      "",
      "    </details>",
      "",
      "末行",
      "</details >",
      "",
      "折叠区外",
    ].join("\n");
    expect(parseMarkdownDetails(text)).toEqual([
      {
        kind: "details",
        summary: "示例",
        defaultOpen: false,
        closed: true,
        children: [{ kind: "markdown", text: "说明\n\n    </details>\n\n末行" }],
      },
      { kind: "markdown", text: "折叠区外" },
    ]);
  });
});

describe("details headline and truncation helpers", () => {
  it("strips structural details tags when extracting a headline", () => {
    expect(stripDetailsTagsForHeadline("<details>")).toBe("");
    expect(stripDetailsTagsForHeadline("</details>")).toBe("");
    expect(stripDetailsTagsForHeadline("<summary>相关代码位置</summary>")).toBe("相关代码位置");
    expect(stripDetailsTagsForHeadline("<details> <summary>相关代码位置</summary>")).toBe(
      "相关代码位置",
    );
  });

  it("removes partial or empty trailing details/summary tags after truncation", () => {
    expect(sanitizeTruncatedDetailsTags("当 x <…")).toBe("当 x <…");
    expect(sanitizeTruncatedDetailsTags("正文\n\n<details><sum…")).toBe("正文…");
    expect(sanitizeTruncatedDetailsTags("正文\n\n<det…")).toBe("正文…");
    expect(sanitizeTruncatedDetailsTags("正文\n\n<details>…")).toBe("正文…");
    expect(sanitizeTruncatedDetailsTags("正文\n\n<details>\n<sum…")).toBe("正文…");
    expect(
      sanitizeTruncatedDetailsTags(
        "正文\n\n<details>\n<summary>相关代码位置</summary>\n- item\n</det…",
      ),
    ).toBe("正文\n\n<details>\n<summary>相关代码位置</summary>\n- item…");
  });
});
