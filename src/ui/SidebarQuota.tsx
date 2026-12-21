import { useMemo } from "react";
import { useApp, type AppState } from "../app-store";
import { msg, useUiLanguage } from "../locale";
import { activeProviderProfile } from "../provider/model-catalog";
import { HarnessIcon, IconRefresh } from "./Icons";
import { refreshHarnessQuota } from "./QuotaPanel";
import { resolveCurrentModelHint, selectSidebarQuota } from "./sidebar-quota";
import { useNow } from "./use-now";

function activeTab(state: AppState) {
  return (state.activeTabId ? state.tabs[state.activeTabId] : undefined) ?? state.welcomeTab;
}

export function SidebarQuota() {
  const lang = useUiLanguage();
  const harness = useApp((state) => activeTab(state).harness);
  const live = useApp((state) => activeTab(state).live);
  const tabModel = useApp((state) => activeTab(state).model);
  const chatModel = useApp((state) => activeTab(state).chat.model);
  const acpConfig = useApp((state) => activeTab(state).acpConfig);
  const liveOptions = useApp((state) => activeTab(state).chat.acp?.configOptions);
  const quota = useApp((state) => state.harnessUsage[harness]);
  const catalogEntry = useApp((state) => state.harnessCatalog[harness]);
  const harnessDefaults = useApp((state) => state.acpDefaults[harness]);
  const thirdPartyClaude = useApp(
    (state) => harness === "claude" && activeProviderProfile(state.provider) !== null,
  );
  const hasResetTime = Boolean(quota?.windows.some((window) => window.resetsAtMs !== undefined));
  const now = useNow(hasResetTime ? 60_000 : null);

  const selected = useMemo(() => {
    const modelHint = resolveCurrentModelHint({
      harness,
      live,
      model: tabModel,
      chatModel,
      acpConfig,
      liveOptions,
      catalogEntry,
      defaults: harnessDefaults,
    });
    return selectSidebarQuota({
      harness,
      quota,
      thirdPartyClaude,
      modelHint,
      now: Math.max(now, quota?.fetchedAtMs ?? 0),
    });
  }, [
    harness,
    live,
    tabModel,
    chatModel,
    acpConfig,
    liveOptions,
    quota,
    catalogEntry,
    harnessDefaults,
    thirdPartyClaude,
    now,
    lang,
  ]);

  if (!selected) return null;

  return (
    <section
      aria-label={`${selected.name} · ${msg("剩余额度")}`}
      aria-busy={selected.loading || undefined}
      className={`sidebar-caption mb-1 pb-2 transition-opacity ${selected.loading ? "opacity-60" : ""}`}
    >
      <div className="flex h-7 items-center gap-2 pl-2">
        <span className="flex h-4 w-4 shrink-0 items-center justify-center text-muted">
          <HarnessIcon id={harness} size={14} />
        </span>
        <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
          <span className="truncate font-medium text-ink" title={selected.name}>{selected.name}</span>
          <span className="shrink-0 text-muted">{msg("剩余额度")}</span>
        </div>
        <button
          type="button"
          title={msg("刷新额度")}
          aria-label={msg("刷新额度")}
          disabled={selected.loading}
          onClick={() => void refreshHarnessQuota(harness)}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] text-muted transition-colors hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60 disabled:cursor-default disabled:hover:bg-transparent"
        >
          <IconRefresh size={13} className={selected.loading ? "animate-spin motion-reduce:animate-none" : undefined} />
        </button>
      </div>
      <div className="mt-1 grid grid-cols-[fit-content(48%)_minmax(0,1fr)_auto] gap-x-2 gap-y-2 px-2 tabular-nums">
        {selected.rows.map((row) => {
          const critical = row.remaining <= 10;
          const low = row.remaining <= 30;
          return (
            <div key={row.key} title={row.title} className="col-span-full grid grid-cols-subgrid items-baseline gap-y-1">
              <span className="min-w-0 truncate text-muted">{row.label}</span>
              {row.reset && (
                <time dateTime={row.reset.iso} className="sidebar-time min-w-0 truncate text-subtle">
                  {row.reset.relative}
                </time>
              )}
              <span className={`col-start-3 text-right font-medium ${critical ? "text-danger" : low ? "text-warn" : "text-ink"}`}>
                {row.remaining}%
              </span>
              <div
                role="progressbar"
                aria-label={row.ariaLabel}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={row.remaining}
                aria-valuetext={row.remainingText}
                className="col-span-full h-1 overflow-hidden rounded-full bg-ink/10"
              >
                <div
                  className={`h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none ${critical ? "bg-danger" : low ? "bg-warn" : "bg-blue/80"}`}
                  style={{ width: `${row.remaining}%` }}
                />
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
