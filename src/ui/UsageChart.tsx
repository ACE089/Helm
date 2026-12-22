import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { msg, uiLanguage, useUiLanguage } from "../locale";
import type { UsageBar, UsageUnit } from "../usage";
import { formatUsd } from "../usage-pricing";

const PAD = { left: 44, right: 12, top: 14, bottom: 26 };
const TIP_HALF = 84;

export type UsageFocus = { from: number; to: number };

const isEastAsian = (lang: string) => lang.startsWith("zh") || lang.startsWith("ja") || lang.startsWith("ko");

export function formatTokens(n: number): string {
  const lang = uiLanguage();
  const unit = (v: number, suffix: string, sep: string) =>
    `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)}${sep}${suffix}`;
  if (isEastAsian(lang)) {
    if (n >= 1e8) return unit(n / 1e8, msg("亿"), " ");
    if (n >= 1e4) return unit(n / 1e4, msg("万"), " ");
  } else {
    if (n >= 1e9) return unit(n / 1e9, "B", "");
    if (n >= 1e6) return unit(n / 1e6, "M", "");
    if (n >= 1e3) return unit(n / 1e3, "K", "");
  }
  return Math.round(n).toLocaleString(lang);
}

export function formatShortCount(n: number): string {
  const lang = uiLanguage();
  const trim = (v: number) => (v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(1).replace(/\.0$/, ""));
  if (isEastAsian(lang)) {
    if (n >= 1e8) return `${trim(n / 1e8)}${msg("亿")}`;
    if (n >= 1e4) return `${trim(n / 1e4)}${msg("万")}`;
  } else {
    if (n >= 1e9) return `${trim(n / 1e9)}B`;
    if (n >= 1e6) return `${trim(n / 1e6)}M`;
    if (n >= 1e3) return `${trim(n / 1e3)}K`;
  }
  return Math.round(n).toLocaleString(lang);
}

function formatAxis(n: number): string {
  const lang = uiLanguage();
  const trim = (v: number) => String(Number(v.toFixed(2)));
  if (isEastAsian(lang)) {
    if (n >= 1e8) return `${trim(n / 1e8)}${msg("亿")}`;
    if (n >= 1e4) return `${trim(n / 1e4)}${msg("万")}`;
  } else {
    if (n >= 1e9) return `${trim(n / 1e9)}B`;
    if (n >= 1e6) return `${trim(n / 1e6)}M`;
    if (n >= 1e3) return `${trim(n / 1e3)}K`;
  }
  return Math.round(n).toLocaleString(lang);
}

function niceTicks(max: number): number[] {
  const rough = Math.max(max, 1) / 4;
  const pow = 10 ** Math.floor(Math.log10(rough));
  const step = Math.max(1, [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= rough) ?? pow * 10);
  const ticks: number[] = [];
  for (let k = 0; k <= 8 && k * step < max + step; k++) ticks.push(Math.round(k * step * 100) / 100);
  return ticks;
}

export function barLabel(bar: UsageFocus, long: boolean, unit?: UsageUnit): string {
  const lang = uiLanguage();
  if (unit === "hour") {
    const start = new Date(bar.from);
    const h = start.getHours();
    const hh = String(h).padStart(2, "0");
    if (!long) return `${hh}:00`;
    const nextHh = String((h + 1) % 24).padStart(2, "0");
    const nowYear = new Date().getFullYear();
    const showYear = start.getFullYear() !== nowYear;
    const dayText = new Intl.DateTimeFormat(lang, {
      ...(showYear ? { year: "numeric" } : {}),
      month: "short",
      day: "numeric",
    }).format(start);
    return `${dayText} · ${hh}:00 – ${nextHh}:00`;
  }
  const nowYear = new Date().getFullYear();
  const fromYear = new Date(bar.from).getFullYear();
  const toYear = new Date(bar.to).getFullYear();
  const showYear = fromYear !== nowYear || toYear !== nowYear;
  if (bar.from === bar.to) {
    if (long) {
      return new Intl.DateTimeFormat(lang, {
        ...(showYear ? { year: "numeric" } : {}),
        month: "short",
        day: "numeric",
        weekday: "short",
      }).format(bar.from);
    }
    return new Intl.DateTimeFormat(lang, {
      ...(showYear ? { year: "2-digit" } : {}),
      month: "numeric",
      day: "numeric",
    }).format(bar.from);
  }
  if (long) {
    const fmt = new Intl.DateTimeFormat(lang, {
      ...(showYear ? { year: "numeric" } : {}),
      month: "short",
      day: "numeric",
    });
    return `${fmt.format(bar.from)} – ${fmt.format(bar.to)}`;
  }
  return new Intl.DateTimeFormat(lang, {
    ...(showYear ? { year: "2-digit" } : {}),
    month: "numeric",
    day: "numeric",
  }).format(bar.from);
}

