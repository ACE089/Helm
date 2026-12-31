import {
  segmentsStructurallyEqual,
  type AttachmentKind,
  type DraftSegment,
} from "../chat/composer-model";
import {
  getCaretVisualRect,
  INLINE_CHIP_SELECTOR,
  isCodeRefChipNode,
  isInlineChipNode,
  isMentionChipNode,
  isPasteChipNode,
  isQuoteChipNode,
  parseDomToSegments,
  resolvePasteText,
  type RectLike,
} from "./composer-editor";

export interface SegmentCursor {
  segmentIndex: number;
  charOffset: number;
}

export interface CaretDropIndicator {
  kind: "caret";
  left: number;
  top: number;
  height: number;
}

export type DropIndicator = CaretDropIndicator;

export interface ResolvedDropTarget {
  cursor: SegmentCursor;
  indicator: DropIndicator;
}

type MentionSegment = Extract<DraftSegment, { type: "mention" }>;
type QuoteSegment = Extract<DraftSegment, { type: "quote" }>;
type PasteSegment = Extract<DraftSegment, { type: "paste" }>;
type CodeRefSegment = Extract<DraftSegment, { type: "codeRef" }>;
type InlineChipSegment = MentionSegment | QuoteSegment | PasteSegment | CodeRefSegment;

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const DRAG_THRESHOLD_PX = 5;
const EDGE_SCROLL_ZONE_PX = 24;
const EDGE_SCROLL_STEP_PX = 8;
const EDITOR_HIT_SLACK_PX = 18;

type MarkedItem = DraftSegment | { type: "marker" };

function insertMarkerAtCursor(
  segments: readonly DraftSegment[],
  cursor: SegmentCursor,
): MarkedItem[] {
  const clampedIndex = Math.max(0, Math.min(cursor.segmentIndex, segments.length));
  const items: MarkedItem[] = [];
  let placed = false;

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (i === clampedIndex && !placed) {
      if (seg.type === "text") {
        const offset = Math.max(0, Math.min(cursor.charOffset, seg.text.length));
        const before = seg.text.slice(0, offset);
        const after = seg.text.slice(offset);
        if (before) items.push({ type: "text", text: before });
        items.push({ type: "marker" });
        if (after) items.push({ type: "text", text: after });
        placed = true;
        continue;
      }
      items.push({ type: "marker" });
      placed = true;
    }
    items.push(seg);
  }

  if (!placed) {
    items.push({ type: "marker" });
  }
  return items;
}

function needsTrailingSpaceAfterInlineChip(next: MarkedItem | undefined): boolean {
  if (!next) return true;
  if (next.type === "mention" || next.type === "quote" || next.type === "paste") return true;
  if (next.type === "text") {
    return next.text.length > 0 && !/^[\s\u00A0]/.test(next.text);
  }
  return false;
}

function finalizeInlineChipAtMarker(
  items: readonly MarkedItem[],
  chip: InlineChipSegment,
): { segments: DraftSegment[]; insertedSegmentIndex: number } {
  const out: DraftSegment[] = [];
  let insertedSegmentIndex = -1;

  const pushText = (text: string) => {
    if (!text) return;
    const prev = out[out.length - 1];
    if (prev && prev.type === "text") {
      prev.text += text;
    } else {
      out.push({ type: "text", text });
    }
  };

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item.type === "marker") {
      insertedSegmentIndex = out.length;
      out.push({ ...chip });
      if (needsTrailingSpaceAfterInlineChip(items[i + 1])) {
        pushText(" ");
      }
      continue;
    }
    if (item.type === "text") {
      pushText(item.text);
    } else {
      out.push({ ...item });
    }
  }

  return { segments: out, insertedSegmentIndex };
}

