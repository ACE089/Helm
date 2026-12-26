import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useNow } from "./use-now";
import { useApp } from "../app-store";
import { bridge } from "../bridge";
import type { PluginId } from "../harness";
import { msg, useUiLanguage } from "../locale";
import {
  filterUsageRows,
  isSameLocalDay,
  localDayStart,
  overlayPluginUsage,
  rangeStart,
  selectUsage,
  summarizeUsage,
  usageCalendar,
  useUsage,
  type UsageBucket,
  type UsageDimension,
  type UsageFilter,
  type UsageHistory,
  type UsageRange,
  type UsageUnit,
} from "../usage";
import { formatUsd, getRuntimePricingAsOf, setRuntimePricingCatalog } from "../usage-pricing";
import {
  loadUsageTheme,
  resolveUsagePalette,
  saveUsageTheme,
  USAGE_COLOR_FIELDS,
  USAGE_PRESETS,
  usageThemeVars,
  type UsageColorKey,
  type UsageColorMode,
  type UsagePaletteId,
  type UsageThemeConfig,
} from "../usage-theme";
import {
  IconArrowLeft,
  IconCheck,
  IconChevronDown,
  IconRefresh,
  IconSliders,
  IconX,
} from "./Icons";
import { UsageAgents } from "./UsageAgents";
import { barLabel, formatShortCount, formatTokens, UsageChart, type UsageFocus } from "./UsageChart";
import { UsageHeatmap } from "./UsageHeatmap";
import "./usage.css";

const SOURCE_KEY = "helm.usage.source";

function renderRich(text: string, slots: Record<string, ReactNode>): ReactNode[] {
  return text.split(/(\u0001[a-z]+\u0001)/g).map((part, i) => {
    const match = part.match(/^\u0001([a-z]+)\u0001$/);
    return match ? <Fragment key={i}>{slots[match[1]]}</Fragment> : part;
  });
}

function usageRanges(): { value: UsageRange; label: string; title: string }[] {
  return [
    { value: 1, label: msg("今日"), title: msg("今日") },
    { value: 7, label: msg("7 天"), title: msg("近 7 天") },
    { value: 30, label: msg("30 天"), title: msg("近 30 天") },
    { value: 90, label: msg("90 天"), title: msg("近 90 天") },
    { value: "all", label: msg("历史"), title: msg("全部历史") },
  ];
}

function usageDimensions(): { value: UsageDimension; label: string }[] {
  return [
    { value: "model", label: msg("模型") },
    { value: "project", label: msg("项目") },
    { value: "agent", label: msg("智能体") },
    { value: "type", label: msg("类型") },
  ];
}
const preview =
  import.meta.env.DEV &&
  typeof window !== "undefined" &&
  !("__TAURI_INTERNALS__" in window) &&
  !import.meta.env.MODE.includes("test");

type Source = "local" | "history";
type PluginLoad = { status: "loading" | "ready" | "error"; version: string; rows: UsageBucket[] };
type Load = { status: "idle" | "loading" | "ready" | "error"; data: UsageHistory | null };

function savedSource(): Source {
  try {
    return localStorage.getItem(SOURCE_KEY) === "history" ? "history" : "local";
  } catch {
    return "local";
  }
}

function readColorMode(): UsageColorMode {
  if (typeof document === "undefined") return "light";
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

function readGlassMode(): boolean {
  if (typeof document === "undefined") return false;
  const reduced =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-transparency: reduce)").matches;
  return !reduced && document.documentElement.getAttribute("data-material") === "glass";
}

function KpiSpark({ values }: { values: number[] }) {
  const max = Math.max(1, ...values);
  const lastActive = values.reduce((idx, v, i) => (v > 0 ? i : idx), values.length - 1);
  return (
    <svg viewBox="0 0 88 26" className="u-spark" aria-hidden="true">
      {values.map((v, i) => {
        const slot = 88 / Math.max(1, values.length);
        const bw = Math.max(1.8, Math.min(3.4, slot * 0.65));
        const bh = v > 0 ? Math.max(2.5, (v / max) * 24) : 1.5;
        const x = i * slot + (slot - bw) / 2;
        const hot = v > 0 && i === lastActive;
        return (
          <rect
            key={i}
            x={x.toFixed(2)}
            y={(26 - bh).toFixed(2)}
            width={bw.toFixed(2)}
            height={bh.toFixed(2)}
            rx={1}
            className={hot ? "u-spark-hot" : v > 0 ? "u-spark-bar" : "u-spark-zero"}
          />
        );
      })}
    </svg>
  );
}

