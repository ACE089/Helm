import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import composerSrc from "./Composer.tsx?raw";
import sideChatSrc from "./SideChatPane.tsx?raw";
import { parseDomToSegments } from "./composer-editor";

async function readStylesCss(): Promise<string> {
  const fsModule = "node:fs";
  const fs = (await import(/* @vite-ignore */ fsModule)) as {
    readFileSync: (path: URL, encoding: "utf8") => string;
  };
  return fs.readFileSync(new URL("../styles.css", import.meta.url), "utf8");
}
import {
  QUOTE_CHIP_ICON_PATH,
  QuoteChip,
  QuoteHoverPopover,
  QuotePreviewText,
  clampPopoverCenterX,
  computeQuotePopoverAnchor,
  createQuoteChipDomElement,
} from "./QuoteChip";
import { UserBubbleContent } from "./UserBubbleContent";
import { SideChatUserItem } from "./SideChatPane";

interface MinimalNode {
  nodeType: number;
  nodeName: string;
  parentNode: MinimalElement | null;
  childNodes: MinimalNode[];
  textContent: string;
  nextSibling: MinimalNode | null;
}

class MinimalElement implements MinimalNode {
  nodeType = 1;
  nodeName: string;
  parentNode: MinimalElement | null = null;
  childNodes: MinimalNode[] = [];
  className = "";
  contentEditable = "";
  innerHTML = "";
  dataset: Record<string, string> = {};
  private _text = "";

  constructor(tag: string) {
    this.nodeName = tag.toUpperCase();
  }

  get classList() {
    return {
      contains: (cls: string) => this.className.split(/\s+/).includes(cls),
    };
  }

  get textContent(): string {
    if (this.childNodes.length === 0) return this._text;
    return this.childNodes.map((child) => child.textContent).join("");
  }

  set textContent(value: string) {
    this._text = value;
    this.childNodes = [];
  }

  get nextSibling(): MinimalNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
      ? this.parentNode.childNodes[idx + 1]
      : null;
  }

  appendChild(node: MinimalElement): MinimalElement {
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }

  querySelector(selector: string): MinimalElement | null {
    const cls = selector.startsWith(".") ? selector.slice(1) : selector;
    for (const child of this.childNodes) {
      if (child instanceof MinimalElement) {
        if (child.classList.contains(cls)) return child;
        const nested = child.querySelector(selector);
        if (nested) return nested;
      }
    }
    return null;
  }
}