function moveInlineChipToSegmentCursor(
  segments: readonly DraftSegment[],
  sourceSeg: InlineChipSegment,
  targetCursor: SegmentCursor,
): { segments: DraftSegment[]; insertedSegmentIndex: number } | null {
  const marked = insertMarkerAtCursor(segments, targetCursor);
  const withoutSource: MarkedItem[] = [];

  for (let i = 0; i < marked.length; i += 1) {
    const item = marked[i];
    if (item === sourceSeg) {
      const next = marked[i + 1];
      const prev = withoutSource[withoutSource.length - 1];
      // Tidy a single auto-inserted trailing space (ASCII or WebKit NBSP) left behind by the removed inline chip
      if (next && next.type === "text" && /^[ \u00A0]/.test(next.text)) {
        const afterNext = marked[i + 2];
        const atLeftBoundary =
          !prev || (prev.type === "text" && /[\s\u00A0]$/.test(prev.text));
        const atRightBoundary =
          (/^[ \u00A0]$/.test(next.text) && !afterNext) || /^[ \u00A0]\n/.test(next.text);
        if (atLeftBoundary || atRightBoundary) {
          const rest = next.text.slice(1);
          i += 1;
          if (rest) {
            if (prev && prev.type === "text") {
              withoutSource[withoutSource.length - 1] = {
                type: "text",
                text: prev.text + rest,
              };
            } else {
              withoutSource.push({ type: "text", text: rest });
            }
          }
        }
      }
      continue;
    }
    if (item.type === "text") {
      const prev = withoutSource[withoutSource.length - 1];
      if (prev && prev.type === "text") {
        withoutSource[withoutSource.length - 1] = {
          type: "text",
          text: prev.text + item.text,
        };
        continue;
      }
    }
    withoutSource.push(item);
  }

  const result = finalizeInlineChipAtMarker(withoutSource, sourceSeg);
  if (segmentsStructurallyEqual(segments, result.segments)) {
    return null;
  }
  return result;
}

export function insertMentionAtSegmentCursor(
  segments: readonly DraftSegment[],
  cursor: SegmentCursor,
  mention: MentionSegment,
): { segments: DraftSegment[]; insertedSegmentIndex: number } {
  const marked = insertMarkerAtCursor(segments, cursor);
  return finalizeInlineChipAtMarker(marked, mention);
}

/**
 * Move the mention segment at `sourceSegmentIndex` to `targetCursor`.
 * Returns `null` when the drop would be a no-op.
 */
export function moveMentionToSegmentCursor(
  segments: readonly DraftSegment[],
  sourceSegmentIndex: number,
  targetCursor: SegmentCursor,
): { segments: DraftSegment[]; insertedSegmentIndex: number } | null {
  const sourceSeg = segments[sourceSegmentIndex];
  if (!sourceSeg || sourceSeg.type !== "mention") return null;
  return moveInlineChipToSegmentCursor(segments, sourceSeg, targetCursor);
}

/**
 * Move the inline quote chip with `sourceQuoteId` to `targetCursor`.
 * Returns `null` when the drop would leave the draft unchanged.
 */
export function moveQuoteToSegmentCursor(
  segments: readonly DraftSegment[],
  sourceQuoteId: string,
  targetCursor: SegmentCursor,
): { segments: DraftSegment[]; insertedSegmentIndex: number } | null {
  const sourceSeg = segments.find(
    (seg): seg is QuoteSegment => seg.type === "quote" && seg.id === sourceQuoteId,
  );
  if (!sourceSeg) return null;
  return moveInlineChipToSegmentCursor(segments, sourceSeg, targetCursor);
}

/**
 * Move the inline paste chip with `sourcePasteId` to `targetCursor`.
 * Returns `null` when the drop would leave the draft unchanged.
 */
export function movePasteToSegmentCursor(
  segments: readonly DraftSegment[],
  sourcePasteId: string,
  targetCursor: SegmentCursor,
): { segments: DraftSegment[]; insertedSegmentIndex: number } | null {
  const sourceSeg = segments.find(
    (seg): seg is PasteSegment => seg.type === "paste" && seg.id === sourcePasteId,
  );
  if (!sourceSeg) return null;
  return moveInlineChipToSegmentCursor(segments, sourceSeg, targetCursor);
}

/**
 * Move the inline code reference chip with `sourceCodeRefId` to `targetCursor`.
 * Returns `null` when the drop would leave the draft unchanged.
 */
