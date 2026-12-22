import {
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
} from "react";
import { IconChevronRight } from "./Icons";

/** Harmonious Mention Deck category tints (blended via CSS `color-mix` for light & dark themes). */
export const MENTION_DECK_TINTS = {
  context: "#60a5fa",
  image: "#60a5fa",
  video: "#f472b6",
  git: "#f59e0b",
  gitAdded: "#34d399",
  gitConflict: "#f87171",
  file: "#7aa2f7",
  doc: "#38bdf8",
  skill: "#bea4ff",
  plugin: "#38bdf8",
  local: "#34d399",
  plan: "#818cf8",
  side: "#fb923c",
} as const;

export function IconReturnArrow({ size = 14, className = "" }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.85}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={`shrink-0 ${className}`}
    >
      <polyline points="9 10 4 15 9 20" />
      <path d="M20 4v7a4 4 0 0 1-4 4H4" />
    </svg>
  );
}

export function MentionDeckBadge({
  tint,
  size = "md",
  rounded = "square",
  children,
  className = "",
}: {
  tint: string;
  size?: "sm" | "md";
  rounded?: "square" | "full";
  children: ReactNode;
  className?: string;
}) {
  const dim = size === "sm" ? 24 : 30;
  const radius = rounded === "full" ? 999 : size === "sm" ? 7 : 9;
  const style = {
    width: dim,
    height: dim,
    borderRadius: radius,
    "--md-tint": tint,
  } as CSSProperties;

  return (
    <span aria-hidden="true" style={style} className={`mention-deck__badge ${className}`}>
      {children}
    </span>
  );
}

export function MentionDeckSectionHeader({ children }: { children: ReactNode }) {
  return (
    <div className="mention-deck__section-header px-2.5 pb-1 pt-1.5 text-[11px] font-medium tracking-[0.01em] text-muted first:pt-1">
      {children}
    </div>
  );
}

/**
 * Scrollable list container with React Bits Mention Deck's signature
 * sliding spring highlight bar behind the active row.
 */
export function MentionDeckList({
  activeIndex,
  itemCount,
  role = "listbox",
  ariaLabel,
  className = "",
  children,
}: {
  activeIndex: number;
  itemCount: number;
  role?: "listbox" | "menu";
  ariaLabel?: string;
  className?: string;
  children: ReactNode;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [highlight, setHighlight] = useState<{ top: number; height: number } | null>(null);
  const [ready, setReady] = useState(false);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container || activeIndex < 0 || itemCount === 0) {
      setHighlight(null);
      return;
    }

    const measure = () => {
      const target = container.querySelector<HTMLElement>(
        `[data-deck-index="${activeIndex}"]`,
      );
      if (!target) {
        setHighlight(null);
        return;
      }
      const top = target.offsetTop;
      const height = target.offsetHeight;
      setHighlight((prev) =>
        prev && prev.top === top && prev.height === height ? prev : { top, height },
      );
      if (!ready) setReady(true);

      // Keep active option scrolled within view when navigating via keyboard
      if (target.offsetTop < container.scrollTop) {
        container.scrollTop = target.offsetTop;
      } else if (
        target.offsetTop + target.offsetHeight >
        container.scrollTop + container.clientHeight
      ) {
        container.scrollTop =
          target.offsetTop + target.offsetHeight - container.clientHeight;
      }
    };

    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(container);
    return () => ro.disconnect();
  }, [activeIndex, itemCount, ready]);

  return (
    <div
      ref={containerRef}
      role={role}
      aria-label={ariaLabel}
      className={`mention-deck__list relative overflow-y-auto ${className}`}
    >
      {highlight && (
        <span
          aria-hidden="true"
          className={`mention-deck__highlight ${ready ? "mention-deck__highlight--animated" : ""}`}
          style={{
            transform: `translate3d(0, ${highlight.top}px, 0)`,
            height: `${highlight.height}px`,
          }}
        />
      )}
      {children}
    </div>
  );
}

export function MentionDeckOption({
  index,
  active,
  leading,
  title,
  subtitle,
  meta,
  trailing = "return",
  disabled = false,
  titleAttr,
  onActivate,
  onHover,
}: {
  index: number;
  active: boolean;
  leading: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  meta?: ReactNode;
  trailing?: "return" | "chevron" | "none" | ReactNode;
  disabled?: boolean;
  titleAttr?: string;
  onActivate: () => void;
  onHover: () => void;
}) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={active}
      disabled={disabled}
      data-deck-index={index}
      data-suggestion-index={index}
      title={titleAttr}
      onMouseDown={(event) => event.preventDefault()}
      onPointerMove={(event) => {
        if (event.pointerType === "mouse") onHover();
      }}
      onClick={onActivate}
      className={`mention-deck__option ${active ? "is-active" : ""}`}
    >
      <span className="flex shrink-0 items-center justify-center">{leading}</span>
      <span className="min-w-0 flex-1 text-left">
        <span className="block truncate text-[13.5px] font-medium leading-[1.3] text-ink">
          {title}
        </span>
        {subtitle && (
          <span className="mt-0.5 block truncate text-[11.5px] leading-[1.25] text-muted">
            {subtitle}
          </span>
        )}
      </span>
      {meta && (
        <span className="mention-deck__type shrink-0 text-[11.5px] text-muted">{meta}</span>
      )}
      {trailing === "return" ? (
        <span
          aria-hidden="true"
          className={`mention-deck__return ${active ? "opacity-75" : "opacity-0"}`}
        >
          <IconReturnArrow size={14} />
        </span>
      ) : trailing === "chevron" ? (
        <IconChevronRight
          size={14}
          className={`shrink-0 transition-transform duration-150 ${
            active ? "translate-x-0.5 text-ink" : "text-muted"
          }`}
        />
      ) : trailing === "none" ? null : (
        <span className="flex shrink-0 items-center">{trailing}</span>
      )}
    </button>
  );
}

export function MentionDeckChip({
  leading,
  label,
  meta,
  title,
  onClick,
  onDoubleClick,
  className = "",
}: {
  leading: ReactNode;
  label: ReactNode;
  meta?: ReactNode;
  title?: string;
  onClick?: (event: MouseEvent<HTMLDivElement>) => void;
  onDoubleClick?: (event: MouseEvent<HTMLDivElement>) => void;
  className?: string;
}) {
  return (
    <div
      title={title}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
      className={`mention-deck__chip ${className}`}
    >
      {leading}
      <div className="min-w-0 flex-1">
        <div className="truncate text-[12.5px] font-medium leading-tight text-ink">{label}</div>
        {meta && <div className="truncate text-[10.5px] leading-tight text-muted">{meta}</div>}
      </div>
    </div>
  );
}
