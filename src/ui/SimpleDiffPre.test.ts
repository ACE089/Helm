import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { lineDiff } from "../chat/tool-summary";
import { SimpleDiffPre } from "./SimpleDiffPre";
import { highlightSimpleDiffLines } from "./syntax-highlight";

describe("SimpleDiffPre", () => {
  it("wraps diff lines in w-max min-w-full so row highlights span long lines", () => {
    const longLine = `const veryLongLine = "${"x".repeat(240)}";`;
    const lines = lineDiff(`${longLine}\n`, `${longLine} // updated\nshort`);
    const highlighted = highlightSimpleDiffLines(lines, "src/ui/TaskCenter.tsx");

    const html = renderToStaticMarkup(
      createElement(SimpleDiffPre, {
        lines,
        highlighted,
        className: "hljs max-h-72",
        contentClassName: "p-2",
      }),
    );

    expect(html).toContain("overflow-auto");
    expect(html).toContain("w-max min-w-full p-2");
    expect(html).toContain("bg-danger/10");
    expect(html).toContain("bg-ok/10");
    expect(html).toContain("whitespace-pre");
    expect(html).toContain("hljs-string");
  });

  it("falls back safely when a super-long line exceeds syntax highlight limits", () => {
    const megaLine = "a".repeat(12_000);
    const lines = lineDiff(megaLine, `${megaLine}_next`);
    const highlighted = highlightSimpleDiffLines(lines, "src/app.ts");
    expect(highlighted).toEqual(lines.map(line => line.text));

    const html = renderToStaticMarkup(
      createElement(SimpleDiffPre, {
        lines,
        highlighted,
        tintPlainText: true,
      }),
    );

    expect(html).toContain("w-max min-w-full");
    expect(html).toContain("text-danger");
    expect(html).toContain("text-ok");
    expect(html).toContain(megaLine);
  });

  it("supports header and untinted rows for permission previews", () => {
    const lines = lineDiff("old", "new");
    const html = renderToStaticMarkup(
      createElement(SimpleDiffPre, {
        lines,
        tintPlainText: true,
        tintRowBackground: false,
        header: createElement("div", { className: "mb-1 text-muted" }, "file.ts"),
      }),
    );

    expect(html).toContain("file.ts");
    expect(html).not.toContain("bg-ok/10");
    expect(html).not.toContain("bg-danger/10");
  });
});
