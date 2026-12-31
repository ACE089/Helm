import { MenuPresence } from "./MenuPresence";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useApp, type TabState } from "../app-store";
import { formatTokens } from "../format";
import { isAcp } from "../harness";
import { msg, useUiLanguage } from "../locale";
import { activeProviderProfile } from "../provider/model-catalog";
import { CONTEXT_FONT_STYLE, ContextMeter, MiniContextRing, TokenSpeedPill, buildContextMeterModel } from "./ContextMeter";
import { isImeComposing } from "./ime";

export interface PopoverRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width?: number;
  height?: number;
}

export interface ContextUsagePopoverLayout {
  left: number;
  width: number;
  bottom?: number;
  top?: number;
  maxHeight: number;
  compact: boolean;
}

const POPOVER_PREFERRED_WIDTH = 320;
const POPOVER_MIN_WIDTH = 244;
const POPOVER_VIEWPORT_MARGIN = 12;
const POPOVER_CONTAINER_MARGIN = 12;
const POPOVER_GAP = 8;
const POPOVER_COMPACT_BREAKPOINT = 290;
const NARROW_PANE_PCT_BREAKPOINT = 460;

const FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "a[href]",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

/**
 * Compute viewport-clamped fixed coordinates for ContextUsagePopover so it never clips
 * inside narrow chat panes or overflows the window bounds.
 */
export function computeContextUsagePopoverLayout(
  anchorRect: PopoverRect,
  viewport: { width: number; height: number },
  containerRect?: PopoverRect | null,
): ContextUsagePopoverLayout {
  const viewportMaxWidth = Math.max(160, viewport.width - POPOVER_VIEWPORT_MARGIN * 2);
  let width: number;
  let containerInnerWidth = 0;

  if (containerRect) {
    const containerWidth = Math.max(0, containerRect.right - containerRect.left);
    containerInnerWidth = Math.max(0, containerWidth - POPOVER_CONTAINER_MARGIN * 2);
    width = Math.round(
      Math.min(
        POPOVER_PREFERRED_WIDTH,
        viewportMaxWidth,
        Math.max(POPOVER_MIN_WIDTH, containerInnerWidth),
      ),
    );
  } else {
    width = Math.round(Math.min(POPOVER_PREFERRED_WIDTH, viewportMaxWidth));
  }

  const preferredLeft = anchorRect.right - width;
  const vpMin = POPOVER_VIEWPORT_MARGIN;
  const vpMax = Math.max(vpMin, viewport.width - POPOVER_VIEWPORT_MARGIN - width);

  let left: number;
  if (containerRect) {
    if (containerInnerWidth >= width) {
      const cMin = containerRect.left + POPOVER_CONTAINER_MARGIN;
      const cMax = containerRect.right - POPOVER_CONTAINER_MARGIN - width;
      left = Math.min(Math.max(cMin, preferredLeft), cMax);
    } else {
      left = (containerRect.left + containerRect.right - width) / 2;
    }
    left = Math.min(Math.max(vpMin, left), vpMax);
  } else {
    left = Math.min(Math.max(vpMin, preferredLeft), vpMax);
  }
  left = Math.round(left);

  const availableAbove = Math.floor(anchorRect.top - POPOVER_GAP - POPOVER_VIEWPORT_MARGIN);
  const availableBelow = Math.floor(
    viewport.height - anchorRect.bottom - POPOVER_GAP - POPOVER_VIEWPORT_MARGIN,
  );

  const vertical: { bottom?: number; top?: number; maxHeight: number } =
    availableAbove >= 180 || availableAbove >= availableBelow
      ? {
          bottom: Math.round(viewport.height - anchorRect.top + POPOVER_GAP),
          maxHeight: Math.max(140, availableAbove),
        }
      : {
          top: Math.round(anchorRect.bottom + POPOVER_GAP),
          maxHeight: Math.max(140, availableBelow),
        };

  return { left, width, ...vertical, compact: width < POPOVER_COMPACT_BREAKPOINT };
}

/**
 * Determine the next focus index when cycling Tab / Shift+Tab inside a portaled dialog.
 * Returns null when focus should follow normal browser behavior.
 */
export function resolvePortalTabTargetIndex(params: {
  count: number;
  currentIndex: number;
  shiftKey: boolean;
}): number | null {
  const { count, currentIndex, shiftKey } = params;
  if (count <= 0) return null;
  if (currentIndex < 0) return shiftKey ? count - 1 : 0;
  if (shiftKey && currentIndex === 0) return count - 1;
  if (!shiftKey && currentIndex === count - 1) return 0;
  return null;
}