export function UsageDashboard() {
  const lang = useUiLanguage();
  const stored = useUsage((s) => s.rows);
  const storageError = useUsage((s) => s.storageError);
  const [range, setRange] = useState<UsageRange>(90);
  const [selectedDay, setSelectedDay] = useState<number | null>(null);
  const [unit, setUnit] = useState<UsageUnit>("day");
  const [dimension, setDimension] = useState<UsageDimension>("model");
  const [filter, setFilter] = useState<UsageFilter>(null);
  const [source, setSource] = useState<Source>(savedSource);
  const [menu, setMenu] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [load, setLoad] = useState<Load>({ status: "idle", data: null });
  const [pricingVersion, setPricingVersion] = useState(0);
  const [demo, setDemo] = useState<UsageBucket[] | null>(null);
  const [themeConfig, setThemeConfig] = useState<UsageThemeConfig>(loadUsageTheme);
  const [colorMode, setColorMode] = useState<UsageColorMode>(readColorMode);
  const [glassMode, setGlassMode] = useState<boolean>(readGlassMode);
  const clock = useNow(60_000);
  const [loadedAt, setLoadedAt] = useState(0);
  const now = Math.max(clock, loadedAt);
  const setNow = setLoadedAt;
  const [focus, setFocus] = useState<(UsageFocus & { origin: "chart" | "calendar" }) | null>(null);
  const [hourHover, setHourHover] = useState<number | null>(null);
  const request = useRef(0);
  const plugins = useApp((s) => s.plugins);
  const [pluginLoads, setPluginLoads] = useState<Record<string, PluginLoad>>({});
  const [pluginConfirm, setPluginConfirm] = useState<PluginId | null>(null);
  const pluginSeq = useRef<Record<string, number>>({});
  const menuRoot = useRef<HTMLDivElement>(null);
  const paletteRoot = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const sync = () => {
      setColorMode(readColorMode());
      setGlassMode(readGlassMode());
    };
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-material"],
    });
    const reduced =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-transparency: reduce)")
        : null;
    reduced?.addEventListener?.("change", sync);
    return () => {
      obs.disconnect();
      reduced?.removeEventListener?.("change", sync);
    };
  }, []);

  const updateTheme = useCallback((updater: (prev: UsageThemeConfig) => UsageThemeConfig) => {
    setThemeConfig((prev) => {
      const next = updater(prev);
      saveUsageTheme(next);
      return next;
    });
  }, []);

  const selectPreset = (preset: UsagePaletteId) => {
    updateTheme((prev) => ({
      preset,
      overrides: { ...prev.overrides, [colorMode]: {} },
    }));
  };

  const setCustomColor = (key: UsageColorKey, value: string) => {
    updateTheme((prev) => ({
      ...prev,
      overrides: {
        ...prev.overrides,
        [colorMode]: { ...prev.overrides[colorMode], [key]: value },
      },
    }));
  };

  const resetCustomColors = () => {
    updateTheme((prev) => ({
      ...prev,
      overrides: { ...prev.overrides, [colorMode]: {} },
    }));
  };

  const themeVars = useMemo(
    () => usageThemeVars(themeConfig, colorMode, { glass: glassMode }),
    [themeConfig, colorMode, glassMode],
  );
  const resolvedPalette = useMemo(
    () => resolveUsagePalette(themeConfig, colorMode),
    [themeConfig, colorMode],
  );

  const empty = preview && new URLSearchParams(window.location.search).get("scenario") === "usage-empty";
  useEffect(() => {
    if (!preview || empty) return;
    let live = true;
    void import("../usage-demo").then((m) => live && setDemo(m.demoUsage(Date.now(), ["claude", "codex", "pi"], 1)));
    return () => {
      live = false;
    };
  }, [empty]);

  const eligible = useMemo(
    () => plugins.filter((p) => p.enabled && p.status === "ready" && p.capabilities.includes("usage.history")),
    [plugins],
  );

  useEffect(() => {
    const live = new Map(eligible.map((p) => [p.id as string, p.version]));
    setPluginLoads((current) => {
      const stale = Object.keys(current).filter((id) => live.get(id) !== current[id].version);
      if (!stale.length) return current;
      for (const id of stale) pluginSeq.current[id] = (pluginSeq.current[id] ?? 0) + 1;
      return Object.fromEntries(Object.entries(current).filter(([id]) => !stale.includes(id)));
    });
  }, [eligible]);

  const readPlugin = (id: PluginId, version: string) => {
    const seq = (pluginSeq.current[id] = (pluginSeq.current[id] ?? 0) + 1);
    setPluginConfirm(null);
    setPluginLoads((c) => ({ ...c, [id]: { status: "loading", version, rows: [] } }));
    bridge
      .pluginUsageHistory(id)
      .then((points) => {
        if (pluginSeq.current[id] !== seq) return;
        setNow(Date.now());
        setPluginLoads((c) => ({
          ...c,
          [id]: {
            status: "ready",
            version,
            rows: points.map((p) => ({ at: p.at, agent: id, tokens: p.tokens })),
          },
        }));
      })
      .catch(() => {
        if (pluginSeq.current[id] === seq) setPluginLoads((c) => ({ ...c, [id]: { status: "error", version, rows: [] } }));
      });
  };

  const removePlugin = (id: PluginId) => {
    pluginSeq.current[id] = (pluginSeq.current[id] ?? 0) + 1;
    setPluginLoads(({ [id]: _removed, ...rest }) => rest);
  };

  const pluginReady = useMemo(
    () => new Set(Object.entries(pluginLoads).filter(([, l]) => l.status === "ready").map(([id]) => id as PluginId)),
    [pluginLoads],
  );
  const pluginLoading = Object.values(pluginLoads).some((l) => l.status === "loading");
  const pluginFailed = Object.values(pluginLoads).some((l) => l.status === "error");

  const fetchPricing = useCallback((force = false) => {
    bridge
      .usagePricingCatalog?.(force)
      .then((catalog) => {
        if (!catalog) return;
        setRuntimePricingCatalog(catalog);
        setPricingVersion((v) => v + 1);
      })
      .catch(() => {
        /* fallback to built-in pricing table */
      });
  }, []);

  useEffect(() => {
    fetchPricing(false);
  }, [fetchPricing]);

  const fetchHistory = useCallback(() => {
    const id = ++request.current;
    setLoad((s) => ({ status: "loading", data: s.data }));
    bridge
      .usageHistory()
      .then((data) => {
        if (id !== request.current) return;
        setNow(Date.now());
        setLoad({ status: "ready", data });
      })
      .catch(() => {
        if (id === request.current) setLoad((s) => ({ status: "error", data: s.data }));
      });
  }, []);

  useEffect(() => {
    if (source === "history") fetchHistory();
    else {
      request.current++;
      setLoad({ status: "idle", data: null });
    }
    return () => {
      request.current++;
    };
  }, [source, fetchHistory]);

  useEffect(() => {
    if (!menu && !paletteOpen) return;
    const close = (event: PointerEvent) => {
      if (menu && !menuRoot.current?.contains(event.target as Node)) {
        setMenu(false);
        setConfirm(false);
        setPluginConfirm(null);
      }
      if (paletteOpen && !paletteRoot.current?.contains(event.target as Node)) {
        setPaletteOpen(false);
      }
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [menu, paletteOpen]);

  const choose = (next: Source) => {
    if (next === "history" && source !== "history") {
      setConfirm(true);
      return;
    }
    if (next === source) {
      setMenu(false);
      return;
    }
    persist(next);
  };
  const persist = (next: Source) => {
    try {
      localStorage.setItem(SOURCE_KEY, next);
    } catch {
      /* choice stays for this visit only */
    }
    setSource(next);
    setMenu(false);
    setConfirm(false);
  };

  const local = preview ? (demo ?? []) : stored;
  const history = source === "history" ? load.data : null;
  const allRows = useMemo(() => {
    const base = history ? selectUsage(local, history.rows) : local;
    const fine = rangeStart(now, 90);
    const overlay = Object.values(pluginLoads).flatMap((l) =>
      l.status === "ready" ? l.rows.filter((r) => r.at >= fine) : [],
    );
    return overlayPluginUsage(base, overlay);
  }, [local, history, pluginLoads, now]);

  const allSpanDays = useMemo(() => {
    let earliestAt = Infinity;
    for (const r of allRows) {
      if (r.tokens > 0 && r.at < earliestAt) earliestAt = r.at;
    }
    return Number.isFinite(earliestAt) ? Math.max(1, Math.round((now - earliestAt) / 86_400_000) + 1) : 30;
  }, [allRows, now]);

  const handleRangeChange = (next: UsageRange) => {
    setSelectedDay(null);
    setRange(next);
    if (next === "all") setUnit(allSpanDays > 90 ? "week" : "day");
    else if (range === "all") setUnit("day");
  };

  const handleSelectDay = useCallback(
    (dayStartMs: number) => {
      const picked = localDayStart(dayStartMs);
      if (isSameLocalDay(picked, now)) {
        setSelectedDay(null);
        setRange(1);
        return;
      }
      setSelectedDay((prev) => (prev !== null && isSameLocalDay(prev, picked) ? null : picked));
    },
    [now],
  );

  const todayStart = localDayStart(now);
  const activeSingleDay = selectedDay !== null ? localDayStart(selectedDay) : range === 1 ? todayStart : null;
  const isSingleDay = activeSingleDay !== null;
  const effectiveUnit: UsageUnit = isSingleDay ? "hour" : unit;

  const filteredRows = useMemo(() => filterUsageRows(allRows, filter), [allRows, filter]);
  const fullSummary = useMemo(
    () => summarizeUsage(allRows, now, range, effectiveUnit, selectedDay),
    [allRows, now, range, effectiveUnit, selectedDay, pricingVersion, lang],
  );
  const summary = useMemo(
    () => (filter ? summarizeUsage(filteredRows, now, range, effectiveUnit, selectedDay) : fullSummary),
    [filter, filteredRows, fullSummary, now, range, effectiveUnit, selectedDay, pricingVersion, lang],
  );
  const calendar = useMemo(() => usageCalendar(filteredRows, now), [filteredRows, now, pricingVersion]);
  const fullCalendarTotal = useMemo(
    () => usageCalendar(allRows, now).reduce((sum, d) => sum + d.tokens, 0),
    [allRows, now],
  );
  const from = activeSingleDay ?? rangeStart(now, range);
  const to = activeSingleDay ?? Infinity;

  useEffect(() => setFocus(null), [range, unit, filter, selectedDay]);
  const chartFocus = useCallback((f: UsageFocus | null) => setFocus(f && { ...f, origin: "chart" }), []);
  const calendarFocus = useCallback((f: UsageFocus | null) => setFocus(f && { ...f, origin: "calendar" }), []);

  const ranges = useMemo(() => usageRanges(), [lang]);
  const dimensions = useMemo(() => usageDimensions(), [lang]);

  const activeFilterLabel = useMemo(() => {
    if (!filter) return null;
    const hit = fullSummary.breakdown[filter.dim].find((i) => i.key === filter.value);
    const dimTitle = dimensions.find((d) => d.value === filter.dim)?.label ?? "";
    return msg("{dimension}：{label}", { dimension: dimTitle, label: hit?.label ?? filter.value });
  }, [filter, fullSummary, dimensions]);

  const peak = summary.hours.reduce((best, v, i) => (v > summary.hours[best] ? i : best), 0);
  const peakShare = summary.total ? summary.hours[peak] / summary.total : 0;
  const hourLabel = (h: number) => `${String(h).padStart(2, "0")}:00 – ${String((h + 1) % 24).padStart(2, "0")}:00`;
  const shown = hourHover ?? peak;
  const loading = source === "history" && load.status === "loading";
  const pluginNames = eligible.length > 0;
  const hasData = allRows.some((r) => r.tokens > 0) || fullCalendarTotal > 0 || fullSummary.total > 0;
  const rangeMeta = ranges.find((r) => r.value === range) ?? ranges[3];
  const selectedDayLabel = useMemo(
    () => (selectedDay !== null ? barLabel({ from: selectedDay, to: selectedDay }, true) : null),
    [selectedDay, lang],
  );
  const periodTitle = selectedDay !== null ? barLabel({ from: selectedDay, to: selectedDay }, false) : rangeMeta.title;

  const status = loading
    ? msg("正在读取本机记录…")
    : pluginLoading
      ? msg("正在读取插件历史…")
      : source === "history" && load.status === "error"
        ? msg("本机记录读取失败")
        : history?.partial
          ? msg("部分本机记录未能读取")
          : pluginFailed
            ? msg("插件历史读取失败")
            : source === "local" && storageError
              ? msg("无法保存用量")
              : "";

  const activeDaysDivisor = Math.max(1, summary.activeDays);
  const activeHoursDivisor = Math.max(1, summary.activeHours);
  const avgDailyTokens = summary.total / activeDaysDivisor;
  const avgHourlyTokens = summary.total / activeHoursDivisor;
  const avgDailyReqs = summary.requests / activeDaysDivisor;
  const avgHourlyReqs = summary.requests / activeHoursDivisor;
  const avgTokensPerReq = summary.requests > 0 ? summary.total / summary.requests : 0;
  const avgCostPerReq = summary.requests > 0 && summary.costUsd > 0 ? summary.costUsd / summary.requests : 0;

  const compTotal = summary.cacheRead + summary.input + summary.cacheWrite + summary.output;
  const compParts = compTotal > 0
    ? [
        { label: msg("缓存读取"), value: summary.cacheRead, color: "var(--u-cache-0)" },
        { label: msg("普通输入"), value: summary.input, color: "var(--u-cache-1)" },
        { label: msg("缓存写入"), value: summary.cacheWrite, color: "var(--u-cache-2)" },
        { label: msg("输出"), value: summary.output, color: "var(--u-cache-3)" },
      ].filter((p) => p.value > 0)
    : [];
  const pricingAsOf = getRuntimePricingAsOf();

  return (
    <div className="@container relative flex min-h-0 flex-1">
      <section className="usage flex min-w-0 flex-1 flex-col" style={themeVars as CSSProperties}>
        <header data-tauri-drag-region className="u-bar-top">
          <button className="u-ghost" onClick={() => useApp.getState().leaveTasks()}>
            <IconArrowLeft size={15} />
            {msg("返回")}
          </button>
          <i className="u-divider" aria-hidden="true" />
          <h1 className="u-title">{msg("用量")}</h1>
          {preview && !empty && <span className="u-badge">{msg("示例")}</span>}
          {selectedDayLabel && (
            <button
              type="button"
              className="u-filter-chip"
              onClick={() => setSelectedDay(null)}
              title={msg("点击返回时间范围")}
            >
              <span>{selectedDayLabel}</span>
              <IconX size={12} />
            </button>
          )}
          {activeFilterLabel && (
            <button
              type="button"
              className="u-filter-chip"
              onClick={() => setFilter(null)}
              title={msg("点击清除筛选")}
            >
              <span>{activeFilterLabel}</span>
              <IconX size={12} />
            </button>
          )}
          <div className="flex-1" />
          {status && (
            <span className="u-status" role="status">
              {status}
              {load.status === "error" && source === "history" && (
                <button className="u-link" onClick={fetchHistory}>
                  {msg("重试")}
                </button>
              )}
            </span>
          )}

          {hasData && (
            <div role="group" aria-label={msg("时间范围")} className="u-range-seg">
              {ranges.map((r) => (
                <button
                  key={r.value}
                  type="button"
                  aria-pressed={selectedDay === null && range === r.value}
                  onClick={() => handleRangeChange(r.value)}
                >
                  {r.label}
                </button>
              ))}
            </div>
          )}

          {/* Palette preset + customizer popover */}
          <div ref={paletteRoot} className="relative">
            <button
              type="button"
              className="u-ghost"
              aria-haspopup="dialog"
              aria-expanded={paletteOpen}
              onClick={() => {
                setPaletteOpen((o) => !o);
                setMenu(false);
              }}
              title={msg("切换或自定义看板配色")}
            >
              <i className="u-palette-dot" />
              <IconSliders size={13} />
              <span className="u-hide-xs">{msg("配色")}</span>
            </button>
            {paletteOpen && (
              <div
                role="dialog"
                aria-label={msg("用量看板配色设置")}
                className="popover-panel u-palette-pop"
                onKeyDown={(e) => e.key === "Escape" && setPaletteOpen(false)}
              >
                <div className="u-pal-head">
                  <span>{msg("主题预设")}</span>
                  {resolvedPalette.hasOverrides && (
                    <button type="button" className="u-link text-[11.5px]" onClick={resetCustomColors}>
                      {msg("重置自定义")}
                    </button>
                  )}
                </div>
                <div className="u-preset-grid">
                  {USAGE_PRESETS.map((preset) => {
                    const c = preset[colorMode];
                    const active = themeConfig.preset === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        className={`u-preset-btn ${active ? "is-active" : ""}`}
                        onClick={() => selectPreset(preset.id)}
                      >
                        <span className="u-preset-dots" aria-hidden="true">
                          <i style={{ background: c.bar }} />
                          <i style={{ background: c.barHot }} />
                          <i style={{ background: c.line }} />
                          <i style={{ background: c.ok }} />
                        </span>
                        <span className="u-preset-name">{preset.name}</span>
                        {active && <IconCheck size={13} className="shrink-0" />}
                      </button>
                    );
                  })}
                </div>
                <div className="u-pal-head u-pal-custom-head">
                  <span>{colorMode === "dark" ? msg("自定义颜色（深色）") : msg("自定义颜色（浅色）")}</span>
                </div>
                <div className="u-custom-grid">
                  {USAGE_COLOR_FIELDS.map(({ key, label }) => {
                    const value = resolvedPalette.colors[key];
                    return (
                      <label key={key} className="u-color-chip">
                        <span className="u-color-swatch" style={{ background: value }}>
                          <input
                            type="color"
                            value={value}
                            aria-label={msg("{label}颜色", { label })}
                            onChange={(e) => setCustomColor(key, e.target.value)}
                          />
                        </span>
                        <span className="u-color-label">{label}</span>
                        <span className="u-color-hex">{value}</span>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {source === "history" && (
            <button
              className="u-ghost"
              onClick={() => {
                fetchHistory();
                fetchPricing(true);
              }}
              disabled={loading}
              aria-label={msg("刷新本机记录")}
              title={msg("刷新本机记录与价格表")}
            >
              <IconRefresh size={14} className={loading ? "u-spin" : ""} />
            </button>
          )}

          <div ref={menuRoot} className="relative">
            <button
              className="u-ghost"
              aria-haspopup="menu"
              aria-expanded={menu}
              onClick={() => {
                setMenu((o) => !o);
                setPaletteOpen(false);
                setConfirm(false);
              }}
            >
              {source === "history" ? (pluginReady.size ? msg("本机 + 插件") : msg("本机 + Helm")) : pluginReady.size ? msg("Helm + 插件") : msg("仅 Helm")}
              <IconChevronDown size={13} />
            </button>
            {menu && (
              <div
                role="menu"
                className="popover-panel u-menu"
                onKeyDown={(e) => e.key === "Escape" && (setMenu(false), setConfirm(false))}
              >
                {(["local", "history"] as const).map((value) => (
                  <button
                    key={value}
                    role="menuitemradio"
                    aria-checked={source === value}
                    className="u-menu-item"
                    onClick={() => choose(value)}
                  >
                    <span className="flex-1 text-left">{value === "local" ? msg("仅 Helm") : msg("本机 + Helm")}</span>
                    {source === value && <IconCheck size={14} />}
                  </button>
                ))}
                {confirm && (
                  <div className="u-optin">
                    <p>{msg("只读 Claude Code、Codex、Google Antigravity、Pi 本机会话中的历史用量；同一智能体优先采用本机记录。")}</p>
                    <div className="flex justify-end gap-2">
                      <button className="u-ghost" onClick={() => setConfirm(false)}>
                        {msg("取消")}
                      </button>
                      <button className="u-solid" onClick={() => persist("history")}>
                        {msg("启用")}
                      </button>
                    </div>
                  </div>
                )}
                {pluginNames && (
                  <div className="u-plugins">
                    <span className="u-menu-title">{msg("插件历史")}</span>
                    {eligible.map((p) => {
                      const state = pluginLoads[p.id];
                      return (
                        <div key={p.id} className="u-plugin">
                          <span className="min-w-0 flex-1 truncate">{p.name}</span>
                          {state?.status === "loading" && <span className="u-muted-num">{msg("读取中…")}</span>}
                          {state?.status === "ready" && (
                            <button className="u-link" onClick={() => removePlugin(p.id)}>
                              {msg("移除")}
                            </button>
                          )}
                          {(!state || state.status === "error") && (
                            <button className="u-link" onClick={() => setPluginConfirm(p.id)}>
                              {state ? msg("重试") : msg("读取")}
                            </button>
                          )}
                        </div>
                      );
                    })}
                    {pluginConfirm && eligible.some((p) => p.id === pluginConfirm) && (
                      <div className="u-optin">
                        <p>
                          {msg("将启动「{name}」查询近 90 天的用量汇总。插件以本机用户权限运行。", {
                            name: eligible.find((p) => p.id === pluginConfirm)?.name ?? "",
                          })}
                        </p>
                        <div className="flex justify-end gap-2">
                          <button className="u-ghost" onClick={() => setPluginConfirm(null)}>
                            {msg("取消")}
                          </button>
                          <button
                            className="u-solid"
                            onClick={() => {
                              const target = eligible.find((p) => p.id === pluginConfirm);
                              if (target) readPlugin(target.id, target.version);
                            }}
                          >
                            {msg("仅本次读取")}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
                <p className="u-menu-note">
                  {pricingAsOf
                    ? msg("仅读取本机聚合计数与模型/项目短名；费用按公开单价估算（价格更新至 {date}）。", { date: pricingAsOf })
                    : msg("仅读取本机聚合计数与模型/项目短名；费用按公开单价估算。")}
                </p>
              </div>
            )}
          </div>
        </header>

        <div className="u-scroll">
          {!hasData && !loading && !pluginLoading ? (
            <div className="u-page">
              <div className="u-empty">
                <strong>{msg("还没有用量记录")}</strong>
                <span>{msg("在 Helm 里对话后，用量会出现在这里。")}</span>
                {source === "local" && (
                  <button
                    className="u-solid"
                    onClick={() => {
                      setMenu(true);
                      setConfirm(true);
                    }}
                  >
                    {msg("读取本机会话记录")}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="u-board">
              {/* Top 4 KPI Cards */}
              <div className="u-kpis" aria-label={msg("核心用量概览")} aria-busy={loading}>
                <article className="u-card u-kpi">
                  <div className="u-kpi-head">
                    <span>{msg("Token")}</span>
                    <span>{periodTitle}</span>
                  </div>
                  <div className="u-kpi-main">
                    <strong className="u-kpi-val">{formatShortCount(summary.total)}</strong>
                    <KpiSpark values={summary.sparkTokens} />
                  </div>
                  <div className="u-kpi-foot">
                    {isSingleDay
                      ? summary.total > 0
                        ? renderRich(
                            msg("时均 {avg} · 活跃 {hours} 小时", {
                              avg: "\u0001avg\u0001",
                              hours: summary.activeHours,
                            }),
                            { avg: <b>{formatShortCount(avgHourlyTokens)}</b> },
                          )
                        : msg("当日暂无记录")
                      : renderRich(
                          msg("日均 {avg} · 活跃 {days} 天", {
                            avg: "\u0001avg\u0001",
                            days: summary.activeDays,
                          }),
                          { avg: <b>{formatShortCount(avgDailyTokens)}</b> },
                        )}
                  </div>
                </article>

                <article className="u-card u-kpi">
                  <div className="u-kpi-head">
                    <span>{msg("请求数")}</span>
                    <span>{periodTitle}</span>
                  </div>
                  <div className="u-kpi-main">
                    <strong className="u-kpi-val">
                      {summary.requests > 0 ? formatShortCount(summary.requests) : "—"}
                    </strong>
                    <KpiSpark values={summary.sparkRequests} />
                  </div>
                  <div className="u-kpi-foot">
                    {summary.requests > 0
                      ? isSingleDay
                        ? renderRich(
                            msg("时均 {avg} 次 · {perReq}/次", {
                              avg: "\u0001avg\u0001",
                              perReq: formatShortCount(avgTokensPerReq),
                            }),
                            { avg: <b>{formatShortCount(avgHourlyReqs)}</b> },
                          )
                        : renderRich(
                            msg("日均 {avg} 次 · {perReq}/次", {
                              avg: "\u0001avg\u0001",
                              perReq: formatShortCount(avgTokensPerReq),
                            }),
                            { avg: <b>{formatShortCount(avgDailyReqs)}</b> },
                          )
                      : isSingleDay && summary.total === 0
                        ? msg("当日暂无记录")
                        : msg("旧记录未含请求次数")}
                  </div>
                </article>

                <article className="u-card u-kpi">
                  <div className="u-kpi-head">
                    <span>{msg("估算费用")}</span>
                    <span>{msg("API 价")}</span>
                  </div>
                  <div className="u-kpi-main">
                    <strong className="u-kpi-val">
                      {summary.costUsd > 0 ? formatUsd(summary.costUsd) : summary.unpricedTokens > 0 ? msg("无价格") : "$0"}
                    </strong>
                    <KpiSpark values={summary.sparkCost} />
                  </div>
                  <div className="u-kpi-foot">
                    {avgCostPerReq > 0
                      ? renderRich(msg("单次 {cost}", { cost: "\u0001cost\u0001" }), { cost: <b>{formatUsd(avgCostPerReq)}</b> })
                      : msg("按公开单价估算")}
                    {summary.unpricedTokens > 0 && (
                      <>
                        {" · "}
                        <span className="u-dashed" title={msg("包含未知或自定义模型，未计入估算费用")}>
                          {msg("{count} 无价", { count: formatShortCount(summary.unpricedTokens) })}
                        </span>
                      </>
                    )}
                  </div>
                </article>

                <article className="u-card u-kpi">
                  <div className="u-kpi-head">
                    <span>{msg("来自缓存")}</span>
                    <span>{msg("Token 构成")}</span>
                  </div>
                  <div className="u-kpi-main">
                    <strong className="u-kpi-val">
                      {summary.hasBreakdown ? `${Math.round(summary.cacheRate * 100)}%` : "—"}
                    </strong>
                    <div
                      className="u-comp-bar"
                      title={
                        compParts.length
                          ? compParts.map((p) => `${p.label} ${formatShortCount(p.value)}`).join(" · ")
                          : msg("暂无构成明细")
                      }
                    >
                      {compParts.length > 0 ? (
                        compParts.map((p) => (
                          <span
                            key={p.label}
                            style={{
                              width: `${Math.max(2, (p.value / compTotal) * 100)}%`,
                              background: p.color,
                            }}
                          />
                        ))
                      ) : (
                        <span style={{ width: "100%", background: "var(--u-bar)" }} />
                      )}
                    </div>
                  </div>
                  <div className="u-kpi-foot">
                    {summary.savedUsd > 0 ? (
                      <>
                        <b className="u-ok-text">{msg("省 {saved}", { saved: formatUsd(summary.savedUsd) })}</b>
                        {" · "}
                        {msg("读 {read} / 写 {write}", {
                          read: formatShortCount(summary.cacheRead),
                          write: formatShortCount(summary.cacheWrite),
                        })}
                      </>
                    ) : summary.hasBreakdown ? (
                      renderRich(
                        msg("读 {read} · 写 {write}", {
                          read: "\u0001read\u0001",
                          write: formatShortCount(summary.cacheWrite),
                        }),
                        { read: <b>{formatShortCount(summary.cacheRead)}</b> },
                      )
                    ) : (
                      msg("旧记录未含缓存明细")
                    )}
                  </div>
                </article>
              </div>

              {/* Trend Chart */}
              <section className="u-card u-trend" aria-label={msg("用量趋势")} aria-busy={loading}>
                <div className="u-card-head">
                  <div className="u-trend-title">
                    <h2>{msg("用量趋势")}</h2>
                    <span className="u-legend">
                      <i className="u-key-bar" />
                      {msg("用量")}
                      <i className="u-key-line" />
                      {effectiveUnit === "hour"
                        ? msg("3 小时均线")
                        : effectiveUnit === "day"
                          ? msg("7 日均线")
                          : msg("3 周均线")}
                    </span>
                  </div>
                  {isSingleDay ? (
                    <span className="u-count">{msg("按小时")}</span>
                  ) : (
                    <div
                      role="group"
                      aria-label={msg("聚合粒度")}
                      className="u-switch"
                      style={{ ["--idx" as string]: unit === "day" ? 0 : 1 }}
                    >
                      <i aria-hidden="true" />
                      {(["day", "week"] as const).map((u) => (
                        <button key={u} aria-pressed={unit === u} onClick={() => setUnit(u)}>
                          {u === "day" ? msg("每日") : msg("每周")}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <UsageChart
                  bars={summary.bars}
                  mean={summary.mean}
                  unit={effectiveUnit}
                  revealKey={`${range}-${selectedDay ?? ""}-${effectiveUnit}-${history ? "h" : "l"}-${filter?.dim ?? ""}-${filter?.value ?? ""}`}
                  external={focus?.origin === "calendar" ? focus : null}
                  onFocus={chartFocus}
                />
              </section>

              {/* Multi-dimension Distribution Card */}
              <section className="u-card u-dist" aria-label={msg("用量分布")}>
                <div className="u-card-head">
                  <h2>{msg("分布")}</h2>
                  <div role="tablist" aria-label={msg("分布维度")} className="u-dim-seg">
                    {dimensions.map((d) => (
                      <button
                        key={d.value}
                        type="button"
                        role="tab"
                        aria-selected={dimension === d.value}
                        onClick={() => setDimension(d.value)}
                      >
                        {d.label}
                      </button>
                    ))}
                  </div>
                </div>
                <UsageAgents
                  dimension={dimension}
                  items={fullSummary.breakdown[dimension]}
                  filter={filter}
                  onSelect={setFilter}
                />
              </section>

              {/* 1-year Heatmap */}
              <section className="u-card u-heatmap" aria-label={msg("活动热力图")}>
                <div className="u-card-head">
                  <h2>{msg("活动热力图")}</h2>
                  <span className="u-count">{msg("近一年")}</span>
                </div>
                <UsageHeatmap
                  days={calendar}
                  rangeFrom={from}
                  rangeTo={to}
                  selectedDay={activeSingleDay}
                  external={focus?.origin === "chart" ? focus : null}
                  onFocus={calendarFocus}
                  onSelectDay={handleSelectDay}
                />
              </section>

              {/* Active Hours */}
              <aside className="u-card u-insight" aria-label={msg("活跃时段")}>
                <div className="u-card-head">
                  <h2>{msg("活跃时段")}</h2>
                  <span className="u-count">{msg("高峰 {percent}%", { percent: Math.round(peakShare * 100) })}</span>
                </div>
                {summary.total > 0 ? (
                  <>
                    <p className="u-peak">{hourLabel(shown)}</p>
                    <p className="u-peak-sub">
                      {hourHover === null
                        ? msg("最活跃 · {tokens} Token", { tokens: formatTokens(summary.hours[shown]) })
                        : msg("该时段 · {tokens} Token · {percent}%", {
                            tokens: formatTokens(summary.hours[shown]),
                            percent: Math.round((summary.hours[shown] / summary.total) * 100),
                          })}
                    </p>
                    <div className="u-hours" onPointerLeave={() => setHourHover(null)}>
                      {summary.hours.map((v, h) => (
                        <button
                          key={h}
                          className={`u-hour ${h === peak ? "is-peak" : ""}`}
                          aria-label={msg("{range}，{count} Token", { range: hourLabel(h), count: v.toLocaleString(lang) })}
                          onPointerEnter={() => setHourHover(h)}
                          onFocus={() => setHourHover(h)}
                          onBlur={() => setHourHover(null)}
                        >
                          <i
                            style={{
                              height: `${v > 0 ? Math.max(6, (v / Math.max(1, summary.hours[peak])) * 100) : 0}%`,
                              ["--r" as string]: v / Math.max(1, summary.hours[peak]),
                            }}
                          />
                        </button>
                      ))}
                      {[0, 6, 12, 18].map((h) => (
                        <span key={h} className="u-hour-label" aria-hidden="true" style={{ gridColumn: h + 1 }}>
                          {String(h).padStart(2, "0")}
                        </span>
                      ))}
                    </div>
                  </>
                ) : (
                  <p className="u-none">{msg("所选范围内没有记录")}</p>
                )}
              </aside>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
