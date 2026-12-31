import { describe, expect, it, vi } from "vitest";
import composerSrc from "./Composer.tsx?raw";
import {
  clearEditorContentsNative,
  clearPasteTextCacheForTest,
  clearRangeNative,
  deleteCodeRefChipNative,
  deletePasteChipNative,
  deleteQuoteChipNative,
  deleteRangeInPlace,
  extractSelectedSegments,
  findAdjacentChipElementForDeletion,
  findAdjacentQuoteForDeletion,
  findAdjacentRemovableChipForDeletion,
  insertCodeRefChipAtRange,
  insertMentionAtRange,
  insertPasteChipAtRange,
  insertPlainTextAtRange,
  insertSegmentsAtRange,
  isCaretOnVisualEdgeLine,
  isCodeRefChipNode,
  isHistoryInputType,
  isPasteChipNode,
  isQuoteChipNode,
  isRedoShortcut,
  isUndoRedoShortcut,
  isUndoShortcut,
  normalizePastedText,
  parseClipboardDraftSegments,
  parseDomToSegments,
  readComposerCaretPosition,
  reconcilePastedSegments,
  registerPasteText,
  removeChipElementInPlace,
  removeTrailingSpaceAfterChip,
  resolvePasteText,
  shouldHandlePlusMenuKey,
  stripOrphanMentions,
  syncSelectedChipHighlights,
  type RectLike,
} from "./composer-editor";
import type { AttachmentItem, DraftSegment } from "../chat/composer-model";

interface FakeNode {
  nodeType: number;
  nodeName: string;
  parentNode: FakeElement | null;
  childNodes: FakeNode[];
  nextSibling: FakeNode | null;
  textContent: string;
  contains(target: FakeNode | null): boolean;
}

class FakeText implements FakeNode {
  nodeType = 3;
  nodeName = "#text";
  parentNode: FakeElement | null = null;
  childNodes: FakeNode[] = [];
  private _text: string;
  lineRects?: (start: number, end: number) => RectLike[];

  constructor(text: string, lineRects?: (start: number, end: number) => RectLike[]) {
    this._text = text;
    this.lineRects = lineRects;
  }

  get textContent(): string {
    return this._text;
  }

  set textContent(value: string) {
    this._text = value;
  }

  get data(): string {
    return this._text;
  }

  get length(): number {
    return this._text.length;
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
      ? this.parentNode.childNodes[idx + 1]
      : null;
  }

  get previousSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
  }

  contains(target: FakeNode | null): boolean {
    return target === this;
  }
}

class FakeElement implements FakeNode {
  nodeType = 1;
  nodeName: string;
  parentNode: FakeElement | null = null;
  childNodes: FakeNode[] = [];
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  classList: { contains: (cls: string) => boolean };
  private classes = new Set<string>();
  rect: RectLike | null = null;
  focused = false;
  outerHTML = "";

