import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useNow } from "./use-now";
import { useApp } from "../app-store";
import { bridge } from "../bridge";
import type { PluginId } from "../harness";
import {
  filterUsageRows,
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
  IconSidebar,
  IconSliders,
  IconX,
} from "./Icons";
import { UsageAgents } from "./UsageAgents";
import { formatShortCount, formatTokens, UsageChart, type UsageFocus } from "./UsageChart";
import { UsageHeatmap } from "./UsageHeatmap";
import "./usage.css";

const SOURCE_KEY = "helm.usage.source";
const OPT_IN_NOTE = "只读 Claude Code、Codex、Google Antigravity、Pi 本机会话中的历史用量；同一智能体优先采用本机记录。";
const RANGES: { value: UsageRange; label: string; title: string }[] = [
  { value: 7, label: "7 天", title: "近 7 天" },
  { value: 30, label: "30 天", title: "近 30 天" },
  { value: 90, label: "90 天", title: "近 90 天" },
  { value: "all", label: "历史", title: "全部历史" },
];
const DIMENSIONS: { value: UsageDimension; label: string }[] = [
  { value: "model", label: "模型" },
  { value: "project", label: "项目" },
  { value: "agent", label: "智能体" },
  { value: "type", label: "类型" },
];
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
  const collapsed = useApp((s) => s.workspace.sidebarCollapsed);
  const stored = useUsage((s) => s.rows);
  const storageError = useUsage((s) => s.storageError);
  const [range, setRange] = useState<UsageRange>(90);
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
    const obs = new MutationObserver(() => setColorMode(readColorMode()));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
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

  const themeVars = useMemo(() => usageThemeVars(themeConfig, colorMode), [themeConfig, colorMode]);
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
    setRange(next);
    if (next === "all") setUnit(allSpanDays > 90 ? "week" : "day");
    else if (range === "all") setUnit("day");
  };

  const filteredRows = useMemo(() => filterUsageRows(allRows, filter), [allRows, filter]);
  const fullSummary = useMemo(
    () => summarizeUsage(allRows, now, range, unit),
    [allRows, now, range, unit, pricingVersion],
  );
  const summary = useMemo(
    () => (filter ? summarizeUsage(filteredRows, now, range, unit) : fullSummary),
    [filter, filteredRows, fullSummary, now, range, unit, pricingVersion],
  );
  const calendar = useMemo(() => usageCalendar(filteredRows, now), [filteredRows, now, pricingVersion]);
  const fullCalendarTotal = useMemo(
    () => usageCalendar(allRows, now).reduce((sum, d) => sum + d.tokens, 0),
    [allRows, now],
  );
  const from = rangeStart(now, range);

  useEffect(() => setFocus(null), [range, unit, filter]);
  const chartFocus = useCallback((f: UsageFocus | null) => setFocus(f && { ...f, origin: "chart" }), []);
  const calendarFocus = useCallback((f: UsageFocus | null) => setFocus(f && { ...f, origin: "calendar" }), []);

  const activeFilterLabel = useMemo(() => {
    if (!filter) return null;
    const hit = fullSummary.breakdown[filter.dim].find((i) => i.key === filter.value);
    const dimTitle = DIMENSIONS.find((d) => d.value === filter.dim)?.label ?? "";
    return `${dimTitle}：${hit?.label ?? filter.value}`;
  }, [filter, fullSummary]);

  const peak = summary.hours.reduce((best, v, i) => (v > summary.hours[best] ? i : best), 0);
  const peakShare = summary.total ? summary.hours[peak] / summary.total : 0;
  const hourLabel = (h: number) => `${String(h).padStart(2, "0")}:00 – ${String((h + 1) % 24).padStart(2, "0")}:00`;
  const shown = hourHover ?? peak;
  const loading = source === "history" && load.status === "loading";
  const pluginNames = eligible.length > 0;
  const hasData = allRows.some((r) => r.tokens > 0) || fullCalendarTotal > 0 || fullSummary.total > 0;
  const rangeMeta = RANGES.find((r) => r.value === range) ?? RANGES[2];

  const status = loading
    ? "正在读取本机记录…"
    : pluginLoading
      ? "正在读取插件历史…"
      : source === "history" && load.status === "error"
        ? "本机记录读取失败"
        : history?.partial
          ? "部分本机记录未能读取"
          : pluginFailed
            ? "插件历史读取失败"
            : source === "local" && storageError
              ? "无法保存用量"
              : "";

  const activeDaysDivisor = Math.max(1, summary.activeDays);
  const avgDailyTokens = summary.total / activeDaysDivisor;
  const avgDailyReqs = summary.requests / activeDaysDivisor;
  const avgTokensPerReq = summary.requests > 0 ? summary.total / summary.requests : 0;
  const avgCostPerReq = summary.requests > 0 && summary.costUsd > 0 ? summary.costUsd / summary.requests : 0;

  const compTotal = summary.cacheRead + summary.input + summary.cacheWrite + summary.output;
  const compParts = compTotal > 0
    ? [
        { label: "缓存读取", value: summary.cacheRead, color: "var(--u-cache-0)" },
        { label: "普通输入", value: summary.input, color: "var(--u-cache-1)" },
        { label: "缓存写入", value: summary.cacheWrite, color: "var(--u-cache-2)" },
        { label: "输出", value: summary.output, color: "var(--u-cache-3)" },
      ].filter((p) => p.value > 0)
    : [];

  return (
    <div className="@container relative flex min-h-0 flex-1">
      <section className="usage flex min-w-0 flex-1 flex-col" style={themeVars as CSSProperties}>
        <header data-tauri-drag-region className={`u-bar-top ${collapsed ? "pl-[76px]" : ""}`}>
          {collapsed && (
            <button className="u-ghost" onClick={() => useApp.getState().toggleSidebarCollapsed()} aria-label="展开侧边栏">
              <IconSidebar size={16} />
            </button>
          )}
          <button className="u-ghost" onClick={() => useApp.getState().leaveTasks()}>
            <IconArrowLeft size={15} />
            返回
          </button>
          <i className="u-divider" aria-hidden="true" />
          <h1 className="u-title">用量</h1>
          {preview && !empty && <span className="u-badge">示例</span>}
          {activeFilterLabel && (
            <button
              type="button"
              className="u-filter-chip"
              onClick={() => setFilter(null)}
              title="点击清除筛选"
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
                  重试
                </button>
              )}
            </span>
          )}

          {hasData && (
            <div role="group" aria-label="时间范围" className="u-range-seg">
              {RANGES.map((r) => (
                <button
                  key={r.value}
                  type="button"
                  aria-pressed={range === r.value}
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
              title="切换或自定义看板配色"
            >
              <i className="u-palette-dot" />
              <IconSliders size={13} />
              <span className="u-hide-xs">配色</span>
            </button>
            {paletteOpen && (
              <div
                role="dialog"
                aria-label="用量看板配色设置"
                className="popover-panel u-palette-pop"
                onKeyDown={(e) => e.key === "Escape" && setPaletteOpen(false)}
              >
                <div className="u-pal-head">
                  <span>主题预设</span>
                  {resolvedPalette.hasOverrides && (
                    <button type="button" className="u-link text-[11.5px]" onClick={resetCustomColors}>
                      重置自定义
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
                  <span>自定义颜色（{colorMode === "dark" ? "深色" : "浅色"}）</span>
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
                            aria-label={`${label}颜色`}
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
              aria-label="刷新本机记录"
              title="刷新本机记录与价格表"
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
              {source === "history" ? (pluginReady.size ? "本机 + 插件" : "本机 + Helm") : pluginReady.size ? "Helm + 插件" : "仅 Helm"}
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
                    <span className="flex-1 text-left">{value === "local" ? "仅 Helm" : "本机 + Helm"}</span>
                    {source === value && <IconCheck size={14} />}
                  </button>
                ))}
                {confirm && (
                  <div className="u-optin">
                    <p>{OPT_IN_NOTE}</p>
                    <div className="flex justify-end gap-2">
                      <button className="u-ghost" onClick={() => setConfirm(false)}>
                        取消
                      </button>
                      <button className="u-solid" onClick={() => persist("history")}>
                        启用
                      </button>
                    </div>
                  </div>
                )}
                {pluginNames && (
                  <div className="u-plugins">
                    <span className="u-menu-title">插件历史</span>
                    {eligible.map((p) => {
                      const state = pluginLoads[p.id];
                      return (
                        <div key={p.id} className="u-plugin">
                          <span className="min-w-0 flex-1 truncate">{p.name}</span>
                          {state?.status === "loading" && <span className="u-muted-num">读取中…</span>}
                          {state?.status === "ready" && (
                            <button className="u-link" onClick={() => removePlugin(p.id)}>
                              移除
                            </button>
                          )}
                          {(!state || state.status === "error") && (
                            <button className="u-link" onClick={() => setPluginConfirm(p.id)}>
                              {state ? "重试" : "读取"}
                            </button>
                          )}
                        </div>
                      );
                    })}
                    {pluginConfirm && eligible.some((p) => p.id === pluginConfirm) && (
                      <div className="u-optin">
                        <p>
                          将启动「{eligible.find((p) => p.id === pluginConfirm)?.name}」查询近 90 天的用量汇总。插件以本机用户权限运行。
                        </p>
                        <div className="flex justify-end gap-2">
                          <button className="u-ghost" onClick={() => setPluginConfirm(null)}>
                            取消
                          </button>
                          <button
                            className="u-solid"
                            onClick={() => {
                              const target = eligible.find((p) => p.id === pluginConfirm);
                              if (target) readPlugin(target.id, target.version);
                            }}
                          >
                            仅本次读取
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
                <p className="u-menu-note">
                  仅读取本机聚合计数与模型/项目短名；费用按公开单价估算
                  {getRuntimePricingAsOf() ? `（价格更新至 ${getRuntimePricingAsOf()}）` : ""}。
                </p>
              </div>
            )}
          </div>
        </header>

        <div className="u-scroll">
          {!hasData && !loading && !pluginLoading ? (
            <div className="u-page">
              <div className="u-empty">
                <strong>还没有用量记录</strong>
                <span>在 Helm 里对话后，用量会出现在这里。</span>
                {source === "local" && (
                  <button
                    className="u-solid"
                    onClick={() => {
                      setMenu(true);
                      setConfirm(true);
                    }}
                  >
                    读取本机会话记录
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="u-board">
              {/* Top 4 KPI Cards */}
              <div className="u-kpis" aria-label="核心用量概览" aria-busy={loading}>
                <article className="u-card u-kpi">
                  <div className="u-kpi-head">
                    <span>Token</span>
                    <span>{rangeMeta.title}</span>
                  </div>
                  <div className="u-kpi-main">
                    <strong className="u-kpi-val">{formatShortCount(summary.total)}</strong>
                    <KpiSpark values={summary.sparkTokens} />
                  </div>
                  <div className="u-kpi-foot">
                    日均 <b>{formatShortCount(avgDailyTokens)}</b> · 活跃 {summary.activeDays} 天
                  </div>
                </article>

                <article className="u-card u-kpi">
                  <div className="u-kpi-head">
                    <span>请求数</span>
                    <span>{rangeMeta.title}</span>
                  </div>
                  <div className="u-kpi-main">
                    <strong className="u-kpi-val">
                      {summary.requests > 0 ? formatShortCount(summary.requests) : "—"}
                    </strong>
                    <KpiSpark values={summary.sparkRequests} />
                  </div>
                  <div className="u-kpi-foot">
                    {summary.requests > 0 ? (
                      <>
                        日均 <b>{formatShortCount(avgDailyReqs)}</b> 次 · {formatShortCount(avgTokensPerReq)}/次
                      </>
                    ) : (
                      "旧记录未含请求次数"
                    )}
                  </div>
                </article>

                <article className="u-card u-kpi">
                  <div className="u-kpi-head">
                    <span>估算费用</span>
                    <span>API 价</span>
                  </div>
                  <div className="u-kpi-main">
                    <strong className="u-kpi-val">
                      {summary.costUsd > 0 ? formatUsd(summary.costUsd) : summary.unpricedTokens > 0 ? "无价格" : "$0"}
                    </strong>
                    <KpiSpark values={summary.sparkCost} />
                  </div>
                  <div className="u-kpi-foot">
                    {avgCostPerReq > 0 ? <>单次 <b>{formatUsd(avgCostPerReq)}</b></> : "按公开单价估算"}
                    {summary.unpricedTokens > 0 && (
                      <>
                        {" · "}
                        <span className="u-dashed" title="包含未知或自定义模型，未计入估算费用">
                          {formatShortCount(summary.unpricedTokens)} 无价
                        </span>
                      </>
                    )}
                  </div>
                </article>

                <article className="u-card u-kpi">
                  <div className="u-kpi-head">
                    <span>来自缓存</span>
                    <span>Token 构成</span>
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
                          : "暂无构成明细"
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
                        <b className="u-ok-text">省 {formatUsd(summary.savedUsd)}</b>
                        {" · "}读 {formatShortCount(summary.cacheRead)} / 写 {formatShortCount(summary.cacheWrite)}
                      </>
                    ) : summary.hasBreakdown ? (
                      <>
                        读 <b>{formatShortCount(summary.cacheRead)}</b> · 写 {formatShortCount(summary.cacheWrite)}
                      </>
                    ) : (
                      "旧记录未含缓存明细"
                    )}
                  </div>
                </article>
              </div>

              {/* Trend Chart */}
              <section className="u-card u-trend" aria-label="用量趋势" aria-busy={loading}>
                <div className="u-card-head">
                  <div className="u-trend-title">
                    <h2>用量趋势</h2>
                    <span className="u-legend">
                      <i className="u-key-bar" />
                      用量
                      <i className="u-key-line" />
                      {unit === "day" ? "7 日均线" : "3 周均线"}
                    </span>
                  </div>
                  <div
                    role="group"
                    aria-label="聚合粒度"
                    className="u-switch"
                    style={{ ["--idx" as string]: unit === "day" ? 0 : 1 }}
                  >
                    <i aria-hidden="true" />
                    {(["day", "week"] as const).map((u) => (
                      <button key={u} aria-pressed={unit === u} onClick={() => setUnit(u)}>
                        {u === "day" ? "每日" : "每周"}
                      </button>
                    ))}
                  </div>
                </div>
                <UsageChart
                  bars={summary.bars}
                  mean={summary.mean}
                  unit={unit}
                  revealKey={`${range}-${unit}-${history ? "h" : "l"}-${filter?.dim ?? ""}-${filter?.value ?? ""}`}
                  external={focus?.origin === "calendar" ? focus : null}
                  onFocus={chartFocus}
                />
              </section>

              {/* Multi-dimension Distribution Card */}
              <section className="u-card u-dist" aria-label="用量分布">
                <div className="u-card-head">
                  <h2>分布</h2>
                  <div role="tablist" aria-label="分布维度" className="u-dim-seg">
                    {DIMENSIONS.map((d) => (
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
              <section className="u-card u-heatmap" aria-label="活动热力图">
                <div className="u-card-head">
                  <h2>活动热力图</h2>
                  <span className="u-count">近一年</span>
                </div>
                <UsageHeatmap
                  days={calendar}
                  rangeFrom={from}
                  external={focus?.origin === "chart" ? focus : null}
                  onFocus={calendarFocus}
                />
              </section>

              {/* Active Hours */}
              <aside className="u-card u-insight" aria-label="活跃时段">
                <div className="u-card-head">
                  <h2>活跃时段</h2>
                  <span className="u-count">高峰 {Math.round(peakShare * 100)}%</span>
                </div>
                {summary.total > 0 ? (
                  <>
                    <p className="u-peak">{hourLabel(shown)}</p>
                    <p className="u-peak-sub">
                      {hourHover === null ? "最活跃" : "该时段"} · {formatTokens(summary.hours[shown])} Token
                      {hourHover !== null && ` · ${Math.round((summary.hours[shown] / summary.total) * 100)}%`}
                    </p>
                    <div className="u-hours" onPointerLeave={() => setHourHover(null)}>
                      {summary.hours.map((v, h) => (
                        <button
                          key={h}
                          className={`u-hour ${h === peak ? "is-peak" : ""}`}
                          aria-label={`${hourLabel(h)}，${v.toLocaleString("zh-CN")} Token`}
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
                  <p className="u-none">所选范围内没有记录</p>
                )}
              </aside>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
