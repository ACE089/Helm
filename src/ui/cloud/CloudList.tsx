import { useLayoutEffect, useRef, type ReactNode } from "react";
import { HoverHighlight } from "../SelectionMotion";

export function CloudList({
  title, count, action, selectedId, children,
}: {
  title: string;
  count: number;
  action: ReactNode;
  selectedId?: string;
  children: ReactNode;
}) {
  const list = useRef<HTMLDivElement>(null);

  // Keep deep-linked selections visible when the list becomes a horizontal strip.
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    const reveal = () => el.querySelector('[aria-current="true"]')?.scrollIntoView({
      block: "nearest", inline: "nearest",
    });
    const observer = new ResizeObserver(reveal);
    observer.observe(el);
    return () => observer.disconnect();
  }, [selectedId]);

  return (
    <aside className="cloud-list-pane cloud-panel-card" aria-label={title}>
      <div className="flex items-center justify-between gap-2 px-2 pt-2 pb-1 pl-4">
        <h2 className="flex items-center gap-2 text-ui-sm font-semibold text-ink-strong">
          {title}
          <span className="font-normal text-muted tabular-nums">{count}</span>
        </h2>
        {action}
      </div>
      <div ref={list} className="cloud-list-items relative isolate">
        <HoverHighlight />
        {children}
      </div>
    </aside>
  );
}
