import { describe, expect, it } from "vitest";
import {
  enhanceJavaHtml,
  highlightCodeLines,
  highlightDiffHunkLines,
  highlightSimpleDiffLines,
  highlightSplitDiffRows,
  resolveHighlightLanguage,
  splitHighlightedHtmlIntoLines,
} from "./syntax-highlight";

describe("syntax-highlight", () => {
  it("resolves languages from explicit hints, extensions, and exact filenames", () => {
    expect(resolveHighlightLanguage("typescript", null)).toBe("typescript");
    expect(resolveHighlightLanguage("tsx", null)).toBe("typescript");
    expect(resolveHighlightLanguage(null, "src/SampleCollector.java")).toBe("java");
    expect(resolveHighlightLanguage(null, "pom.xml")).toBe("xml");
    expect(resolveHighlightLanguage(null, "Dockerfile.prod")).toBe("dockerfile");
    expect(resolveHighlightLanguage(null, "application.properties")).toBe("properties");
    expect(resolveHighlightLanguage(null, "build.gradle")).toBe("groovy");
    expect(resolveHighlightLanguage(null, "notes.unknownext")).toBeNull();
  });

  it("preserves balanced span tags across multi-line comments", () => {
    const lines = [
      "/**",
      " * Javadoc comment",
      " */",
      "@Override",
      'public void init() { String s = "ok"; }',
    ];
    const highlighted = highlightCodeLines(lines, { filePath: "Demo.java" });
    expect(highlighted).not.toBeNull();
    expect(highlighted!).toHaveLength(lines.length);
    // All 3 Javadoc lines must have balanced hljs-doctag/comment spans
    expect(highlighted![0]).toContain("hljs-comment");
    expect(highlighted![1]).toContain("hljs-comment");
    expect(highlighted![2]).toContain("hljs-comment");
    // Annotation & keyword & string
    expect(highlighted![3]).toContain("hljs-meta");
    expect(highlighted![4]).toContain("hljs-keyword");
    expect(highlighted![4]).toContain("hljs-string");
  });

  it("handles nested spans across newlines cleanly in splitHighlightedHtmlIntoLines", () => {
    const html = '<span class="a"><span class="b">line1\nline2</span>\nline3</span>';
    expect(splitHighlightedHtmlIntoLines(html)).toEqual([
      '<span class="a"><span class="b">line1</span></span>',
      '<span class="a"><span class="b">line2</span></span>',
      '<span class="a">line3</span>',
    ]);
  });

  it("highlights unified, split, and simple diff hunks per side", () => {
    const unified = highlightDiffHunkLines(
      [
        { type: "context", text: "public class Foo {" },
        { type: "del", text: '  String oldVal = "a";' },
        { type: "add", text: '  String newVal = "b";' },
      ],
      "Foo.java",
    );
    expect(unified).not.toBeNull();
    expect(unified![0]).toContain("hljs-keyword");
    expect(unified![1]).toContain("hljs-string");
    expect(unified![2]).toContain("hljs-string");

    const split = highlightSplitDiffRows(
      [
        {
          left: { kind: "del", text: "const x = 1;" },
          right: { kind: "add", text: "const x = 2;" },
        },
        {
          left: { kind: "empty", text: "" },
          right: { kind: "add", text: 'return "ok";' },
        },
      ],
      "app.ts",
    );
    expect(split).not.toBeNull();
    expect(split!.left[0]).toContain("hljs-keyword");
    expect(split!.left[1]).toBeNull();
    expect(split!.right[1]).toContain("hljs-string");

    const simple = highlightSimpleDiffLines(
      [
        { kind: "remove", text: "let a = 1;" },
        { kind: "add", text: "const a = 2;" },
      ],
      "index.ts",
    );
    expect(simple).not.toBeNull();
    expect(simple![0]).toContain("hljs-keyword");
    expect(simple![1]).toContain("hljs-number");
  });

  it("marks Java ALL_CAPS constants but not those in strings, comments, annotations or escaped text", () => {
    const lines = [
      "// MAX_SIZE in a comment",
      '@SuppressWarnings("UNUSED_X")',
      'String s = "DEFAULT_NAME";',
      "Type t = DatasourceType.MYSQL; int n = LIMIT_2 + 0xFF + T;",
      "if (a && B_C) { x = \"&quot; }",
    ];
    const html = highlightCodeLines(lines, { filePath: "A.java" })!;
    const consts = (line: string) => [...line.matchAll(/<span class="hl-const">([^<]*)<\/span>/g)].map((m) => m[1]);
    expect(consts(html[0])).toEqual([]);
    expect(consts(html[1])).toEqual([]);
    expect(consts(html[2])).toEqual([]);
    expect(consts(html[3])).toEqual(["MYSQL", "LIMIT_2"]);
    expect(consts(html[4])).toEqual(["B_C"]);
    expect(html[4]).toContain("&amp;&amp;");
    for (const line of html) expect(line.match(/<span/g)?.length ?? 0).toBe(line.match(/<\/span>/g)?.length ?? 0);
  });

  it("marks declared Java constants that highlight.js wraps as variables", () => {
    const html = highlightCodeLines(["private static final int MAX_SIZE = 10;"], { filePath: "A.java" })![0];
    expect(html).toContain('<span class="hl-const">MAX_SIZE</span>');
  });

  it("leaves non-Java output untouched", () => {
    const html = highlightCodeLines(["const MAX_SIZE = 1;"], { filePath: "a.ts" })![0];
    expect(html).not.toContain("hl-const");
    expect(enhanceJavaHtml("plain &lt;ABC&gt;")).toBe('plain &lt;ABC&gt;'.replace("ABC", '<span class="hl-const">ABC</span>'));
  });
});
