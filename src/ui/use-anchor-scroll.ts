import { useLayoutEffect } from "react";

/** Dismiss only when scrolling actually moves the picker’s trigger. */
export function useAnchorScroll(anchor: HTMLElement | null, onMove: () => void) {
  useLayoutEffect(() => {
    if (!anchor) return;
    const original = anchor.getBoundingClientRect();
    const onScroll = (event: Event) => {
      if (!(event.target instanceof Node) || !event.target.contains(anchor)) return;
      const current = anchor.getBoundingClientRect();
      if (current.top !== original.top || current.left !== original.left) onMove();
    };
    document.addEventListener("scroll", onScroll, true);
    return () => document.removeEventListener("scroll", onScroll, true);
  }, [anchor, onMove]);
}
