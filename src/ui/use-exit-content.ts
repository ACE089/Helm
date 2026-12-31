import { useLayoutEffect, useState, type ReactElement, type TransitionEvent } from "react";

// Retain the last committed view during exit so the owner can immediately clear
// selection, reset searches and release keyboard handlers. Reopening cancels exit.
export function useExitContent<T extends ReactElement>(
  child: T | false | null | undefined,
  property: "opacity" | "height",
) {
  const [last, setLast] = useState<T | null>(null);
  if (child && child !== last) setLast(child);
  const closing = !child && last !== null;
  useLayoutEffect(() => {
    if (!closing) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setLast(null);
      return;
    }
    // A hidden ancestor or an immediate open/close can suppress transitionend.
    const fallback = window.setTimeout(() => setLast(null), property === "opacity" ? 150 : 240);
    return () => window.clearTimeout(fallback);
  }, [closing, property]);

  const onTransitionEnd = (event: TransitionEvent<HTMLElement>) => {
    if (closing && event.target === event.currentTarget && event.propertyName === property) setLast(null);
  };
  return { content: child || last, closing, onTransitionEnd };
}
