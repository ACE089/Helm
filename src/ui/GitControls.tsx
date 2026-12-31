import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { MenuPresence } from "./MenuPresence";
import { HoverHighlight, isNearbyFrame, placeHighlight, rowFrame } from "./SelectionMotion";
import { useAnchorScroll } from "./use-anchor-scroll";
import { remoteShortName } from "../git/branch-actions";
import { msg } from "../locale";
import { isImeComposing, useImeGuard } from "./ime";
import { IconCheck, IconSearch, IconX } from "./Icons";
import "./git-dialogs.css";

export function displayRef(full: string): string {
  return full.replace(/^refs\/(heads|remotes)\//, "");
}

// ---------------------------------------------------------------------------
// Modal shell: centered portal, focus containment + restore, dismissible unless busy.
// ---------------------------------------------------------------------------

export interface GitModalProps {
  title: string;
  titleExtra?: ReactNode;
  icon?: ReactNode;
  width: number;
  className?: string;
  bodyClassName?: string;
  headerExtra?: ReactNode;
  busy?: boolean;
  onClose: () => void;
  /** Optional Escape interceptor; return true to consume Escape without closing the modal. */
  onEscape?: () => boolean;
  /** Safe-Enter default action; only fires when focus is on the panel itself. */
  onConfirm?: () => void;
  footer?: ReactNode;
  children: ReactNode;
}

export function GitModal({
  title,
  titleExtra,
  icon,
  width,
  className,
  bodyClassName,
  headerExtra,
  busy,
  onClose,
  onEscape,
  onConfirm,
  footer,
  children,
}: GitModalProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    restoreRef.current = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;
    const field = panel?.querySelector<HTMLElement>("[data-autofocus]") ?? panel;
    field?.focus();
    return () => {
      restoreRef.current?.focus?.();
      restoreRef.current = null;
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (isImeComposing(event)) return;
      // A floating .git-menu, context menu, or child modal overlay owns Escape while open.
      if (document.querySelector(".git-menu:not([inert]), [data-app-context-menu], [data-modal-overlay='true']")) {
        return;
      }
      // Allow an opt-in search input to consume the first Escape to clear its query.
      if (
        event.target instanceof HTMLInputElement &&
        event.target.dataset.escapeClears === "true" &&
        event.target.value !== ""
      ) {
        return;
      }
      event.stopPropagation();
      if (onEscape?.()) return;
      if (!busy) onClose();
    };
    const onFocusIn = (event: FocusEvent) => {
      const panel = panelRef.current;
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      // Focus inside a child anchored menu or overlay (portaled outside the panel) is fine.
      if (target.closest(".git-menu:not([inert]), [data-app-context-menu], [data-modal-overlay='true']")) return;
      if (panel && !panel.contains(target)) {
        const first = panel.querySelector<HTMLElement>(
          'input:not(:disabled), textarea:not(:disabled), button:not(:disabled), [tabindex]:not([tabindex="-1"])',
        ) ?? panel;
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("focusin", onFocusIn);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("focusin", onFocusIn);
    };
  }, [busy, onClose, onEscape]);

  return createPortal(
    <div
      className="git-modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={className ? `git-modal ${className}` : "git-modal"}
        style={{ width: `min(${width}px, calc(100vw - 32px))` }}
        tabIndex={-1}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (
            event.target === event.currentTarget &&
            event.key === "Enter" &&
            !event.repeat &&
            !isImeComposing(event) &&
            !document.querySelector(".git-menu:not([inert])")
          ) {
            event.preventDefault();
            onConfirm?.();
          }
        }}
      >
        <div className="git-modal-head">
          {icon}
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className="git-modal-title min-w-0 truncate">{title}</span>
            {titleExtra}
          </div>
          {headerExtra}
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            aria-label={msg("关闭")}
            title={msg("关闭")}
            className="git-modal-close"
          >
            <IconX size={14} />
          </button>
        </div>
        <div className={bodyClassName ? `git-modal-body ${bodyClassName}` : "git-modal-body"}>{children}</div>
        {footer && <div className="git-modal-foot">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------------------
// Anchored fixed-position menu with viewport flipping.
// ---------------------------------------------------------------------------

export interface AnchoredMenuProps {
  anchor: HTMLButtonElement | null;
  width?: number;
  onClose: () => void;
  children: ReactNode;
  ariaLabel?: string;
}

export function menuPlacement(rect: Pick<DOMRect, "left" | "top" | "bottom">, width: number, vw: number, vh: number) {
  const margin = 8;
  const gap = 4;
  const above = rect.top - gap - margin;
  const below = vh - rect.bottom - gap - margin;
  const openUp = below < 380 && above > below;
  const menuWidth = Math.min(width, vw - 2 * margin);
  return {
    width: menuWidth,
    left: Math.max(margin, Math.min(rect.left, vw - margin - menuWidth)),
    maxHeight: Math.min(380, openUp ? above : below),
    ...(openUp ? { bottom: vh - rect.top + gap } : { top: rect.bottom + gap }),
  };
}

export function AnchoredMenu({ anchor, width = 312, onClose, children, ariaLabel }: AnchoredMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{
    anchor: HTMLButtonElement;
    placement: "top" | "bottom";
    style: ReturnType<typeof menuPlacement>;
  } | null>(null);
  useAnchorScroll(anchor, onClose);

  // Anchor one edge so filtering the results never flips the menu mid-search.
  useLayoutEffect(() => {
    if (!anchor) {
      setPosition(null);
      return;
    }
    const compute = () => {
      const style = menuPlacement(anchor.getBoundingClientRect(), width, window.innerWidth, window.innerHeight);
      setPosition({ anchor, style, placement: "bottom" in style ? "top" : "bottom" });
    };
    compute();
    const observer = new ResizeObserver(compute);
    observer.observe(anchor.closest(".git-modal") ?? anchor);
    window.addEventListener("resize", compute);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", compute);
    };
  }, [anchor, width]);

  const pos = anchor && position?.anchor === anchor ? position : null;

  // A fast reopen can reuse an exiting input, so autoFocus alone is insufficient.
  const menuVisible = pos !== null;
  useLayoutEffect(() => {
    if (!anchor || !menuVisible) return;
    const el = ref.current;
    if (!el || el.contains(document.activeElement)) return;
    const field = el.querySelector<HTMLElement>(".git-menu-search input, [role=option]:not(:disabled)");
    field?.focus({ preventScroll: true });
  }, [anchor, menuVisible]);

  useLayoutEffect(() => {
    if (!anchor) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (isImeComposing(event)) return;
        if (document.querySelector("[data-app-context-menu]")) return;
        event.stopPropagation();
        anchor.focus({ preventScroll: true });
        onClose();
      }
    };
    const onDown = (event: globalThis.MouseEvent) => {
      if (
        ref.current &&
        event.target instanceof Node &&
        !anchor.contains(event.target) &&
        !ref.current.contains(event.target) &&
        !(event.target instanceof Element && event.target.closest("[data-app-context-menu]"))
      ) {
        onClose();
      }
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onDown, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onDown, true);
    };
  }, [anchor, onClose]);

  return (
    <MenuPresence portal>
      {anchor && pos ? (
        <div
          ref={ref}
          role="menu"
          aria-label={ariaLabel}
          className="git-menu"
          data-placement={pos.placement}
          style={pos.style}
          onKeyDown={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
        >
          {children}
        </div>
      ) : null}
    </MenuPresence>
  );
}

