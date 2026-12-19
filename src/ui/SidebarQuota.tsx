import { useMemo } from "react";
import { useApp, type AppState } from "../app-store";
import { useUiLanguage } from "../locale";
import { activeProviderProfile } from "../provider/model-catalog";
import { HarnessIcon } from "./Icons";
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
      className={`@container px-2 pt-1 pb-1.5 transition-opacity ${selected.loading ? "opacity-60" : ""}`}
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-1.5">
          <HarnessIcon id={selected.harness} size={12} className="text-subtle" />
          <span className="sidebar-caption min-w-0 truncate text-muted">{selected.label}</span>
        </span>
        <span className={`sidebar-time shrink-0 tabular-nums ${valueTextClass}`}>
          <span className="@min-[260px]:hidden">{selected.remaining}%</span>
          <span className="hidden @min-[260px]:inline">{selected.remainingText}</span>
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={selected.ariaLabel}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={selected.remaining}
        aria-valuetext={selected.remainingText}
        className="mt-1 h-1 overflow-hidden rounded-full bg-hover"
      >
        <div
          className={`h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none ${barFillClass}`}
          style={{ width: `${selected.remaining}%` }}
        />
      </div>
    </div>
  );
}
