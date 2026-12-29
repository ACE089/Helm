import { caretOffsetAt } from "./file-navigation";

export const DRAG_SCROLL_THRESHOLD_PX = 4;
export const DRAG_SCROLL_INNER_EDGE_X_PX = 44;
export const DRAG_SCROLL_INNER_EDGE_Y_PX = 36;
export const DRAG_SCROLL_OUTER_RAMP_PX = 140;

export const DRAG_SCROLL_MIN_INNER_SPEED_X = 140;
export const DRAG_SCROLL_EDGE_SPEED_X = 500;
export const DRAG_SCROLL_MAX_SPEED_X = 2400;

export const DRAG_SCROLL_MIN_INNER_SPEED_Y = 120;
export const DRAG_SCROLL_EDGE_SPEED_Y = 440;
export const DRAG_SCROLL_MAX_SPEED_Y = 2000;

export interface DragScrollAxisInput {
  pointer: number;
  edgeStart: number;
  edgeEnd: number;
  canScrollNeg: boolean;
  canScrollPos: boolean;
  allowInnerNeg: boolean;
  allowInnerPos: boolean;
  innerEdgePx?: number;
  outerRampPx?: number;
  minInnerSpeed?: number;
  edgeSpeed?: number;
  maxSpeed?: number;
}

/**
 * Compute frame-rate-independent auto-scroll velocity (px/second) along one axis.
 *
 * - Inside the inner edge zone (`edgeStart .. edgeStart + innerEdgePx`), gently ramps
 *   up only when the user is dragging toward that edge (`allowInnerNeg` / `allowInnerPos`),
 *   so clicking near an edge never causes unintended scrolling.
 * - Past the edge (`pointer < edgeStart` or `pointer > edgeEnd`, e.g., dragged onto a
 *   sticky gutter or sibling split pane), progressively accelerates so wide lines scroll
 *   smoothly and briskly.
 */
export function computeDragScrollVelocity(input: DragScrollAxisInput): number {
  const {
    pointer,
    edgeStart,
    edgeEnd,
    canScrollNeg,
    canScrollPos,
    allowInnerNeg,
    allowInnerPos,
    innerEdgePx = DRAG_SCROLL_INNER_EDGE_X_PX,
    outerRampPx = DRAG_SCROLL_OUTER_RAMP_PX,
    minInnerSpeed = DRAG_SCROLL_MIN_INNER_SPEED_X,
    edgeSpeed = DRAG_SCROLL_EDGE_SPEED_X,
    maxSpeed = DRAG_SCROLL_MAX_SPEED_X,
  } = input;

  if (edgeEnd <= edgeStart) return 0;

  const effectiveInner = Math.min(innerEdgePx, (edgeEnd - edgeStart) * 0.35);

  if (canScrollNeg) {
    if (pointer < edgeStart) {
      const overshoot = edgeStart - pointer;
      const t = Math.min(1, overshoot / Math.max(1, outerRampPx));
      return -(edgeSpeed + (maxSpeed - edgeSpeed) * Math.pow(t, 1.3));
    }
    if (allowInnerNeg && effectiveInner > 0 && pointer < edgeStart + effectiveInner) {
      const p = 1 - (pointer - edgeStart) / effectiveInner;
      return -(minInnerSpeed + (edgeSpeed - minInnerSpeed) * p * p);
    }
  }

  if (canScrollPos) {
    if (pointer > edgeEnd) {
      const overshoot = pointer - edgeEnd;
      const t = Math.min(1, overshoot / Math.max(1, outerRampPx));
      return edgeSpeed + (maxSpeed - edgeSpeed) * Math.pow(t, 1.3);
    }
    if (allowInnerPos && effectiveInner > 0 && pointer > edgeEnd - effectiveInner) {
      const p = 1 - (edgeEnd - pointer) / effectiveInner;
      return minInnerSpeed + (edgeSpeed - minInnerSpeed) * p * p;
    }
  }

  return 0;
}