// ---------------------------------------------------------------------------
// Searchable grouped option list: recessed search, icon gutter tick,
// trailing annotation, arrow-key navigation with IME guard.
// ---------------------------------------------------------------------------

export interface RefOption {
  key: string;
  label: string;
  group?: string;
  trailing?: string;
  disabled?: boolean;
  tick?: boolean;
}

export interface RefListProps {
  options: RefOption[];
  activeIndex: number;
  onPick: (option: RefOption) => void;
  onHover?: (index: number) => void;
  emptyHint?: string;
}

export function RefOptionList({ options, activeIndex, onPick, onHover, emptyHint }: RefListProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const highlightRef = useRef<HTMLSpanElement>(null);
  const previous = useRef<{ frame: ReturnType<typeof rowFrame>; firstKey?: string; count: number } | null>(null);
  const hovered = useRef<number | null>(null);
  const firstKey = options[0]?.key;
  const activeKey = options[activeIndex]?.key;
  const count = options.length;
  useLayoutEffect(() => {
    // Moving across a partially visible row should never pull the list under the pointer.
    const fromPointer = hovered.current === activeIndex;
    hovered.current = null;
    const list = listRef.current;
    const layer = highlightRef.current;
    const active = list?.querySelector<HTMLElement>(`[data-ref-index="${activeIndex}"]`);
    if (!list || !layer || !active) {
      previous.current = null;
      return;
    }
    if (!fromPointer) {
      if (activeIndex === 0) list.scrollTop = 0;
      else active.scrollIntoView({ block: "nearest" });
    }

    const sync = (allowSlide: boolean) => {
      const frame = rowFrame(list, active);
      const last = previous.current;
      const before = last?.frame;
      const sameList = last && last.firstKey === firstKey && last.count === count;
      if (sameList && before && frame.x === before.x && frame.y === before.y &&
        frame.width === before.width && frame.height === before.height) return;
      placeHighlight(layer, frame, Boolean(allowSlide && sameList && isNearbyFrame(last.frame, frame)));
      previous.current = { frame, firstKey, count };
    };
    sync(true);
    const observer = new ResizeObserver(() => sync(false));
    observer.observe(list);
    observer.observe(active);
    return () => observer.disconnect();
  }, [activeIndex, activeKey, firstKey, count]);

  const optionIndex = (target: EventTarget) => {
    const button = (target as Element).closest<HTMLButtonElement>("button[data-ref-index]");
    return button && !button.disabled ? Number(button.dataset.refIndex) : -1;
  };
  return (
    <div
      ref={listRef}
      className="git-menu-list"
      role="listbox"
      onMouseMove={onHover && (event => {
        const index = optionIndex(event.target);
        if (index < 0 || index === activeIndex) return;
        hovered.current = index;
        onHover(index);
      })}
      onClick={event => {
        const option = options[optionIndex(event.target)];
        if (option) onPick(option);
      }}
    >
      {!onHover && activeIndex < 0 ? <HoverHighlight selector=".git-menu-item" /> : (
        <span ref={highlightRef} className="hover-highlight" hidden={activeKey === undefined} data-visible="" aria-hidden="true" />
      )}
      {options.length === 0 && (
        <div className="px-2.5 py-4 text-center text-ui-xs text-muted">
          {emptyHint ?? msg("没有匹配项")}
        </div>
      )}
      <RefOptionRows options={options} />
    </div>
  );
}

