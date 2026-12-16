import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { calendarStats, type UsageDay } from "../usage";
import { formatUsd } from "../usage-pricing";
import { barLabel, formatShortCount, type UsageFocus } from "./UsageChart";

const Tile = memo(function Tile({ i, level, out, lit, rove, label }: { i: number; level: number; out: boolean; lit: boolean; rove: boolean; label: string }) {
  return (
    <button
      type="button"
      data-i={i}
      tabIndex={rove ? 0 : -1}
      className={`u-tile ${out ? "is-out" : ""} ${lit ? "is-lit" : ""}`}
      data-level={level}
      aria-label={label}
    />
  );
});

function levels(days: UsageDay[]): number[] {
  const sorted = days.filter((d) => d.tokens > 0).map((d) => d.tokens).sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  const cuts = sorted.length ? [at(0.25), at(0.5), at(0.75)] : [0, 0, 0];
  return days.map((d) => (d.tokens <= 0 ? 0 : d.tokens <= cuts[0] ? 1 : d.tokens <= cuts[1] ? 2 : d.tokens <= cuts[2] ? 3 : 4));
}

export function UsageHeatmap({
  days,
  rangeFrom,
  external,
  onFocus,
}: {
  days: UsageDay[];
  rangeFrom: number;
  external: UsageFocus | null;
  onFocus: (focus: UsageFocus | null) => void;
}) {
  const grid = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [rove, setRove] = useState(days.length - 1);
  const stats = useMemo(() => calendarStats(days), [days]);
  const levelOf = useMemo(() => levels(days), [days]);
  const labels = useMemo(
    () => days.map((d) => `${barLabel(d, true)}，${d.tokens > 0 ? `${d.tokens.toLocaleString("zh-CN")} Token` : "无记录"}`),
    [days],
  );
  const months = useMemo(() => {
    const out: { col: number; label: string }[] = [];
    let last = -1;
    for (let col = 0; col * 7 < days.length; col++) {
      const month = new Date(days[col * 7].from).getMonth();
      if (month !== last) {
        if (last !== -1 || new Date(days[col * 7].from).getDate() <= 7) out.push({ col, label: `${month + 1}月` });
        last = month;
      }
    }
    return out;
  }, [days]);
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = scroll.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      el.scrollLeft = el.scrollWidth;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const set = (i: number | null) => {
    setHover(i);
    onFocus(i === null ? null : { from: days[i].from, to: days[i].to });
  };
  const indexOf = (target: EventTarget | null) => {
    const raw = (target as HTMLElement | null)?.closest?.("[data-i]")?.getAttribute("data-i");
    return raw === null || raw === undefined ? null : Number(raw);
  };
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const i = indexOf(event.target);
    if (i === null) return;
    const step = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -7, ArrowRight: 7 }[event.key as "ArrowUp"];
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      set(null);
      (event.target as HTMLElement).blur();
    } else if (step) {
      event.preventDefault();
      const next = Math.max(0, Math.min(days.length - 1, i + step));
      setRove(next);
      set(next);
      grid.current?.querySelector<HTMLElement>(`[data-i="${next}"]`)?.focus();
    }
  };

  const externalIdx = useMemo(() => {
    if (!external) return null;
    return days.reduce<number[]>((acc, d, i) => (d.from >= external.from && d.from <= external.to ? [...acc, i] : acc), []);
  }, [external, days]);
  const litSet = useMemo(() => new Set(externalIdx ?? []), [externalIdx]);
  const shown = hover !== null ? days[hover] : null;

  return (
    <div className="u-heat">
      <div className="u-heat-scroll" ref={scroll}>
        <div className="u-heat-body">
          <div className="u-heat-months" aria-hidden="true">
            {months.map((m) => (
              <span key={m.col} style={{ gridColumn: m.col + 1 }}>
                {m.label}
              </span>
            ))}
          </div>
          <div className="u-heat-weekdays" aria-hidden="true">
            <span style={{ gridRow: 1 }}>一</span>
            <span style={{ gridRow: 3 }}>三</span>
            <span style={{ gridRow: 5 }}>五</span>
          </div>
          <div
            ref={grid}
            className="u-heat-grid"
            role="group"
            aria-label="活动热力图，可用方向键浏览每一天"
            onPointerOver={(e: PointerEvent) => {
              const i = indexOf(e.target);
              if (i !== null && i !== hover) set(i);
            }}
            onPointerLeave={() => set(null)}
            onFocus={(e) => {
              const i = indexOf(e.target);
              if (i !== null) {
                setRove(i);
                set(i);
              }
            }}
            onBlur={() => set(null)}
            onKeyDown={onKey}
          >
            {days.map((day, i) => (
              <Tile key={day.from} i={i} level={levelOf[i]} out={day.from < rangeFrom} lit={litSet.has(i) || hover === i} rove={i === rove} label={labels[i]} />
            ))}
          </div>
        </div>
      </div>
      <div className="u-heat-foot">
        <span className="u-heat-detail" aria-live="polite">
          {shown ? (
            <>
              <b>{barLabel(shown, true)}</b>
              {shown.tokens > 0 ? (
                <>
                  {` · ${shown.tokens.toLocaleString("zh-CN")} Token`}
                  {shown.requests > 0 ? ` · ${formatShortCount(shown.requests)} 次` : ""}
                  {shown.costUsd > 0 ? ` · ${formatUsd(shown.costUsd)}` : ""}
                </>
              ) : (
                " · 无记录"
              )}
            </>
          ) : (
            <>
              活跃 <b>{stats.active}</b> 天 · 最长连续 <b>{stats.longest}</b> 天 · 当前连续 <b>{stats.current}</b> 天
            </>
          )}
        </span>
        <span className="u-heat-legend" aria-hidden="true">
          少
          {[0, 1, 2, 3, 4].map((l) => (
            <i key={l} className="u-tile u-tile-key" data-level={l} />
          ))}
          多
        </span>
      </div>
    </div>
  );
}
