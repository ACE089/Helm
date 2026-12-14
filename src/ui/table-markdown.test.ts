import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import { describe, expect, it } from "vitest";
import {
  hastTableToMarkdown,
  tableElementToMarkdown,
  type DomNodeLike,
  type HastNodeLike,
} from "./table-markdown";

/**
 * Renders Markdown through the exact ReactMarkdown + remark-gfm + rehype-highlight
 * pipeline used by Markdown.tsx and captures every table HAST node.
 */
function renderMarkdownTables(markdown: string): { html: string; tables: HastNodeLike[] } {
  const tables: HastNodeLike[] = [];
  const html = renderToStaticMarkup(
    createElement(
      ReactMarkdown,
      {
        remarkPlugins: [remarkGfm],
        rehypePlugins: [rehypeHighlight],
        components: {
          table: ({ node, children }) => {
            if (node) tables.push(node as unknown as HastNodeLike);
            return createElement("table", null, children);
          },
        },
      },
      markdown,
    ),
  );
  return { html, tables };
}

function domText(value: string): DomNodeLike {
  return { nodeType: 3, nodeValue: value, textContent: value };
}

function domEl(
  tagName: string,
  options: {
    attrs?: Record<string, string>;
    textAlign?: string;
    checked?: boolean;
    children?: Array<DomNodeLike | string>;
  } = {},
): DomNodeLike {
  const attrs = options.attrs ?? {};
  const children = (options.children ?? []).map((child) =>
    typeof child === "string" ? domText(child) : child,
  );
  return {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    nodeName: tagName.toUpperCase(),
    style: options.textAlign ? { textAlign: options.textAlign } : {},
    checked: options.checked,
    getAttribute: (name: string) => (name in attrs ? attrs[name] : null),
    childNodes: children,
  };
}

