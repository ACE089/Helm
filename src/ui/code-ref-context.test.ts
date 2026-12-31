import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  CodeRefChip,
  CodeRefHoverPopover,
  createCodeRefChipDomElement,
} from "./CodeRefChip";
import { UserBubbleContent } from "./UserBubbleContent";
import {
  joinAbsoluteFilePath,
  lineRangeFromCharOffsets,
  resolveDiffCodeRefContext,
  resolveFileCodeRefContext,
} from "./code-ref-context";

class MockEl {
  nodeType = 1;
  tagName: string;
  parentNode: MockEl | null = null;
  parentElement: MockEl | null = null;
  childNodes: Array<MockEl | MockText> = [];
  dataset: Record<string, string> = {};
  className = "";
  contentEditable = "";
  innerHTML = "";
  value = "";
  selectionStart = 0;
  selectionEnd = 0;

  constructor(tag: string, dataset?: Record<string, string>) {
    this.tagName = tag.toUpperCase();
    if (dataset) this.dataset = { ...dataset };
  }

  append(...nodes: Array<MockEl | MockText>): this {
    for (const node of nodes) {
      node.parentNode = this;
      node.parentElement = this;
      this.childNodes.push(node);
    }
    return this;
  }

  appendChild<T extends MockEl | MockText>(node: T): T {
    this.append(node);
    return node;
  }

