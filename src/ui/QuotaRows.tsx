import type { RateLimitWindow } from "../chat/types";
import { msg } from "../locale";
import { useNow } from "./use-now";

export function remainingQuotaPercent(usedPercent: number): number {
  if (!Number.isFinite(usedPercent)) return 0;
  return Math.max(0, Math.min(100, Math.round(100 - usedPercent)));
}

export function QuotaRows({ windows }: { windows: RateLimitWindow[] }) {
  const now = useNow(60_000);
  const groups = [...new Set(windows.map((window) => window.group))];
  return <div className="space-y-3">
    {groups.map((group) => <div key={group} className="space-y-2">
      <div className="truncate text-[12.5px] font-medium text-ink">{group}</div>
      {windows.filter((window) => window.group === group).map((window) => {
        // Past the reset time the old percentage is known to be wrong.
        const expired = window.resetsAtMs !== undefined && window.resetsAtMs <= now;
        const remaining = remainingQuotaPercent(window.usedPercent);
        const minutes = window.resetsAtMs ? Math.max(0, Math.floor((window.resetsAtMs - now) / 60_000)) : null;
        const reset = minutes === null ? null : minutes < 1 ? msg("即将重置") :
          minutes >= 1440 ? msg("约 {days}d {hours}h 后重置", { days: Math.floor(minutes / 1440), hours: Math.floor(minutes % 1440 / 60) }) :
          minutes >= 60 ? msg("约 {hours}h {minutes}m 后重置", { hours: Math.floor(minutes / 60), minutes: minutes % 60 }) :
          msg("约 {minutes}m 后重置", { minutes });
        return <div key={window.key}>
          <div className="flex items-center justify-between gap-2 text-[12px] text-muted">
            <span className="min-w-0 truncate">{window.label}</span>
            <span className="shrink-0 tabular-nums">{expired ? msg("已重置，等待更新") : msg("剩余 {percent}%", { percent: remaining })}</span>
          </div>
          <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-hover">
            <div className={`h-full rounded-full ${remaining <= 10 ? "bg-danger" : remaining <= 30 ? "bg-warn" : "bg-ink/70"}`} style={{ width: expired ? 0 : `${remaining}%` }} />
          </div>
          {reset && !expired && <div className="mt-1 text-[11px] text-subtle">{reset}</div>}
        </div>;
      })}
    </div>)}
  </div>;
}
