import { useLayoutEffect, useRef, type RefObject } from "react";
import { isImeComposing } from "./ime";

type Rect = Pick<DOMRect, "left" | "right" | "top" | "bottom">;

export interface BoundedPopoverOptions {
  overflowY?: "auto" | "hidden";
  preferredHeight?: number;
}

// Position relative to the trigger wrapper, but reserve space in the visible
// scrollport. Using the window here would include the dialog footer and backdrop.
export function boundedPopover(
  bounds: Rect,
  anchor: Rect,
  preferredWidth: number,
  align: "left" | "right",
  placement: "top" | "bottom",
  preferredHeight = 320,
) {
  const inset = 8;
  const gap = 6;
  const width = Math.max(0, Math.min(preferredWidth, bounds.right - bounds.left - inset * 2));
  const desiredLeft = align === "right" ? anchor.right - width : anchor.left;
  const left = Math.max(bounds.left + inset, Math.min(desiredLeft, bounds.right - width - inset));
  const above = anchor.top - bounds.top - inset - gap;
  const below = bounds.bottom - anchor.bottom - inset - gap;
  const up =
    placement === "top"
      ? above >= preferredHeight || above >= below
      : below < preferredHeight && above > below;
  return {
    width,
    left: left - anchor.left,
    maxHeight: Math.max(0, Math.min(preferredHeight, Math.floor(up ? above : below))),
    top: up ? "auto" : `calc(100% + ${gap}px)`,
    bottom: up ? `calc(100% + ${gap}px)` : "auto",
  };
}

// Keep menus inside their native dialog so focus, backdrop and material styles
// still work. Outside an explicitly bounded container the normal picker CSS wins.
export function useBoundedPopover(
  rootRef: RefObject<HTMLElement | null>,
  open: boolean,
  close: () => void,
  width: number,
  align: "left" | "right",
  placement: "top" | "bottom",
  options?: BoundedPopoverOptions,
) {
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(close);
  const overflowY = options?.overflowY ?? "auto";
  const preferredHeight = options?.preferredHeight ?? 320;

  useLayoutEffect(() => {
    closeRef.current = close;
  });

  useLayoutEffect(() => {
    const root = rootRef.current;
    const panel = panelRef.current;
    const bounds = root?.closest<HTMLElement>("[data-popover-bounds]");
    if (!open || !root || !panel || !bounds) return;

    const position = () => {
      const box = bounds.getBoundingClientRect();
      const leftEdge = box.left + bounds.clientLeft;
      const topEdge = box.top + bounds.clientTop;
      const area = {
        top: topEdge,
        left: leftEdge,
        right: leftEdge + bounds.clientWidth,
        bottom: topEdge + bounds.clientHeight,
      };
      const layout = boundedPopover(
        area,
        root.getBoundingClientRect(),
        width,
        align,
        placement,
        preferredHeight,
      );
      panel.dataset.placement = layout.top === "auto" ? "top" : "bottom";
      panel.style.setProperty("--popover-max-height", layout.maxHeight + "px");
      Object.assign(panel.style, {
        margin: "0",
        minWidth: "0",
        maxWidth: "none",
        right: "auto",
        left: `${layout.left}px`,
        width: `${layout.width}px`,
        top: layout.top,
        bottom: layout.bottom,
        maxHeight: `${layout.maxHeight}px`,
        overflowY,
        overflowX: "hidden",
      });
    };

    const hadOverflowAutoClass = panel.classList.contains("overflow-y-auto");
    if (overflowY === "auto" && !hadOverflowAutoClass) {
      // Keep materials.css continuous-corner pseudo-elements off scroll containers.
      panel.classList.add("overflow-y-auto");
    }

    position();
    const observer = new ResizeObserver(position);
    observer.observe(bounds);
    observer.observe(root);
    window.addEventListener("resize", position);

    const dismiss = () => closeRef.current();
    const focusHost = root.closest("dialog") ?? bounds;
    const onFocus = (event: FocusEvent) => {
      if (event.target instanceof Node && !root.contains(event.target)) dismiss();
    };
    const onKey = (event: KeyboardEvent) => {
      if (isImeComposing(event) || event.defaultPrevented) return;
      const inTextInput =
        document.activeElement instanceof HTMLInputElement ||
        document.activeElement instanceof HTMLTextAreaElement;
      if (
        event.key !== "ArrowDown" &&
        event.key !== "ArrowUp" &&
        (inTextInput || (event.key !== "Home" && event.key !== "End"))
      ) {
        return;
      }
      const entries = Array.from(
        panel.querySelectorAll<HTMLButtonElement>('button[role^="menuitem"]:enabled'),
      );
      if (!entries.length) return;
      event.preventDefault();
      if (event.key === "Home") {
        entries[0].focus();
        return;
      }
      if (event.key === "End") {
        entries[entries.length - 1].focus();
        return;
      }
      const index = entries.findIndex((item) => item === document.activeElement);
      const next =
        event.key === "ArrowDown"
          ? (index + 1) % entries.length
          : index <= 0
            ? entries.length - 1
            : index - 1;
      entries[next].focus();
    };

    root.addEventListener("keydown", onKey);
    bounds.addEventListener("scroll", dismiss);
    focusHost.addEventListener("focusin", onFocus);
    return () => {
      if (overflowY === "auto" && !hadOverflowAutoClass) {
        panel.classList.remove("overflow-y-auto");
      }
      observer.disconnect();
      window.removeEventListener("resize", position);
      root.removeEventListener("keydown", onKey);
      bounds.removeEventListener("scroll", dismiss);
      focusHost.removeEventListener("focusin", onFocus);
    };
  }, [open, width, align, placement, overflowY, preferredHeight, rootRef]);

  return panelRef;
}