function curve(points: [number, number][]): string {
  const n = points.length;
  if (n === 0) return "";
  if (n === 1) return `M${points[0][0]},${points[0][1]}`;
  const dx = points.slice(1).map((p, i) => p[0] - points[i][0]);
  const slope = points.slice(1).map((p, i) => (p[1] - points[i][1]) / dx[i]);
  const tangent = points.map((_, i) => {
    if (i === 0) return slope[0];
    if (i === n - 1) return slope[n - 2];
    return slope[i - 1] * slope[i] <= 0 ? 0 : (slope[i - 1] + slope[i]) / 2;
  });
  for (let i = 0; i < n - 1; i++) {
    if (slope[i] === 0) {
      tangent[i] = 0;
      tangent[i + 1] = 0;
      continue;
    }
    const a = tangent[i] / slope[i];
    const b = tangent[i + 1] / slope[i];
    const h = Math.hypot(a, b);
    if (h > 3) {
      tangent[i] = (3 * a * slope[i]) / h;
      tangent[i + 1] = (3 * b * slope[i]) / h;
    }
  }
  let d = `M${points[0][0]},${points[0][1]}`;
  for (let i = 0; i < n - 1; i++) {
    const w = dx[i] / 3;
    d += `C${points[i][0] + w},${points[i][1] + tangent[i] * w} ${points[i + 1][0] - w},${points[i + 1][1] - tangent[i + 1] * w} ${points[i + 1][0]},${points[i + 1][1]}`;
  }
  return d;
}

