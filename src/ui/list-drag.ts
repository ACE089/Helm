export interface ReorderDragItem {
  id: string;
  element: HTMLElement;
}

export interface ListReorderDragStartInfo {
  rect: { left: number; top: number; width: number; height: number };
  pointerY: number;
  grabOffsetY: number;
}

const DRAG_THRESHOLD_PX = 5;
const EDGE_SCROLL_ZONE_PX = 28;
const EDGE_SCROLL_STEP_PX = 8;

function computeTargetIndex(
  clientY: number,
  items: ReorderDragItem[],
  currentIndex: number,
): number {
  const rects = items.map((item) => item.element.getBoundingClientRect());
  for (let i = 0; i < currentIndex; i++) {
    const r = rects[i];
    if (clientY < r.top + r.height / 2) {
      return i;
    }
  }
  for (let j = items.length - 1; j > currentIndex; j--) {
    const r = rects[j];
    if (clientY > r.top + r.height / 2) {
      return j;
    }
  }
  return currentIndex;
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
    if (renderedIdx < 0 || renderedIdx !== currentIndex) return;
    const nextIndex = computeTargetIndex(pointerY, items, currentIndex);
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
      opts.onDragStart({
        rect: {
          left: sourceRect.left,
          top: sourceRect.top,
          width: sourceRect.width,
          height: sourceRect.height,
        },
        pointerY: latestPointerY,
        grabOffsetY,
      });
      // A fast drag can cross a sibling on its very first mousemove.
      updateTargetForPointer(latestPointerY);
      maybeStartEdgeScroll();
      return;
    }

    opts.onPointerMove(latestPointerY);
    updateTargetForPointer(latestPointerY);
    maybeStartEdgeScroll();
  };

  const onUp = () => {
    if (!active) return;
    // Starting the preview may have collapsed an expanded source row.
    if (dragging) updateTargetForPointer(latestPointerY);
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