export function moveCodeRefToSegmentCursor(
  segments: readonly DraftSegment[],
  sourceCodeRefId: string,
  targetCursor: SegmentCursor,
): { segments: DraftSegment[]; insertedSegmentIndex: number } | null {
  const sourceSeg = segments.find(
    (seg): seg is CodeRefSegment => seg.type === "codeRef" && seg.id === sourceCodeRefId,
  );
  if (!sourceSeg) return null;
  return moveInlineChipToSegmentCursor(segments, sourceSeg, targetCursor);
}

function isBlockElement(el: HTMLElement): boolean {
  return el.nodeName === "DIV" || el.nodeName === "P";
}

function isMeaningfulNode(node: Node): boolean {
  if (node.nodeType === TEXT_NODE) {
    return (node.textContent ?? "").replace(/\u200B/g, "").length > 0;
  }
  return node.nodeType === ELEMENT_NODE;
}

function hasMeaningfulNodesAfter(root: HTMLElement, node: Node): boolean {
  let cur: Node | null = node;
  while (cur && cur !== root) {
    let sibling = cur.nextSibling;
    while (sibling) {
      if (isMeaningfulNode(sibling)) return true;
      sibling = sibling.nextSibling;
    }
    cur = cur.parentNode;
  }
  return false;
}

function isTrailingSentinelBr(
  root: HTMLElement,
  parent: Node,
  index: number,
  precedingEndedWithNewline: boolean,
): boolean {
  const br = parent.childNodes[index];
  if (!br || hasMeaningfulNodesAfter(root, br)) return false;
  const children = parent.childNodes;
  if (parent !== root && children.length === 1) return true;
  if (parent === root && children.length === 1) return true;
  const prev = index > 0 ? children[index - 1] : null;
  if (prev && prev.nodeName === "BR") return true;
  if (isInlineChipNode(prev)) return true;
  if (precedingEndedWithNewline) return true;
  return false;
}

/**
 * Walk `root` using the exact same rules as `parseDomToSegments` while simultaneously
 * mapping a DOM `(targetNode, targetOffset)` point to its `SegmentCursor`.
 */
