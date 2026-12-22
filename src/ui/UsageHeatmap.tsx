import { Fragment, memo, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { msg, useUiLanguage } from "../locale";
import { calendarStats, isSameLocalDay, localDayStart, type UsageDay } from "../usage";
import { formatUsd } from "../usage-pricing";
import { barLabel, formatShortCount, type UsageFocus } from "./UsageChart";

function renderRich(text: string, slots: Record<string, ReactNode>): ReactNode[] {
  return text.split(/(\u0001[a-z]+\u0001)/g).map((part, i) => {
    const match = part.match(/^\u0001([a-z]+)\u0001$/);
    return match ? <Fragment key={i}>{slots[match[1]]}</Fragment> : part;
  });
}

const Tile = memo(function Tile({ i, level, out, lit, selected, rove, label }: { i: number; level: number; out: boolean; lit: boolean; selected: boolean; rove: boolean; label: string }) {
  return (
    <button
      type="button"
      data-i={i}
      tabIndex={rove ? 0 : -1}
      aria-pressed={selected}
      className={`u-tile ${out ? "is-out" : ""} ${lit ? "is-lit" : ""} ${selected ? "is-selected" : ""}`}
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
  rangeTo = Infinity,
  selectedDay = null,
  external,
  onFocus,
  onSelectDay,
}: {
  days: UsageDay[];
  rangeFrom: number;
  rangeTo?: number;
  selectedDay?: number | null;
  external: UsageFocus | null;
  onFocus: (focus: UsageFocus | null) => void;
  onSelectDay?: (dayStartMs: number) => void;
}) {
  const lang = useUiLanguage();
  const grid = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [rove, setRove] = useState(days.length - 1);
  const stats = useMemo(() => calendarStats(days), [days]);
  const levelOf = useMemo(() => levels(days), [days]);
  const labels = useMemo(
    () =>
      days.map((d) =>
        d.tokens > 0
          ? msg("{label}，{count} Token", { label: barLabel(d, true), count: d.tokens.toLocaleString(lang) })
          : msg("{label}，无记录", { label: barLabel(d, true) }),
      ),
    [days, lang],
  );
  const months = useMemo(() => {
    const monthFmt = new Intl.DateTimeFormat(lang, { month: "short" });
    const out: { col: number; label: string }[] = [];
    let last = -1;
    for (let col = 0; col * 7 < days.length; col++) {
      const month = new Date(days[col * 7].from).getMonth();
      if (month !== last) {
        if (last !== -1 || new Date(days[col * 7].from).getDate() <= 7) out.push({ col, label: monthFmt.format(days[col * 7].from) });
        last = month;
      }
    }
    return out;
  }, [days, lang]);
  const weekdays = useMemo(() => {
    const fmt = new Intl.DateTimeFormat(lang, { weekday: "narrow" });
    return [
      { row: 1, label: fmt.format(new Date(2026, 0, 5)) },
      { row: 3, label: fmt.format(new Date(2026, 0, 7)) },
      { row: 5, label: fmt.format(new Date(2026, 0, 9)) },
    ];
  }, [lang]);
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
    const fromDay = localDayStart(external.from);
    const toDay = localDayStart(external.to);
    return days.reduce<number[]>((acc, d, i) => (d.from >= fromDay && d.from <= toDay ? [...acc, i] : acc), []);
  }, [external, days]);
  const litSet = useMemo(() => new Set(externalIdx ?? []), [externalIdx]);
  const shown = hover !== null ? days[hover] : null;
  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!onSelectDay) return;
    const i = indexOf(event.target);
    if (i !== null && days[i]) {
      setRove(i);
      onSelectDay(days[i].from);
    }
  };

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
            {weekdays.map((day) => (
              <span key={day.row} style={{ gridRow: day.row }}>
                {day.label}
              </span>
            ))}
          </div>
          <div
            ref={grid}
            className="u-heat-grid"
            role="group"
            aria-label={msg("活动热力图，可用方向键浏览每一天")}
            onClick={onClick}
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
              <Tile
                key={day.from}
                i={i}
                level={levelOf[i]}
                out={day.from < rangeFrom || day.from > rangeTo}
                lit={litSet.has(i) || hover === i}
                selected={selectedDay !== null && isSameLocalDay(day.from, selectedDay)}
                rove={i === rove}
                label={labels[i]}
              />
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
                  {` · ${msg("{count} Token", { count: shown.tokens.toLocaleString(lang) })}`}
                  {shown.requests > 0 ? ` · ${msg("{count} 次", { count: formatShortCount(shown.requests) })}` : ""}
                  {shown.costUsd > 0 ? ` · ${formatUsd(shown.costUsd)}` : ""}
                </>
              ) : (
                ` · ${msg("无记录")}`
              )}
            </>
          ) : (
            renderRich(
              msg("活跃 {active} 天 · 最长连续 {longest} 天 · 当前连续 {current} 天", {
                active: "\u0001active\u0001",
                longest: "\u0001longest\u0001",
                current: "\u0001current\u0001",
              }),
              {
                active: <b>{stats.active}</b>,
                longest: <b>{stats.longest}</b>,
                current: <b>{stats.current}</b>,
              },
            )
          )}
        </span>
        <span className="u-heat-legend" aria-hidden="true">
          {msg("少")}
          {[0, 1, 2, 3, 4].map((l) => (
            <i key={l} className="u-tile u-tile-key" data-level={l} />
          ))}
          {msg("多")}
        </span>
      </div>
    </div>
  );
}
