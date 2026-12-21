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

  const barFillClass =
    selected.remaining <= 10 ? "bg-danger" : selected.remaining <= 30 ? "bg-warn" : "bg-ink/70";
  const valueTextClass =
    selected.remaining <= 10 ? "text-danger" : selected.remaining <= 30 ? "text-warn" : "text-subtle";

  return (
    <div
      title={selected.title}
      aria-busy={selected.loading || undefined}
      className={`@container pb-1.5 transition-opacity ${selected.loading ? "opacity-60" : ""}`}
    >
      <div className="flex h-7 min-w-0 items-center gap-1">
        <div className="flex min-w-0 flex-1 items-center gap-2 pl-2">
          <span className="flex h-4 w-4 shrink-0 items-center justify-center text-muted">
            <HarnessIcon id={selected.harness} size={13} />
          </span>
          <span className="sidebar-caption min-w-0 truncate text-muted">{selected.label}</span>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <span className={`sidebar-time shrink-0 tabular-nums ${valueTextClass}`}>
            <span className="@min-[280px]:hidden">{selected.remaining}%</span>
            <span className="hidden @min-[280px]:inline">{selected.remainingText}</span>
          </span>
          <button
            type="button"
            title={msg("刷新额度")}
            aria-label={msg("刷新额度")}
            disabled={selected.loading}
            onClick={(event) => {
              event.stopPropagation();
              void refreshHarnessQuota(selected.harness);
            }}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] text-muted transition-colors hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60 disabled:cursor-default disabled:hover:bg-transparent disabled:hover:text-muted"
          >
            <IconRefresh
              size={13}
              className={selected.loading ? "animate-spin motion-reduce:animate-none" : undefined}
            />
          </button>
        </div>
      </div>
      <div className="pl-8 pr-2">
        <div
          role="progressbar"
          aria-label={selected.ariaLabel}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={selected.remaining}
          aria-valuetext={selected.remainingText}
          className="h-1 overflow-hidden rounded-full bg-hover"
        >
          <div
            className={`h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none ${barFillClass}`}
            style={{ width: `${selected.remaining}%` }}
          />
        </div>
        {selected.reset && (
          <div className="sidebar-time mt-1 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-subtle">
            <span className="min-w-0">{selected.reset.relative}</span>
            <time dateTime={selected.reset.iso} className="shrink-0 whitespace-nowrap">
              {selected.reset.localTime}
            </time>
          </div>
        )}
      </div>
    </div>
  );
}
