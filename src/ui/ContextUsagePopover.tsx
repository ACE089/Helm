import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useApp, type TabState } from "../app-store";
import type { RateLimitWindow } from "../chat/types";
import { isAcp, isExternalAcp } from "../harness";
import { formatTokens } from "../format";
import { activeProviderProfile } from "../provider/model-catalog";
import { useNow } from "./use-now";
import { isImeComposing } from "./ime";
import { IconRefresh } from "./Icons";
import { QuotaRows, remainingQuotaPercent } from "./QuotaRows";

function formatResetCountdown(resetsAtMs: number | undefined, now: number): string | null {
  if (!resetsAtMs) return null;
  const diffSec = Math.max(0, Math.floor((resetsAtMs - now) / 1000));
  if (diffSec < 60) return "即将重置";
  const totalMinutes = Math.floor(diffSec / 60);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `约 ${days}d ${hours}h 后重置`;
  if (hours > 0) return `约 ${hours}h ${minutes}m 后重置`;
  return `约 ${minutes}m 后重置`;
}

function ringColorForRemaining(leftPercent: number): string {
  if (leftPercent <= 10) return "var(--danger)";
  if (leftPercent <= 30) return "var(--warn)";
  return "var(--ok)";
}

function QuotaDonut({ leftPercent }: { leftPercent: number }) {
  const clamped = Math.max(0, Math.min(100, leftPercent));
  const r = 7;
  const circumference = 2 * Math.PI * r;
  const offset = circumference * (1 - clamped / 100);
  const stroke = ringColorForRemaining(clamped);

  return (
    <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true" className="shrink-0">
      <circle
        cx="10"
        cy="10"
        r={r}
        fill="none"
        stroke="var(--line-strong)"
        strokeWidth="2.2"
      />
      {clamped > 0 && (
        <circle
          cx="10"
          cy="10"
          r={r}
          fill="none"
          stroke={stroke}
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          transform="rotate(-90 10 10)"
        />
      )}
    </svg>
  );
}

