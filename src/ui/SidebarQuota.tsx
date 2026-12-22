import { useEffect, useId, useMemo, useState } from "react";
import { useApp, type AppState } from "../app-store";
import { hasCapability } from "../harness";
import { msg, useUiLanguage } from "../locale";
import { activeProviderProfile } from "../provider/model-catalog";
import { HarnessIcon, IconChevronRight, IconRefresh } from "./Icons";
import { refreshHarnessQuota } from "./QuotaPanel";
import {
  resolveCurrentModelHint,
  selectSidebarQuota,
  type SidebarQuotaRow,
} from "./sidebar-quota";
import { useNow } from "./use-now";

function activeTab(state: AppState) {
  return (state.activeTabId ? state.tabs[state.activeTabId] : undefined) ?? state.welcomeTab;
}

function QuotaMeterRows({
  rows,
  primary = true,
}: {
  rows: readonly SidebarQuotaRow[];
  primary?: boolean;
}) {
  return (
    <div className="grid grid-cols-[fit-content(48%)_minmax(0,1fr)_auto] gap-x-2 gap-y-2 tabular-nums">
      {rows.map((row) => {
        const critical = row.remaining <= 10;
        const low = row.remaining <= 30;
        return (
          <div
            key={row.key}
            title={row.title}
            className="col-span-full grid grid-cols-subgrid items-baseline gap-y-1"
          >
            <span className="min-w-0 truncate text-muted">{row.label}</span>
            {row.reset && (
              <time dateTime={row.reset.iso} className="sidebar-time min-w-0 truncate text-subtle">
                {row.reset.relative}
              </time>
            )}
            <span
              className={`col-start-3 text-right font-medium ${
                critical
                  ? "text-danger"
                  : low
                    ? "text-warn"
                    : primary
                      ? "text-ink"
                      : "text-ink/85"
              }`}
            >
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
                className={`h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none ${
                  critical
                    ? "bg-danger"
                    : low
                      ? "bg-warn"
                      : primary
                        ? "bg-blue/80"
                        : "bg-blue/65"
                }`}
                style={{ width: `${row.remaining}%` }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function SidebarQuota() {
  const lang = useUiLanguage();
  const booted = useApp((state) => state.booted);
  const guardEnabled = useApp((state) => state.guardEnabled);
  const tabId = useApp((state) => activeTab(state).id);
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
  const localClaude = harness === "claude" && guardEnabled === false;
  const hasQuota = hasCapability(harness, "quota");

  // Local Claude mode has no active quota API; ignore errors/protected-mode cache and keep only live pushed windows.
  const effectiveQuota = useMemo(() => {
    if (!localClaude || !quota) return quota;
    const pushedWindows =
      quota.fetchedAtMs === 0
        ? quota.windows
        : quota.windows.filter((window) => window.updatedAtMs > quota.fetchedAtMs);
    if (pushedWindows.length === 0) return undefined;
    return {
      windows: pushedWindows,
      fetchedAtMs: 0,
    };
  }, [localClaude, quota]);

  const hasResetTime = Boolean(
    effectiveQuota?.windows.some((window) => window.resetsAtMs !== undefined),
  );
  const now = useNow(hasResetTime ? 60_000 : null);

  const [expandedHarness, setExpandedHarness] = useState<string | null>(null);
  const panelId = useId();

  useEffect(() => {
    if (!booted || !hasQuota || thirdPartyClaude || localClaude) return;
    void useApp.getState().refreshHarnessUsage(harness, "background");
  }, [booted, tabId, harness, thirdPartyClaude, localClaude, hasQuota]);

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
      quota: effectiveQuota,
      thirdPartyClaude,
      modelHint,
      now: Math.max(now, effectiveQuota?.fetchedAtMs ?? 0),
    });
  }, [
    harness,
    live,
    tabModel,
    chatModel,
    acpConfig,
    liveOptions,
    effectiveQuota,
    catalogEntry,
    harnessDefaults,
    thirdPartyClaude,
    now,
    lang,
  ]);

  if (!selected || (localClaude && selected.status !== "ready")) return null;

  const canExpand = selected.status === "ready" && selected.others.length > 0;
  const expanded = canExpand && expandedHarness === harness;
  const isGroupHeader = selected.rawName !== selected.harnessName;

  const sectionLabel = isGroupHeader
    ? `${selected.harnessName} · ${selected.rawName} · ${msg("剩余额度")}`
    : `${selected.rawName} · ${msg("剩余额度")}`;

  const toggleActionLabel = expanded ? msg("收起其他额度组") : msg("展开其他额度组");
  const toggleTitle = `${sectionLabel} · ${toggleActionLabel}`;
  const headerSubtitle = isGroupHeader ? msg("· 剩余") : msg("剩余额度");

  const toggleExpanded = () => {
    const nextExpanded = !expanded;
    setExpandedHarness(nextExpanded ? harness : null);
    if (nextExpanded && booted && hasQuota && !thirdPartyClaude && !localClaude) {
      void useApp.getState().refreshHarnessUsage(harness, "open");
    }
  };

  const headerContent = (
    <>
      <span className="flex h-4 w-4 shrink-0 items-center justify-center text-muted">
        <HarnessIcon id={harness} size={14} />
      </span>
      <span className={`flex min-w-0 flex-1 items-baseline ${canExpand ? "gap-1" : "gap-1.5"}`}>
        <span
          className={`truncate font-medium text-ink ${canExpand && !isGroupHeader ? "shrink-0" : "min-w-0"}`}
          title={selected.rawName}
        >
          {selected.name}
        </span>
        <span className={`text-muted ${canExpand && !isGroupHeader ? "min-w-0 truncate" : "shrink-0"}`}>
          {headerSubtitle}
        </span>
      </span>
    </>
  );

  return (
    <section
      aria-label={sectionLabel}
      aria-busy={selected.loading || undefined}
      className={`sidebar-caption mb-1 pb-2 transition-opacity motion-reduce:transition-none ${
        selected.loading ? "opacity-60" : ""
      }`}
    >
      <div className={`flex h-7 items-center ${canExpand ? "gap-0.5 pl-0.5" : "gap-2 pl-2"}`}>
        {canExpand ? (
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={panelId}
            aria-label={toggleTitle}
            title={toggleTitle}
            onClick={toggleExpanded}
            className="group flex h-7 min-w-0 flex-1 items-center gap-1 rounded-[7px] px-1 text-left text-muted transition-colors hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60"
          >
            <IconChevronRight
              size={11}
              className={`shrink-0 text-subtle transition-transform duration-150 ease-out motion-reduce:transition-none group-hover:text-ink ${
                expanded ? "rotate-90" : ""
              }`}
            />
            {headerContent}
          </button>
        ) : (
          headerContent
        )}
        {!localClaude && (
          <button
            type="button"
            title={msg("刷新额度")}
            aria-label={msg("刷新额度")}
            disabled={selected.loading}
            onClick={() => void refreshHarnessQuota(harness)}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] text-muted transition-colors hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue/60 disabled:cursor-default disabled:hover:bg-transparent"
          >
            <IconRefresh
              size={13}
              className={selected.loading ? "animate-spin motion-reduce:animate-none" : undefined}
            />
          </button>
        )}
      </div>

      {selected.status === "error" && (
        <div
          role="status"
          title={selected.error}
          className="mt-1 truncate px-2 text-warn"
        >
          {msg("查询失败")}
        </div>
      )}

      {selected.status === "expired" && (
        <div role="status" className="mt-1 truncate px-2 text-subtle">
          {msg("已重置，等待更新")}
        </div>
      )}

      {selected.status === "ready" && (
        <>
          {selected.current ? (
            <div className="mt-1 px-2">
              <QuotaMeterRows rows={selected.current.rows} primary />
            </div>
          ) : selected.currentExpired ? (
            <div role="status" className="mt-1 truncate px-2 text-subtle">
              {msg("已重置，等待更新")}
            </div>
          ) : null}

          {selected.others.length > 0 && (
            <div
              id={panelId}
              aria-hidden={!expanded}
              inert={!expanded || undefined}
              className={`grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none ${
                expanded ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
              }`}
            >
              <div className="min-h-0 overflow-hidden">
                <div className="relative ml-2.5 mt-2 max-h-[min(220px,35vh)] space-y-2.5 overflow-y-auto pl-3 pr-2">
                  <span
                    aria-hidden="true"
                    className="absolute bottom-1 left-0 top-0.5 w-px bg-line-default"
                  />
                  {selected.others.map((group) => (
                    <div key={group.key} className="space-y-1.5">
                      <div
                        className="truncate font-medium text-muted"
                        title={group.rawName}
                      >
                        {group.label}
                      </div>
                      <QuotaMeterRows rows={group.rows} primary={false} />
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
