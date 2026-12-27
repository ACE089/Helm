import { describe, expect, it } from "vitest";
import {
  buildLineStarts,
  computeStickyScopes,
  computeVisibleIndentGuides,
  findActiveScopeGuide,
  findDocumentSymbolOccurrences,
  findMatchingBracket,
  findVisibleWordOccurrences,
  identifierStartAt,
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

  it("isolates logical local scopes, skips comments/strings/keywords, and classifies read vs write", () => {
    const lines = [
      "class Service {",
      "    private final Config config;",
      "    public Service(Config config) {",
      "        this.config = config;",
      "    }",
      "    void first(int item) {",
      '        // item in comment and "item" in string',
      "        int total = item + 1;",
      "        item = total;",
      "    }",
      "    void second() {",
      "        int item = 99;",
      "        System.out.println(item);",
      "        System.out.println(config);",
      "    }",
      "}",
    ];
    const text = lines.join("\n");

    // 1. Clicking `item` in `first()` only highlights occurrences in `first()`, NOT comments, strings, or `second()`
    const firstItem = findDocumentSymbolOccurrences(text, lines, 8, 22, null, "java");
    expect(firstItem?.scopeKind).toBe("local");
    expect(firstItem?.occurrences.map((o) => [o.line, o.kind, o.isActive])).toEqual([
      [6, "write", false], // parameter declaration
      [8, "read", true],   // read expression
      [9, "write", false], // assignment write
    ]);

    // 2. Clicking `config` field declaration matches `this.config` and unshadowed `config` in `second()`,
    //    NOT the shadowing constructor parameter `config`!
    const fieldCol = lines[1].indexOf("config");
    const fieldOcc = findDocumentSymbolOccurrences(text, lines, 2, fieldCol + 1, null, "java");
    expect(fieldOcc?.scopeKind).toBe("member");
    expect(fieldOcc?.occurrences.map((o) => [o.line, o.start, o.kind])).toEqual([
      [2, lines[1].indexOf("config"), "write"],
      [4, lines[3].indexOf("config"), "write"], // `this.config =`
      [14, lines[13].indexOf("config"), "read"], // unshadowed read in `second()`
    ]);

    // 3. Clicking shadowing parameter `config` in constructor matches param + RHS, NOT `this.config` or field decl!
    const paramCol = lines[2].indexOf("config");
    const paramOcc = findDocumentSymbolOccurrences(text, lines, 3, paramCol + 1, null, "java");
    expect(paramOcc?.scopeKind).toBe("local");
    expect(paramOcc?.occurrences.map((o) => [o.line, o.start, o.kind])).toEqual([
      [3, paramCol, "write"],
      [4, lines[3].lastIndexOf("config"), "read"],
    ]);

    // 4. Language keywords like `private`, `void`, `public` are skipped
    expect(findDocumentSymbolOccurrences(text, lines, 2, 6, null, "java")).toBeNull();
    expect(findDocumentSymbolOccurrences(text, lines, 6, 5, null, "java")).toBeNull();
  });

  it("supports single-char code identifiers and skips non-matching method/variable roles", () => {
    const lines = [
      "void run() {",
      "    try {",
      "        work();",
      "    } catch (Exception e) {",
      "        log(e.getMessage());",
      "    }",
      "}",
    ];
    const text = lines.join("\n");
    const eCol = lines[3].lastIndexOf("e");
    const occ = findDocumentSymbolOccurrences(text, lines, 4, eCol, null, "java");
    expect(occ?.occurrences.map((o) => [o.line, o.kind])).toEqual([
      [4, "write"],
      [5, "read"],
    ]);
  });

  it("tracks Unicode identifiers on UTF-16 boundaries and ignores unrelated suffixes", () => {
    const lines = [
      "void run() {",
      "    String 名称2 = load();",
      "    print(名称2, 名称2备份, 旧名称2);",
      '    log("名称2"); // 名称2',
      "}",
    ];
    const a = findDocumentSymbolOccurrences(lines.join("\n"), lines, 3, lines[2].indexOf("名称2") + 1, null, "java");
    expect(a?.occurrences.map((item) => [item.line, item.kind, item.isActive])).toEqual([
      [2, "write", false], [3, "read", true],
    ]);
    const text = "😀𐐀name + 𐐀name + ignored𐐀name";
    const b = findDocumentSymbolOccurrences(text, [text], 1, 3, null, "typescript");
    expect(b?.occurrences.map((item) => [item.start, item.end])).toEqual([[2, 8], [11, 17]]);
    expect(findDocumentSymbolOccurrences(text, [text], 1, 1, null, "typescript")).toBeNull();
  });

  it("keeps the selected occurrence in dense files and never offers a partial rename", () => {
    const lines = Array.from({ length: 1800 }, () => "log(displayName);");
    const text = lines.join("\n");
    const a = findDocumentSymbolOccurrences(text, lines, 1700, 8, null, "java");
    expect(a?.occurrences).toHaveLength(1800);
    expect(a?.occurrences[1699]).toMatchObject({ isActive: true, line: 1700 });
    const b = findDocumentSymbolOccurrences(text, lines, 1700, 8, null, "java", 5);
    expect(b?.occurrences.map((item) => item.line)).toEqual([1698, 1699, 1700, 1701, 1702]);
    expect(b?.canRename).toBe(false);
    const c = findDocumentSymbolOccurrences(text, lines, 1799, 9, {
      startLine: 1799, startCol: 4, endLine: 1799, endCol: 9,
    }, "java", 3);
    expect(c?.scopeKind).toBe("selection");
    expect(c?.occurrences.find((o) => o.isActive)?.line).toBe(1799);
  });

  it("does not turn a multiline drag into a word match or mix property receivers", () => {
    const lines = ["int type = 1;", "log(type, user.type, item.type, user.type);"];
    const text = lines.join("\n");
    expect(findDocumentSymbolOccurrences(text, lines, 2, 6,
      { startLine: 1, startCol: 4, endLine: 2, endCol: 6 }, "java")).toBeNull();
    const property = findDocumentSymbolOccurrences(text, lines, 2, lines[1].indexOf("user.") + 6, null, "java");
    expect(property?.occurrences.map((o) => o.start)).toEqual([lines[1].indexOf("user.") + 5, lines[1].lastIndexOf("type")]);
    const variable = findDocumentSymbolOccurrences(text, lines, 1, 6, null, "java");
    expect(variable?.occurrences.map((o) => o.start)).toEqual([4, 4]);
  });

  it("keeps later untyped parameters and nested shadowing in their own blocks", () => {
    const lines = [
      "function run(first, target) {", "  consume(target);",
      "  if (first) {", "    const target = 2;", "    consume(target);", "  }",
      "  consume(target);", "}", "function other(target) {", "  consume(target);", "}",
    ];
    const a = findDocumentSymbolOccurrences(lines.join("\n"), lines, 2, 13, null, "typescript");
    expect(a?.occurrences.map((o) => o.line)).toEqual([1, 2, 7]);
  });

  it("bounds identifier scans from both ends of long generated lines", () => {
    const identifier = "x".repeat(80);
    expect(identifierStartAt(identifier, 80)).toBe(0);
    const long = identifier.repeat(1000);
    expect(identifierStartAt(long, long.length)).toBe(-1);
    expect(findDocumentSymbolOccurrences(long, [long], 1, 2, null, "java")).toBeNull();
  });

  it("computes sticky scroll enclosing headers for brace and Python files", () => {
    const javaLines = [
      "package demo;",
      "",
      "public class Runner {",
      "    public void execute(int count) {",
      "        int sum = 0;",
      "        for (int i = 0; i < count; i++) {",
      "            sum += i;",
      "            sum += 1;",
      "            sum += 2;",
      "            sum += 3;",
      "            sum += 4;",
      "            sum += 5;",
      "        }",
      "    }",
      "}",
    ];
    const scopes = computeStickyScopes(javaLines.join("\n"), javaLines, 10, "java", 3);
    expect(scopes.map((s) => s.line)).toEqual([3, 4]);
    expect(scopes[0].text).toContain("class Runner");
    expect(scopes[1].text).toContain("execute");
    const javaHeadersAt = (line: number) =>
      computeStickyScopes(javaLines.join("\n"), javaLines, line, "java").map((s) => s.line);
    expect(javaHeadersAt(4)).toEqual([3]);
    expect(javaHeadersAt(14)).toEqual([3, 4]);
    expect(javaHeadersAt(15)).toEqual([3]);

    const pyLines = [
      "class Worker:",
      "    def process(self, items):",
      "        total = 0",
      "        for x in items:",
      "            total += x",
      "            total += 1",
      "            total += 2",
      "            total += 3",
      "            total += 4",
      "            total += 5",
      "            total += 6",
      "        return total",
    ];
    const pyScopes = computeStickyScopes(pyLines.join("\n"), pyLines, 8, "python", 3);
    expect(pyScopes.map((s) => s.line)).toEqual([1, 2]);
  });
});