describe("QuoteChip and unified quote UI", () => {
  it("renders unified filled icon and responsive middle-ellipsis spans for long and short quotes", () => {
    const longText = "这是一段比较长的引用内容，用来验证中间省略显示是否正常工作";
    const longMarkup = renderToStaticMarkup(
      React.createElement(QuoteChip, { quoteId: "q1", text: longText }),
    );
    expect(longMarkup).toContain('class="quote-chip"');
    expect(longMarkup).toContain('data-quote-id="q1"');
    expect(longMarkup).toContain(`d="${QUOTE_CHIP_ICON_PATH}"`);
    expect(longMarkup).toContain('fill="currentColor"');
    expect(longMarkup).toContain('class="quote-chip-text"');
    expect(longMarkup).toContain('<span class="quote-chip-start">这是一段比较长的引用内容，用来验证中间省略显示是</span>');
    expect(longMarkup).toContain('<span class="quote-chip-end">否正常工作</span>');

    const shortMarkup = renderToStaticMarkup(
      React.createElement(QuotePreviewText, { text: "短引用" }),
    );
    expect(shortMarkup).toContain('<span class="quote-chip-start">短引用</span>');
    expect(shortMarkup).not.toContain("quote-chip-end");
  });

  it("renders unified quote chips with middle ellipsis in UserBubbleContent and SideChatUserItem", () => {
    const fullQuote = "First line of quoted text\n\nSecond line ending with specific words";
    const bubbleMarkup = renderToStaticMarkup(
      React.createElement(UserBubbleContent, {
        text: `> ${fullQuote.replace(/\n/g, "\n> ")}\n\nplease check`,
        segments: [
          { type: "quote", id: "q1", text: fullQuote },
          { type: "text", text: " please check" },
        ],
      }),
    );
    expect(bubbleMarkup).toContain("quote-chip align-baseline");
    expect(bubbleMarkup).toContain(`d="${QUOTE_CHIP_ICON_PATH}"`);
    expect(bubbleMarkup).toContain("quote-chip-start");
    expect(bubbleMarkup).toContain("quote-chip-end");
    expect(bubbleMarkup).toContain(`title="${fullQuote}"`);

    const sideUserMarkup = renderToStaticMarkup(
      React.createElement(SideChatUserItem, {
        item: {
          kind: "user",
          id: "u1",
          text: "> 引用一段很长的回复内容用于验证侧边聊天用户气泡显示\n\n请解释",
          images: [],
        },
      }),
    );
    expect(sideUserMarkup).toContain(`d="${QUOTE_CHIP_ICON_PATH}"`);
    expect(sideUserMarkup).toContain("quote-chip-start");
    expect(sideUserMarkup).toContain("quote-chip-end");
  });

  it("builds contentEditable quote chip DOM with middle-ellipsis spans while keeping full un-truncated dataset.quoteText", () => {
    const fakeDoc = {
      createElement: (tag: string) => new MinimalElement(tag),
    } as unknown as Document;

    const rawText = "Line 1 with context\n\nLine 2 with important ending";
    const chip = createQuoteChipDomElement(
      { id: "q-dom", text: rawText },
      fakeDoc,
    ) as unknown as MinimalElement;

    expect(chip.contentEditable).toBe("false");
    expect(chip.dataset.quoteId).toBe("q-dom");
    expect(chip.dataset.quoteText).toBe(rawText);
    expect(chip.querySelector(".quote-chip-start")?.textContent).toBe(
      "Line 1 with context Line 2 with import",
    );
    expect(chip.querySelector(".quote-chip-end")?.textContent).toBe("ant ending");
    expect(chip.querySelector(".quote-chip-text")?.textContent).toBe(
      "Line 1 with context Line 2 with important ending",
    );

    const editor = new MinimalElement("div");
    editor.appendChild(chip);
    expect(parseDomToSegments(editor as unknown as HTMLElement)).toEqual([
      { type: "quote", id: "q-dom", text: rawText },
    ]);
  });

  it("renders QuoteHoverPopover with full quote text, Copy feedback, and Remove action", () => {
    const anchor = computeQuotePopoverAnchor(
      { left: 100, top: 80, width: 120 },
      { left: 40, top: 60, width: 320 },
    );
    expect(anchor).toEqual({ centerX: 120, top: 14, wrapWidth: 320 });

    const markup = renderToStaticMarkup(
      React.createElement(QuoteHoverPopover, {
        text: "Line A\nLine B",
        anchor,
        copied: false,
        onCopy: () => {},
        onRemove: () => {},
        onMouseEnter: () => {},
        onMouseLeave: () => {},
      }),
    );
    expect(markup).toContain("popover-panel");
    expect(markup).toContain("Line A\nLine B");
    expect(markup).toContain(`d="${QUOTE_CHIP_ICON_PATH}"`);
    expect(markup).toContain('aria-label="复制引用内容"');
    expect(markup).toContain('aria-label="移除引用"');

    const copiedMarkup = renderToStaticMarkup(
      React.createElement(QuoteHoverPopover, {
        text: "Line A",
        anchor,
        copied: true,
        onCopy: () => {},
        onRemove: () => {},
        onMouseEnter: () => {},
        onMouseLeave: () => {},
      }),
    );
    expect(copiedMarkup).toContain("text-ok");
  });

  it("clamps quote popover center horizontally across wide and narrow wrappers", () => {
    // Wide wrapper: stays centered over chip when comfortably inside bounds
    expect(clampPopoverCenterX(300, 600, 200)).toBe(300);
    // Clamps to left / right edge padding
    expect(clampPopoverCenterX(40, 600, 200)).toBe(108);
    expect(clampPopoverCenterX(580, 600, 200)).toBe(492);
    // Narrow Side Chat wrapper where popover fills usable width: centers cleanly
    expect(clampPopoverCenterX(30, 240, 224)).toBe(120);
    expect(clampPopoverCenterX(220, 240, 240)).toBe(120);
    // Initial pre-measurement fallback stays centered inside narrow wrapper
    expect(clampPopoverCenterX(20, 200, 0)).toBe(100);
    expect(clampPopoverCenterX(20, 600, 0)).toBe(128);
  });

  it("keeps SideChat, Composer, and CSS free of resting grab cursors and wired to shared quote/drag contracts", async () => {
    const stylesSrc = await readStylesCss();
    // SideChat unified quote UI (blue soft .quote-chip + QuoteHoverPopover, no native tooltip or gray border pill)
    expect(sideChatSrc).toContain("<QuoteChip");
    expect(sideChatSrc).toContain("<QuoteHoverPopover");
    expect(sideChatSrc).not.toContain("border-line/80 bg-surface-2/85");
    expect(sideChatSrc).not.toContain("IconQuote");
    expect(sideChatSrc).toContain('event.key === "Backspace" && !draft && quotes.length > 0');

    // Composer uses default cursor at rest on attachment thumbnails and unified quote helpers
    expect(composerSrc).not.toContain("cursor-grab");
    expect(composerSrc).not.toContain("active:cursor-grabbing");
    expect(composerSrc).toContain("createQuoteChipDomElement");
    expect(composerSrc).toContain("<QuoteHoverPopover");
    expect(composerSrc).toContain("<QuotePreviewText");

    // Global dragging cursor contract & resting default cursors + two-span middle-ellipsis CSS
    expect(stylesSrc).toContain('body[data-helm-dragging="true"]');
    expect(stylesSrc).toContain("cursor: grabbing !important;");
    expect(stylesSrc).not.toMatch(/cursor:\s*grab\s*;/);
    expect(stylesSrc).toContain(".quote-chip-start");
    expect(stylesSrc).toContain(".quote-chip-end");
    expect(stylesSrc).toContain("flex-shrink: 0;");
    expect(stylesSrc).toContain("white-space: pre;");
  });
});
