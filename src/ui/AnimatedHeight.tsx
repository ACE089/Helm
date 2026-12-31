import { useLayoutEffect, useRef, type ReactNode, type ReactElement, type TransitionEventHandler } from "react";
import { useExitContent } from "./use-exit-content";

// Measure the unconstrained child, never the animating box. A loading placeholder
// can turn into a file list mid-transition without snapping or guessing a maximum.
export function AnimatedHeight({ children, className, expanded, onTransitionEnd }: {
  children: ReactNode;
  className?: string;
  expanded?: boolean;
  onTransitionEnd?: TransitionEventHandler<HTMLDivElement>;
}) {
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const inner = content.current!;
    const box = inner.parentElement!;
    if (expanded === false) {
      box.style.height = "0px";
      return;
    }
    box.style.height = inner.getBoundingClientRect().height + "px";
    const observer = new ResizeObserver(([entry]) => {
      // The border box includes padding and is independent of scaled ancestors.
      const height = entry.borderBoxSize?.[0]?.blockSize ?? inner.offsetHeight;
      // A temporarily hidden pane (e.g. the list behind a narrow diff) has
      // no layout box. Keep its last height for scroll restoration on return.
      if (height === 0 && !inner.getClientRects().length) return;
      box.style.height = height + "px";
    });
    observer.observe(inner, { box: "border-box" });
    return () => observer.disconnect();
  }, [expanded]);

  return (
    <div className="animated-height" data-expanded={expanded} inert={expanded === false} onTransitionEnd={onTransitionEnd}>
      <div ref={content} className={className}>{children}</div>
    </div>
  );
}

// Closed rows have no observers, layout boxes or focusable descendants.
export function Disclosure({ children }: { children: ReactElement | false | null | undefined }) {
  const { content, closing, onTransitionEnd } = useExitContent(children, "height");
  return content && (
    <AnimatedHeight expanded={!closing} onTransitionEnd={onTransitionEnd} className="flow-root">
      {content}
    </AnimatedHeight>
  );
}