export interface DragSelectionEdgeLimits {
  atLeftLimit: boolean;
  atRightLimit: boolean;
  atTopLimit: boolean;
  atBottomLimit: boolean;
}

export interface TextareaDragScrollAdapter {
  textarea: HTMLTextAreaElement;
  /** Resolve character offset in `textarea.value` for a viewport point inside visible code bounds. */
  resolveOffsetAtPoint: (
    clientX: number,
    clientY: number,
    limits: DragSelectionEdgeLimits,
  ) => number | null;
  onSelectionSync?: () => void;
}

export interface DragSelectionAutoScrollOptions {
  /** Explicit horizontal scroll container (discovered from target if omitted). */
  hScroller?: HTMLElement | null;
  /** Explicit vertical scroll container (discovered from target if omitted). */
  vScroller?: HTMLElement | null;
  /** Element bounding DOM selection extension (defaults to `hScroller ?? vScroller`). */
  selectionScope?: HTMLElement | null;
  /** Sibling element temporarily marked `user-select: none` during drag (e.g., opposite split pane). */
  lockSiblingEl?: HTMLElement | null;
  /** Selector for sticky left gutter elements inside `hScroller`. */
  gutterSelector?: string;
  /** Selector for sticky top scope overlays above `vScroller`. */
  topOverlaySelector?: string;
  /** Selector for individual code line elements inside `selectionScope`. */
  lineSelector?: string;
  /** Optional adapter when dragging inside an overlaid `overflow-hidden` `<textarea>`. */
  textareaAdapter?: TextareaDragScrollAdapter | null;
}

const DEFAULT_GUTTER_SELECTOR = ".helm-diff-sticky-gutter, .code-viewer-sticky-gutter";
const DEFAULT_TOP_OVERLAY_SELECTOR = ".code-sticky-scroll-overlay";
const DEFAULT_LINE_SELECTOR = "[data-diff-code-line], [data-code-line]";

function isInteractiveNonTextControl(target: Element | null): boolean {
  if (!target) return false;
  if (target.tagName === "TEXTAREA") return false;
  return Boolean(
    target.closest(
      'button, input, select, a[href], [role="separator"], [role="button"], [data-diff-block-revert], [data-diff-context-collapse]',
    ),
  );
}

function findHorizontalScroller(start: HTMLElement | null): HTMLElement | null {
  let cur = start;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const style = getComputedStyle(cur);
    if (
      (style.overflowX === "auto" || style.overflowX === "scroll") &&
      cur.scrollWidth > cur.clientWidth + 1
    ) {
      return cur;
    }
    cur = cur.parentElement;
  }
  return null;
}

function findVerticalScroller(start: HTMLElement | null): HTMLElement | null {
  let cur = start;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const style = getComputedStyle(cur);
    if (
      (style.overflowY === "auto" || style.overflowY === "scroll") &&
      cur.scrollHeight > cur.clientHeight + 1
    ) {
      return cur;
    }
    cur = cur.parentElement;
  }
  return null;
}

function measureVisibleHorizontalBounds(
  scroller: HTMLElement,
  gutterSelector: string,
): { left: number; right: number } {
  const rect = scroller.getBoundingClientRect();
  let left = rect.left + scroller.clientLeft;
  const right = left + scroller.clientWidth;
  if (gutterSelector) {
    const gutter = scroller.querySelector<HTMLElement>(gutterSelector);
    if (gutter) {
      const gRect = gutter.getBoundingClientRect();
      if (gRect.width > 0 && gRect.right > left && gRect.right < right - 16) {
        left = gRect.right;
      }
    }
  }
  return { left, right };
}

