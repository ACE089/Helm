import {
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
import { msg } from "../locale";
import { isImeComposing, useImeGuard } from "./ime";
import { IconCheck, IconSearch, IconX } from "./Icons";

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
      // A floating .git-menu owns Escape while it is open.
      if (document.querySelector(".git-menu")) return;
      // Allow an opt-in search input to consume the first Escape to clear its query.
      if (
        event.target instanceof HTMLInputElement &&
        event.target.dataset.escapeClears === "true" &&
        event.target.value !== ""
      ) {
        return;
      }
      event.stopPropagation();
      if (!busy) onClose();
    };
    const onFocusIn = (event: FocusEvent) => {
      const panel = panelRef.current;
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      // Focus inside a child anchored menu (portaled outside the panel) is fine.
      if (target.closest(".git-menu")) return;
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
  }, [busy, onClose]);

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
            !document.querySelector(".git-menu")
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
  anchor: DOMRect;
  width?: number;
  onClose: () => void;
  children: ReactNode;
  ariaLabel?: string;
}

export function AnchoredMenu({ anchor, width = 312, onClose, children, ariaLabel }: AnchoredMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; width: number } | null>(null);
  const clampedWidth = Math.min(width, Math.max(160, window.innerWidth - 16));

  const compute = useCallback(() => {
    const el = ref.current;
    const height = el?.offsetHeight ?? 320;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = anchor.left;
    if (left + clampedWidth > vw - 8) left = Math.max(8, vw - clampedWidth - 8);
    let top = anchor.bottom + 4;
    if (top + height > vh - 8) top = Math.max(8, anchor.top - height - 4);
    if (top < 8) top = Math.max(8, vh - height - 8);
    setPos({ left, top, width: clampedWidth });
  }, [anchor, clampedWidth]);

  // Reposition on mount, on anchor/size changes, and while async content grows.
  useLayoutEffect(() => {
    compute();
    const el = ref.current;
    const observer = el ? new ResizeObserver(compute) : null;
    if (el && observer) observer.observe(el);
    window.addEventListener("resize", compute);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", compute);
    };
  }, [compute]);

  // `autoFocus` on inputs inside the menu fires while `visibility: hidden` (before `pos` is ready)
  // and is ignored by browsers; focus the search input once the menu becomes visible.
  const menuVisible = pos !== null;
  useEffect(() => {
    if (!menuVisible) return;
    const el = ref.current;
    if (!el || el.contains(document.activeElement)) return;
    el.querySelector<HTMLInputElement>(".git-menu-search input")?.focus();
  }, [menuVisible]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (isImeComposing(event)) return;
        event.stopPropagation();
        onClose();
      }
    };
    const onDown = (event: globalThis.MouseEvent) => {
      if (ref.current && event.target instanceof Node && !ref.current.contains(event.target)) {
        onClose();
      }
    };
    const onScroll = (event: Event) => {
      // Scrolling inside the menu list is fine; anything else dismisses it.
      if (ref.current && event.target instanceof Node && ref.current.contains(event.target)) {
        return;
      }
      onClose();
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("scroll", onScroll, true);
    };
  }, [onClose]);

  return createPortal(
    <div
      ref={ref}
      role="menu"
      aria-label={ariaLabel}
      className="git-menu"
      style={{
        width: pos?.width ?? clampedWidth,
        maxHeight: Math.min(380, window.innerHeight - 16),
        left: pos?.left ?? -9999,
        top: pos?.top ?? -9999,
        visibility: pos ? "visible" : "hidden",
      }}
      onKeyDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
    >
      {children}
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------------------
// Searchable grouped option list: recessed search, icon gutter tick,
// trailing annotation, arrow-key navigation with IME guard, bounded results.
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

  useEffect(() => {
    const active = listRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    active?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  let lastGroup: string | undefined;
  const groups: { group?: string; option: RefOption; index: number }[] = [];
  options.forEach((option, index) => {
    groups.push({ group: option.group === lastGroup ? undefined : option.group, option, index });
    lastGroup = option.group;
  });
  return (
    <div ref={listRef} className="git-menu-list" role="listbox">
      {options.length === 0 && (
        <div className="px-2.5 py-4 text-center text-ui-xs text-muted">
          {emptyHint ?? msg("没有匹配项")}
        </div>
      )}
      {groups.map(({ group, option, index }) => (
        <div key={option.key}>
          {group && <div className="git-menu-caption">{group}</div>}
          <button
            type="button"
            role="option"
            aria-selected={option.tick === true}
            disabled={option.disabled}
            data-active={index === activeIndex}
            onMouseEnter={() => onHover?.(index)}
            onClick={() => onPick(option)}
            title={option.label}
            className="git-menu-item"
          >
            <span className="git-menu-tick">{option.tick && <IconCheck size={11} />}</span>
            <span className="git-menu-label font-mono">{option.label}</span>
            {option.trailing && <span className="git-menu-trail">{option.trailing}</span>}
          </button>
        </div>
      ))}
    </div>
  );
}

const MAX_FILTERED = 60;

function fuzzyMatch(query: string, label: string): boolean {
  const q = query.toLowerCase();
  const l = label.toLowerCase();
  if (l.includes(q)) return true;
  let qi = 0;
  for (let i = 0; i < l.length && qi < q.length; i++) {
    if (l[i] === q[qi]) qi += 1;
  }
  return qi === q.length;
}

export function filterRefOptions<T extends RefOption>(
  options: T[],
  query: string,
  isExact?: (option: T, lowerQuery: string) => boolean,
): T[] {
  const q = query.trim();
  if (!q) return options.slice(0, MAX_FILTERED);
  const lq = q.toLowerCase();
  const matched = options.filter((o) => fuzzyMatch(q, o.label));
  const exact = isExact ?? ((o: T, lower: string) => o.label.toLowerCase() === lower);
  // Exact matches float to the top so Enter picks them first.
  matched.sort((a, b) => Number(exact(b, lq)) - Number(exact(a, lq)));
  return matched.slice(0, MAX_FILTERED);
}

export function useRefFilter<T extends RefOption>(
  options: T[],
  query: string,
  isExact?: (option: T, lowerQuery: string) => boolean,
): T[] {
  return useMemo(() => filterRefOptions(options, query, isExact), [options, query, isExact]);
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