export function ContextUsageTrigger({
  tab,
  open,
  canCompact,
  onToggle,
  onClose,
  onCompact,
}: {
  tab: TabState;
  open: boolean;
  canCompact: boolean;
  onToggle: () => void;
  onClose: () => void;
  onCompact: () => void;
}) {
  const provider = useApp((state) => state.provider);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const focusedForOpenRef = useRef(false);
  const dialogId = useId();
  const [layout, setLayout] = useState<ContextUsagePopoverLayout | null>(null);
  const [narrowPane, setNarrowPane] = useState(false);
  const [lockedId, setLockedId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);

  const activeProfile = activeProviderProfile(provider);
  const model = buildContextMeterModel({
    contextUsage: tab.chat.contextUsage,
    isAcp: isAcp(tab.harness),
    profileContextWindow: activeProfile?.contextWindow,
    profileAutoCompactWindow: activeProfile?.autoCompactWindow,
    acpAutoCompactOverride: tab.chat.acp?.autoCompactOverride,
  });
  const hasKnownMeter = model.hasReport && model.contextLimit != null && model.pctValue != null;

  useEffect(() => {
    setLockedId(null);
    setHoveredId(null);
    setFocusedId(null);
  }, [open, tab.id, tab.harness]);

  // Hide the inline percentage in narrow split panes so the model picker is never squeezed.
  useLayoutEffect(() => {
    if (!hasKnownMeter) {
      setNarrowPane(false);
      return;
    }
    const containerEl = rootRef.current?.closest<HTMLElement>(".helm-sheet") ?? null;
    if (!containerEl) return;
    const sync = () => setNarrowPane(containerEl.getBoundingClientRect().width < NARROW_PANE_PCT_BREAKPOINT);
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(sync);
    observer.observe(containerEl);
    return () => observer.disconnect();
  }, [hasKnownMeter]);

  useLayoutEffect(() => {
    if (!open) {
      setLayout(null);
      return;
    }

    const updatePosition = () => {
      const anchorEl = rootRef.current;
      const rect = anchorEl?.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        setLayout(null);
        return;
      }
      const containerEl = anchorEl?.closest<HTMLElement>(".helm-sheet") ?? null;
      setLayout(
        computeContextUsagePopoverLayout(
          rect,
          { width: window.innerWidth, height: window.innerHeight },
          containerEl?.getBoundingClientRect() ?? null,
        ),
      );
    };

    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);

    const anchorEl = rootRef.current;
    const containerEl = anchorEl?.closest<HTMLElement>(".helm-sheet") ?? null;
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(updatePosition) : null;
    if (observer) {
      if (anchorEl) observer.observe(anchorEl);
      if (containerEl) observer.observe(containerEl);
    }

    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
      observer?.disconnect();
    };
  }, [open]);

  const isBrowser = typeof document !== "undefined";
  const shouldRenderPanel = open && (!isBrowser || layout !== null);

  useEffect(() => {
    if (!open) {
      focusedForOpenRef.current = false;
      return;
    }
    if (!shouldRenderPanel || focusedForOpenRef.current) return;
    const dialog = popoverRef.current;
    if (!dialog) return;
    focusedForOpenRef.current = true;
    if (!dialog.contains(document.activeElement)) {
      dialog.focus({ preventScroll: true });
    }
  }, [open, shouldRenderPanel]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!rootRef.current?.contains(target) && !popoverRef.current?.contains(target)) {
        onClose();
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        triggerRef.current?.focus({ preventScroll: true });
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const dialog = popoverRef.current;
      if (!dialog) return;
      const activeEl = document.activeElement as HTMLElement | null;
      const inside = activeEl != null && dialog.contains(activeEl);
      if (!inside && activeEl !== triggerRef.current) return;

      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        (el) => el.getClientRects().length > 0,
      );
      if (focusable.length === 0) {
        event.preventDefault();
        dialog.focus({ preventScroll: true });
        return;
      }
      const currentIndex = activeEl && inside && activeEl !== dialog ? focusable.indexOf(activeEl) : -1;
      const nextIndex = resolvePortalTabTargetIndex({
        count: focusable.length,
        currentIndex,
        shiftKey: event.shiftKey,
      });
      if (nextIndex !== null) {
        event.preventDefault();
        focusable[nextIndex].focus({ preventScroll: true });
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);

  const details = msg("上下文窗口详情");
  const isZh = useUiLanguage() === "zh-CN";
  const sessionUsage = tab.chat.sessionUsage;
  const totalSessionTokens =
    sessionUsage.inputTokens + sessionUsage.cacheTokens + sessionUsage.outputTokens;
  const compact = layout?.compact ?? false;
  const showTriggerPct = hasKnownMeter && !narrowPane;
  const pctTone = model.isOverLimit
    ? "text-danger"
    : model.contextLimit != null && model.usedTokens / model.contextLimit > 0.9
      ? "text-danger"
      : model.contextLimit != null && model.usedTokens / model.contextLimit > 0.75
        ? "text-warn"
        : "text-muted";

  const triggerTitle =
    model.hasReport && model.usedTokens > 0
      ? model.contextLimit != null && model.pctValue != null
        ? model.isOverLimit
          ? msg("上下文窗口：超出上限 {over} tokens（{used} / {limit}）", {
              over: formatTokens(model.overTokens),
              used: formatTokens(model.usedTokens),
              limit: formatTokens(model.contextLimit),
            })
          : msg("上下文窗口：{pct}% ({used} / {limit}) · 点击查看上下文窗口详情", {
              pct: model.pctValue,
              used: formatTokens(model.usedTokens),
              limit: formatTokens(model.contextLimit),
            })
        : msg("上下文窗口：{used} tokens（上限未报告）", {
            used: formatTokens(model.usedTokens),
          })
      : details;

  const panel = shouldRenderPanel ? (
    <div
      id={dialogId}
      ref={popoverRef}
      data-placement={layout?.top !== undefined ? "bottom" : "top"}
      role="dialog"
      aria-modal="false"
      aria-label={details}
      tabIndex={-1}
      style={{
        ...CONTEXT_FONT_STYLE,
        borderRadius: "22px",
        ...(isBrowser && layout
          ? {
              position: "fixed",
              left: `${layout.left}px`,
              width: `${layout.width}px`,
              maxHeight: `${layout.maxHeight}px`,
              zIndex: 60,
              ...(layout.top !== undefined
                ? { top: `${layout.top}px` }
                : { bottom: `${layout.bottom}px` }),
            }
          : {}),
      }}
      className={
        isBrowser
          ? 'popover-panel overflow-y-auto p-0 outline-none [[data-theme="dark"]_&]:bg-[#19191b]'
          : 'popover-panel absolute bottom-full right-0 z-30 mb-2 w-[min(320px,calc(100vw-24px))] overflow-y-auto p-0 outline-none [[data-theme="dark"]_&]:bg-[#19191b]'
      }
    >
      {!model.hasReport ? (
        <div className={compact ? "p-3" : "px-3.5 py-3.5"}>
          <div className="flex items-center justify-between gap-2">
            <span
              className={`min-w-0 truncate leading-[22px] text-ink ${
                isZh
                  ? "text-[15.5px] font-medium tracking-[0.065em]"
                  : "text-[15px] font-semibold tracking-[-0.02em]"
              }`}
            >
              {msg("上下文窗口")}
            </span>
            {canCompact && (
              <button
                type="button"
                onClick={onCompact}
                className="shrink-0 whitespace-nowrap rounded-[7px] px-1.5 py-0.5 text-[11.5px] font-medium text-blue transition-colors hover:bg-blue-soft"
              >
                {msg("压缩上下文")}
              </button>
            )}
          </div>
          <p className="mt-1.5 text-[12px] leading-[18px] text-muted">
            {msg("当前运行环境尚未报告上下文用量")}
          </p>
          {tab.chat.tokenSpeed && (
            <div className="mt-2">
              <TokenSpeedPill speed={tab.chat.tokenSpeed} />
            </div>
          )}
        </div>
      ) : (
        <ContextMeter
          model={model}
          tokenSpeed={tab.chat.tokenSpeed}
          compact={compact}
          canCompact={canCompact}
          onCompact={onCompact}
          lockedId={lockedId}
          hoveredId={hoveredId}
          focusedId={focusedId}
          onLockToggle={(id) => setLockedId((prev) => (prev === id ? null : id))}
          onHoverChange={setHoveredId}
          onFocusChange={setFocusedId}
        />
      )}

      {sessionUsage.turns > 0 && (
        <div
          className={`flex items-center justify-between gap-2 text-[11.5px] text-subtle ${
            model.hasReport
              ? compact ? "px-3 pt-0.5 pb-2.5" : "px-3.5 pt-0.5 pb-2.5"
              : compact ? "px-3 pb-2.5" : "px-3.5 pb-3"
          }`}
        >
          <span className="min-w-0 truncate">
            {msg("本会话累计 · {turns} 轮", { turns: sessionUsage.turns })}
          </span>
          <span className="shrink-0 font-medium tabular-nums">
            {sessionUsage.totalCostUsd > 0
              ? `$${sessionUsage.totalCostUsd.toFixed(4)}`
              : msg("{tokens} tok", { tokens: formatTokens(totalSessionTokens) })}
          </span>
        </div>
      )}
    </div>
  ) : null;

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        ref={triggerRef}
        type="button"
        onClick={onToggle}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? dialogId : undefined}
        title={triggerTitle}
        aria-label={details}
        className={`flex h-7 items-center justify-center rounded-full transition-colors ${
          showTriggerPct ? "gap-1 px-2" : "w-7"
        } ${open ? "bg-active text-ink" : "text-muted hover:bg-hover hover:text-ink"}`}
      >
        {hasKnownMeter ? (
          <>
            <MiniContextRing model={model} />
            {showTriggerPct && (
              <span
                style={CONTEXT_FONT_STYLE}
                className={`hidden text-[12px] font-medium leading-none tracking-[-0.01em] tabular-nums sm:inline ${open ? "text-ink" : pctTone}`}
              >
                {model.pctValue}%
              </span>
            )}
          </>
        ) : (
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="8" cy="8" r="5.5" fill="none" stroke="var(--line-strong)" strokeWidth="2" />
          </svg>
        )}
      </button>

      <MenuPresence portal>{panel}</MenuPresence>
    </div>
  );
}
