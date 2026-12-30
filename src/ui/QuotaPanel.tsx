import { useApp } from "../app-store";
import { relativeTime } from "../format";
import type { HarnessId } from "../harness";
import { msg } from "../locale";
import { IconRefresh } from "./Icons";
import { QuotaRows } from "./QuotaRows";
import { useNow } from "./use-now";

export function refreshHarnessQuota(harness: HarnessId) {
  return useApp.getState().refreshHarnessUsage(harness, "force");
}

/** The same quota states for every runtime, so old numbers never pass for current ones. */
export function QuotaPanel({ harness, title = true }: { harness: HarnessId; title?: boolean }) {
  const quota = useApp((state) => state.harnessUsage[harness]);
  const refresh = () => void refreshHarnessQuota(harness);
  const now = useNow(30_000);
  const windows = quota?.windows ?? [];
  const infoGroups = quota?.infoGroups ?? [];
  const hasContent = windows.length > 0 || infoGroups.length > 0;
  const loading = quota?.loading === true;
  const error = loading ? undefined : quota?.error;
  const age = quota?.fetchedAtMs ? relativeTime(quota.fetchedAtMs, Math.max(now, quota.fetchedAtMs)) : null;

  return (
    <section aria-label={msg("剩余额度")} aria-busy={loading}>
      <div className="flex min-h-6 items-center gap-2">
        {title && <span className="text-[12.5px] font-medium text-muted">{msg("剩余额度")}</span>}
        <span role="status" className="ml-auto text-[11.5px] text-subtle">
          {loading ? (hasContent ? msg("正在更新…") : msg("正在查询额度…")) : error ? null : age ? msg("{age}更新", { age }) : null}
        </span>
        <button
          type="button"
          title={msg("刷新额度")}
          aria-label={msg("刷新额度")}
          disabled={loading}
          onClick={refresh}
          className="rounded-md p-1 text-muted transition-colors hover:bg-hover hover:text-ink disabled:hover:bg-transparent"
        >
          {loading
            ? <span className="spinner block !h-[13px] !w-[13px]" aria-hidden="true" />
            : <IconRefresh size={13} />}
        </button>
      </div>
      {hasContent ? (
        <div className={`mt-2 transition-opacity ${loading || error ? "opacity-50" : ""}`}>
          {windows.length > 0 && <QuotaRows harness={harness} windows={windows} />}
          {infoGroups.length > 0 && (
            <div className={windows.length > 0 ? "mt-3 space-y-2 border-t border-line/60 pt-3" : "space-y-2"}>
              {infoGroups.map((group) => (
                <div key={group.name} className="space-y-0.5">
                  <div className="truncate text-[12.5px] font-medium text-ink">{group.name}</div>
                  {group.description && (
                    <div className="whitespace-pre-line text-[12px] leading-[1.5] text-muted [overflow-wrap:anywhere]">
                      {group.description}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      ) : loading ? (
        <div className="mt-2 animate-pulse space-y-3" aria-hidden="true">
          {[0, 1].map((row) => (
            <div key={row}>
              <div className="h-3 w-24 rounded bg-hover" />
              <div className="mt-1.5 h-1.5 rounded-full bg-hover" />
            </div>
          ))}
        </div>
      ) : !error ? (
        <div className="mt-2 text-[12px] text-subtle">{msg("暂无额度数据")}</div>
      ) : null}
      {error && (
        <div className="mt-2 text-[12px] leading-[1.5]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-warn">{hasContent && age ? msg("更新失败 · 数据来自{age}", { age }) : msg("查询失败")}</span>
            <button type="button" onClick={refresh} className="shrink-0 text-blue hover:underline">{msg("重试")}</button>
          </div>
          <div className="mt-0.5 text-muted [overflow-wrap:anywhere]">{error}</div>
        </div>
      )}
    </section>
  );
}
