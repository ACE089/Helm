import { useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";

export interface GridReorderItem {
  id: string;
  element: HTMLElement;
}

export interface GridRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

export interface GridReorderDragStartInfo {
  rect: { left: number; top: number; width: number; height: number };
  pointerX: number;
  pointerY: number;
  grabOffsetX: number;
  grabOffsetY: number;
}

const DRAG_THRESHOLD_PX = 5;
const EDGE_SCROLL_ZONE_PX = 28;
const EDGE_SCROLL_STEP_PX = 8;
const SWAP_HYSTERESIS_PX = 4;

const slides = new WeakMap<HTMLElement, Animation>();

function translation(el: HTMLElement): { x: number; y: number } {
  if (slides.get(el)?.playState !== "running") return { x: 0, y: 0 };
  const transform = getComputedStyle(el).transform;
  if (transform === "none") return { x: 0, y: 0 };
  const matrix = new DOMMatrixReadOnly(transform);
  return { x: matrix.m41, y: matrix.m42 };
}

export function gridItemBounds({ element }: GridReorderItem): GridRect {
  const rect = element.getBoundingClientRect();
  const { x, y } = translation(element);
  const left = rect.left - x;
  const top = rect.top - y;
  return {
    left,
    right: left + rect.width,
    top,
    bottom: top + rect.height,
    width: rect.width,
    height: rect.height,
  };
}

interface GridSlot {
  index: number;
  rect: GridRect;
}

interface GridRow {
  top: number;
  bottom: number;
  slots: GridSlot[];
}

/**
 * Pick the target slot index in a multi-column grid from the dragged card's center.
 * Groups slots by visual row so partial first/last rows (such as a fixed All card at
 * row 0 col 0 or an empty trailing cell) map cleanly without vertical-vs-horizontal skew.
 */
export function computeGridTargetIndex(
  centerX: number,
  centerY: number,
  rects: readonly GridRect[],
  currentIndex: number,
): number {
  if (rects.length < 2) return 0;
  const clampedCurrent = Math.max(0, Math.min(rects.length - 1, currentIndex));

  const rows: GridRow[] = [];
  for (let i = 0; i < rects.length; i++) {
    const rect = rects[i];
    const last = rows[rows.length - 1];
    if (last && Math.abs(rect.top - last.top) <= Math.max(rect.height, last.bottom - last.top) / 2) {
      last.slots.push({ index: i, rect });
      last.top = Math.min(last.top, rect.top);
      last.bottom = Math.max(last.bottom, rect.bottom);
    } else {
      rows.push({ top: rect.top, bottom: rect.bottom, slots: [{ index: i, rect }] });
    }
  }
  for (const row of rows) {
    row.slots.sort((a, b) => a.rect.left - b.rect.left);
  }

  const currentRowIdx = rows.findIndex((row) => row.slots.some((slot) => slot.index === clampedCurrent));
  let targetRowIdx = currentRowIdx >= 0 ? currentRowIdx : 0;
  for (let r = 0; r < targetRowIdx; r++) {
    const midY = (rows[r].bottom + rows[r + 1].top) / 2;
    if (centerY < midY - SWAP_HYSTERESIS_PX) {
      targetRowIdx = r;
      break;
    }
  }
  if (targetRowIdx === currentRowIdx) {
    for (let r = rows.length - 1; r > targetRowIdx; r--) {
      const midY = (rows[r - 1].bottom + rows[r].top) / 2;
      if (centerY > midY + SWAP_HYSTERESIS_PX) {
        targetRowIdx = r;
        break;
      }
    }
  }

  const slots = rows[targetRowIdx].slots;
  if (slots.length === 1) return slots[0].index;

  const currentColIdx = targetRowIdx === currentRowIdx
    ? slots.findIndex((slot) => slot.index === clampedCurrent)
    : -1;
  if (currentColIdx >= 0) {
    for (let c = 0; c < currentColIdx; c++) {
      const midX = (slots[c].rect.right + slots[c + 1].rect.left) / 2;
      if (centerX < midX - SWAP_HYSTERESIS_PX) return slots[c].index;
    }
    for (let c = slots.length - 1; c > currentColIdx; c--) {
      const midX = (slots[c - 1].rect.right + slots[c].rect.left) / 2;
      if (centerX > midX + SWAP_HYSTERESIS_PX) return slots[c].index;
    }
    return slots[currentColIdx].index;
  }

  for (let c = 0; c < slots.length - 1; c++) {
    const midX = (slots[c].rect.right + slots[c + 1].rect.left) / 2;
    if (centerX < midX) return slots[c].index;
  }
  return slots[slots.length - 1].index;
}

/**
 * Pointer-based 2D grid drag-to-reorder helper compatible with Tauri WKWebView
 * when native HTML5 drag-and-drop is intercepted for OS file drops.
 */
export function startGridReorderDrag(
  event: { clientX: number; clientY: number; button: number },
  opts: {
    sourceId: string;
    sourceIndex: number;
    sourceElement: HTMLElement | null;
    getItems: () => GridReorderItem[];
    scrollContainer?: HTMLElement | null;
    onDragStart: (info: GridReorderDragStartInfo) => void;
    onPointerMove: (pointerX: number, pointerY: number) => void;
    onTargetIndexChange: (targetIndex: number) => void;
    onCommit: (targetIndex: number) => void;
    onEnd: () => void;
  },
): () => void {
  if (event.button !== 0 || !opts.sourceElement) return () => {};
  const sourceRect = opts.sourceElement.getBoundingClientRect();
  const startX = event.clientX;
  const startY = event.clientY;
  const grabOffsetX = Math.max(0, Math.min(sourceRect.width, startX - sourceRect.left));
  const grabOffsetY = Math.max(0, Math.min(sourceRect.height, startY - sourceRect.top));

  let dragging = false;
  let active = true;
  let currentIndex = opts.sourceIndex;
  let latestPointerX = startX;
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

  const updateTargetForPointer = (pointerX: number, pointerY: number) => {
    const items = opts.getItems();
    if (items.length < 2) return;
    const nextIndex = computeGridTargetIndex(
      pointerX - grabOffsetX + sourceRect.width / 2,
      pointerY - grabOffsetY + sourceRect.height / 2,
      items.map(gridItemBounds),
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
      updateTargetForPointer(latestPointerX, latestPointerY);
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
    latestPointerX = moveEvent.clientX;
    latestPointerY = moveEvent.clientY;
    if (!dragging) {
      if (Math.hypot(latestPointerX - startX, latestPointerY - startY) < DRAG_THRESHOLD_PX) {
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
      flushSync(() => opts.onDragStart({
        rect: {
          left: sourceRect.left,
          top: sourceRect.top,
          width: sourceRect.width,
          height: sourceRect.height,
        },
        pointerX: latestPointerX,
        pointerY: latestPointerY,
        grabOffsetX,
        grabOffsetY,
      }));
      updateTargetForPointer(latestPointerX, latestPointerY);
      maybeStartEdgeScroll();
      return;
    }

    opts.onPointerMove(latestPointerX, latestPointerY);
    updateTargetForPointer(latestPointerX, latestPointerY);
    maybeStartEdgeScroll();
  };

  const onUp = (upEvent?: MouseEvent) => {
    if (!active) return;
    if (dragging) {
      if (typeof upEvent?.clientX === "number" && Number.isFinite(upEvent.clientX)) {
        latestPointerX = upEvent.clientX;
      }
      if (typeof upEvent?.clientY === "number" && Number.isFinite(upEvent.clientY)) {
        latestPointerY = upEvent.clientY;
      }
      updateTargetForPointer(latestPointerX, latestPointerY);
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

function slide2d(el: HTMLElement, dx: number, dy: number) {
  slides.get(el)?.cancel();
  if (Math.hypot(dx, dy) < 1) return;
  slides.set(el, el.animate(
    [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "translate(0, 0)" }],
    { duration: 175, easing: "cubic-bezier(0.2, 0.85, 0.3, 1.04)" },
  ));
}

export function useGridReorderMotion(targetIndex: number | undefined) {
  const preview = useRef<HTMLDivElement>(null);
  const renderedIndex = useRef<number | undefined>(undefined);
  const drag = useRef<{
    source: string;
    getItems: () => GridReorderItem[];
    positions: Map<string, { left: number; top: number }>;
    offsetX: number;
    offsetY: number;
    width: number;
    height: number;
    left: number;
    top: number;
  } | null>(null);

  function move(x: number, y: number) {
    const state = drag.current;
    if (!state) return;
    state.left = Math.max(8, Math.min(window.innerWidth - state.width - 8, x - state.offsetX));
    state.top = Math.max(8, Math.min(window.innerHeight - state.height - 8, y - state.offsetY));
    if (preview.current) {
      preview.current.style.translate = `${state.left}px ${state.top}px`;
    }
  }

  function start(info: GridReorderDragStartInfo, source: string, getItems: () => GridReorderItem[]) {
    const positions = new Map<string, { left: number; top: number }>();
    for (const { id, element } of getItems()) {
      if (id === source) slides.get(element)?.cancel();
      positions.set(id, { left: element.offsetLeft, top: element.offsetTop });
    }
    drag.current = {
      source,
      getItems,
      positions,
      offsetX: info.grabOffsetX,
      offsetY: info.grabOffsetY,
      width: info.rect.width,
      height: info.rect.height,
      left: info.rect.left,
      top: info.rect.top,
    };
    move(info.pointerX, info.pointerY);
  }

  useLayoutEffect(() => {
    renderedIndex.current = targetIndex;
    const state = drag.current;
    if (!state) return;
    if (preview.current) {
      preview.current.style.translate = `${state.left}px ${state.top}px`;
    }
    if (targetIndex === undefined) drag.current = null;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    const changes: { element: HTMLElement; dx: number; dy: number }[] = [];
    for (const { id, element } of state.getItems()) {
      const before = state.positions.get(id);
      const left = element.offsetLeft;
      const top = element.offsetTop;
      state.positions.set(id, { left, top });
      if (id === state.source) {
        if (targetIndex === undefined) {
          const rect = element.getBoundingClientRect();
          changes.push({ element, dx: state.left - rect.left, dy: state.top - rect.top });
        }
      } else if (before && (left !== before.left || top !== before.top)) {
        const cur = translation(element);
        changes.push({
          element,
          dx: before.left - left + cur.x,
          dy: before.top - top + cur.y,
        });
      }
    }
    for (const { element, dx, dy } of changes) {
      slide2d(element, dx, dy);
    }
  }, [targetIndex]);

  return { start, move, preview, renderedIndex };
}
