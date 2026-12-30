import type { RateLimitWindow } from "../chat/types";
import type { HarnessId } from "../harness";
import { msg, uiLanguage, uiLanguages, useUiLanguage } from "../locale";
import { useNow } from "./use-now";

export interface QuotaResetInfo {
  relative: string;
  localTime?: string;
  /** ISO timestamp for an active window or duration for an unused one. */
  iso: string;
  text: string;
}

export interface QuotaWindowTiming {
  period: "5h" | "weekly" | "other";
  expired: boolean;
  reset: QuotaResetInfo | null;
}

// Older cached windows may have only a stable key or a translated label.
function quotaPeriod(window: RateLimitWindow) {
  if (window.window === "5h" || window.window === "mins:300") return "5h";
  if (window.window === "weekly" || window.window === "mins:10080") return "weekly";
  if (window.key === "five_hour" || /(?:^|[-:])5h$/.test(window.key)) return "5h";
  if (/^seven_day(?:_|$)|(?:^|[-:])weekly$/.test(window.key)) return "weekly";
  if (uiLanguages.some((tag) => window.label === msg("5 小时额度", undefined, tag))) return "5h";
  if (uiLanguages.some((tag) => window.label === msg("每周额度", undefined, tag))) return "weekly";
  return "other";
}

export function remainingQuotaPercent(usedPercent: number): number {
  if (!Number.isFinite(usedPercent)) return 0;
  return Math.max(0, Math.min(100, Math.round(100 - usedPercent)));
}

export function formatQuotaReset(
  resetsAtMs: number | undefined,
  now: number,
  tag?: string,
): QuotaResetInfo | null {
  if (
    resetsAtMs === undefined ||
    !Number.isFinite(resetsAtMs) ||
    resetsAtMs <= 0 ||
    resetsAtMs <= now
  ) {
    return null;
  }
  const remainingMs = resetsAtMs - now;
  const minutes = Math.ceil(remainingMs / 60_000);
  const relative =
    remainingMs < 60_000
      ? msg("即将重置", undefined, tag)
      : minutes >= 1440
        ? msg(
            "约 {days}d {hours}h 后重置",
            { days: Math.floor(minutes / 1440), hours: Math.floor((minutes % 1440) / 60) },
            tag,
          )
        : minutes >= 60
          ? msg(
              "约 {hours}h {minutes}m 后重置",
              { hours: Math.floor(minutes / 60), minutes: minutes % 60 },
              tag,
            )
          : msg("约 {minutes}m 后重置", { minutes }, tag);
  const localTime = new Intl.DateTimeFormat(uiLanguage(tag), {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(resetsAtMs);
  return {
    relative,
    localTime,
    iso: new Date(resetsAtMs).toISOString(),
    text: `${relative} · ${localTime}`,
  };
}

export function quotaWindowTiming(harness: HarnessId, window: RateLimitWindow, now: number): QuotaWindowTiming {
  const period = quotaPeriod(window);
  // Check raw usage because small amounts can still round to 100% remaining.
  if ((harness === "antigravity" || harness === "codex") && period === "5h" && window.usedPercent === 0) {
    const relative = msg("约 {hours}h {minutes}m 后重置", { hours: 5, minutes: 0 });
    return { period, expired: false, reset: { relative, iso: "PT5H", text: relative } };
  }
  // A fresh response can arrive between minute ticks.
  const asOf = Math.max(now, window.updatedAtMs ?? 0);
  const { resetsAtMs } = window;
  const expired = resetsAtMs !== undefined && Number.isFinite(resetsAtMs) && resetsAtMs > 0 && resetsAtMs <= asOf;
  return { period, expired, reset: formatQuotaReset(resetsAtMs, asOf) };
}

export function QuotaRows({ harness, windows }: { harness: HarnessId; windows: RateLimitWindow[] }) {
  useUiLanguage();
  const now = useNow(60_000);
  const groups = [...new Set(windows.map((window) => window.group))];
  return <div className="space-y-3">
    {groups.map((group) => <div key={group} className="space-y-2">
      <div className="truncate text-[12.5px] font-medium text-ink">{group}</div>
      {windows.filter((window) => window.group === group).map((window) => {
        const { expired, reset } = quotaWindowTiming(harness, window, now);
        const remaining = remainingQuotaPercent(window.usedPercent);
        return <div key={window.key}>
          <div className="flex items-center justify-between gap-2 text-[12px] text-muted">
            <span className="min-w-0 truncate">{window.label}</span>
            <span className="shrink-0 tabular-nums">{expired ? msg("已重置，等待更新") : msg("剩余 {percent}%", { percent: remaining })}</span>
          </div>
          <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-hover">
            <div className={`h-full rounded-full ${remaining <= 10 ? "bg-danger" : remaining <= 30 ? "bg-warn" : "bg-ink/70"}`} style={{ width: expired ? 0 : `${remaining}%` }} />
          </div>
          {reset && (
            <div className="mt-1 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-[11px] tabular-nums text-subtle">
              <span className="min-w-0">{reset.relative}</span>
              {reset.localTime && <time dateTime={reset.iso} className="shrink-0 whitespace-nowrap">{reset.localTime}</time>}
            </div>
          )}
        </div>;
      })}
    </div>)}
  </div>;
}
