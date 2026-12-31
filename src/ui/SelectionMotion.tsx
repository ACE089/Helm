import { useLayoutEffect, useRef } from "react";

interface Frame {
  x: number;
  y: number;
  width: number;
  height: number;
}

type Bounds = { getBoundingClientRect(): Pick<DOMRect, "top" | "left" | "width" | "height"> };
type Track = Pick<HTMLElement, "clientLeft" | "clientTop" | "scrollLeft" | "scrollTop"> & Bounds;

const DEFAULT_ROW_SELECTOR = ".nav-row, .sidebar-row, .menu-option, .tab-strip-item";

// Measure in the scroll container's coordinates. Rows may be indented, wrapped
// or nested in positioned groups, so offsetTop alone isn't a useful origin.
export function rowFrame(host: Track, row: Bounds): Frame {
  const bounds = host.getBoundingClientRect();
  const rect = row.getBoundingClientRect();
  return {
    x: rect.left - bounds.left + host.scrollLeft - host.clientLeft,
    y: rect.top - bounds.top + host.scrollTop - host.clientTop,
    width: rect.width,
    height: rect.height,
  };
}

export function placeHighlight(layer: HTMLElement, frame: Frame, slide: boolean) {
  layer.dataset.slide = String(slide);
  layer.style.width = frame.width + "px";
  layer.style.height = frame.height + "px";
  layer.style.transform = `translate3d(${frame.x}px, ${frame.y}px, 0)`;
}

export function isNearbyFrame(last: Frame | null, next: Frame): boolean {
  if (!last) return false;
  const dx = Math.abs(next.x - last.x);
  const dy = Math.abs(next.y - last.y);
  const maxW = Math.max(next.width, last.width, 1);
  const maxH = Math.max(next.height, last.height, 1);
  // Support smooth glides in both vertical lists and horizontal tab strips.
  return (dy <= 3.2 * maxH && dx <= 1.8 * maxW) || (dy <= 1.2 * maxH && dx <= 3.6 * maxW);
}

function isRowActive(row: HTMLElement): boolean {
  return row.matches(
    '[aria-current="page"], [aria-pressed="true"], [aria-checked="true"], [data-selected="true"], [data-active="true"], [aria-selected="true"]',
  );
}

// A single, non-interactive highlight per list or tab strip. No render or
// layout work on pointermove; CSS smoothly retargets in-flight glides on reversal.
export function HoverHighlight({ selector = DEFAULT_ROW_SELECTOR }: { selector?: string } = {}) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const layer = ref.current!;
    const host = layer.parentElement!;
    let current: HTMLElement | null = null;
    let last: Frame | null = null;
    let hideTimer: ReturnType<typeof setTimeout> | undefined;
    let releaseTimer: ReturnType<typeof setTimeout> | undefined;
    const hide = () => {
      clearTimeout(hideTimer);
      if (current) resize.unobserve(current);
      current = last = null;
      layer.removeAttribute("data-visible");
      layer.removeAttribute("data-on-active");
      // A translated highlight must not keep an old scroll range after filtering.
      clearTimeout(releaseTimer);
      releaseTimer = setTimeout(() => layer.style.removeProperty("transform"), 130);
    };
    const syncCurrent = () => {
      if (!current) return;
      if (!current.isConnected || !current.matches(":hover")) return hide();
      const next = rowFrame(host, current);
      if (next.x !== last?.x || next.y !== last?.y || next.width !== last?.width || next.height !== last?.height) {
        placeHighlight(layer, next, false);
        last = next;
      }
      if (isRowActive(current)) layer.dataset.onActive = "true";
      else layer.removeAttribute("data-on-active");
    };
    const resize = new ResizeObserver(syncCurrent);
    const enter = (event: PointerEvent) => {
      if (event.pointerType === "touch" || event.buttons) return hide();
      const row = (event.target as Element).closest<HTMLElement>(selector);
      clearTimeout(hideTimer);
      if (!row || !host.contains(row) || row.matches(":disabled") ||
        row.closest("[data-menu-state]") !== host.closest("[data-menu-state]")) {
        // Bridge the small gaps between consecutive rows or tabs.
        hideTimer = setTimeout(hide, 50);
        return;
      }
      if (row === current) {
        if (isRowActive(row)) layer.dataset.onActive = "true";
        else layer.removeAttribute("data-on-active");
        return;
      }
      clearTimeout(releaseTimer);
      if (current) resize.unobserve(current);
      const next = rowFrame(host, row);
      placeHighlight(layer, next, isNearbyFrame(last, next));
      if (isRowActive(row)) layer.dataset.onActive = "true";
      else layer.removeAttribute("data-on-active");
      layer.dataset.visible = "true";
      current = row;
      last = next;
      resize.observe(row);
    };
    host.addEventListener("pointerover", enter);
    host.addEventListener("pointerleave", hide);
    host.addEventListener("pointercancel", hide);
    host.addEventListener("dragstart", hide);
    host.addEventListener("click", syncCurrent);
    window.addEventListener("blur", hide);
    return () => {
      clearTimeout(hideTimer);
      clearTimeout(releaseTimer);
      resize.disconnect();
      host.removeEventListener("pointerover", enter);
      host.removeEventListener("pointerleave", hide);
      host.removeEventListener("pointercancel", hide);
      host.removeEventListener("dragstart", hide);
      host.removeEventListener("click", syncCurrent);
      window.removeEventListener("blur", hide);
    };
  }, [selector]);
  return <span ref={ref} className="hover-highlight" aria-hidden="true" />;
}

// A segmented track can have unequal widths and wrap in narrow settings panes.
// Only the backing moves. Text, focus rings and click targets stay in place.
export function SelectionThumb({ value, underline = false }: { value: string; underline?: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  const previous = useRef<string>(undefined);
  useLayoutEffect(() => {
    const layer = ref.current!;
    const host = layer.parentElement!;
    const row = host.querySelector<HTMLElement>(
      underline ? ':scope > [role="tab"][aria-selected="true"]' : ":scope > .seg-thumb",
    );
    layer.hidden = !row;
    if (!row) {
      previous.current = undefined;
      return;
    }
    let frame = rowFrame(host, row);
    placeHighlight(layer, frame, previous.current !== undefined && previous.current !== value);
    previous.current = value;
    const resize = new ResizeObserver(() => {
      const next = rowFrame(host, row);
      if (next.x !== frame.x || next.y !== frame.y || next.width !== frame.width || next.height !== frame.height) {
        frame = next;
        placeHighlight(layer, frame, false);
      }
    });
    for (const item of host.children) if (item !== layer) resize.observe(item);
    resize.observe(host);
    return () => resize.disconnect();
  }, [value, underline]);
  return <span ref={ref} className={underline ? "selection-underline" : "selection-thumb"} aria-hidden="true" />;
}