  get previousSibling(): MockEl | MockText | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
  }

  contains(target: unknown): boolean {
    if (target === this) return true;
    return this.childNodes.some((child) =>
      child instanceof MockEl ? child.contains(target) : child === target,
    );
  }

  matchesSelector(selector: string): boolean {
    for (const part of selector.split(",").map((s) => s.trim())) {
      if (part === "textarea" && this.tagName === "TEXTAREA") return true;
      if (part === "[data-code-line]" && this.dataset.codeLine !== undefined) return true;
      if (part === "[data-line-number]" && this.dataset.lineNumber !== undefined) return true;
      if (part === "[data-diff-new-line]" && this.dataset.diffNewLine !== undefined) return true;
      if (part === "[data-diff-old-line]" && this.dataset.diffOldLine !== undefined) return true;
      if (part === "[data-diff-code-line]" && this.dataset.diffCodeLine !== undefined) return true;
      if (part === "[data-diff-side]" && this.dataset.diffSide !== undefined) return true;
    }
    return false;
  }

  closest(selector: string): MockEl | null {
    let cur: MockEl | null = this;
    while (cur) {
      if (cur.matchesSelector(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelector(selector: string): MockEl | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): MockEl[] {
    const out: MockEl[] = [];
    const walk = (el: MockEl) => {
      for (const child of el.childNodes) {
        if (child instanceof MockEl) {
          if (child.matchesSelector(selector)) out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }
}

class MockText {
  nodeType = 3;
  parentNode: MockEl | null = null;
  parentElement: MockEl | null = null;
  textContent: string;

  constructor(text: string) {
    this.textContent = text;
  }

  get previousSibling(): MockEl | MockText | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
  }
}

describe("code-ref-context resolution", () => {
  it("joins workspace and relative paths while keeping absolute, tilde, and virtual paths intact", () => {
    expect(joinAbsoluteFilePath("/path/to/workspace", "src/App.tsx")).toBe(
      "/path/to/workspace/src/App.tsx",
    );
    expect(joinAbsoluteFilePath("/path/to/workspace/", "./src/App.tsx")).toBe(
      "/path/to/workspace/src/App.tsx",
    );
    expect(joinAbsoluteFilePath("/path/to/workspace", "/abs/file.java")).toBe("/abs/file.java");
    expect(joinAbsoluteFilePath("/path/to/workspace", "~/notes.md")).toBe("~/notes.md");
    expect(joinAbsoluteFilePath("/path/to/workspace", "jar:///lib/a.jar!/A.java")).toBe(
      "jar:///lib/a.jar!/A.java",
    );
  });

  it("computes 1-based line ranges from char offsets and clamps trailing newline column-0 boundary", () => {
    const sample = "line1\nline2\nline3\nline4";
    // Selecting exact "line2\n" ends at col 0 of line 3 -> should clamp to lines 2-2.
    expect(lineRangeFromCharOffsets(sample, 6, 12)).toEqual({ startLine: 2, endLine: 2 });
    // Selecting across line 2 into line 3 -> lines 2-3.
    expect(lineRangeFromCharOffsets(sample, 6, 15)).toEqual({ startLine: 2, endLine: 3 });
    // Collapsed caret on line 3.
    expect(lineRangeFromCharOffsets(sample, 14, 14)).toEqual({ startLine: 3, endLine: 3 });
  });

  it("resolves file viewer codeRef for editable textarea, virtual select-all, DOM selection, and right-clicked line", () => {
    const fullPath = "/path/to/workspace/src/RuleChecker.java";
    const rawText = "a\nb\nc\nd\ne";
    const codeLines = rawText.split("\n");

    // 1. Virtual select-all
    expect(
      resolveFileCodeRefContext({
        fullPath,
        rawText,
        codeLines,
        editable: false,
        virtualSelectAll: true,
        container: null,
        domSelection: null,
        eventTarget: null,
      }),
    ).toEqual({
      selectedText: rawText,
      codeRef: { path: fullPath, startLine: 1, endLine: 5 },
    });

    // 2. Editable textarea non-collapsed selection (lines 2-3, ending at col 0 of line 4)
    expect(
      resolveFileCodeRefContext({
        fullPath,
        rawText,
        codeLines,
        editable: true,
        editableSelection: { start: 2, end: 6 },
        container: null,
        domSelection: null,
        eventTarget: null,
      }),
    ).toEqual({
      selectedText: "b\nc\n",
      codeRef: { path: fullPath, startLine: 2, endLine: 3 },
    });

    // 3. Read-only DOM selection spanning lines 2..4 where end lands at offset 0 of line 4 -> clamps to 2..3
    const container = new MockEl("div");
    const l2 = new MockEl("div", { codeLine: "2" });
    const t2 = new MockText("b");
    l2.append(t2);
    const l3 = new MockEl("div", { codeLine: "3" });
    const t3 = new MockText("c");
    l3.append(t3);
    const l4 = new MockEl("div", { codeLine: "4" });
    const t4 = new MockText("d");
    l4.append(t4);
    container.append(l2, l3, l4);

    const domSelection = {
      rangeCount: 1,
      isCollapsed: false,
      anchorNode: t2,
      toString: () => "b\nc",
      getRangeAt: () => ({
        startContainer: t2,
        startOffset: 0,
        endContainer: t4,
        endOffset: 0,
      }),
    } as unknown as Selection;

    expect(
      resolveFileCodeRefContext({
        fullPath,
        rawText,
        codeLines,
        editable: false,
        container: container as unknown as HTMLElement,
        domSelection,
        eventTarget: l3 as unknown as HTMLElement,
      }),
    ).toEqual({
      selectedText: "b\nc",
      codeRef: { path: fullPath, startLine: 2, endLine: 3 },
    });

    // 4. Collapsed right-click on line 4 falls back to single line 4
    expect(
      resolveFileCodeRefContext({
        fullPath,
        rawText,
        codeLines,
        editable: false,
        container: container as unknown as HTMLElement,
        domSelection: null,
        eventTarget: l4 as unknown as HTMLElement,
      }),
    ).toEqual({
      selectedText: "",
      codeRef: { path: fullPath, startLine: 4, endLine: 4 },
    });
  });

  it("resolves diff viewer codeRef across single-repo, multi-repo, inline edit textarea, and split deleted lines", () => {
    // 1. Multi-repo inline-edit textarea starting at line 40
    const diffContainer = new MockEl("div");
    const ta = new MockEl("textarea", { diffRunStart: "40" });
    ta.value = "alpha\nbeta\ngamma";
    ta.selectionStart = 6;
    ta.selectionEnd = 16;
    diffContainer.append(ta);

    expect(
      resolveDiffCodeRefContext({
        cwd: "/path/to/workspace",
        repoRelPath: "services/api",
        filePath: "src/handler.ts",
        container: diffContainer as unknown as HTMLElement,
        eventTarget: ta as unknown as HTMLElement,
        domSelection: null,
      }),
    ).toEqual({
      selectedText: "beta\ngamma",
      codeRef: {
        path: "/path/to/workspace/services/api/src/handler.ts",
        startLine: 41,
        endLine: 42,
      },
    });

    // 2. Unified DOM selection spanning new lines 915..917 (ignoring trailing row whose endOffset === 0)
    const unified = new MockEl("div");
    const r1 = new MockEl("div", { diffNewLine: "915", diffOldLine: "910" });
    const c1 = new MockEl("span", { diffCodeLine: "true" });
    const txt1 = new MockText("first");
    c1.append(txt1);
    r1.append(c1);

    const r2 = new MockEl("div", { diffNewLine: "917" });
    const c2 = new MockEl("span", { diffCodeLine: "true" });
    const txt2 = new MockText("second");
    c2.append(txt2);
    r2.append(c2);

    const r3 = new MockEl("div", { diffNewLine: "918" });
    const c3 = new MockEl("span", { diffCodeLine: "true" });
    const txt3 = new MockText("next");
    c3.append(txt3);
    r3.append(c3);
    unified.append(r1, r2, r3);

    const unifiedSel = {
      rangeCount: 1,
      isCollapsed: false,
      anchorNode: txt1,
      toString: () => "first\nsecond",
      getRangeAt: () => ({
        startContainer: txt1,
        startOffset: 0,
        endContainer: txt3,
        endOffset: 0,
        intersectsNode: (node: unknown) => node === r1 || node === r2 || node === r3,
      }),
    } as unknown as Selection;

    expect(
      resolveDiffCodeRefContext({
        cwd: "/path/to/workspace",
        repoRelPath: ".",
        filePath: "src/RuleChecker.java",
        container: unified as unknown as HTMLElement,
        eventTarget: r2 as unknown as HTMLElement,
        domSelection: unifiedSel,
      }),
    ).toEqual({
      selectedText: "first\nsecond",
      codeRef: {
        path: "/path/to/workspace/src/RuleChecker.java",
        startLine: 915,
        endLine: 917,
      },
    });

    // 3. Split diff strictly on left (deleted) side uses oldPath and old line numbers
    const split = new MockEl("div");
    const leftRow = new MockEl("div", { diffOldLine: "88", diffSide: "left" });
    const leftText = new MockText("removed line");
    leftRow.append(leftText);
    split.append(leftRow);

    const leftSel = {
      rangeCount: 1,
      isCollapsed: false,
      anchorNode: leftText,
      toString: () => "removed line",
      getRangeAt: () => ({
        startContainer: leftText,
        startOffset: 0,
        endContainer: leftText,
        endOffset: 12,
        intersectsNode: (node: unknown) => node === leftRow,
      }),
    } as unknown as Selection;

    expect(
      resolveDiffCodeRefContext({
        cwd: "/path/to/workspace",
        repoRelPath: ".",
        filePath: "src/NewName.java",
        oldPath: "src/OldName.java",
        container: split as unknown as HTMLElement,
        eventTarget: leftRow as unknown as HTMLElement,
        domSelection: leftSel,
      }),
    ).toEqual({
      selectedText: "removed line",
      codeRef: {
        path: "/path/to/workspace/src/OldName.java",
        startLine: 88,
        endLine: 88,
      },
    });
  });
});

describe("CodeRefChip and UserBubbleContent rendering", () => {
  it("renders CodeRefChip, DOM element builder, and CodeRefHoverPopover cleanly", () => {
    const ref = {
      path: "/path/to/workspace/src/RuleChecker.java",
      startLine: 915,
      endLine: 923,
    };
    const chipHtml = renderToStaticMarkup(
      React.createElement(CodeRefChip, { codeRefId: "cr-1", ...ref }),
    );
    expect(chipHtml).toContain("code-ref-chip");
    expect(chipHtml).toContain("RuleChecker.java");
    expect(chipHtml).toContain(":915-923");
    expect(chipHtml).toContain('data-code-ref-path="/path/to/workspace/src/RuleChecker.java"');

    const fakeDoc = {
      createElement: (tag: string) => new MockEl(tag),
    } as unknown as Document;
    const domChip = createCodeRefChipDomElement(
      { id: "cr-dom", ...ref },
      fakeDoc,
    ) as unknown as MockEl;
    expect(domChip.contentEditable).toBe("false");
    expect(domChip.dataset.codeRefId).toBe("cr-dom");
    expect(domChip.dataset.codeRefStart).toBe("915");
    expect(domChip.dataset.codeRefEnd).toBe("923");

    const popoverHtml = renderToStaticMarkup(
      React.createElement(CodeRefHoverPopover, {
        ...ref,
        anchor: { centerX: 120, top: 20, wrapWidth: 360 },
        copied: false,
        onOpen: () => {},
        onCopy: () => {},
        onRemove: () => {},
        onMouseEnter: () => {},
        onMouseLeave: () => {},
      }),
    );
    expect(popoverHtml).toContain("popover-panel");
    expect(popoverHtml).toContain("/path/to/workspace/src/RuleChecker.java:915-923");
    expect(popoverHtml).toContain('aria-label="跳转到代码位置"');
    expect(popoverHtml).toContain('aria-label="复制代码位置"');
    expect(popoverHtml).toContain('aria-label="移除代码引用"');
  });

  it("renders inline CodeRefChip in UserBubbleContent from both structured segments and reloaded plain text, and renders image mention without @ prefix", () => {
    const fromSegments = renderToStaticMarkup(
      React.createElement(UserBubbleContent, {
        text: "请看 /path/to/workspace/src/RuleChecker.java:915-923 和 图片 1",
        segments: [
          { type: "text", text: "请看 " },
          {
            type: "codeRef",
            id: "cr-1",
            path: "/path/to/workspace/src/RuleChecker.java",
            startLine: 915,
            endLine: 923,
          },
          { type: "text", text: " 和 " },
          { type: "mention", attachmentId: "img-1", label: "图片 1", kind: "image" },
        ],
      }),
    );
    expect(fromSegments).toContain("code-ref-chip");
    expect(fromSegments).toContain("RuleChecker.java");
    expect(fromSegments).toContain(":915-923");
    // Image mention renders cleanly without "@" prefix
    expect(fromSegments).toContain(">图片 1<");
    expect(fromSegments).not.toContain("@图片 1");

    // Reloaded message from history (plain text only, no segments) still renders CodeRefChip
    const fromPlainText = renderToStaticMarkup(
      React.createElement(UserBubbleContent, {
        text: "检查一下 /path/to/workspace/src/RuleChecker.java:915-923 这里的逻辑",
      }),
    );
    expect(fromPlainText).toContain("code-ref-chip");
    expect(fromPlainText).toContain("RuleChecker.java");
    expect(fromPlainText).toContain(":915-923");

    // Reloaded history message with inline [图片 N] and attached media renders interactive mention chips
    const reloadedWithImages = renderToStaticMarkup(
      React.createElement(UserBubbleContent, {
        text: "参考 [图片 1] 和 [图片 2]，忽略 [图片 5]",
        media: [
          { id: "hist-0", kind: "image", label: "图片 1", index: 1, mediaType: "image/png", data: "AAA" },
          { id: "hist-1", kind: "image", label: "图片 2", index: 2, mediaType: "image/png", data: "BBB" },
        ],
        onPreviewMedia: () => {},
      }),
    );
    expect(reloadedWithImages).toContain("mention-chip mention-chip--interactive");
    expect(reloadedWithImages).toContain(">图片 1</button>");
    expect(reloadedWithImages).toContain(">图片 2</button>");
    expect(reloadedWithImages).toContain("忽略 [图片 5]");
  });
});