describe("hastTableToMarkdown (via ReactMarkdown + remark-gfm)", () => {
  it("serializes a basic table with header and body rows", () => {
    const input = [
      "| Name | Role |",
      "| --- | --- |",
      "| Alice | Engineer |",
      "| Bob | Designer |",
    ].join("\n");

    const { tables } = renderMarkdownTables(input);
    expect(tables).toHaveLength(1);
    expect(hastTableToMarkdown(tables[0])).toBe(input);
  });

  it("preserves the exact Figure 1 plugin table with inline code and version text", () => {
    const input = [
      "| 插件 | 结果 |",
      "| --- | --- |",
      "| `codex@openai-codex` v1.0.2 | 已卸载 |",
      "| `planning-with-files@planning-with-files` v2.11.0 | 已卸载 |",
    ].join("\n");

    const { tables } = renderMarkdownTables(input);
    expect(tables).toHaveLength(1);
    expect(hastTableToMarkdown(tables[0])).toBe(input);
  });

  it("preserves inline code, bold, italic, strikethrough, links, and nested formatting", () => {
    const input = [
      "| 检查项（原 `validate*`） | 格式 | 链接 |",
      "| --- | --- | --- |",
      "| **正常合法工具**（含当前 100 个工具） | *斜体* ~~已弃用~~ | [文档](https://example.com/docs) |",
      "| `LinkedHashMap.put` 后注册 | **bold *and italic*** | [Wiki](https://en.wikipedia.org/wiki/Markdown_(markup)) |",
    ].join("\n");

    const { tables } = renderMarkdownTables(input);
    expect(tables).toHaveLength(1);
    expect(hastTableToMarkdown(tables[0])).toBe(input);
  });

  it("handles backticks inside inline code spans with clean fencing", () => {
    const input = [
      "| Pattern | Example |",
      "| --- | --- |",
      "| contains tick | ``a ` b`` |",
      "| starts/ends with tick | `` `wrapped` `` |",
      "| double ticks inside | ```a `` b``` |",
    ].join("\n");

    const { tables } = renderMarkdownTables(input);
    expect(tables).toHaveLength(1);
    expect(hastTableToMarkdown(tables[0])).toBe(input);

    // Round-trip back through remark-gfm to verify rendered HTML matches identically
    const reRendered = renderMarkdownTables(hastTableToMarkdown(tables[0]));
    expect(reRendered.html).toBe(renderMarkdownTables(input).html);
  });

  it("preserves column alignments (left -> ---, center -> :---:, right -> ---:)", () => {
    const input = [
      "| Left | Center | Right | Default |",
      "| :--- | :---: | ---: | --- |",
      "| a | b | 100 | x |",
    ].join("\n");

    const { tables } = renderMarkdownTables(input);
    expect(tables).toHaveLength(1);
    expect(hastTableToMarkdown(tables[0])).toBe(
      [
        "| Left | Center | Right | Default |",
        "| --- | :---: | ---: | --- |",
        "| a | b | 100 | x |",
      ].join("\n"),
    );
  });

  it("escapes pipe characters in both plain cell text and inline code spans and round-trips cleanly", () => {
    const input = [
      "| Plain | Code | Multi |",
      "| --- | --- | --- |",
      "| a \\| b | `x \\| y` | `a \\|\\| b` |",
      "| left \\| mid \\| right | `` `tick` \\| pipe `` | normal |",
    ].join("\n");

    const { html: originalHtml, tables } = renderMarkdownTables(input);
    expect(tables).toHaveLength(1);

    const serialized = hastTableToMarkdown(tables[0]);
    expect(serialized).toBe(
      [
        "| Plain | Code | Multi |",
        "| --- | --- | --- |",
        "| a \\| b | `x \\| y` | `a \\|\\| b` |",
        "| left \\| mid \\| right | `` `tick` \\| pipe `` | normal |",
      ].join("\n"),
    );

    // Verify the serialized GFM parses back into the exact same table structure & HTML
    const { html: roundTripHtml } = renderMarkdownTables(serialized);
    expect(roundTripHtml).toBe(originalHtml);
  });

  it("escapes literal backslash-pipe sequences in plain cell text without breaking columns", () => {
    const input = ["| Expr | Note |", "| --- | --- |", "| a \\\\\\| b | ok |"].join("\n");
    const { html: originalHtml, tables } = renderMarkdownTables(input);
    const serialized = hastTableToMarkdown(tables[0]);
    expect(serialized).toBe(input);
    expect(renderMarkdownTables(serialized).html).toBe(originalHtml);
  });

  it("preserves <br> line breaks and empty cells gracefully", () => {
    const input = [
      "| Col A | Col B | Col C |",
      "| --- | --- | --- |",
      "| line1<br>line2 |  | value |",
      "|  | middle |  |",
    ].join("\n");

    const { tables } = renderMarkdownTables(input);
    expect(tables).toHaveLength(1);
    expect(hastTableToMarkdown(tables[0])).toBe(
      [
        "| Col A | Col B | Col C |",
        "| --- | --- | --- |",
        "| line1<br>line2 | | value |",
        "| | middle | |",
      ].join("\n"),
    );
  });
});

