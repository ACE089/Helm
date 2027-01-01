import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

export const RAIL_TOOLTIP_ENTER_DELAY_MS = 380;
export const RAIL_TOOLTIP_WARM_DELAY_MS = 90;
export const RAIL_TOOLTIP_WARM_WINDOW_MS = 260;
const RAIL_TOOLTIP_GAP_PX = 10;
const VIEWPORT_EDGE_MARGIN_PX = 20;

let activeTooltipClose: (() => void) | null = null;
let lastTooltipClosedAt = 0;

export function resetRailTooltipWarmState(): void {
  activeTooltipClose = null;
  lastTooltipClosedAt = 0;
}

export function resolveRailTooltipDelay(now: number): number {
  if (activeTooltipClose || now - lastTooltipClosedAt <= RAIL_TOOLTIP_WARM_WINDOW_MS) {
    return RAIL_TOOLTIP_WARM_DELAY_MS;
  }
  return RAIL_TOOLTIP_ENTER_DELAY_MS;
}

export function computeRailTooltipPosition(
  rect: Pick<DOMRect, "right" | "top" | "height">,
  viewportHeight: number,
): { left: number; top: number } {
  const rawTop = rect.top + rect.height / 2;
  const maxTop = Math.max(VIEWPORT_EDGE_MARGIN_PX, viewportHeight - VIEWPORT_EDGE_MARGIN_PX);
  const top = Math.max(VIEWPORT_EDGE_MARGIN_PX, Math.min(maxTop, rawTop));
  return {
    left: Math.round(rect.right + RAIL_TOOLTIP_GAP_PX),
    top: Math.round(top),
  };
}

export interface RailTooltipProps {
  label: string;
  detail?: string;
  shortcut?: string;
  disabled?: boolean;
  children: ReactNode;
}

export function RailTooltip({
  label,
  detail,
  shortcut,
  disabled = false,
  children,
}: RailTooltipProps) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openRef = useRef(false);
  const [coords, setCoords] = useState<{ left: number; top: number } | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const hide = useCallback(
    (recordWarm: boolean) => {
      clearTimer();
      if (openRef.current) {
        openRef.current = false;
        if (recordWarm) lastTooltipClosedAt = Date.now();
        setCoords(null);
      }
      if (activeTooltipClose === closeFromOtherRef.current) {
        activeTooltipClose = null;
      }
    },
    [clearTimer],
  );

  const closeFromOtherRef = useRef<() => void>(() => {});
  closeFromOtherRef.current = () => hide(false);

  const showNow = useCallback(() => {
    clearTimer();
    const anchor = anchorRef.current;
    if (!anchor || disabled) return;
    if (activeTooltipClose && activeTooltipClose !== closeFromOtherRef.current) {
      activeTooltipClose();
    }
    const pos = computeRailTooltipPosition(anchor.getBoundingClientRect(), window.innerHeight);
    openRef.current = true;
    activeTooltipClose = closeFromOtherRef.current;
    setCoords(pos);
  }, [clearTimer, disabled]);

  const scheduleShow = useCallback(
    (delayMs: number) => {
      if (disabled) return;
      clearTimer();
      if (delayMs <= 0) {
        showNow();
        return;
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        showNow();
      }, delayMs);
    },
    [clearTimer, disabled, showNow],
  );

  useEffect(() => {
    if (disabled) hide(false);
  }, [disabled, hide]);

  useEffect(() => () => hide(false), [hide]);

  useLayoutEffect(() => {
    if (!coords) return;
    const anchor = anchorRef.current;
    if (!anchor) return;
    const next = computeRailTooltipPosition(anchor.getBoundingClientRect(), window.innerHeight);
    if (next.left !== coords.left || next.top !== coords.top) {
      setCoords(next);
    }
  }, [coords, label, detail, shortcut]);

  useEffect(() => {
    if (!coords) return;
    const onDismiss = () => hide(false);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") hide(false);
    };
    window.addEventListener("blur", onDismiss);
    window.addEventListener("scroll", onDismiss, true);
    window.addEventListener("resize", onDismiss);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("blur", onDismiss);
      window.removeEventListener("scroll", onDismiss, true);
      window.removeEventListener("resize", onDismiss);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [coords, hide]);

  const handlePointerEnter = (event: PointerEvent<HTMLSpanElement>) => {
    if (event.pointerType === "touch" || event.buttons) return;
    scheduleShow(resolveRailTooltipDelay(Date.now()));
  };

  const handlePointerLeave = () => {
    hide(true);
  };

  const handlePointerDown = () => {
    hide(false);
  };

  const handleFocus = (event: FocusEvent<HTMLSpanElement>) => {
    let focusVisible = false;
    try {
      focusVisible = event.target instanceof Element && event.target.matches(":focus-visible");
    } catch {
      focusVisible = false;
    }
    if (focusVisible) scheduleShow(RAIL_TOOLTIP_WARM_DELAY_MS);
  };

  const handleBlur = () => {
    hide(false);
  };

  return (
    <span
      ref={anchorRef}
      className="inline-flex shrink-0"
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onPointerDown={handlePointerDown}
      onFocus={handleFocus}
      onBlur={handleBlur}
    >
      {children}
      {coords &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            role="tooltip"
            style={{ left: `${coords.left}px`, top: `${coords.top}px` }}
            className="rail-tooltip"
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 7 10"
              className="rail-tooltip-caret"
            >
              <path d="M7 0H6L1 4.2a1 1 0 0 0 0 1.6L6 10h1Z" fill="currentColor" />
            </svg>
            <span className="truncate">{label}</span>
            {detail && <span className="rail-tooltip-detail truncate">{detail}</span>}
            {shortcut && <kbd className="rail-tooltip-kbd">{shortcut}</kbd>}
          </div>,
          document.body,
        )}
    </span>
  );
}