function measureVisibleVerticalBounds(
  scroller: HTMLElement,
  topOverlaySelector: string,
): { top: number; bottom: number } {
  const rect = scroller.getBoundingClientRect();
  let top = rect.top + scroller.clientTop;
  const bottom = top + scroller.clientHeight;
  if (topOverlaySelector) {
    const overlay = scroller.parentElement?.querySelector<HTMLElement>(topOverlaySelector);
    if (overlay) {
      const oRect = overlay.getBoundingClientRect();
      if (oRect.height > 0 && oRect.bottom > top && oRect.bottom < bottom - 16) {
        top = oRect.bottom;
      }
    }
  }
  return { top, bottom };
}

function firstTextCaretInElement(el: HTMLElement): { node: Node; offset: number } {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const first = walker.nextNode();
  if (first) return { node: first, offset: 0 };
  return { node: el, offset: 0 };
}

function lastTextCaretInElement(el: HTMLElement): { node: Node; offset: number } {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let last: Node | null = null;
  let cur = walker.nextNode();
  while (cur) {
    last = cur;
    cur = walker.nextNode();
  }
  if (last) return { node: last, offset: last.nodeValue?.length ?? 0 };
  return { node: el, offset: el.childNodes.length };
}

/**
 * Find the code line element inside `scope` whose vertical span contains `clientY`
 * (or the nearest line above/below if `clientY` lies outside the rendered rows).
 */
export function findLineElementAtY(
  scope: HTMLElement,
  lineSelector: string,
  clientY: number,
): HTMLElement | null {
  const lines = scope.querySelectorAll<HTMLElement>(lineSelector);
  if (lines.length === 0) return null;

  // Binary search works cleanly because rendered code lines are ordered top-to-bottom.
  let lo = 0;
  let hi = lines.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const rect = lines[mid].getBoundingClientRect();
    if (clientY < rect.top) {
      hi = mid - 1;
    } else if (clientY > rect.bottom) {
      lo = mid + 1;
    } else {
      return lines[mid];
    }
  }
  if (hi < 0) return lines[0];
  if (lo >= lines.length) return lines[lines.length - 1];
  const above = lines[hi].getBoundingClientRect();
  const below = lines[lo].getBoundingClientRect();
  return Math.abs(clientY - above.bottom) <= Math.abs(below.top - clientY) ? lines[hi] : lines[lo];
}

function resolveDomCaretInScope(
  scope: HTMLElement,
  lineSelector: string,
  gutterSelector: string,
  probeX: number,
  probeY: number,
  limits: DragSelectionEdgeLimits,
): { node: Node; offset: number } | null {
  const lineAtY = findLineElementAtY(scope, lineSelector, probeY);
  if (lineAtY) {
    if (limits.atLeftLimit) return firstTextCaretInElement(lineAtY);
    if (limits.atRightLimit) return lastTextCaretInElement(lineAtY);
  }

  const hit = caretOffsetAt(probeX, probeY);
  if (hit) {
    const hitEl = hit.node instanceof Element ? hit.node : hit.node.parentElement;
    if (
      hitEl &&
      scope.contains(hitEl) &&
      (!gutterSelector || !hitEl.closest(gutterSelector))
    ) {
      return hit;
    }
  }

  if (lineAtY) {
    const rect = lineAtY.getBoundingClientRect();
    return probeX <= rect.left + 2
      ? firstTextCaretInElement(lineAtY)
      : lastTextCaretInElement(lineAtY);
  }
  return null;
}

/**
 * Start a smooth, sticky-gutter-aware drag-selection auto-scroll session on primary `mousedown`.
 * Works seamlessly for both overlaid `overflow-hidden` `<textarea>` editors and native DOM text selection.
 * Returns a cleanup function (or `null` if no session was started).
 */