describe("tableElementToMarkdown (DOM table fallback & HTML edge cases)", () => {
  it("serializes a DOM table with inline tags, <br>, <b>, <i>, <s>, links, and images", () => {
    const table = domEl("table", {
      children: [
        domEl("thead", {
          children: [
            domEl("tr", {
              children: [
                domEl("th", { textAlign: "left", children: ["Item"] }),
                domEl("th", { textAlign: "center", children: ["Details"] }),
                domEl("th", { textAlign: "right", children: ["Score"] }),
              ],
            }),
          ],
        }),
        domEl("tbody", {
          children: [
            domEl("tr", {
              children: [
                domEl("td", {
                  children: [
                    domEl("code", { children: ["codex@openai-codex"] }),
                    " v1.0.2",
                  ],
                }),
                domEl("td", {
                  children: [
                    domEl("b", { children: ["bold"] }),
                    " ",
                    domEl("i", { children: ["italic"] }),
                    " ",
                    domEl("s", { children: ["old"] }),
                    domEl("br"),
                    domEl("a", {
                      attrs: { href: "https://example.com/a b" },
                      children: ["link text"],
                    }),
                  ],
                }),
                domEl("td", { children: ["42"] }),
              ],
            }),
            domEl("tr", {
              children: [
                domEl("td", { children: ["a | b"] }),
                domEl("td", {
                  children: [
                    domEl("code", { children: ["cmd | grep foo"] }),
                    " ",
                    domEl("img", {
                      attrs: { src: "https://example.com/icon.png", alt: "icon" },
                    }),
                  ],
                }),
                domEl("td", { children: [] }),
              ],
            }),
          ],
        }),
      ],
    });

    expect(tableElementToMarkdown(table)).toBe(
      [
        "| Item | Details | Score |",
        "| --- | :---: | ---: |",
        "| `codex@openai-codex` v1.0.2 | **bold** *italic* ~~old~~<br>[link text](<https://example.com/a b>) | 42 |",
        "| a \\| b | `cmd \\| grep foo` ![icon](https://example.com/icon.png) | |",
      ].join("\n"),
    );
  });

  it("handles tables with only <tbody> (no <thead>)", () => {
    const table = domEl("table", {
      children: [
        domEl("tbody", {
          children: [
            domEl("tr", {
              children: [
                domEl("td", { children: ["Key"] }),
                domEl("td", { attrs: { align: "right" }, children: ["Value"] }),
              ],
            }),
            domEl("tr", {
              children: [
                domEl("td", { children: ["mode"] }),
                domEl("td", { children: ["default"] }),
              ],
            }),
          ],
        }),
      ],
    });

    expect(tableElementToMarkdown(table)).toBe(
      [
        "| Key | Value |",
        "| --- | ---: |",
        "| mode | default |",
      ].join("\n"),
    );
  });

  it("reads alignment from inline CSS style attribute or body cells when header has none", () => {
    const table = domEl("table", {
      children: [
        domEl("thead", {
          children: [
            domEl("tr", {
              children: [
                domEl("th", { children: ["Col1"] }),
                domEl("th", {
                  attrs: { style: "padding: 8px; text-align: center;" },
                  children: ["Col2"],
                }),
              ],
            }),
          ],
        }),
        domEl("tbody", {
          children: [
            domEl("tr", {
              children: [
                domEl("td", { attrs: { style: "text-align:right" }, children: ["1"] }),
                domEl("td", { children: ["2"] }),
              ],
            }),
          ],
        }),
      ],
    });

    expect(tableElementToMarkdown(table)).toBe(
      [
        "| Col1 | Col2 |",
        "| ---: | :---: |",
        "| 1 | 2 |",
      ].join("\n"),
    );
  });

  it("handles ragged rows, multi-paragraph cells, colspan, and thead-only tables", () => {
    const ragged = domEl("table", {
      children: [
        domEl("thead", {
          children: [
            domEl("tr", {
              children: [
                domEl("th", { children: ["A"] }),
                domEl("th", { attrs: { colspan: "2" }, children: ["B"] }),
              ],
            }),
          ],
        }),
        domEl("tbody", {
          children: [
            domEl("tr", {
              children: [
                domEl("td", {
                  children: [
                    domEl("p", { children: ["first"] }),
                    domEl("p", { children: ["second"] }),
                  ],
                }),
                domEl("td", { children: ["only-two"] }),
              ],
            }),
          ],
        }),
      ],
    });

    expect(tableElementToMarkdown(ragged)).toBe(
      [
        "| A | B | |",
        "| --- | --- | --- |",
        "| first<br>second | only-two | |",
      ].join("\n"),
    );

    const headOnly = domEl("table", {
      children: [
        domEl("thead", {
          children: [
            domEl("tr", {
              children: [
                domEl("th", { children: ["Only"] }),
                domEl("th", { children: ["Header"] }),
              ],
            }),
          ],
        }),
      ],
    });

    expect(tableElementToMarkdown(headOnly)).toBe(
      [
        "| Only | Header |",
        "| --- | --- |",
      ].join("\n"),
    );
  });

  it("returns empty string for empty or null inputs", () => {
    expect(hastTableToMarkdown(null)).toBe("");
    expect(hastTableToMarkdown(undefined)).toBe("");
    expect(tableElementToMarkdown(null)).toBe("");
    expect(tableElementToMarkdown(domEl("table"))).toBe("");
    expect(tableElementToMarkdown(domEl("div"))).toBe("");
  });
});