  constructor(tag: string, opts?: { classes?: string[]; dataset?: Record<string, string>; rect?: RectLike }) {
    this.nodeName = tag.toUpperCase();
    for (const cls of opts?.classes ?? []) this.classes.add(cls);
    if (opts?.dataset) this.dataset = { ...opts.dataset };
    if (opts?.rect) this.rect = opts.rect;
    this.classList = {
      contains: (cls: string) => this.classes.has(cls),
    };
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === "data-selected") this.dataset.selected = value;
    if (name === "data-armed-delete") this.dataset.armedDelete = value;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "data-selected") delete this.dataset.selected;
    if (name === "data-armed-delete") delete this.dataset.armedDelete;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  append(...nodes: FakeNode[]): this {
    for (const node of nodes) {
      node.parentNode = this;
      this.childNodes.push(node);
    }
    return this;
  }

  appendChild(node: FakeNode): FakeNode {
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }

  removeChild(node: FakeNode): FakeNode {
    const idx = this.childNodes.indexOf(node);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      node.parentNode = null;
    }
    return node;
  }

  focus(): void {
    this.focused = true;
  }

  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join("");
  }

  set innerHTML(value: string) {
    if (value === "") {
      for (const child of this.childNodes) child.parentNode = null;
      this.childNodes = [];
    }
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
      ? this.parentNode.childNodes[idx + 1]
      : null;
  }

  get previousSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
  }

  contains(target: FakeNode | null): boolean {
    if (!target) return false;
    if (target === this) return true;
    return this.childNodes.some((child) => child.contains(target));
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const wantMention = selector.includes(".mention-chip");
    const wantQuote = selector.includes(".quote-chip");
    const wantPaste = selector.includes(".paste-chip");
    const wantCodeRef = selector.includes(".code-ref-chip");
    const walk = (el: FakeElement) => {
      for (const child of el.childNodes) {
        if (child instanceof FakeElement) {
          if (
            (wantMention && child.classList.contains("mention-chip")) ||
            (wantQuote && child.classList.contains("quote-chip")) ||
            (wantPaste && child.classList.contains("paste-chip")) ||
            (wantCodeRef && child.classList.contains("code-ref-chip"))
          ) {
            out.push(child);
          }
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }

  getBoundingClientRect(): RectLike {
    return this.rect ?? { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
  }
}

class FakeRange {
  startContainer: FakeNode;
  startOffset: number;
  endContainer: FakeNode;
  endOffset: number;
  private customRects?: RectLike[];

  constructor(
    startContainer: FakeNode,
    startOffset: number,
    endContainer: FakeNode = startContainer,
    endOffset: number = startOffset,
    customRects?: RectLike[],
  ) {
    this.startContainer = startContainer;
    this.startOffset = startOffset;
    this.endContainer = endContainer;
    this.endOffset = endOffset;
    this.customRects = customRects;
  }

  setStart(node: FakeNode, offset: number): void {
    this.startContainer = node;
    this.startOffset = offset;
  }

  setEnd(node: FakeNode, offset: number): void {
    this.endContainer = node;
    this.endOffset = offset;
  }

  setStartBefore(node: FakeNode): void {
    if (node.parentNode) {
      this.startContainer = node.parentNode;
      this.startOffset = node.parentNode.childNodes.indexOf(node);
    }
  }

  setStartAfter(node: FakeNode): void {
    if (node.parentNode) {
      this.startContainer = node.parentNode;
      this.startOffset = node.parentNode.childNodes.indexOf(node) + 1;
    }
  }

  setEndAfter(node: FakeNode): void {
    if (node.parentNode) {
      this.endContainer = node.parentNode;
      this.endOffset = node.parentNode.childNodes.indexOf(node) + 1;
    }
  }

  get collapsed(): boolean {
    return this.startContainer === this.endContainer && this.startOffset === this.endOffset;
  }

  intersectsNode(node: FakeNode): boolean {
    if (this.collapsed) return false;
    if (this.startContainer === this.endContainer && this.startContainer instanceof FakeElement) {
      const idx = this.startContainer.childNodes.indexOf(node);
      if (idx >= 0) return idx >= this.startOffset && idx < this.endOffset;
    }
    if (this.startContainer === node || this.endContainer === node) return true;
    const parent = node.parentNode;
    if (!parent) return false;
    const nodeIdx = parent.childNodes.indexOf(node);
    const startIdx =
      this.startContainer === parent
        ? this.startOffset
        : this.startContainer.parentNode === parent
          ? parent.childNodes.indexOf(this.startContainer)
          : -1;
    const endIdx =
      this.endContainer === parent
        ? this.endOffset
        : this.endContainer.parentNode === parent
          ? parent.childNodes.indexOf(this.endContainer) + 1
          : -1;
    if (startIdx >= 0 && endIdx >= 0) {
      return nodeIdx >= startIdx && nodeIdx < endIdx;
    }
    return false;
  }

  selectNodeContents(node: FakeElement): void {
    this.startContainer = node;
    this.startOffset = 0;
    this.endContainer = node;
    this.endOffset = node.childNodes.length;
  }

  collapse(toStart = false): void {
    if (toStart) {
      this.endContainer = this.startContainer;
      this.endOffset = this.startOffset;
    } else {
      this.startContainer = this.endContainer;
      this.startOffset = this.endOffset;
    }
  }

  cloneRange(): FakeRange {
    return new FakeRange(
      this.startContainer,
      this.startOffset,
      this.endContainer,
      this.endOffset,
      this.customRects,
    );
  }

  deleteContents(): void {
    if (this.startContainer instanceof FakeText && this.startContainer === this.endContainer) {
      const text = this.startContainer.textContent;
      this.startContainer.textContent =
        text.slice(0, this.startOffset) + text.slice(this.endOffset);
      this.endOffset = this.startOffset;
      return;
    }
    if (this.startContainer instanceof FakeElement && this.startContainer === this.endContainer) {
      const count = Math.max(0, this.endOffset - this.startOffset);
      const removed = this.startContainer.childNodes.splice(this.startOffset, count);
      for (const n of removed) n.parentNode = null;
      this.endOffset = this.startOffset;
      return;
    }
    // Cross-node deletion sharing the same parent element (e.g. text -> chip -> text).
    const parent =
      this.startContainer instanceof FakeElement
        ? this.startContainer
        : this.startContainer.parentNode;
    if (!parent) return;
    let startIdx: number;
    if (this.startContainer === parent) {
      startIdx = this.startOffset;
    } else if (this.startContainer instanceof FakeText && this.startContainer.parentNode === parent) {
      this.startContainer.textContent = this.startContainer.textContent.slice(0, this.startOffset);
      startIdx = parent.childNodes.indexOf(this.startContainer) + 1;
    } else {
      return;
    }
    let endIdx: number;
    if (this.endContainer === parent) {
      endIdx = this.endOffset;
    } else if (this.endContainer instanceof FakeText && this.endContainer.parentNode === parent) {
      this.endContainer.textContent = this.endContainer.textContent.slice(this.endOffset);
      endIdx = parent.childNodes.indexOf(this.endContainer);
    } else {
      return;
    }
    if (endIdx > startIdx) {
      const removed = parent.childNodes.splice(startIdx, endIdx - startIdx);
      for (const n of removed) n.parentNode = null;
    }
    this.startContainer = parent;
    this.startOffset = startIdx;
    this.endContainer = parent;
    this.endOffset = startIdx;
  }

  insertNode(node: FakeNode): void {
    if (this.startContainer instanceof FakeText && this.startContainer.parentNode) {
      const parent = this.startContainer.parentNode;
      const text = this.startContainer.textContent;
      const before = text.slice(0, this.startOffset);
      const after = text.slice(this.startOffset);
      const idx = parent.childNodes.indexOf(this.startContainer);
      const toInsert: FakeNode[] =
        node.nodeType === 11 ? node.childNodes : [node];
      const replacement: FakeNode[] = [];
      if (before) replacement.push(new FakeText(before));
      for (const item of toInsert) {
        item.parentNode = parent;
        replacement.push(item);
      }
      if (after) replacement.push(new FakeText(after));
      for (const item of replacement) item.parentNode = parent;
      parent.childNodes.splice(idx, 1, ...replacement);
    } else if (this.startContainer instanceof FakeElement) {
      const parent = this.startContainer;
      const toInsert: FakeNode[] = node.nodeType === 11 ? node.childNodes : [node];
      for (const item of toInsert) item.parentNode = parent;
      parent.childNodes.splice(this.startOffset, 0, ...toInsert);
    }
  }

  getClientRects(): RectLike[] {
    if (this.customRects) return this.customRects;
    if (
      this.startContainer instanceof FakeText &&
      this.startContainer === this.endContainer &&
      this.startContainer.lineRects
    ) {
      return this.startContainer.lineRects(this.startOffset, this.endOffset);
    }
    return [];
  }
}

function makeSelectionEnv(range: FakeRange | null) {
  let activeRange = range;
  const sel = {
    get rangeCount() {
      return activeRange ? 1 : 0;
    },
    get isCollapsed() {
      if (!activeRange) return true;
      return (
        activeRange.startContainer === activeRange.endContainer &&
        activeRange.startOffset === activeRange.endOffset
      );
    },
    get anchorNode() {
      return activeRange?.startContainer ?? null;
    },
    getRangeAt() {
      return activeRange!;
    },
    removeAllRanges() {
      activeRange = null;
    },
    addRange(next: FakeRange) {
      activeRange = next;
    },
  };
  const doc = {
    createRange: () => new FakeRange(new FakeElement("div"), 0),
    createElement: (tag: string) => new FakeElement(tag),
    createTextNode: (text: string) => new FakeText(text),
    createDocumentFragment: () => {
      const frag = new FakeElement("#fragment");
      frag.nodeType = 11;
      return {
        nodeType: 11,
        childNodes: frag.childNodes,
        appendChild(node: FakeNode) {
          frag.childNodes.push(node);
          return node;
        },
      };
    },
    execCommand: vi.fn((_command: string, _showUi?: boolean, _value?: string) => false),
  };
  const win = {
    getSelection: () => sel,
  };
  return { sel, doc, win };
}

function rect(top: number, height = 22, width = 80): RectLike {
  return { top, bottom: top + height, left: 0, right: width, width, height };
}

describe("composer-editor utilities", () => {
  it("normalizes pasted line endings and identifies undo/redo shortcuts and input types", () => {
    expect(normalizePastedText("a\r\nb\rc\nd")).toBe("a\nb\nc\nd");

    expect(isUndoRedoShortcut({ key: "z", metaKey: true, ctrlKey: false, altKey: false })).toBe(true);
    expect(isUndoRedoShortcut({ key: "Z", metaKey: true, ctrlKey: false, altKey: false })).toBe(true);
    expect(isUndoRedoShortcut({ key: "z", metaKey: false, ctrlKey: true, altKey: false })).toBe(true);
    expect(isUndoRedoShortcut({ key: "y", metaKey: false, ctrlKey: true, altKey: false })).toBe(true);
    expect(isUndoRedoShortcut({ key: "y", metaKey: true, ctrlKey: false, altKey: false })).toBe(false);
    expect(isUndoRedoShortcut({ key: "z", metaKey: true, ctrlKey: false, altKey: true })).toBe(false);
    expect(isUndoRedoShortcut({ key: "z", metaKey: false, ctrlKey: false, altKey: false })).toBe(false);

    expect(isHistoryInputType("historyUndo")).toBe(true);
    expect(isHistoryInputType("historyRedo")).toBe(true);
    expect(isHistoryInputType("insertText")).toBe(false);
  });

  it("uses native execCommand(insertText) for paste so typing 'part', pasting ' second', and Cmd-Z returns 'part'", () => {
    const editor = new FakeElement("div");
    const textNode = new FakeText("part");
    editor.append(textNode);

    const undoStack: string[] = [""];
    const redoStack: string[] = [];

    const range = new FakeRange(textNode, 4);
    const { doc, win } = makeSelectionEnv(range);
    doc.execCommand = vi.fn((command: string, _showUi?: boolean, value?: string) => {
      if (command === "insertText") {
        undoStack.push(textNode.textContent);
        redoStack.length = 0;
        const sel = win.getSelection();
        const cur = sel.getRangeAt();
        const before = textNode.textContent.slice(0, cur.startOffset);
        const after = textNode.textContent.slice(cur.endOffset);
        const inserted = value ?? "";
        textNode.textContent = before + inserted + after;
        const nextOffset = before.length + inserted.length;
        cur.setStart(textNode, nextOffset);
        cur.setEnd(textNode, nextOffset);
        return true;
      }
      return false;
    });

    const res = insertPlainTextAtRange(
      editor as unknown as HTMLElement,
      range as unknown as Range,
      " second",
      doc as unknown as Document,
      win as unknown as Window,
    );

    expect(res.usedNative).toBe(true);
    expect(editor.focused).toBe(true);
    expect(doc.execCommand).toHaveBeenCalledWith("insertText", false, " second");
    expect(textNode.textContent).toBe("part second");

    // Simulate native browser Undo (Cmd-Z) and Redo (Cmd-Shift-Z).
    redoStack.push(textNode.textContent);
    textNode.textContent = undoStack.pop()!;
    expect(textNode.textContent).toBe("part");

    undoStack.push(textNode.textContent);
    textNode.textContent = redoStack.pop()!;
    expect(textNode.textContent).toBe("part second");

    // Replacing a non-collapsed selection also goes through native insertText.
    const selRange = new FakeRange(textNode, 5, textNode, 11);
    const res2 = insertPlainTextAtRange(
      editor as unknown as HTMLElement,
      selRange as unknown as Range,
      "third",
      doc as unknown as Document,
      win as unknown as Window,
    );
    expect(res2.usedNative).toBe(true);
    expect(textNode.textContent).toBe("part third");
    textNode.textContent = undoStack.pop()!;
    expect(textNode.textContent).toBe("part second");
  });

  it("breaks native typing coalescing before and after programmatic insertText so paste is its own undo step", () => {
    const editor = new FakeElement("div");
    const textNode = new FakeText("part");
    editor.append(textNode);
    const range = new FakeRange(textNode, 4);
    const { doc, win, sel } = makeSelectionEnv(range);

    const events: string[] = [];
    const origAddRange = sel.addRange.bind(sel);
    sel.addRange = (r: FakeRange) => {
      events.push(`sel:${r.startContainer === editor ? "editor" : "text"}@${r.startOffset}`);
      origAddRange(r);
    };

    doc.execCommand = vi.fn((command: string, _showUi?: boolean, value?: string) => {
      if (command !== "insertText") return false;
      events.push(`insert:${value}`);
      textNode.textContent += value ?? "";
      origAddRange(new FakeRange(textNode, textNode.textContent.length));
      return true;
    });

    const res = insertPlainTextAtRange(
      editor as unknown as HTMLElement,
      range as unknown as Range,
      " second",
      doc as unknown as Document,
      win as unknown as Window,
    );

    expect(res.usedNative).toBe(true);
    expect(textNode.textContent).toBe("part second");
    expect(events).toEqual([
      "sel:editor@0",
      "sel:text@4",
      "insert: second",
      "sel:editor@0",
      "sel:text@11",
    ]);
  });

  it("falls back to Range insertion when execCommand is unavailable", () => {
    const editor = new FakeElement("div");
    const textNode = new FakeText("hello ");
    editor.append(textNode);
    const range = new FakeRange(textNode, 6);
    const { doc, win } = makeSelectionEnv(range);

    const res = insertPlainTextAtRange(
      editor as unknown as HTMLElement,
      range as unknown as Range,
      "world",
      doc as unknown as Document,
      win as unknown as Window,
    );

    expect(res.usedNative).toBe(false);
    expect(editor.textContent).toBe("hello world");
  });

  it("inserts mention chip directly via DOM Range without execCommand(insertHTML) and places caret after trailing space", () => {
    const editor = new FakeElement("div");
    const textNode = new FakeText("see @app");
    editor.append(textNode);
    const chip = new FakeElement("span", {
      classes: ["mention-chip"],
      dataset: { attachmentId: "a1", label: "app.ts", kind: "code" },
    });

    const range = new FakeRange(textNode, 4, textNode, 8);
    const { doc, win, sel } = makeSelectionEnv(range);
    const execSpy = vi.fn(() => true);
    doc.execCommand = execSpy;

    const res = insertMentionAtRange(
      editor as unknown as HTMLElement,
      range as unknown as Range,
      chip as unknown as HTMLSpanElement,
      doc as unknown as Document,
      win as unknown as Window,
    );

    expect(res.usedNative).toBe(false);
    expect(execSpy).not.toHaveBeenCalled();
    expect(parseDomToSegments(editor as unknown as HTMLElement)).toEqual([
      { type: "text", text: "see " },
      { type: "mention", attachmentId: "a1", label: "app.ts", kind: "code" },
      { type: "text", text: " " },
    ]);
    // Caret sits cleanly after the auto-inserted trailing space.
    const caret = sel.getRangeAt();
    expect(caret.startContainer.textContent).toBe(" ");
    expect(caret.startOffset).toBe(1);
  });

  it("clears editor contents natively when supported and falls back to innerHTML", () => {
    const editor = new FakeElement("div");
    editor.append(new FakeText(" "));
    const { doc, win } = makeSelectionEnv(new FakeRange(editor, 0));
    doc.execCommand = vi.fn((cmd: string) => {
      if (cmd === "delete") {
        editor.innerHTML = "";
        return true;
      }
      return false;
    });
    expect(clearEditorContentsNative(editor as unknown as HTMLElement, doc as unknown as Document, win as unknown as Window)).toBe(true);
    expect(editor.childNodes.length).toBe(0);

    editor.append(new FakeText(" "));
    doc.execCommand = vi.fn(() => false);
    expect(clearEditorContentsNative(editor as unknown as HTMLElement, doc as unknown as Document, win as unknown as Window)).toBe(false);
    expect(editor.childNodes.length).toBe(0);
  });

  it("parses multiline DOM structures including WebKit blocks and trailing sentinel <br>", () => {
    const editor = new FakeElement("div");
    editor.append(
      new FakeText("line 1"),
      new FakeElement("div").append(new FakeElement("br")),
      new FakeElement("div").append(
        new FakeElement("span", {
          classes: ["mention-chip"],
          dataset: { attachmentId: "a1", label: "a.ts", kind: "code" },
        }),
        new FakeElement("br"),
      ),
    );
    expect(parseDomToSegments(editor as unknown as HTMLElement)).toEqual([
      { type: "text", text: "line 1\n\n" },
      { type: "mention", attachmentId: "a1", label: "a.ts", kind: "code" },
    ]);
  });

  it("strips newly resurrected orphan mentions whose attachment was already removed", () => {
    const m1: DraftSegment = { type: "mention", attachmentId: "a1", label: "a.ts", kind: "code" };
    const m2: DraftSegment = { type: "mention", attachmentId: "a2", label: "b.ts", kind: "code" };

    // a1 was deleted from attachments and absent from prevSegments, then came back via DOM undo.
    const res = stripOrphanMentions(
      [{ type: "text", text: "check " }, m1, { type: "text", text: " and " }, m2],
      new Set(["a2"]),
      [{ type: "text", text: "check and " }, m2],
    );
    expect(res.stripped).toBe(true);
    expect(res.segments).toEqual([{ type: "text", text: "check and " }, m2]);

    // Valid mentions are untouched.
    const valid = stripOrphanMentions(
      [{ type: "text", text: "check " }, m2],
      new Set(["a2"]),
      [{ type: "text", text: "check " }],
    );
    expect(valid.stripped).toBe(false);
    expect(valid.segments).toEqual([{ type: "text", text: "check " }, m2]);
  });
});

describe("isCaretOnVisualEdgeLine", () => {
  it("treats empty editor as on both edge lines, but never hijacks non-collapsed selections", () => {
    const empty = new FakeElement("div");
    const envEmpty = makeSelectionEnv(new FakeRange(empty, 0));
    expect(
      isCaretOnVisualEdgeLine(
        empty as unknown as HTMLElement,
        "first",
        envEmpty.win as unknown as Window,
        envEmpty.doc as unknown as Document,
      ),
    ).toBe(true);
    expect(
      isCaretOnVisualEdgeLine(
        empty as unknown as HTMLElement,
        "last",
        envEmpty.win as unknown as Window,
        envEmpty.doc as unknown as Document,
      ),
    ).toBe(true);

    const editor = new FakeElement("div");
    const text = new FakeText("hello world");
    editor.append(text);
    const selRange = new FakeRange(text, 0, text, 5);
    const envSel = makeSelectionEnv(selRange);
    expect(
      isCaretOnVisualEdgeLine(
        editor as unknown as HTMLElement,
        "first",
        envSel.win as unknown as Window,
        envSel.doc as unknown as Document,
      ),
    ).toBe(false);
    expect(
      isCaretOnVisualEdgeLine(
        editor as unknown as HTMLElement,
        "last",
        envSel.win as unknown as Window,
        envSel.doc as unknown as Document,
      ),
    ).toBe(false);
  });

  it("handles hard line breaks via newlines, <br> with trailing sentinel, and WebKit <div> blocks", () => {
    // 1. Newline in text node
    const nlEditor = new FakeElement("div");
    const nlText = new FakeText("first\nsecond\nthird");
    nlEditor.append(nlText);

    const check = (ed: FakeElement, node: FakeNode, offset: number) => {
      const env = makeSelectionEnv(new FakeRange(node, offset));
      return {
        first: isCaretOnVisualEdgeLine(
          ed as unknown as HTMLElement,
          "first",
          env.win as unknown as Window,
          env.doc as unknown as Document,
        ),
        last: isCaretOnVisualEdgeLine(
          ed as unknown as HTMLElement,
          "last",
          env.win as unknown as Window,
          env.doc as unknown as Document,
        ),
      };
    };

    expect(check(nlEditor, nlText, 3)).toEqual({ first: true, last: false });
    expect(check(nlEditor, nlText, 8)).toEqual({ first: false, last: false });
    expect(check(nlEditor, nlText, 15)).toEqual({ first: false, last: true });

    // 2. <br><br> trailing empty line
    const brEditor = new FakeElement("div");
    const brText = new FakeText("line 1");
    brEditor.append(brText, new FakeElement("br"), new FakeElement("br"));
    expect(check(brEditor, brText, 6)).toEqual({ first: true, last: false });
    expect(check(brEditor, brEditor, 2)).toEqual({ first: false, last: true });

    // 3. WebKit <div> blocks (line 1 inside first <div>, line 2 inside second <div>)
    const divEditor = new FakeElement("div");
    const t1 = new FakeText("alpha");
    const t2 = new FakeText("beta");
    divEditor.append(
      new FakeElement("div").append(t1),
      new FakeElement("div").append(t2),
    );
    expect(check(divEditor, t1, 2)).toEqual({ first: true, last: false });
    expect(check(divEditor, t2, 2)).toEqual({ first: false, last: true });

    // 4. Empty first/last <div><br></div>
    const emptyDivEditor = new FakeElement("div");
    const d1 = new FakeElement("div").append(new FakeElement("br"));
    const d2 = new FakeElement("div").append(new FakeElement("br"));
    emptyDivEditor.append(d1, d2);
    expect(check(emptyDivEditor, d1, 0)).toEqual({ first: true, last: false });
    expect(check(emptyDivEditor, d2, 0)).toEqual({ first: false, last: true });

    // 5. Single WebKit trailing sentinel <br> after inline text (`<div>半句话<br></div>`)
    // must NOT add a phantom newline or block ArrowDown on the single line.
    const sentinelEditor = new FakeElement("div");
    const halfSentence = new FakeText("我打了一半的句子");
    sentinelEditor.append(halfSentence, new FakeElement("br"));
    expect(parseDomToSegments(sentinelEditor as unknown as HTMLElement)).toEqual([
      { type: "text", text: "我打了一半的句子" },
    ]);
    expect(check(sentinelEditor, halfSentence, 8)).toEqual({ first: true, last: true });
    expect(check(sentinelEditor, halfSentence, 3)).toEqual({ first: true, last: true });
  });

  it("detects soft-wrapped visual lines without hard line breaks", () => {
    // 30-char paragraph wrapping every 10 chars into 3 visual lines:
    // [0..10) -> y=100, [10..20) -> y=124, [20..30] -> y=148
    const lineFor = (offset: number) => (offset < 10 ? 0 : offset < 20 ? 1 : 2);
    const lineY = [100, 124, 148];
    const editor = new FakeElement("div");
    const wrapped = new FakeText("aaaaaaaaaabbbbbbbbbbcccccccccc", (start, end) => {
      if (start === end) {
        const line = lineFor(Math.min(start, 29));
        return [{ top: lineY[line], bottom: lineY[line] + 22, left: 10, right: 10, width: 0, height: 22 }];
      }
      const out: RectLike[] = [];
      for (let line = 0; line < 3; line += 1) {
        const lineStart = line * 10;
        const lineEnd = (line + 1) * 10;
        if (start < lineEnd && end > lineStart) {
          out.push(rect(lineY[line], 22, 100));
        }
      }
      return out;
    });
    editor.append(wrapped);

    const checkOffset = (offset: number) => {
      const env = makeSelectionEnv(new FakeRange(wrapped, offset));
      return {
        first: isCaretOnVisualEdgeLine(
          editor as unknown as HTMLElement,
          "first",
          env.win as unknown as Window,
          env.doc as unknown as Document,
        ),
        last: isCaretOnVisualEdgeLine(
          editor as unknown as HTMLElement,
          "last",
          env.win as unknown as Window,
          env.doc as unknown as Document,
        ),
      };
    };

    // Visual line 1 -> Up enters history, Down moves to visual line 2.
    expect(checkOffset(5)).toEqual({ first: true, last: false });
    // Visual line 2 -> Up/Down stay within multiline draft.
    expect(checkOffset(15)).toEqual({ first: false, last: false });
    // Visual line 3 -> Up moves to visual line 2, Down steps history.
    expect(checkOffset(25)).toEqual({ first: false, last: true });
  });

  it("handles mention chips on the same visual line and across soft-wrapped lines", () => {
    // Same visual line with slightly taller mention chip
    const singleLine = new FakeElement("div");
    const chip1 = new FakeElement("span", {
      classes: ["mention-chip"],
      dataset: { attachmentId: "a1", label: "a.ts" },
      rect: { top: 99, bottom: 123, left: 0, right: 60, width: 60, height: 24 },
    });
    const text1 = new FakeText(" note", (start, end) => [
      start === end
        ? { top: 100, bottom: 122, left: 90, right: 90, width: 0, height: 22 }
        : rect(100, 22, 40),
    ]);
    singleLine.append(chip1, text1);
    const envSingle = makeSelectionEnv(new FakeRange(text1, 5));
    expect(
      isCaretOnVisualEdgeLine(
        singleLine as unknown as HTMLElement,
        "first",
        envSingle.win as unknown as Window,
        envSingle.doc as unknown as Document,
      ),
    ).toBe(true);
    expect(
      isCaretOnVisualEdgeLine(
        singleLine as unknown as HTMLElement,
        "last",
        envSingle.win as unknown as Window,
        envSingle.doc as unknown as Document,
      ),
    ).toBe(true);

    // Mention chip wrapped onto line 2; caret immediately after chip2 at element offset
    const wrappedChips = new FakeElement("div");
    const topChip = new FakeElement("span", {
      classes: ["mention-chip"],
      dataset: { attachmentId: "a1", label: "a.ts" },
      rect: rect(100, 22, 120),
    });
    const bottomChip = new FakeElement("span", {
      classes: ["mention-chip"],
      dataset: { attachmentId: "a2", label: "b.ts" },
      rect: rect(126, 22, 120),
    });
    wrappedChips.append(topChip, bottomChip);
    const envWrapped = makeSelectionEnv(new FakeRange(wrappedChips, 2));
    expect(
      isCaretOnVisualEdgeLine(
        wrappedChips as unknown as HTMLElement,
        "first",
        envWrapped.win as unknown as Window,
        envWrapped.doc as unknown as Document,
      ),
    ).toBe(false);
    expect(
      isCaretOnVisualEdgeLine(
        wrappedChips as unknown as HTMLElement,
        "last",
        envWrapped.win as unknown as Window,
        envWrapped.doc as unknown as Document,
      ),
    ).toBe(true);
  });

  it("parses inline quote-chip spans without recursing into preview text or emitting phantom trailing newlines", () => {
    const editor = new FakeElement("div");
    const prefix = new FakeText("关于");
    const quote1 = new FakeElement("span", {
      classes: ["quote-chip"],
      dataset: { quoteId: "q1", quoteText: "第一段引用\n第二行" },
    }).append(
      new FakeElement("span", { classes: ["quote-chip-text"] }).append(
        new FakeElement("span", { classes: ["quote-chip-start"] }).append(new FakeText("第一段引用 ")),
        new FakeElement("span", { classes: ["quote-chip-end"] }).append(new FakeText("第二行")),
      ),
    );
    const mid = new FakeText(" 和 ");
    const quote2 = new FakeElement("span", {
      classes: ["quote-chip"],
      dataset: { quoteId: "q2", quoteText: "第二段引用" },
    }).append(new FakeText("第二段引用"));
    const sentinelBr = new FakeElement("br");
    editor.append(prefix, quote1, mid, quote2, sentinelBr);

    expect(isQuoteChipNode(quote1 as unknown as HTMLElement)).toBe(true);
    expect(parseDomToSegments(editor as unknown as HTMLElement)).toEqual([
      { type: "text", text: "关于" },
      { type: "quote", id: "q1", text: "第一段引用\n第二行" },
      { type: "text", text: " 和 " },
      { type: "quote", id: "q2", text: "第二段引用" },
    ]);
  });

  it("treats inline quote-chip spans on the same visual line cleanly and supports adjacent Backspace/Delete", () => {
    const editor = new FakeElement("div");
    const quote = new FakeElement("span", {
      classes: ["quote-chip"],
      dataset: { quoteId: "q1", quoteText: "原文" },
      rect: { top: 99, bottom: 123, left: 0, right: 120, width: 120, height: 24 },
    });
    const reply = new FakeText("我的回复", () => [
      { top: 100, bottom: 122, left: 124, right: 184, width: 60, height: 22 },
    ]);
    editor.append(quote, reply);

    // Caret right after inline quote on same visual line -> still on first line, Backspace targets q1
    const atReplyStart = makeSelectionEnv(new FakeRange(reply, 0));
    expect(
      isCaretOnVisualEdgeLine(
        editor as unknown as HTMLElement,
        "first",
        atReplyStart.win as unknown as Window,
        atReplyStart.doc as unknown as Document,
      ),
    ).toBe(true);
    expect(
      findAdjacentQuoteForDeletion(
        editor as unknown as HTMLElement,
        "backward",
        atReplyStart.win as unknown as Window,
      ),
    ).toBe("q1");

    // Caret mid-reply does not delete q1
    const midReply = makeSelectionEnv(new FakeRange(reply, 2));
    expect(
      findAdjacentQuoteForDeletion(
        editor as unknown as HTMLElement,
        "backward",
        midReply.win as unknown as Window,
      ),
    ).toBeNull();

    // Caret before quote -> Delete targets q1
    const beforeQuote = makeSelectionEnv(new FakeRange(editor, 0));
    expect(
      findAdjacentQuoteForDeletion(
        editor as unknown as HTMLElement,
        "forward",
        beforeQuote.win as unknown as Window,
      ),
    ).toBe("q1");
  });

  it("parses and reconciles pasted mixed-tag segments, degrading missing attachments to plain @label and deduplicating quote ids", () => {
    const raw = JSON.stringify([
      { type: "text", text: "看看 " },
      { type: "mention", attachmentId: "a1", label: "App.tsx", path: "/repo/src/App.tsx", kind: "code" },
      { type: "text", text: " 和 " },
      { type: "mention", attachmentId: "stale-id", label: "other.ts", path: "/repo/src/other.ts", kind: "code" },
      { type: "text", text: " 以及 " },
      { type: "mention", attachmentId: "gone", label: "missing.ts", kind: "code" },
      { type: "quote", id: "q1", text: "引用行1\r\n引用行2" },
    ]);

    const parsed = parseClipboardDraftSegments(raw);
    expect(parsed).toHaveLength(7);
    expect(parseClipboardDraftSegments("not json")).toBeNull();
    expect(parseClipboardDraftSegments("[]")).toBeNull();

    const attachments: AttachmentItem[] = [
      { id: "a1", kind: "code", index: 1, name: "App.tsx", path: "/repo/src/App.tsx" },
      { id: "a2", kind: "code", index: 2, name: "other.ts", path: "/repo/src/other.ts" },
    ];
    let counter = 0;
    const reconciled = reconcilePastedSegments(
      parsed!,
      attachments,
      new Set(["q1"]),
      () => `q-new-${++counter}`,
    );

    expect(reconciled).toEqual([
      { type: "text", text: "看看 " },
      { type: "mention", attachmentId: "a1", label: "App.tsx", path: "/repo/src/App.tsx", kind: "code" },
      { type: "text", text: " 和 " },
      { type: "mention", attachmentId: "a2", label: "other.ts", path: "/repo/src/other.ts", kind: "code" },
      { type: "text", text: " 以及 @missing.ts" },
      { type: "quote", id: "q-new-1", text: "引用行1\n引用行2" },
    ]);
  });

  it("inserts mixed-tag segments directly via DOM Range without calling execCommand(insertHTML)", () => {
    const editor = new FakeElement("div");
    const existing = new FakeText("prefix ");
    editor.append(existing);
    const range = new FakeRange(existing, 7);
    const { doc, win, sel } = makeSelectionEnv(range);

    const mentionChip = new FakeElement("span", {
      classes: ["mention-chip"],
      dataset: { attachmentId: "a1", label: "App.tsx", kind: "code" },
    });
    const quoteChip = new FakeElement("span", {
      classes: ["quote-chip"],
      dataset: { quoteId: "q1", quoteText: "line" },
    });
    const codeRefChip = new FakeElement("span", {
      classes: ["code-ref-chip"],
      dataset: { codeRefId: "cr1", codeRefPath: "/path/to/App.tsx", codeRefStart: "10", codeRefEnd: "20" },
    });

    const execSpy = vi.fn(() => true);
    doc.execCommand = execSpy;

    const segments: DraftSegment[] = [
      { type: "mention", attachmentId: "a1", label: "App.tsx", kind: "code" },
      { type: "text", text: " " },
      { type: "quote", id: "q1", text: "line" },
      { type: "text", text: " " },
      { type: "codeRef", id: "cr1", path: "/path/to/App.tsx", startLine: 10, endLine: 20 },
    ];
    const res = insertSegmentsAtRange(
      editor as unknown as HTMLElement,
      range as unknown as Range,
      segments,
      (seg) =>
        (seg.type === "quote"
          ? quoteChip
          : seg.type === "codeRef"
            ? codeRefChip
            : mentionChip) as unknown as HTMLSpanElement,
      doc as unknown as Document,
      win as unknown as Window,
    );

    expect(res.usedNative).toBe(false);
    expect(execSpy).not.toHaveBeenCalled();
    expect(parseDomToSegments(editor as unknown as HTMLElement)).toEqual([
      { type: "text", text: "prefix " },
      ...segments,
    ]);
    expect(sel.getRangeAt().startContainer).toBe(editor);
    expect(sel.getRangeAt().startOffset).toBe(editor.childNodes.length);
  });

  it("checks chip count increment when inserting a repeated mention for the same attachment", () => {
    const editor = new FakeElement("div");
    const existingChip = new FakeElement("span", {
      classes: ["mention-chip"],
      dataset: { attachmentId: "a1", label: "app.ts", kind: "code" },
    });
    const textNode = new FakeText(" @app");
    editor.append(existingChip, textNode);

    const newChip = new FakeElement("span", {
      classes: ["mention-chip"],
      dataset: { attachmentId: "a1", label: "app.ts", kind: "code" },
    });
    newChip.outerHTML = '<span class="mention-chip" data-attachment-id="a1">app.ts</span>';

    const range = new FakeRange(textNode, 1, textNode, 5);
    const { doc, win } = makeSelectionEnv(range);
    // Simulate execCommand returning true without actually inserting the second chip
    doc.execCommand = vi.fn(() => true);

    const res = insertMentionAtRange(
      editor as unknown as HTMLElement,
      range as unknown as Range,
      newChip as unknown as HTMLSpanElement,
      doc as unknown as Document,
      win as unknown as Window,
    );

    // Must fall back to Range insertion rather than falsely succeeding due to existingChip
    expect(res.usedNative).toBe(false);
    expect(editor.querySelectorAll(".mention-chip")).toHaveLength(2);
  });

  it("deletes a quote chip directly in place while tidying boundary space and keeping caret in place", () => {
    const editor = new FakeElement("div");
    const quote = new FakeElement("span", {
      classes: ["quote-chip"],
      dataset: { quoteId: "q1", quoteText: "原文" },
    });
    const after = new FakeText(" 后续内容");
    editor.append(quote, after);

    const { doc, win, sel } = makeSelectionEnv(new FakeRange(after, 1));
    const execSpy = vi.fn(() => true);
    doc.execCommand = execSpy;

    const deleted = deleteQuoteChipNative(
      editor as unknown as HTMLElement,
      "q1",
      doc as unknown as Document,
      win as unknown as Window,
    );
    expect(deleted).toBe(true);
    expect(execSpy).not.toHaveBeenCalled();
    expect(parseDomToSegments(editor as unknown as HTMLElement)).toEqual([
      { type: "text", text: "后续内容" },
    ]);
    expect(sel.getRangeAt().startContainer).toBe(after);
    expect(sel.getRangeAt().startOffset).toBe(0);
  });

  it("clears a trigger range via native execCommand(delete) and falls back cleanly", () => {
    const editor = new FakeElement("div");
    const text = new FakeText("hello @local");
    editor.append(text);
    const range = new FakeRange(text, 6, text, 12);
    const { doc, win } = makeSelectionEnv(range);

    doc.execCommand = vi.fn((cmd: string) => {
      if (cmd !== "delete") return false;
      text.textContent = "hello ";
      return true;
    });
    expect(
      clearRangeNative(
        editor as unknown as HTMLElement,
        range as unknown as Range,
        doc as unknown as Document,
        win as unknown as Window,
      ),
    ).toBe(true);
    expect(text.textContent).toBe("hello ");

    // Fallback when execCommand returns false
    const text2 = new FakeText("hi @foo");
    editor.innerHTML = "";
    editor.append(text2);
    const range2 = new FakeRange(text2, 3, text2, 7);
    doc.execCommand = vi.fn(() => false);
    expect(
      clearRangeNative(
        editor as unknown as HTMLElement,
        range2 as unknown as Range,
        doc as unknown as Document,
        win as unknown as Window,
      ),
    ).toBe(false);
    expect(text2.textContent).toBe("hi ");
  });

  it("guards background plus-menu capture keydown handling against hidden, inert, modal, IME, and unrelated focus (H1)", () => {
    const base = {
      visible: true,
      inInertSubtree: false,
      hasModalDialog: false,
      isIme: false,
      view: "root" as const,
      key: "Enter",
      targetInsidePlus: true,
      targetIsDocumentBody: false,
    };

    expect(shouldHandlePlusMenuKey(base)).toBe(true);
    expect(shouldHandlePlusMenuKey({ ...base, key: "ArrowDown" })).toBe(true);
    expect(shouldHandlePlusMenuKey({ ...base, key: "ArrowUp" })).toBe(true);
    expect(shouldHandlePlusMenuKey({ ...base, key: "Escape" })).toBe(true);
    expect(shouldHandlePlusMenuKey({ ...base, targetInsidePlus: false, targetIsDocumentBody: true })).toBe(true);

    // Blocked when hidden, inside inert container, behind modal dialog, or during IME
    expect(shouldHandlePlusMenuKey({ ...base, visible: false })).toBe(false);
    expect(shouldHandlePlusMenuKey({ ...base, visible: false, key: "Escape" })).toBe(false);
    expect(shouldHandlePlusMenuKey({ ...base, inInertSubtree: true })).toBe(false);
    expect(shouldHandlePlusMenuKey({ ...base, inInertSubtree: true, key: "Escape" })).toBe(false);
    expect(shouldHandlePlusMenuKey({ ...base, hasModalDialog: true })).toBe(false);
    expect(shouldHandlePlusMenuKey({ ...base, hasModalDialog: true, key: "Escape" })).toBe(false);
    expect(shouldHandlePlusMenuKey({ ...base, isIme: true })).toBe(false);
    expect(shouldHandlePlusMenuKey({ ...base, isIme: true, key: "Escape" })).toBe(false);

    // Do not hijack Enter/Arrow keys on unrelated controls outside the plus menu
    expect(
      shouldHandlePlusMenuKey({ ...base, targetInsidePlus: false, targetIsDocumentBody: false }),
    ).toBe(false);
    expect(
      shouldHandlePlusMenuKey({
        ...base,
        key: "ArrowDown",
        targetInsidePlus: false,
        targetIsDocumentBody: false,
      }),
    ).toBe(false);
    expect(
      shouldHandlePlusMenuKey({
        ...base,
        key: "ArrowUp",
        targetInsidePlus: false,
        targetIsDocumentBody: false,
      }),
    ).toBe(false);

    // Subviews handle Escape only at the document capture listener
    expect(shouldHandlePlusMenuKey({ ...base, view: "context", key: "Enter" })).toBe(false);
    expect(shouldHandlePlusMenuKey({ ...base, view: "skills", key: "ArrowDown" })).toBe(false);
    expect(shouldHandlePlusMenuKey({ ...base, view: "context", key: "Escape" })).toBe(true);

    // Do not hijack Escape from external editable inputs (e.g. sidebar search after Cmd+K)
    // or other visible menus/listboxes outside the plus popover
    expect(
      shouldHandlePlusMenuKey({
        ...base,
        key: "Escape",
        targetInsidePlus: false,
        targetIsExternalEditable: true,
      }),
    ).toBe(false);
    expect(
      shouldHandlePlusMenuKey({
        ...base,
        key: "Escape",
        targetInsidePlus: false,
        hasOtherVisibleOverlay: true,
      }),
    ).toBe(false);
    expect(
      shouldHandlePlusMenuKey({
        ...base,
        view: "context",
        key: "Escape",
        targetInsidePlus: true,
        targetIsExternalEditable: false,
        hasOtherVisibleOverlay: false,
      }),
    ).toBe(true);
  });

  it("returns the chip-expanded range from extractSelectedSegments so onCut deletes the exact copied range (M5)", () => {
    const editor = new FakeElement("div");
    const mentionLabel = new FakeText("App.tsx");
    const mentionChip = new FakeElement("span", {
      classes: ["mention-chip"],
      dataset: { attachmentId: "a1", label: "App.tsx", path: "/repo/src/App.tsx", kind: "code" },
    });
    mentionChip.append(mentionLabel);
    const middle = new FakeText(" 和 ");
    const quoteText = new FakeText("引用内容");
    const quoteChip = new FakeElement("span", {
      classes: ["quote-chip"],
      dataset: { quoteId: "q1", quoteText: "引用内容" },
    });
    quoteChip.append(quoteText);
    editor.append(mentionChip, middle, quoteChip);

    const makeCopyRange = (
      startContainer: FakeNode,
      startOffset: number,
      endContainer: FakeNode,
      endOffset: number,
    ) => {
      const r = new FakeRange(startContainer, startOffset, endContainer, endOffset) as FakeRange & {
        collapsed: boolean;
        cloneContents: () => FakeNode;
        cloneRange: () => ReturnType<typeof makeCopyRange>;
      };
      Object.defineProperty(r, "collapsed", {
        get: () => r.startContainer === r.endContainer && r.startOffset === r.endOffset,
      });
      r.cloneRange = () => makeCopyRange(r.startContainer, r.startOffset, r.endContainer, r.endOffset);
      r.cloneContents = () => {
        const frag = new FakeElement("div");
        if (r.startContainer === editor && r.endContainer === editor) {
          for (let i = r.startOffset; i < r.endOffset; i += 1) {
            const child = editor.childNodes[i];
            if (child) frag.childNodes.push(child);
          }
        }
        return frag;
      };
      return r;
    };

    const makeHostDoc = () =>
      ({
        createElement: () => {
          const el = new FakeElement("div") as FakeElement & {
            appendChild: (node: FakeNode) => FakeNode;
          };
          el.appendChild = (node: FakeNode) => {
            if (node instanceof FakeElement && node.nodeName === "DIV" && node.parentNode === null) {
              el.append(...node.childNodes);
            } else {
              el.append(node);
            }
            return node;
          };
          return el;
        },
      }) as unknown as Document;

    const collapsed = makeCopyRange(middle, 1, middle, 1);
    expect(
      extractSelectedSegments(
        editor as unknown as HTMLElement,
        collapsed as unknown as Range,
        makeHostDoc(),
      ),
    ).toEqual({ segments: [], hasStructured: false, expandedRange: null });

    const partialAcrossChips = makeCopyRange(mentionLabel, 2, quoteText, 2);
    const extracted = extractSelectedSegments(
      editor as unknown as HTMLElement,
      partialAcrossChips as unknown as Range,
      makeHostDoc(),
    );

    expect(extracted.hasStructured).toBe(true);
    expect(extracted.segments).toEqual([
      { type: "mention", attachmentId: "a1", label: "App.tsx", path: "/repo/src/App.tsx", kind: "code" },
      { type: "text", text: " 和 " },
      { type: "quote", id: "q1", text: "引用内容" },
    ]);
    const expanded = extracted.expandedRange as unknown as FakeRange;
    expect(expanded.startContainer).toBe(editor);
    expect(expanded.startOffset).toBe(0);
    expect(expanded.endContainer).toBe(editor);
    expect(expanded.endOffset).toBe(3);
  });

  it("wires file picker cancel focus recovery, soft-disabled launch feedback, and expanded onCut range in Composer (H1/M5/L4)", () => {
    expect(composerSrc).toContain('input.addEventListener("cancel", onCancel);');
    expect(composerSrc).toContain('input.removeEventListener("cancel", onCancel);');
    expect(composerSrc).toContain("if (!canLaunch && hasAnyContent) {\n        if (lockReason) showToast(lockReason, \"warn\");");
    expect(composerSrc).toContain("disabled={submitMode === \"disabled\" && !softDisabled}");
    expect(composerSrc).toContain("aria-disabled={softDisabled ? true : undefined}");
    expect(composerSrc).toContain("deleteRangeInPlace(editor, expandedRange ?? range);");
    expect(composerSrc).toContain("setPlusOpen(false);\n  }, [tab.id, setArmedChip]);");
    expect(composerSrc).toContain("if (!visible) setPlusOpen(false);");
    expect(composerSrc).toContain("isPlusSearchImeEvent");
    expect(composerSrc).toContain('document.addEventListener("focusin", onFocusIn, true);');
    expect(composerSrc).toContain('document.removeEventListener("focusin", onFocusIn, true);');
    expect(composerSrc).toContain("targetIsExternalEditable,");
    expect(composerSrc).toContain("hasOtherVisibleOverlay,");
    expect(composerSrc).toContain('[role="menu"], [role="listbox"], [data-sidebar-menu]');
  });

  it("inserts, parses, deletes, and reconciles paste and codeRef chips directly in place", () => {
    clearPasteTextCacheForTest();
    const longLog = Array.from({ length: 200 }, (_, i) => `log line ${i + 1}: event payload`).join("\n");
    registerPasteText("p-1", longLog);
    expect(resolvePasteText("p-1")).toBe(longLog);

    const editor = new FakeElement("div");
    const prefix = new FakeText("check ");
    editor.append(prefix);

    const chip = new FakeElement("span", {
      classes: ["paste-chip"],
      dataset: { pasteId: "p-1", pasteLines: "200", pasteChars: String(longLog.length) },
    });
    expect(isPasteChipNode(chip as unknown as Node)).toBe(true);

    const range = new FakeRange(prefix, 6);
    const { doc, win } = makeSelectionEnv(range);
    const execSpy = vi.fn(() => true);
    doc.execCommand = execSpy;

    const inserted = insertPasteChipAtRange(
      editor as unknown as HTMLElement,
      range as unknown as Range,
      chip as unknown as HTMLSpanElement,
      doc as unknown as Document,
      win as unknown as Window,
    );
    expect(inserted.usedNative).toBe(false);
    expect(execSpy).not.toHaveBeenCalled();

    // Parse resolves the full 200-line payload from cache without storing it in DOM attributes.
    expect(parseDomToSegments(editor as unknown as HTMLElement)).toEqual([
      { type: "text", text: "check " },
      { type: "paste", id: "p-1", text: longLog },
      { type: "text", text: " " },
    ]);

    // Caret right after chip detects paste chip for Backspace deletion.
    const afterChip = new FakeRange(editor, 2);
    const envAfter = makeSelectionEnv(afterChip);
    expect(
      findAdjacentRemovableChipForDeletion(
        editor as unknown as HTMLElement,
        "backward",
        envAfter.win as unknown as Window,
      ),
    ).toEqual({ kind: "paste", id: "p-1" });

    // Direct in-place delete removes the paste chip cleanly and keeps caret after "check ".
    const deleted = deletePasteChipNative(
      editor as unknown as HTMLElement,
      "p-1",
      doc as unknown as Document,
      win as unknown as Window,
    );
    expect(deleted).toBe(true);
    expect(parseDomToSegments(editor as unknown as HTMLElement)).toEqual([
      { type: "text", text: "check " },
    ]);

    // CodeRef chip direct insert + parse + delete
    const codeChip = new FakeElement("span", {
      classes: ["code-ref-chip"],
      dataset: {
        codeRefId: "cr-1",
        codeRefPath: "/path/to/workspace/src/App.tsx",
        codeRefStart: "12",
        codeRefEnd: "24",
      },
    });
    expect(isCodeRefChipNode(codeChip as unknown as Node)).toBe(true);
    const endRange = new FakeRange(editor, editor.childNodes.length);
    insertCodeRefChipAtRange(
      editor as unknown as HTMLElement,
      endRange as unknown as Range,
      codeChip as unknown as HTMLSpanElement,
      doc as unknown as Document,
      win as unknown as Window,
    );
    expect(parseDomToSegments(editor as unknown as HTMLElement)).toEqual([
      { type: "text", text: "check " },
      {
        type: "codeRef",
        id: "cr-1",
        path: "/path/to/workspace/src/App.tsx",
        startLine: 12,
        endLine: 24,
      },
      { type: "text", text: " " },
    ]);
    expect(
      deleteCodeRefChipNative(
        editor as unknown as HTMLElement,
        "cr-1",
        doc as unknown as Document,
        win as unknown as Window,
      ),
    ).toBe(true);
    expect(parseDomToSegments(editor as unknown as HTMLElement)).toEqual([
      { type: "text", text: "check " },
    ]);

    // Clipboard round-trip deduplicates paste and codeRef IDs and registers reconciled text.
    const rawClip = JSON.stringify([
      { type: "paste", id: "p-1", text: "a\r\nb" },
      { type: "text", text: " " },
      { type: "codeRef", id: "cr-1", path: "/path/to/a.ts", startLine: 5, endLine: 9 },
    ]);
    const parsedClip = parseClipboardDraftSegments(rawClip);
    expect(parsedClip).toEqual([
      { type: "paste", id: "p-1", text: "a\r\nb" },
      { type: "text", text: " " },
      { type: "codeRef", id: "cr-1", path: "/path/to/a.ts", startLine: 5, endLine: 9 },
    ]);
    let seq = 0;
    const reconciled = reconcilePastedSegments(
      parsedClip!,
      [],
      new Set(),
      () => `q-${++seq}`,
      new Set(["p-1"]),
      () => `p-new-${++seq}`,
      new Set(["cr-1"]),
      () => `cr-new-${++seq}`,
    );
    expect(reconciled).toEqual([
      { type: "paste", id: "p-new-1", text: "a\nb" },
      { type: "text", text: " " },
      { type: "codeRef", id: "cr-new-2", path: "/path/to/a.ts", startLine: 5, endLine: 9 },
    ]);
    expect(resolvePasteText("p-new-1")).toBe("a\nb");
  });

  it("bypasses slow execCommand(insertText) for very large plain-text inserts and parses 2000 lines in linear time", () => {
    const editor = new FakeElement("div");
    const seed = new FakeText("");
    editor.append(seed);
    const range = new FakeRange(seed, 0);
    const { doc, win } = makeSelectionEnv(range);
    const execSpy = vi.fn(() => true);
    doc.execCommand = execSpy;

    const hugeText = Array.from({ length: 100 }, (_, i) => `row-${i}-${"x".repeat(50)}`).join("\n");
    const res = insertPlainTextAtRange(
      editor as unknown as HTMLElement,
      range as unknown as Range,
      hugeText,
      doc as unknown as Document,
      win as unknown as Window,
    );
    expect(res.usedNative).toBe(false);
    expect(execSpy).not.toHaveBeenCalled();
    expect(editor.textContent).toBe(hugeText);

    // O(N) parseDomToSegments on 2000 <br>-separated lines finishes quickly and preserves exact text.
    const multiLineEditor = new FakeElement("div");
    for (let i = 0; i < 2000; i += 1) {
      multiLineEditor.append(new FakeText(`L${i}`));
      if (i < 1999) multiLineEditor.append(new FakeElement("br"));
    }
    const parsed = parseDomToSegments(multiLineEditor as unknown as HTMLElement);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].type).toBe("text");
    if (parsed[0].type === "text") {
      expect(parsed[0].text.startsWith("L0\nL1\n")).toBe(true);
      expect(parsed[0].text.endsWith("\nL1999")).toBe(true);
    }

    // Undo / Redo shortcut classification.
    expect(isUndoShortcut({ key: "z", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBe(true);
    expect(isUndoShortcut({ key: "z", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true })).toBe(false);
    expect(isRedoShortcut({ key: "z", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true })).toBe(true);
    expect(isRedoShortcut({ key: "y", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false })).toBe(true);
    expect(isRedoShortcut({ key: "z", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBe(false);

    // Backspace/Delete at the start/end of a block line must not delete a chip on an adjacent line.
    const blockEditor = new FakeElement("div");
    const chip = new FakeElement("span", { classes: ["paste-chip"], dataset: { pasteId: "p-block" } });
    const nextLine = new FakeElement("div");
    const nextText = new FakeText("hello");
    nextLine.append(nextText);
    blockEditor.append(chip, nextLine);
    const lineStartEnv = makeSelectionEnv(new FakeRange(nextText, 0));
    expect(
      findAdjacentRemovableChipForDeletion(
        blockEditor as unknown as HTMLElement,
        "backward",
        lineStartEnv.win as unknown as Window,
      ),
    ).toBeNull();
  });

  it("reads exact normalized segment caret positions across plain text, chips, and WebKit blocks", () => {
    const editor = new FakeElement("div");
    const chip = new FakeElement("span", {
      classes: ["mention-chip"],
      dataset: { attachmentId: "att-1", label: "App.tsx", kind: "code" },
    });
    const textAfter = new FakeText(" 帮我看看");
    const line2Block = new FakeElement("div");
    const line2Text = new FakeText("第二行");
    line2Block.append(line2Text);
    editor.append(chip, textAfter, line2Block);

    const segments = parseDomToSegments(editor as unknown as HTMLElement);
    expect(segments).toEqual([
      { type: "mention", attachmentId: "att-1", label: "App.tsx", kind: "code" },
      { type: "text", text: " 帮我看看\n第二行" },
    ]);

    // Caret before leading chip
    const envBeforeChip = makeSelectionEnv(new FakeRange(editor, 0));
    expect(
      readComposerCaretPosition(
        editor as unknown as HTMLElement,
        segments,
        envBeforeChip.win as unknown as Window,
      ),
    ).toEqual({ kind: "beforeSegment", segmentIndex: 0 });

    // Caret inside text after chip on line 1
    const envLine1 = makeSelectionEnv(new FakeRange(textAfter, 3));
    expect(
      readComposerCaretPosition(
        editor as unknown as HTMLElement,
        segments,
        envLine1.win as unknown as Window,
      ),
    ).toEqual({ kind: "text", segmentIndex: 1, charOffset: 3 });

    // Caret inside WebKit <div> block on line 2 (" 帮我看看" = 5 + "\n" = 1 + "第" = 1 -> offset 7)
    const envLine2 = makeSelectionEnv(new FakeRange(line2Text, 1));
    expect(
      readComposerCaretPosition(
        editor as unknown as HTMLElement,
        segments,
        envLine2.win as unknown as Window,
      ),
    ).toEqual({ kind: "text", segmentIndex: 1, charOffset: 7 });
  });

  it("supports 2-step Backspace deletion after @ mention without jumping caret to line start", () => {
    const editor = new FakeElement("div");
    const line1 = new FakeElement("div");
    line1.append(new FakeText("第一行内容"));
    const line2 = new FakeElement("div");
    const before = new FakeText("请看");
    const imgChip = new FakeElement("span", {
      classes: ["mention-chip"],
      dataset: { attachmentId: "img-1", label: "图片 1", kind: "image" },
    });
    const trailingSpace = new FakeText(" ");
    line2.append(before, imgChip, trailingSpace);
    editor.append(line1, line2);

    // Step 1: Caret is right after the auto-inserted trailing space following the chip.
    const env1 = makeSelectionEnv(new FakeRange(trailingSpace, 1));
    const adj1 = findAdjacentChipElementForDeletion(
      editor as unknown as HTMLElement,
      "backward",
      env1.win as unknown as Window,
    );
    expect(adj1).toEqual({
      chip: imgChip,
      trailingSpace: { node: trailingSpace, index: 0 },
    });

    // Removing the trailing space places the caret flush right after the chip (still on line 2).
    removeTrailingSpaceAfterChip(
      editor as unknown as HTMLElement,
      imgChip as unknown as HTMLElement,
      adj1!.trailingSpace!,
      env1.doc as unknown as Document,
      env1.win as unknown as Window,
    );
    expect(line2.childNodes).toEqual([before, imgChip]);
    expect(env1.sel.getRangeAt().startContainer).toBe(line2);
    expect(env1.sel.getRangeAt().startOffset).toBe(2);

    // Step 2: Second Backspace finds the chip flush behind caret and deletes it in place.
    const adj2 = findAdjacentChipElementForDeletion(
      editor as unknown as HTMLElement,
      "backward",
      env1.win as unknown as Window,
    );
    expect(adj2).toEqual({ chip: imgChip });

    expect(
      removeChipElementInPlace(
        editor as unknown as HTMLElement,
        imgChip as unknown as HTMLElement,
        env1.doc as unknown as Document,
        env1.win as unknown as Window,
      ),
    ).toBe(true);
    expect(parseDomToSegments(editor as unknown as HTMLElement)).toEqual([
      { type: "text", text: "第一行内容\n请看" },
    ]);
    // Caret stays at the exact end of "请看" (offset 2), NEVER jumping to line start (0)!
    expect(env1.sel.getRangeAt().startContainer).toBe(before);
    expect(env1.sel.getRangeAt().startOffset).toBe(2);
  });

  it("merges surrounding text nodes and preserves exact caret seam when deleting a mid-sentence chip or range", () => {
    const editor = new FakeElement("div");
    const left = new FakeText("前半句");
    const chip = new FakeElement("span", {
      classes: ["mention-chip"],
      dataset: { attachmentId: "img-2", label: "图片 2", kind: "image" },
    });
    const right = new FakeText("后半句");
    editor.append(left, chip, right);

    const env = makeSelectionEnv(new FakeRange(right, 0));
    expect(
      removeChipElementInPlace(
        editor as unknown as HTMLElement,
        chip as unknown as HTMLElement,
        env.doc as unknown as Document,
        env.win as unknown as Window,
      ),
    ).toBe(true);
    expect(editor.childNodes).toEqual([left]);
    expect(left.textContent).toBe("前半句后半句");
    expect(env.sel.getRangeAt().startContainer).toBe(left);
    expect(env.sel.getRangeAt().startOffset).toBe(3);

    // Non-collapsed range spanning text -> chip -> text deletes cleanly in place.
    const editor2 = new FakeElement("div");
    const a = new FakeText("hello ");
    const c = new FakeElement("span", {
      classes: ["code-ref-chip"],
      dataset: { codeRefId: "cr-2", codeRefPath: "/path/to/a.ts", codeRefStart: "1", codeRefEnd: "3" },
    });
    const b = new FakeText(" world");
    editor2.append(a, c, b);
    const range = new FakeRange(a, 2, b, 3);
    const env2 = makeSelectionEnv(range);
    expect(
      deleteRangeInPlace(
        editor2 as unknown as HTMLElement,
        range as unknown as Range,
        env2.doc as unknown as Document,
        env2.win as unknown as Window,
      ),
    ).toBe(true);
    expect(editor2.textContent).toBe("herld");
    expect(env2.sel.getRangeAt().startContainer).toBe(a);
    expect(env2.sel.getRangeAt().startOffset).toBe(2);
  });

  it("toggles atomic data-selected highlights on inline chips intersecting a non-collapsed selection", () => {
    const editor = new FakeElement("div");
    const t1 = new FakeText("2、");
    const imgChip = new FakeElement("span", {
      classes: ["mention-chip"],
      dataset: { attachmentId: "img-2", label: "图片 2", kind: "image" },
    });
    const t2 = new FakeText("这个图片");
    const otherChip = new FakeElement("span", {
      classes: ["code-ref-chip"],
      dataset: { codeRefId: "cr-9", codeRefPath: "/path/to/a.ts", codeRefStart: "1", codeRefEnd: "2" },
    });
    editor.append(t1, imgChip, t2, otherChip);

    // Non-collapsed selection covering t1..t2 highlights imgChip only
    const envSelected = makeSelectionEnv(new FakeRange(editor, 0, editor, 3));
    expect(
      syncSelectedChipHighlights(editor as unknown as HTMLElement, envSelected.win as unknown as Window),
    ).toBe(true);
    expect(imgChip.dataset.selected).toBe("true");
    expect(otherChip.dataset.selected).toBeUndefined();

    // Collapsed caret clears all data-selected attributes
    const envCollapsed = makeSelectionEnv(new FakeRange(t2, 1));
    expect(
      syncSelectedChipHighlights(editor as unknown as HTMLElement, envCollapsed.win as unknown as Window),
    ).toBe(false);
    expect(imgChip.dataset.selected).toBeUndefined();
    expect(otherChip.dataset.selected).toBeUndefined();
  });
});
