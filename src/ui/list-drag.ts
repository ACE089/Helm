import { flushSync } from "react-dom";
import { reorderBounds } from "./use-reorder-motion";

export interface ReorderDragItem {
  id: string;
  element: HTMLElement;
  /** Animate the whole row when the drop target is only its header. */
  row?: HTMLElement;
}

export interface ListReorderDragStartInfo {
  rect: { left: number; top: number; width: number; height: number };
  pointerY: number;
  grabOffsetY: number;
}

const DRAG_THRESHOLD_PX = 5;
const EDGE_SCROLL_ZONE_PX = 28;
const EDGE_SCROLL_STEP_PX = 8;
const SWAP_HYSTERESIS_PX = 4;
const MAX_ADJACENT_GAP_PX = 24;

function computeTargetIndex(
  cardTop: number,
  cardHeight: number,
  items: ReorderDragItem[],
  renderedIdx: number,
  currentIndex: number,
): number {
  const rects = items.map(reorderBounds);
  const [slot] = rects.splice(renderedIdx, 1);
  const current = Math.min(currentIndex, rects.length);

  // If another move arrives before the preview renders, account for the
  // siblings that will slide into the old slot. Ignore gaps from expanded trees.
  if (current !== renderedIdx) {
    const gap = [
      rects[renderedIdx]?.top - slot.bottom,
      slot.top - rects[renderedIdx - 1]?.bottom,
    ].find((value) => value >= 0 && value <= MAX_ADJACENT_GAP_PX) ?? 0;
    const shift = current < renderedIdx ? Math.min(slot.height, cardHeight) + gap : -slot.height - gap;
    for (let i = Math.min(current, renderedIdx); i < Math.max(current, renderedIdx); i++) {
      rects[i].top += shift;
    }
  }

  // Cross a sibling with the leading edge, independent of where it was grabbed.
  // A small dead band keeps a stationary card from swapping straight back.
  for (let i = 0; i < current; i++) {
    const { top, height } = rects[i];
    if (cardTop < top + height / 2 - SWAP_HYSTERESIS_PX) return i;
  }
  for (let i = rects.length - 1; i >= current; i--) {
    const { top, height } = rects[i];
    if (cardTop + cardHeight > top + height / 2 + SWAP_HYSTERESIS_PX) return i + 1;
  }
  return current;
}

/**
 * Pointer-based slider drag-to-reorder helper that works reliably inside Tauri's
 * WKWebView even when `dragDropEnabled` intercepts native HTML5 drag-and-drop.
 */