export function resolveDomPointToSegmentCursor(
  root: HTMLElement,
  targetNode: Node,
  targetOffset: number,
): { segments: DraftSegment[]; cursor: SegmentCursor } {
  const raw: DraftSegment[] = [];
  let found: SegmentCursor | null = null;

  const currentEndCursor = (): SegmentCursor => {
    const last = raw[raw.length - 1];
    if (last && last.type === "text") {
      return { segmentIndex: raw.length - 1, charOffset: last.text.length };
    }
    return { segmentIndex: raw.length, charOffset: 0 };
  };

  const pushText = (text: string) => {
    if (!text) return;
    const prev = raw[raw.length - 1];
    if (prev && prev.type === "text") {
      prev.text += text;
    } else {
      raw.push({ type: "text", text });
    }
  };

  const endsWithNewline = (): boolean => {
    const last = raw[raw.length - 1];
    return Boolean(last && last.type === "text" && last.text.endsWith("\n"));
  };

  const walk = (container: Node, isRoot: boolean) => {
    const children = Array.from(container.childNodes);
    const isTargetContainer = container === targetNode;

    for (let i = 0; i < children.length; i += 1) {
      if (isTargetContainer && i === targetOffset && !found) {
        found = currentEndCursor();
      }
      const node = children[i];
      if (node.nodeType === TEXT_NODE) {
        const fullText = node.textContent ?? "";
        if (node === targetNode && !found) {
          const prefix = fullText.slice(0, Math.min(targetOffset, fullText.length)).replace(/\u200B/g, "");
          const last = raw[raw.length - 1];
          if (last && last.type === "text") {
            found = { segmentIndex: raw.length - 1, charOffset: last.text.length + prefix.length };
          } else {
            found = { segmentIndex: raw.length, charOffset: prefix.length };
          }
        }
        pushText(fullText.replace(/\u200B/g, ""));
        continue;
      }
      if (node.nodeType !== ELEMENT_NODE) continue;
      const el = node as HTMLElement;

      if (isMentionChipNode(el)) {
        if (el === targetNode && !found) {
          found =
            targetOffset === 0
              ? { segmentIndex: raw.length, charOffset: 0 }
              : { segmentIndex: raw.length + 1, charOffset: 0 };
        }
        raw.push({
          type: "mention",
          attachmentId: el.dataset.attachmentId || el.dataset.mentionId || "",
          label: el.dataset.label || el.textContent || "",
          ...(el.dataset.path ? { path: el.dataset.path } : {}),
          kind: (el.dataset.kind as AttachmentKind) || "file",
        });
        continue;
      }

      if (isQuoteChipNode(el)) {
        if (el === targetNode && !found) {
          found =
            targetOffset === 0
              ? { segmentIndex: raw.length, charOffset: 0 }
              : { segmentIndex: raw.length + 1, charOffset: 0 };
        }
        raw.push({
          type: "quote",
          id: el.dataset.quoteId || "",
          text: el.dataset.quoteText || "",
        });
        continue;
      }

      if (isPasteChipNode(el)) {
        if (el === targetNode && !found) {
          found =
            targetOffset === 0
              ? { segmentIndex: raw.length, charOffset: 0 }
              : { segmentIndex: raw.length + 1, charOffset: 0 };
        }
        const id = el.dataset.pasteId || "";
        const text = (id ? resolvePasteText(id) : undefined) ?? el.dataset.pasteText ?? "";
        if (text) {
          raw.push({
            type: "paste",
            id,
            text,
          });
        }
        continue;
      }

      if (isCodeRefChipNode(el)) {
        if (el === targetNode && !found) {
          found =
            targetOffset === 0
              ? { segmentIndex: raw.length, charOffset: 0 }
              : { segmentIndex: raw.length + 1, charOffset: 0 };
        }
        const id = el.dataset.codeRefId || "";
        const path = el.dataset.codeRefPath || "";
        const startLine = Number(el.dataset.codeRefStart || "0");
        const endLine = Number(el.dataset.codeRefEnd || el.dataset.codeRefStart || "0");
        if (path && Number.isSafeInteger(startLine) && startLine >= 1) {
          raw.push({
            type: "codeRef",
            id,
            path,
            startLine,
            endLine: Number.isSafeInteger(endLine) && endLine >= startLine ? endLine : startLine,
          });
        }
        continue;
      }

      if (el.nodeName === "BR") {
        if (isTrailingSentinelBr(root, container, i, endsWithNewline())) {
          continue;
        }
        if (!isRoot && children.length === 1) {
          continue;
        }
        pushText("\n");
        continue;
      }

      if (isBlockElement(el)) {
        if (i > 0 || raw.length > 0) {
          pushText("\n");
        }
        walk(el, false);
        continue;
      }

      walk(el, false);
    }

    if (isTargetContainer && targetOffset >= children.length && !found) {
      found = currentEndCursor();
    }
  };

  walk(root, true);
  const cursor = found ?? currentEndCursor();
  return { segments: raw, cursor };
}

/**
 * Find the exact segment index of a specific `.mention-chip` element inside `editor`.
 */
export function findMentionSegmentIndexForElement(
  editor: HTMLElement,
  chipEl: HTMLElement,
): number {
  const chips = Array.from(editor.querySelectorAll<HTMLElement>(".mention-chip"));
  const domOrder = chips.indexOf(chipEl);
  if (domOrder < 0) return -1;
  const segments = parseDomToSegments(editor);
  let seen = 0;
  for (let i = 0; i < segments.length; i += 1) {
    if (segments[i].type === "mention") {
      if (seen === domOrder) return i;
      seen += 1;
    }
  }
  return -1;
}

function findInlineChipSegmentIndex(editor: HTMLElement, chipEl: HTMLElement): number {
  if (isMentionChipNode(chipEl)) {
    return findMentionSegmentIndexForElement(editor, chipEl);
  }
  if (isQuoteChipNode(chipEl)) {
    const quoteId = chipEl.dataset.quoteId || "";
    if (!quoteId) return -1;
    const segments = parseDomToSegments(editor);
    return segments.findIndex((seg) => seg.type === "quote" && seg.id === quoteId);
  }
  if (isPasteChipNode(chipEl)) {
    const pasteId = chipEl.dataset.pasteId || "";
    if (!pasteId) return -1;
    const segments = parseDomToSegments(editor);
    return segments.findIndex((seg) => seg.type === "paste" && seg.id === pasteId);
  }
  if (isCodeRefChipNode(chipEl)) {
    const codeRefId = chipEl.dataset.codeRefId || "";
    if (!codeRefId) return -1;
    const segments = parseDomToSegments(editor);
    return segments.findIndex((seg) => seg.type === "codeRef" && seg.id === codeRefId);
  }
  return -1;
}