export function UsageChart({
  bars,
  mean,
  unit,
  revealKey,
  external,
  onFocus,
}: {
  bars: UsageBar[];
  mean: number[];
  unit: UsageUnit;
  revealKey: string;
  external: UsageFocus | null;
  onFocus: (focus: UsageFocus | null) => void;
}) {
  const lang = useUiLanguage();
  const host = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 640, height: 220 });
  const [active, setActive] = useState<number | null>(null);
  const emitted = useRef(false);
  const { width, height } = size;

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const read = (w: number, h: number) =>
      setSize({ width: Math.max(240, Math.round(w)), height: Math.max(160, Math.round(h)) });
    read(el.clientWidth || 640, el.clientHeight || 220);
    const observer = new ResizeObserver(([entry]) => read(entry.contentRect.width, entry.contentRect.height));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => setActive(null), [bars]);

  const current = active !== null ? (bars[active] ?? null) : null;
  useEffect(() => {
    if (current) {
      onFocus({ from: current.from, to: current.to });
      emitted.current = true;
    } else if (emitted.current) {
      onFocus(null);
      emitted.current = false;
    }
  }, [current, onFocus]);

  const externalIndex = useMemo(() => {
    if (!external || unit === "hour") return null;
    const i = bars.findIndex((b) => external.from <= b.to && external.to >= b.from);
    return i < 0 ? null : i;
  }, [external, bars, unit]);
  const lens = current ? active : externalIndex;

  const geometry = useMemo(() => {
    const max = Math.max(1, ...bars.map((b) => b.tokens), ...mean);
    const ticks = niceTicks(max);
    const top = ticks[ticks.length - 1] || 1;
    const plotW = width - PAD.left - PAD.right;
    const plotH = height - PAD.top - PAD.bottom;
    const slot = plotW / Math.max(1, bars.length);
    const x = (i: number) => PAD.left + slot * (i + 0.5);
    const y = (v: number) => PAD.top + plotH * (1 - v / top);
    const barW = Math.max(1.5, Math.min(10, slot * 0.58));
    const path = curve(mean.map((v, i) => [x(i), y(v)]));
    const labels = new Set<number>();
    if (unit === "hour" && bars.length === 24) {
      const hourTicks = plotW >= 420 ? [0, 4, 8, 12, 16, 20, 23] : [0, 6, 12, 18, 23];
      for (const h of hourTicks) labels.add(h);
    } else {
      const count = bars.length === 1 ? 1 : Math.min(bars.length, Math.max(3, Math.floor(plotW / 96)));
      for (let k = 0; k < count; k++) labels.add(count === 1 ? 0 : Math.round((k * (bars.length - 1)) / (count - 1)));
    }
    return { ticks, slot, x, y, barW, path, labels: [...labels] };
  }, [bars, mean, width, height, unit]);

  const at = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const i = Math.floor((event.clientX - box.left - PAD.left) / geometry.slot);
    setActive(Math.max(0, Math.min(bars.length - 1, i)));
  };
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const last = bars.length - 1;
    const move = (to: number) => {
      event.preventDefault();
      setActive(Math.max(0, Math.min(last, to)));
    };
    if (event.key === "ArrowLeft") move((active ?? last + 1) - 1);
    else if (event.key === "ArrowRight") move((active ?? -1) + 1);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(last);
    else if (event.key === "Escape" && active !== null) {
      event.preventDefault();
      event.stopPropagation();
      setActive(null);
    }
  };

  const tipX = lens === null ? 0 : Math.max(TIP_HALF, Math.min(width - TIP_HALF, geometry.x(lens)));
  const tipY = lens === null ? 0 : Math.max(0, Math.min(height - 72, geometry.y(Math.max(bars[lens].tokens, mean[lens])) - 64));
  const tipMeta: string[] = [];
  if (current) {
    if (current.requests > 0) tipMeta.push(msg("{count} 次", { count: formatShortCount(current.requests) }));
    if (current.costUsd > 0) tipMeta.push(formatUsd(current.costUsd));
  }

  return (
    <div
      ref={host}
      className="u-chart"
      tabIndex={0}
      role="group"
      aria-label={msg("用量趋势图，可用左右方向键查看每个时段")}
      onPointerMove={at}
      onPointerDown={at}
      onPointerLeave={() => setActive(null)}
      onKeyDown={onKey}
      onFocus={() => setActive((i) => i ?? bars.length - 1)}
      onBlur={() => setActive(null)}
    >
      <svg width={width} height={height} aria-hidden="true" className="u-svg">
        {geometry.ticks.map((t) => (
          <g key={t}>
            <line x1={PAD.left} x2={width - PAD.right} y1={Math.round(geometry.y(t)) + 0.5} y2={Math.round(geometry.y(t)) + 0.5} className="u-grid" />
            <text x={PAD.left - 10} y={geometry.y(t)} className="u-tick" textAnchor="end" dominantBaseline="middle">
              {formatAxis(t)}
            </text>
          </g>
        ))}
        {geometry.labels.map((i) => (
          <text
            key={i}
            x={geometry.x(i)}
            y={height - 8}
            className="u-tick"
            textAnchor={bars.length === 1 ? "middle" : i === 0 ? "start" : i === bars.length - 1 ? "end" : "middle"}
          >
            {barLabel(bars[i], false, unit)}
          </text>
        ))}
        <g key={revealKey}>
          {bars.map((bar, i) => {
            const h = Math.max(0, geometry.y(0) - geometry.y(bar.tokens));
            const w = lens === null ? 0 : Math.exp(-(((i - lens) / 2.2) ** 2));
            return (
              <g key={bar.from} className="u-bar-in" style={{ ["--i" as string]: Math.min(i, 90) }}>
                <rect
                  className="u-bar"
                  x={geometry.x(i) - geometry.barW / 2}
                  y={geometry.y(0) - h}
                  width={geometry.barW}
                  height={h}
                  rx={Math.min(geometry.barW / 2, 3)}
                  style={{ ["--w" as string]: w.toFixed(3) }}
                />
              </g>
            );
          })}
          {bars.length > 1 ? (
            <path d={geometry.path} className="u-line" pathLength={1} />
          ) : (
            <circle cx={geometry.x(0)} cy={geometry.y(mean[0] ?? 0)} r={3.5} className="u-line-dot" />
          )}
        </g>
        {lens !== null && (
          <g className="u-focus">
            <line x1={geometry.x(lens)} x2={geometry.x(lens)} y1={PAD.top} y2={geometry.y(0)} className="u-guide" />
            <circle cx={geometry.x(lens)} cy={geometry.y(mean[lens])} r={4.5} className="u-dot" />
          </g>
        )}
      </svg>
      {current && lens !== null && (
        <div className="u-tip" style={{ left: tipX, top: tipY }}>
          <span className="u-tip-date">{barLabel(current, true, unit)}</span>
          <span className="u-tip-value">{msg("{count} Token", { count: current.tokens.toLocaleString(lang) })}</span>
          {tipMeta.length > 0 && <span className="u-tip-sub">{tipMeta.join(" · ")}</span>}
        </div>
      )}
      <span className="sr-only" aria-live="polite">
        {current ? msg("{label}，{count} Token", { label: barLabel(current, true, unit), count: current.tokens.toLocaleString(lang) }) : ""}
      </span>
      {unit === "week" && <span className="sr-only">{msg("按周聚合，周一为一周起点")}</span>}
    </div>
  );
}
