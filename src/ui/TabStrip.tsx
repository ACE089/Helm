import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { msg } from "../locale";
import { IconChevronDown, IconX } from "./Icons";
import { HoverHighlight } from "./SelectionMotion";
import { isImeComposing } from "./ime";

export interface StripTab {
  id: string;
  label: string;
  labelClassName?: string;
  secondaryLabel?: string;
  title?: string;
  icon: ReactNode;
  status?: ReactNode;
  onSelect: () => void;
  onClose?: () => void;
}

interface Props {
  label: string;
  tabs: StripTab[];
  activeId?: string;
  onMove: (id: string, over: string) => void;
  files?: boolean;
  pinFirstTab?: boolean;
}

const REVEAL_PADDING = 20;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function reveal(node: HTMLElement, smooth: boolean) {
  const track = node.parentElement;
  if (!track || track.scrollWidth <= track.clientWidth) return;
  const left = node.offsetLeft - track.scrollLeft - REVEAL_PADDING;
  const right = node.offsetLeft + node.offsetWidth - (track.scrollLeft + track.clientWidth) + REVEAL_PADDING;
  const delta = left < 0 ? left : right > 0 ? right : 0;
  if (!delta) return;
  if (typeof track.scrollBy === "function") {
    track.scrollBy({
      left: delta,
      behavior: smooth && !prefersReducedMotion() ? "smooth" : "instant",
    });
  } else {
    track.scrollLeft += delta;
  }
}