export function startDragSelectionAutoScroll(
  event: {
    button: number;
    clientX: number;
    clientY: number;
    detail?: number;
    shiftKey?: boolean;
    metaKey?: boolean;
    ctrlKey?: boolean;
    altKey?: boolean;
    target: EventTarget | null;
    currentTarget?: EventTarget | null;
  },
  options: DragSelectionAutoScrollOptions = {},
): (() => void) | null {
  if (typeof window === "undefined" || typeof document === "undefined") return null;
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey) return null;

  const targetEl = event.target instanceof Element ? event.target : null;
  if (isInteractiveNonTextControl(targetEl)) return null;

  const gutterSelector = options.gutterSelector ?? DEFAULT_GUTTER_SELECTOR;
  const topOverlaySelector = options.topOverlaySelector ?? DEFAULT_TOP_OVERLAY_SELECTOR;
  const lineSelector = options.lineSelector ?? DEFAULT_LINE_SELECTOR;

  if (targetEl && gutterSelector && targetEl.closest(gutterSelector)) return null;

  const originEl =
    (options.selectionScope ??
      options.hScroller ??
      options.vScroller ??
      (event.currentTarget instanceof HTMLElement ? event.currentTarget : null) ??
      (targetEl instanceof HTMLElement ? targetEl : targetEl?.parentElement)) ??
    null;
  if (!originEl) return null;

  const textareaAdapter = options.textareaAdapter ?? null;
  const lockSiblingEl = options.lockSiblingEl ?? null;

  let hScroller =
    options.hScroller !== undefined ? options.hScroller : findHorizontalScroller(originEl);
  let vScroller =
    options.vScroller !== undefined ? options.vScroller : findVerticalScroller(hScroller ?? originEl);

  const selectionScope =
    options.selectionScope ?? hScroller ?? vScroller ?? originEl;

  const startX = event.clientX;
  const startY = event.clientY;
  let lastX = startX;
  let lastY = startY;
  let moved = false;
  let scrollingX: -1 | 0 | 1 = 0;
  let scrollingY: -1 | 0 | 1 = 0;
  let accumX = 0;
  let accumY = 0;
  let rafId: number | null = null;
  let lastFrameTime = 0;
  let active = true;
  let prevSiblingUserSelect: string | null = null;
  let prevSiblingWebkitUserSelect: string | null = null;
  let siblingLocked = false;

  // Track exact anchor for `<textarea>` mode without relying on macOS WebKit's "none" direction.
  let anchorRange: { start: number; end: number } | null = null;
  let fallbackTextareaAnchor: number | null = null;

  if (textareaAdapter) {
    const ta = textareaAdapter.textarea;
    if (event.shiftKey) {
      const anchor = ta.selectionDirection === "backward" ? ta.selectionEnd : ta.selectionStart;
      anchorRange = { start: anchor, end: anchor };
    } else {
      const prevPe = ta.style.pointerEvents;
      ta.style.pointerEvents = "none";
      try {
        fallbackTextareaAnchor = textareaAdapter.resolveOffsetAtPoint(startX, startY, {
          atLeftLimit: false,
          atRightLimit: false,
          atTopLimit: false,
          atBottomLimit: false,
        });
      } finally {
        ta.style.pointerEvents = prevPe;
      }
    }
  }

  const captureTextareaAnchorFromSelectionChange = () => {
    if (!textareaAdapter || moved || anchorRange) return;
    const ta = textareaAdapter.textarea;
    if (document.activeElement !== ta) return;
    if ((event.detail ?? 1) >= 2) {
      anchorRange = { start: ta.selectionStart, end: ta.selectionEnd };
    } else if (ta.selectionStart === ta.selectionEnd) {
      anchorRange = { start: ta.selectionStart, end: ta.selectionStart };
    }
  };

  if (textareaAdapter && !anchorRange) {
    document.addEventListener("selectionchange", captureTextareaAnchorFromSelectionChange);
  }

  const ensureTextareaAnchor = (): { start: number; end: number } => {
    if (anchorRange) return anchorRange;
    const ta = textareaAdapter!.textarea;
    if (ta.selectionStart === ta.selectionEnd) {
      anchorRange = { start: ta.selectionStart, end: ta.selectionStart };
    } else if (ta.selectionDirection === "backward") {
      anchorRange = { start: ta.selectionEnd, end: ta.selectionEnd };
    } else if (ta.selectionDirection === "forward") {
      anchorRange = { start: ta.selectionStart, end: ta.selectionStart };
    } else if (fallbackTextareaAnchor !== null) {
      const clamped = Math.max(0, Math.min(ta.value.length, fallbackTextareaAnchor));
      anchorRange = { start: clamped, end: clamped };
    } else {
      anchorRange = { start: ta.selectionStart, end: ta.selectionStart };
    }
    return anchorRange;
  };

  const lockSibling = () => {
    if (siblingLocked || !lockSiblingEl) return;
    siblingLocked = true;
    prevSiblingUserSelect = lockSiblingEl.style.userSelect;
    prevSiblingWebkitUserSelect = lockSiblingEl.style.getPropertyValue("-webkit-user-select");
    lockSiblingEl.style.userSelect = "none";
    lockSiblingEl.style.setProperty("-webkit-user-select", "none");
  };

  const unlockSibling = () => {
    if (!siblingLocked || !lockSiblingEl) return;
    siblingLocked = false;
    lockSiblingEl.style.userSelect = prevSiblingUserSelect ?? "";
    if (prevSiblingWebkitUserSelect) {
      lockSiblingEl.style.setProperty("-webkit-user-select", prevSiblingWebkitUserSelect);
    } else {
      lockSiblingEl.style.removeProperty("-webkit-user-select");
    }
  };

  const computeBounds = () => {
    if (!hScroller || !hScroller.isConnected) {
      hScroller =
        options.hScroller !== undefined ? options.hScroller : findHorizontalScroller(originEl);
    }
    if (!vScroller || !vScroller.isConnected) {
      vScroller =
        options.vScroller !== undefined ? options.vScroller : findVerticalScroller(hScroller ?? originEl);
    }

    const scopeRect = selectionScope.getBoundingClientRect();
    const hBounds = hScroller
      ? measureVisibleHorizontalBounds(hScroller, gutterSelector)
      : measureVisibleHorizontalBounds(selectionScope, gutterSelector);
    const vBounds = vScroller
      ? measureVisibleVerticalBounds(vScroller, topOverlaySelector)
      : { top: scopeRect.top, bottom: scopeRect.bottom };

    return {
      left: hBounds.left,
      right: hBounds.right,
      top: vBounds.top,
      bottom: vBounds.bottom,
    };
  };

  const syncSelectionAtPointer = (bounds: { left: number; right: number; top: number; bottom: number }) => {
    const probeX = Math.max(bounds.left + 2, Math.min(bounds.right - 2, lastX));
    const probeY = Math.max(bounds.top + 2, Math.min(bounds.bottom - 2, lastY));

    const maxScrollLeft = hScroller ? Math.max(0, hScroller.scrollWidth - hScroller.clientWidth) : 0;
    const maxScrollTop = vScroller ? Math.max(0, vScroller.scrollHeight - vScroller.clientHeight) : 0;

    const limits: DragSelectionEdgeLimits = {
      atLeftLimit: lastX <= bounds.left + 2 && (!hScroller || hScroller.scrollLeft <= 0.5),
      atRightLimit: lastX >= bounds.right - 2 && (!hScroller || hScroller.scrollLeft >= maxScrollLeft - 0.5),
      atTopLimit: lastY <= bounds.top + 2 && (!vScroller || vScroller.scrollTop <= 0.5),
      atBottomLimit: lastY >= bounds.bottom - 2 && (!vScroller || vScroller.scrollTop >= maxScrollTop - 0.5),
    };

    if (textareaAdapter) {
      const ta = textareaAdapter.textarea;
      if (!ta.isConnected) return;
      if (ta.scrollTop !== 0) ta.scrollTop = 0;
      if (ta.scrollLeft !== 0) ta.scrollLeft = 0;

      const anchor = ensureTextareaAnchor();
      const prevPe = ta.style.pointerEvents;
      ta.style.pointerEvents = "none";
      let focusOffset: number | null = null;
      try {
        focusOffset = textareaAdapter.resolveOffsetAtPoint(probeX, probeY, limits);
      } finally {
        ta.style.pointerEvents = prevPe;
      }
      if (focusOffset === null) return;
      const clampedFocus = Math.max(0, Math.min(ta.value.length, focusOffset));
      let lo: number;
      let hi: number;
      let dir: "forward" | "backward" | "none";
      if (clampedFocus < anchor.start) {
        lo = clampedFocus;
        hi = anchor.end;
        dir = "backward";
      } else if (clampedFocus > anchor.end) {
        lo = anchor.start;
        hi = clampedFocus;
        dir = "forward";
      } else {
        lo = anchor.start;
        hi = anchor.end;
        dir = "none";
      }
      if (ta.selectionStart !== lo || ta.selectionEnd !== hi) {
        ta.setSelectionRange(lo, hi, dir);
        textareaAdapter.onSelectionSync?.();
      }
      return;
    }

    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || !sel.anchorNode || !selectionScope.contains(sel.anchorNode)) {
      return;
    }
    const caret = resolveDomCaretInScope(
      selectionScope,
      lineSelector,
      gutterSelector,
      probeX,
      probeY,
      limits,
    );
    if (!caret) return;
    if (sel.focusNode !== caret.node || sel.focusOffset !== caret.offset) {
      try {
        sel.extend(caret.node, caret.offset);
      } catch {
        // Ignore stale or detached text nodes during layout shifts.
      }
    }
  };

  const stopLoop = () => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    lastFrameTime = 0;
    scrollingX = 0;
    scrollingY = 0;
    accumX = 0;
    accumY = 0;
  };

  const cleanup = () => {
    if (!active) return;
    active = false;
    stopLoop();
    unlockSibling();
    document.removeEventListener("selectionchange", captureTextareaAnchorFromSelectionChange);
    window.removeEventListener("mousemove", onMouseMove);
    window.removeEventListener("mouseup", cleanup);
    window.removeEventListener("blur", cleanup);
    window.removeEventListener("contextmenu", cleanup);
    window.removeEventListener("dragstart", cleanup);
    window.removeEventListener("keydown", onKeyDown);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") cleanup();
  };

  const tick = (now: number) => {
    rafId = null;
    if (!active) return;

    const dtMs = lastFrameTime > 0 ? Math.min(32, Math.max(4, now - lastFrameTime)) : 16;
    lastFrameTime = now;

    const bounds = computeBounds();
    const maxScrollLeft = hScroller ? Math.max(0, hScroller.scrollWidth - hScroller.clientWidth) : 0;
    const maxScrollTop = vScroller ? Math.max(0, vScroller.scrollHeight - vScroller.clientHeight) : 0;

    const vx = hScroller
      ? computeDragScrollVelocity({
          pointer: lastX,
          edgeStart: bounds.left,
          edgeEnd: bounds.right,
          canScrollNeg: hScroller.scrollLeft > 0.5,
          canScrollPos: hScroller.scrollLeft < maxScrollLeft - 0.5,
          allowInnerNeg: scrollingX < 0 || lastX < startX - 2,
          allowInnerPos: scrollingX > 0 || lastX > startX + 2,
          innerEdgePx: DRAG_SCROLL_INNER_EDGE_X_PX,
          minInnerSpeed: DRAG_SCROLL_MIN_INNER_SPEED_X,
          edgeSpeed: DRAG_SCROLL_EDGE_SPEED_X,
          maxSpeed: DRAG_SCROLL_MAX_SPEED_X,
        })
      : 0;

    const vy = vScroller
      ? computeDragScrollVelocity({
          pointer: lastY,
          edgeStart: bounds.top,
          edgeEnd: bounds.bottom,
          canScrollNeg: vScroller.scrollTop > 0.5,
          canScrollPos: vScroller.scrollTop < maxScrollTop - 0.5,
          allowInnerNeg: scrollingY < 0 || lastY < startY - 2,
          allowInnerPos: scrollingY > 0 || lastY > startY + 2,
          innerEdgePx: DRAG_SCROLL_INNER_EDGE_Y_PX,
          minInnerSpeed: DRAG_SCROLL_MIN_INNER_SPEED_Y,
          edgeSpeed: DRAG_SCROLL_EDGE_SPEED_Y,
          maxSpeed: DRAG_SCROLL_MAX_SPEED_Y,
        })
      : 0;

    scrollingX = vx < 0 ? -1 : vx > 0 ? 1 : 0;
    scrollingY = vy < 0 ? -1 : vy > 0 ? 1 : 0;

    let scrolled = false;
    if (hScroller && vx !== 0) {
      accumX += vx * (dtMs / 1000);
      const stepX = accumX > 0 ? Math.floor(accumX) : Math.ceil(accumX);
      if (stepX !== 0) {
        accumX -= stepX;
        const prev = hScroller.scrollLeft;
        hScroller.scrollLeft = Math.max(0, Math.min(maxScrollLeft, prev + stepX));
        if (hScroller.scrollLeft !== prev) scrolled = true;
      }
    } else {
      accumX = 0;
    }

    if (vScroller && vy !== 0) {
      accumY += vy * (dtMs / 1000);
      const stepY = accumY > 0 ? Math.floor(accumY) : Math.ceil(accumY);
      if (stepY !== 0) {
        accumY -= stepY;
        const prev = vScroller.scrollTop;
        vScroller.scrollTop = Math.max(0, Math.min(maxScrollTop, prev + stepY));
        if (vScroller.scrollTop !== prev) scrolled = true;
      }
    } else {
      accumY = 0;
    }

    const pointerOutsideVisibleCode =
      lastX < bounds.left || lastX > bounds.right || lastY < bounds.top || lastY > bounds.bottom;

    if (scrolled || pointerOutsideVisibleCode) {
      syncSelectionAtPointer(bounds);
    }

    if (vx !== 0 || vy !== 0) {
      rafId = requestAnimationFrame(tick);
    } else {
      lastFrameTime = 0;
    }
  };

  const ensureLoop = () => {
    if (rafId === null) {
      rafId = requestAnimationFrame(tick);
    }
  };

  const onMouseMove = (moveEvent: MouseEvent) => {
    if (!active) return;
    if ((moveEvent.buttons & 1) === 0) {
      cleanup();
      return;
    }
    lastX = moveEvent.clientX;
    lastY = moveEvent.clientY;
    if (!moved) {
      if (Math.hypot(lastX - startX, lastY - startY) < DRAG_SCROLL_THRESHOLD_PX) return;
      moved = true;
      lockSibling();
    }

    const bounds = computeBounds();
    const nearOrOutsideX =
      lastX < bounds.left + DRAG_SCROLL_INNER_EDGE_X_PX ||
      lastX > bounds.right - DRAG_SCROLL_INNER_EDGE_X_PX;
    const nearOrOutsideY =
      lastY < bounds.top + DRAG_SCROLL_INNER_EDGE_Y_PX ||
      lastY > bounds.bottom - DRAG_SCROLL_INNER_EDGE_Y_PX;
    const outsideVisible =
      lastX < bounds.left || lastX > bounds.right || lastY < bounds.top || lastY > bounds.bottom;

    if (nearOrOutsideX || nearOrOutsideY) {
      ensureLoop();
    } else if (rafId !== null) {
      stopLoop();
    }
    if (outsideVisible && rafId === null) {
      // Schedule a post-default-action sync so selection clamps cleanly before paint without fighting native mousemove.
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (!active) return;
        syncSelectionAtPointer(computeBounds());
      });
    }
  };

  window.addEventListener("mousemove", onMouseMove);
  window.addEventListener("mouseup", cleanup);
  window.addEventListener("blur", cleanup);
  window.addEventListener("contextmenu", cleanup);
  window.addEventListener("dragstart", cleanup);
  window.addEventListener("keydown", onKeyDown);

  return cleanup;
}
