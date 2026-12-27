import { memo } from "react";
import { textRangeInElement } from "./file-navigation";

export type OverlayHighlightKind =
  | "word-read"
  | "word-write"
  | "word-active-read"
  | "word-active-write"
  | "bracket-match"
  | "bracket-mismatch"
  | "find"
  | "find-active";

export interface OverlayHighlightRect {
  left: number;
  top: number;
  width: number;
  height: number;
  kind: OverlayHighlightKind;
}

export interface LineRangeHighlightSpec {
  lineEl: HTMLElement;
  start: number;
  end: number;
  kind: OverlayHighlightKind;
}

function clipBoundsForLine(lineEl: HTMLElement, stageEl: HTMLElement): { left: number; right: number } | null {
  let cur: HTMLElement | null = lineEl.parentElement;
  let minLeft = -Infinity;
  let maxRight = Infinity;
  while (cur && cur !== stageEl) {
    const cls = cur.className;
    if (
      typeof cls === "string" &&
      (cls.includes("overflow-x-auto") || cls.includes("overflow-auto"))
    ) {
      const box = cur.getBoundingClientRect();
      let left = box.left;
      const stickyGutter = cur.querySelector<HTMLElement>(".helm-diff-sticky-gutter");
      if (stickyGutter) {
        const gBox = stickyGutter.getBoundingClientRect();
        if (gBox.right > left && gBox.right < box.right) {
          left = gBox.right;
        }
      }
      if (left > minLeft) minLeft = left;
      if (box.right < maxRight) maxRight = box.right;
    }
    cur = cur.parentElement;
  }
  return minLeft > -Infinity || maxRight < Infinity ? { left: minLeft, right: maxRight } : null;
}

/**
 * Measure exact pixel rects relative to `stageEl` for a list of text spans inside code lines.
 * Uses zero DOM mutation on text nodes and zero `CSS.highlights`, eliminating WebKit/WKWebView
 * repaint ghosting when selections or cursors switch rapidly.
 */
export function measureHighlightRects(
  stageEl: HTMLElement,
  specs: readonly LineRangeHighlightSpec[],
  opts?: { scrollAware?: boolean },
): OverlayHighlightRect[] {
  if (specs.length === 0) return [];
  const stageRect = stageEl.getBoundingClientRect();
  const scrollLeft = opts?.scrollAware ? stageEl.scrollLeft : 0;
  const scrollTop = opts?.scrollAware ? stageEl.scrollTop : 0;
  const rects: OverlayHighlightRect[] = [];
  const clipCache = new Map<HTMLElement, { left: number; right: number } | null>();

  for (let i = 0; i < specs.length; i += 1) {
    const { lineEl, start, end, kind } = specs[i];
    if (!lineEl.isConnected || end <= start) continue;
    let clip = clipCache.get(lineEl);
    if (clip === undefined) {
      clip = clipBoundsForLine(lineEl, stageEl);
      clipCache.set(lineEl, clip);
    }
    const range = textRangeInElement(lineEl, start, end);
    if (!range || typeof range.getClientRects !== "function") continue;
    const clientRects = range.getClientRects();
    const firstRect = rects.length;
    for (let j = 0; j < clientRects.length; j += 1) {
      const r = clientRects[j];
      if (r.width <= 0 || r.height <= 0) continue;
      let left = r.left;
      let right = r.right;
      if (clip) {
        if (left < clip.left) left = clip.left;
        if (right > clip.right) right = clip.right;
        if (right - left <= 0.5) continue;
      }
      left += scrollLeft - stageRect.left;
      right += scrollLeft - stageRect.left;
      const top = r.top - stageRect.top + scrollTop;
      // A range spanning syntax tokens can include both a parent box and
      // its text fragments. Paint adjacent/overlapping fragments once, but
      // keep separate visual rows and disjoint bidi runs separate.
      const prev = rects.length > firstRect ? rects[rects.length - 1] : null;
      if (prev && Math.abs(prev.top - top) <= 1 && Math.abs(prev.height - r.height) <= 1
        && left <= prev.left + prev.width + 0.5 && right >= prev.left - 0.5) {
        const x = Math.min(left, prev.left);
        const y = Math.min(top, prev.top);
        prev.width = Math.max(right, prev.left + prev.width) - x;
        prev.height = Math.max(top + r.height, prev.top + prev.height) - y;
        prev.left = x;
        prev.top = y;
      } else {
        rects.push({ left, top, width: right - left, height: r.height, kind });
      }
    }
  }
  return rects;
}

export function highlightRectsEqual(
  a: readonly OverlayHighlightRect[],
  b: readonly OverlayHighlightRect[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      x.kind !== y.kind ||
      Math.abs(x.left - y.left) > 0.25 ||
      Math.abs(x.top - y.top) > 0.25 ||
      Math.abs(x.width - y.width) > 0.25 ||
      Math.abs(x.height - y.height) > 0.25
    ) {
      return false;
    }
  }
  return true;
}

const KIND_CLASS: Record<OverlayHighlightKind, string> = {
  "word-read": "code-hl-word-read",
  "word-write": "code-hl-word-write",
  "word-active-read": "code-hl-word-active-read",
  "word-active-write": "code-hl-word-active-write",
  "bracket-match": "code-hl-bracket-match",
  "bracket-mismatch": "code-hl-bracket-mismatch",
  "find": "code-hl-find",
  "find-active": "code-hl-find-active",
};

/**
 * Pure positioned overlay layer painted behind syntax-highlighted text nodes.
 * Because rects are normal DOM elements committed synchronously in layout,
 * switching cursor/selection clears previous rects in the exact same paint frame.
 */
export const CodeHighlightLayer = memo(function CodeHighlightLayer({
  rects,
  zIndexClass = "z-0",
}: {
  rects: readonly OverlayHighlightRect[];
  zIndexClass?: string;
}) {
  if (rects.length === 0) return null;
  return (
    <div
      aria-hidden="true"
      data-code-highlight-layer="true"
      className={`pointer-events-none absolute inset-0 overflow-hidden ${zIndexClass}`}
    >
      {rects.map((rect, idx) => (
        <span
          key={idx}
          style={{
            transform: `translate(${rect.left}px, ${rect.top}px)`,
            width: `${rect.width}px`,
            height: `${rect.height}px`,
          }}
          className={`code-hl-rect ${KIND_CLASS[rect.kind]}`}
        />
      ))}
    </div>
  );
});
