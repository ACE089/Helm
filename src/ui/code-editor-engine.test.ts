import { describe, expect, it } from "vitest";
import {
  EditorHistory,
  applyAutoPairInput,
  applyCutCurrentLine,
  applyDeleteLines,
  applyDuplicateLines,
  applyLineEnding,
  applyMoveLines,
  applyPairBackspace,
  applyReplaceAll,
  applyReplaceMatch,
  applyScopedRename,
  applySmartEnter,
  applyTabIndent,
  applyToggleLineComment,
  detectIndentStyle,
  detectLineEnding,
  extractCurrentLineForCopy,
  isValidIdentifierName,
  lineCommentPrefix,
  normalizeToLf,
} from "./code-editor-engine";

describe("code-editor-engine", () => {
  it("detects indent style and preserves CRLF/LF line endings", () => {
    expect(detectIndentStyle("class A {\n    void run() {\n        x();\n    }\n}", "java")).toEqual({
      useTabs: false,
      size: 4,
      unit: "    ",
    });
    expect(detectIndentStyle("function a() {\n  const x = 1;\n  return x;\n}", "typescript")).toEqual({
      useTabs: false,
      size: 2,
      unit: "  ",
    });
    expect(detectIndentStyle("func a() {\n\tfmt.Println()\n}", "go")).toEqual({
      useTabs: true,
      size: 4,
      unit: "\t",
    });
    expect(detectLineEnding("a\r\nb\r\n")).toBe("\r\n");
    expect(detectLineEnding("a\nb\n")).toBe("\n");
    expect(applyLineEnding(normalizeToLf("a\r\nb\r\n"), "\r\n")).toBe("a\r\nb\r\n");
  });

  it("auto-closes brackets and CJK pairs, wraps selections, skips over closers, and pair-backspaces", () => {
    // Auto-close `{`
    expect(applyAutoPairInput("fn() ", 5, 5, "{", "java")).toEqual({
      text: "fn() {}",
      selectionStart: 6,
      selectionEnd: 6,
    });

    // Auto-close `「`
    expect(applyAutoPairInput("提示：", 3, 3, "「", "markdown")).toEqual({
      text: "提示：「」",
      selectionStart: 4,
      selectionEnd: 4,
    });

    // Wrap selection with `「」` and `()`
    expect(applyAutoPairInput("hello world", 6, 11, "「", "typescript")).toEqual({
      text: "hello 「world」",
      selectionStart: 7,
      selectionEnd: 12,
    });

    // Skip over closing `}` and `」`
    expect(applyAutoPairInput("fn() {}", 6, 6, "}", "java")).toEqual({
      text: "fn() {}",
      selectionStart: 7,
      selectionEnd: 7,
    });
    expect(applyAutoPairInput("「词」", 2, 2, "」", "typescript")).toEqual({
      text: "「词」",
      selectionStart: 3,
      selectionEnd: 3,
    });

    // Skip Rust lifetime single quote
    expect(applyAutoPairInput("fn f<", 5, 5, "'", "rust")).toBeNull();
    // Skip apostrophe inside words
    expect(applyAutoPairInput("don", 3, 3, "'", "markdown")).toBeNull();

    // Pair backspace removes both characters
    expect(applyPairBackspace("fn() {}", 6, 6)).toEqual({
      text: "fn() ",
      selectionStart: 5,
      selectionEnd: 5,
    });
    expect(applyPairBackspace("「」", 1, 1)).toEqual({
      text: "",
      selectionStart: 0,
      selectionEnd: 0,
    });
  });

  it("handles smart Enter for empty braces, block openers, Python colons, and docblocks", () => {
    // Expand `{|}` into 3 indented lines
    expect(applySmartEnter("    if (ok) {}", 13, 13, "    ", "java")).toEqual({
      text: "    if (ok) {\n        \n    }",
      selectionStart: 22,
      selectionEnd: 22,
    });

    // Indent after Python colon
    expect(applySmartEnter("def run():", 10, 10, "    ", "python")).toEqual({
      text: "def run():\n    ",
      selectionStart: 15,
      selectionEnd: 15,
    });

    // Continue Javadoc block comment
    expect(applySmartEnter("    /**", 7, 7, "    ", "java")).toEqual({
      text: "    /**\n     * ",
      selectionStart: 15,
      selectionEnd: 15,
    });
  });

  it("indents and outdents single and multi-line selections cleanly", () => {
    const indent = { useTabs: false, size: 2, unit: "  " };
    const code = "alpha\nbeta\ngamma";
    const indented = applyTabIndent(code, 2, 10, indent, false);
    expect(indented.text).toBe("  alpha\n  beta\ngamma");
    expect(indented.text.slice(indented.selectionStart, indented.selectionEnd)).toBe("pha\n  beta");

    const outdented = applyTabIndent(indented.text, indented.selectionStart, indented.selectionEnd, indent, true);
    expect(outdented.text).toBe(code);
    expect(outdented.selectionStart).toBe(2);
    expect(outdented.selectionEnd).toBe(10);
  });

  it("toggles language-aware line comments on single and multi-line selections", () => {
    expect(lineCommentPrefix("java")).toBe("//");
    expect(lineCommentPrefix("python")).toBe("#");
    expect(lineCommentPrefix("sql")).toBe("--");
    expect(lineCommentPrefix("markdown")).toBeNull();

    const code = "    alpha();\n    beta();";
    const commented = applyToggleLineComment(code, 4, 20, "java")!;
    expect(commented.text).toBe("    // alpha();\n    // beta();");

    const uncommented = applyToggleLineComment(
      commented.text,
      commented.selectionStart,
      commented.selectionEnd,
      "java",
    )!;
    expect(uncommented.text).toBe(code);
  });

  it("moves, duplicates, and deletes lines accurately", () => {
    const code = "one\ntwo\nthree";
    expect(applyMoveLines(code, 4, 7, "up")).toEqual({
      text: "two\none\nthree",
      selectionStart: 0,
      selectionEnd: 3,
    });
    expect(applyMoveLines(code, 4, 7, "down")).toEqual({
      text: "one\nthree\ntwo",
      selectionStart: 10,
      selectionEnd: 13,
    });
    expect(applyMoveLines(code, 0, 2, "up")).toBeNull();

    // Duplicate whole line when collapsed
    expect(applyDuplicateLines(code, 5, 5)).toEqual({
      text: "one\ntwo\ntwo\nthree",
      selectionStart: 9,
      selectionEnd: 9,
    });
    // Duplicate inline selection
    expect(applyDuplicateLines(code, 4, 7)).toEqual({
      text: "one\ntwotwo\nthree",
      selectionStart: 7,
      selectionEnd: 10,
    });

    // Delete line
    expect(applyDeleteLines(code, 5, 5)).toEqual({
      text: "one\nthree",
      selectionStart: 4,
      selectionEnd: 4,
    });
  });

  it("replaces single match and replaces all matches", () => {
    expect(applyReplaceMatch("foo bar foo", 0, 3, "baz")).toEqual({
      text: "baz bar foo",
      selectionStart: 3,
      selectionEnd: 3,
    });
    expect(applyReplaceAll("Foo bar foo FOO", "foo", "baz", false)).toEqual({
      text: "baz bar baz baz",
      count: 3,
    });
    expect(applyReplaceAll("Foo bar foo FOO", "foo", "baz", true)).toEqual({
      text: "Foo bar baz FOO",
      count: 1,
    });
    expect(applyReplaceAll("foo foobar barfoo foo", "foo", "baz", false, true)).toEqual({
      text: "baz foobar barfoo baz",
      count: 2,
    });
    expect(applyReplaceAll("Foo foo foobar", "foo", "baz", true, true)).toEqual({
      text: "Foo baz foobar",
      count: 1,
    });
  });

  it("copies and cuts the full current line when selection is collapsed (VS Code / IDEA ergonomics)", () => {
    const code = "first line\nsecond line\nthird line";
    expect(extractCurrentLineForCopy(code, 14)).toBe("second line\n");
    expect(extractCurrentLineForCopy(code, code.length)).toBe("third line\n");
    expect(extractCurrentLineForCopy("", 0)).toBe("");

    const cutMiddle = applyCutCurrentLine(code, 14);
    expect(cutMiddle).toEqual({
      clipboardText: "second line\n",
      edit: {
        text: "first line\nthird line",
        selectionStart: 11,
        selectionEnd: 11,
      },
    });
    expect(applyCutCurrentLine("", 0)).toBeNull();
  });

  it("coalesces rapid typing into undo steps and separates structural edits", () => {
    const history = new EditorHistory({ text: "", selectionStart: 0, selectionEnd: 0 });
    history.push({ text: "a", selectionStart: 1, selectionEnd: 1 }, { now: 100 });
    history.push({ text: "ab", selectionStart: 2, selectionEnd: 2 }, { now: 200 });
    history.push({ text: "abc", selectionStart: 3, selectionEnd: 3 }, { now: 300 });
    // Space creates a boundary
    history.push({ text: "abc ", selectionStart: 4, selectionEnd: 4 }, { now: 350 });
    // Forced structural edit
    history.push({ text: "abc def", selectionStart: 7, selectionEnd: 7 }, { forceBreak: true, now: 360 });

    expect(history.undo()?.text).toBe("abc ");
    expect(history.undo()?.text).toBe("abc");
    expect(history.undo()?.text).toBe("");
    expect(history.canUndo()).toBe(false);
    expect(history.redo()?.text).toBe("abc");
    expect(history.redo()?.text).toBe("abc ");
    expect(history.redo()?.text).toBe("abc def");
  });

  it("validates identifiers and performs atomic scoped rename", () => {
    expect(isValidIdentifierName("nextCount")).toBe(true);
    expect(isValidIdentifierName("_tmp$1")).toBe(true);
    expect(isValidIdentifierName("123bad")).toBe(false);
    expect(isValidIdentifierName("has space")).toBe(false);

    const src = "const foo = 1;\nreturn foo + other.foo;";
    const res = applyScopedRename(
      src,
      [
        { offset: 6, endOffset: 9, isActive: false },
        { offset: 22, endOffset: 25, isActive: true },
      ],
      "barValue",
    );
    expect(res).not.toBeNull();
    expect(res!.text).toBe("const barValue = 1;\nreturn barValue + other.foo;");
    expect(res!.text.slice(res!.selectionStart, res!.selectionEnd)).toBe("barValue");
    expect(applyScopedRename(src, [{ offset: 6, endOffset: 9 }], "bad name")).toBeNull();
  });
});