// The active row moves on every pointer crossing. Keep the potentially large
// ref list stable and handle activation on its parent, including keyboard clicks.
const RefOptionRows = memo(function RefOptionRows({ options }: { options: RefOption[] }) {
  return options.map((option, index) => (
    <div key={option.key}>
      {option.group && option.group !== options[index - 1]?.group && (
        <div className="git-menu-caption">{option.group}</div>
      )}
      <button
        type="button"
        role="option"
        aria-selected={option.tick === true}
        disabled={option.disabled}
        data-ref-index={index}
        title={option.label}
        className="git-menu-item"
      >
        <span className="git-menu-tick">{option.tick && <IconCheck size={11} />}</span>
        <span className="git-menu-label font-mono">{option.label}</span>
        {option.trailing && <span className="git-menu-trail">{option.trailing}</span>}
      </button>
    </div>
  ));
});

export function filterRefOptions<T extends RefOption>(options: T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return options;
  // Keep groups intact. Exact matches win, with remote first for ties.
  const fullRef = q.startsWith("refs/");
  const exact = (option: T) => option.label.toLowerCase() === q ||
    remoteShortName(option.key).toLowerCase() === q || (fullRef && option.key.toLowerCase() === q);
  const groups = new Map<string | undefined, T[]>();
  for (const option of options) {
    if (!option.label.toLowerCase().includes(q) && !(fullRef && option.key.toLowerCase().startsWith(q))) continue;
    const group = groups.get(option.group);
    if (group) group.push(option);
    else groups.set(option.group, [option]);
  }
  const ranked = [...groups.values()].map((group) =>
    group.sort((a, b) => Number(exact(b)) - Number(exact(a))),
  );
  return ranked.sort((a, b) => Number(exact(b[0])) - Number(exact(a[0]))).flat();
}

export function useRefFilter<T extends RefOption>(options: T[], query: string): T[] {
  return useMemo(() => filterRefOptions(options, query), [options, query]);
}

export function useOptionKeys(
  options: RefOption[],
  onPick: (option: RefOption) => void,
  extra?: { onNewName?: (name: string) => void; allowNew?: boolean },
) {
  const [activeIndex, setActiveIndex] = useState(0);
  const firstKey = options[0]?.key ?? "";
  useEffect(() => setActiveIndex(0), [options.length, firstKey]);
  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      if (isImeComposing(event)) return;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        if (options.length === 0) return;
        setActiveIndex((i) => Math.min(options.length - 1, i + 1));
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        setActiveIndex((i) => Math.max(extra?.allowNew ? -1 : 0, i - 1));
      } else if (event.key === "Enter" && !event.repeat) {
        event.preventDefault();
        const option = options[Math.min(Math.max(activeIndex, 0), options.length - 1)];
        if (extra?.allowNew && (activeIndex === -1 || !option)) {
          extra.onNewName?.(event.currentTarget.value.trim());
          return;
        }
        if (option && !option.disabled) onPick(option);
      }
    },
    [options, activeIndex, onPick, extra],
  );
  return { activeIndex, setActiveIndex, onKeyDown };
}

export function MenuSearch({
  value,
  onChange,
  onKeyDown,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  placeholder?: string;
}) {
  const ime = useImeGuard();
  return (
    <div className="git-menu-search">
      <IconSearch size={12} className="shrink-0 text-subtle" />
      <input
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        autoFocus
        value={value}
        placeholder={placeholder ?? msg("搜索分支…")}
        onChange={(event) => onChange(event.target.value)}
        onCompositionStart={ime.onCompositionStart}
        onCompositionEnd={ime.onCompositionEnd}
        onKeyDown={(event) => {
          if (ime.isImeEvent(event)) return;
          onKeyDown?.(event);
        }}
      />
    </div>
  );
}
