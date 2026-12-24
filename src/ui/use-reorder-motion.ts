import { useLayoutEffect, useRef } from "react";
import type { ListReorderDragStartInfo, ReorderDragItem } from "./list-drag";

const slides = new WeakMap<HTMLElement, Animation>();

function translation(row: HTMLElement) {
  if (slides.get(row)?.playState !== "running") return 0;
  const transform = getComputedStyle(row).transform;
  return transform === "none" ? 0 : new DOMMatrixReadOnly(transform).m42;
}

// A sliding sibling has already moved in the layout. Keep its hit area there
// even if the pointer reverses before the animation finishes.
export function reorderBounds({ element, row = element }: ReorderDragItem) {
  const rect = element.getBoundingClientRect();
  const top = rect.top - translation(row);
  return { top, bottom: top + rect.height, height: rect.height };
}

function slide(row: HTMLElement, delta: number) {
  slides.get(row)?.cancel();
  if (Math.abs(delta) < 1) return;
  slides.set(row, row.animate(
    [{ transform: `translateY(${delta}px)` }, { transform: "translateY(0)" }],
    { duration: 175, easing: "cubic-bezier(0.2, 0.85, 0.3, 1.04)" },
  ));
}

export function useReorderMotion(targetIndex: number | undefined) {
  const preview = useRef<HTMLDivElement>(null);
  const renderedIndex = useRef<number | undefined>(undefined);
  const drag = useRef<{
    source: string;
    getItems: () => ReorderDragItem[];
    tops: Map<string, number>;
    offset: number;
    height: number;
    top: number;
  } | null>(null);

  function move(y: number) {
    const state = drag.current;
    if (!state) return;
    state.top = Math.max(8, Math.min(window.innerHeight - state.height - 8, y - state.offset));
    if (preview.current) preview.current.style.translate = `0 ${state.top}px`;
  }

  function start(info: ListReorderDragStartInfo, source: string, getItems: () => ReorderDragItem[]) {
    const tops = new Map<string, number>();
    for (const { id, element, row = element } of getItems()) {
      if (id === source) slides.get(row)?.cancel();
      tops.set(id, row.offsetTop);
    }
    drag.current = { source, getItems, tops, offset: info.grabOffsetY, height: info.rect.height, top: 0 };
    move(info.pointerY);
  }

  useLayoutEffect(() => {
    renderedIndex.current = targetIndex;
    const state = drag.current;
    if (!state) return;
    if (preview.current) preview.current.style.translate = `0 ${state.top}px`;
    if (targetIndex === undefined) drag.current = null;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    // Read all layout positions before starting animations. offsetTop ignores
    // scrolling and transforms, including an unfinished slide in the other direction.
    const changes = [];
    for (const { id, element, row = element } of state.getItems()) {
      const before = state.tops.get(id);
      const top = row.offsetTop;
      state.tops.set(id, top);
      if (id === state.source) {
        if (targetIndex === undefined) {
          const delta = state.top - element.getBoundingClientRect().top;
          changes.push({ row, delta });
        }
      } else if (before !== undefined && top !== before) {
        changes.push({ row, delta: before - top + translation(row) });
      }
    }
    // Collapsing or restoring a large file tree can displace rows by a screenful.
    const limit = state.height + 16;
    for (const { row, delta } of changes) slide(row, Math.max(-limit, Math.min(limit, delta)));
  }, [targetIndex]);

  return { start, move, preview, renderedIndex };
}
