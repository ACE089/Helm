import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useApp, type TabState } from "../app-store";
import { hasCapability, isAcp } from "../harness";
import { formatTokens } from "../format";
import { msg } from "../locale";
import { activeProviderProfile } from "../provider/model-catalog";
import { isImeComposing } from "./ime";
import { QuotaPanel } from "./QuotaPanel";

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

  return {
    left,
    width,
    ...vertical,
    compact: width < POPOVER_COMPACT_BREAKPOINT,
  };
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
  const popoverRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<ContextUsagePopoverLayout | null>(null);

  useEffect(() => {
    // Refresh ahead of the click, so the panel usually opens on current numbers.
    void useApp.getState().refreshHarnessUsage(tab.harness, open ? "open" : "background");
  }, [open, tab.id, tab.harness]);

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
      const containerRect = containerEl?.getBoundingClientRect() ?? null;
      setLayout(
        computeContextUsagePopoverLayout(
          rect,
          { width: window.innerWidth, height: window.innerHeight },
          containerRect,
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
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);

  const hasQuota = hasCapability(tab.harness, "quota");
  const details = hasQuota ? msg("上下文窗口与额度详情") : msg("上下文窗口详情");
  const contextUsage = tab.chat.contextUsage;
  const sessionUsage = tab.chat.sessionUsage;
  const activeProfile = activeProviderProfile(provider);
  const totalSessionTokens =
    sessionUsage.inputTokens + sessionUsage.cacheTokens + sessionUsage.outputTokens;

  const instructionsTokens =
    (contextUsage?.cacheReadTokens ?? 0) + (contextUsage?.cacheCreationTokens ?? 0);
  const conversationTokens =
    (contextUsage?.inputTokens ?? 0) + (contextUsage?.outputTokens ?? 0);
  const usedTokens = instructionsTokens + conversationTokens;
  const contextLimit = (isAcp(tab.harness) ? contextUsage?.contextWindow : activeProfile?.contextWindow ?? contextUsage?.contextWindow) ?? 200_000;
  const freeTokens = Math.max(0, contextLimit - usedTokens);
  const usedPct = contextLimit > 0 ? Math.min(100, Math.round((usedTokens / contextLimit) * 100)) : 0;

  const instBarPct = contextLimit > 0 ? Math.min(100, (instructionsTokens / contextLimit) * 100) : 0;
  const convBarPct =
    contextLimit > 0
      ? Math.min(100 - instBarPct, (conversationTokens / contextLimit) * 100)
      : 0;

  const triggerR = 5.5;
  const triggerCirc = 2 * Math.PI * triggerR;
  const triggerRatio = contextLimit > 0 ? Math.min(1, usedTokens / contextLimit) : 0;
  const triggerOffset = triggerCirc * (1 - triggerRatio);
  const triggerStroke =
    triggerRatio > 0.9 ? "var(--danger)" : triggerRatio > 0.75 ? "var(--warn)" : "var(--ink)";

  const isBrowser = typeof document !== "undefined";
  const shouldRenderPanel = open && (!isBrowser || layout !== null);
  const sectionPadding = layout?.compact ? "p-3" : "p-4";

  const panel = shouldRenderPanel ? (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={details}
      style={
        isBrowser && layout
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
          : undefined
      }
      className={
        isBrowser
          ? "popover-panel overflow-y-auto p-0"
          : "popover-panel absolute bottom-full right-0 z-30 mb-2 w-[min(320px,calc(100vw-24px))] overflow-y-auto p-0"
      }
    >
      {/* Section 1: Context Window */}
      <div className={sectionPadding}>
        <div className="flex items-center justify-between gap-2">
          <span className="text-[12.5px] font-medium text-muted">{msg("上下文窗口")}</span>
          {canCompact && (
            <button
              type="button"
              onClick={onCompact}
              className="shrink-0 rounded-[6px] px-1.5 py-0.5 text-[11.5px] text-blue transition-colors hover:bg-blue-soft"
            >
              {msg("压缩上下文")}
            </button>
          )}
        </div>

        {!contextUsage ? (
          <p className="mt-2 text-ui-sm text-muted">{msg("当前运行环境尚未报告上下文用量")}</p>
        ) : <>
        <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
          <span className="shrink-0 text-[14px] font-semibold text-ink">
            {msg("{pct}% 已用", { pct: usedPct })}
          </span>
          <span className="font-mono text-[12px] tabular-nums text-muted">
            {msg("{used} / {limit} tokens", {
              used: formatTokens(usedTokens),
              limit: formatTokens(contextLimit),
            })}
          </span>
        </div>

        {/* Multi-segment bar */}
        <div className="relative mt-2.5 flex h-2 w-full overflow-hidden rounded-full bg-hover">
          {instBarPct > 0 && (
            <div
              className="h-full bg-ink/85 transition-all"
              style={{ width: `${instBarPct}%` }}
            />
          )}
          {convBarPct > 0 && (
            <div
              className="h-full bg-muted transition-all"
              style={{ width: `${convBarPct}%` }}
            />
          )}
          {!isAcp(tab.harness) && activeProfile?.autoCompactWindow != null && (
            <div className="absolute inset-y-0 w-px -translate-x-1/2 bg-blue"
              style={{ left: `${Math.min(100, activeProfile.autoCompactWindow / contextLimit * 100)}%` }} />
          )}
        </div>
        {!isAcp(tab.harness) && activeProfile?.autoCompactWindow != null && (
          <div className="mt-1 text-[11px] text-subtle">
            {msg("达到 {tokens} tokens 时自动压缩", { tokens: formatTokens(activeProfile.autoCompactWindow) })}
          </div>
        )}

        {/* 3 Breakdown Rows */}
        {!isAcp(tab.harness) && <div className="mt-3 space-y-1.5 text-[12.5px]">
          <div className="flex items-center justify-between gap-3">
            <span className="flex min-w-0 items-center gap-2 text-ink/90">
              <span className="h-2 w-2 shrink-0 rounded-full bg-ink/85" />
              <span>{msg("指令与缓存")}</span>
            </span>
            <span className="shrink-0 font-mono text-[12px] tabular-nums text-ink/90">
              {formatTokens(instructionsTokens)}
            </span>
          </div>
          <div className="flex items-center justify-between gap-3">
            <span className="flex min-w-0 items-center gap-2 text-ink/90">
              <span className="h-2 w-2 shrink-0 rounded-full bg-muted" />
              <span>{msg("对话与输出")}</span>
            </span>
            <span className="shrink-0 font-mono text-[12px] tabular-nums text-ink/90">
              {formatTokens(conversationTokens)}
            </span>
          </div>
          <div className="flex items-center justify-between gap-3">
            <span className="flex min-w-0 items-center gap-2 text-muted">
              <span className="h-2 w-2 shrink-0 rounded-full border border-line-strong bg-surface" />
              <span>{msg("剩余可用")}</span>
            </span>
            <span className="shrink-0 font-mono text-[12px] tabular-nums text-muted">
              {formatTokens(freeTokens)}
            </span>
          </div>
        </div>}

        </>}

        {sessionUsage.turns > 0 && (
          <div className="mt-3 flex items-center justify-between gap-2 border-t border-line/60 pt-2 text-[11.5px] text-muted">
            <span className="min-w-0 truncate">
              {msg("本会话累计 · {turns} 轮", { turns: sessionUsage.turns })}
            </span>
            <span className="shrink-0 font-mono tabular-nums">
              {sessionUsage.totalCostUsd > 0
                ? `$${sessionUsage.totalCostUsd.toFixed(4)}`
                : msg("{tokens} tok", { tokens: formatTokens(totalSessionTokens) })}
            </span>
          </div>
        )}
      </div>

      {/* Section 2: Usage / Quota */}
      {hasQuota && <div className={`border-t border-line bg-surface/40 ${sectionPadding}`}>
        {activeProfile && !isAcp(tab.harness) ? (<>
          <div className="text-[12.5px] font-medium text-muted">{msg("剩余额度")}</div>
          <div className="mt-2.5 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate text-[13px] font-medium text-ink">
                {msg("自配置 · {name}", { name: activeProfile.name })}
              </span>
              <span className="shrink-0 rounded bg-warn/15 px-1.5 py-0.5 font-mono text-[11px] text-warn">
                {msg("第三方端点")}
              </span>
            </div>
            <div className="text-[12px] text-muted tabular-nums">
              {sessionUsage.totalCostUsd > 0
                ? msg("当前会话已消耗 {tokens} tokens（约 ${cost}）", {
                    tokens: formatTokens(totalSessionTokens),
                    cost: sessionUsage.totalCostUsd.toFixed(4),
                  })
                : msg("当前会话已消耗 {tokens} tokens", {
                    tokens: formatTokens(totalSessionTokens),
                  })}
            </div>
            <div className="text-[11.5px] text-subtle">
              {msg("第三方端点的账户剩余额度请在对应服务商控制台查看")}
            </div>
          </div>
        </>) : <QuotaPanel harness={tab.harness} />}
      </div>}
    </div>
  ) : null;

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        onClick={onToggle}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={
          usedTokens > 0
            ? hasQuota
              ? msg("上下文窗口：{pct}% ({used} / {limit}) · 点击查看上下文窗口与额度详情", {
                  pct: usedPct,
                  used: formatTokens(usedTokens),
                  limit: formatTokens(contextLimit),
                })
              : msg("上下文窗口：{pct}% ({used} / {limit}) · 点击查看上下文窗口详情", {
                  pct: usedPct,
                  used: formatTokens(usedTokens),
                  limit: formatTokens(contextLimit),
                })
            : details
        }
        aria-label={details}
        className={`flex h-7 w-7 items-center justify-center rounded-full transition-colors ${
          open ? "bg-active text-ink" : "text-muted hover:bg-hover hover:text-ink"
        }`}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
          <circle
            cx="8"
            cy="8"
            r={triggerR}
            fill="none"
            stroke="var(--line-strong)"
            strokeWidth="2"
          />
          {triggerRatio > 0 && (
            <circle
              cx="8"
              cy="8"
              r={triggerR}
              fill="none"
              stroke={triggerStroke}
              strokeWidth="2"
              strokeLinecap="round"
              strokeDasharray={triggerCirc}
              strokeDashoffset={triggerOffset}
              transform="rotate(-90 8 8)"
            />
          )}
        </svg>
      </button>

      {panel && (isBrowser ? createPortal(panel, document.body) : panel)}
    </div>
  );
}