const WINDOW_ORDER: Record<string, number> = {
  seven_day: 0,
  five_hour: 1,
  seven_day_sonnet: 2,
  seven_day_opus: 3,
};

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
  const rateLimits = useApp((state) => state.rateLimits);
  const provider = useApp((state) => state.provider);
  const harnessUsage = useApp((state) => state.harnessUsage[tab.harness]);
  const refreshHarnessUsage = useApp((state) => state.refreshHarnessUsage);
  const rootRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<ContextUsagePopoverLayout | null>(null);
  const now = useNow(60_000);

  useEffect(() => {
    if (open && isAcp(tab.harness)) void refreshHarnessUsage(tab.harness);
  }, [open, tab.harness, refreshHarnessUsage]);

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

  const details = isExternalAcp(tab.harness) ? "上下文窗口详情" : "上下文窗口与额度详情";
  const contextUsage = tab.chat.contextUsage;
  const sessionUsage = tab.chat.sessionUsage;
  const activeProfile = activeProviderProfile(provider);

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

  const sortedLimits = useMemo<RateLimitWindow[]>(() => {
    return Object.values(rateLimits).sort((a, b) => {
      const oa = WINDOW_ORDER[a.key] ?? 99;
      const ob = WINDOW_ORDER[b.key] ?? 99;
      if (oa !== ob) return oa - ob;
      return a.label.localeCompare(b.label);
    });
  }, [rateLimits]);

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
          <span className="text-[12.5px] font-medium text-muted">上下文窗口</span>
          {canCompact && (
            <button
              type="button"
              onClick={onCompact}
              className="shrink-0 rounded-[6px] px-1.5 py-0.5 text-[11.5px] text-blue transition-colors hover:bg-blue-soft"
            >
              压缩上下文
            </button>
          )}
        </div>

        {!contextUsage ? (
          <p className="mt-2 text-ui-sm text-muted">当前运行环境尚未报告上下文用量</p>
        ) : <>
        <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
          <span className="shrink-0 text-[14px] font-semibold text-ink">{usedPct}% 已用</span>
          <span className="font-mono text-[12px] tabular-nums text-muted">
            {formatTokens(usedTokens)} / {formatTokens(contextLimit)} tokens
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
          <div className="mt-1 text-[11px] text-subtle">达到 {formatTokens(activeProfile.autoCompactWindow)} tokens 时自动压缩</div>
        )}

        {/* 3 Breakdown Rows */}
        {!isAcp(tab.harness) && <div className="mt-3 space-y-1.5 text-[12.5px]">
          <div className="flex items-center justify-between gap-3">
            <span className="flex min-w-0 items-center gap-2 text-ink/90">
              <span className="h-2 w-2 shrink-0 rounded-full bg-ink/85" />
              <span>指令与缓存</span>
            </span>
            <span className="shrink-0 font-mono text-[12px] tabular-nums text-ink/90">
              {formatTokens(instructionsTokens)}
            </span>
          </div>
          <div className="flex items-center justify-between gap-3">
            <span className="flex min-w-0 items-center gap-2 text-ink/90">
              <span className="h-2 w-2 shrink-0 rounded-full bg-muted" />
              <span>对话与输出</span>
            </span>
            <span className="shrink-0 font-mono text-[12px] tabular-nums text-ink/90">
              {formatTokens(conversationTokens)}
            </span>
          </div>
          <div className="flex items-center justify-between gap-3">
            <span className="flex min-w-0 items-center gap-2 text-muted">
              <span className="h-2 w-2 shrink-0 rounded-full border border-line-strong bg-surface" />
              <span>剩余可用</span>
            </span>
            <span className="shrink-0 font-mono text-[12px] tabular-nums text-muted">
              {formatTokens(freeTokens)}
            </span>
          </div>
        </div>}

        </>}

        {sessionUsage.turns > 0 && (
          <div className="mt-3 flex items-center justify-between gap-2 border-t border-line/60 pt-2 text-[11.5px] text-muted">
            <span className="min-w-0 truncate">本会话累计 · {sessionUsage.turns} 轮</span>
            <span className="shrink-0 font-mono tabular-nums">
              {sessionUsage.totalCostUsd > 0 ? `$${sessionUsage.totalCostUsd.toFixed(4)}` : `${formatTokens(sessionUsage.inputTokens + sessionUsage.cacheTokens + sessionUsage.outputTokens)} tok`}
            </span>
          </div>
        )}
      </div>

      {/* Section 2: Usage / Quota */}
      {!isAcp(tab.harness) && <div className={`border-t border-line bg-surface/40 ${sectionPadding}`}>
        <div className="text-[12.5px] font-medium text-muted">剩余额度</div>

        {activeProfile ? (
          <div className="mt-2.5 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate text-[13px] font-medium text-ink">
                自配置 · {activeProfile.name}
              </span>
              <span className="shrink-0 rounded bg-warn/15 px-1.5 py-0.5 font-mono text-[11px] text-warn">
                第三方端点
              </span>
            </div>
            <div className="text-[12px] text-muted">
              当前会话已消耗{" "}
              <span className="font-mono text-ink">
                {formatTokens(
                  sessionUsage.inputTokens + sessionUsage.cacheTokens + sessionUsage.outputTokens,
                )}
              </span>{" "}
              tokens
              {sessionUsage.totalCostUsd > 0 && (
                <span>（约 ${sessionUsage.totalCostUsd.toFixed(4)}）</span>
              )}
            </div>
            <div className="text-[11.5px] text-subtle">
              第三方端点的账户剩余额度请在对应服务商控制台查看
            </div>
          </div>
        ) : sortedLimits.length > 0 ? (
          <div className="mt-2.5 space-y-3">
            <div className="text-[13px] font-semibold text-ink">Claude 订阅额度</div>
            <div className="space-y-2.5">
              {sortedLimits.map((win) => {
                const leftPct = remainingQuotaPercent(win.usedPercent);
                const resetText = formatResetCountdown(win.resetsAtMs, now);
                const pctColor =
                  leftPct <= 10
                    ? "text-danger"
                    : leftPct <= 30
                      ? "text-warn"
                      : "text-ink";
                return (
                  <div key={win.key} className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="truncate text-[13px] text-ink/90">{win.label}</div>
                      {resetText && (
                        <div className="text-[11.5px] text-muted">{resetText}</div>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className={`font-mono text-[12.5px] font-medium tabular-nums ${pctColor}`}>
                        {leftPct}% 剩余
                      </span>
                      <QuotaDonut leftPercent={leftPct} />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="mt-2 text-[12px] text-subtle">
            发送消息后自动同步额度
          </div>
        )}
      </div>}
      {(tab.harness === "codex" || tab.harness === "antigravity") && <div className={`border-t border-line bg-surface/40 ${sectionPadding}`}>
        <div className="flex items-center justify-between">
          <span className="text-[12.5px] font-medium text-muted">剩余额度</span>
          <button type="button" title="刷新额度" aria-label="刷新额度" onClick={() => void refreshHarnessUsage(tab.harness, true)}
            className="rounded-md p-1 text-muted transition-colors hover:bg-hover hover:text-ink"><IconRefresh size={13} /></button>
        </div>
        {harnessUsage?.windows.length ? <div className="mt-2.5"><QuotaRows windows={harnessUsage.windows} /></div> : null}
        {harnessUsage?.error ? <div className="mt-2 text-[12px] text-danger">{harnessUsage.error}</div> :
          !harnessUsage ? <div className="mt-2 text-[12px] text-subtle">打开额度面板后读取</div> : null}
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
            ? `上下文窗口：${usedPct}% (${formatTokens(usedTokens)} / ${formatTokens(contextLimit)}) · 点击查看${details}`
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