export function startListReorderDrag(
  event: { clientX: number; clientY: number; button: number },
  opts: {
    sourceId: string;
    sourceIndex: number;
    sourceElement: HTMLElement | null;
    getItems: () => ReorderDragItem[];
    scrollContainer?: HTMLElement | null;
    onDragStart: (info: ListReorderDragStartInfo) => void;
    onPointerMove: (pointerY: number) => void;
    onTargetIndexChange: (targetIndex: number) => void;
    onCommit: (targetIndex: number) => void;
    onEnd: () => void;
  },
): () => void {
  if (event.button !== 0 || !opts.sourceElement) return () => {};
  const sourceRect = opts.sourceElement.getBoundingClientRect();
  const startX = event.clientX;
  const startY = event.clientY;
  const grabOffsetY = Math.max(0, Math.min(sourceRect.height, startY - sourceRect.top));

  let dragging = false;
  let active = true;
  let currentIndex = opts.sourceIndex;
  let latestPointerY = startY;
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
    window.removeEventListener("blur", onCancel);
    if (dragging) {
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
      if (document.body.dataset) {
        delete document.body.dataset.helmDragging;
      }
    }
  };

  const updateTargetForPointer = (pointerY: number) => {
    const items = opts.getItems();
    const renderedIdx = items.findIndex((item) => item.id === opts.sourceId);
    if (renderedIdx < 0 || items.length < 2) return;
    const nextIndex = computeTargetIndex(
      pointerY - grabOffsetY,
      sourceRect.height,
      items,
      renderedIdx,
      currentIndex,
    );
    if (nextIndex !== currentIndex) {
      currentIndex = nextIndex;
      opts.onTargetIndexChange(nextIndex);
    }
  };

  const tickEdgeScroll = () => {
    rafId = null;
    if (!active || !dragging) return;
    const scroller = opts.scrollContainer;
    if (!scroller) return;
    const rect = scroller.getBoundingClientRect();
    let delta = 0;
    if (latestPointerY < rect.top + EDGE_SCROLL_ZONE_PX) delta = -EDGE_SCROLL_STEP_PX;
    else if (latestPointerY > rect.bottom - EDGE_SCROLL_ZONE_PX) delta = EDGE_SCROLL_STEP_PX;
    if (delta === 0) return;

    const prevTop = scroller.scrollTop;
    scroller.scrollTop += delta;
    if (scroller.scrollTop !== prevTop) {
      updateTargetForPointer(latestPointerY);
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
      latestPointerY < rect.top + EDGE_SCROLL_ZONE_PX ||
      latestPointerY > rect.bottom - EDGE_SCROLL_ZONE_PX
    ) {
      rafId = requestAnimationFrame(tickEdgeScroll);
    }
  };

  const cancel = () => {
    if (!active) return;
    const wasDragging = dragging;
    cleanup();
    if (wasDragging) opts.onEnd();
  };

  const onKeyDown = (keyEvent: KeyboardEvent) => {
    if (keyEvent.key === "Escape") cancel();
  };

  const onCancel = () => cancel();

  const onMove = (moveEvent: MouseEvent) => {
    if (!active) return;
    latestPointerY = moveEvent.clientY;
    if (!dragging) {
      if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < DRAG_THRESHOLD_PX) {
        return;
      }
      dragging = true;
      previousCursor = document.body.style.cursor;
      previousUserSelect = document.body.style.userSelect;
      document.body.style.cursor = "grabbing";
      document.body.style.userSelect = "none";
      if (document.body.dataset) {
        document.body.dataset.helmDragging = "true";
      }
      window.getSelection()?.removeAllRanges();
      // Mount the compact placeholder before the first hit test. An expanded
      // source can shrink by hundreds of pixels even if the pointer stops here.
      flushSync(() => opts.onDragStart({
        rect: {
          left: sourceRect.left,
          top: sourceRect.top,
          width: sourceRect.width,
          height: sourceRect.height,
        },
        pointerY: latestPointerY,
        grabOffsetY,
      }));
      updateTargetForPointer(latestPointerY);
      maybeStartEdgeScroll();
      return;
    }

    opts.onPointerMove(latestPointerY);
    updateTargetForPointer(latestPointerY);
    maybeStartEdgeScroll();
  };

  const onUp = (upEvent?: MouseEvent) => {
    if (!active) return;
    // A quick release can travel beyond the last mousemove.
    if (dragging) {
      if (typeof upEvent?.clientY === "number" && Number.isFinite(upEvent.clientY)) {
        latestPointerY = upEvent.clientY;
      }
      updateTargetForPointer(latestPointerY);
    }
    const wasDragging = dragging;
    const finalIndex = currentIndex;
    cleanup();
    if (wasDragging) {
      const win = window;
      const blockClick = (clickEvent: MouseEvent) => {
        clickEvent.preventDefault();
        clickEvent.stopPropagation();
      };
      win.addEventListener("click", blockClick, { capture: true, once: true });
      setTimeout(() => win.removeEventListener("click", blockClick, { capture: true }), 0);

      if (finalIndex !== opts.sourceIndex) {
        opts.onCommit(finalIndex);
      }
      opts.onEnd();
    }
  };

  window.addEventListener("mousemove", onMove);
  window.addEventListener("mouseup", onUp);
  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("blur", onCancel);
  return cancel;
}
