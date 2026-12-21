import type { RateLimitWindow } from "../chat/types";
import { msg, uiLanguage, useUiLanguage } from "../locale";
import { useNow } from "./use-now";

export interface QuotaResetInfo {
  relative: string;
  localTime: string;
  iso: string;
  text: string;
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
  const minutes = Math.max(0, Math.floor((resetsAtMs - now) / 60_000));
  const relative =
    minutes < 1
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

export function QuotaRows({ windows }: { windows: RateLimitWindow[] }) {
  useUiLanguage();
  const now = useNow(60_000);
  const groups = [...new Set(windows.map((window) => window.group))];
  return <div className="space-y-3">
    {groups.map((group) => <div key={group} className="space-y-2">
      <div className="truncate text-[12.5px] font-medium text-ink">{group}</div>
      {windows.filter((window) => window.group === group).map((window) => {
        // Past the reset time the old percentage is known to be wrong.
        const expired =
          window.resetsAtMs !== undefined &&
          Number.isFinite(window.resetsAtMs) &&
          window.resetsAtMs > 0 &&
          window.resetsAtMs <= now;
        const remaining = remainingQuotaPercent(window.usedPercent);
        const reset = formatQuotaReset(window.resetsAtMs, now);
        return <div key={window.key}>
          <div className="flex items-center justify-between gap-2 text-[12px] text-muted">
            <span className="min-w-0 truncate">{window.label}</span>
            <span className="shrink-0 tabular-nums">{expired ? msg("已重置，等待更新") : msg("剩余 {percent}%", { percent: remaining })}</span>
          </div>
          <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-hover">
            <div className={`h-full rounded-full ${remaining <= 10 ? "bg-danger" : remaining <= 30 ? "bg-warn" : "bg-ink/70"}`} style={{ width: expired ? 0 : `${remaining}%` }} />
          </div>
          {reset && !expired && (
            <div className="mt-1 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-[11px] tabular-nums text-subtle">
              <span className="min-w-0">{reset.relative}</span>
              <time dateTime={reset.iso} className="shrink-0 whitespace-nowrap">{reset.localTime}</time>
            </div>
          )}
        </div>;
      })}
    </div>)}
  </div>;
}