function caretRangeFromPointCompat(
  doc: Document,
  clientX: number,
  clientY: number,
): Range | null {
  const anyDoc = doc as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  if (typeof anyDoc.caretRangeFromPoint === "function") {
    try {
      const r = anyDoc.caretRangeFromPoint(clientX, clientY);
      if (r) return r;
    } catch {
      // ignore
    }
  }
  if (typeof anyDoc.caretPositionFromPoint === "function") {
    try {
      const pos = anyDoc.caretPositionFromPoint(clientX, clientY);
      if (pos?.offsetNode) {
        const r = doc.createRange();
        r.setStart(pos.offsetNode, pos.offset);
        r.collapse(true);
        return r;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function isPointWithinRect(rect: RectLike, x: number, y: number, slackY = EDITOR_HIT_SLACK_PX): boolean {
  return (
    x >= rect.left - 8 &&
    x <= rect.right + 8 &&
    y >= rect.top - slackY &&
    y <= rect.bottom + slackY
  );
}

function measureLineHeight(editor: HTMLElement): number {
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    const cs = window.getComputedStyle(editor);
    const lh = Number.parseFloat(cs.lineHeight);
    if (Number.isFinite(lh) && lh > 0) return lh;
  }
  return 22;
}

/**
 * Resolve an inline drop position (vertical blue caret) inside `editor` from pointer coords.
 * Works uniformly for `@mention` chips, attachment tray drops, and inline `.quote-chip`s.
 */
export function resolveInlineDropTarget(
  editor: HTMLElement,
  editorWrap: HTMLElement,
  clientX: number,
  clientY: number,
  doc: Document = document,
): ResolvedDropTarget | null {
  const wrapRect = editorWrap.getBoundingClientRect();
  const editorRect = editor.getBoundingClientRect();
  if (!isPointWithinRect(wrapRect, clientX, clientY)) {
    return null;
  }

  const segments = parseDomToSegments(editor);
  const defaultHeight = measureLineHeight(editor);

  if (segments.length === 0) {
    return {
      cursor: { segmentIndex: 0, charOffset: 0 },
      indicator: {
        kind: "caret",
        left: Math.max(0, editorRect.left - wrapRect.left + 1),
        top: Math.max(0, editorRect.top - wrapRect.top + 1),
        height: Math.min(defaultHeight, Math.max(18, editorRect.height)),
      },
    };
  }

  // Check if hovering directly over any inline chip -> snap cleanly to its left/right edge
  const chips = Array.from(editor.querySelectorAll<HTMLElement>(INLINE_CHIP_SELECTOR));
  for (const chip of chips) {
    const rect = chip.getBoundingClientRect();
    if (
      clientX >= rect.left - 2 &&
      clientX <= rect.right + 2 &&
      clientY >= rect.top - 2 &&
      clientY <= rect.bottom + 2
    ) {
      const before = clientX < rect.left + rect.width / 2;
      const segIdx = findInlineChipSegmentIndex(editor, chip);
      if (segIdx >= 0) {
        return {
          cursor: { segmentIndex: before ? segIdx : segIdx + 1, charOffset: 0 },
          indicator: {
            kind: "caret",
            left: Math.max(0, Math.min(wrapRect.width - 2, (before ? rect.left : rect.right) - wrapRect.left)),
            top: Math.max(0, rect.top - wrapRect.top),
            height: Math.max(16, rect.height),
          },
        };
      }
    }
  }

  // Clamp coordinates into editor bounds for caretRangeFromPoint
  const probeX = Math.max(editorRect.left + 2, Math.min(editorRect.right - 2, clientX));
  const probeY = Math.max(editorRect.top + 2, Math.min(editorRect.bottom - 2, clientY));
  const hitRange = caretRangeFromPointCompat(doc, probeX, probeY);

  if (hitRange && editor.contains(hitRange.startContainer)) {
    const hostEl =
      hitRange.startContainer.nodeType === ELEMENT_NODE
        ? (hitRange.startContainer as HTMLElement)
        : hitRange.startContainer.parentElement;
    const insideChip = hostEl?.closest?.(INLINE_CHIP_SELECTOR) as HTMLElement | null;
    if (insideChip && editor.contains(insideChip)) {
      const rect = insideChip.getBoundingClientRect();
      const before = clientX < rect.left + rect.width / 2;
      const segIdx = findInlineChipSegmentIndex(editor, insideChip);
      if (segIdx >= 0) {
        return {
          cursor: { segmentIndex: before ? segIdx : segIdx + 1, charOffset: 0 },
          indicator: {
            kind: "caret",
            left: Math.max(0, Math.min(wrapRect.width - 2, (before ? rect.left : rect.right) - wrapRect.left)),
            top: Math.max(0, rect.top - wrapRect.top),
            height: Math.max(16, rect.height),
          },
        };
      }
    }

    const { cursor } = resolveDomPointToSegmentCursor(
      editor,
      hitRange.startContainer,
      hitRange.startOffset,
    );
    const caretRect = getCaretVisualRect(hitRange, doc);
    if (caretRect) {
      const isAtEdge = caretRect.width > 0 && clientX > caretRect.left + caretRect.width / 2;
      const leftPx =
        caretRect.width <= 2
          ? caretRect.left
          : isAtEdge
            ? caretRect.right
            : caretRect.left;
      return {
        cursor,
        indicator: {
          kind: "caret",
          left: Math.max(0, Math.min(wrapRect.width - 2, leftPx - wrapRect.left)),
          top: Math.max(0, caretRect.top - wrapRect.top),
          height: Math.max(16, caretRect.height),
        },
      };
    }
    return {
      cursor,
      indicator: {
        kind: "caret",
        left: Math.max(0, Math.min(wrapRect.width - 2, probeX - wrapRect.left)),
        top: Math.max(0, probeY - wrapRect.top - defaultHeight / 2),
        height: defaultHeight,
      },
    };
  }

  // Fallback: snap to start or end of editor
  const endRange = doc.createRange();
  endRange.selectNodeContents(editor);
  endRange.collapse(clientY < editorRect.top + editorRect.height / 2);
  const { cursor } = resolveDomPointToSegmentCursor(
    editor,
    endRange.startContainer,
    endRange.startOffset,
  );
  const endRect = getCaretVisualRect(endRange, doc);
  return {
    cursor,
    indicator: {
      kind: "caret",
      left: endRect
        ? Math.max(0, Math.min(wrapRect.width - 2, endRect.right - wrapRect.left))
        : Math.max(0, editorRect.left - wrapRect.left + 1),
      top: endRect
        ? Math.max(0, endRect.top - wrapRect.top)
        : Math.max(0, editorRect.top - wrapRect.top + 1),
      height: endRect ? Math.max(16, endRect.height) : defaultHeight,
    },
  };
}

/**
 * Pointer-based drag driver for Composer mentions, attachment tray items, and inline quotes.
 * Works reliably inside Tauri WKWebView where native HTML5 drag-and-drop is intercepted.
 */
export function startComposerPointerDrag(
  event: { clientX: number; clientY: number; button: number },
  opts: {
    scrollContainer?: HTMLElement | null;
    onDragStart: (pointer: { x: number; y: number }) => void;
    onPointerMove: (pointer: { x: number; y: number }) => void;
    onCommit: (pointer: { x: number; y: number }) => void;
    onCancel: () => void;
    onClickWithoutDrag?: () => void;
  },
): () => void {
  if (event.button !== 0) return () => {};
  const startX = event.clientX;
  const startY = event.clientY;

  let dragging = false;
  let active = true;
  let latestX = startX;
  let latestY = startY;
  let rafId: number | null = null;
  let previousCursor = "";
  let previousUserSelect = "";

  const stopEdgeScroll = () => {
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
    }
    rafId = null;
  };

  const cleanup = () => {
    if (!active) return;
    active = false;
    stopEdgeScroll();
    window.removeEventListener("mousemove", onMove);
    window.removeEventListener("mouseup", onUp);
    window.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("blur", onBlur);
    if (dragging) {
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
      delete document.body.dataset.helmDragging;
    }
  };

  const tickEdgeScroll = () => {
    rafId = null;
    if (!active || !dragging) return;
    const scroller = opts.scrollContainer;
    if (!scroller) return;
    const rect = scroller.getBoundingClientRect();
    let delta = 0;
    if (latestY < rect.top + EDGE_SCROLL_ZONE_PX && latestY >= rect.top - EDITOR_HIT_SLACK_PX) {
      delta = -EDGE_SCROLL_STEP_PX;
    } else if (
      latestY > rect.bottom - EDGE_SCROLL_ZONE_PX &&
      latestY <= rect.bottom + EDITOR_HIT_SLACK_PX
    ) {
      delta = EDGE_SCROLL_STEP_PX;
    }
    if (delta === 0) return;

    const prevTop = scroller.scrollTop;
    scroller.scrollTop += delta;
    if (scroller.scrollTop !== prevTop) {
      opts.onPointerMove({ x: latestX, y: latestY });
      if (typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(tickEdgeScroll);
      }
    }
  };

  const maybeStartEdgeScroll = () => {
    const scroller = opts.scrollContainer;
    if (!scroller || rafId !== null || typeof requestAnimationFrame !== "function") return;
    const rect = scroller.getBoundingClientRect();
    if (
      (latestY < rect.top + EDGE_SCROLL_ZONE_PX && latestY >= rect.top - EDITOR_HIT_SLACK_PX) ||
      (latestY > rect.bottom - EDGE_SCROLL_ZONE_PX && latestY <= rect.bottom + EDITOR_HIT_SLACK_PX)
    ) {
      rafId = requestAnimationFrame(tickEdgeScroll);
    }
  };

  const cancel = () => {
    if (!active) return;
    const wasDragging = dragging;
    cleanup();
    if (wasDragging) opts.onCancel();
  };

  const onKeyDown = (keyEvent: KeyboardEvent) => {
    if (keyEvent.key === "Escape") {
      keyEvent.preventDefault();
      cancel();
    }
  };

  const onBlur = () => cancel();

  const onMove = (moveEvent: MouseEvent) => {
    if (!active) return;
    latestX = moveEvent.clientX;
    latestY = moveEvent.clientY;
    if (!dragging) {
      if (Math.hypot(latestX - startX, latestY - startY) < DRAG_THRESHOLD_PX) {
        return;
      }
      dragging = true;
      previousCursor = document.body.style.cursor;
      previousUserSelect = document.body.style.userSelect;
      document.body.style.cursor = "grabbing";
      document.body.style.userSelect = "none";
      document.body.dataset.helmDragging = "true";
      window.getSelection()?.removeAllRanges();
      opts.onDragStart({ x: latestX, y: latestY });
      opts.onPointerMove({ x: latestX, y: latestY });
      maybeStartEdgeScroll();
      return;
    }

    opts.onPointerMove({ x: latestX, y: latestY });
    maybeStartEdgeScroll();
  };

  const onUp = (upEvent: MouseEvent) => {
    if (!active) return;
    latestX = upEvent.clientX;
    latestY = upEvent.clientY;
    const wasDragging = dragging;
    cleanup();
    if (wasDragging) {
      const blockClick = (clickEvent: MouseEvent) => {
        clickEvent.preventDefault();
        clickEvent.stopPropagation();
      };
      window.addEventListener("click", blockClick, { capture: true, once: true });
      setTimeout(() => {
        if (typeof window !== "undefined") {
          window.removeEventListener("click", blockClick, { capture: true });
        }
      }, 0);
      opts.onCommit({ x: latestX, y: latestY });
    } else {
      opts.onClickWithoutDrag?.();
    }
  };

  window.addEventListener("mousemove", onMove);
  window.addEventListener("mouseup", onUp);
  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("blur", onBlur);
  return cancel;
}
