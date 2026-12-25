import { describe, expect, it } from "vitest";
import {
  buildLineStarts,
  computeVisibleIndentGuides,
  findActiveScopeGuide,
  findMatchingBracket,
  findVisibleWordOccurrences,
  jumpToMatchingBracket,
  leadingIndentWidth,
  lineColToOffset,
  offsetToLineCol,
  visualColumnOf,
} from "./code-editor-decorations";

describe("code-editor-decorations", () => {
  it("converts between offsets and 1-based line/col accurately", () => {
    const text = "alpha\nbeta\ngamma";
    const starts = buildLineStarts(text);
    expect(offsetToLineCol(starts, 0)).toEqual({ line: 1, col: 0 });
    expect(offsetToLineCol(starts, 5)).toEqual({ line: 1, col: 5 });
    expect(offsetToLineCol(starts, 6)).toEqual({ line: 2, col: 0 });
    expect(offsetToLineCol(starts, 12)).toEqual({ line: 3, col: 1 });
    expect(lineColToOffset(starts, text.length, 3, 1)).toBe(12);
    expect(lineColToOffset(starts, text.length, 2, 99)).toBe(10);
  });

  it("matches Java braces while ignoring braces inside strings and comments", () => {
    const code = [
      "public void setFilter(T filter) {",
      '    String tricky = "}"; // { ignored',
      "    /* } also ignored */",
      "    this.filter = filter;",
      "}",
    ].join("\n");
    const openIdx = code.indexOf("{");
    const closeIdx = code.lastIndexOf("}");

    // Caret right after `{`
    const fromOpen = findMatchingBracket(code, openIdx + 1, "java");
    expect(fromOpen?.matched).toBe(true);
    expect(fromOpen?.open.offset).toBe(openIdx);
    expect(fromOpen?.open.line).toBe(1);
    expect(fromOpen?.close?.offset).toBe(closeIdx);
    expect(fromOpen?.close?.line).toBe(5);

    // Caret right before `}` or right after `}`
    const fromClose = findMatchingBracket(code, closeIdx, "java");
    expect(fromClose?.matched).toBe(true);
    expect(fromClose?.open.offset).toBe(openIdx);
    expect(fromClose?.close?.offset).toBe(closeIdx);

    // Jump to matching bracket
    expect(jumpToMatchingBracket(code, openIdx + 1, "java")).toBe(closeIdx + 1);
    expect(jumpToMatchingBracket(code, closeIdx + 1, "java")).toBe(openIdx + 1);
  });

  it("matches CJK brackets like 「」, 『』, 【】, （）, 《》 even inside strings and comments", () => {
    const code = [
      'const msg = "未找到「{symbol}」的用法";',
      "// 说明：『外层「内层」』完成",
    ].join("\n");

    const cjkOpen = code.indexOf("「");
    const cjkClose = code.indexOf("」");
    const match = findMatchingBracket(code, cjkOpen + 1, "typescript");
    expect(match?.matched).toBe(true);
    expect(match?.open.char).toBe("「");
    expect(match?.close?.char).toBe("」");
    expect(match?.close?.offset).toBe(cjkClose);

    // Nested CJK brackets in comment
    const outerOpen = code.indexOf("『");
    const outerClose = code.indexOf("』");
    const nestedMatch = findMatchingBracket(code, outerClose + 1, "typescript");
    expect(nestedMatch?.matched).toBe(true);
    expect(nestedMatch?.open.offset).toBe(outerOpen);
    expect(nestedMatch?.close?.offset).toBe(outerClose);
  });

  it("reports unmatched code/CJK brackets without flagging comparison operators", () => {
    const broken = "function broken() {\n  return (1 + 2;\n}";
    const paren = broken.lastIndexOf("(");
    const unmatched = findMatchingBracket(broken, paren + 1, "typescript");
    expect(unmatched?.matched).toBe(false);
    expect(unmatched?.close).toBeNull();
    expect(unmatched?.cursorBracket.offset).toBe(paren);

    const compare = "if (a < b && c > d) {}";
    const lt = compare.indexOf("<");
    expect(findMatchingBracket(compare, lt + 1, "java")).toBeNull();

    const generic = "List<Map<String, Integer>> items;";
    const genOpen = generic.indexOf("<");
    const genClose = generic.lastIndexOf(">");
    const genMatch = findMatchingBracket(generic, genOpen + 1, "java");
    expect(genMatch?.matched).toBe(true);
    expect(genMatch?.close?.offset).toBe(genClose);
  });

  it("handles Rust lifetimes without confusing them with char literals", () => {
    const rust = "fn borrow<'a>(x: &'a str) {\n    println!(\"{}\", x);\n}";
    const open = rust.indexOf("{");
    const close = rust.lastIndexOf("}");
    const match = findMatchingBracket(rust, open + 1, "rust");
    expect(match?.matched).toBe(true);
    expect(match?.close?.offset).toBe(close);
  });

  it("computes IDEA-style active scope vertical guide for brace and indent languages", () => {
    const javaLines = [
      "class Demo {",
      "    public void setFilter(T filter) {",
      '        Assert.notNull(filter, "must not be null");',
      "        this.filter = filter;",
      "    }",
      "}",
    ];
    const javaText = javaLines.join("\n");
    const closeBrace = javaText.indexOf("    }") + 4;
    const bracket = findMatchingBracket(javaText, closeBrace + 1, "java");
    const scopeOnBrace = findActiveScopeGuide(javaText, javaLines, closeBrace + 1, "java", bracket);
    expect(scopeOnBrace).toEqual({ startLine: 2, endLine: 5, col: 4 });

    // Inside body (not on brace) still resolves enclosing method scope!
    const insideOffset = javaText.indexOf("this.filter");
    const scopeInside = findActiveScopeGuide(javaText, javaLines, insideOffset, "java", null);
    expect(scopeInside).toEqual({ startLine: 2, endLine: 5, col: 4 });

    // Python indentation scope
    const pyLines = [
      "def run(items):",
      "    for item in items:",
      "        process(item)",
      "    return True",
    ];
    const pyText = pyLines.join("\n");
    const pyOffset = pyText.indexOf("process");
    const pyScope = findActiveScopeGuide(pyText, pyLines, pyOffset, "python", null);
    expect(pyScope).toEqual({ startLine: 2, endLine: 4, col: 4 });
  });

  it("computes subtle indent guides across visible lines including blank lines", () => {
    const lines = [
      "class A {",
      "    void f() {",
      "        int x = 1;",
      "",
      "        int y = 2;",
      "    }",
      "}",
    ];
    const guides = computeVisibleIndentGuides(lines, 0, lines.length, 4);
    expect(guides.get(0)).toBeUndefined();
    expect(guides.get(1)).toEqual([0]);
    expect(guides.get(2)).toEqual([0, 4]);
    expect(guides.get(3)).toEqual([0, 4]); // blank line preserves block guides
    expect(guides.get(5)).toEqual([0]);
  });

  it("highlights whole-word identifier occurrences and selection matches in viewport", () => {
    const lines = [
      "public void setFilter(T filter) {",
      "    Assert.notNull(filter, filterName);",
      "    this.filter = filter;",
      "}",
    ];
    // Caret on `filter` at line 1 col 25
    const occ = findVisibleWordOccurrences(lines, 1, 25, null, 1, 4);
    // Should match 4 whole-word `filter` tokens, NOT `filterName` or `setFilter`
    expect(occ).toHaveLength(4);
    expect(occ.map((o) => [o.line, o.start, o.end, o.isActive])).toEqual([
      [1, 24, 30, true],
      [2, 19, 25, false],
      [3, 9, 15, false],
      [3, 18, 24, false],
    ]);

    // Unique word should return empty (no noisy box)
    const unique = findVisibleWordOccurrences(lines, 2, 6, null, 1, 4);
    expect(unique).toEqual([]);

    // Explicit non-empty selection highlights substring matches
    const sel = findVisibleWordOccurrences(
      lines,
      1,
      24,
      { startLine: 1, startCol: 24, endLine: 1, endCol: 30 },
      1,
      4,
    );
    expect(sel.length).toBe(5); // includes `filter` inside `filterName`
  });

  it("computes visual column width for tabs and CJK characters", () => {
    expect(leadingIndentWidth("\t  code", 4)).toBe(6);
    expect(visualColumnOf("a「b」", 4, 4)).toBe(6);
  });
});
