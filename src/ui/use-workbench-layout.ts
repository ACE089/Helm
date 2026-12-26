import { useLayoutEffect, useState, type RefObject } from "react";

const WIDE_BREAKPOINT = 680;
type Layout = "narrow" | "wide";

// CSS sizes the columns between breakpoints. Only switch the rendered view
// when crossing a breakpoint, ignoring zero-width measurements from hidden tabs.
export function useWorkbenchLayout(root: RefObject<HTMLElement | null>): Layout | null {
  const [layout, setLayout] = useState<Layout | null>(null);
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    let current: Layout | null = null;
    const update = (width: number) => {
      if (width <= 0) return;
      const next = Math.round(width) >= WIDE_BREAKPOINT ? "wide" : "narrow";
      if (next === current) return;
      current = next;
      setLayout(next);
    };
    update(el.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => update(entry.contentRect.width));
    observer.observe(el);
    return () => observer.disconnect();
  }, [root]);
  return layout;
}