export function TabStrip({ label, tabs, activeId, onMove, files, pinFirstTab = false }: Props) {
  const trackRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [hidden, setHidden] = useState<string[]>([]);
  const [fade, setFade] = useState<{ left: boolean; right: boolean }>({ left: false, right: false });
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const cancelDrag = useRef<(() => void) | null>(null);
  const suppressClick = useRef(false);
  const order = JSON.stringify(tabs.map((t) => `${t.id}\u0000${t.label}\u0000${t.secondaryLabel ?? ""}`));
  const overflow = hidden.length > 0;

  useLayoutEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    const nodes = Array.from(track.querySelectorAll<HTMLElement>(":scope > [role='tab']"));
    const measure = () => {
      if (!track.clientWidth) return;
      const start = track.scrollLeft;
      const end = start + track.clientWidth;
      const ids = nodes
        .filter((n) => n.offsetLeft < start - 1 || n.offsetLeft + n.offsetWidth > end + 1)
        .map((n) => n.dataset.id!)
        .filter(Boolean);
      setHidden((prev) =>
        prev.length === ids.length && prev.every((id, i) => id === ids[i]) ? prev : ids,
      );
      const nextLeft = start > 2;
      const nextRight = end < track.scrollWidth - 2;
      setFade((prev) =>
        prev.left === nextLeft && prev.right === nextRight ? prev : { left: nextLeft, right: nextRight },
      );
    };
    const resize =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            const active = track.querySelector<HTMLElement>('[aria-selected="true"]');
            if (active && track.clientWidth) reveal(active, false);
            measure();
          })
        : null;
    if (resize) {
      resize.observe(track);
      nodes.forEach((n) => resize.observe(n));
    }
    track.addEventListener("scroll", measure, { passive: true });
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.deltaX || !event.deltaY || track.scrollWidth <= track.clientWidth) return;
      event.preventDefault();
      track.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : 1);
    };
    track.addEventListener("wheel", wheel, { passive: false });
    measure();
    return () => {
      cancelDrag.current?.();
      resize?.disconnect();
      track.removeEventListener("scroll", measure);
      track.removeEventListener("wheel", wheel);
    };
  }, [order]);

  useLayoutEffect(() => {
    const active = trackRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (active) reveal(active, true);
  }, [activeId, order]);

  useEffect(() => {
    if (!anchor) return;
    if (!overflow) {
      setAnchor(null);
      return;
    }
    const close = () => setAnchor(null);
    const outside = (event: globalThis.PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node) && !buttonRef.current?.contains(event.target as Node)) {
        close();
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        close();
        buttonRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
    };
  }, [anchor, overflow]);

  function beginDrag(event: PointerEvent<HTMLDivElement>, index: number) {
    suppressClick.current = false;
    const firstMovableIndex = pinFirstTab ? 1 : 0;
    if (
      index < firstMovableIndex ||
      tabs.length - firstMovableIndex <= 1 ||
      event.button !== 0 ||
      !event.isPrimary ||
      (event.target as Element).closest("button")
    ) {
      return;
    }
    const node = event.currentTarget;
    const track = trackRef.current;
    if (!track) return;
    const peers = Array.from(track.querySelectorAll<HTMLElement>(":scope > [role='tab']"));
    const startX = event.clientX;
    const scroll = track.scrollLeft;
    const bounds = track.getBoundingClientRect();
    const gap = parseFloat(getComputedStyle(track).columnGap) || 0;
    const width = node.offsetWidth + gap;
    const minDx = pinFirstTab ? peers[firstMovableIndex].offsetLeft - node.offsetLeft : -Infinity;
    const centers = peers.map((el) => el.offsetLeft + el.offsetWidth / 2);
    let x = startX;
    let to = index;
    let frame = 0;

    const paint = () => {
      const speed = Math.max(
        -14,
        Math.min(
          14,
          x < bounds.left + 26
            ? (x - bounds.left - 26) / 3
            : Math.max(0, x - bounds.right + 26) / 3,
        ),
      );
      const before = track.scrollLeft;
      if (speed) track.scrollLeft += speed;
      const dx = Math.max(minDx, x - startX + track.scrollLeft - scroll);
      const center = centers[index] + dx;
      to = centers.reduce((n, c, i) => n + Number(i !== index && center > c), 0);
      peers.forEach((el, i) => {
        const offset = i === index ? dx : i > index && i <= to ? -width : i < index && i >= to ? width : 0;
        el.style.transform = offset ? `translate3d(${offset}px, 0, 0)` : "";
      });
      frame = before !== track.scrollLeft ? requestAnimationFrame(paint) : 0;
    };

    const move = (e: globalThis.PointerEvent) => {
      if (e.pointerId !== event.pointerId) return;
      x = e.clientX;
      if (!suppressClick.current && Math.abs(x - startX) < 5) return;
      if (!suppressClick.current) {
        suppressClick.current = true;
        try {
          node.setPointerCapture(e.pointerId);
        } catch {
          // Ignore pointer capture errors on synthetic events.
        }
        node.classList.add("is-dragging");
      }
      if (!frame) paint();
    };

    const cleanup = (commit = false) => {
      cancelAnimationFrame(frame);
      if (commit) {
        track.classList.add("tab-track-settling");
      }
      node.classList.remove("is-dragging");
      if (node.hasPointerCapture?.(event.pointerId)) {
        try {
          node.releasePointerCapture(event.pointerId);
        } catch {
          // Ignore if already released.
        }
      }
      peers.forEach((el) => {
        el.style.transform = "";
      });
      if (commit) {
        requestAnimationFrame(() => {
          track.classList.remove("tab-track-settling");
        });
      }
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", cancel);
      cancelDrag.current = null;
    };

    const cancel = () => cleanup(false);

    const finish = () => {
      const moved = suppressClick.current && to !== index;
      cleanup(moved);
      if (moved) {
        onMove(tabs[index].id, tabs[to].id);
      }
    };

    cancelDrag.current = cancel;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", cancel);
  }

  const closeButton = (tab: StripTab, visible: boolean) =>
    tab.onClose && (
      <button
        type="button"
        title={msg("关闭标签")}
        aria-label={msg("关闭 {title}", { title: tab.label })}
        onClick={(e) => {
          e.stopPropagation();
          tab.onClose?.();
        }}
        onDoubleClick={(e) => e.stopPropagation()}
        className={`flex size-4 shrink-0 items-center justify-center rounded text-muted transition-colors hover:bg-hover hover:text-ink focus-visible:opacity-100 ${
          visible ? "opacity-75 hover:opacity-100" : "opacity-0 group-hover:opacity-100"
        }`}
      >
        <IconX size={12} />
      </button>
    );

  const fadeClass =
    fade.left && fade.right
      ? "tab-track-fade-both"
      : fade.left
        ? "tab-track-fade-left"
        : fade.right
          ? "tab-track-fade-right"
          : "";

  const hiddenTabs = tabs.filter((tab) => hidden.includes(tab.id));

  return (
    <div className={`flex min-w-0 items-center gap-1 ${files ? "w-full flex-1" : ""}`}>
      <div
        ref={trackRef}
        role="tablist"
        aria-label={label}
        className={`tab-track ${fadeClass} relative isolate flex min-w-0 items-center gap-1 overflow-x-auto ${
          files ? "flex-1 py-1.5" : "py-1"
        }`}
        onClickCapture={(e) => {
          if (suppressClick.current && e.detail) {
            e.stopPropagation();
            suppressClick.current = false;
          }
        }}
      >
        <HoverHighlight selector=".tab-strip-item" />
        {tabs.map((tab, i) => {
          const active = tab.id === activeId;
          return (
            <div
              key={tab.id}
              data-id={tab.id}
              role="tab"
              aria-selected={active}
              aria-label={tab.label}
              tabIndex={0}
              title={tab.title ?? tab.label}
              onPointerDown={(e) => beginDrag(e, i)}
              onMouseDown={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  tab.onClose?.();
                }
              }}
              onClick={(e) => {
                reveal(e.currentTarget, true);
                tab.onSelect();
              }}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget || isImeComposing(e)) return;
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  tab.onSelect();
                }
                if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                  e.preventDefault();
                  const next = (i + (e.key === "ArrowLeft" ? -1 : 1) + tabs.length) % tabs.length;
                  trackRef.current?.querySelectorAll<HTMLElement>(":scope > [role='tab']")[next]?.focus();
                  tabs[next].onSelect();
                }
              }}
              className={`tab-strip-item group flex shrink-0 cursor-pointer select-none items-center gap-1.5 rounded-[8px] px-2.5 py-1 text-ui-sm ${
                active
                  ? files
                    ? "bg-blue-soft/80 font-medium text-ink-strong shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--blue)_65%,transparent)]"
                    : "bg-active font-medium text-ink-strong"
                  : "text-muted hover:text-ink"
              }`}
            >
              {tab.icon}
              <span className={`${files ? "max-w-[200px] truncate" : "max-w-[150px] truncate"}${tab.labelClassName ? ` ${tab.labelClassName}` : ""}`}>
                {tab.label}
              </span>
              {tab.secondaryLabel && (
                <span className="max-w-[110px] truncate text-ui-xs font-normal text-subtle">
                  {tab.secondaryLabel}
                </span>
              )}
              {tab.status}
              {closeButton(tab, active)}
            </div>
          );
        })}
      </div>
      {overflow && (
        <button
          ref={buttonRef}
          type="button"
          aria-expanded={!!anchor}
          aria-haspopup="menu"
          aria-label={msg("显示隐藏的标签页")}
          title={msg("显示隐藏的标签页")}
          onClick={(e) => setAnchor(anchor ? null : e.currentTarget.getBoundingClientRect())}
          className={`flex size-6 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-hover hover:text-ink ${
            anchor ? "bg-hover text-ink" : "text-muted"
          }`}
        >
          <IconChevronDown size={14} className={`transition-transform duration-150 ${anchor ? "rotate-180" : ""}`} />
        </button>
      )}
      {anchor &&
        overflow &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label={msg("隐藏的标签页")}
            style={{
              right: Math.max(8, window.innerWidth - anchor.right),
              top: anchor.bottom + 5,
              maxHeight: Math.max(120, window.innerHeight - anchor.bottom - 14),
            }}
            className="popover-panel fixed z-50 w-max min-w-52 max-w-[min(24rem,95vw)] overflow-y-auto p-1"
            onDoubleClick={(e) => e.stopPropagation()}
          >
            {hiddenTabs.map((tab) => {
              const isActive = tab.id === activeId;
              return (
                <div
                  key={tab.id}
                  className={`group flex items-center gap-1.5 rounded-[7px] pr-1.5 transition-colors ${
                    isActive ? "bg-blue-soft/85" : "hover:bg-blue-soft/60 focus-within:bg-blue-soft/60"
                  }`}
                >
                  <button
                    role="menuitem"
                    type="button"
                    title={tab.title ?? tab.label}
                    onClick={() => {
                      setAnchor(null);
                      const el = trackRef.current?.querySelectorAll<HTMLElement>(":scope > [role='tab']")[tabs.indexOf(tab)];
                      if (el) reveal(el, true);
                      tab.onSelect();
                    }}
                    className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left text-ui-sm text-ink"
                  >
                    {tab.icon}
                    <span className={`truncate ${isActive ? "font-medium" : ""} ${tab.labelClassName ? tab.labelClassName : isActive ? "text-ink-strong" : ""}`}>
                      {tab.label}
                    </span>
                    {tab.secondaryLabel && (
                      <span className="truncate text-ui-xs text-subtle">{tab.secondaryLabel}</span>
                    )}
                    {tab.status}
                  </button>
                  {closeButton(tab, true)}
                </div>
              );
            })}
          </div>,
          document.body,
        )}
    </div>
  );
}
